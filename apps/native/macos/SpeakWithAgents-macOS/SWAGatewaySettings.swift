import Foundation
import os
import React
import Security
#if os(iOS)
import UIKit
#else
import AppKit
#endif

/// Persists the Personal and Work gateway URLs across launches, and reads the clipboard
/// for the settings screen's Paste buttons.
///
/// Each URL carries its access token, so it goes in the Keychain. A build signed without a
/// keychain entitlement (an ad-hoc or freshly re-signed sideload) can have Keychain writes
/// refused; then the URLs fall back to app preferences and `storage` says so, so the
/// settings screen can tell the user. The same file is compiled into the iOS and macOS apps.
///
/// macOS uses only the data-protection Keychain (the iOS-style one). The file-based login
/// keychain ties each item to the code signature of the app that wrote it, and an ad-hoc
/// signature changes with every build, so every update would show a "wants to use your
/// confidential information" password prompt. An ad-hoc signed build has no keychain
/// entitlement, so the data-protection Keychain refuses it (errSecMissingEntitlement) and the
/// URLs go to preferences without any prompt; a properly signed build gets the Keychain.
///
/// `load` also returns `demo`: true when the app was launched with `-swa.demo YES` (the
/// argument lands in UserDefaults' argument domain), which CI uses to open the demo agents.
/// When launched for the end-to-end test (see `SWAE2E`) it also returns
/// `e2e: { gatewayUrl, talk }`; that URL is used for this launch only and never saved.
@objc(SWAGatewaySettings)
public final class SWAGatewaySettings: NSObject {
  private static let service = "SpeakWithAgents.gateway"
  private static let keys = ["personalUrl", "workUrl"]
  private static let defaultsPrefix = "swa.gateway."
  private static let demoKey = "swa.demo"

  @objc public static func requiresMainQueueSetup() -> Bool { false }

  @objc(load:rejecter:)
  public func load(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    var result: [String: Any] = ["storage": "keychain"]
    var usedPreferences = false
    for key in Self.keys {
      if let value = Self.keychainRead(key) {
        result[key] = value
      } else if let value = UserDefaults.standard.string(forKey: Self.defaultsPrefix + key) {
        result[key] = value
        usedPreferences = true
      }
    }
    if usedPreferences { result["storage"] = "preferences" }
    result["demo"] = UserDefaults.standard.bool(forKey: Self.demoKey)
    if let url = SWAE2E.gatewayUrl {
      result["e2e"] = ["gatewayUrl": url, "talk": SWAE2E.micClip != nil]
      SWAE2E.log("launch: gateway \(SWAE2E.maskedGatewayUrl), mic clip \(SWAE2E.micClipDescription)")
    }
    resolve(result)
  }

  /// One line from the JavaScript end-to-end driver into os_log category `E2E`. Does nothing
  /// unless the app was launched for the end-to-end test.
  @objc(e2eLog:)
  public func e2eLog(_ line: String) {
    SWAE2E.log(line)
  }

  @objc(save:resolver:rejecter:)
  public func save(
    _ payload: NSDictionary,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    var storage = "keychain"
    for key in Self.keys {
      let value = (payload[key] as? String) ?? ""
      if value.isEmpty {
        Self.keychainDelete(key)
        UserDefaults.standard.removeObject(forKey: Self.defaultsPrefix + key)
        continue
      }
      if Self.keychainWrite(key, value) {
        UserDefaults.standard.removeObject(forKey: Self.defaultsPrefix + key)
      } else {
        // Drop any older Keychain copy, or `load` would keep returning it over this value.
        Self.keychainDelete(key)
        UserDefaults.standard.set(value, forKey: Self.defaultsPrefix + key)
        storage = "preferences"
      }
    }
    resolve(["storage": storage])
  }

  @objc(clear:rejecter:)
  public func clear(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    for key in Self.keys {
      Self.keychainDelete(key)
      UserDefaults.standard.removeObject(forKey: Self.defaultsPrefix + key)
    }
    resolve(nil)
  }

  @objc(readClipboard:rejecter:)
  public func readClipboard(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.main.async {
      // Checking for text first is free: only reading it can show the system's paste prompt,
      // so a clipboard without text is never read (the first-run screen checks it by itself).
      #if os(iOS)
      let pasteboard = UIPasteboard.general
      resolve(pasteboard.hasStrings ? pasteboard.string : nil)
      #else
      let pasteboard = NSPasteboard.general
      resolve(pasteboard.availableType(from: [.string]) != nil ? pasteboard.string(forType: .string) : nil)
      #endif
    }
  }

  // MARK: Keychain

  private static func baseQuery(_ key: String) -> [String: Any] {
    var query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: key,
    ]
    #if os(macOS)
    query[kSecUseDataProtectionKeychain as String] = true
    #endif
    return query
  }

  private static func keychainRead(_ key: String) -> String? {
    var query = baseQuery(key)
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
          let data = item as? Data
    else { return nil }
    return String(data: data, encoding: .utf8)
  }

  private static func keychainWrite(_ key: String, _ value: String) -> Bool {
    let data = Data(value.utf8)
    let update = SecItemUpdate(baseQuery(key) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
    if update == errSecSuccess { return true }
    guard update == errSecItemNotFound else { return false }
    var add = baseQuery(key)
    add[kSecValueData as String] = data
    add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
    return SecItemAdd(add as CFDictionary, nil) == errSecSuccess
  }

  private static func keychainDelete(_ key: String) {
    SecItemDelete(baseQuery(key) as CFDictionary)
  }
}

/// Launch arguments for the CI end-to-end test (`apps/native/scripts/lib/gateway-e2e.sh`), which
/// points the real app at a demo gateway on the same machine and drives one voice turn:
///
/// - `-swa.e2e.gatewayUrl ws://127.0.0.1:<port>/rpc?token=<token>`: connect to this gateway as
///   Personal for this launch, without saving it. Only a loopback host (127.0.0.1, ::1,
///   localhost) is accepted; the iOS simulator shares the Mac's loopback.
/// - `-swa.e2e.micClip <path>`: with the gateway URL, `SWAAudioBridge` plays this 16 kHz mono
///   PCM16 file into the capture path instead of opening the microphone (the simulator and the
///   CI Mac have none); the app starts capturing as soon as it is connected. A relative path
///   is under the app's home directory (on the simulator, its data container).
/// - `-swa.e2e.reportFile <path>`: with the gateway URL, also append each progress line to
///   this file (relative paths as above), which the test polls.
///
/// Both are read only from the argument domain (the command line of this launch), never from
/// saved preferences, so nothing a previous run or `defaults write` left behind turns them on.
/// Progress goes to os_log category `E2E` with public strings; the token is masked.
enum SWAE2E {
  static let gatewayUrlKey = "swa.e2e.gatewayUrl"
  static let micClipKey = "swa.e2e.micClip"
  static let reportFileKey = "swa.e2e.reportFile"

  private static let arguments: [String: Any] =
    UserDefaults.standard.volatileDomain(forName: UserDefaults.argumentDomain)

  private static let loopbackHosts: Set<String> = ["127.0.0.1", "localhost", "::1"]

  /// The end-to-end gateway URL, when given and on a loopback host.
  static let gatewayUrl: String? = {
    guard let raw = arguments[gatewayUrlKey] as? String,
          let components = URLComponents(string: raw),
          let scheme = components.scheme?.lowercased(), scheme == "ws" || scheme == "wss",
          let host = components.host?.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]")),
          loopbackHosts.contains(host)
    else { return nil }
    return raw
  }()

  static var enabled: Bool { gatewayUrl != nil }

  static var maskedGatewayUrl: String {
    guard let url = gatewayUrl, var components = URLComponents(string: url) else { return "none" }
    components.queryItems = components.queryItems?.map {
      $0.name == "token" ? URLQueryItem(name: "token", value: "masked") : $0
    }
    return components.string ?? "masked"
  }

  /// A path argument, when the test is on; relative paths are under the app's home directory.
  private static func pathArgument(_ key: String) -> String? {
    guard enabled, let raw = arguments[key] as? String, !raw.isEmpty else { return nil }
    return raw.hasPrefix("/") ? raw : (NSHomeDirectory() as NSString).appendingPathComponent(raw)
  }

  private static let micClipPath: String? = pathArgument(micClipKey)
  private static let reportPath: String? = pathArgument(reportFileKey)
  private static let reportQueue = DispatchQueue(label: "com.speakwithagents.e2e-report")

  /// The clip's PCM, when given and readable (an odd trailing byte is dropped).
  static let micClip: Data? = {
    guard let path = micClipPath, let data = FileManager.default.contents(atPath: path), data.count >= 2 else {
      return nil
    }
    return data.prefix(data.count - data.count % 2)
  }()

  static var micClipDescription: String {
    guard let path = micClipPath else { return "none" }
    guard let clip = micClip else { return "unreadable at \(path)" }
    return "\(clip.count) bytes (\(String(format: "%.2f", Double(clip.count) / 32_000)) s)"
  }

  private static let logger = Logger(subsystem: Bundle.main.bundleIdentifier ?? "SpeakWithAgents", category: "E2E")

  static func log(_ line: String) {
    guard enabled else { return }
    logger.notice("\(line, privacy: .public)")
    guard let path = reportPath else { return }
    let stamped = Data("\(String(format: "%.3f", Date().timeIntervalSince1970)) \(line)\n".utf8)
    reportQueue.async {
      if let handle = FileHandle(forWritingAtPath: path) {
        handle.seekToEndOfFile()
        handle.write(stamped)
        try? handle.close()
      } else {
        FileManager.default.createFile(atPath: path, contents: stamped)
      }
    }
  }
}
