import AppKit
import EffectUINative
import QuartzCore
import os

/// Nocturne Living Tangle: native CoreGraphics neural creature view
/// registered with `@effect/ui-native`'s `EffectUI.register`.
///
/// A port of the canvas renderer in `design/mockups/nocturne-d-synapse.html`:
/// a tightly packed 96-node organic 3D neural ball wrapped in 52 coiled
/// writhing filaments around a shadowy inner core, driven by voice phase,
/// real-time audio level, a waiting heartbeat and the active speaker's
/// movement signature.
///
/// Rendering: Core Graphics in `draw(_:)`, recorded on the main thread and
/// rasterized off the main thread (`drawsAsynchronously`) at the window's
/// backing scale. The view is flipped so its math matches UIKit's.
///
/// Keep this file in step with the iOS copy in
/// `ios/SpeakWithAgents/SWALivingTangleView.swift`: only the sections
/// marked "Platform" differ.
@MainActor
public final class SWALivingTangleView: NSView, EffectUIHostedView {
  public static let viewName = "SWALivingTangle"

  public static let registeredProps: [String] = [
    "phase",
    "colorHex",
    "accentHex",
    "level",
    "breathRate",
    "tightness",
    "sparkRate",
    "twitchiness",
    "writheSpeed",
    "waiting",
  ]

  public static func register() {
    EffectUI.register(viewName, props: registeredProps) { ctx in
      SWALivingTangleView(ctx)
    }
  }

  // MARK: - Simulation Types

  /// The `VoicePhase` literals from `packages/protocol/src/Domain.ts`
  /// ("Offline", "Muted", "Listening", "Hearing", "Thinking", "HostSpeaking",
  /// "AgentSpeaking"; "Muted" rests as idle), plus the mockup's state names.
  private enum Mode: Equatable {
    case idle
    case listening
    case handsFree
    case thinking
    case hostSpeaking
    case agentSpeaking
    case waiting
    case offline

    static func parse(_ raw: Any) -> Mode {
      guard let name = raw as? String else { return .idle }
      switch name.lowercased() {
      case "listening", "hearing": return .listening
      case "handsfree", "hands-free": return .handsFree
      case "thinking": return .thinking
      case "hostspeaking", "host": return .hostSpeaking
      case "agentspeaking", "agent", "speaking": return .agentSpeaking
      case "waiting": return .waiting
      case "offline", "error": return .offline
      default: return .idle
      }
    }
  }

  private struct RGB {
    var r: CGFloat
    var g: CGFloat
    var b: CGFloat

    static func mix(_ a: RGB, _ b: RGB, _ t: CGFloat) -> RGB {
      let f = max(0, min(1, t))
      return RGB(
        r: a.r + (b.r - a.r) * f,
        g: a.g + (b.g - a.g) * f,
        b: a.b + (b.b - a.b) * f
      )
    }

    static func fromHex(_ hex: String?) -> RGB? {
      guard var raw = hex?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
        return nil
      }
      if raw.hasPrefix("#") {
        raw.removeFirst()
      }
      guard raw.count == 6, let val = UInt32(raw, radix: 16) else {
        return nil
      }
      return RGB(
        r: CGFloat((val >> 16) & 0xFF) / 255.0,
        g: CGFloat((val >> 8) & 0xFF) / 255.0,
        b: CGFloat(val & 0xFF) / 255.0
      )
    }

    func cgColor(alpha: CGFloat) -> CGColor {
      CGColor(srgbRed: r, green: g, blue: b, alpha: max(0, min(1, alpha)))
    }
  }

  private struct Node {
    let bx: CGFloat
    let by: CGFloat
    let bz: CGFloat
    let p1: CGFloat
    let p2: CGFloat
    let p3: CGFloat
    let f1: CGFloat
    let f2: CGFloat
    let size: CGFloat
    var x: CGFloat = 0
    var y: CGFloat = 0
    var z: CGFloat = 0
    var sx: CGFloat = 0
    var sy: CGFloat = 0
    var sc: CGFloat = 1
    var charge: CGFloat = 0
  }

  private struct Edge {
    let a: Int
    let b: Int
    let bend: CGFloat
    let wobP: CGFloat
    let wobF: CGFloat
    let weight: CGFloat
  }

  private struct Filament {
    let pts: Int
    let basePhi: CGFloat
    let baseTilt: CGFloat
    let rLoop: CGFloat
    let twist: CGFloat
    let seedP: CGFloat
    let stray: Bool
    let freq: CGFloat
    let width: CGFloat
  }

  private struct Spark {
    var edgeIndex: Int
    var dir: Int
    var t: CGFloat
    var speed: CGFloat
    var active: Bool
  }

  private struct TwitchState {
    var x: CGFloat = 0.4
    var y: CGFloat = -0.2
    var z: CGFloat = 0.5
    var power: CGFloat = 0
    var nextAt: Double = 2.2
  }

  private struct SimTargets {
    let rgb: RGB
    let rgb2: RGB
    let level: CGFloat
    let energy: CGFloat
    let tight: CGFloat
    let glow: CGFloat
    let spin: CGFloat
  }

  // MARK: - Constants

  private static let nodeCount = 96
  private static let threadCount = 52
  private static let sparkCapacity = 28
  /// A `level` prop above the noise floor counts as live audio for this long.
  private static let liveLevelWindow: Double = 1.2
  /// Launch argument `-swa.forceMotion YES` (or the same user default):
  /// animate at 60 fps regardless of Reduce Motion, Low Power Mode, heat or
  /// window occlusion. For CI smoke tests.
  public static let forceMotionKey = "swa.forceMotion"
  private static let log = Logger(
    subsystem: Bundle.main.bundleIdentifier ?? "SpeakWithAgents",
    category: "LivingTangle"
  )

  private static let defaultIdleRGB = RGB(r: 176 / 255, g: 188 / 255, b: 236 / 255)
  private static let defaultAccentRGB = RGB(r: 238 / 255, g: 176 / 255, b: 196 / 255)
  private static let offlineRGB = RGB(r: 104 / 255, g: 106 / 255, b: 118 / 255)
  private static let offlineAccentRGB = RGB(r: 86 / 255, g: 88 / 255, b: 98 / 255)
  private static let listeningAccentRGB = RGB(r: 156 / 255, g: 224 / 255, b: 255 / 255)
  private static let handsFreeAccentRGB = RGB(r: 165 / 255, g: 232 / 255, b: 255 / 255)
  private static let thinkingAccentRGB = RGB(r: 255 / 255, g: 128 / 255, b: 68 / 255)
  private static let hostSpeakingAccentRGB = RGB(r: 218 / 255, g: 182 / 255, b: 255 / 255)
  private static let speakingTintRGB = RGB(r: 1, g: 232 / 255, b: 224 / 255)
  private static let waitingAccentRGB = RGB(r: 255 / 255, g: 196 / 255, b: 148 / 255)
  private static let whiteRGB = RGB(r: 1, g: 1, b: 1)
  private static let warmWhiteRGB = RGB(r: 1, g: 250 / 255, b: 252 / 255)
  private static let haloWhiteRGB = RGB(r: 1, g: 252 / 255, b: 1)
  private static let deepCoreTintRGB = RGB(r: 8 / 255, g: 4 / 255, b: 14 / 255)
  private static let voidCenterRGB = RGB(r: 2 / 255, g: 2 / 255, b: 4 / 255)
  private static let voidMidRGB = RGB(r: 4 / 255, g: 4 / 255, b: 9 / 255)

  // MARK: - Props State

  private let ctx: EffectUIContext
  private var mode: Mode = .idle
  private var propPrimaryRGB: RGB = defaultIdleRGB
  private var propAccentRGB: RGB?
  private var propLevel: CGFloat = 0
  private var lastLiveLevelAt: Double = -100
  private var breathRate: CGFloat = 1.0
  private var tightnessSignature: CGFloat = 1.0
  private var sparkRate: CGFloat = 1.0
  private var twitchiness: CGFloat = 1.0
  private var writheSpeed: CGFloat = 1.0
  private var isWaiting: Bool = false

  // MARK: - Simulation State

  private var nodes: [Node] = []
  private var edges: [Edge] = []
  private var threads: [Filament] = []
  private var sparks: [Spark] = []
  private var twitch = TwitchState()
  private var adjacentEdges: [[Int]] = []

  private var curRGB: RGB = defaultIdleRGB
  private var curRGB2: RGB = defaultAccentRGB
  private var curLevel: CGFloat = 0.06
  private var curEnergy: CGFloat = 0.36
  private var curTight: CGFloat = 1.0
  private var curGlow: CGFloat = 0.75
  private var rotY: CGFloat = 0.2
  private var rotX: CGFloat = 0.12
  private var simPhase: CGFloat = 0
  private var gazeX: CGFloat = 0
  private var gazeY: CGFloat = 0
  /// Seconds of animation; starts at the mockup's first frame (t = 1.4).
  private var simTime: Double = 1.4
  /// Breathing phase, advanced by `dt * breathRate` so a new speaker's
  /// breath rate changes the tempo without a jump in the breath.
  private var breathPhase: Double = 1.4
  private var lastTimestamp: CFTimeInterval = 0

  private var displayLink: CADisplayLink?
  private var appliedFrameRate: Float = 0
  private let forceMotion = UserDefaults.standard.bool(forKey: "swa.forceMotion")
  private var framesDrawn = 0
  private var lastDrawAt: CFTimeInterval = 0
  private var frameRateCheckAt: Double = 0
  private let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()

  // MARK: - DisplayLink Weak Proxy

  /// A display link retains its target; the proxy keeps that from retaining the view.
  private final class DisplayLinkProxy: NSObject {
    weak var owner: SWALivingTangleView?
    init(_ owner: SWALivingTangleView) { self.owner = owner }
    @objc func tick(_ link: CADisplayLink) {
      MainActor.assumeIsolated {
        owner?.onDisplayLink(timestamp: link.timestamp)
      }
    }
  }

  // MARK: - Platform: Lifecycle (AppKit)

  /// True while AppKit reports the window fully covered, minimized or hidden.
  private var windowOccluded = false

  public init(_ ctx: EffectUIContext) {
    self.ctx = ctx
    super.init(frame: .zero)
    wantsLayer = true
    layerContentsRedrawPolicy = .onSetNeedsDisplay
    layer?.backgroundColor = NSColor.clear.cgColor
    layer?.isOpaque = false
    layer?.drawsAsynchronously = true
    // Decorative: the phase is spoken and shown as text elsewhere.
    setAccessibilityElement(false)
    buildGeometry()
    stepSimulation(dt: 0.016, t: simTime)
    NSWorkspace.shared.notificationCenter.addObserver(
      self,
      selector: #selector(reduceMotionChanged),
      name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification,
      object: nil
    )
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    nil
  }

  deinit {
    displayLink?.invalidate()
  }

  /// Top-left origin, as UIKit and the mockup's canvas.
  public override var isFlipped: Bool {
    true
  }

  public override var isOpaque: Bool {
    false
  }

  public override var intrinsicContentSize: NSSize {
    NSSize(width: 304, height: 304)
  }

  public override func setFrameSize(_ newSize: NSSize) {
    super.setFrameSize(newSize)
    needsDisplay = true
  }

  public override func viewWillMove(toWindow newWindow: NSWindow?) {
    super.viewWillMove(toWindow: newWindow)
    if let oldWindow = window {
      NotificationCenter.default.removeObserver(
        self,
        name: NSWindow.didChangeOcclusionStateNotification,
        object: oldWindow
      )
    }
  }

  public override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    // Assume visible until AppKit says otherwise: the notification arrives
    // when the window's occlusion changes.
    windowOccluded = false
    if let window = window {
      NotificationCenter.default.addObserver(
        self,
        selector: #selector(occlusionChanged),
        name: NSWindow.didChangeOcclusionStateNotification,
        object: window
      )
      needsDisplay = true
    }
    updateAnimationState()
  }

  @objc private func occlusionChanged() {
    windowOccluded = !(window?.occlusionState.contains(.visible) ?? false)
    updateAnimationState()
  }

  private var systemReduceMotion: Bool {
    NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
  }

  /// Why the frame loop must not run now, or nil when it may.
  private func animationBlocker() -> String? {
    if window == nil { return "no-window" }
    if forceMotion { return nil }
    if reduceMotion { return "reduce-motion" }
    if windowOccluded { return "occluded" }
    return nil
  }

  private func occlusionDescription() -> String {
    guard let window = window else { return "none" }
    return window.occlusionState.contains(.visible) ? "visible" : "not-visible"
  }

  private func requestRedraw() {
    needsDisplay = true
  }

  @objc private func reduceMotionChanged() {
    updateAnimationState()
  }

  /// `NSView.displayLink(target:selector:)` (macOS 14) follows the display
  /// the view is on and does not fire while the view is hidden or off screen.
  private func makeDisplayLink(_ proxy: DisplayLinkProxy) -> CADisplayLink {
    displayLink(target: proxy, selector: #selector(DisplayLinkProxy.tick(_:)))
  }

  public override func draw(_ dirtyRect: NSRect) {
    guard let g = NSGraphicsContext.current?.cgContext else { return }
    renderFrame(in: g)
  }

  // MARK: - EffectUIHostedView

  public func update(_ changed: [String: Any]) {
    let previousMode = mode
    if let raw = changed["phase"] {
      mode = Mode.parse(raw)
    }
    if let raw = changed["colorHex"] {
      if let hex = raw as? String, let parsed = RGB.fromHex(hex) {
        propPrimaryRGB = parsed
      } else if raw is NSNull {
        propPrimaryRGB = Self.defaultIdleRGB
      }
    }
    if let raw = changed["accentHex"] {
      if let hex = raw as? String, let parsed = RGB.fromHex(hex) {
        propAccentRGB = parsed
      } else {
        propAccentRGB = nil
      }
    }
    if let raw = changed["level"] {
      propLevel = Self.number(raw, default: 0, 0, 1)
      if propLevel > 0.02 {
        lastLiveLevelAt = simTime
      }
    }
    if let raw = changed["breathRate"] {
      breathRate = Self.number(raw, default: 1.0, 0.25, 3.0)
    }
    if let raw = changed["tightness"] {
      tightnessSignature = Self.number(raw, default: 1.0, 0.72, 1.35)
    }
    if let raw = changed["sparkRate"] {
      sparkRate = Self.number(raw, default: 1.0, 0.15, 3.0)
    }
    if let raw = changed["twitchiness"] {
      twitchiness = Self.number(raw, default: 1.0, 0.0, 3.0)
    }
    if let raw = changed["writheSpeed"] {
      writheSpeed = Self.number(raw, default: 1.0, 0.2, 3.0)
    }
    if let raw = changed["waiting"] {
      isWaiting = (raw as? NSNumber)?.boolValue ?? false
    }

    if mode != previousMode {
      applyFrameRate()
    }
    // While the loop is not running (before the view is in a window, under
    // Reduce Motion, or while occluded) draw a still frame of the new state.
    // The audio level alone does not redraw: a level stream would otherwise
    // turn the still frame back into an animation.
    if displayLink == nil && changed.keys.contains(where: { $0 != "level" }) {
      settleToStillFrame()
    }
  }

  // MARK: - Animation Loop

  private var reduceMotion: Bool {
    !forceMotion && systemReduceMotion
  }

  /// Starts or stops the frame loop. Whenever the loop is not running the
  /// view still shows a correct still frame of the current state.
  private func updateAnimationState() {
    if let blocker = animationBlocker() {
      let action = displayLink == nil ? "skip" : "stop"
      stopDisplayLink()
      logLoop(action, reason: blocker)
      settleToStillFrame()
    } else if displayLink == nil {
      startDisplayLink()
      logLoop("start", reason: "ok")
    }
  }

  private func logLoop(_ action: String, reason: String) {
    let info = ProcessInfo.processInfo
    let windowText = Self.yesNo(window != nil)
    let occlusionText = occlusionDescription()
    let reduceText = Self.onOff(systemReduceMotion)
    let forceText = Self.onOff(forceMotion)
    let lowPowerText = Self.onOff(info.isLowPowerModeEnabled)
    let thermalText = String(info.thermalState.rawValue)
    let linkText = displayLink == nil ? "none" : "created"
    let fpsText = String(Int(appliedFrameRate))
    let sizeText = Self.sizeText(bounds.size)
    let line = "loop \(action) reason=\(reason) window=\(windowText) occlusion=\(occlusionText) reduceMotion=\(reduceText) forceMotion=\(forceText) lowPower=\(lowPowerText) thermal=\(thermalText) link=\(linkText) fps=\(fpsText) bounds=\(sizeText)"
    Self.log.notice("\(line, privacy: .public)")
  }

  private func logFrameIfNeeded() {
    framesDrawn += 1
    let now = CACurrentMediaTime()
    let drawDt = lastDrawAt > 0 ? now - lastDrawAt : 0
    lastDrawAt = now
    guard framesDrawn <= 3 || framesDrawn % 600 == 0 else { return }
    let countText = String(framesDrawn)
    let dtText = String(format: "%.4f", drawDt)
    let sizeText = Self.sizeText(bounds.size)
    let modeText = String(describing: mode)
    let fpsText = String(Int(appliedFrameRate))
    let animatingText = Self.yesNo(displayLink != nil)
    let line = "frame n=\(countText) dt=\(dtText) bounds=\(sizeText) mode=\(modeText) fps=\(fpsText) animating=\(animatingText)"
    Self.log.notice("\(line, privacy: .public)")
  }

  private static func yesNo(_ value: Bool) -> String {
    value ? "yes" : "no"
  }

  private static func onOff(_ value: Bool) -> String {
    value ? "on" : "off"
  }

  private static func sizeText(_ size: CGSize) -> String {
    let w = size.width.isFinite ? Int(size.width.rounded()) : -1
    let h = size.height.isFinite ? Int(size.height.rounded()) : -1
    return String(w) + "x" + String(h)
  }

  private func startDisplayLink() {
    guard displayLink == nil else { return }
    let link = makeDisplayLink(DisplayLinkProxy(self))
    displayLink = link
    appliedFrameRate = 0
    applyFrameRate()
    link.add(to: .main, forMode: .common)
    lastTimestamp = 0
  }

  private func stopDisplayLink() {
    displayLink?.invalidate()
    displayLink = nil
    lastTimestamp = 0
  }

  /// 120 fps while the creature is actively reacting, 60 while it idles,
  /// 30 in Low Power Mode or when the device is hot; 60 under `forceMotion`.
  private func applyFrameRate() {
    guard let link = displayLink else { return }
    let info = ProcessInfo.processInfo
    let thermal = info.thermalState
    let rate: Float
    if forceMotion {
      rate = 60
    } else if info.isLowPowerModeEnabled || thermal == .serious || thermal == .critical {
      rate = 30
    } else {
      switch mode {
      case .idle, .waiting, .offline:
        rate = 60
      case .listening, .handsFree, .thinking, .hostSpeaking, .agentSpeaking:
        rate = 120
      }
    }
    guard rate != appliedFrameRate else { return }
    appliedFrameRate = rate
    link.preferredFrameRateRange = CAFrameRateRange(minimum: min(30, rate), maximum: rate, preferred: rate)
  }

  private func onDisplayLink(timestamp: CFTimeInterval) {
    if lastTimestamp == 0 {
      lastTimestamp = timestamp
      return
    }
    let dt = min(0.04, max(0.001, timestamp - lastTimestamp))
    lastTimestamp = timestamp
    simTime += dt
    if simTime >= frameRateCheckAt {
      frameRateCheckAt = simTime + 2
      applyFrameRate()
    }
    stepSimulation(dt: dt, t: simTime)
    requestRedraw()
  }

  /// Still frame (Reduce Motion, occluded, not yet in a window): snap to the
  /// current phase's look and draw it, as the mockup does under
  /// `prefers-reduced-motion`.
  private func settleToStillFrame() {
    let target = computeTargets(t: simTime)
    curRGB = target.rgb
    curRGB2 = target.rgb2
    curLevel = target.level
    curEnergy = target.energy
    curTight = target.tight
    curGlow = target.glow
    twitch.power = 0
    for i in 0..<nodes.count {
      nodes[i].charge = 0
    }
    stepSimulation(dt: 0, t: simTime)
    requestRedraw()
  }

  // MARK: - Geometry Generation (matches nocturne-d-synapse.html)

  private func buildGeometry() {
    var seed: Int64 = 4219
    func rand() -> CGFloat {
      seed = (seed * 16807) % 2147483647
      return CGFloat(seed - 1) / 2147483646.0
    }

    let golden = CGFloat.pi * (3.0 - sqrt(5.0))
    nodes.removeAll(keepingCapacity: true)
    nodes.reserveCapacity(Self.nodeCount)

    for i in 0..<Self.nodeCount {
      let y0 = 1.0 - ((CGFloat(i) + 0.5) / CGFloat(Self.nodeCount)) * 2.0
      let radAtY = sqrt(max(0, 1.0 - y0 * y0))
      let theta = golden * CGFloat(i)
      let rShell = 0.34 + pow(rand(), 0.65) * 0.56
      let lobe = 1.0 + 0.08 * sin(theta * 2.0 + 0.4) * radAtY + 0.05 * cos(y0 * 4.0)
      let r = rShell * lobe
      nodes.append(
        Node(
          bx: cos(theta) * radAtY * r,
          by: y0 * r * 0.96,
          bz: sin(theta) * radAtY * r,
          p1: rand() * 6.28,
          p2: rand() * 6.28,
          p3: rand() * 6.28,
          f1: 0.6 + rand() * 1.1,
          f2: 0.5 + rand() * 0.9,
          size: 0.9 + rand() * 1.7
        )
      )
    }

    edges.removeAll(keepingCapacity: true)
    adjacentEdges = Array(repeating: [], count: Self.nodeCount)
    var seen = Set<Int>()
    for i in 0..<Self.nodeCount {
      var dists: [(Int, CGFloat)] = []
      dists.reserveCapacity(Self.nodeCount - 1)
      let ni = nodes[i]
      for j in 0..<Self.nodeCount where i != j {
        let nj = nodes[j]
        let dx = ni.bx - nj.bx
        let dy = ni.by - nj.by
        let dz = ni.bz - nj.bz
        dists.append((j, dx * dx + dy * dy + dz * dz))
      }
      dists.sort { $0.1 < $1.1 }
      let crossIdx = min(dists.count - 1, 8 + Int(floor(rand() * 8.0)))
      let picks = [dists[0].0, dists[1].0, dists[2].0, dists[3].0, dists[crossIdx].0]
      for j in picks {
        let key = i < j ? i * 1000 + j : j * 1000 + i
        if seen.contains(key) { continue }
        seen.insert(key)
        let edgeIdx = edges.count
        edges.append(
          Edge(
            a: i,
            b: j,
            bend: (rand() - 0.5) * 0.42,
            wobP: rand() * 6.28,
            wobF: 1.0 + rand() * 1.8,
            weight: 0.45 + rand() * 0.95
          )
        )
        adjacentEdges[i].append(edgeIdx)
        adjacentEdges[j].append(edgeIdx)
      }
    }

    threads.removeAll(keepingCapacity: true)
    threads.reserveCapacity(Self.threadCount)
    for k in 0..<Self.threadCount {
      let stray = k < 10
      let basePhi = rand() * CGFloat.pi * 2.0
      let baseTilt = (rand() - 0.5) * CGFloat.pi
      let rLoop = 0.44 + rand() * 0.46
      let twist = (rand() > 0.5 ? 1.0 : -1.0) * (1.8 + rand() * 3.0)
      let seedP = rand() * 6.28
      let freq = 0.7 + rand() * 1.4
      let width = stray ? 0.52 : (0.55 + rand() * 0.95)
      threads.append(
        Filament(
          pts: 11,
          basePhi: basePhi,
          baseTilt: baseTilt,
          rLoop: rLoop,
          twist: twist,
          seedP: seedP,
          stray: stray,
          freq: freq,
          width: width
        )
      )
    }

    sparks.removeAll(keepingCapacity: true)
    sparks.reserveCapacity(Self.sparkCapacity)
    for _ in 0..<Self.sparkCapacity {
      let edgeIdx = Int(floor(rand() * CGFloat(edges.count))) % max(1, edges.count)
      let dir = rand() > 0.5 ? 1 : -1
      let t = rand()
      let speed = 0.9 + rand() * 1.6
      sparks.append(Spark(edgeIndex: edgeIdx, dir: dir, t: t, speed: speed, active: true))
    }
  }

  // MARK: - Simulation Step

  private var hasLiveLevel: Bool {
    simTime - lastLiveLevelAt < Self.liveLevelWindow
  }

  /// The mockup's stand-in voice envelope, used while no live audio level arrives.
  private func syntheticVoice(_ t: Double, seed: Double) -> CGFloat {
    let gate: Double = (sin(t * 0.88 + seed) + sin(t * 0.41 + seed * 2.0)) > -0.82 ? 1.0 : 0.1
    let syl = pow(abs(sin(t * 4.8 + seed)), 1.3) * 0.62 + abs(sin(t * 11.2 + seed * 3.0)) * 0.38
    return CGFloat(min(1.0, gate * syl * (0.82 + 0.18 * sin(t * 1.7 + seed))))
  }

  private func heartbeat(_ t: Double) -> CGFloat {
    let cycle = (t * 0.9).truncatingRemainder(dividingBy: 1.0)
    let lub = exp(-pow((cycle - 0.14) / 0.045, 2.0))
    let dub = exp(-pow((cycle - 0.30) / 0.055, 2.0)) * 0.72
    return CGFloat(lub + dub)
  }

  /// The mockup's `targets(t)`, with the live audio level in place of the
  /// synthetic voice and the speaker's colors from props.
  private func computeTargets(t: Double) -> SimTargets {
    let baseRGB = mode == .offline ? Self.offlineRGB : propPrimaryRGB
    var rgb2 = propAccentRGB ?? RGB.mix(baseRGB, Self.defaultAccentRGB, 0.34)
    var level: CGFloat = 0.06
    var energy: CGFloat = 0.34
    var tight: CGFloat = 1.0
    var glow: CGFloat = 0.76
    var spin: CGFloat = 0.16
    let live = hasLiveLevel

    switch mode {
    case .listening:
      let v = live ? propLevel : syntheticVoice(t, seed: 1.0)
      level = 0.22 + 0.78 * v
      energy = 1.05 + level * 0.7
      tight = 0.90 + level * 0.10
      glow = 0.94
      spin = 0.28
      rgb2 = Self.listeningAccentRGB

    case .handsFree:
      let v = live ? propLevel : syntheticVoice(t * 0.75, seed: 7.0)
      level = 0.14 + 0.45 * v
      energy = 0.62
      tight = 0.96 + level * 0.08
      glow = 0.82
      spin = 0.22
      rgb2 = Self.handsFreeAccentRGB

    case .thinking:
      level = 0.38
      energy = 2.15
      tight = 0.88
      glow = 1.0
      spin = 0.72
      rgb2 = Self.thinkingAccentRGB

    case .hostSpeaking:
      let v = live ? propLevel : syntheticVoice(t, seed: 3.0)
      level = 0.14 + 0.76 * v
      energy = 0.95
      tight = 0.96 + level * 0.14
      glow = 0.94
      spin = 0.24
      rgb2 = propAccentRGB ?? Self.hostSpeakingAccentRGB

    case .agentSpeaking:
      let v = live ? propLevel : syntheticVoice(t, seed: 5.0)
      level = 0.16 + 0.84 * v
      energy = 1.15
      tight = 0.95 + level * 0.16
      glow = 1.0
      spin = 0.28
      rgb2 = propAccentRGB ?? RGB.mix(baseRGB, Self.speakingTintRGB, 0.42)

    case .waiting:
      let hb = heartbeat(t)
      level = 0.08 + 0.42 * hb
      energy = 0.48 + 0.75 * hb
      tight = 0.95 + 0.10 * hb
      glow = 0.66 + 0.34 * hb
      spin = 0.14
      rgb2 = Self.waitingAccentRGB

    case .offline:
      level = 0.01
      energy = 0.08
      tight = 1.06
      glow = 0.22
      spin = 0.03
      rgb2 = Self.offlineAccentRGB

    case .idle:
      level = max(0.06, propLevel * 0.5)
    }

    // A faint heartbeat while some agent waits on you, only in the calm
    // phases, so it never muddies listening, thinking or speaking.
    if isWaiting && (mode == .idle || mode == .handsFree) {
      let hb = heartbeat(t)
      level = max(level, 0.08 + 0.36 * hb)
      energy += 0.45 * hb
      tight += 0.06 * hb
      glow = min(1.0, glow + 0.20 * hb)
    }

    // Movement signature: `tightness` scales the ball's radius
    // (0.86 = coiled tight, 1.04 = slightly looser); `writheSpeed` the spin.
    tight = Self.clamp(tight * tightnessSignature, 0.72, 1.24)
    spin *= writheSpeed

    return SimTargets(
      rgb: baseRGB,
      rgb2: rgb2,
      level: level,
      energy: energy,
      tight: tight,
      glow: glow,
      spin: spin
    )
  }

  private func stepSimulation(dt: Double, t: Double) {
    let target = computeTargets(t: t)
    let dtF = CGFloat(dt)

    curRGB = RGB.mix(curRGB, target.rgb, CGFloat(1.0 - pow(0.025, dt)))
    curRGB2 = RGB.mix(curRGB2, target.rgb2, CGFloat(1.0 - pow(0.025, dt)))
    let levelFactor = CGFloat(1.0 - pow(target.level > curLevel ? 0.0008 : 0.03, dt))
    curLevel += (target.level - curLevel) * levelFactor
    curEnergy += (target.energy - curEnergy) * CGFloat(1.0 - pow(0.035, dt))
    curTight += (target.tight - curTight) * CGFloat(1.0 - pow(0.04, dt))
    curGlow += (target.glow - curGlow) * CGFloat(1.0 - pow(0.05, dt))

    simPhase += dtF * (0.52 + curEnergy * 0.95) * writheSpeed
    rotY = (rotY + dtF * target.spin).truncatingRemainder(dividingBy: CGFloat.pi * 2.0)
    rotX = CGFloat(sin(t * 0.31) * 0.22) + CGFloat(sin(t * 1.9) * 0.02) * curEnergy
    gazeX = CGFloat(sin(t * 0.47) * 0.14 + cos(t * 1.13) * 0.05)
    gazeY = CGFloat(cos(t * 0.39) * 0.11)
    breathPhase += dt * Double(breathRate)

    let isOffline = mode == .offline
    if dt > 0 && !isOffline && twitchiness > 0.02 && t >= twitch.nextAt {
      let ang = Double.random(in: 0..<(Double.pi * 2.0))
      let elev = Double.random(in: -0.9...0.9)
      twitch.x = CGFloat(cos(ang) * 0.7)
      twitch.y = CGFloat(sin(elev) * 0.7)
      twitch.z = CGFloat(sin(ang) * 0.7)
      let basePower: CGFloat = mode == .thinking ? 1.0 : 0.75
      twitch.power = min(1.6, basePower * twitchiness)
      let cadence = Double(max(0.3, twitchiness))
      let baseDelay = mode == .thinking
        ? Double.random(in: 0.35...0.85)
        : Double.random(in: 2.1...5.1)
      twitch.nextAt = t + baseDelay / cadence
    }
    twitch.power *= CGFloat(pow(0.004, dt))

    let cY = cos(rotY)
    let sY = sin(rotY)
    let cX = cos(rotX)
    let sX = sin(rotX)

    let breath = CGFloat(1.0 + 0.042 * sin(breathPhase * 1.05) + 0.015 * sin(breathPhase * 2.1 - 0.8))
    let chargeDecay = CGFloat(pow(0.025, dt))
    let tF = CGFloat(t)

    for i in 0..<nodes.count {
      var n = nodes[i]
      let tdx = n.bx - twitch.x
      let tdy = n.by - twitch.y
      let tdz = n.bz - twitch.z
      let td2 = tdx * tdx + tdy * tdy + tdz * tdz
      let localTwitch = twitch.power * exp(-td2 * 3.2)
      if localTwitch > 0.25 {
        n.charge = max(n.charge, localTwitch * 0.9)
      }

      let jitter = 0.045 + 0.055 * curLevel + 0.12 * localTwitch
      let wx = sin(simPhase * n.f1 + n.p1) * jitter + sin(tF * 26.0 + n.p2) * localTwitch * 0.05
      let wy = cos(simPhase * n.f2 + n.p2) * jitter + cos(tF * 29.0 + n.p3) * localTwitch * 0.05
      let wz = sin(simPhase * (n.f1 * 0.85) + n.p3) * jitter

      let rMag = max(0.01, sqrt(n.bx * n.bx + n.by * n.by + n.bz * n.bz))
      let pulseWave = 1.0 + curLevel * 0.16 * sin(tF * 8.5 - rMag * 5.2 + n.p1)
      let sc = curTight * breath * pulseWave

      let lx = n.bx * sc + wx
      let ly = n.by * sc + wy
      let lz = n.bz * sc + wz

      let rx = lx * cY - lz * sY
      let rz1 = lx * sY + lz * cY
      let ry = ly * cX - rz1 * sX
      let rz = ly * sX + rz1 * cX

      n.x = rx
      n.y = ry
      n.z = rz
      n.charge *= chargeDecay
      nodes[i] = n
    }

    let baseSparks: Int
    switch mode {
    case .offline:
      baseSparks = 2
    case .thinking:
      baseSparks = 24
    case .listening, .hostSpeaking, .agentSpeaking:
      baseSparks = 18
    case .idle, .handsFree, .waiting:
      baseSparks = 10
    }
    let activeSparks = max(1, min(Self.sparkCapacity, Int((CGFloat(baseSparks) * sparkRate).rounded())))

    for s in 0..<sparks.count {
      sparks[s].active = s < activeSparks
      if !sparks[s].active { continue }
      sparks[s].t += dtF * sparks[s].speed * (0.45 + curEnergy * 1.15) * sparkRate
      if sparks[s].t >= 1.0 {
        let currentEdge = edges[sparks[s].edgeIndex]
        let dest = sparks[s].dir > 0 ? currentEdge.b : currentEdge.a
        nodes[dest].charge = min(1.0, nodes[dest].charge + 0.9)

        if let nextEdgeIdx = adjacentEdges[dest].randomElement() {
          sparks[s].edgeIndex = nextEdgeIdx
          let nextEdge = edges[nextEdgeIdx]
          sparks[s].dir = nextEdge.a == dest ? 1 : -1
        } else if !edges.isEmpty {
          sparks[s].edgeIndex = Int.random(in: 0..<edges.count)
          sparks[s].dir = Bool.random() ? 1 : -1
        }
        sparks[s].t = 0
      }
    }
  }

  // MARK: - CoreGraphics Rendering (y grows downward on both platforms)

  private func renderFrame(in g: CGContext) {
    logFrameIfNeeded()
    let w = bounds.width
    let h = bounds.height
    guard w > 1, h > 1 else { return }

    let cx = w * 0.5
    let cy = h * 0.5
    let radius = min(w, h) * 0.305
    let fov: CGFloat = 3.1

    g.clear(bounds)

    // 1. Subdued eerie outer aura
    if let aura = makeGradient([
      (0.0, curRGB.cgColor(alpha: 0.24 * curGlow)),
      (0.52, curRGB2.cgColor(alpha: 0.10 * curGlow)),
      (1.0, curRGB.cgColor(alpha: 0.0)),
    ]) {
      g.drawRadialGradient(
        aura,
        startCenter: CGPoint(x: cx, y: cy),
        startRadius: radius * 0.15,
        endCenter: CGPoint(x: cx, y: cy),
        endRadius: radius * 1.48,
        options: []
      )
    }

    // Project the 3D nodes
    for i in 0..<nodes.count {
      let p = fov / (fov - nodes[i].z)
      nodes[i].sx = cx + nodes[i].x * radius * p
      nodes[i].sy = cy + nodes[i].y * radius * p
      nodes[i].sc = p
    }

    let cY = cos(rotY)
    let sY = sin(rotY)
    let cX = cos(rotX)
    let sX = sin(rotX)

    // 2. Back hemisphere of tangled fibers and coiled filaments
    drawThreadPass(in: g, frontOnly: false, cx: cx, cy: cy, radius: radius, fov: fov, cY: cY, sY: sY, cX: cX, sX: sX)
    drawEdgePass(in: g, frontOnly: false)

    // 3. Dark organic inner core: a shadowy, watching presence
    let coreX = cx + gazeX * radius * 0.42
    let coreY = cy + gazeY * radius * 0.42
    let coreR = radius * (0.56 + 0.04 * CGFloat(sin(breathPhase * 1.1)) - curLevel * 0.06)
    if let void = makeGradient([
      (0.0, Self.voidCenterRGB.cgColor(alpha: 0.92)),
      (0.55, Self.voidMidRGB.cgColor(alpha: 0.72)),
      (0.85, RGB.mix(curRGB, Self.deepCoreTintRGB, 0.75).cgColor(alpha: 0.28)),
      (1.0, Self.voidCenterRGB.cgColor(alpha: 0.0)),
    ]) {
      g.drawRadialGradient(
        void,
        startCenter: CGPoint(x: coreX, y: coreY),
        startRadius: coreR * 0.08,
        endCenter: CGPoint(x: cx, y: cy),
        endRadius: coreR * 1.25,
        options: []
      )
    }

    // Deep inner pulse glow peeking from behind the dark pupil-like core
    g.saveGState()
    g.setBlendMode(.screen)
    let pulseR = radius * (0.28 + curLevel * 0.16)
    if let pulse = makeGradient([
      (0.0, RGB.mix(curRGB2, Self.whiteRGB, 0.4).cgColor(alpha: (0.22 + curLevel * 0.48) * curGlow)),
      (1.0, curRGB.cgColor(alpha: 0.0)),
    ]) {
      g.drawRadialGradient(
        pulse,
        startCenter: CGPoint(x: coreX, y: coreY),
        startRadius: 0,
        endCenter: CGPoint(x: coreX, y: coreY),
        endRadius: pulseR,
        options: []
      )
    }
    g.restoreGState()

    // 4. Front hemisphere wrapping over the dark inner core
    drawEdgePass(in: g, frontOnly: true)
    drawThreadPass(in: g, frontOnly: true, cx: cx, cy: cy, radius: radius, fov: fov, cY: cY, sY: sY, cX: cX, sX: sX)

    // 5. Hot synaptic sparks and restrained nerve junctions. Each gradient is
    // built once per frame at full strength; per-item strength is `setAlpha`.
    g.saveGState()
    g.setBlendMode(.screen)

    if let sparkGlow = makeGradient([
      (0.0, Self.warmWhiteRGB.cgColor(alpha: 0.95)),
      (0.38, curRGB2.cgColor(alpha: 0.52)),
      (1.0, curRGB.cgColor(alpha: 0.0)),
    ]) {
      for sp in sparks where sp.active {
        let e = edges[sp.edgeIndex]
        let a = nodes[sp.dir > 0 ? e.a : e.b]
        let b = nodes[sp.dir > 0 ? e.b : e.a]
        let px = a.sx + (b.sx - a.sx) * sp.t
        let py = a.sy + (b.sy - a.sy) * sp.t
        let pz = a.z + (b.z - a.z) * sp.t
        let depth = Self.clamp((pz + 1.1) / 2.1, 0.25, 1.0)
        let sr = (2.6 + curLevel * 2.0) * depth
        let center = CGPoint(x: px, y: py)
        g.setAlpha(depth)
        g.drawRadialGradient(
          sparkGlow,
          startCenter: center,
          startRadius: 0,
          endCenter: center,
          endRadius: sr * 2.6,
          options: []
        )
      }
    }

    let haloPrimary = makeGradient([
      (0.0, Self.haloWhiteRGB.cgColor(alpha: 0.85)),
      (0.45, curRGB.cgColor(alpha: 0.38)),
      (1.0, curRGB.cgColor(alpha: 0.0)),
    ])
    let haloAccent = makeGradient([
      (0.0, Self.haloWhiteRGB.cgColor(alpha: 0.85)),
      (0.45, curRGB2.cgColor(alpha: 0.38)),
      (1.0, curRGB2.cgColor(alpha: 0.0)),
    ])
    let isOffline = mode == .offline
    for i in 0..<nodes.count {
      let n = nodes[i]
      if n.z < -0.35 && n.charge < 0.25 { continue }
      let depth = Self.clamp((n.z + 1.1) / 2.1, 0.2, 1.0)
      let r = n.size * n.sc * (0.68 + n.charge * 0.75)
      let accent = i % 3 == 0
      let col = accent ? curRGB2 : curRGB
      let center = CGPoint(x: n.sx, y: n.sy)

      if n.charge > 0.18, let halo = accent ? haloAccent : haloPrimary {
        g.setAlpha(min(1, n.charge * depth))
        g.drawRadialGradient(
          halo,
          startCenter: center,
          startRadius: 0,
          endCenter: center,
          endRadius: r * 4.2,
          options: []
        )
      }

      g.setAlpha(1)
      let knotR = max(0.7, r * 0.72)
      let alpha = (0.28 + 0.52 * depth) * (isOffline ? 0.4 : 1.0)
      g.setFillColor(RGB.mix(col, Self.whiteRGB, 0.62 + n.charge * 0.35).cgColor(alpha: alpha))
      g.fillEllipse(in: CGRect(x: n.sx - knotR, y: n.sy - knotR, width: knotR * 2, height: knotR * 2))
    }

    g.restoreGState()
  }

  private func drawThreadPass(
    in g: CGContext,
    frontOnly: Bool,
    cx: CGFloat,
    cy: CGFloat,
    radius: CGFloat,
    fov: CGFloat,
    cY: CGFloat,
    sY: CGFloat,
    cX: CGFloat,
    sX: CGFloat
  ) {
    g.saveGState()
    g.setBlendMode(.screen)
    g.setLineCap(.round)
    g.setLineJoin(.round)

    var pts2d: [CGPoint] = []
    pts2d.reserveCapacity(12)

    for (k, th) in threads.enumerated() {
      pts2d.removeAll(keepingCapacity: true)
      var zSum: CGFloat = 0

      for m in 0..<th.pts {
        let u = (CGFloat(m) / CGFloat(th.pts - 1)) * 2.0 - 1.0
        let mF = CGFloat(m)
        let ang = th.basePhi + u * th.twist + sin(simPhase * th.freq + th.seedP + mF * 0.7) * 0.32
        let lat = th.baseTilt + u * 1.15 + cos(simPhase * (th.freq * 0.8) + th.seedP + mF) * 0.25
        let bristle: CGFloat = th.stray ? (1.02 + curLevel * 0.22 + twitch.power * 0.14) : 1.0
        let r = th.rLoop * curTight * bristle * (0.94 + 0.08 * sin(simPhase * 1.4 + mF + th.seedP))
        let cosLat = cos(lat)
        let lx = cos(ang) * cosLat * r
        let ly = sin(lat) * r
        let lz = sin(ang) * cosLat * r

        let rx = lx * cY - lz * sY
        let rz1 = lx * sY + lz * cY
        let ry = ly * cX - rz1 * sX
        let rz = ly * sX + rz1 * cX
        zSum += rz

        let p = fov / (fov - rz)
        pts2d.append(CGPoint(x: cx + rx * radius * p, y: cy + ry * radius * p))
      }

      guard pts2d.count >= 3 else { continue }
      let avgZ = zSum / CGFloat(th.pts)
      if frontOnly ? (avgZ < 0) : (avgZ >= 0) { continue }

      let depth = Self.clamp((avgZ + 1.15) / 2.1, 0.16, 1.0)
      let col = (k % 3 == 0) ? curRGB2 : curRGB
      let alpha = (th.stray ? 0.26 : 0.34) * depth * (0.45 + curGlow * 0.55)

      g.setStrokeColor(RGB.mix(col, Self.whiteRGB, depth * 0.22).cgColor(alpha: alpha))
      g.setLineWidth(th.width * (0.7 + depth * 0.6))

      g.beginPath()
      g.move(to: pts2d[0])
      for m in 1..<(pts2d.count - 1) {
        let cur = pts2d[m]
        let next = pts2d[m + 1]
        let mid = CGPoint(x: (cur.x + next.x) * 0.5, y: (cur.y + next.y) * 0.5)
        g.addQuadCurve(to: mid, control: cur)
      }
      g.addLine(to: pts2d[pts2d.count - 1])
      g.strokePath()
    }

    g.restoreGState()
  }

  private func drawEdgePass(in g: CGContext, frontOnly: Bool) {
    g.saveGState()
    g.setBlendMode(.screen)
    g.setLineCap(.round)

    for (k, e) in edges.enumerated() {
      let a = nodes[e.a]
      let b = nodes[e.b]
      let avgZ = (a.z + b.z) * 0.5
      if frontOnly ? (avgZ < 0) : (avgZ >= 0) { continue }

      let depth = Self.clamp((avgZ + 1.15) / 2.1, 0.15, 1.0)
      let boost = max(a.charge, b.charge)
      let mx = (a.sx + b.sx) * 0.5
      let my = (a.sy + b.sy) * 0.5
      let dx = b.sx - a.sx
      let dy = b.sy - a.sy
      let sway = e.bend + sin(simPhase * e.wobF + e.wobP) * (0.09 + curLevel * 0.08)
      let cpx = mx - dy * sway
      let cpy = my + dx * sway

      let col = (k % 4 == 0) ? curRGB2 : curRGB
      let alpha = (0.08 + 0.16 * depth + boost * 0.56) * (0.42 + curGlow * 0.58)
      g.setStrokeColor(RGB.mix(col, Self.whiteRGB, boost * 0.75).cgColor(alpha: alpha))
      g.setLineWidth((0.4 + e.weight * 0.5 + boost * 1.0) * ((a.sc + b.sc) * 0.5))

      g.beginPath()
      g.move(to: CGPoint(x: a.sx, y: a.sy))
      g.addQuadCurve(to: CGPoint(x: b.sx, y: b.sy), control: CGPoint(x: cpx, y: cpy))
      g.strokePath()
    }

    g.restoreGState()
  }

  private func makeGradient(_ stops: [(CGFloat, CGColor)]) -> CGGradient? {
    let colors = stops.map(\.1) as CFArray
    let locations = stops.map(\.0)
    return CGGradient(colorsSpace: colorSpace, colors: colors, locations: locations)
  }

  private static func number(_ raw: Any, default fallback: CGFloat, _ lo: CGFloat, _ hi: CGFloat) -> CGFloat {
    guard let value = (raw as? NSNumber)?.doubleValue, value.isFinite else {
      return fallback
    }
    return clamp(CGFloat(value), lo, hi)
  }

  private static func clamp(_ v: CGFloat, _ lo: CGFloat, _ hi: CGFloat) -> CGFloat {
    max(lo, min(hi, v))
  }
}
