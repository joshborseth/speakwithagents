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

# How long each launch must stay up before it counts as started, in seconds.
SMOKE_WAIT_SECONDS="${SWA_SMOKE_WAIT_SECONDS:-15}"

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

smoke_compare_screenshots() { # label png-a png-b crop-top crop-bottom
  local label="$1" a="$2" b="$3" top="$4" bottom="$5"
  [[ -s "$a" && -s "$b" ]] || return 0
  local stats
  if stats="$(python3 "$SMOKE_SCRIPTS_DIR/image-stats.py" diff "$a" "$b" --crop-top "$top" --crop-bottom "$bottom")"; then
    smoke_record pass "$label: change between screenshots" "$stats"
  fi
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
    printf '\n%s failure(s), %s warning(s). Screenshots, logs and crash reports are in the workflow artifacts.\n' \
      "$SMOKE_FAILURES" "$SMOKE_WARNINGS"
  } >>"$SMOKE_OUT/summary.md"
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
