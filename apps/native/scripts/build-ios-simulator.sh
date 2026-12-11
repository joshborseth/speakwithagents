#!/usr/bin/env bash
# Builds SpeakWithAgents.app (with its Live Activity widget extension) for the iOS simulator
# and prints the .app path as the last line of stdout.
#
#   apps/native/scripts/build-ios-simulator.sh            # Release (default)
#   SWA_CONFIGURATION=Debug apps/native/scripts/build-ios-simulator.sh
#
# Release bundles main.jsbundle into the app (the "Bundle React Native code and images" phase
# runs react-native-xcode.sh, which skips bundling only for Debug simulator builds), so the
# app runs without a Metro server. CocoaPods must be installed first
# (`bun run --cwd apps/native pods:ios`). The build is unsigned and only for this Mac's CPU.
#
# Environment: SWA_CONFIGURATION (Release), SWA_DERIVED_DATA (ios/build/SimulatorDerivedData),
# SWA_BUILD_LOG (ios/build/xcodebuild-simulator.log), SWA_BUILD_NUMBER (CURRENT_PROJECT_VERSION).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "$SCRIPT_DIR/../ios" && pwd)"
CONFIGURATION="${SWA_CONFIGURATION:-Release}"
DERIVED_DATA="${SWA_DERIVED_DATA:-$IOS_DIR/build/SimulatorDerivedData}"
BUILD_LOG="${SWA_BUILD_LOG:-$IOS_DIR/build/xcodebuild-simulator.log}"
ARCH="$(uname -m)"

if [[ ! -d "$IOS_DIR/SpeakWithAgents.xcworkspace" ]]; then
  echo "error: $IOS_DIR/SpeakWithAgents.xcworkspace not found; run pod install first." >&2
  exit 1
fi

mkdir -p "$(dirname "$BUILD_LOG")"
extra=()
if [[ -n "${SWA_BUILD_NUMBER:-}" ]]; then
  extra+=("CURRENT_PROJECT_VERSION=$SWA_BUILD_NUMBER")
fi

echo "Building $CONFIGURATION for the iOS simulator ($ARCH); full log: $BUILD_LOG" >&2
set +e
xcodebuild \
  -workspace "$IOS_DIR/SpeakWithAgents.xcworkspace" \
  -scheme SpeakWithAgents \
  -configuration "$CONFIGURATION" \
  -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath "$DERIVED_DATA" \
  ARCHS="$ARCH" \
  ONLY_ACTIVE_ARCH=NO \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  ${extra[@]+"${extra[@]}"} \
  build 2>&1 | tee "$BUILD_LOG" | grep --line-buffered -E '(^|[^a-z])error:|\*\* BUILD|^=== BUILD TARGET' >&2
status="${PIPESTATUS[0]}"
set -e

if [[ "$status" -ne 0 ]]; then
  echo "error: xcodebuild failed ($status); last lines of $BUILD_LOG:" >&2
  tail -n 80 "$BUILD_LOG" >&2
  exit "$status"
fi

APP="$DERIVED_DATA/Build/Products/$CONFIGURATION-iphonesimulator/SpeakWithAgents.app"
test -x "$APP/SpeakWithAgents" || { echo "error: $APP has no executable" >&2; exit 1; }
if [[ "$CONFIGURATION" != Debug* ]]; then
  test -s "$APP/main.jsbundle" || { echo "error: main.jsbundle missing from $APP" >&2; exit 1; }
fi
test -x "$APP/PlugIns/SWAWidgetExtension.appex/SWAWidgetExtension" ||
  { echo "error: widget extension missing from $APP" >&2; exit 1; }
printf '%s\n' "$APP"
