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

    let sessionId = (payload["sessionId"] as? String) ?? "default"
    let agentName = (payload["agentName"] as? String)
      ?? (payload["speakerName"] as? String)
      ?? "Host"
    let caption = (payload["caption"] as? String)
      ?? (payload["threadTitle"] as? String)
      ?? "Ready to talk"
    let state = SWAVoiceActivityAttributes.ContentState(
      phase: (payload["phase"] as? String) ?? "idle",
      agentName: agentName,
      environment: (payload["environment"] as? String) ?? "both",
      colorHex: (payload["colorHex"] as? String) ?? "#B0BCEC",
      waitingCount: (payload["waitingCount"] as? NSNumber)?.intValue ?? 0,
      caption: caption,
      level: (payload["level"] as? NSNumber)?.doubleValue ?? 0.0
    )

    Task {
      let existing = Activity<SWAVoiceActivityAttributes>.activities.first
      let content = ActivityContent(state: state, staleDate: nil)
      if let active = existing {
        await active.update(content)
        resolve(["activityId": active.id, "updated": true])
      } else {
        do {
          let attributes = SWAVoiceActivityAttributes(sessionId: sessionId)
          let created = try Activity<SWAVoiceActivityAttributes>.request(
            attributes: attributes,
            content: content,
            pushType: nil
          )
          resolve(["activityId": created.id, "created": true])
        } catch {
          reject("LIVE_ACTIVITY_ERROR", "Failed to start Live Activity: \(error.localizedDescription)", error)
        }
      }
    }
    #else
    resolve(["supported": false])
    #endif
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
    Task {
      for activity in Activity<SWAVoiceActivityAttributes>.activities {
        await activity.end(nil, dismissalPolicy: .immediate)
      }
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
