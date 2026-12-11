#!/usr/bin/env bash
# Launch smoke test for the iOS app in a simulator. Installs a simulator build, launches it
# twice and fails when the app crashes or exits, logs a fatal JavaScript/native error, or
# shows a blank screen:
#
#   1. first-run: a plain launch on a fresh install (expected: the gateway settings screen).
#   2. demo: launched with `-swa.demo YES` (expected: the demo agents and the Living Tangle;
#      until the app reads the flag it still shows the settings screen, so the test does not
#      check which screen it is). Two screenshots a moment apart, plus an optional video.
#
#   apps/native/scripts/ios-simulator-smoke.sh <SpeakWithAgents.app> <out-dir> [simulator-udid]
#
# Writes screenshots, logs, crash reports and summary.md into <out-dir>. Works on any Mac
# with Xcode; the simulator is picked with pick-ios-simulator.sh unless a UDID is given.
# Environment: SWA_SMOKE_WAIT_SECONDS (15), SWA_SMOKE_VIDEO (1; 0 skips the recording).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/smoke-common.sh
source "$SCRIPT_DIR/lib/smoke-common.sh"

if [[ $# -lt 2 ]]; then
  echo "usage: $0 <SpeakWithAgents.app> <out-dir> [simulator-udid]" >&2
  exit 2
fi
APP="$(cd "$1" && pwd)"
OUT="$(mkdir -p "$2" && cd "$2" && pwd)"
UDID="${3:-${SWA_SIMULATOR_UDID:-}}"
if [[ -z "$UDID" ]]; then
  UDID="$("$SCRIPT_DIR/pick-ios-simulator.sh")"
fi

BUNDLE_ID="$(smoke_plist_get "$APP/Info.plist" CFBundleIdentifier)"
EXECUTABLE="$(smoke_plist_get "$APP/Info.plist" CFBundleExecutable)"
# Status bar (top) and home indicator (bottom) are system chrome, not the app.
CROP_TOP=0.08
CROP_BOTTOM=0.05

smoke_init "$OUT" "iOS simulator"
MARKER="$OUT/.started"
touch "$MARKER"

LOG_PID=""
VIDEO_PID=""
cleanup() {
  smoke_stop_background "$VIDEO_PID" INT
  smoke_stop_background "$LOG_PID"
}
trap cleanup EXIT

smoke_log "Booting simulator $UDID"
xcrun simctl boot "$UDID" 2>/dev/null || true
xcrun simctl bootstatus "$UDID" -b >"$OUT/bootstatus.log" 2>&1
xcrun simctl list devices "$UDID" >>"$OUT/bootstatus.log" 2>&1 || true
# Fixed status bar, so screenshots are comparable between runs. Optional.
xcrun simctl status_bar "$UDID" override --time 9:41 --batteryState charged --batteryLevel 100 \
  --cellularBars 4 --wifiBars 3 >/dev/null 2>&1 || true

smoke_log "Installing $BUNDLE_ID"
xcrun simctl uninstall "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
if xcrun simctl install "$UDID" "$APP" 2>"$OUT/install.log"; then
  smoke_record pass "install" "$BUNDLE_ID"
else
  smoke_record fail "install" "$(tail -c 300 "$OUT/install.log")"
  smoke_finish
fi
# The app asks for the microphone only when the user first talks; granting it up front keeps
# a permission prompt out of the screenshots if that ever changes.
xcrun simctl privacy "$UDID" grant microphone "$BUNDLE_ID" >/dev/null 2>&1 ||
  smoke_record warn "microphone permission" "simctl privacy grant failed"

start_log_stream() { # file
  xcrun simctl spawn "$UDID" log stream --level debug --style compact \
    --predicate "process == \"$EXECUTABLE\"" >"$1" 2>&1 &
  LOG_PID=$!
  sleep 2
}

# launch <name> <screenshot-count> [app arguments...]
launch() {
  local name="$1" shots="$2"
  shift 2
  local dir="$OUT/$name"
  mkdir -p "$dir"
  smoke_log "Launch '$name' ${*:+with $*}"

  start_log_stream "$dir/os-log.txt"
  if [[ "$shots" -gt 1 && "${SWA_SMOKE_VIDEO:-1}" == "1" ]]; then
    # simctl finishes the file on SIGINT, but a background job of a non-interactive shell
    # starts with SIGINT ignored, so restore the default disposition before exec.
    python3 -c 'import os, signal, sys; signal.signal(signal.SIGINT, signal.SIG_DFL); os.execvp(sys.argv[1], sys.argv[1:])' \
      xcrun simctl io "$UDID" recordVideo --codec=h264 --force "$dir/$name.mp4" >"$dir/video.log" 2>&1 &
    VIDEO_PID=$!
  fi

  local launched pid
  if ! launched="$(xcrun simctl launch --terminate-running-process \
    --stdout="$dir/stdout.txt" --stderr="$dir/stderr.txt" "$UDID" "$BUNDLE_ID" "$@" 2>&1)"; then
    smoke_record fail "$name: launch" "$launched"
    smoke_stop_background "$VIDEO_PID" INT
    VIDEO_PID=""
    smoke_stop_background "$LOG_PID"
    LOG_PID=""
    return 0
  fi
  pid="${launched##*: }"
  smoke_log "pid $pid"

  if smoke_wait_alive "$pid"; then
    smoke_record pass "$name: still running after ${SMOKE_WAIT_SECONDS}s" "pid $pid"
  else
    smoke_record fail "$name: still running after ${SMOKE_WAIT_SECONDS}s" "the app exited or crashed"
  fi

  xcrun simctl io "$UDID" screenshot --type=png "$dir/$name.png" >/dev/null 2>&1 || true
  smoke_check_screenshot "$name" "$dir/$name.png" "$CROP_TOP" "$CROP_BOTTOM"
  if [[ "$shots" -gt 1 ]]; then
    sleep 1.5
    xcrun simctl io "$UDID" screenshot --type=png "$dir/$name-2.png" >/dev/null 2>&1 || true
    smoke_compare_screenshots "$name" "$dir/$name.png" "$dir/$name-2.png" "$CROP_TOP" "$CROP_BOTTOM"
    sleep 2
  fi

  if kill -0 "$pid" 2>/dev/null; then
    smoke_record pass "$name: still running after screenshots" "pid $pid"
  else
    smoke_record fail "$name: still running after screenshots" "the app exited or crashed"
  fi

  if [[ -n "$VIDEO_PID" ]]; then
    smoke_stop_background "$VIDEO_PID" INT
    VIDEO_PID=""
    if [[ ! -s "$dir/$name.mp4" ]]; then
      rm -f "$dir/$name.mp4"
      smoke_record warn "$name: video" "recording failed (optional), see video.log"
    fi
  fi
  smoke_stop_background "$LOG_PID"
  LOG_PID=""
  xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true

  # The stream can miss lines from before it attached; `log show` reads the store afterwards.
  xcrun simctl spawn "$UDID" log show --style compact --info --debug --last 2m \
    --predicate "process == \"$EXECUTABLE\"" >"$dir/os-log-show.txt" 2>&1 || true
  smoke_check_logs "$name" "$dir/os-log.txt" "$dir/os-log-show.txt" "$dir/stdout.txt" "$dir/stderr.txt"
}

launch first-run 1
launch demo 2 -swa.demo YES

# ReportCrash writes reports a few seconds after a crash.
sleep 5
smoke_collect_crash_reports "iOS" "$MARKER" "$OUT/crash-reports" "$EXECUTABLE" \
  "$HOME/Library/Developer/CoreSimulator/Devices/$UDID/data/Library/Logs/CrashReporter"

smoke_finish
