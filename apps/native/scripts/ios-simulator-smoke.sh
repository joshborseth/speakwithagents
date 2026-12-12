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
#   3. gateway: the real app against a demo gateway on this Mac, which it reaches through the
#      simulator's shared loopback, with one voice turn from a recorded clip. See
#      lib/gateway-e2e.sh for what is checked. SWA_SMOKE_GATEWAY_E2E=0 skips it.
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
# shellcheck source=lib/gateway-e2e.sh
source "$SCRIPT_DIR/lib/gateway-e2e.sh"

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
TOOLS="$OUT/.tools"
mkdir -p "$TOOLS"
cleanup() {
  smoke_stop_background "$VIDEO_PID" INT
  smoke_stop_background "$LOG_PID"
  e2e_stop_gateway
  rm -rf "$TOOLS"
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

# The app against a demo gateway, with one voice turn (see lib/gateway-e2e.sh).
launch_gateway_e2e() {
  local name=e2e
  local dir="$OUT/$name"
  mkdir -p "$dir"
  smoke_log "Launch '$name' against a demo gateway"
  e2e_start_gateway "$name" "$dir" || return 0
  if e2e_app_e2e agents >"$dir/gateway-agents.txt" 2>"$dir/gateway-agents.err" && [[ -s "$dir/gateway-agents.txt" ]]; then
    smoke_record pass "$name: gateway lists its demo agents" "$(cut -f1 "$dir/gateway-agents.txt" | tr '\n' ' ')"
  else
    smoke_record fail "$name: gateway lists its demo agents" "$(tail -c 300 "$dir/gateway-agents.err")"
  fi

  # The clip and the report live in the app's data container, which the app reads as its home.
  local data
  if ! data="$(xcrun simctl get_app_container "$UDID" "$BUNDLE_ID" data 2>"$dir/container.log")"; then
    smoke_record fail "$name: app data container" "$(tail -c 300 "$dir/container.log")"
    e2e_stop_gateway "$dir"
    return 0
  fi
  mkdir -p "$data/Documents"
  cp "$E2E_CLIP" "$data/Documents/e2e-utterance-16k.pcm"
  local report="$data/Documents/e2e-report.txt"
  rm -f "$report"

  start_log_stream "$dir/os-log.txt"
  local launched pid
  # The URL carries the throwaway token of this gateway; it is not echoed.
  if ! launched="$(xcrun simctl launch --terminate-running-process \
    --stdout="$dir/stdout.txt" --stderr="$dir/stderr.txt" "$UDID" "$BUNDLE_ID" \
    -swa.e2e.gatewayUrl "$E2E_URL" \
    -swa.e2e.micClip Documents/e2e-utterance-16k.pcm \
    -swa.e2e.reportFile Documents/e2e-report.txt 2>&1)"; then
    smoke_record fail "$name: launch" "$launched"
    smoke_stop_background "$LOG_PID"
    LOG_PID=""
    e2e_stop_gateway "$dir"
    return 0
  fi
  pid="${launched##*: }"
  smoke_log "pid $pid"

  if e2e_wait_line "$report" ' (PASS|FAIL) agents|FAIL connected| DONE$' 90; then
    xcrun simctl io "$UDID" screenshot --type=png "$dir/$name-agents.png" >/dev/null 2>&1 || true
  else
    xcrun simctl io "$UDID" screenshot --type=png "$dir/$name-agents.png" >/dev/null 2>&1 || true
    smoke_record fail "$name: app showed the agents" "no agents line in the app report after 90s"
  fi
  smoke_check_screenshot "$name" "$dir/$name-agents.png" "$CROP_TOP" "$CROP_BOTTOM"
  e2e_check_agents_on_screen "$name" "$dir/$name-agents.png" "$dir/gateway-agents.txt" "$TOOLS"
  e2e_gateway_check "$name" "$dir" connected --timeout 20

  if e2e_wait_line "$report" ' (PASS|FAIL) reply:| DONE$' "$E2E_TIMEOUT"; then
    xcrun simctl io "$UDID" screenshot --type=png "$dir/$name-reply.png" >/dev/null 2>&1 || true
  fi
  e2e_wait_line "$report" ' DONE$' "$E2E_TIMEOUT" || true
  # All of the clip must reach the gateway: losing the start or end of what was said is a bug.
  e2e_gateway_check "$name" "$dir" voice --timeout 20 --min-mic-bytes "$(wc -c <"$E2E_CLIP" | tr -d ' ')"

  if kill -0 "$pid" 2>/dev/null; then
    smoke_record pass "$name: still running after the voice turn" "pid $pid"
  else
    smoke_record fail "$name: still running after the voice turn" "the app exited or crashed"
  fi
  cp "$report" "$dir/app-report.txt" 2>/dev/null || true
  e2e_record_app_report "$name" "$dir/app-report.txt"

  smoke_stop_background "$LOG_PID"
  LOG_PID=""
  xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
  e2e_stop_gateway "$dir"
  xcrun simctl spawn "$UDID" log show --style compact --info --debug --last 3m \
    --predicate "process == \"$EXECUTABLE\"" >"$dir/os-log-show.txt" 2>&1 || true
  smoke_check_logs "$name" "$dir/os-log.txt" "$dir/os-log-show.txt" "$dir/stdout.txt" "$dir/stderr.txt"
}

launch first-run plain
launch demo demo -swa.demo YES -swa.forceMotion YES
if [[ "${SWA_SMOKE_GATEWAY_E2E:-1}" == "1" ]]; then
  launch_gateway_e2e
fi

# ReportCrash writes reports a few seconds after a crash.
sleep 5
smoke_collect_crash_reports "iOS" "$MARKER" "$OUT/crash-reports" "$EXECUTABLE" \
  "$HOME/Library/Developer/CoreSimulator/Devices/$UDID/data/Library/Logs/CrashReporter"

smoke_finish
