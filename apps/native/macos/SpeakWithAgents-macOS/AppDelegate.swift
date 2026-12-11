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
    let window = mainWindow ?? makeMainWindow()
    mainWindow = window
    NSApp.activate(ignoringOtherApps: true)
    window.makeKeyAndOrderFront(nil)
  }

  @MainActor
  private func makeMainWindow() -> NSWindow {
    let rootView = reactNativeFactory.rootViewFactory.view(withModuleName: "SpeakWithAgents")
    let window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 1280, height: 800),
      styleMask: [.titled, .closable, .miniaturizable, .resizable],
      backing: .buffered,
      defer: false
    )
    window.title = "SpeakWithAgents"
    // The JS app draws its own title row under this bar; keep the system bar quiet and dark.
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.appearance = NSAppearance(named: .darkAqua)
    window.backgroundColor = NSColor(srgbRed: 3.0 / 255.0, green: 3.0 / 255.0, blue: 5.0 / 255.0, alpha: 1.0)
    // Closing hides the window; the same window and React Native surface come back on reopen.
    window.isReleasedWhenClosed = false
    window.minSize = NSSize(width: 720, height: 480)
    window.contentView = rootView
    window.center()
    _ = window.setFrameAutosaveName("SpeakWithAgentsMainWindow")
    return window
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
