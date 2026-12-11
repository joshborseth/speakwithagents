import AVFoundation
import CoreHaptics
import Foundation
import React
import UIKit

/// Synthesized in-memory micro-sound cues + CoreHaptics / UIImpactFeedback choreography
/// for SpeakWithAgents on iOS. Requires zero bundled audio asset files.
@objc(SWAFeedbackBridge)
open class SWAFeedbackBridge: NSObject {
  private let synthQueue = DispatchQueue(label: "com.speakwithagents.feedback.ios", qos: .userInteractive)
  private let sampleRate: Double = 44_100.0
  private lazy var cueFormat = AVAudioFormat(
    commonFormat: .pcmFormatFloat32,
    sampleRate: sampleRate,
    channels: 1,
    interleaved: false
  )!

  private var cueEngine: AVAudioEngine?
  private var cuePlayer: AVAudioPlayerNode?
  /// Touched only on `synthQueue`, like the cue engine itself.
  private var cueIdleToken: UInt64 = 0
  private var hapticEngine: CHHapticEngine?

  // UIKit objects: created lazily and used only on the main thread (the module itself is
  // initialized on a background queue because requiresMainQueueSetup is false).
  private lazy var lightImpact = UIImpactFeedbackGenerator(style: .light)
  private lazy var rigidImpact = UIImpactFeedbackGenerator(style: .rigid)
  private lazy var softImpact = UIImpactFeedbackGenerator(style: .soft)

  public override init() {
    super.init()
    prepareHaptics()
  }

  @objc
  public static func requiresMainQueueSetup() -> Bool {
    false
  }

  // MARK: - Exposed Bridge Methods

  /// Soft tactile tick + subtle low breath-inhale click on press-to-talk.
  @objc
  public func pressToTalkTick() {
    playHaptic(intensity: 0.55, sharpness: 0.42, fallback: .light)
    synthQueue.async { [weak self] in
      guard let self else { return }
      let samples = self.synthesizeBreathInhaleClick()
      self.playSamples(samples)
    }
  }

  /// Crisp rigid haptic snap + dry mute-cut click on barge-in interruption.
  @objc
  public func bargeInSnap() {
    playHaptic(intensity: 0.92, sharpness: 0.95, fallback: .rigid)
    synthQueue.async { [weak self] in
      guard let self else { return }
      let samples = self.synthesizeBargeInCut()
      self.playSamples(samples)
    }
  }

  /// Distinct two-tone waiting chime:
  /// - `"personal"`: warm acoustic fifth (D5 -> A5)
  /// - `"work"`: crisp crystalline glass harmonic (F#5 -> C#6)
  @objc(waitingChime:)
  public func waitingChime(_ environment: String) {
    let env = environment.lowercased()
    let isWork = (env == "work")
    playDoubleHaptic(
      firstIntensity: isWork ? 0.65 : 0.50,
      firstSharpness: isWork ? 0.85 : 0.35,
      secondIntensity: isWork ? 0.78 : 0.62,
      secondSharpness: isWork ? 0.90 : 0.42,
      delay: 0.115
    )
    synthQueue.async { [weak self] in
      guard let self else { return }
      let samples = isWork ? self.synthesizeWorkGlassChime() : self.synthesizePersonalWarmChime()
      self.playSamples(samples)
    }
  }

  /// Ultra-subtle low organic throb cue while host routes across threads.
  @objc
  public func thinkingPulse() {
    playContinuousHaptic(intensity: 0.24, sharpness: 0.15, duration: 0.11)
    synthQueue.async { [weak self] in
      guard let self else { return }
      let samples = self.synthesizeThinkingPulse()
      self.playSamples(samples)
    }
  }

  /// Subtle soft double-tick when a zero-confirmation action receipt lands.
  @objc
  public func actionConfirmTick() {
    playDoubleHaptic(
      firstIntensity: 0.42,
      firstSharpness: 0.52,
      secondIntensity: 0.56,
      secondSharpness: 0.68,
      delay: 0.072
    )
    synthQueue.async { [weak self] in
      guard let self else { return }
      let samples = self.synthesizeActionConfirmDoubleTick()
      self.playSamples(samples)
    }
  }

  // MARK: - In-Memory PCM Synthesis

  private func synthesizeBreathInhaleClick() -> [Float] {
    let duration = 0.036
    let count = Int(sampleRate * duration)
    var out = [Float](repeating: 0, count: count)
    var phase = 0.0
    for i in 0..<count {
      let t = Double(i) / sampleRate
      let u = t / duration
      let freq = 145.0 + 95.0 * u
      phase += 2.0 * .pi * freq / sampleRate
      let attack = min(1.0, t / 0.004)
      let decay = exp(-u * 5.2)
      let breathNoise = Float.random(in: -1...1) * Float(0.03 * exp(-u * 4.0))
      out[i] = Float(sin(phase) * 0.22 * attack * decay) + breathNoise
    }
    return out
  }

  private func synthesizeBargeInCut() -> [Float] {
    let duration = 0.022
    let count = Int(sampleRate * duration)
    var out = [Float](repeating: 0, count: count)
    for i in 0..<count {
      let t = Double(i) / sampleRate
      let u = t / duration
      let click = sin(2.0 * .pi * 1120.0 * t) * exp(-u * 11.0) * 0.24
      let thump = sin(2.0 * .pi * 165.0 * t) * exp(-u * 8.0) * 0.18
      out[i] = Float(click + thump)
    }
    return out
  }

  private func synthesizePersonalWarmChime() -> [Float] {
    // Two-tone warm acoustic chime: D5 (587.33Hz) -> A5 (880.0Hz)
    let totalDuration = 0.52
    let count = Int(sampleRate * totalDuration)
    var out = [Float](repeating: 0, count: count)

    func addWarmNote(start: Double, freq: Double, gain: Double, decayRate: Double) {
      let startIdx = Int(start * sampleRate)
      for i in startIdx..<count {
        let lt = Double(i - startIdx) / sampleRate
        let attack = min(1.0, lt / 0.008)
        let env = attack * exp(-lt * decayRate)
        let f1 = sin(2.0 * .pi * freq * lt)
        let f2 = 0.26 * sin(2.0 * .pi * (freq * 2.0) * lt) * exp(-lt * 4.5)
        let f3 = 0.08 * sin(2.0 * .pi * (freq * 3.0) * lt) * exp(-lt * 7.0)
        out[i] += Float((f1 + f2 + f3) * env * gain)
      }
    }

    addWarmNote(start: 0.0, freq: 587.33, gain: 0.18, decayRate: 7.5)
    addWarmNote(start: 0.115, freq: 880.0, gain: 0.16, decayRate: 6.2)
    return out
  }

  private func synthesizeWorkGlassChime() -> [Float] {
    // Crisp glass harmonic chime: F#5 (739.99Hz) -> C#6 (1108.73Hz)
    let totalDuration = 0.48
    let count = Int(sampleRate * totalDuration)
    var out = [Float](repeating: 0, count: count)

    func addGlassNote(start: Double, freq: Double, gain: Double, decayRate: Double) {
      let startIdx = Int(start * sampleRate)
      for i in startIdx..<count {
        let lt = Double(i - startIdx) / sampleRate
        let attack = min(1.0, lt / 0.003)
        let env = attack * exp(-lt * decayRate)
        let body = sin(2.0 * .pi * freq * lt)
        let shimmer = 0.22 * sin(2.0 * .pi * (freq * 2.756) * lt) * exp(-lt * 11.0)
        let air = 0.09 * sin(2.0 * .pi * (freq * 4.0) * lt) * exp(-lt * 15.0)
        out[i] += Float((body + shimmer + air) * env * gain)
      }
    }

    addGlassNote(start: 0.0, freq: 739.99, gain: 0.15, decayRate: 9.0)
    addGlassNote(start: 0.105, freq: 1108.73, gain: 0.14, decayRate: 7.5)
    return out
  }

  private func synthesizeThinkingPulse() -> [Float] {
    let duration = 0.12
    let count = Int(sampleRate * duration)
    var out = [Float](repeating: 0, count: count)
    var phase = 0.0
    for i in 0..<count {
      let t = Double(i) / sampleRate
      let u = t / duration
      let freq = 92.0 - 24.0 * u
      phase += 2.0 * .pi * freq / sampleRate
      let env = sin(.pi * u) * sin(.pi * u)
      out[i] = Float(sin(phase) * env * 0.14)
    }
    return out
  }

  private func synthesizeActionConfirmDoubleTick() -> [Float] {
    let duration = 0.14
    let count = Int(sampleRate * duration)
    var out = [Float](repeating: 0, count: count)

    func addTick(start: Double, freq: Double, gain: Double) {
      let startIdx = Int(start * sampleRate)
      let tickLen = Int(0.024 * sampleRate)
      let endIdx = min(count, startIdx + tickLen)
      for i in startIdx..<endIdx {
        let lt = Double(i - startIdx) / sampleRate
        let attack = min(1.0, lt / 0.002)
        let env = attack * exp(-lt * 165.0)
        out[i] += Float(sin(2.0 * .pi * freq * lt) * env * gain)
      }
    }

    addTick(start: 0.0, freq: 640.0, gain: 0.16)
    addTick(start: 0.072, freq: 840.0, gain: 0.18)
    return out
  }

  // MARK: - Playback Engine

  private func playSamples(_ rawSamples: [Float]) {
    guard !rawSamples.isEmpty else { return }
    let count = rawSamples.count
    // Short linear fade to exact silence at the end: the chimes are still ringing when their
    // buffers end, and a hard cut there is an audible click.
    var samples = rawSamples
    let fadeLength = max(1, min(count, Int(sampleRate * 0.008)))
    let fadeStart = count - fadeLength
    for i in fadeStart..<count {
      samples[i] *= Float(count - 1 - i) / Float(fadeLength)
    }
    // While the microphone is capturing, play through the voice engine: echo cancellation then
    // removes the cue from what the microphone sends, so it cannot look like speech.
    if SWAAudioBridge.playCueThroughVoiceEngine(samples, sampleRate: sampleRate) {
      return
    }
    do {
      if cueEngine == nil || cuePlayer == nil {
        let engine = AVAudioEngine()
        // No output device (headless CI runner, Mac with no speakers): connecting to the mixer
        // would raise an Objective-C exception on a 0 Hz output format. Skip the cue.
        let hardwareOutput = engine.outputNode.outputFormat(forBus: 0)
        guard hardwareOutput.sampleRate > 0, hardwareOutput.channelCount > 0 else { return }
        let player = AVAudioPlayerNode()
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: cueFormat)
        cueEngine = engine
        cuePlayer = player
      }
      guard let engine = cueEngine, let player = cuePlayer else { return }
      if !engine.isRunning {
        try engine.start()
      }
      guard let buffer = AVAudioPCMBuffer(
        pcmFormat: cueFormat,
        frameCapacity: AVAudioFrameCount(count)
      ),
        let ptr = buffer.floatChannelData?[0]
      else { return }
      buffer.frameLength = AVAudioFrameCount(count)
      for i in 0..<count {
        ptr[i] = samples[i]
      }
      player.scheduleBuffer(buffer, at: nil, options: [], completionHandler: nil)
      // Always call play(): after the engine stopped (idle stop, or a configuration change when
      // the voice engine switches devices or turns on voice processing) the node must be started
      // again, and play() on a node that is already playing has no effect.
      player.play()
      scheduleCueIdleStop(after: Double(count) / sampleRate + 1.5)
    } catch {
      // Cue playback is non-critical. Drop the engine so the next cue builds a fresh one
      // (needed after the media server resets, which invalidates every audio object).
      NSLog("[SWAFeedback] cue playback unavailable: %@", error.localizedDescription)
      cuePlayer?.stop()
      cueEngine?.stop()
      cuePlayer = nil
      cueEngine = nil
    }
  }

  /// Stops the cue engine shortly after the last cue, so it does not keep audio I/O running
  /// (and, on iPhone, the audio session busy) between cues.
  private func scheduleCueIdleStop(after delay: TimeInterval) {
    cueIdleToken &+= 1
    let token = cueIdleToken
    synthQueue.asyncAfter(deadline: .now() + delay) { [weak self] in
      guard let self, token == self.cueIdleToken else { return }
      self.cuePlayer?.stop()
      self.cueEngine?.stop()
    }
  }

  // MARK: - CoreHaptics + UIImpactFeedbackGenerator

  private func prepareHaptics() {
    guard CHHapticEngine.capabilitiesForHardware().supportsHaptics else { return }
    do {
      let engine = try CHHapticEngine()
      engine.playsHapticsOnly = true
      engine.resetHandler = { [weak self] in
        try? self?.hapticEngine?.start()
      }
      try engine.start()
      hapticEngine = engine
    } catch {
      hapticEngine = nil
    }
  }

  private enum FallbackImpact {
    case light
    case rigid
    case soft
  }

  private func playHaptic(intensity: Float, sharpness: Float, fallback: FallbackImpact) {
    if let engine = hapticEngine {
      do {
        try engine.start()
        let event = CHHapticEvent(
          eventType: .hapticTransient,
          parameters: [
            CHHapticEventParameter(parameterID: .hapticIntensity, value: intensity),
            CHHapticEventParameter(parameterID: .hapticSharpness, value: sharpness),
          ],
          relativeTime: 0
        )
        let pattern = try CHHapticPattern(events: [event], parameters: [])
        let player = try engine.makePlayer(with: pattern)
        try player.start(atTime: CHHapticTimeImmediate)
        return
      } catch {
        // Fall through to UIImpactFeedbackGenerator
      }
    }
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      switch fallback {
      case .light:
        self.lightImpact.prepare()
        self.lightImpact.impactOccurred()
      case .rigid:
        self.rigidImpact.prepare()
        self.rigidImpact.impactOccurred()
      case .soft:
        self.softImpact.prepare()
        self.softImpact.impactOccurred()
      }
    }
  }

  private func playDoubleHaptic(
    firstIntensity: Float,
    firstSharpness: Float,
    secondIntensity: Float,
    secondSharpness: Float,
    delay: TimeInterval
  ) {
    if let engine = hapticEngine {
      do {
        try engine.start()
        let e1 = CHHapticEvent(
          eventType: .hapticTransient,
          parameters: [
            CHHapticEventParameter(parameterID: .hapticIntensity, value: firstIntensity),
            CHHapticEventParameter(parameterID: .hapticSharpness, value: firstSharpness),
          ],
          relativeTime: 0
        )
        let e2 = CHHapticEvent(
          eventType: .hapticTransient,
          parameters: [
            CHHapticEventParameter(parameterID: .hapticIntensity, value: secondIntensity),
            CHHapticEventParameter(parameterID: .hapticSharpness, value: secondSharpness),
          ],
          relativeTime: delay
        )
        let pattern = try CHHapticPattern(events: [e1, e2], parameters: [])
        let player = try engine.makePlayer(with: pattern)
        try player.start(atTime: CHHapticTimeImmediate)
        return
      } catch {
        // Fall through to UIImpactFeedbackGenerator
      }
    }
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.lightImpact.impactOccurred()
      DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
        self?.softImpact.impactOccurred()
      }
    }
  }

  private func playContinuousHaptic(intensity: Float, sharpness: Float, duration: TimeInterval) {
    if let engine = hapticEngine {
      do {
        try engine.start()
        let event = CHHapticEvent(
          eventType: .hapticContinuous,
          parameters: [
            CHHapticEventParameter(parameterID: .hapticIntensity, value: intensity),
            CHHapticEventParameter(parameterID: .hapticSharpness, value: sharpness),
          ],
          relativeTime: 0,
          duration: duration
        )
        let pattern = try CHHapticPattern(events: [event], parameters: [])
        let player = try engine.makePlayer(with: pattern)
        try player.start(atTime: CHHapticTimeImmediate)
        return
      } catch {
        // Fall through
      }
    }
    DispatchQueue.main.async { [weak self] in
      self?.softImpact.impactOccurred(intensity: 0.45)
    }
  }
}

/// Alias module name matching `Native.Device.module("SWAHapticsAndSound")`.
@objc(SWAHapticsAndSound)
public final class SWAHapticsAndSound: SWAFeedbackBridge {}
