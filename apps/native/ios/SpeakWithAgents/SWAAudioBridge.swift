import AVFoundation
import Foundation
import QuartzCore
import React

/// Native full-duplex voice capture (16kHz Int16 mono PCM with hardware AEC)
/// and zero-gap streaming playback (24kHz Int16 mono PCM with <10ms barge-in cutoff).
@objc(SWAAudioBridge)
public final class SWAAudioBridge: RCTEventEmitter {
  private let audioQueue = DispatchQueue(label: "com.speakwithagents.audio.ios", qos: .userInteractive)

  private var engine = AVAudioEngine()
  private var playerNode = AVAudioPlayerNode()
  private var playerConnectedFormat: AVAudioFormat?
  private var captureConverter: AVAudioConverter?

  private var isCapturing = false
  private var isEngineConfigured = false
  private var hasListeners = false
  private var playbackGeneration: UInt64 = 0
  private var scheduledBuffersCount = 0
  private var captureChunkSeq: Int = 0
  private var lastInputLevelEmit: CFTimeInterval = 0
  private var lastOutputLevelEmit: CFTimeInterval = 0

  private let captureTargetFormat = AVAudioFormat(
    commonFormat: .pcmFormatInt16,
    sampleRate: 16_000,
    channels: 1,
    interleaved: true
  )!

  override init() {
    super.init()
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(handleAudioInterruption(_:)),
      name: AVAudioSession.interruptionNotification,
      object: nil
    )
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(handleRouteChange(_:)),
      name: AVAudioSession.routeChangeNotification,
      object: nil
    )
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
    engine.inputNode.removeTap(onBus: 0)
    playerNode.stop()
    engine.stop()
  }

  // MARK: - RCTEventEmitter

  @objc
  public override static func requiresMainQueueSetup() -> Bool {
    false
  }

  public override func supportedEvents() -> [String]! {
    [
      "SWAAudioChunk",
      "SWAAudioLevel",
      "swaAudioChunk",
      "swaInputLevel",
      "swaOutputLevel",
      "swaAudioState",
    ]
  }

  public override func startObserving() {
    hasListeners = true
  }

  public override func stopObserving() {
    hasListeners = false
  }

  // MARK: - Exposed Methods

  @objc(startCapture:rejecter:)
  public func startCapture(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    requestMicrophonePermission { [weak self] granted in
      guard let self else {
        reject("DEALLOCATED", "Audio bridge deallocated", nil)
        return
      }
      guard granted else {
        reject("MIC_PERMISSION_DENIED", "Microphone permission is required for voice sessions.", nil)
        return
      }

      self.audioQueue.async {
        do {
          try self.configureSessionForVoice()
          try self.ensureEngineConfigured(enableVoiceProcessing: true)
          try self.installInputTap()
          if !self.engine.isRunning {
            try self.engine.start()
          }
          self.captureChunkSeq = 0
          self.isCapturing = true
          self.emit("swaAudioState", body: ["capturing": true, "sampleRate": 16_000])
          resolve(["sampleRate": 16_000, "channels": 1, "format": "pcm_s16le"])
        } catch {
          reject("AUDIO_CAPTURE_ERROR", "Failed to start capture: \(error.localizedDescription)", error)
        }
      }
    }
  }

  @objc(stopCapture:rejecter:)
  public func stopCapture(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    audioQueue.async { [weak self] in
      guard let self else {
        resolve(nil)
        return
      }
      self.engine.inputNode.removeTap(onBus: 0)
      self.captureConverter = nil
      if self.isCapturing {
        self.captureChunkSeq += 1
        self.emit(
          "SWAAudioChunk",
          body: [
            "seq": self.captureChunkSeq,
            "pcm16Base64": "",
            "sampleRate": 16_000,
            "final": true,
          ]
        )
      }
      self.isCapturing = false
      self.emit("SWAAudioLevel", body: ["level": 0.0, "source": "input"])
      self.emit("swaInputLevel", body: ["level": 0.0])
      self.emit("swaAudioState", body: ["capturing": false])
      resolve(nil)
    }
  }

  @objc(playPcmChunk:sampleRate:)
  public func playPcmChunk(_ base64: String, sampleRate: NSNumber) {
    let rate = max(8_000.0, sampleRate.doubleValue > 0 ? sampleRate.doubleValue : 24_000.0)
    guard let rawData = Data(base64Encoded: base64), rawData.count >= 2 else { return }

    audioQueue.async { [weak self] in
      guard let self else { return }
      do {
        try self.configureSessionForVoice()
        try self.ensureEngineConfigured(enableVoiceProcessing: self.isCapturing)
        try self.ensurePlayerConnected(sampleRate: rate)
        if !self.engine.isRunning {
          try self.engine.start()
        }

        let frameCount = rawData.count / MemoryLayout<Int16>.size
        guard frameCount > 0, let format = self.playerConnectedFormat,
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frameCount)),
              let channelData = buffer.floatChannelData?[0]
        else {
          return
        }

        buffer.frameLength = AVAudioFrameCount(frameCount)
        var sumSquares: Double = 0
        rawData.withUnsafeBytes { rawBuf in
          let samples = rawBuf.bindMemory(to: Int16.self)
          for i in 0..<frameCount {
            let sample = Float(samples[i]) / 32_768.0
            channelData[i] = sample
            sumSquares += Double(sample * sample)
          }
        }

        let rms = sqrt(sumSquares / Double(frameCount))
        let normalizedLevel = min(1.0, rms * 3.8)
        let now = CACurrentMediaTime()
        if now - self.lastOutputLevelEmit >= 0.033 {
          self.lastOutputLevelEmit = now
          self.emit("SWAAudioLevel", body: ["level": normalizedLevel, "source": "output"])
          self.emit("swaOutputLevel", body: ["level": normalizedLevel])
        }

        let generation = self.playbackGeneration
        self.scheduledBuffersCount += 1

        self.playerNode.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
          guard let self else { return }
          self.audioQueue.async {
            guard generation == self.playbackGeneration else { return }
            self.scheduledBuffersCount = max(0, self.scheduledBuffersCount - 1)
            if self.scheduledBuffersCount == 0 {
              self.emit("SWAAudioLevel", body: ["level": 0.0, "source": "output"])
              self.emit("swaOutputLevel", body: ["level": 0.0])
              self.emit("swaAudioState", body: ["playing": false])
            }
          }
        }

        if !self.playerNode.isPlaying {
          self.playerNode.play()
          self.emit("swaAudioState", body: ["playing": true])
        }
      } catch {
        self.emit("swaAudioState", body: ["error": error.localizedDescription])
      }
    }
  }

  /// Instant barge-in cutoff (<10ms): immediately halts and flushes queued buffers.
  @objc
  public func stopPlayback() {
    audioQueue.async { [weak self] in
      guard let self else { return }
      self.playbackGeneration &+= 1
      self.scheduledBuffersCount = 0
      if self.playerNode.isPlaying {
        self.playerNode.stop()
      }
      self.playerNode.reset()
      self.emit("SWAAudioLevel", body: ["level": 0.0, "source": "output"])
      self.emit("swaOutputLevel", body: ["level": 0.0])
      self.emit("swaAudioState", body: ["playing": false, "bargeIn": true])
    }
  }

  // MARK: - Internal Audio Configuration

  private func requestMicrophonePermission(_ completion: @escaping (Bool) -> Void) {
    if #available(iOS 17.0, *) {
      switch AVAudioApplication.shared.recordPermission {
      case .granted:
        completion(true)
      case .denied:
        completion(false)
      case .undetermined:
        AVAudioApplication.requestRecordPermission { granted in
          completion(granted)
        }
      @unknown default:
        completion(false)
      }
    } else {
      AVAudioSession.sharedInstance().requestRecordPermission(completion)
    }
  }

  private func configureSessionForVoice() throws {
    let session = AVAudioSession.sharedInstance()
    try session.setCategory(
      .playAndRecord,
      mode: .voiceChat,
      options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP]
    )
    try? session.setPreferredSampleRate(24_000)
    try? session.setPreferredIOBufferDuration(0.01)
    try session.setActive(true, options: [])
  }

  private func ensureEngineConfigured(enableVoiceProcessing: Bool) throws {
    if !isEngineConfigured {
      engine.attach(playerNode)
      isEngineConfigured = true
    }
    if enableVoiceProcessing && !engine.inputNode.isVoiceProcessingEnabled {
      let wasRunning = engine.isRunning
      if wasRunning { engine.stop() }
      try? engine.inputNode.setVoiceProcessingEnabled(true)
    }
  }

  private func ensurePlayerConnected(sampleRate: Double) throws {
    if let existing = playerConnectedFormat, abs(existing.sampleRate - sampleRate) < 1.0 {
      return
    }
    let wasRunning = engine.isRunning
    if playerNode.isPlaying {
      playerNode.stop()
    }
    if wasRunning {
      engine.pause()
    }
    let format = AVAudioFormat(
      commonFormat: .pcmFormatFloat32,
      sampleRate: sampleRate,
      channels: 1,
      interleaved: false
    )!
    engine.disconnectNodeOutput(playerNode)
    engine.connect(playerNode, to: engine.mainMixerNode, format: format)
    playerConnectedFormat = format
  }

  private func installInputTap() throws {
    let inputNode = engine.inputNode
    inputNode.removeTap(onBus: 0)

    let hwFormat = inputNode.outputFormat(forBus: 0)
    guard hwFormat.sampleRate > 0, hwFormat.channelCount > 0 else {
      throw NSError(
        domain: "SWAAudioBridge",
        code: -1,
        userInfo: [NSLocalizedDescriptionKey: "Invalid microphone hardware format"]
      )
    }

    guard let converter = AVAudioConverter(from: hwFormat, to: captureTargetFormat) else {
      throw NSError(
        domain: "SWAAudioBridge",
        code: -2,
        userInfo: [NSLocalizedDescriptionKey: "Unable to create 16kHz PCM audio converter"]
      )
    }
    captureConverter = converter

    let targetRate = captureTargetFormat.sampleRate
    inputNode.installTap(onBus: 0, bufferSize: 1024, format: hwFormat) { [weak self] buffer, _ in
      guard let self, let converter = self.captureConverter else { return }

      let ratio = targetRate / hwFormat.sampleRate
      let capacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * ratio)) + 16
      guard let outBuffer = AVAudioPCMBuffer(pcmFormat: self.captureTargetFormat, frameCapacity: capacity) else {
        return
      }

      var inputConsumed = false
      var conversionError: NSError?
      let status = converter.convert(to: outBuffer, error: &conversionError) { _, outStatus in
        if inputConsumed {
          outStatus.pointee = .noDataNow
          return nil
        }
        inputConsumed = true
        outStatus.pointee = .haveData
        return buffer
      }

      guard status != .error, conversionError == nil, outBuffer.frameLength > 0,
            let int16Ptr = outBuffer.int16ChannelData?[0]
      else {
        return
      }

      let frameCount = Int(outBuffer.frameLength)
      var sumSquares: Double = 0
      for i in 0..<frameCount {
        let s = Double(int16Ptr[i]) / 32_768.0
        sumSquares += s * s
      }
      let rms = sqrt(sumSquares / Double(frameCount))
      let normalizedLevel = min(1.0, rms * 4.2)

      let byteCount = frameCount * MemoryLayout<Int16>.size
      let data = Data(bytes: int16Ptr, count: byteCount)
      let base64 = data.base64EncodedString()
      self.captureChunkSeq += 1

      let chunkPayload: [String: Any] = [
        "seq": self.captureChunkSeq,
        "pcm16Base64": base64,
        "base64": base64,
        "sampleRate": 16_000,
        "final": false,
        "level": normalizedLevel,
      ]
      self.emit("SWAAudioChunk", body: chunkPayload)
      self.emit("swaAudioChunk", body: chunkPayload)

      let now = CACurrentMediaTime()
      if now - self.lastInputLevelEmit >= 0.033 {
        self.lastInputLevelEmit = now
        self.emit("SWAAudioLevel", body: ["level": normalizedLevel, "source": "input"])
        self.emit("swaInputLevel", body: ["level": normalizedLevel])
      }
    }
  }

  // MARK: - Notifications

  @objc private func handleAudioInterruption(_ notification: Notification) {
    guard let info = notification.userInfo,
          let rawType = info[AVAudioSessionInterruptionTypeKey] as? UInt,
          let type = AVAudioSession.InterruptionType(rawValue: rawType)
    else { return }

    audioQueue.async { [weak self] in
      guard let self else { return }
      if type == .began {
        self.stopPlaybackInternal()
        self.emit("swaAudioState", body: ["interrupted": true])
      } else if type == .ended {
        try? self.configureSessionForVoice()
        if self.isCapturing && !self.engine.isRunning {
          try? self.engine.start()
        }
        self.emit("swaAudioState", body: ["interrupted": false])
      }
    }
  }

  @objc private func handleRouteChange(_ notification: Notification) {
    audioQueue.async { [weak self] in
      guard let self else { return }
      self.emit("swaAudioState", body: ["routeChanged": true])
    }
  }

  private func stopPlaybackInternal() {
    playbackGeneration &+= 1
    scheduledBuffersCount = 0
    if playerNode.isPlaying {
      playerNode.stop()
    }
    playerNode.reset()
  }

  private func emit(_ name: String, body: [String: Any]) {
    guard hasListeners else { return }
    sendEvent(withName: name, body: body)
  }
}
