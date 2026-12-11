import AppKit
import AVFoundation
import Foundation
import React

/// Synthesized in-memory micro-sound cues + subtle Force Touch trackpad haptics
/// for SpeakWithAgents on macOS. Requires zero external audio asset files.
@objc(SWAFeedbackBridge)
open class SWAFeedbackBridge: NSObject {
  private let synthQueue = DispatchQueue(label: "com.speakwithagents.feedback.macos", qos: .userInteractive)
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

  @objc
  public static func requiresMainQueueSetup() -> Bool {
    false
  }

  // MARK: - Exposed Bridge Methods

  @objc
  public func pressToTalkTick() {
    performTrackpadHaptic(.alignment)
    synthQueue.async { [weak self] in
      guard let self else { return }
      self.playSamples(self.synthesizeBreathInhaleClick())
    }
  }

  @objc
  public func bargeInSnap() {
    performTrackpadHaptic(.generic)
    synthQueue.async { [weak self] in
      guard let self else { return }
      self.playSamples(self.synthesizeBargeInCut())
    }
  }

  @objc(waitingChime:)
  public func waitingChime(_ environment: String) {
    let isWork = environment.lowercased() == "work"
    performTrackpadHaptic(.levelChange)
    synthQueue.async { [weak self] in
      guard let self else { return }
      let samples = isWork ? self.synthesizeWorkGlassChime() : self.synthesizePersonalWarmChime()
      self.playSamples(samples)
    }
  }

  @objc
  public func thinkingPulse() {
    synthQueue.async { [weak self] in
      guard let self else { return }
      self.playSamples(self.synthesizeThinkingPulse())
    }
  }

  @objc
  public func actionConfirmTick() {
    performTrackpadHaptic(.alignment)
    synthQueue.async { [weak self] in
      guard let self else { return }
      self.playSamples(self.synthesizeActionConfirmDoubleTick())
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

  // MARK: - Playback & Trackpad Haptics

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

  private func performTrackpadHaptic(_ pattern: NSHapticFeedbackManager.FeedbackPattern) {
    DispatchQueue.main.async {
      NSHapticFeedbackManager.defaultPerformer.perform(pattern, performanceTime: .now)
    }
  }
}

/// Alias module name matching `Native.Device.module("SWAHapticsAndSound")`.
@objc(SWAHapticsAndSound)
public final class SWAHapticsAndSound: SWAFeedbackBridge {}
