import AVFoundation
import Foundation
import QuartzCore
import React

/// Native full-duplex voice capture (16kHz Int16 mono PCM with hardware AEC)
/// and zero-gap streaming playback (24kHz Int16 mono PCM with <10ms barge-in cutoff).
///
/// Threading: every piece of engine, session and playback state below is touched only on
/// `audioQueue`. The input tap converts audio on AVAudioEngine's tap thread using objects it
/// owns, then hops to `audioQueue` to emit, so start/stop and chunk delivery stay ordered.
/// `hasListeners` is written on the React Native method queue, so it sits behind a lock.
@objc(SWAAudioBridge)
public final class SWAAudioBridge: RCTEventEmitter {
  private let audioQueue = DispatchQueue(label: "com.speakwithagents.audio.ios", qos: .userInteractive)

  private var engine = AVAudioEngine()
  private var playerNode = AVAudioPlayerNode()
  private var playerConnectedFormat: AVAudioFormat?

  private var isCapturing = false
  private var isEngineConfigured = false
  private var engineVoiceProcessing = false
  private var tapInstalled = false
  private var sessionCategoryConfigured = false
  private var sessionActive = false
  private var captureGeneration: UInt64 = 0
  private var playbackGeneration: UInt64 = 0
  private var idleStopToken: UInt64 = 0
  private var scheduledBuffersCount = 0
  private var captureChunkSeq: Int = 0
  private var lastInputLevelEmit: CFTimeInterval = 0
  private var lastOutputLevelEmit: CFTimeInterval = 0

  private let listenerLock = NSLock()
  private var listenersActive = false
  private var hasListeners: Bool {
    get {
      listenerLock.lock()
      defer { listenerLock.unlock() }
      return listenersActive
    }
    set {
      listenerLock.lock()
      listenersActive = newValue
      listenerLock.unlock()
    }
  }

  private let captureTargetFormat = AVAudioFormat(
    commonFormat: .pcmFormatInt16,
    sampleRate: 16_000,
    channels: 1,
    interleaved: true
  )!

  /// Seconds of silence (no capture, nothing scheduled) before the engine and session are released,
  /// so the microphone indicator goes away and other apps' audio can resume.
  private let idleStopDelay: TimeInterval = 4.0

  override init() {
    super.init()
    let center = NotificationCenter.default
    center.addObserver(
      self,
      selector: #selector(handleAudioInterruption(_:)),
      name: AVAudioSession.interruptionNotification,
      object: nil
    )
    center.addObserver(
      self,
      selector: #selector(handleRouteChange(_:)),
      name: AVAudioSession.routeChangeNotification,
      object: nil
    )
    center.addObserver(
      self,
      selector: #selector(handleMediaServicesReset(_:)),
      name: AVAudioSession.mediaServicesWereResetNotification,
      object: nil
    )
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
    if tapInstalled {
      engine.inputNode.removeTap(onBus: 0)
    }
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
        self.idleStopToken &+= 1
        do {
          try self.ensureSessionActive()
          self.ensureEngine(voiceProcessing: true)
          try self.installInputTap()
          if !self.engine.isRunning {
            try self.engine.start()
          }
          self.captureChunkSeq = 0
          self.isCapturing = true
          self.emit("swaAudioState", body: ["capturing": true, "sampleRate": 16_000])
          resolve(["sampleRate": 16_000, "channels": 1, "format": "pcm_s16le"])
        } catch {
          self.removeInputTap()
          self.isCapturing = false
          self.scheduleIdleStopIfIdle()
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
      self.removeInputTap()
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
      self.scheduleIdleStopIfIdle()
      resolve(nil)
    }
  }

  @objc(playPcmChunk:sampleRate:)
  public func playPcmChunk(_ base64: String, sampleRate: NSNumber) {
    let rate = max(8_000.0, sampleRate.doubleValue > 0 ? sampleRate.doubleValue : 24_000.0)
    guard let rawData = Data(base64Encoded: base64), rawData.count >= 2 else { return }

    audioQueue.async { [weak self] in
      guard let self else { return }
      self.idleStopToken &+= 1
      do {
        try self.ensureSessionActive()
        // Use voice processing whenever the user has granted the microphone, so a later
        // hands-free capture does not have to rebuild the engine mid-utterance.
        self.ensureEngine(voiceProcessing: self.isCapturing || self.microphoneAuthorized())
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
        rawData.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
          // Little-endian Int16 assembled byte by byte: Data's storage is not guaranteed
          // to be 2-byte aligned, so binding it to Int16 would be undefined behavior.
          for i in 0..<frameCount {
            let lo = UInt16(raw[2 * i])
            let hi = UInt16(raw[2 * i + 1])
            let sample = Float(Int16(bitPattern: lo | (hi << 8))) / 32_768.0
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
              self.scheduleIdleStopIfIdle()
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
      self.stopPlaybackInternal()
      self.emit("SWAAudioLevel", body: ["level": 0.0, "source": "output"])
      self.emit("swaOutputLevel", body: ["level": 0.0])
      self.emit("swaAudioState", body: ["playing": false, "bargeIn": true])
      self.scheduleIdleStopIfIdle()
    }
  }

  // MARK: - Internal Audio Configuration

  private func requestMicrophonePermission(_ completion: @escaping (Bool) -> Void) {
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
  }

  private func microphoneAuthorized() -> Bool {
    AVAudioApplication.shared.recordPermission == .granted
  }

  /// Sets the category once and activates the session only when it is not already active.
  /// Calling setCategory/setActive for every 200ms chunk is a synchronous round trip to the
  /// media server each time and can glitch the running engine.
  private func ensureSessionActive() throws {
    let session = AVAudioSession.sharedInstance()
    if !sessionCategoryConfigured {
      try session.setCategory(
        .playAndRecord,
        mode: .voiceChat,
        options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP]
      )
      // Without this, iOS silences CoreHaptics and UIFeedbackGenerator while the mic is
      // recording, so hands-free mode would have no haptics at all.
      try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
      try? session.setPreferredSampleRate(24_000)
      try? session.setPreferredIOBufferDuration(0.01)
      sessionCategoryConfigured = true
    }
    if !sessionActive {
      try session.setActive(true, options: [])
      sessionActive = true
    }
  }

  /// Builds a fresh engine when needed. Voice processing must be enabled before the engine
  /// is started and before nodes are connected: enabling it later changes the I/O formats
  /// under existing connections. So turning it on for an engine that was built without it
  /// means a new engine (this happens at most once per launch, and only if playback ran
  /// before the microphone was ever granted).
  private func ensureEngine(voiceProcessing: Bool) {
    if !isEngineConfigured || (voiceProcessing && !engineVoiceProcessing) {
      rebuildEngine(voiceProcessing: voiceProcessing)
    }
  }

  private func rebuildEngine(voiceProcessing: Bool) {
    let center = NotificationCenter.default
    center.removeObserver(self, name: .AVAudioEngineConfigurationChange, object: nil)
    if isEngineConfigured {
      removeInputTap()
      let hadPlayback = scheduledBuffersCount > 0
      playerNode.stop()
      engine.stop()
      playbackGeneration &+= 1
      scheduledBuffersCount = 0
      if hadPlayback {
        emit("swaAudioState", body: ["playing": false])
      }
    }

    let newEngine = AVAudioEngine()
    let newPlayer = AVAudioPlayerNode()
    if voiceProcessing {
      do {
        try newEngine.inputNode.setVoiceProcessingEnabled(true)
        // Keep other audio (including our own feedback cues) from being ducked hard.
        newEngine.inputNode.voiceProcessingOtherAudioDuckingConfiguration =
          AVAudioVoiceProcessingOtherAudioDuckingConfiguration(enableAdvancedDucking: false, duckingLevel: .min)
      } catch {
        // Route without voice processing support: continue without echo cancellation.
        emit("swaAudioState", body: ["voiceProcessing": false, "error": error.localizedDescription])
      }
    }
    newEngine.attach(newPlayer)

    engine = newEngine
    playerNode = newPlayer
    playerConnectedFormat = nil
    // Remember that VP was requested even if the route refused it, so we do not rebuild per chunk.
    engineVoiceProcessing = voiceProcessing
    isEngineConfigured = true
    // Connect the player now (Kokoro's 24kHz) so the graph is complete before the first start.
    try? ensurePlayerConnected(sampleRate: 24_000)

    center.addObserver(
      self,
      selector: #selector(handleEngineConfigurationChange(_:)),
      name: .AVAudioEngineConfigurationChange,
      object: newEngine
    )
  }

  private func ensurePlayerConnected(sampleRate: Double) throws {
    if let existing = playerConnectedFormat, abs(existing.sampleRate - sampleRate) < 1.0 {
      return
    }
    guard let format = AVAudioFormat(
      commonFormat: .pcmFormatFloat32,
      sampleRate: sampleRate,
      channels: 1,
      interleaved: false
    ) else {
      throw NSError(
        domain: "SWAAudioBridge",
        code: -3,
        userInfo: [NSLocalizedDescriptionKey: "Unsupported playback sample rate \(sampleRate)"]
      )
    }
    if playerConnectedFormat != nil {
      // Changing format drops whatever is queued at the old rate.
      if playerNode.isPlaying {
        playerNode.stop()
      }
      playbackGeneration &+= 1
      scheduledBuffersCount = 0
      engine.disconnectNodeOutput(playerNode)
    }
    engine.connect(playerNode, to: engine.mainMixerNode, format: format)
    playerConnectedFormat = format
  }

  private func removeInputTap() {
    captureGeneration &+= 1
    if tapInstalled {
      engine.inputNode.removeTap(onBus: 0)
      tapInstalled = false
    }
  }

  private func installInputTap() throws {
    removeInputTap()
    let inputNode = engine.inputNode

    // Read the format after voice processing is set up: VP changes it. The tap must use
    // exactly the node's output format or AVAudioEngine raises an exception.
    let hwFormat = inputNode.outputFormat(forBus: 0)
    guard hwFormat.sampleRate > 0, hwFormat.channelCount > 0 else {
      throw NSError(
        domain: "SWAAudioBridge",
        code: -1,
        userInfo: [NSLocalizedDescriptionKey: "No microphone input is available"]
      )
    }

    let targetFormat = captureTargetFormat
    guard let converter = AVAudioConverter(from: hwFormat, to: targetFormat) else {
      throw NSError(
        domain: "SWAAudioBridge",
        code: -2,
        userInfo: [NSLocalizedDescriptionKey: "Unable to create 16kHz PCM audio converter"]
      )
    }

    let generation = captureGeneration
    let ratio = targetFormat.sampleRate / hwFormat.sampleRate
    // The converter is owned by this closure only (never shared with another thread), and keeps
    // its resampler state across buffers, which `.noDataNow` below relies on.
    inputNode.installTap(onBus: 0, bufferSize: 1024, format: hwFormat) { [weak self] buffer, _ in
      guard buffer.frameLength > 0 else { return }
      let capacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * ratio)) + 32
      guard let outBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity) else {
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
      let base64 = Data(bytes: int16Ptr, count: frameCount * MemoryLayout<Int16>.size).base64EncodedString()

      guard let self else { return }
      self.audioQueue.async {
        // Drop chunks from a tap that was removed (stop, restart, engine rebuild).
        guard self.isCapturing, generation == self.captureGeneration else { return }
        self.captureChunkSeq += 1
        self.emit(
          "SWAAudioChunk",
          body: [
            "seq": self.captureChunkSeq,
            "pcm16Base64": base64,
            "sampleRate": 16_000,
            "final": false,
            "level": normalizedLevel,
          ]
        )

        let now = CACurrentMediaTime()
        if now - self.lastInputLevelEmit >= 0.033 {
          self.lastInputLevelEmit = now
          self.emit("SWAAudioLevel", body: ["level": normalizedLevel, "source": "input"])
          self.emit("swaInputLevel", body: ["level": normalizedLevel])
        }
      }
    }
    tapInstalled = true
  }

  /// Releases the engine and the session after a quiet period. Any capture or playback bumps
  /// `idleStopToken`, cancelling a pending stop.
  private func scheduleIdleStopIfIdle() {
    guard !isCapturing, scheduledBuffersCount == 0 else { return }
    idleStopToken &+= 1
    let token = idleStopToken
    audioQueue.asyncAfter(deadline: .now() + idleStopDelay) { [weak self] in
      guard let self, token == self.idleStopToken, !self.isCapturing, self.scheduledBuffersCount == 0 else {
        return
      }
      self.playerNode.stop()
      self.engine.stop()
      if self.sessionActive {
        // Fails harmlessly (and stays active) if other I/O, such as a feedback cue, is running.
        if (try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])) != nil {
          self.sessionActive = false
        }
      }
    }
  }

  /// Restarts capture on the current engine after it stopped itself (route change,
  /// interruption, configuration change). Ends capture and reports if it cannot.
  private func restartCaptureAfterEngineStop() {
    guard isCapturing else { return }
    do {
      try ensureSessionActive()
      try installInputTap()
      if !engine.isRunning {
        try engine.start()
      }
    } catch {
      removeInputTap()
      isCapturing = false
      emit("swaAudioState", body: ["capturing": false, "error": error.localizedDescription])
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
        // The system has already deactivated our session and stopped the engine.
        self.sessionActive = false
        let hadPlayback = self.scheduledBuffersCount > 0
        self.stopPlaybackInternal()
        if hadPlayback {
          self.emit("swaAudioState", body: ["playing": false])
        }
        self.emit("swaAudioState", body: ["interrupted": true])
      } else if type == .ended {
        self.restartCaptureAfterEngineStop()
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

  /// AVAudioEngine stops itself and posts this when the hardware format changes (AirPods
  /// connect or disconnect, Bluetooth HFP switch). Connections are kept, but the input
  /// format may differ, so the tap and converter are recreated and the engine restarted.
  @objc private func handleEngineConfigurationChange(_ notification: Notification) {
    audioQueue.async { [weak self] in
      guard let self else { return }
      guard let changed = notification.object as? AVAudioEngine, changed === self.engine else { return }
      // Already recovered (or restarted by a later call): nothing to do.
      guard !self.engine.isRunning else { return }
      let hadPlayback = self.scheduledBuffersCount > 0
      self.stopPlaybackInternal()
      if hadPlayback {
        self.emit("swaAudioState", body: ["playing": false])
      }
      self.restartCaptureAfterEngineStop()
      self.scheduleIdleStopIfIdle()
      self.emit("swaAudioState", body: ["routeChanged": true])
    }
  }

  /// After the media server restarts every audio object is invalid: build everything again.
  @objc private func handleMediaServicesReset(_ notification: Notification) {
    audioQueue.async { [weak self] in
      guard let self else { return }
      self.sessionCategoryConfigured = false
      self.sessionActive = false
      self.tapInstalled = false
      self.isEngineConfigured = false
      try? self.ensureSessionActive()
      self.rebuildEngine(voiceProcessing: self.isCapturing || self.microphoneAuthorized())
      self.restartCaptureAfterEngineStop()
      self.emit("swaAudioState", body: ["mediaServicesReset": true])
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
