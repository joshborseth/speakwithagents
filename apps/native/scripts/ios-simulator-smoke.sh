#!/usr/bin/env bash
# Launch smoke test for the iOS app in a simulator. Installs a simulator build, launches it
# twice and fails when the app crashes or exits, logs a fatal JavaScript/native error, or
# shows a blank screen:
#
#   1. first-run: a plain launch on a fresh install (expected: the gateway settings screen).
#   2. demo: launched with `-swa.demo YES -swa.forceMotion YES` (the demo agents and the
#      Living Tangle, animating even where the system asks for reduced motion). Two
#      screenshots 2 s apart must differ (the tangle moves), and the hold-to-talk button
#      must show in the bottom dock (a warning for now, see DOCK_* below). A screen
#      recording is kept only when the motion check fails.
#
#   apps/native/scripts/ios-simulator-smoke.sh <SpeakWithAgents.app> <out-dir> [simulator-udid]
#
# Writes screenshots, logs, crash reports and summary.md into <out-dir>. Works on any Mac
# with Xcode; the simulator is picked with pick-ios-simulator.sh unless a UDID is given.
# The LivingTangle os_log lines of each launch are copied into summary.md.
# Environment: SWA_SMOKE_WAIT_SECONDS (15), SWA_SMOKE_VIDEO (1; 0 skips the recording),
# SWA_SMOKE_MIN_CHANGE (0.002), SWA_SMOKE_MIN_DOCK_WHITE (0.05).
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
# Band around the bottom dock's hold-to-talk button, as fractions of the screenshot: the
# dock is centered 38 pt above the bottom (design/mockups/nocturne-d-synapse.html) and the
# button is at least 180 pt wide and 48 pt tall. On a 402x874 pt iPhone the button spans
# x 0.28-0.72, y 0.87-0.93; the band leaves room for other iPhone sizes. Only a warning
# until a run has shown the button drawn there; then pass `fail` to smoke_check_dock.
DOCK_X0=0.25
DOCK_X1=0.75
DOCK_Y0=0.84
DOCK_Y1=0.97
DOCK_SEVERITY=warn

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

# launch <name> <plain|demo> [app arguments...]
launch() {
  local name="$1" mode="$2"
  shift 2
  local dir="$OUT/$name"
  mkdir -p "$dir"
  smoke_log "Launch '$name' ${*:+with $*}"

  start_log_stream "$dir/os-log.txt"
  if [[ "$mode" == "demo" && "${SWA_SMOKE_VIDEO:-1}" == "1" ]]; then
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
  # A cold simulator can stall the app's main thread while its Metal shader compiler service
  # starts: black screen, process alive, no frame after the first (seen once in CI on code that
  # had passed three times). One relaunch tells that apart from an app that draws nothing: a
  # real blank screen is blank again and fails below. The stall is recorded as a warning.
  if kill -0 "$pid" 2>/dev/null && smoke_screenshot_blank "$dir/$name.png" "$CROP_TOP" "$CROP_BOTTOM"; then
    mv "$dir/$name.png" "$dir/$name-attempt1.png"
    smoke_record warn "$name: first attempt" "blank screen after ${SMOKE_WAIT_SECONDS}s with the app alive (kept as $name-attempt1.png); relaunched once"
    if launched="$(xcrun simctl launch --terminate-running-process \
      --stdout="$dir/stdout-2.txt" --stderr="$dir/stderr-2.txt" "$UDID" "$BUNDLE_ID" "$@" 2>&1)"; then
      pid="${launched##*: }"
      smoke_log "relaunched, pid $pid"
      smoke_wait_alive "$pid" || smoke_record fail "$name: relaunch still running after ${SMOKE_WAIT_SECONDS}s" "the app exited or crashed"
      xcrun simctl io "$UDID" screenshot --type=png "$dir/$name.png" >/dev/null 2>&1 || true
    else
      smoke_record fail "$name: relaunch" "$launched"
    fi
  fi
  smoke_check_screenshot "$name" "$dir/$name.png" "$CROP_TOP" "$CROP_BOTTOM"
  local moved=0
  if [[ "$mode" == "demo" ]]; then
    smoke_check_dock "$name" "$dir/$name.png" "$DOCK_X0" "$DOCK_X1" "$DOCK_Y0" "$DOCK_Y1" "$DOCK_SEVERITY"
    sleep 2
    xcrun simctl io "$UDID" screenshot --type=png "$dir/$name-2.png" >/dev/null 2>&1 || true
    if smoke_compare_screenshots "$name" "$dir/$name.png" "$dir/$name-2.png" "$CROP_TOP" "$CROP_BOTTOM"; then
      moved=1
    fi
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
    if [[ "$moved" -eq 1 ]]; then
      # The screenshots already prove the screen moves; the video would only add megabytes.
      rm -f "$dir/$name.mp4" "$dir/video.log"
    elif [[ ! -s "$dir/$name.mp4" ]]; then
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
  smoke_check_logs "$name" "$dir/os-log.txt" "$dir/os-log-show.txt" "$dir/stdout.txt" "$dir/stderr.txt" \
    "$dir/stdout-2.txt" "$dir/stderr-2.txt"
  local none=pass
  if [[ "$mode" == "demo" ]]; then none=warn; fi
  smoke_category_lines "$name" LivingTangle "$none" "$dir/os-log-show.txt" "$dir/os-log.txt"
}

launch first-run plain
launch demo demo -swa.demo YES -swa.forceMotion YES

# ReportCrash writes reports a few seconds after a crash.
sleep 5
smoke_collect_crash_reports "iOS" "$MARKER" "$OUT/crash-reports" "$EXECUTABLE" \
  "$HOME/Library/Developer/CoreSimulator/Devices/$UDID/data/Library/Logs/CrashReporter"

smoke_finish
