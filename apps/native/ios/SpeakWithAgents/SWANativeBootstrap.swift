import Foundation

/// Registers SpeakWithAgents native EffectUI hosted views once before React Native boots.
@MainActor
public enum SWANativeBootstrap {
  private static var registered = false

  public static func registerViews() {
    guard !registered else { return }
    registered = true
    SWALivingTangleView.register()
  }
}
