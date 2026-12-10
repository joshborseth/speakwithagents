import EffectUINative
import QuartzCore
import UIKit

/// Nocturne Living Tangle — native 60/120fps CoreGraphics neural creature view
/// registered with `@effect/ui-native`'s `EffectUI.register`.
///
/// Renders a tightly packed 96-node organic 3D neural ball wrapped in 52 coiled
/// writhing Bezier filaments around a shadowy watching inner core, driven by
/// conversation state, real-time audio level, waiting heartbeat, and per-agent
/// movement signature parameters.
@MainActor
public final class SWALivingTangleView: UIView, EffectUIHostedView {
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
      let a = max(0, min(1, alpha))
      return UIColor(red: r, green: g, blue: b, alpha: a).cgColor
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

  // MARK: - Constants & Deterministic PRNG

  private static let nodeCount = 96
  private static let threadCount = 52
  private static let sparkCapacity = 28

  private static let defaultIdleRGB = RGB(r: 176 / 255, g: 188 / 255, b: 236 / 255)
  private static let defaultAccentRGB = RGB(r: 238 / 255, g: 176 / 255, b: 196 / 255)
  private static let offlineRGB = RGB(r: 104 / 255, g: 106 / 255, b: 118 / 255)
  private static let offlineAccentRGB = RGB(r: 86 / 255, g: 88 / 255, b: 98 / 255)
  private static let listeningAccentRGB = RGB(r: 156 / 255, g: 224 / 255, b: 255 / 255)
  private static let waitingAccentRGB = RGB(r: 255 / 255, g: 196 / 255, b: 148 / 255)
  private static let whiteRGB = RGB(r: 1, g: 1, b: 1)
  private static let warmWhiteRGB = RGB(r: 1, g: 250 / 255, b: 252 / 255)
  private static let deepCoreTintRGB = RGB(r: 8 / 255, g: 4 / 255, b: 14 / 255)

  // MARK: - Props State

  private let ctx: EffectUIContext
  private var phaseName: String = "idle"
  private var propPrimaryRGB: RGB = defaultIdleRGB
  private var propAccentRGB: RGB?
  private var propLevel: CGFloat = 0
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
  private var simTime: Double = 1.4
  private var lastTimestamp: CFTimeInterval = 0

  private var displayLink: CADisplayLink?
  private let colorSpace = CGColorSpaceCreateDeviceRGB()

  // MARK: - DisplayLink Weak Proxy

  private final class DisplayLinkProxy: NSObject {
    weak var owner: SWALivingTangleView?
    init(_ owner: SWALivingTangleView) { self.owner = owner }
    @objc func tick(_ link: CADisplayLink) {
      MainActor.assumeIsolated {
        owner?.onDisplayLink(timestamp: link.timestamp)
      }
    }
  }

  // MARK: - Lifecycle

  public init(_ ctx: EffectUIContext) {
    self.ctx = ctx
    super.init(frame: .zero)
    isOpaque = false
    backgroundColor = .clear
    contentMode = .redraw
    isUserInteractionEnabled = false
    buildGeometry()
    stepSimulation(dt: 0.016, t: simTime)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    nil
  }

  deinit {
    displayLink?.invalidate()
  }

  public override var intrinsicContentSize: CGSize {
    CGSize(width: 320, height: 320)
  }

  public override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil {
      startDisplayLink()
    } else {
      stopDisplayLink()
    }
  }

  // MARK: - EffectUIHostedView

  public func update(_ changed: [String: Any]) {
    if let raw = changed["phase"] {
      phaseName = (raw as? String)?.lowercased() ?? "idle"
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
      propLevel = Self.clamp((raw as? NSNumber).map { CGFloat($0.doubleValue) } ?? 0, 0, 1)
    }
    if let raw = changed["breathRate"] {
      breathRate = Self.clamp((raw as? NSNumber).map { CGFloat($0.doubleValue) } ?? 1.0, 0.25, 3.0)
    }
    if let raw = changed["tightness"] {
      tightnessSignature = Self.clamp((raw as? NSNumber).map { CGFloat($0.doubleValue) } ?? 1.0, 0.72, 1.35)
    }
    if let raw = changed["sparkRate"] {
      sparkRate = Self.clamp((raw as? NSNumber).map { CGFloat($0.doubleValue) } ?? 1.0, 0.15, 3.0)
    }
    if let raw = changed["twitchiness"] {
      twitchiness = Self.clamp((raw as? NSNumber).map { CGFloat($0.doubleValue) } ?? 1.0, 0.0, 3.0)
    }
    if let raw = changed["writheSpeed"] {
      writheSpeed = Self.clamp((raw as? NSNumber).map { CGFloat($0.doubleValue) } ?? 1.0, 0.2, 3.0)
    }
    if let raw = changed["waiting"] {
      isWaiting = (raw as? NSNumber)?.boolValue ?? false
    }

    if UIAccessibility.isReduceMotionEnabled {
      stepSimulation(dt: 0.016, t: simTime)
      setNeedsDisplay()
    }
  }

  // MARK: - DisplayLink

  private func startDisplayLink() {
    guard displayLink == nil else { return }
    let proxy = DisplayLinkProxy(self)
    let link = CADisplayLink(target: proxy, selector: #selector(DisplayLinkProxy.tick(_:)))
    link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
    link.add(to: .main, forMode: .common)
    lastTimestamp = 0
    displayLink = link
  }

  private func stopDisplayLink() {
    displayLink?.invalidate()
    displayLink = nil
    lastTimestamp = 0
  }

  private func onDisplayLink(timestamp: CFTimeInterval) {
    if UIAccessibility.isReduceMotionEnabled {
      return
    }
    if lastTimestamp == 0 {
      lastTimestamp = timestamp
      return
    }
    let dt = min(0.04, max(0.001, timestamp - lastTimestamp))
    lastTimestamp = timestamp
    simTime += dt
    stepSimulation(dt: dt, t: simTime)
    setNeedsDisplay()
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
          p1: rand() * 6.2831853,
          p2: rand() * 6.2831853,
          p3: rand() * 6.2831853,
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
            wobP: rand() * 6.2831853,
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
      threads.append(
        Filament(
          pts: 11,
          basePhi: rand() * CGFloat.pi * 2.0,
          baseTilt: (rand() - 0.5) * CGFloat.pi,
          rLoop: 0.44 + rand() * 0.46,
          twist: (rand() > 0.5 ? 1.0 : -1.0) * (1.8 + rand() * 3.0),
          seedP: rand() * 6.2831853,
          stray: stray,
          freq: 0.7 + rand() * 1.4,
          width: stray ? 0.52 : (0.55 + rand() * 0.95)
        )
      )
    }

    sparks.removeAll(keepingCapacity: true)
    sparks.reserveCapacity(Self.sparkCapacity)
    for _ in 0..<Self.sparkCapacity {
      let edgeIdx = edges.isEmpty ? 0 : Int(floor(rand() * CGFloat(edges.count))) % edges.count
      sparks.append(
        Spark(
          edgeIndex: edgeIdx,
          dir: rand() > 0.5 ? 1 : -1,
          t: rand(),
          speed: 0.9 + rand() * 1.6,
          active: true
        )
      )
    }
  }

  // MARK: - Simulation Step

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

  private func computeTargets(t: Double) -> SimTargets {
    let baseRGB = (phaseName == "offline" || phaseName == "error") ? Self.offlineRGB : propPrimaryRGB
    var rgb2 = propAccentRGB ?? RGB.mix(baseRGB, Self.defaultAccentRGB, 0.34)
    var level: CGFloat = 0.06
    var energy: CGFloat = 0.34
    var tight: CGFloat = 1.0
    var glow: CGFloat = 0.76
    var spin: CGFloat = 0.16

    switch phaseName {
    case "listening":
      let v = propLevel > 0.02 ? propLevel : (0.22 + 0.68 * syntheticVoice(t, seed: 1.0))
      level = max(0.18, v)
      energy = 1.05 + level * 0.7
      tight = 0.90 + level * 0.10
      glow = 0.94
      spin = 0.28
      rgb2 = propAccentRGB ?? Self.listeningAccentRGB

    case "handsfree":
      let v = propLevel > 0.02 ? propLevel : (0.14 + 0.45 * syntheticVoice(t * 0.75, seed: 7.0))
      level = max(0.12, v)
      energy = 0.62 + level * 0.35
      tight = 0.96 + level * 0.08
      glow = 0.82
      spin = 0.22
      rgb2 = propAccentRGB ?? Self.listeningAccentRGB

    case "thinking":
      level = max(0.38, propLevel)
      energy = 2.15
      tight = 0.88
      glow = 1.0
      spin = 0.72
      rgb2 = propAccentRGB ?? RGB(r: 1.0, g: 128 / 255, b: 68 / 255)

    case "speaking", "agent", "host":
      let v = propLevel > 0.02 ? propLevel : (0.16 + 0.80 * syntheticVoice(t, seed: 5.0))
      level = max(0.14, v)
      energy = 1.05 + level * 0.35
      tight = 0.95 + level * 0.16
      glow = 1.0
      spin = 0.28
      rgb2 = propAccentRGB ?? RGB.mix(baseRGB, RGB(r: 1.0, g: 232 / 255, b: 224 / 255), 0.42)

    case "waiting":
      let hb = heartbeat(t)
      level = 0.08 + 0.42 * hb
      energy = 0.48 + 0.75 * hb
      tight = 0.95 + 0.10 * hb
      glow = 0.66 + 0.34 * hb
      spin = 0.14
      rgb2 = propAccentRGB ?? Self.waitingAccentRGB

    case "offline", "error":
      level = 0.01
      energy = 0.08
      tight = 1.06
      glow = 0.22
      spin = 0.03
      rgb2 = Self.offlineAccentRGB

    default: // idle
      level = max(0.06, propLevel * 0.5)
    }

    // Waiting heartbeat overlay even while idle/other active states when waiting == true
    if isWaiting && phaseName != "waiting" && phaseName != "offline" && phaseName != "error" {
      let hb = heartbeat(t)
      level = max(level, 0.08 + 0.36 * hb)
      energy += 0.45 * hb
      tight += 0.06 * hb
      glow = min(1.0, glow + 0.20 * hb)
    }

    // Apply per-agent signature multipliers
    tight *= (1.0 / tightnessSignature)
    tight = Self.clamp(tight, 0.72, 1.24)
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
    rotY += dtF * target.spin
    rotX = CGFloat(sin(t * 0.31) * 0.22 + sin(t * 1.9) * 0.02) * max(0.5, curEnergy)
    gazeX = CGFloat(sin(t * 0.47) * 0.14 + cos(t * 1.13) * 0.05)
    gazeY = CGFloat(cos(t * 0.39) * 0.11)

    let isOffline = (phaseName == "offline" || phaseName == "error")
    if !isOffline && twitchiness > 0.02 && t >= twitch.nextAt {
      let ang = Double.random(in: 0..<(Double.pi * 2.0))
      let elev = Double.random(in: -0.9...0.9)
      twitch.x = CGFloat(cos(ang) * 0.7)
      twitch.y = CGFloat(sin(elev) * 0.7)
      twitch.z = CGFloat(sin(ang) * 0.7)
      let basePower: CGFloat = (phaseName == "thinking") ? 1.0 : 0.75
      twitch.power = min(1.6, basePower * twitchiness)
      let cadence = Double(max(0.3, twitchiness))
      let baseDelay = (phaseName == "thinking")
        ? Double.random(in: 0.35...0.85)
        : Double.random(in: 2.1...5.1)
      twitch.nextAt = t + baseDelay / cadence
    }
    twitch.power *= CGFloat(pow(0.004, dt))

    let cY = cos(rotY)
    let sY = sin(rotY)
    let cX = cos(rotX)
    let sX = sin(rotX)

    let bT = t * Double(breathRate)
    let breath = CGFloat(1.0 + 0.042 * sin(bT * 1.05) + 0.015 * sin(bT * 2.1 - 0.8))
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
    if isOffline {
      baseSparks = 2
    } else if phaseName == "thinking" {
      baseSparks = 24
    } else if phaseName == "speaking" || phaseName == "agent" || phaseName == "host" || phaseName == "listening" {
      baseSparks = 18
    } else {
      baseSparks = 10
    }
    let activeSparks = max(1, min(Self.sparkCapacity, Int(round(CGFloat(baseSparks) * sparkRate))))

    for s in 0..<sparks.count {
      sparks[s].active = s < activeSparks
      if !sparks[s].active { continue }
      sparks[s].t += dtF * sparks[s].speed * (0.45 + curEnergy * 1.15) * sparkRate
      if sparks[s].t >= 1.0 {
        let currentEdge = edges[sparks[s].edgeIndex]
        let dest = sparks[s].dir > 0 ? currentEdge.b : currentEdge.a
        nodes[dest].charge = min(1.0, nodes[dest].charge + 0.9)

        let neighbors = adjacentEdges[dest]
        if let nextEdgeIdx = neighbors.randomElement() {
          sparks[s].edgeIndex = nextEdgeIdx
          let nextEdge = edges[nextEdgeIdx]
          sparks[s].dir = nextEdge.a == dest ? 1 : (nextEdge.b == dest ? -1 : (Bool.random() ? 1 : -1))
        } else if !edges.isEmpty {
          sparks[s].edgeIndex = Int.random(in: 0..<edges.count)
          sparks[s].dir = Bool.random() ? 1 : -1
        }
        sparks[s].t = 0
      }
    }
  }

  // MARK: - CoreGraphics Rendering

  public override func draw(_ rect: CGRect) {
    guard let g = UIGraphicsGetCurrentContext() else { return }
    let w = bounds.width
    let h = bounds.height
    guard w > 1, h > 1 else { return }

    let cx = w * 0.5
    let cy = h * 0.5
    let radius = min(w, h) * 0.305
    let fov: CGFloat = 3.1

    g.clear(bounds)

    // 1. Subdued eerie outer aura
    drawRadialGradient(
      in: g,
      center: CGPoint(x: cx, y: cy),
      startRadius: radius * 0.15,
      endRadius: radius * 1.48,
      stops: [
        (0.0, curRGB.cgColor(alpha: 0.24 * curGlow)),
        (0.52, curRGB2.cgColor(alpha: 0.10 * curGlow)),
        (1.0, curRGB.cgColor(alpha: 0.0)),
      ]
    )

    // Project 3D nodes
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

    // 2. Back hemisphere of tangled fibers & coiled filaments
    drawThreadPass(in: g, frontOnly: false, cx: cx, cy: cy, radius: radius, fov: fov, cY: cY, sY: sY, cX: cX, sX: sX)
    drawEdgePass(in: g, frontOnly: false)

    // 3. Uncanny dark organic inner core / shadowy presence
    let coreX = cx + gazeX * radius * 0.42
    let coreY = cy + gazeY * radius * 0.42
    let coreR = radius * (0.56 + 0.04 * CGFloat(sin(simTime * 1.1 * Double(breathRate))) - curLevel * 0.06)

    drawRadialGradient(
      in: g,
      startCenter: CGPoint(x: coreX, y: coreY),
      startRadius: coreR * 0.08,
      endCenter: CGPoint(x: cx, y: cy),
      endRadius: coreR * 1.25,
      stops: [
        (0.0, UIColor(red: 2 / 255, green: 2 / 255, blue: 4 / 255, alpha: 0.92).cgColor),
        (0.55, UIColor(red: 4 / 255, green: 4 / 255, blue: 9 / 255, alpha: 0.72).cgColor),
        (0.85, RGB.mix(curRGB, Self.deepCoreTintRGB, 0.75).cgColor(alpha: 0.28)),
        (1.0, UIColor.clear.cgColor),
      ]
    )

    // Subtle deep inner pulse glow peeking from behind the dark pupil-like core
    g.saveGState()
    g.setBlendMode(.screen)
    let pulseR = radius * (0.28 + curLevel * 0.16)
    drawRadialGradient(
      in: g,
      center: CGPoint(x: coreX, y: coreY),
      startRadius: 0,
      endRadius: pulseR,
      stops: [
        (0.0, RGB.mix(curRGB2, Self.whiteRGB, 0.4).cgColor(alpha: (0.22 + curLevel * 0.48) * curGlow)),
        (1.0, curRGB.cgColor(alpha: 0.0)),
      ]
    )
    g.restoreGState()

    // 4. Front hemisphere wrapping over the dark inner core
    drawEdgePass(in: g, frontOnly: true)
    drawThreadPass(in: g, frontOnly: true, cx: cx, cy: cy, radius: radius, fov: fov, cY: cY, sY: sY, cX: cX, sX: sX)

    // 5. Hot synaptic sparks & restrained nerve junctions
    g.saveGState()
    g.setBlendMode(.screen)

    for sp in sparks where sp.active {
      let e = edges[sp.edgeIndex]
      let a = nodes[sp.dir > 0 ? e.a : e.b]
      let b = nodes[sp.dir > 0 ? e.b : e.a]
      let px = a.sx + (b.sx - a.sx) * sp.t
      let py = a.sy + (b.sy - a.sy) * sp.t
      let pz = a.z + (b.z - a.z) * sp.t
      let depth = Self.clamp((pz + 1.1) / 2.1, 0.25, 1.0)
      let sr = (2.6 + curLevel * 2.0) * depth
      drawRadialGradient(
        in: g,
        center: CGPoint(x: px, y: py),
        startRadius: 0,
        endRadius: sr * 2.6,
        stops: [
          (0.0, Self.warmWhiteRGB.cgColor(alpha: 0.95 * depth)),
          (0.38, curRGB2.cgColor(alpha: 0.52 * depth)),
          (1.0, curRGB.cgColor(alpha: 0.0)),
        ]
      )
    }

    let isOffline = (phaseName == "offline" || phaseName == "error")
    for i in 0..<nodes.count {
      let n = nodes[i]
      if n.z < -0.35 && n.charge < 0.25 { continue }
      let depth = Self.clamp((n.z + 1.1) / 2.1, 0.2, 1.0)
      let r = n.size * n.sc * (0.68 + n.charge * 0.75)
      let col = (i % 3 == 0) ? curRGB2 : curRGB

      if n.charge > 0.18 {
        drawRadialGradient(
          in: g,
          center: CGPoint(x: n.sx, y: n.sy),
          startRadius: 0,
          endRadius: r * 4.2,
          stops: [
            (0.0, Self.warmWhiteRGB.cgColor(alpha: n.charge * 0.85 * depth)),
            (0.45, col.cgColor(alpha: n.charge * 0.38 * depth)),
            (1.0, col.cgColor(alpha: 0.0)),
          ]
        )
      }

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
      if let last = pts2d.last {
        g.addLine(to: last)
      }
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

  private func drawRadialGradient(
    in g: CGContext,
    center: CGPoint,
    startRadius: CGFloat,
    endRadius: CGFloat,
    stops: [(CGFloat, CGColor)]
  ) {
    drawRadialGradient(
      in: g,
      startCenter: center,
      startRadius: startRadius,
      endCenter: center,
      endRadius: endRadius,
      stops: stops
    )
  }

  private func drawRadialGradient(
    in g: CGContext,
    startCenter: CGPoint,
    startRadius: CGFloat,
    endCenter: CGPoint,
    endRadius: CGFloat,
    stops: [(CGFloat, CGColor)]
  ) {
    let colors = stops.map(\.1) as CFArray
    let locations = stops.map(\.0)
    guard let gradient = CGGradient(colorsSpace: colorSpace, colors: colors, locations: locations) else {
      return
    }
    g.drawRadialGradient(
      gradient,
      startCenter: startCenter,
      startRadius: startRadius,
      endCenter: endCenter,
      endRadius: endRadius,
      options: []
    )
  }

  private static func clamp(_ v: CGFloat, _ lo: CGFloat, _ hi: CGFloat) -> CGFloat {
    max(lo, min(hi, v))
  }
}
