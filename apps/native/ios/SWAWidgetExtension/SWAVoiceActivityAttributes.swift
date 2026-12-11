#if canImport(ActivityKit)
import ActivityKit
import Foundation

// Widget-extension copy of the Live Activity attributes.
//
// The app target defines the same type in `SpeakWithAgents/SWALiveActivity.swift`, which also
// imports React and so cannot be compiled into the extension. ActivityKit matches a running
// activity to the widget's `ActivityConfiguration` by the attributes type's name and its
// Codable shape, so this copy MUST stay identical to the app's definition (same type name,
// same `ContentState` fields and types). To share a single file instead, move the struct out
// of `SWALiveActivity.swift` into this file and add this file to the app target's Sources too.
@available(iOS 16.2, *)
public struct SWAVoiceActivityAttributes: ActivityAttributes {
  public struct ContentState: Codable, Hashable {
    public var phase: String
    public var agentName: String
    public var environment: String
    public var colorHex: String
    public var waitingCount: Int
    public var caption: String
    public var level: Double

    public init(
      phase: String,
      agentName: String,
      environment: String,
      colorHex: String,
      waitingCount: Int,
      caption: String,
      level: Double
    ) {
      self.phase = phase
      self.agentName = agentName
      self.environment = environment
      self.colorHex = colorHex
      self.waitingCount = waitingCount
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
