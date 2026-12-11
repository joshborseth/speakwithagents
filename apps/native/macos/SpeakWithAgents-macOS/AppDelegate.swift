// [macOS]

import AppKit
import SwiftUI
import React
import React_RCTAppDelegate
import ReactAppDependencyProvider

/// SwiftUI runs the app lifecycle and builds the standard main menu (including Edit > Paste,
/// which the settings screen's text fields need). The main window is plain AppKit: `AppDelegate`
/// creates it once and closing it only hides it, so the React Native surface (gateway
/// connections, the hold-to-talk hotkey listener) keeps running while the app lives in the
/// menu bar, and the menu bar, the Dock icon or Command-O bring the same window back.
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
  }

  @MainActor
  private func makeMainWindow() -> NSWindow {
    let rootView = reactNativeFactory.rootViewFactory.view(withModuleName: "SpeakWithAgents")
    let window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 1280, height: 800),
      styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
      backing: .buffered,
      defer: false
    )
    window.title = "SpeakWithAgents"
    // The title bar is transparent and untitled, over a dark backdrop that fills the whole
    // window, so the bar is the app's #030305 whatever the system appearance (a light runner
    // drew it white when the bar showed only the window background). The React Native surface
    // sits below the bar, inside the content layout rect, so the traffic lights never overlap
    // the app and the bar stays a drag handle; a surface under the bar would swallow the
    // mouse-downs that move the window. The JS app draws its own title row below the bar.
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.titlebarSeparatorStyle = .none
    window.appearance = NSAppearance(named: .darkAqua)
    window.backgroundColor = Self.backgroundColor
    // Closing hides the window; the same window and React Native surface come back on reopen.
    window.isReleasedWhenClosed = false
    window.minSize = NSSize(width: 720, height: 480)

    let backdrop = SWAWindowBackdrop(frame: NSRect(origin: .zero, size: window.frame.size))
    backdrop.autoresizingMask = [.width, .height]
    window.contentView = backdrop
    // In window coordinates, which for a full-size content view are the backdrop's own.
    // Fixed top margin (the title bar), flexible size: the surface follows window resizes.
    rootView.frame = window.contentLayoutRect
    rootView.autoresizingMask = [.width, .height]
    backdrop.addSubview(rootView)
    window.center()
    _ = window.setFrameAutosaveName("SpeakWithAgentsMainWindow")
    return window
  }

  /// The app background (#030305), as in the JS theme and the launch screen.
  static var backgroundColor: NSColor {
    NSColor(srgbRed: 3.0 / 255.0, green: 3.0 / 255.0, blue: 5.0 / 255.0, alpha: 1.0)
  }
}

/// Fills the whole main window, the strip under the transparent title bar included, with the
/// app background. Its color is fixed, so it never follows the system appearance.
private final class SWAWindowBackdrop: NSView {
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
