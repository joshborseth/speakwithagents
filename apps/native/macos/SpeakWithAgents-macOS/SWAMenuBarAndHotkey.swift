import AppKit
import Carbon.HIToolbox
import Foundation
import React
import SwiftUI

// MARK: - Popover State Model

private struct SWAWaitingAgentItem: Identifiable, Hashable {
  let id: String
  let name: String
  let thread: String
  let environment: String
  let colorHex: String
}

@MainActor
private final class SWAMenuBarStore: ObservableObject {
  @Published var statusText: String = "Starting"
  @Published var waitingCount: Int = 0
  @Published var handsFree: Bool = false
  @Published var isHoldingHotkey: Bool = false
  @Published var colorHex: String = "#B0BCEC"
  @Published var waitingAgents: [SWAWaitingAgentItem] = []

  var onSelectAgent: ((String) -> Void)?
  var onToggleHandsFree: ((Bool) -> Void)?
  var onOpenWindow: (() -> Void)?
  var onOpenSettings: (() -> Void)?
  var onOpenTranscript: (() -> Void)?
}

// MARK: - App entry points

/// What `AppDelegate` and the main menu call. The window itself belongs to `AppDelegate`,
/// which sets `showMainWindow` at launch.
@MainActor
enum SWAMacApp {
  static var showMainWindow: (@MainActor () -> Void)?

  /// Creates the status item and registers the Option-Space hotkey. Safe to call again.
  static func installMenuBar() {
    SWAMacControlsCoordinator.shared.installIfNeeded()
  }

  static func openMainWindow() {
    SWAMacControlsCoordinator.shared.openMainWindow()
  }

  static func openSettings() {
    SWAMacControlsCoordinator.shared.openSettings()
  }

  static func openTranscript() {
    SWAMacControlsCoordinator.shared.openTranscript()
  }
}

// MARK: - Shared Singleton Controller (ensures 1 NSStatusItem + 1 Carbon Hotkey)

@MainActor
private final class SWAMacControlsCoordinator: NSObject {
  static let shared = SWAMacControlsCoordinator()

  private var statusItem: NSStatusItem?
  private var popover: NSPopover?
  private var store: SWAMenuBarStore?

  private var hotKeyRef: EventHotKeyRef?
  private var eventHandlerRef: EventHandlerRef?
  private var isHotkeyEnabled = true
  private var isHotkeyPressed = false

  private struct WeakListener {
    weak var bridge: SWAMacControlsBridge?
  }
  private var listeners: [WeakListener] = []

  func attach(_ bridge: SWAMacControlsBridge) {
    listeners.removeAll { $0.bridge == nil || $0.bridge === bridge }
    listeners.append(WeakListener(bridge: bridge))
    setupIfNeeded()
  }

  func installIfNeeded() {
    setupIfNeeded()
  }

  func detach(_ bridge: SWAMacControlsBridge) {
    listeners.removeAll { $0.bridge == nil || $0.bridge === bridge }
  }

  func updateMenuBar(payload: NSDictionary) {
    setupIfNeeded()
    let waitingCount = (payload["waitingCount"] as? NSNumber)?.intValue ?? 0
    let handsFree = (payload["handsFree"] as? NSNumber)?.boolValue
    let status = (payload["status"] as? String) ?? (handsFree == false ? "Muted" : "Listening")
    let colorHex = (payload["colorHex"] as? String)
    let rawAgents = (payload["waitingAgents"] as? [[String: Any]])

    store?.statusText = status
    store?.waitingCount = waitingCount
    if let handsFree { store?.handsFree = handsFree }
    if let colorHex { store?.colorHex = colorHex }
    if let rawAgents {
      store?.waitingAgents = rawAgents.compactMap { dict in
        guard let id = dict["id"] as? String, let name = dict["name"] as? String else { return nil }
        return SWAWaitingAgentItem(
          id: id,
          name: name,
          thread: (dict["thread"] as? String) ?? "",
          environment: (dict["environment"] as? String) ?? "personal",
          colorHex: (dict["colorHex"] as? String) ?? "#B0BCEC"
        )
      }
    }
    updateStatusItemBadge(waitingCount: waitingCount)
  }

  func setHotkeyEnabled(_ enabled: Bool) {
    isHotkeyEnabled = enabled
    if enabled {
      registerGlobalOptionSpaceHotkey()
    } else {
      unregisterGlobalHotkey()
    }
  }

  func openMainWindow() {
    bringMainWindowForward()
    broadcast(name: "SWAHotkeyEvent", body: ["type": "openWindow"])
  }

  /// Brings the window forward and asks JS to show the gateway settings screen.
  func openSettings() {
    bringMainWindowForward()
    broadcast(name: "SWAHotkeyEvent", body: ["type": "openSettings"])
  }

  /// Brings the window forward and asks JS to show the transcript.
  func openTranscript() {
    bringMainWindowForward()
    broadcast(name: "SWAHotkeyEvent", body: ["type": "openTranscript"])
  }

  private func bringMainWindowForward() {
    popover?.performClose(nil)
    if let show = SWAMacApp.showMainWindow {
      show()
    } else {
      NSApp.activate(ignoringOtherApps: true)
      NSApp.windows.first(where: { $0.canBecomeMain })?.makeKeyAndOrderFront(nil)
    }
  }

  private func setupIfNeeded() {
    guard statusItem == nil else { return }

    let menuStore = SWAMenuBarStore()
    menuStore.onSelectAgent = { [weak self] agentId in
      guard let self else { return }
      self.bringMainWindowForward()
      self.broadcast(name: "swaMenuAction", body: ["action": "selectAgent", "agentId": agentId])
    }
    menuStore.onToggleHandsFree = { [weak self] enabled in
      guard let self else { return }
      self.broadcast(name: "SWAHotkeyEvent", body: ["type": "toggleHandsFree", "enabled": enabled])
    }
    menuStore.onOpenWindow = { [weak self] in
      self?.openMainWindow()
    }
    menuStore.onOpenSettings = { [weak self] in
      self?.openSettings()
    }
    menuStore.onOpenTranscript = { [weak self] in
      self?.openTranscript()
    }
    store = menuStore

    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    if let button = item.button {
      button.image = Self.makeConstellationGlyphImage()
      button.imagePosition = .imageLeading
      button.target = self
      button.action = #selector(togglePopover(_:))
      button.toolTip = "SpeakWithAgents — Mute or unmute — ⌥ Space"
    }
    statusItem = item

    let pop = NSPopover()
    pop.contentSize = NSSize(width: 320, height: 360)
    pop.behavior = .transient
    pop.animates = true
    // The popover is always dark, like the app: its chrome and arrow, and any system control
    // inside, would otherwise follow the system's light appearance around the dark content.
    pop.appearance = NSAppearance(named: .darkAqua)
    pop.contentViewController = NSHostingController(rootView: SWAMenuBarPopoverView(store: menuStore))
    popover = pop

    if isHotkeyEnabled {
      registerGlobalOptionSpaceHotkey()
    }
  }

  private func updateStatusItemBadge(waitingCount: Int) {
    guard let button = statusItem?.button else { return }
    button.title = waitingCount > 0 ? " \(waitingCount)" : ""
    let handsFree = store?.handsFree ?? false
    // A dimmed glyph shows at a glance that the microphone is muted.
    button.appearsDisabled = !handsFree
    var tip = handsFree ? "SpeakWithAgents — listening" : "SpeakWithAgents — muted"
    tip += " · Mute or unmute — ⌥ Space"
    if waitingCount > 0 {
      tip += waitingCount == 1 ? " · 1 agent waiting" : " · \(waitingCount) agents waiting"
    }
    button.toolTip = tip
  }

  @objc private func togglePopover(_ sender: AnyObject?) {
    guard let pop = popover, let button = statusItem?.button else { return }
    if pop.isShown {
      pop.performClose(sender)
    } else {
      pop.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
      pop.contentViewController?.view.window?.makeKey()
    }
  }

  // MARK: - Global ⌥ Space Mute Hotkey (Carbon RegisterEventHotKey)
  //
  // Carbon hot keys need no Accessibility permission and swallow the key combination
  // system-wide while registered. Both press (`down`, which JS treats as mute or unmute) and
  // release (`up`, which JS ignores) are sent, with key repeat filtered out.
  // Registration fails when another app already owns Option-Space; the app then runs
  // without the hotkey instead of failing.

  private func registerGlobalOptionSpaceHotkey() {
    guard hotKeyRef == nil else { return }

    var eventSpecs = [
      EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed)),
      EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyReleased)),
    ]

    let callback: EventHandlerUPP = { _, eventRef, _ in
      guard let eventRef else { return noErr }
      let kind = GetEventKind(eventRef)
      Task { @MainActor in
        SWAMacControlsCoordinator.shared.handleCarbonHotKeyEvent(kind: kind)
      }
      return noErr
    }

    if eventHandlerRef == nil {
      let handlerStatus = InstallEventHandler(
        GetApplicationEventTarget(),
        callback,
        eventSpecs.count,
        &eventSpecs,
        nil,
        &eventHandlerRef
      )
      if handlerStatus != noErr {
        NSLog("[SpeakWithAgents] Option-Space hotkey unavailable: InstallEventHandler failed (%ld)", Int(handlerStatus))
        eventHandlerRef = nil
        return
      }
    }

    let hotKeyID = EventHotKeyID(signature: OSType(0x5357_4131), id: 1) // 'SWA1'
    let hotKeyStatus = RegisterEventHotKey(
      UInt32(kVK_Space),
      UInt32(optionKey),
      hotKeyID,
      GetApplicationEventTarget(),
      0,
      &hotKeyRef
    )
    if hotKeyStatus != noErr {
      NSLog("[SpeakWithAgents] Option-Space hotkey unavailable: another app may own it (%ld)", Int(hotKeyStatus))
      hotKeyRef = nil
    }
  }

  private func unregisterGlobalHotkey() {
    if let ref = hotKeyRef {
      UnregisterEventHotKey(ref)
      hotKeyRef = nil
    }
    if let handler = eventHandlerRef {
      RemoveEventHandler(handler)
      eventHandlerRef = nil
    }
    isHotkeyPressed = false
  }

  private func handleCarbonHotKeyEvent(kind: UInt32) {
    guard isHotkeyEnabled else { return }
    if kind == UInt32(kEventHotKeyPressed) {
      guard !isHotkeyPressed else { return }
      isHotkeyPressed = true
      store?.isHoldingHotkey = true
      broadcast(name: "SWAHotkeyEvent", body: ["type": "down", "hotkey": "option+space", "state": "down"])
    } else if kind == UInt32(kEventHotKeyReleased) {
      guard isHotkeyPressed else { return }
      isHotkeyPressed = false
      store?.isHoldingHotkey = false
      broadcast(name: "SWAHotkeyEvent", body: ["type": "up", "hotkey": "option+space", "state": "up"])
    }
  }

  private func broadcast(name: String, body: [String: Any]) {
    listeners.removeAll { $0.bridge == nil }
    for entry in listeners {
      entry.bridge?.emitIfListening(name: name, body: body)
    }
  }

  private static func makeConstellationGlyphImage() -> NSImage {
    let size = NSSize(width: 18, height: 18)
    let image = NSImage(size: size, flipped: false) { rect in
      guard let ctx = NSGraphicsContext.current?.cgContext else { return false }
      let cx = rect.midX
      let cy = rect.midY
      let r: CGFloat = 6.2

      ctx.setStrokeColor(NSColor.labelColor.cgColor)
      ctx.setLineCap(.round)
      ctx.setLineJoin(.round)

      ctx.setLineWidth(1.0)
      ctx.setAlpha(0.55)
      ctx.strokeEllipse(in: CGRect(x: cx - r, y: cy - r, width: r * 2, height: r * 2))

      ctx.setAlpha(1.0)
      ctx.setLineWidth(1.35)
      ctx.beginPath()
      ctx.move(to: CGPoint(x: cx - r * 0.78, y: cy - r * 0.18))
      ctx.addCurve(
        to: CGPoint(x: cx + r * 0.78, y: cy + r * 0.14),
        control1: CGPoint(x: cx - r * 0.30, y: cy + r * 0.92),
        control2: CGPoint(x: cx + r * 0.52, y: cy + r * 0.78)
      )
      ctx.addCurve(
        to: CGPoint(x: cx - r * 0.42, y: cy - r * 0.62),
        control1: CGPoint(x: cx + r * 0.80, y: cy - r * 0.52),
        control2: CGPoint(x: cx + r * 0.06, y: cy - r * 0.88)
      )
      ctx.strokePath()

      ctx.setFillColor(NSColor.labelColor.cgColor)
      ctx.fillEllipse(in: CGRect(x: cx - 1.5, y: cy - 1.5, width: 3.0, height: 3.0))
      return true
    }
    image.isTemplate = true
    return image
  }
}

// MARK: - React Native Bridges

/// Manages the macOS menu-bar status item (constellation glyph, dimmed while muted, plus the
/// waiting badge), Nocturne popover controls, and the global `⌥ Space` mute hotkey.
@objc(SWAMacControlsBridge)
open class SWAMacControlsBridge: RCTEventEmitter {
  private var hasListeners = false

  public override init() {
    super.init()
    Task { @MainActor [weak self] in
      guard let self else { return }
      SWAMacControlsCoordinator.shared.attach(self)
    }
  }

  deinit {
    // Coordinator holds weak references and prunes deallocated bridges automatically.
  }

  @objc
  public override static func requiresMainQueueSetup() -> Bool {
    true
  }

  public override func supportedEvents() -> [String]! {
    [
      "SWAHotkeyEvent",
      "swaMenuAction",
    ]
  }

  public override func startObserving() {
    hasListeners = true
  }

  public override func stopObserving() {
    hasListeners = false
  }

  fileprivate func emitIfListening(name: String, body: [String: Any]) {
    guard hasListeners else { return }
    sendEvent(withName: name, body: body)
  }

  @objc(updateMenuBarState:)
  public func updateMenuBarState(_ payload: NSDictionary) {
    let copy = payload.copy() as? NSDictionary ?? payload
    Task { @MainActor in
      SWAMacControlsCoordinator.shared.updateMenuBar(payload: copy)
    }
  }

  @objc(updateMenuBar:)
  public func updateMenuBar(_ payload: NSDictionary) {
    updateMenuBarState(payload)
  }

  @objc(setHotkeyEnabled:)
  public func setHotkeyEnabled(_ enabled: Bool) {
    Task { @MainActor in
      SWAMacControlsCoordinator.shared.setHotkeyEnabled(enabled)
    }
  }

  @objc
  public func openMainWindow() {
    Task { @MainActor in
      SWAMacControlsCoordinator.shared.openMainWindow()
    }
  }
}

/// Alias module name matching `Native.Device.module("SWAMenuBarAndHotkey")`.
@objc(SWAMenuBarAndHotkey)
public final class SWAMenuBarAndHotkey: SWAMacControlsBridge {}

// MARK: - SwiftUI Popover Content

private struct SWAMenuBarPopoverView: View {
  @ObservedObject var store: SWAMenuBarStore

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text("SpeakWithAgents")
          .font(.system(size: 13, weight: .semibold))
          .foregroundColor(.white)
        Spacer()
        Text(store.statusText)
          .font(.system(size: 11.5, weight: .medium))
          .foregroundColor(Color.white.opacity(0.65))
      }
      .padding(.horizontal, 4)

      if !store.waitingAgents.isEmpty {
        Text("WAITING ON YOU")
          .font(.system(size: 10, weight: .semibold))
          .tracking(0.9)
          .foregroundColor(Color.white.opacity(0.45))
          .padding(.horizontal, 4)

        VStack(spacing: 4) {
          ForEach(store.waitingAgents) { agent in
            Button {
              store.onSelectAgent?(agent.id)
            } label: {
              HStack(spacing: 10) {
                SWAAgentNodeBadge(initial: String(agent.name.prefix(1)), env: agent.environment, hex: agent.colorHex)
                VStack(alignment: .leading, spacing: 1) {
                  Text(agent.name)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundColor(.white)
                  Text(agent.thread)
                    .font(.system(size: 11))
                    .foregroundColor(Color.white.opacity(0.55))
                    .lineLimit(1)
                }
                Spacer()
                Text("Waiting")
                  .font(.system(size: 10.5, weight: .semibold))
                  .padding(.horizontal, 7)
                  .padding(.vertical, 2)
                  .background(Color.white.opacity(0.92))
                  .foregroundColor(Color(red: 0.03, green: 0.03, blue: 0.05))
                  .clipShape(Capsule())
              }
              .padding(.horizontal, 8)
              .padding(.vertical, 6)
              .background(Color.white.opacity(0.05))
              .clipShape(RoundedRectangle(cornerRadius: 10))
            }
            .buttonStyle(.plain)
          }
        }
      } else {
        Text(store.waitingCount > 0 ? "\(store.waitingCount) agent(s) waiting on you" : "All agents caught up.")
          .font(.system(size: 12))
          .foregroundColor(Color.white.opacity(0.5))
          .padding(.horizontal, 4)
      }

      Divider().background(Color.white.opacity(0.1))

      HStack {
        Text("Mute or unmute")
          .font(.system(size: 12.5))
          .foregroundColor(.white)
        Spacer()
        Text("⌥ Space")
          .font(.system(size: 11, weight: .semibold, design: .monospaced))
          .padding(.horizontal, 6)
          .padding(.vertical, 2)
          .background(store.isHoldingHotkey ? Color.white : Color.white.opacity(0.08))
          .foregroundColor(store.isHoldingHotkey ? Color.black : Color.white)
          .clipShape(RoundedRectangle(cornerRadius: 5))
      }
      .padding(.horizontal, 4)

      HStack {
        Text("Listening")
          .font(.system(size: 12.5))
          .foregroundColor(.white)
        Spacer()
        Toggle(
          "",
          isOn: Binding(
            get: { store.handsFree },
            set: { newValue in
              store.handsFree = newValue
              store.onToggleHandsFree?(newValue)
            }
          )
        )
        .labelsHidden()
        .toggleStyle(.switch)
        .controlSize(.small)
      }
      .padding(.horizontal, 4)

      Button {
        store.onOpenSettings?()
      } label: {
        HStack {
          Text("Gateway settings")
            .font(.system(size: 12.5))
            .foregroundColor(.white)
          Spacer()
          Text("⌘ ,")
            .font(.system(size: 11, weight: .semibold, design: .monospaced))
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(Color.white.opacity(0.08))
            .foregroundColor(.white)
            .clipShape(RoundedRectangle(cornerRadius: 5))
        }
        .padding(.horizontal, 4)
        .padding(.vertical, 3)
      }
      .buttonStyle(.plain)

      Button {
        store.onOpenTranscript?()
      } label: {
        HStack {
          Text("Transcript")
            .font(.system(size: 12.5))
            .foregroundColor(.white)
          Spacer()
          Text("⌘ T")
            .font(.system(size: 11, weight: .semibold, design: .monospaced))
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(Color.white.opacity(0.08))
            .foregroundColor(.white)
            .clipShape(RoundedRectangle(cornerRadius: 5))
        }
        .padding(.horizontal, 4)
        .padding(.vertical, 3)
      }
      .buttonStyle(.plain)

      Button {
        store.onOpenWindow?()
      } label: {
        HStack {
          Text("Open window")
            .font(.system(size: 12.5))
            .foregroundColor(.white)
          Spacer()
          Text("⌘ O")
            .font(.system(size: 11, weight: .semibold, design: .monospaced))
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(Color.white.opacity(0.08))
            .foregroundColor(.white)
            .clipShape(RoundedRectangle(cornerRadius: 5))
        }
        .padding(.horizontal, 4)
        .padding(.vertical, 3)
      }
      .buttonStyle(.plain)
    }
    .padding(12)
    .frame(width: 320)
    .background(Color(red: 0.047, green: 0.047, blue: 0.071))
  }
}

private struct SWAAgentNodeBadge: View {
  let initial: String
  let env: String
  let hex: String

  var body: some View {
    let tint = Self.color(from: hex)
    let isWork = env.lowercased() == "work"
    Text(initial)
      .font(.system(size: 10.5, weight: .bold))
      .foregroundColor(.white)
      .frame(width: 24, height: 24)
      .background(tint.opacity(0.24))
      .overlay(
        Group {
          if isWork {
            RoundedRectangle(cornerRadius: 7).stroke(tint.opacity(0.75), lineWidth: 1.4)
          } else {
            Circle().stroke(tint.opacity(0.75), lineWidth: 1.4)
          }
        }
      )
      .clipShape(isWork ? AnyShape(RoundedRectangle(cornerRadius: 7)) : AnyShape(Circle()))
  }

  private static func color(from hex: String) -> Color {
    var raw = hex.trimmingCharacters(in: .whitespacesAndNewlines)
    if raw.hasPrefix("#") { raw.removeFirst() }
    guard raw.count == 6, let val = UInt32(raw, radix: 16) else {
      return Color(red: 0.69, green: 0.74, blue: 0.93)
    }
    return Color(
      red: Double((val >> 16) & 0xFF) / 255.0,
      green: Double((val >> 8) & 0xFF) / 255.0,
      blue: Double(val & 0xFF) / 255.0
    )
  }
}
