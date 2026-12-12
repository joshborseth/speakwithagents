// [macOS]

import AppKit
import os
import SwiftUI
import React
import React_RCTAppDelegate
import ReactAppDependencyProvider

/// SwiftUI runs the app lifecycle and builds the standard main menu (including Edit > Paste,
/// which the settings screen's text fields need). The main window is plain AppKit: `AppDelegate`
/// creates it once and closing it only hides it, so the React Native surface (gateway
/// connections, the always-on microphone, the mute hotkey listener) keeps running while the app
/// lives in the menu bar, and the menu bar, the Dock icon or Command-O bring the same window back.
///
/// A SwiftUI `Window` scene would quit the app when its window closes and would build a new
/// React Native surface (a fresh JS app) every time the window reopened.
@main
struct SpeakWithAgentsApp: App {
  @NSApplicationDelegateAdaptor(AppDelegate.self) var appDelegate

  var body: some Scene {
    // The only scene. Its window never opens: the Settings menu item is replaced below with
    // one that opens the app's own settings screen.
    Settings {
      EmptyView()
    }
    .commands {
      CommandGroup(replacing: .appSettings) {
        Button("Settings…") {
          Task { @MainActor in SWAMacApp.openSettings() }
        }
        .keyboardShortcut(",", modifiers: .command)
      }
      CommandGroup(replacing: .newItem) {
        Button("Open Window") {
          Task { @MainActor in SWAMacApp.openMainWindow() }
        }
        .keyboardShortcut("o", modifiers: .command)
        Button("Transcript") {
          Task { @MainActor in SWAMacApp.openTranscript() }
        }
        .keyboardShortcut("t", modifiers: .command)
      }
    }
  }
}

// MARK: - App Delegate

class AppDelegate: NSObject, NSApplicationDelegate {
  private let reactNativeDelegate: ReactNativeDelegate
  let reactNativeFactory: RCTReactNativeFactory
  private var mainWindow: NSWindow?

  override init() {
    let delegate = ReactNativeDelegate()
    let factory = RCTReactNativeFactory(delegate: delegate)
    delegate.dependencyProvider = RCTAppDependencyProvider()

    reactNativeDelegate = delegate
    reactNativeFactory = factory
    super.init()
  }

  /// The app is dark only. Setting the appearance on the application (before any window
  /// exists) covers every window, popover, menu and alert the app owns, so nothing follows a
  /// light system appearance by accident. The menu bar and its status item keep the system's
  /// own appearance: the status item glyph is a template image the menu bar tints.
  func applicationWillFinishLaunching(_ notification: Notification) {
    NSApp.appearance = NSAppearance(named: .darkAqua)
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    // Hosted native views must be registered before the surface renders them.
    SWANativeBootstrap.registerViews()
    SWAMacApp.showMainWindow = { [weak self] in
      self?.showMainWindow()
    }
    // The status item and the Option-Space hotkey exist from launch, not only once JS asks.
    SWAMacApp.installMenuBar()
    showMainWindow()
  }

  /// Closing the window keeps the app in the menu bar.
  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
    false
  }

  /// Clicking the Dock icon while the window is closed brings it back.
  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    if !flag {
      showMainWindow()
    }
    return true
  }

  @MainActor
  func showMainWindow() {
    let window: NSWindow
    if let existing = mainWindow {
      window = existing
    } else {
      window = makeMainWindow()
      mainWindow = window
    }
    NSApp.activate(ignoringOtherApps: true)
    window.makeKeyAndOrderFront(nil)
    Self.logWindowState(window, moment: "shown")
    // Again once the JS app has mounted, to catch anything that changes the window later.
    Task { @MainActor [weak window] in
      try? await Task.sleep(nanoseconds: 3_000_000_000)
      guard let window else { return }
      AppDelegate.logWindowState(window, moment: "settled")
    }
  }

  @MainActor
  private func makeMainWindow() -> NSWindow {
    let rootView = reactNativeFactory.rootViewFactory.view(withModuleName: "SpeakWithAgents")
    let window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 380, height: 560),
      styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
      backing: .buffered,
      defer: false
    )
    window.title = "SpeakWithAgents"
    // Every layer that can show in the title bar strip is the app's #030305, so the strip is
    // dark whichever of them AppKit ends up drawing there:
    //   - the window background and appearance;
    //   - `SWAWindowBackdrop`, the full-size content view;
    //   - the React Native root view: `RCTSurfaceHostingView` paints itself pure white
    //     (`[NSColor whiteColor]` in its initializer; the macOS branch of RCTRootViewFactory
    //     never replaces it), which is what the smoke test captured in the strip;
    //   - `SWATitlebarFill`, a dark view inside the title bar itself, under the traffic lights.
    // The React Native surface stays below the bar (inside the content layout rect), so the
    // traffic lights never overlap the app and the bar stays a drag handle: a surface under
    // the bar would swallow the mouse-downs that move the window.
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.titlebarSeparatorStyle = .none
    window.appearance = NSAppearance(named: .darkAqua)
    window.backgroundColor = Self.backgroundColor
    // Closing hides the window; the same window and React Native surface come back on reopen.
    window.isReleasedWhenClosed = false
    window.minSize = NSSize(width: 320, height: 440)

    // `backgroundColor` is RCTUIView's own property (drawn in updateLayer/drawRect); a plain
    // NSView has none, so check before setting it.
    if rootView.responds(to: NSSelectorFromString("setBackgroundColor:")) {
      rootView.setValue(Self.backgroundColor, forKey: "backgroundColor")
    }

    let backdrop = SWAWindowBackdrop(frame: NSRect(origin: .zero, size: window.frame.size))
    backdrop.autoresizingMask = [.width, .height]
    window.contentView = backdrop
    backdrop.host(rootView)
    SWATitlebarFill.install(in: window)
    window.center()
    // Named for this layout, so no frame saved for a different window size is restored into it.
    _ = window.setFrameAutosaveName("SpeakWithAgentsOrbWindow")
    return window
  }

  /// The app background (#030305), as in the JS theme and the launch screen.
  static var backgroundColor: NSColor {
    NSColor(srgbRed: 3.0 / 255.0, green: 3.0 / 255.0, blue: 5.0 / 255.0, alpha: 1.0)
  }

  private static let windowLog = Logger(
    subsystem: Bundle.main.bundleIdentifier ?? "SpeakWithAgents",
    category: "Window"
  )

  /// One line in os_log category `Window` (the smoke test copies these into its summary).
  @MainActor
  private static func logWindowState(_ window: NSWindow, moment: String) {
    let content = window.contentView
    let hosted = (content as? SWAWindowBackdrop)?.hosted
    let line = [
      "window \(moment)",
      "frame=\(Self.describe(window.frame))",
      "layout=\(Self.describe(window.contentLayoutRect))",
      "fullSize=\(window.styleMask.contains(.fullSizeContentView))",
      "transparentBar=\(window.titlebarAppearsTransparent)",
      "appearance=\(window.effectiveAppearance.name.rawValue)",
      "content=\(content.map { String(describing: type(of: $0)) } ?? "nil")",
      "root=\(hosted.map { String(describing: type(of: $0)) } ?? "nil")",
      "rootFrame=\(hosted.map { Self.describe($0.frame) } ?? "nil")",
      "titlebarFill=\(SWATitlebarFill.isInstalled(in: window))",
    ].joined(separator: " ")
    windowLog.notice("\(line, privacy: .public)")
  }

  private static func describe(_ rect: NSRect) -> String {
    "\(Int(rect.origin.x)),\(Int(rect.origin.y)) \(Int(rect.width))x\(Int(rect.height))"
  }
}

/// The main window's full-size content view. Fills the whole window, the strip under the
/// transparent title bar included, with the app background (a fixed color, so it never
/// follows the system appearance), and keeps the hosted React Native view inside the
/// window's content layout rect: below the title bar, through resizes, the screen clamping
/// the first frame, an autosaved frame being restored and full screen.
private final class SWAWindowBackdrop: NSView {
  private(set) weak var hosted: NSView?

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
  }

  required init?(coder: NSCoder) {
    super.init(coder: coder)
    wantsLayer = true
  }

  override var wantsUpdateLayer: Bool { true }

  override func updateLayer() {
    layer?.backgroundColor = AppDelegate.backgroundColor.cgColor
  }

  func host(_ view: NSView) {
    view.autoresizingMask = []
    addSubview(view)
    hosted = view
    placeHosted()
  }

  override func resizeSubviews(withOldSize oldSize: NSSize) {
    super.resizeSubviews(withOldSize: oldSize)
    placeHosted()
  }

  override func layout() {
    super.layout()
    placeHosted()
  }

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    placeHosted()
  }

  private func placeHosted() {
    guard let hosted else { return }
    let target: NSRect
    if let window {
      // contentLayoutRect is in window coordinates; this view is not flipped.
      target = convert(window.contentLayoutRect, from: nil)
    } else {
      target = bounds
    }
    if hosted.frame != target {
      hosted.frame = target
    }
  }
}

/// A dark fill inside the title bar view, under the traffic lights. Whatever the title bar
/// would draw (a light material if some setting were lost, or the white React Native root
/// view showing through), the strip is the app background. It takes no clicks, so dragging
/// and double-clicking the bar behave as usual.
private final class SWATitlebarFill: NSView {
  static func install(in window: NSWindow) {
    guard !isInstalled(in: window),
      let close = window.standardWindowButton(.closeButton),
      let titlebar = close.superview
    else { return }
    let fill = SWATitlebarFill(frame: titlebar.bounds)
    fill.autoresizingMask = [.width, .height]
    // Above the bar's own background, below the buttons (siblings of the close button).
    titlebar.addSubview(fill, positioned: .below, relativeTo: close)
  }

  static func isInstalled(in window: NSWindow) -> Bool {
    guard let titlebar = window.standardWindowButton(.closeButton)?.superview else { return false }
    return titlebar.subviews.contains { $0 is SWATitlebarFill }
  }

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
  }

  required init?(coder: NSCoder) {
    super.init(coder: coder)
    wantsLayer = true
  }

  override var wantsUpdateLayer: Bool { true }

  override func updateLayer() {
    layer?.backgroundColor = AppDelegate.backgroundColor.cgColor
  }

  override func hitTest(_ point: NSPoint) -> NSView? {
    nil
  }
}

// MARK: - React Native Delegate

class ReactNativeDelegate: RCTDefaultReactNativeFactoryDelegate {
  override func sourceURL(for bridge: RCTBridge) -> URL? {
    bundleURL()
  }

  override func bundleURL() -> URL? {
#if DEBUG
    RCTBundleURLProvider.sharedSettings().jsBundleURL(forBundleRoot: "index")
#else
    Bundle.main.url(forResource: "main", withExtension: "jsbundle")
#endif
  }
}
