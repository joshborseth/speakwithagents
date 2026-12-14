import AVFoundation
import Foundation
import os
import QuartzCore
import React

/// Native full-duplex voice capture (16kHz Int16 mono PCM with echo cancellation)
/// and gapless streaming playback (24kHz Int16 mono PCM with <10ms barge-in cutoff).
///
/// This file is identical in the iOS and macOS targets; the AVAudioSession parts are `#if os(iOS)`.
///
/// ## Contract with `apps/native/src/services/AudioBridge.ts`
///
/// Methods:
/// - `startCapture()` → Promise. Resolves `{ sampleRate: 16000, channels: 1, format: "pcm_s16le" }`
///   when the microphone is running, including when it already was (the running capture simply
///   continues: no new seq, no `final`). Rejects `MIC_PERMISSION_DENIED` when the microphone is
///   not allowed, `AUDIO_CAPTURE_ERROR` when it cannot start (no input device, engine failure).
///   A `startCapture` overtaken by a later `stopCapture`/`startCapture` before the permission
///   answer came back resolves with the same dictionary plus `cancelled: true` and starts nothing.
/// - `stopCapture()` → Promise. Always resolves `null`. If a capture was running it ends it and
///   emits its one `final` chunk; with nothing running it does nothing (no event).
/// - `playPcmChunk(base64, sampleRate)` → void. Queues PCM16 LE mono for gapless playback.
/// - `stopPlayback()` → void. Stops at once, drops everything queued, emits `SWAPlaybackEnded`
///   with `reason: "stopped"`.
///
/// Events (sent only while JavaScript holds at least one listener on this module):
/// - `SWAAudioChunk`: `{ seq: number, pcm16Base64: string, sampleRate: 16000, final: boolean,
///   level: number, rms: number }`. `seq` starts at 1 for each capture. Audio chunks have
///   `final: false`. Every capture ends with exactly one chunk with `final: true`,
///   `pcm16Base64: ""`, `level: 0`, `rms: 0`, sent after all of that capture's audio chunks,
///   whether the capture ended by `stopCapture`, an interruption (phone call, Siri), or a failure
///   to recover from a device change. `rms` is the chunk's plain RMS, 0...1 of full scale (same
///   scale as `pcmLevel` in MicUplink.ts); `level` is `min(1, rms * 4.2)` for meters.
/// - `SWAAudioLevel`: `{ level: number, source: "input" | "output" }`, at most ~30 per second per source.
/// - `SWAPlaybackEnded`: `{ reason: "drained" | "stopped" | "interrupted" | "deviceChanged" }`.
///   `drained`: the last queued buffer has actually been played out (player completion with
///   `.dataPlayedBack`) and nothing new was queued for `playbackDrainDebounce` (250 ms) after it.
///   Sent once per run of playback. `stopped`: `stopPlayback()` was called (always sent).
///   `interrupted` / `deviceChanged`: the system cut playback that was running.
/// - `swaAudioState`: diagnostics only (keys such as `capturing`, `playing`, `interrupted`,
///   `routeChanged`, `error`); `playing: false` is sent together with `SWAPlaybackEnded`.
///
/// End-to-end test: when the app is launched with `-swa.e2e.micClip` (see `SWAE2E`),
/// `startCapture` opens no microphone and asks for no permission; it emits that 16 kHz PCM16
/// clip as `SWAAudioChunk` events, 100 ms per chunk in real time, with one second of silence
/// before it (the app ignores the microphone briefly after its own unmute cue) and silent
/// chunks after it (as a quiet microphone would send, so the app hears the utterance end)
/// until `stopCapture` sends the usual `final` chunk. Everything after the event (JavaScript, the mic
/// session, the gateway) runs as for the microphone. Playback is unchanged, and logs to `E2E`.
///
/// Threading: all engine, session and playback state is touched only on `audioQueue`. The input
/// tap converts audio on AVAudioEngine's tap thread with objects it owns, then hops to
/// `audioQueue` to emit, so start/stop and chunk delivery stay ordered. `hasListeners` is written
/// on the React Native method queue, so it sits behind a lock.
@objc(SWAAudioBridge)
public final class SWAAudioBridge: RCTEventEmitter {
  private let audioQueue = DispatchQueue(label: "com.speakwithagents.audio", qos: .userInteractive)

  private var engine = AVAudioEngine()
  private var playerNode = AVAudioPlayerNode()
  private var playerConnectedFormat: AVAudioFormat?
  /// Second player on the voice engine for feedback cues while capturing, so echo cancellation
  /// removes them from the microphone signal (see `playCueThroughVoiceEngine`).
  private var cueNode: AVAudioPlayerNode?
  private var cueNodeFormat: AVAudioFormat?

  private var isCapturing = false
  private var isEngineConfigured = false
  /// Voice processing is really on for the current engine (not merely requested).
  private var engineVoiceProcessing = false
  /// The current engine's input node has been created. With no input device, an engine whose
  /// input node exists can fail to start, so playback rebuilds without it (see playPcmChunk).
  private var engineInputTouched = false
  /// Voice processing failed for playback; playback stops asking for it until the next
  /// startCapture tries again. Avoids rebuilding the engine on every chunk.
  private var voiceProcessingUnavailable = false
  private var tapInstalled = false
  #if os(iOS)
  private var sessionCategoryConfigured = false
  private var sessionActive = false
  /// Capture was running when an interruption began; restart it when the interruption ends.
  private var resumeCaptureAfterInterruption = false
  #endif
  /// Bumped by every startCapture/stopCapture call, so a start still waiting for the permission
  /// answer knows it was overtaken.
  private var captureIntent: UInt64 = 0
  private var captureGeneration: UInt64 = 0
  private var playbackGeneration: UInt64 = 0
  private var playbackActive = false
  private var drainToken: UInt64 = 0
  private var idleStopToken: UInt64 = 0
  private var scheduledBuffersCount = 0
  private var captureChunkSeq: Int = 0
  private var lastInputLevelEmit: CFTimeInterval = 0
  private var lastOutputLevelEmit: CFTimeInterval = 0
  /// PCM bytes queued in the current run of playback, for the end-to-end log.
  private var playbackRunBytes = 0
  /// Keeps timers on time while an end-to-end test clip plays (see `startClipCapture`).
  private var clipActivity: NSObjectProtocol?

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

  private static let sharedLock = NSLock()
  private static weak var sharedInstance: SWAAudioBridge?

  private let captureTargetFormat = AVAudioFormat(
    commonFormat: .pcmFormatInt16,
    sampleRate: 16_000,
    channels: 1,
    interleaved: true
  )!

  /// Quiet time after the last played buffer before playback counts as finished. Bridges short
  /// gaps when the gateway streams slower than real time.
  private let playbackDrainDebounce: TimeInterval = 0.25
  /// Seconds with no capture and nothing playing before the engine (and on iOS the session) is
  /// released, so the microphone indicator goes away and other apps' audio can resume.
  private let idleStopDelay: TimeInterval = 4.0

  override init() {
    super.init()
    SWAAudioBridge.sharedLock.lock()
    SWAAudioBridge.sharedInstance = self
    SWAAudioBridge.sharedLock.unlock()
    #if os(iOS)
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
    #endif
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
      "SWAPlaybackEnded",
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
    let started: [String: Any] = ["sampleRate": 16_000, "channels": 1, "format": "pcm_s16le"]
    audioQueue.async { [weak self] in
      guard let self else {
        reject("AUDIO_CAPTURE_ERROR", "Audio bridge deallocated", nil)
        return
      }
      self.captureIntent &+= 1
      let intent = self.captureIntent
      if let clip = SWAE2E.micClip {
        self.idleStopToken &+= 1
        if !self.isCapturing {
          self.startClipCapture(clip)
        }
        resolve(started)
        return
      }
      self.requestMicrophonePermission { granted in
        self.audioQueue.async {
          guard intent == self.captureIntent else {
            var cancelled = started
            cancelled["cancelled"] = true
            resolve(cancelled)
            return
          }
          guard granted else {
            reject("MIC_PERMISSION_DENIED", "Microphone permission is required for voice sessions.", nil)
            return
          }
          self.idleStopToken &+= 1
          // Already capturing on a running engine: the capture simply continues.
          if self.isCapturing && self.tapInstalled && self.engine.isRunning {
            resolve(started)
            return
          }
          do {
            try self.startCaptureRebuildingOnFailure()
            resolve(started)
          } catch {
            self.finishCapture(error: error.localizedDescription)
            self.scheduleIdleStopIfIdle()
            reject("AUDIO_CAPTURE_ERROR", "Failed to start capture: \(Self.describe(error))", error)
          }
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
      self.captureIntent &+= 1
      #if os(iOS)
      self.resumeCaptureAfterInterruption = false
      #endif
      self.finishCapture(error: nil)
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
        try self.schedulePlayback(rawData, sampleRate: rate)
      } catch {
        // The voice-processing engine can fail to start when its input device is gone (a Mac
        // with no microphone, AirPods disconnected; error -10875 on macOS). Playback must still
        // work: rebuild without voice processing and retry this chunk once.
        if !self.isCapturing && (self.engineVoiceProcessing || self.engineInputTouched) {
          self.voiceProcessingUnavailable = true
          self.rebuildEngine(voiceProcessing: false)
          do {
            try self.schedulePlayback(rawData, sampleRate: rate)
            return
          } catch {
            NSLog("[SWAAudioBridge] playback unavailable: %@", error.localizedDescription)
            SWAE2E.log("playback: unavailable: \(error.localizedDescription)")
            self.emit("swaAudioState", body: ["error": error.localizedDescription])
            return
          }
        }
        NSLog("[SWAAudioBridge] playback failed: %@", error.localizedDescription)
        SWAE2E.log("playback: failed: \(error.localizedDescription)")
        self.emit("swaAudioState", body: ["error": error.localizedDescription])
      }
    }
  }

  /// Decodes one PCM16 chunk and queues it on the player, starting the engine if needed.
  /// Throws (without side effects on the queue) when the engine cannot start.
  private func schedulePlayback(_ rawData: Data, sampleRate rate: Double) throws {
    #if os(iOS)
    try ensureSessionActive()
    #endif
    // Use voice processing whenever the microphone is granted and present, so a later hands-free
    // capture does not have to rebuild the engine mid-utterance.
    // Never force a rebuild from here while capturing on an engine where voice processing failed:
    // that would tear down the running tap on every chunk.
    ensureEngine(
      voiceProcessing: (isCapturing || microphoneAuthorized())
        && !voiceProcessingUnavailable && inputAvailable()
    )
    try ensurePlayerConnected(sampleRate: rate)
    if !engine.isRunning {
      try startEngine()
    }

    let frameCount = rawData.count / MemoryLayout<Int16>.size
    guard frameCount > 0, let format = playerConnectedFormat,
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
    if now - lastOutputLevelEmit >= 0.033 {
      lastOutputLevelEmit = now
      emit("SWAAudioLevel", body: ["level": normalizedLevel, "source": "output"])
      emit("swaOutputLevel", body: ["level": normalizedLevel])
    }

    let generation = playbackGeneration
    scheduledBuffersCount += 1
    // A new buffer cancels any pending "drained" check.
    drainToken &+= 1

    playerNode.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
      guard let self else { return }
      self.audioQueue.async {
        guard generation == self.playbackGeneration else { return }
        self.scheduledBuffersCount = max(0, self.scheduledBuffersCount - 1)
        if self.scheduledBuffersCount == 0 {
          self.scheduleDrainCheck()
        }
      }
    }

    if !playerNode.isPlaying {
      playerNode.play()
    }
    playbackRunBytes += rawData.count
    if !playbackActive {
      playbackActive = true
      emit("swaAudioState", body: ["playing": true])
      SWAE2E.log("playback: started at \(Int(rate)) Hz on \(engineVoiceProcessing ? "the voice-processing engine" : "the plain engine")")
    }
  }

  /// Instant barge-in cutoff (<10ms): immediately halts and flushes queued buffers.
  @objc
  public func stopPlayback() {
    audioQueue.async { [weak self] in
      guard let self else { return }
      self.endPlayback(reason: "stopped", alwaysEmit: true)
      self.scheduleIdleStopIfIdle()
    }
  }

  // MARK: - Feedback cues through the voice engine

  /// Plays a feedback cue through the voice engine while the microphone is capturing, so echo
  /// cancellation removes it from what the microphone sends (a cue on a separate engine is not
  /// echo-cancelled and could look like speech to the hands-free detector). Returns false when
  /// the voice engine is not capturing; the caller then plays the cue on its own engine.
  /// Call from any queue except `audioQueue`.
  static func playCueThroughVoiceEngine(_ samples: [Float], sampleRate: Double) -> Bool {
    sharedLock.lock()
    let bridge = sharedInstance
    sharedLock.unlock()
    guard let bridge else { return false }
    return bridge.audioQueue.sync {
      bridge.scheduleCue(samples, sampleRate: sampleRate)
    }
  }

  private func scheduleCue(_ samples: [Float], sampleRate: Double) -> Bool {
    guard isCapturing, engine.isRunning, !samples.isEmpty else { return false }
    // Normally connected when the engine was built (see `connectCueNode`); only a cue at another
    // rate changes the running graph here.
    guard let node = connectCueNode(sampleRate: sampleRate), let format = cueNodeFormat else {
      return false
    }
    guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)),
          let ptr = buffer.floatChannelData?[0]
    else {
      return false
    }
    buffer.frameLength = AVAudioFrameCount(samples.count)
    for i in 0..<samples.count {
      ptr[i] = samples[i]
    }
    node.scheduleBuffer(buffer, at: nil, options: [], completionHandler: nil)
    node.play()
    return true
  }

  /// The rate the feedback cues are made at (`SWASoundCue` on the Mac, `SWAHapticsAndSound` on
  /// iPhone).
  private static let cueSampleRate = 44_100.0

  /// The cue player at `sampleRate`, attached and connected to the mixer (replacing one at
  /// another rate). `rebuildEngine` calls this before the engine first starts: attaching nodes
  /// to a running voice-processing engine can make it reconfigure, and stop, mid-capture.
  /// Nil when there is no output device.
  @discardableResult
  private func connectCueNode(sampleRate: Double) -> AVAudioPlayerNode? {
    if let existing = cueNode, let existingFormat = cueNodeFormat, existingFormat.sampleRate == sampleRate {
      return existing
    }
    // Connecting to the mixer raises an Objective-C exception on a 0 Hz output format.
    let hardwareOutput = engine.outputNode.outputFormat(forBus: 0)
    guard hardwareOutput.sampleRate > 0, hardwareOutput.channelCount > 0,
          let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1, interleaved: false)
    else {
      return nil
    }
    if let old = cueNode {
      old.stop()
      engine.detach(old)
    }
    let created = AVAudioPlayerNode()
    engine.attach(created)
    engine.connect(created, to: engine.mainMixerNode, format: format)
    cueNode = created
    cueNodeFormat = format
    return created
  }

  // MARK: - Capture

  private func requestMicrophonePermission(_ completion: @escaping (Bool) -> Void) {
    #if os(iOS)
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
    #else
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized:
      completion(true)
    case .notDetermined:
      AVCaptureDevice.requestAccess(for: .audio) { granted in
        completion(granted)
      }
    case .denied, .restricted:
      completion(false)
    @unknown default:
      completion(false)
    }
    #endif
  }

  private func microphoneAuthorized() -> Bool {
    #if os(iOS)
    return AVAudioApplication.shared.recordPermission == .granted
    #else
    return AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
    #endif
  }

  /// Whether an audio input device exists right now. Checked before touching `inputNode`.
  private func inputAvailable() -> Bool {
    #if os(iOS)
    return AVAudioSession.sharedInstance().isInputAvailable
    #else
    return AVCaptureDevice.default(for: .audio) != nil
    #endif
  }

  /// Starts (or restarts) the microphone. Begins a new capture (seq from 1) unless one is
  /// already running, in which case its seq numbering continues. `voiceProcessing: false` is
  /// the last resort of `startCaptureRebuildingOnFailure`: it keeps the current engine (already
  /// rebuilt without voice processing) instead of asking for echo cancellation again.
  private func startCaptureNow(voiceProcessing: Bool = true) throws {
    #if os(iOS)
    try ensureSessionActive()
    #endif
    // Fail before creating an input node on a machine without a microphone (Mac mini with
    // nothing plugged in, CI runners): that keeps the playback engine usable.
    guard inputAvailable() else {
      throw NSError(
        domain: "SWAAudioBridge",
        code: -1,
        userInfo: [NSLocalizedDescriptionKey: "No microphone input is available"]
      )
    }
    if voiceProcessing {
      voiceProcessingUnavailable = false
    }
    ensureEngine(voiceProcessing: voiceProcessing)
    try installInputTap()
    if !engine.isRunning {
      try startEngine()
    }
    if !isCapturing {
      captureChunkSeq = 0
      isCapturing = true
      emit("swaAudioState", body: ["capturing": true, "sampleRate": 16_000])
    }
  }

  /// `startCaptureNow`, and if that fails, once more on a freshly built engine. An engine whose
  /// start failed (on macOS typically after a device or voice-processing configuration change)
  /// can stay broken, so retrying on it only fails again while the input stays claimed (the
  /// orange microphone dot) and nothing is heard. Every failure is logged.
  private func startCaptureRebuildingOnFailure() throws {
    do {
      try startCaptureNow()
    } catch {
      logAudio("capture: start failed (\(Self.describe(error))); trying again on a fresh engine")
      // Not when there is no microphone at all: a new engine can't help, and building one
      // would only stop playback.
      guard inputAvailable() else { throw error }
      rebuildEngine(voiceProcessing: true)
      do {
        try startCaptureNow()
        logAudio("capture: started on a fresh engine (voice processing \(engineVoiceProcessing ? "on" : "off"))")
      } catch {
        logAudio("capture: start failed again on a fresh engine (\(Self.describe(error)))")
        guard engineVoiceProcessing else { throw error }
        // Capturing without echo cancellation beats never hearing the user. Playback stops
        // asking for voice processing (voiceProcessingUnavailable); the next startCapture tries
        // it again.
        rebuildEngine(voiceProcessing: false)
        voiceProcessingUnavailable = true
        do {
          try startCaptureNow(voiceProcessing: false)
          logAudio("capture: started without voice processing (no echo cancellation)")
        } catch {
          logAudio("capture: start failed without voice processing too (\(Self.describe(error)))")
          throw error
        }
      }
    }
  }

  /// On macOS the voice-processing unit fails to initialize (-10875, "client-side input and
  /// output formats do not match") unless the mixer feeds the output at the microphone's rate;
  /// the main mixer keeps its own default (often 44.1 kHz) while the voice-processing input runs
  /// at the device rate (48 kHz on a MacBook). The device can change between starts, so check each time.
  private func startEngine() throws {
    #if os(macOS)
    if engineVoiceProcessing {
      let inputRate = engine.inputNode.outputFormat(forBus: 0).sampleRate
      let output = engine.outputNode.inputFormat(forBus: 0)
      if inputRate > 0, output.channelCount > 0, output.sampleRate != inputRate,
         let format = AVAudioFormat(standardFormatWithSampleRate: inputRate, channels: output.channelCount) {
        engine.connect(engine.mainMixerNode, to: engine.outputNode, format: format)
      }
    }
    #endif
    try engine.start()
  }

  /// Starts a capture that plays the end-to-end test clip instead of the microphone.
  private func startClipCapture(_ clip: Data) {
    removeInputTap()
    captureChunkSeq = 0
    isCapturing = true
    emit("swaAudioState", body: ["capturing": true, "sampleRate": 16_000])
    SWAE2E.log("capture: started from the mic clip (\(clip.count) bytes)")
    // A background app's timers are throttled (App Nap on a CI Mac); the clip must keep real time.
    endClipActivity()
    clipActivity = ProcessInfo.processInfo.beginActivity(
      options: [.userInitiated, .latencyCritical],
      reason: "End-to-end test microphone clip"
    )
    // One second of silence first (16 kHz, 16-bit mono), then the clip.
    var padded = Data(count: 32_000)
    padded.append(clip)
    emitClipChunks(padded, offset: 0, startedAt: CACurrentMediaTime(), generation: captureGeneration)
  }

  /// Emits every 100 ms chunk of the clip that is due by now (catching up if the timer ran late),
  /// then schedules the next tick. `finishCapture` (or a new capture) bumps `captureGeneration`,
  /// which stops the chain.
  private func emitClipChunks(_ clip: Data, offset: Int, startedAt: CFTimeInterval, generation: UInt64) {
    guard isCapturing, generation == captureGeneration else { return }
    let bytesPerChunk = 3_200
    let due = min(clip.count, Int((CACurrentMediaTime() - startedAt) / 0.1 + 1) * bytesPerChunk)
    var next = offset
    while next < due {
      let end = min(clip.count, next + bytesPerChunk)
      emitClipChunk(clip.subdata(in: (clip.startIndex + next)..<(clip.startIndex + end)))
      next = end
    }
    guard next < clip.count else {
      SWAE2E.log("capture: mic clip done after \(captureChunkSeq) chunks; silence until stopCapture")
      emitClipSilence(generation: generation)
      return
    }
    audioQueue.asyncAfter(deadline: .now() + 0.1) { [weak self] in
      self?.emitClipChunks(clip, offset: next, startedAt: startedAt, generation: generation)
    }
  }

  /// After the clip the room is quiet: one 100 ms chunk of zeros every 100 ms until the capture
  /// ends. The timer activity is kept (it ends in `finishCapture`) so these stay on time too.
  private func emitClipSilence(generation: UInt64) {
    guard isCapturing, generation == captureGeneration else { return }
    emitClipChunk(Data(count: 3_200))
    audioQueue.asyncAfter(deadline: .now() + 0.1) { [weak self] in
      self?.emitClipSilence(generation: generation)
    }
  }

  private func emitClipChunk(_ chunk: Data) {
    var sumSquares: Double = 0
    chunk.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
      for i in 0..<(chunk.count / 2) {
        let sample = Double(Int16(bitPattern: UInt16(raw[2 * i]) | (UInt16(raw[2 * i + 1]) << 8))) / 32_768.0
        sumSquares += sample * sample
      }
    }
    let rms = sqrt(sumSquares / Double(max(1, chunk.count / 2)))
    let level = min(1.0, rms * 4.2)
    captureChunkSeq += 1
    emit(
      "SWAAudioChunk",
      body: [
        "seq": captureChunkSeq,
        "pcm16Base64": chunk.base64EncodedString(),
        "sampleRate": 16_000,
        "final": false,
        "level": level,
        "rms": rms,
      ]
    )
    emit("SWAAudioLevel", body: ["level": level, "source": "input"])
    emit("swaInputLevel", body: ["level": level])
  }

  private func endClipActivity() {
    if let activity = clipActivity {
      ProcessInfo.processInfo.endActivity(activity)
      clipActivity = nil
    }
  }

  /// Ends the running capture, if any: removes the tap (chunks still in flight from it are
  /// dropped), then emits the capture's single `final` chunk. Safe to call repeatedly.
  private func finishCapture(error: String?) {
    removeInputTap()
    endClipActivity()
    guard isCapturing else { return }
    isCapturing = false
    captureChunkSeq += 1
    emit(
      "SWAAudioChunk",
      body: [
        "seq": captureChunkSeq,
        "pcm16Base64": "",
        "sampleRate": 16_000,
        "final": true,
        "level": 0.0,
        "rms": 0.0,
      ]
    )
    emit("SWAAudioLevel", body: ["level": 0.0, "source": "input"])
    emit("swaInputLevel", body: ["level": 0.0])
    if let error {
      emit("swaAudioState", body: ["capturing": false, "error": error])
    } else {
      emit("swaAudioState", body: ["capturing": false])
    }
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
    engineInputTouched = true
    let inputNode = engine.inputNode

    // Read the format after voice processing is set up: VP changes it (on Macs often to several
    // channels). The tap must use exactly the node's output format or AVAudioEngine raises an
    // exception. 0 Hz means there is no input device (simulator, Mac without a microphone).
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
        // Drop chunks from a tap that was removed (stop, restart, engine rebuild): the capture's
        // final chunk may already have been sent.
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
            "rms": rms,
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

  /// Restarts capture on the current engine after it stopped itself (device change, media
  /// reset). If that fails the capture ends, with its final chunk.
  private func restartCaptureAfterEngineStop() {
    // A clip capture (end-to-end test) does not use the engine.
    guard isCapturing, SWAE2E.micClip == nil else { return }
    do {
      try startCaptureRebuildingOnFailure()
    } catch {
      finishCapture(error: error.localizedDescription)
    }
  }

  // MARK: - Engine

  #if os(iOS)
  /// Sets the category once and activates the session only when it is not already active.
  /// Calling setCategory/setActive for every chunk is a synchronous round trip to the media
  /// server each time and can glitch the running engine.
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
  #endif

  /// Builds a fresh engine when needed. Voice processing must be enabled before the engine
  /// is started and before nodes are connected: enabling it later changes the I/O formats
  /// (on macOS, the device) under existing connections. So turning it on for an engine built
  /// without it means a new engine (at most once per launch, and only if playback ran before
  /// the microphone was ever granted).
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
      endPlayback(reason: "deviceChanged", alwaysEmit: false)
      cueNode?.stop()
      engine.stop()
    }
    cueNode = nil
    cueNodeFormat = nil

    let newEngine = AVAudioEngine()
    let newPlayer = AVAudioPlayerNode()
    var voiceProcessingOn = false
    var inputTouched = false
    // Only touch the input node when an input device exists: an input node without a device
    // can keep the whole engine from starting, which would silence playback too.
    if voiceProcessing && inputAvailable() {
      inputTouched = true
      do {
        try newEngine.inputNode.setVoiceProcessingEnabled(true)
        // Voice processing ducks all other audio hard by default (music, our own cues).
        newEngine.inputNode.voiceProcessingOtherAudioDuckingConfiguration =
          AVAudioVoiceProcessingOtherAudioDuckingConfiguration(enableAdvancedDucking: false, duckingLevel: .min)
        voiceProcessingOn = true
      } catch {
        // Route or device without voice processing: continue without echo cancellation.
        emit("swaAudioState", body: ["voiceProcessing": false, "error": error.localizedDescription])
      }
    }
    newEngine.attach(newPlayer)

    engine = newEngine
    playerNode = newPlayer
    playerConnectedFormat = nil
    // Record what really happened. Playback does not keep asking for voice processing after a
    // failure (voiceProcessingUnavailable), so this cannot cause a rebuild per chunk.
    engineVoiceProcessing = voiceProcessingOn
    engineInputTouched = inputTouched
    if voiceProcessing && !voiceProcessingOn {
      voiceProcessingUnavailable = true
    }
    isEngineConfigured = true
    // Connect the player now (Kokoro's 24kHz) so the graph is complete before the first start.
    try? ensurePlayerConnected(sampleRate: 24_000)
    connectCueNode(sampleRate: Self.cueSampleRate)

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
    // No output device (headless CI runner, Mac with no speakers): connecting to the mixer would
    // raise an Objective-C exception on a 0 Hz output format, so fail soft instead.
    let hardwareOutput = engine.outputNode.outputFormat(forBus: 0)
    guard hardwareOutput.sampleRate > 0, hardwareOutput.channelCount > 0 else {
      throw NSError(
        domain: "SWAAudioBridge",
        code: -4,
        userInfo: [NSLocalizedDescriptionKey: "No audio output device is available"]
      )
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
      // Changing format drops whatever is queued at the old rate; the playback run continues.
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

  // MARK: - Playback state

  /// Called when the queue just ran empty: playback counts as finished only if nothing new is
  /// queued within `playbackDrainDebounce`.
  private func scheduleDrainCheck() {
    drainToken &+= 1
    let token = drainToken
    audioQueue.asyncAfter(deadline: .now() + playbackDrainDebounce) { [weak self] in
      guard let self, token == self.drainToken, self.playbackActive, self.scheduledBuffersCount == 0 else {
        return
      }
      self.playbackActive = false
      self.emitPlaybackEnded(reason: "drained")
      self.scheduleIdleStopIfIdle()
    }
  }

  /// Stops the player and drops everything queued. Emits `SWAPlaybackEnded` when playback was
  /// running, or always with `alwaysEmit`.
  private func endPlayback(reason: String, alwaysEmit: Bool) {
    let wasActive = playbackActive || scheduledBuffersCount > 0
    playbackGeneration &+= 1
    drainToken &+= 1
    scheduledBuffersCount = 0
    playbackActive = false
    if playerNode.isPlaying {
      playerNode.stop()
    }
    playerNode.reset()
    if wasActive || alwaysEmit {
      emitPlaybackEnded(reason: reason)
    }
  }

  private func emitPlaybackEnded(reason: String) {
    SWAE2E.log("playback: ended (\(reason)) after \(playbackRunBytes) bytes")
    playbackRunBytes = 0
    emit("SWAPlaybackEnded", body: ["reason": reason])
    emit("SWAAudioLevel", body: ["level": 0.0, "source": "output"])
    emit("swaOutputLevel", body: ["level": 0.0])
    emit("swaAudioState", body: ["playing": false])
  }

  /// Releases the engine (and on iOS the session) after a quiet period. Any capture or playback
  /// bumps `idleStopToken`, cancelling a pending stop.
  private func scheduleIdleStopIfIdle() {
    guard !isCapturing, scheduledBuffersCount == 0, !playbackActive else { return }
    idleStopToken &+= 1
    let token = idleStopToken
    audioQueue.asyncAfter(deadline: .now() + idleStopDelay) { [weak self] in
      guard let self, token == self.idleStopToken, !self.isCapturing,
            self.scheduledBuffersCount == 0, !self.playbackActive
      else {
        return
      }
      self.playerNode.stop()
      self.cueNode?.stop()
      self.engine.stop()
      #if os(iOS)
      if self.sessionActive && !self.resumeCaptureAfterInterruption {
        // Fails harmlessly (and stays active) if other I/O, such as a feedback cue, is running.
        if (try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])) != nil {
          self.sessionActive = false
        }
      }
      #endif
    }
  }

  // MARK: - Notifications

  /// AVAudioEngine stops itself and posts this when the hardware format or device changes
  /// (AirPods connect or disconnect, Bluetooth HFP switch, default Mac device switched).
  /// Connections are kept, but the input format may differ, so the tap and converter are
  /// recreated and the engine restarted. Capture continues without a final chunk if that works.
  @objc private func handleEngineConfigurationChange(_ notification: Notification) {
    audioQueue.async { [weak self] in
      guard let self else { return }
      guard let changed = notification.object as? AVAudioEngine, changed === self.engine else { return }
      // Already recovered (or restarted by a later call): nothing to do.
      guard !self.engine.isRunning else { return }
      self.logAudio("engine: configuration changed and the engine stopped (capturing: \(self.isCapturing))")
      self.endPlayback(reason: "deviceChanged", alwaysEmit: false)
      self.restartCaptureAfterEngineStop()
      self.scheduleIdleStopIfIdle()
      self.emit("swaAudioState", body: ["routeChanged": true])
    }
  }

  #if os(iOS)
  /// A phone call or Siri takes the audio session: the capture ends (with its final chunk) and
  /// playback stops. When the interruption ends, a capture that was running starts again as a
  /// new capture (seq from 1).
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
        if self.isCapturing {
          self.resumeCaptureAfterInterruption = true
        }
        self.finishCapture(error: nil)
        self.endPlayback(reason: "interrupted", alwaysEmit: false)
        self.emit("swaAudioState", body: ["interrupted": true])
      } else if type == .ended {
        if self.resumeCaptureAfterInterruption {
          self.resumeCaptureAfterInterruption = false
          do {
            try self.startCaptureRebuildingOnFailure()
          } catch {
            self.removeInputTap()
            self.emit("swaAudioState", body: ["capturing": false, "error": error.localizedDescription])
          }
        }
        self.emit("swaAudioState", body: ["interrupted": false])
        self.scheduleIdleStopIfIdle()
      }
    }
  }

  @objc private func handleRouteChange(_ notification: Notification) {
    audioQueue.async { [weak self] in
      guard let self else { return }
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
      if self.playbackActive || self.scheduledBuffersCount > 0 {
        self.playbackGeneration &+= 1
        self.drainToken &+= 1
        self.scheduledBuffersCount = 0
        self.playbackActive = false
        self.emitPlaybackEnded(reason: "interrupted")
      }
      try? self.ensureSessionActive()
      self.rebuildEngine(voiceProcessing: self.isCapturing || self.microphoneAuthorized())
      self.restartCaptureAfterEngineStop()
      self.scheduleIdleStopIfIdle()
      self.emit("swaAudioState", body: ["mediaServicesReset": true])
    }
  }
  #endif

  // MARK: - Logging

  /// Microphone and engine trouble in os_log category `Audio`, public, so a failure that shows
  /// only as "Reconnecting the microphone…" can be read on the device:
  /// `log show --last 15m --predicate 'category == "Audio"' --info`.
  private static let audioLog = Logger(
    subsystem: Bundle.main.bundleIdentifier ?? "SpeakWithAgents",
    category: "Audio"
  )

  private func logAudio(_ line: String) {
    Self.audioLog.notice("\(line, privacy: .public)")
    SWAE2E.log(line)
  }

  /// The error with its domain and code (such as `com.apple.coreaudio.avfaudio -10875`), which
  /// is what tells AVAudioEngine failures apart.
  private static func describe(_ error: Error) -> String {
    let ns = error as NSError
    return "\(ns.domain) \(ns.code): \(ns.localizedDescription)"
  }

  private func emit(_ name: String, body: [String: Any]) {
    guard hasListeners else { return }
    sendEvent(withName: name, body: body)
  }
}
