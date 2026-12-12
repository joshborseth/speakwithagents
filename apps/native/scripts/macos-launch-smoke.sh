#!/usr/bin/env bash
# Launch smoke test for the macOS app. Runs the built (ad-hoc signed) app twice and fails
# when it crashes or exits, logs a fatal JavaScript/native error, opens no window, or the
# window is blank:
#
#   1. first-run: a plain launch (expected: the gateway settings screen).
#   2. demo: launched with `-swa.demo YES -swa.forceMotion YES` (the demo agents and the
#      Living Tangle, animating even where the system asks for reduced motion). Two window
#      captures 2 s apart must differ (the tangle moves), and the hold-to-talk button must
#      show in the bottom dock (a warning for now, see DOCK_* below).
#   3. gateway: the real app against a demo gateway on this Mac, with one voice turn from a
#      recorded clip. See lib/gateway-e2e.sh for what is checked. SWA_SMOKE_GATEWAY_E2E=0
#      skips it.
#
#   apps/native/scripts/macos-launch-smoke.sh <SpeakWithAgents.app> <out-dir>
#
# Needs a logged-in GUI session (GitHub's macOS runners have one) and Screen Recording
# permission for the shell running it (granted to bash on GitHub's runners; on your own Mac,
# allow your terminal in System Settings > Privacy & Security > Screen Recording, or the
# captures show only the desktop). Writes window and full-screen captures, logs, crash
# reports and summary.md into <out-dir>.
#
# Note for a developer Mac: the first-run launch reuses this user's preferences, so if you
# saved gateway URLs before it opens the main screen instead of settings.
# Also fails when the title bar strip of either window capture is near white. The
# LivingTangle and Window os_log lines of each launch are copied into summary.md.
# Environment: SWA_SMOKE_WAIT_SECONDS (15), SWA_SMOKE_MIN_CHANGE (0.002),
# SWA_SMOKE_MIN_DOCK_WHITE (0.05).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/smoke-common.sh
source "$SCRIPT_DIR/lib/smoke-common.sh"
# shellcheck source=lib/gateway-e2e.sh
source "$SCRIPT_DIR/lib/gateway-e2e.sh"

if [[ $# -lt 2 ]]; then
  echo "usage: $0 <SpeakWithAgents.app> <out-dir>" >&2
  exit 2
fi
APP="$(cd "$1" && pwd)"
OUT="$(mkdir -p "$2" && cd "$2" && pwd)"
EXECUTABLE="$(smoke_plist_get "$APP/Contents/Info.plist" CFBundleExecutable)"
BINARY="$APP/Contents/MacOS/$EXECUTABLE"
# The window's title bar is system chrome.
CROP_TOP=0.06
# Top strip checked for a white title bar: 24 pt of the runner's 681 pt window (about 0.035),
# a little less in taller windows. The traffic lights (left 12%) are left out.
TITLEBAR_Y1=0.035
CROP_BOTTOM=0.0
# Band around the bottom dock's hold-to-talk button, as fractions of the window capture. The
# dock sits 26 pt above the bottom (design/mockups/nocturne-d-synapse.html), centered in the
# area right of the 248 pt agent list; the button is at least 224 pt wide and 48 pt tall.
# In the runner's 1024x681 window it spans x 0.51-0.73, y 0.88-0.95; in a 1280x800 window
# x 0.51-0.68. Only a warning until a run has shown the button drawn there; then pass
# `fail` to smoke_check_dock.
DOCK_X0=0.45
DOCK_X1=0.80
DOCK_Y0=0.84
DOCK_Y1=0.99
DOCK_SEVERITY=warn

smoke_init "$OUT" "macOS"
MARKER="$OUT/.started"
touch "$MARKER"

TOOLS="$OUT/.tools"
mkdir -p "$TOOLS"
WINDOW_ID_TOOL=""
if xcrun swiftc -O "$SCRIPT_DIR/window-id.swift" -o "$TOOLS/window-id" >"$TOOLS/swiftc.log" 2>&1; then
  WINDOW_ID_TOOL="$TOOLS/window-id"
else
  smoke_record warn "window lookup tool" "could not compile window-id.swift: $(tail -c 300 "$TOOLS/swiftc.log")"
fi

APP_PID=""
LOG_PID=""
cleanup() {
  smoke_stop_background "$APP_PID" TERM
  smoke_stop_background "$LOG_PID"
  e2e_stop_gateway
  rm -rf "$TOOLS"
}
trap cleanup EXIT

pkill -x "$EXECUTABLE" 2>/dev/null || true
{
  echo "== codesign -dv =="
  codesign -dv "$APP" 2>&1 || true
  echo "== quarantine attribute (expected: none for a locally built app) =="
  xattr -p com.apple.quarantine "$APP" 2>&1 || true
  echo "== macOS =="
  sw_vers 2>&1 || true
} >"$OUT/environment.txt"

window_id() { # pid -> prints the window number, retrying while the window appears
  local pid="$1" attempt id
  [[ -n "$WINDOW_ID_TOOL" ]] || return 1
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if id="$("$WINDOW_ID_TOOL" "$pid" 2>/dev/null)" && [[ -n "$id" ]]; then
      printf '%s\n' "$id"
      return 0
    fi
    [[ "$attempt" -lt 10 ]] && sleep 1
  done
  return 1
}

# launch <name> <plain|demo> [app arguments...]
launch() {
  local name="$1" mode="$2"
  shift 2
  local dir="$OUT/$name"
  mkdir -p "$dir"
  smoke_log "Launch '$name' ${*:+with $*}"

  log stream --level debug --style compact --predicate "process == \"$EXECUTABLE\"" >"$dir/os-log.txt" 2>&1 &
  LOG_PID=$!
  sleep 2

  "$BINARY" "$@" >"$dir/stdout.txt" 2>"$dir/stderr.txt" &
  APP_PID=$!
  local pid="$APP_PID"
  smoke_log "pid $pid"

  if smoke_wait_alive "$pid"; then
    smoke_record pass "$name: still running after ${SMOKE_WAIT_SECONDS}s" "pid $pid"
  else
    local status=0
    wait "$pid" 2>/dev/null || status=$?
    APP_PID=""
    smoke_record fail "$name: still running after ${SMOKE_WAIT_SECONDS}s" "the app exited with status $status"
  fi

  screencapture -x "$dir/$name-screen.png" >/dev/null 2>&1 || true
  local wid=""
  if [[ -n "$APP_PID" ]] && wid="$(window_id "$pid")"; then
    smoke_record pass "$name: window" "window $wid"
    screencapture -x -o -l "$wid" "$dir/$name.png" >/dev/null 2>&1 || true
    smoke_check_screenshot "$name" "$dir/$name.png" "$CROP_TOP" "$CROP_BOTTOM"
    smoke_check_titlebar "$name" "$dir/$name.png" "$TITLEBAR_Y1"
    if [[ "$mode" == "demo" ]]; then
      smoke_check_dock "$name" "$dir/$name.png" "$DOCK_X0" "$DOCK_X1" "$DOCK_Y0" "$DOCK_Y1" "$DOCK_SEVERITY"
      sleep 2
      screencapture -x -o -l "$wid" "$dir/$name-2.png" >/dev/null 2>&1 || true
      smoke_compare_screenshots "$name" "$dir/$name.png" "$dir/$name-2.png" "$CROP_TOP" "$CROP_BOTTOM" || true
    fi
  elif [[ -n "$APP_PID" && -n "$WINDOW_ID_TOOL" ]]; then
    smoke_record fail "$name: window" "the app is running but has no on-screen window"
  else
    smoke_record warn "$name: window" "not checked"
  fi
  sleep 1

  if [[ -n "$APP_PID" ]] && kill -0 "$pid" 2>/dev/null; then
    smoke_record pass "$name: still running after captures" "pid $pid"
  elif [[ -n "$APP_PID" ]]; then
    smoke_record fail "$name: still running after captures" "the app exited or crashed"
  fi

  smoke_stop_background "$APP_PID" TERM
  APP_PID=""
  smoke_stop_background "$LOG_PID"
  LOG_PID=""

  log show --style compact --info --debug --last 2m --predicate "process == \"$EXECUTABLE\"" \
    >"$dir/os-log-show.txt" 2>&1 || true
  smoke_check_logs "$name" "$dir/os-log.txt" "$dir/os-log-show.txt" "$dir/stdout.txt" "$dir/stderr.txt"
  local none=pass
  if [[ "$mode" == "demo" ]]; then none=warn; fi
  smoke_category_lines "$name" LivingTangle "$none" "$dir/os-log-show.txt" "$dir/os-log.txt"
  smoke_category_lines "$name" Window warn "$dir/os-log-show.txt" "$dir/os-log.txt"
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
  local report="$dir/app-report.txt"
  rm -f "$report"

  log stream --level debug --style compact --predicate "process == \"$EXECUTABLE\"" >"$dir/os-log.txt" 2>&1 &
  LOG_PID=$!
  sleep 2
  # The URL carries the throwaway token of this gateway; it is not echoed.
  "$BINARY" -swa.e2e.gatewayUrl "$E2E_URL" -swa.e2e.micClip "$E2E_CLIP" -swa.e2e.reportFile "$report" \
    >"$dir/stdout.txt" 2>"$dir/stderr.txt" &
  APP_PID=$!
  local pid="$APP_PID"
  smoke_log "pid $pid"

  local wid=""
  if ! e2e_wait_line "$report" ' (PASS|FAIL) agents|FAIL connected| DONE$' 90; then
    smoke_record fail "$name: app showed the agents" "no agents line in the app report after 90s"
  fi
  if kill -0 "$pid" 2>/dev/null && wid="$(window_id "$pid")"; then
    screencapture -x -o -l "$wid" "$dir/$name-agents.png" >/dev/null 2>&1 || true
    smoke_check_screenshot "$name" "$dir/$name-agents.png" "$CROP_TOP" "$CROP_BOTTOM"
    e2e_check_agents_on_screen "$name" "$dir/$name-agents.png" "$dir/gateway-agents.txt" "$TOOLS"
  else
    screencapture -x "$dir/$name-screen.png" >/dev/null 2>&1 || true
    smoke_record fail "$name: window" "no on-screen window to check for the agents"
  fi
  e2e_gateway_check "$name" "$dir" connected --timeout 20

  if e2e_wait_line "$report" ' (PASS|FAIL) reply:| DONE$' "$E2E_TIMEOUT" && [[ -n "$wid" ]]; then
    screencapture -x -o -l "$wid" "$dir/$name-reply.png" >/dev/null 2>&1 || true
  fi
  e2e_wait_line "$report" ' DONE$' "$E2E_TIMEOUT" || true
  # All of the clip must reach the gateway: losing the start or end of what was said is a bug.
  e2e_gateway_check "$name" "$dir" voice --timeout 20 --min-mic-bytes "$(wc -c <"$E2E_CLIP" | tr -d ' ')"

  if kill -0 "$pid" 2>/dev/null; then
    smoke_record pass "$name: still running after the voice turn" "pid $pid"
  else
    smoke_record fail "$name: still running after the voice turn" "the app exited or crashed"
  fi
  e2e_record_app_report "$name" "$report"

  smoke_stop_background "$APP_PID" TERM
  APP_PID=""
  smoke_stop_background "$LOG_PID"
  LOG_PID=""
  e2e_stop_gateway "$dir"
  log show --style compact --info --debug --last 3m --predicate "process == \"$EXECUTABLE\"" \
    >"$dir/os-log-show.txt" 2>&1 || true
  smoke_check_logs "$name" "$dir/os-log.txt" "$dir/os-log-show.txt" "$dir/stdout.txt" "$dir/stderr.txt"
}

launch first-run plain
launch demo demo -swa.demo YES -swa.forceMotion YES
if [[ "${SWA_SMOKE_GATEWAY_E2E:-1}" == "1" ]]; then
  launch_gateway_e2e
fi

# ReportCrash writes reports a few seconds after a crash.
sleep 5
smoke_collect_crash_reports "macOS" "$MARKER" "$OUT/crash-reports" "$EXECUTABLE"

smoke_finish
