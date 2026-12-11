import Foundation
import React
#if canImport(ActivityKit)
import ActivityKit
#endif

// `SWAVoiceActivityAttributes` lives in `SWAWidgetExtension/SWAVoiceActivityAttributes.swift`,
// which is compiled into both this app and the widget extension.

/// React Native bridge managing local ActivityKit Live Activities on iPhone.
@objc(SWALiveActivityBridge)
open class SWALiveActivityBridge: NSObject {
  @objc
  public static func requiresMainQueueSetup() -> Bool {
    false
  }

  @objc(isSupported:rejecter:)
  public func isSupported(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      resolve(ActivityAuthorizationInfo().areActivitiesEnabled)
      return
    }
    #endif
    resolve(false)
  }

  /// Starts the Live Activity, or updates the running one, from a `toNativeLiveActivity`
  /// payload: `phase`, `speakerName`/`agentName`, `threadTitle`, `caption`, `environment`,
  /// `colorHex`, `waitingCount` (number) and `waitingAgentName` (string or null). Resolves with
  /// `{ supported: false, reason? }` when Live Activities are unavailable, else
  /// `{ activityId, created }`, or `{ superseded: true }` when a newer `startOrUpdate` or
  /// `endAll` was applied first. The TypeScript only calls `sync`, which ignores the result.
  @objc(startOrUpdate:resolver:rejecter:)
  public func startOrUpdate(
    _ payload: NSDictionary,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    #if canImport(ActivityKit)
    guard #available(iOS 16.2, *) else {
      resolve(["supported": false])
      return
    }
    guard ActivityAuthorizationInfo().areActivitiesEnabled else {
      resolve(["supported": false, "reason": "disabled"])
      return
    }

    let sessionId = Self.string(payload, "sessionId") ?? "default"
    let agentName = Self.string(payload, "agentName") ?? Self.string(payload, "speakerName") ?? "Host"
    let caption = Self.string(payload, "caption") ?? Self.string(payload, "threadTitle") ?? "Ready to talk"
    let state = SWAVoiceActivityAttributes.ContentState(
      phase: Self.string(payload, "phase") ?? "idle",
      agentName: agentName,
      environment: Self.string(payload, "environment") ?? "both",
      colorHex: Self.string(payload, "colorHex") ?? "#B0BCEC",
      waitingCount: (payload["waitingCount"] as? NSNumber)?.intValue ?? 0,
      // JS `null` arrives as NSNull, which the cast turns into nil.
      waitingAgentName: Self.string(payload, "waitingAgentName"),
      caption: caption,
      level: (payload["level"] as? NSNumber)?.doubleValue ?? 0.0
    )

    // React Native calls this module's methods on one serial queue, so `sequence` grows in
    // call order. Each call runs in its own Task and Tasks may start in any order, so the store
    // drops an update or an end-all that arrives after a newer call.
    let order = nextOrder()
    Task {
      do {
        guard let outcome = try await SWALiveActivityStore.shared.apply(state, sessionId: sessionId, order: order) else {
          resolve(["superseded": true])
          return
        }
        resolve(["activityId": outcome.activityId, "created": outcome.created])
      } catch {
        reject("LIVE_ACTIVITY_ERROR", "Failed to start Live Activity: \(error.localizedDescription)", error)
      }
    }
    #else
    resolve(["supported": false])
    #endif
  }

  /// Shared by `startOrUpdate` and `endAll`; only touched on the module's method queue.
  private var sequence: UInt64 = 0

  private func nextOrder() -> UInt64 {
    sequence += 1
    return sequence
  }

  /// A non-empty string value, or nil (missing, NSNull, other types, or "").
  private static func string(_ payload: NSDictionary, _ key: String) -> String? {
    guard let value = payload[key] as? String, !value.isEmpty else { return nil }
    return value
  }

  @objc(endAll:rejecter:)
  public func endAll(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    #if canImport(ActivityKit)
    guard #available(iOS 16.2, *) else {
      resolve(nil)
      return
    }
    // Ordered with `startOrUpdate`: an end-all never ends an activity a later update made.
    let order = nextOrder()
    Task {
      await SWALiveActivityStore.shared.endAll(order: order)
      resolve(nil)
    }
    #else
    resolve(nil)
    #endif
  }

  /// Fire-and-forget sync entrypoint used by `LiveActivityService`.
  @objc(sync:)
  public func sync(_ payload: NSDictionary) {
    startOrUpdate(payload, resolver: { _ in }, rejecter: { _, _, _ in })
  }
}

/// Alias module name matching `Native.Device.module("SWALiveActivity")`.
@objc(SWALiveActivity)
public final class SWALiveActivity: SWALiveActivityBridge {}

#if canImport(ActivityKit)
/// Owns the one Live Activity. An actor, so two quick updates cannot both see "no activity"
/// and each start one; `Activity.request` is synchronous, so the new activity is recorded
/// before any other call runs.
///
/// Every call carries the bridge's `order` (call order). A call older than the newest one
/// already applied is dropped, so an end-all cannot undo a later update and a late update
/// cannot bring back an activity a later end-all ended. Activities an end-all is still ending
/// (it awaits between them) are never reused by an update that runs meanwhile.
@available(iOS 16.2, *)
private actor SWALiveActivityStore {
  static let shared = SWALiveActivityStore()

  struct Outcome: Sendable {
    let activityId: String
    let created: Bool
  }

  private var current: Activity<SWAVoiceActivityAttributes>?
  private var lastOrder: UInt64 = 0
  private var ending: Set<String> = []

  /// Nil when a newer call has already been applied.
  func apply(
    _ state: SWAVoiceActivityAttributes.ContentState,
    sessionId: String,
    order: UInt64
  ) async throws -> Outcome? {
    guard order > lastOrder else { return nil }
    lastOrder = order
    let content = ActivityContent(state: state, staleDate: nil)
    var running: Activity<SWAVoiceActivityAttributes>? = nil
    if let known = current, isUsable(known) {
      running = known
    } else {
      running = Activity<SWAVoiceActivityAttributes>.activities.first(where: { isUsable($0) })
    }
    if let running = running {
      current = running
      await running.update(content)
      return Outcome(activityId: running.id, created: false)
    }
    let created = try Activity<SWAVoiceActivityAttributes>.request(
      attributes: SWAVoiceActivityAttributes(sessionId: sessionId),
      content: content,
      pushType: nil
    )
    current = created
    return Outcome(activityId: created.id, created: true)
  }

  /// Ends every activity of this app, unless a newer update has already been applied.
  func endAll(order: UInt64) async {
    guard order > lastOrder else { return }
    lastOrder = order
    current = nil
    let activities = Activity<SWAVoiceActivityAttributes>.activities
    for activity in activities {
      ending.insert(activity.id)
    }
    for activity in activities {
      await activity.end(nil, dismissalPolicy: .immediate)
      ending.remove(activity.id)
    }
  }

  private func isUsable(_ activity: Activity<SWAVoiceActivityAttributes>) -> Bool {
    !ending.contains(activity.id) && Self.isLive(activity)
  }

  /// Still on screen and updatable (`.stale` only means the system shows it as out of date).
  private static func isLive(_ activity: Activity<SWAVoiceActivityAttributes>) -> Bool {
    switch activity.activityState {
    case .active, .stale:
      return true
    default:
      return false
    }
  }
}
#endif
