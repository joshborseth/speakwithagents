#if canImport(WidgetKit) && canImport(ActivityKit)
import ActivityKit
import SwiftUI
import WidgetKit

/// Nocturne Dynamic Island & Lock Screen Live Activity Widget.
/// Compiled only into the `SWAWidgetExtension` target, whose build settings define
/// `SWA_WIDGET_EXTENSION` so the `@main` widget bundle below is included there.
@available(iOS 16.2, *)
public struct SWALiveActivityWidget: Widget {
  public init() {}

  public var body: some WidgetConfiguration {
    ActivityConfiguration(for: SWAVoiceActivityAttributes.self) { context in
      SWALockScreenBannerView(state: context.state)
        .activityBackgroundTint(Color(red: 0.03, green: 0.03, blue: 0.05))
        .activitySystemActionForegroundColor(.white)
    } dynamicIsland: { context in
      let tint = Color(swaHex: context.state.colorHex)
      return DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          HStack(spacing: 8) {
            SWAMiniTangleGlyph(tint: tint, active: context.state.isActive)
              .frame(width: 24, height: 24)
            VStack(alignment: .leading, spacing: 2) {
              Text(context.state.agentName)
                .font(.system(size: 14, weight: .semibold))
                .foregroundColor(.white)
                .lineLimit(1)
              SWAEnvironmentBadge(environment: context.state.environment)
            }
          }
        }
        DynamicIslandExpandedRegion(.trailing) {
          VStack(alignment: .trailing, spacing: 4) {
            Text(context.state.phaseLabel.uppercased())
              .font(.system(size: 10, weight: .bold))
              .tracking(0.8)
              .foregroundColor(tint)
            if context.state.waitingCount > 0 {
              Text(context.state.waitingLabel)
                .lineLimit(1)
                .font(.system(size: 11, weight: .semibold))
                .padding(.horizontal, 7)
                .padding(.vertical, 2)
                .background(Color.white.opacity(0.92))
                .foregroundColor(Color(red: 0.03, green: 0.03, blue: 0.05))
                .clipShape(Capsule())
            }
          }
        }
        DynamicIslandExpandedRegion(.bottom) {
          Text(context.state.caption)
            .font(.system(size: 13, weight: .regular))
            .foregroundColor(Color.white.opacity(0.88))
            .lineLimit(2)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 4)
        }
      } compactLeading: {
        SWAMiniTangleGlyph(tint: tint, active: context.state.isActive)
          .frame(width: 18, height: 18)
      } compactTrailing: {
        if context.state.waitingCount > 0 {
          Text("\(context.state.waitingCount)")
            .font(.system(size: 11, weight: .bold))
            .foregroundColor(Color(red: 0.03, green: 0.03, blue: 0.05))
            .padding(.horizontal, 6)
            .padding(.vertical, 1)
            .background(Color.white.opacity(0.92))
            .clipShape(Capsule())
        } else {
          Circle()
            .fill(tint)
            .frame(width: 7, height: 7)
        }
      } minimal: {
        SWAMiniTangleGlyph(tint: tint, active: context.state.isActive)
          .frame(width: 16, height: 16)
      }
      .keylineTint(tint)
    }
  }
}

#if SWA_WIDGET_EXTENSION
@available(iOS 16.2, *)
@main
struct SWAWidgetExtensionBundle: WidgetBundle {
  var body: some Widget {
    SWALiveActivityWidget()
  }
}
#endif

// MARK: - Subviews

@available(iOS 16.2, *)
private struct SWALockScreenBannerView: View {
  let state: SWAVoiceActivityAttributes.ContentState

  var body: some View {
    let tint = Color(swaHex: state.colorHex)
    HStack(spacing: 12) {
      ZStack {
        Circle()
          .fill(tint.opacity(0.16))
        SWAMiniTangleGlyph(tint: tint, active: state.isActive)
          .frame(width: 28, height: 28)
      }
      .frame(width: 42, height: 42)
      .overlay(Circle().stroke(tint.opacity(0.45), lineWidth: 1))

      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 6) {
          Text(state.agentName)
            .font(.system(size: 14.5, weight: .semibold))
            .foregroundColor(.white)
            .lineLimit(1)
          SWAEnvironmentBadge(environment: state.environment)
          Spacer(minLength: 4)
          if state.waitingCount > 0 {
            Text(state.waitingLabel)
              .lineLimit(1)
              .font(.system(size: 11, weight: .semibold))
              .padding(.horizontal, 7)
              .padding(.vertical, 2)
              .background(Color.white.opacity(0.92))
              .foregroundColor(Color(red: 0.03, green: 0.03, blue: 0.05))
              .clipShape(Capsule())
          } else {
            Text(state.phaseLabel)
              .font(.system(size: 11, weight: .semibold))
              .foregroundColor(tint)
          }
        }
        Text(state.caption)
          .font(.system(size: 12.5))
          .foregroundColor(Color.white.opacity(0.82))
          .lineLimit(2)
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 12)
  }
}

@available(iOS 16.2, *)
private struct SWAEnvironmentBadge: View {
  let environment: String

  var body: some View {
    let env = environment.lowercased()
    if env == "work" {
      Text("WORK")
        .font(.system(size: 9, weight: .bold))
        .tracking(0.6)
        .padding(.horizontal, 5)
        .padding(.vertical, 2)
        .foregroundColor(Color(red: 0.49, green: 0.68, blue: 1.0))
        .background(Color(red: 0.49, green: 0.68, blue: 1.0).opacity(0.14))
        .overlay(
          RoundedRectangle(cornerRadius: 4)
            .stroke(Color(red: 0.49, green: 0.68, blue: 1.0).opacity(0.35), lineWidth: 0.8)
        )
        .clipShape(RoundedRectangle(cornerRadius: 4))
    } else if env == "personal" {
      Text("PERSONAL")
        .font(.system(size: 9, weight: .bold))
        .tracking(0.6)
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .foregroundColor(Color(red: 0.95, green: 0.78, blue: 0.57))
        .background(Color(red: 0.95, green: 0.78, blue: 0.57).opacity(0.14))
        .overlay(
          Capsule().stroke(Color(red: 0.95, green: 0.78, blue: 0.57).opacity(0.35), lineWidth: 0.8)
        )
        .clipShape(Capsule())
    }
  }
}

/// Crisp vector stylized mini Living Tangle glyph for Dynamic Island & Lock Screen.
@available(iOS 16.2, *)
private struct SWAMiniTangleGlyph: View {
  let tint: Color
  let active: Bool

  var body: some View {
    Canvas { context, size in
      let cx = size.width * 0.5
      let cy = size.height * 0.5
      let r = min(size.width, size.height) * 0.42

      // Outer subtle ring
      let outer = Path(ellipseIn: CGRect(x: cx - r, y: cy - r, width: r * 2, height: r * 2))
      context.stroke(outer, with: .color(tint.opacity(0.45)), lineWidth: 1.1)

      // Coiled organic tangle strokes
      var coil1 = Path()
      coil1.move(to: CGPoint(x: cx - r * 0.82, y: cy + r * 0.18))
      coil1.addCurve(
        to: CGPoint(x: cx + r * 0.80, y: cy - r * 0.16),
        control1: CGPoint(x: cx - r * 0.35, y: cy - r * 0.95),
        control2: CGPoint(x: cx + r * 0.50, y: cy - r * 0.75)
      )
      coil1.addCurve(
        to: CGPoint(x: cx - r * 0.42, y: cy + r * 0.65),
        control1: CGPoint(x: cx + r * 0.85, y: cy + r * 0.55),
        control2: CGPoint(x: cx + r * 0.10, y: cy + r * 0.92)
      )
      context.stroke(coil1, with: .color(tint.opacity(0.92)), lineWidth: 1.4)

      var coil2 = Path()
      coil2.move(to: CGPoint(x: cx - r * 0.45, y: cy - r * 0.68))
      coil2.addCurve(
        to: CGPoint(x: cx + r * 0.52, y: cy + r * 0.66),
        control1: CGPoint(x: cx + r * 0.62, y: cy - r * 0.35),
        control2: CGPoint(x: cx - r * 0.58, y: cy + r * 0.35)
      )
      context.stroke(coil2, with: .color(Color.white.opacity(active ? 0.78 : 0.45)), lineWidth: 1.0)

      // Dark shadowy inner pupil + subtle core spark
      let coreR = r * 0.32
      let core = Path(ellipseIn: CGRect(x: cx - coreR, y: cy - coreR, width: coreR * 2, height: coreR * 2))
      context.fill(core, with: .color(Color(red: 0.02, green: 0.02, blue: 0.04)))
      let dotR = r * 0.14
      let dot = Path(ellipseIn: CGRect(x: cx - dotR, y: cy - dotR, width: dotR * 2, height: dotR * 2))
      context.fill(dot, with: .color(tint.opacity(active ? 0.95 : 0.65)))
    }
  }
}

@available(iOS 16.2, *)
private extension SWAVoiceActivityAttributes.ContentState {
  /// "Ada waiting", "Ada +2" when others wait too, or "3 waiting" without a name.
  var waitingLabel: String {
    guard let name = waitingAgentName, !name.isEmpty else {
      return "\(waitingCount) waiting"
    }
    return waitingCount > 1 ? "\(name) +\(waitingCount - 1)" : "\(name) waiting"
  }

  /// The lower-case phase token from the app, for display ("hearing" -> "Hearing you").
  var phaseLabel: String {
    switch phase {
    case "listening":
      return "Listening"
    case "hearing":
      return "Hearing you"
    case "thinking":
      return "Thinking"
    case "hostspeaking", "agentspeaking":
      return "Speaking"
    case "muted":
      return "Muted"
    case "offline":
      return "Offline"
    default:
      return phase.capitalized
    }
  }

  /// Whether the microphone is open: the glyph is brighter unless muted or offline.
  var isActive: Bool {
    phase != "muted" && phase != "offline"
  }
}

private extension Color {
  init(swaHex: String) {
    var raw = swaHex.trimmingCharacters(in: .whitespacesAndNewlines)
    if raw.hasPrefix("#") { raw.removeFirst() }
    guard raw.count == 6, let val = UInt32(raw, radix: 16) else {
      self.init(red: 0.69, green: 0.74, blue: 0.93)
      return
    }
    self.init(
      red: Double((val >> 16) & 0xFF) / 255.0,
      green: Double((val >> 8) & 0xFF) / 255.0,
      blue: Double(val & 0xFF) / 255.0
    )
  }
}
#endif
