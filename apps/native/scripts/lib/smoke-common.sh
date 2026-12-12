#!/usr/bin/env bash
# Shared helpers for the launch smoke tests (ios-simulator-smoke.sh, macos-launch-smoke.sh).
# Source it; do not run it. Callers use `set -euo pipefail`.

# shellcheck disable=SC2034  # SMOKE_* globals are read by the scripts that source this file.

SMOKE_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SMOKE_SCRIPTS_DIR="$(cd "$SMOKE_LIB_DIR/.." && pwd)"
SMOKE_FAILURES=0
SMOKE_WARNINGS=0
SMOKE_OUT=""
SMOKE_TITLE=""
SMOKE_NOTES=""

# How long each launch must stay up before it counts as started, in seconds.
SMOKE_WAIT_SECONDS="${SWA_SMOKE_WAIT_SECONDS:-15}"
# Least share of sampled pixels that must change between the two demo screenshots.
SMOKE_MIN_CHANGE="${SWA_SMOKE_MIN_CHANGE:-0.002}"
# Least share of near-white pixels in the dock band of the demo screenshot.
SMOKE_MIN_DOCK_WHITE="${SWA_SMOKE_MIN_DOCK_WHITE:-0.05}"
# Most share of near-white pixels in the top strip of a macOS window capture.
SMOKE_MAX_TITLEBAR_WHITE="${SWA_SMOKE_MAX_TITLEBAR_WHITE:-0.2}"
# Log lines per category and launch copied into summary.md.
SMOKE_TANGLE_LINES=25

# Log lines that mean the JavaScript app died or never started. In a Release build an uncaught
# JS error reaches RCTExceptionsManager, which calls RCTFatal ("Unhandled JS Exception: ...")
# and raises an RCTFatalException that ends the process.
SMOKE_FATAL_PATTERN='Unhandled JS Exception|RCTFatalException|Failed to create module|Requiring unknown module|No bundle URL present|JavaScript did fail to load|Could not load bundle|has not been registered|Terminating app due to uncaught exception'
# Lines worth a look that do not fail the run on their own (a handled error, a stray warning).
# shellcheck disable=SC2016  # the backticks are literal regex characters
SMOKE_WARN_PATTERN='TypeError|ReferenceError|Invariant Violation|is not a supported event type|Sending `[A-Za-z]+` with no listeners|unhandled error|Fiber terminated'

smoke_log() { printf '[smoke] %s\n' "$*" >&2; }

smoke_annotate() { # level message
  if [[ -n "${GITHUB_ACTIONS:-}" ]]; then
    printf '::%s::%s\n' "$1" "$2"
  fi
}

smoke_init() { # out-dir title
  SMOKE_OUT="$1"
  SMOKE_TITLE="$2"
  mkdir -p "$SMOKE_OUT"
  : >"$SMOKE_OUT/summary.md"
  SMOKE_NOTES="$SMOKE_OUT/.notes.md"
  : >"$SMOKE_NOTES"
  {
    printf '### Launch smoke test: %s\n\n' "$SMOKE_TITLE"
    printf '| Check | Result | Detail |\n| --- | --- | --- |\n'
  } >>"$SMOKE_OUT/summary.md"
}

smoke_record() { # status(pass|warn|fail) check detail
  local status="$1" check="$2" detail="${3:-}"
  local mark
  case "$status" in
    pass) mark="pass" ;;
    warn)
      mark="warning"
      SMOKE_WARNINGS=$((SMOKE_WARNINGS + 1))
      smoke_annotate warning "$SMOKE_TITLE: $check: $detail"
      ;;
    *)
      mark="FAIL"
      SMOKE_FAILURES=$((SMOKE_FAILURES + 1))
      smoke_annotate error "$SMOKE_TITLE: $check: $detail"
      ;;
  esac
  smoke_log "$mark: $check ${detail:+($detail)}"
  # Keep table cells on one line.
  detail="${detail//|//}"
  detail="${detail//$'\n'/ }"
  printf '| %s | %s | %s |\n' "$check" "$mark" "$detail" >>"$SMOKE_OUT/summary.md"
}

smoke_plist_get() { # plist key
  "${SWA_PLISTBUDDY:-/usr/libexec/PlistBuddy}" -c "Print :$2" "$1"
}

# Fails the run when a fatal JS/native signature appears in any of the given files; warns on
# softer signatures. Matching lines are copied next to the logs.
smoke_check_logs() { # label file...
  local label="$1"
  shift
  local files=()
  local file
  for file in "$@"; do
    if [[ -s "$file" ]]; then files+=("$file"); fi
  done
  if [[ ${#files[@]} -eq 0 ]]; then
    smoke_record warn "$label: logs" "no log output captured"
    return 0
  fi
  local fatal_out="$SMOKE_OUT/$label-fatal-lines.txt"
  local warn_out="$SMOKE_OUT/$label-warning-lines.txt"
  if grep -E -h "$SMOKE_FATAL_PATTERN" "${files[@]}" >"$fatal_out" 2>/dev/null; then
    smoke_record fail "$label: fatal log lines" "$(head -c 300 "$fatal_out")"
  else
    rm -f "$fatal_out"
    smoke_record pass "$label: fatal log lines" "none"
  fi
  if grep -E -h "$SMOKE_WARN_PATTERN" "${files[@]}" >"$warn_out" 2>/dev/null; then
    smoke_record warn "$label: suspicious log lines" "$(wc -l <"$warn_out" | tr -d ' ') line(s), see $(basename "$warn_out")"
  else
    rm -f "$warn_out"
  fi
}

# Fails the run when the screenshot is missing or looks blank.
smoke_check_screenshot() { # label png crop-top crop-bottom [fail|warn]
  local label="$1" png="$2" top="$3" bottom="$4" severity="${5:-fail}"
  if [[ ! -s "$png" ]]; then
    smoke_record "$severity" "$label: screenshot" "not captured"
    return 0
  fi
  local stats status=0
  stats="$(python3 "$SMOKE_SCRIPTS_DIR/image-stats.py" blank "$png" --crop-top "$top" --crop-bottom "$bottom")" || status=$?
  case "$status" in
    0) smoke_record pass "$label: rendered something" "$stats" ;;
    3) smoke_record "$severity" "$label: rendered something" "screenshot looks blank: $stats" ;;
    *) smoke_record warn "$label: rendered something" "could not analyze screenshot: $stats" ;;
  esac
}

# True (0) when the screenshot exists and is one flat color. Records nothing.
smoke_screenshot_blank() { # png crop-top crop-bottom
  local png="$1" top="$2" bottom="$3" status=0
  [[ -s "$png" ]] || return 1
  python3 "$SMOKE_SCRIPTS_DIR/image-stats.py" blank "$png" --crop-top "$top" --crop-bottom "$bottom" >/dev/null 2>&1 || status=$?
  [[ "$status" -eq 3 ]]
}

# Fails the run when two screenshots taken a moment apart are (nearly) identical: the demo
# launch passes `-swa.forceMotion YES`, so the Living Tangle must be moving. The tangle covers
# about 5% of the screen; SMOKE_MIN_CHANGE is far below that and far above zero.
# Returns 0 when the screens changed enough, 1 otherwise.
smoke_compare_screenshots() { # label png-a png-b crop-top crop-bottom
  local label="$1" a="$2" b="$3" top="$4" bottom="$5"
  if [[ ! -s "$a" || ! -s "$b" ]]; then
    smoke_record fail "$label: change between screenshots" "a screenshot is missing"
    return 1
  fi
  local stats status=0
  stats="$(python3 "$SMOKE_SCRIPTS_DIR/image-stats.py" diff "$a" "$b" --crop-top "$top" --crop-bottom "$bottom" \
    --min-change "$SMOKE_MIN_CHANGE")" || status=$?
  case "$status" in
    0)
      smoke_record pass "$label: change between screenshots" "$stats"
      return 0
      ;;
    3) smoke_record fail "$label: change between screenshots" "the screen did not move (minimum $SMOKE_MIN_CHANGE): $stats" ;;
    *) smoke_record warn "$label: change between screenshots" "could not compare screenshots: $stats" ;;
  esac
  return 1
}

# Checks that the hold-to-talk button is drawn: the share of near-white pixels in a band
# around the bottom dock (fractions of the image). The dock's glass pill is dark; the button
# inside it is near white (#f4f4f8), so an empty pill, the defect this guards against, scores
# about zero.
smoke_check_dock() { # label png x0 x1 y0 y1 [warn|fail]
  local label="$1" png="$2" x0="$3" x1="$4" y0="$5" y1="$6" severity="${7:-warn}"
  [[ -s "$png" ]] || return 0
  local stats status=0
  stats="$(python3 "$SMOKE_SCRIPTS_DIR/image-stats.py" region "$png" --x0 "$x0" --x1 "$x1" --y0 "$y0" --y1 "$y1" \
    --min-share "$SMOKE_MIN_DOCK_WHITE")" || status=$?
  case "$status" in
    0) smoke_record pass "$label: hold-to-talk button drawn" "$stats" ;;
    3) smoke_record "$severity" "$label: hold-to-talk button drawn" "too few near-white pixels in the dock band: $stats" ;;
    *) smoke_record warn "$label: hold-to-talk button drawn" "could not analyze screenshot: $stats" ;;
  esac
}

# Fails the run when the top strip of a macOS window capture (the title bar, right of the
# traffic lights) is near white. The app is dark only; a white bar was a real defect.
smoke_check_titlebar() { # label png y1 (fraction of the height, about 24 pt)
  local label="$1" png="$2" y1="$3"
  [[ -s "$png" ]] || return 0
  local stats status=0
  stats="$(python3 "$SMOKE_SCRIPTS_DIR/image-stats.py" region "$png" --x0 0.12 --x1 1.0 --y0 0.0 --y1 "$y1" \
    --max-share "$SMOKE_MAX_TITLEBAR_WHITE")" || status=$?
  case "$status" in
    0) smoke_record pass "$label: title bar is dark" "$stats" ;;
    3) smoke_record fail "$label: title bar is dark" "the title bar strip is near white: $stats" ;;
    *) smoke_record warn "$label: title bar is dark" "could not analyze screenshot: $stats" ;;
  esac
}

# Copies the app's own log lines in one os_log category (`LivingTangle`, `Window`) next to
# the logs and into the summary, under the table.
smoke_category_lines() { # label category severity-when-none(pass|warn) file...
  local label="$1" category="$2" none="$3"
  shift 3
  local out="$SMOKE_OUT/$label/$category-lines.txt"
  mkdir -p "$SMOKE_OUT/$label"
  local files=() file
  for file in "$@"; do
    if [[ -s "$file" ]]; then files+=("$file"); fi
  done
  if [[ ${#files[@]} -gt 0 ]]; then
    grep -h ":$category\]" "${files[@]}" 2>/dev/null | awk '!seen[$0]++' >"$out" || true
  else
    : >"$out"
  fi
  local count
  count="$(wc -l <"$out" | tr -d ' ')"
  if [[ "$count" -eq 0 ]]; then
    rm -f "$out"
    if [[ "$none" == "warn" ]]; then
      smoke_record warn "$label: $category log" "no lines in category $category"
    else
      smoke_record pass "$label: $category log" "none"
    fi
    return 0
  fi
  smoke_record pass "$label: $category log" "$count line(s), below the table"
  {
    printf '\n**%s: %s log** (%s line(s)' "$label" "$category" "$count"
    if [[ "$count" -gt "$SMOKE_TANGLE_LINES" ]]; then
      printf ', first %s; all in %s/%s' "$SMOKE_TANGLE_LINES" "$label" "$(basename "$out")"
    fi
    printf ')\n\n```\n'
    head -n "$SMOKE_TANGLE_LINES" "$out" | cut -c 1-300
    printf '```\n'
  } >>"$SMOKE_NOTES"
}

# Copies crash reports for `name` written after `marker` was touched.
smoke_collect_crash_reports() { # label marker dest name [extra-dir...]
  local label="$1" marker="$2" dest="$3" name="$4"
  shift 4
  mkdir -p "$dest"
  local dirs=("$HOME/Library/Logs/DiagnosticReports" "$@")
  local dir report found=0
  for dir in "${dirs[@]}"; do
    [[ -d "$dir" ]] || continue
    while IFS= read -r -d '' report; do
      cp "$report" "$dest/" && found=$((found + 1))
    done < <(find "$dir" -maxdepth 2 -type f -name "${name}*" -newer "$marker" -print0 2>/dev/null)
  done
  if [[ "$found" -gt 0 ]]; then
    smoke_record fail "$label: crash reports" "$found crash report(s) for $name"
  else
    smoke_record pass "$label: crash reports" "none"
  fi
}

# Waits up to SMOKE_WAIT_SECONDS, failing early if the process exits. Returns 1 if it died.
smoke_wait_alive() { # pid
  local pid="$1" waited=0
  while [[ "$waited" -lt "$SMOKE_WAIT_SECONDS" ]]; do
    if ! kill -0 "$pid" 2>/dev/null; then
      return 1
    fi
    sleep 1
    waited=$((waited + 1))
  done
  kill -0 "$pid" 2>/dev/null
}

smoke_stop_background() { # pid [signal]
  local pid="$1" signal="${2:-TERM}"
  [[ -n "$pid" ]] || return 0
  kill "-$signal" "$pid" 2>/dev/null || true
  local i
  for i in 1 2 3 4 5 6 7 8 9 10; do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.5
    if [[ "$i" -eq 10 ]]; then kill -KILL "$pid" 2>/dev/null || true; fi
  done
  wait "$pid" 2>/dev/null || true
}

# Writes the summary to the job summary (on GitHub) and exits non-zero on any failure.
smoke_finish() {
  {
    printf '\n%s failure(s), %s warning(s). Screenshots are in the *-screenshots workflow artifact; logs and crash reports in *-logs.\n' \
      "$SMOKE_FAILURES" "$SMOKE_WARNINGS"
    if [[ -s "$SMOKE_NOTES" ]]; then cat "$SMOKE_NOTES"; fi
  } >>"$SMOKE_OUT/summary.md"
  rm -f "$SMOKE_NOTES"
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    cat "$SMOKE_OUT/summary.md" >>"$GITHUB_STEP_SUMMARY"
  fi
  cat "$SMOKE_OUT/summary.md" >&2
  if [[ "$SMOKE_FAILURES" -gt 0 ]]; then
    smoke_log "$SMOKE_TITLE: $SMOKE_FAILURES check(s) failed"
    exit 1
  fi
  smoke_log "$SMOKE_TITLE: all checks passed"
}
