#!/usr/bin/env bash
# Launch smoke test for the macOS app. Runs the built (ad-hoc signed) app twice and fails
# when it crashes or exits, logs a fatal JavaScript/native error, opens no window, or the
# window is blank:
#
#   1. first-run: a plain launch (expected: the gateway settings screen).
#   2. demo: launched with `-swa.demo YES` (expected: the demo agents and the Living Tangle;
#      the test does not check which screen it is). Two window captures a moment apart.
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
# Environment: SWA_SMOKE_WAIT_SECONDS (15).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/smoke-common.sh
source "$SCRIPT_DIR/lib/smoke-common.sh"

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
CROP_BOTTOM=0.0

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

# launch <name> <capture-count> [app arguments...]
launch() {
  local name="$1" shots="$2"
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
    if [[ "$shots" -gt 1 ]]; then
      sleep 1.5
      screencapture -x -o -l "$wid" "$dir/$name-2.png" >/dev/null 2>&1 || true
      smoke_compare_screenshots "$name" "$dir/$name.png" "$dir/$name-2.png" "$CROP_TOP" "$CROP_BOTTOM"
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
}

launch first-run 1
launch demo 2 -swa.demo YES

# ReportCrash writes reports a few seconds after a crash.
sleep 5
smoke_collect_crash_reports "macOS" "$MARKER" "$OUT/crash-reports" "$EXECUTABLE"

smoke_finish
