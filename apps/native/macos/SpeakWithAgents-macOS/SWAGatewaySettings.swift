import Foundation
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
    resolve(result)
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
      #if os(iOS)
      resolve(UIPasteboard.general.string)
      #else
      resolve(NSPasteboard.general.string(forType: .string))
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
