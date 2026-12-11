#if canImport(ActivityKit)
import ActivityKit
import Foundation

// Live Activity attributes, shared by the app (which starts and updates the activity in
// `SWALiveActivity.swift`) and the widget extension (which draws it in
// `SWALiveActivityWidget.swift`). This one file is compiled into both targets, so the two
// sides cannot drift: ActivityKit matches a running activity to the widget's
// `ActivityConfiguration` by this type and its Codable shape.
//
// The fields mirror what `LiveActivityService.ts` (`toNativeLiveActivity`) sends to
// `SWALiveActivity.sync`: `phase` is lower case (`idle`, `listening`, `thinking`, `speaking`,
// `waiting`, `handsfree`, ...), `agentName` is the current speaker, `caption` is the thread
// title or "<agent> needs you", and `waitingAgentName` is the agent waiting on the user, if any.
@available(iOS 16.2, *)
public struct SWAVoiceActivityAttributes: ActivityAttributes {
  public struct ContentState: Codable, Hashable {
    public var phase: String
    public var agentName: String
    public var environment: String
    public var colorHex: String
    public var waitingCount: Int
    /// The agent waiting on the user (the first one, when several are), or nil.
    /// Optional, so state encoded by an older build still decodes.
    public var waitingAgentName: String?
    public var caption: String
    public var level: Double

    public init(
      phase: String,
      agentName: String,
      environment: String,
      colorHex: String,
      waitingCount: Int,
      waitingAgentName: String?,
      caption: String,
      level: Double
    ) {
      self.phase = phase
      self.agentName = agentName
      self.environment = environment
      self.colorHex = colorHex
      self.waitingCount = waitingCount
      self.waitingAgentName = waitingAgentName
      self.caption = caption
      self.level = level
    }
  }

  public var sessionId: String

  public init(sessionId: String) {
    self.sessionId = sessionId
  }
}
#endif
