#!/usr/bin/env bash
# The gateway end-to-end check shared by ios-simulator-smoke.sh and macos-launch-smoke.sh.
# Source it after smoke-common.sh; do not run it.
#
# The real app is launched against a demo gateway on the same machine
# (`bun src/main.ts serve --demo`, fake T3 agents, fake speech engines) with
#   -swa.e2e.gatewayUrl ws://127.0.0.1:<port>/rpc?token=<token>   (connect there, unsaved)
#   -swa.e2e.micClip <16 kHz PCM16 file>   (the microphone plays this clip)
#   -swa.e2e.reportFile <file>             (the app's progress lines)
# The app's driver keeps it muted until it has connected and shows its agents, then unmutes,
# so the clip (which native starts whenever capture starts, after a second of silence) is
# heard once, whole, by a connected app; nothing else is pressed. The clip is a question
# addressed to the orchestrator by name, so the gateway answers it.
# Its JavaScript driver (src/services/E2EDriver.ts) reports the steps `live mode`,
# `connected`, `agents`, `listening`, `heard`, `reply`, `reply audio` and `settled`, then
# `DONE`. The test checks, each as its own line in summary.md:
#   - from the gateway (/status activity, packages/gateway/scripts/app-e2e.ts): the app
#     subscribed with its token, got the agents snapshot, read the speech history, opened a
#     mic session, streamed the clip, closed and transcribed it, and was sent a spoken reply;
#   - from the app's report: each step above; plus what native playback did with the reply;
#   - from a screenshot: the gateway's agent names are on screen (Vision text recognition):
#     the row of first names under the orb, which is small and dim.
#
# Needs bun and the workspace's node_modules (bun install). Environment:
# SWA_E2E_TIMEOUT (seconds for the app to finish its script, 120).

# shellcheck disable=SC2034  # E2E_* globals are read by the scripts that source this file.

E2E_REPO_DIR="$(cd "$SMOKE_SCRIPTS_DIR/../../.." && pwd)"
E2E_GATEWAY_DIR="$E2E_REPO_DIR/packages/gateway"
E2E_CLIP="$E2E_REPO_DIR/apps/native/test/fixtures/e2e-utterance-16k.pcm"
E2E_TIMEOUT="${SWA_E2E_TIMEOUT:-120}"
E2E_GATEWAY_PID=""
E2E_URL=""
E2E_TOKEN_FILE=""
E2E_RPC=""
E2E_OCR_TOOL=""

# Starts the demo gateway on a free loopback port with a throwaway token and database in
# <dir>. Sets E2E_URL (with the token), E2E_RPC (without) and E2E_TOKEN_FILE. Returns 1 if it
# did not come up.
e2e_start_gateway() { # label dir
  local label="$1" dir="$2"
  mkdir -p "$dir"
  E2E_TOKEN_FILE="$dir/token"
  rm -f "$E2E_TOKEN_FILE" "$dir"/gateway.sqlite*
  if ! command -v bun >/dev/null 2>&1; then
    smoke_record fail "$label: demo gateway" "bun is not on PATH"
    return 1
  fi
  (
    cd "$E2E_GATEWAY_DIR" &&
      SWA_TOKEN_FILE="$E2E_TOKEN_FILE" SWA_TRACE=off SWA_HOST=127.0.0.1 \
        exec bun src/main.ts serve --demo --env personal --port 0 --db "$dir/gateway.sqlite"
  ) >"$dir/gateway.log" 2>&1 &
  E2E_GATEWAY_PID=$!
  local port="" waited=0
  while [[ "$waited" -lt 60 ]]; do
    port="$(sed -n 's/.*Listening on http:\/\/127\.0\.0\.1:\([0-9][0-9]*\).*/\1/p' "$dir/gateway.log" | head -n 1)"
    [[ -n "$port" && -s "$E2E_TOKEN_FILE" ]] && break
    if ! kill -0 "$E2E_GATEWAY_PID" 2>/dev/null; then break; fi
    sleep 0.5
    waited=$((waited + 1))
  done
  if [[ -z "$port" || ! -s "$E2E_TOKEN_FILE" ]]; then
    smoke_record fail "$label: demo gateway" "did not start: $(tail -c 300 "$dir/gateway.log")"
    return 1
  fi
  E2E_RPC="ws://127.0.0.1:$port/rpc"
  E2E_URL="$E2E_RPC?token=$(tr -d '\n' <"$E2E_TOKEN_FILE")"
  smoke_record pass "$label: demo gateway" "bun src/main.ts serve --demo --env personal on 127.0.0.1:$port"
}

# Saves the gateway's final /status (counters only) into <dir>, stops it and deletes its token.
e2e_stop_gateway() { # [dir]
  if [[ -n "$E2E_GATEWAY_PID" && -n "${1:-}" && -n "$E2E_RPC" ]]; then
    local status_url="${E2E_RPC%/rpc}/status"
    curl -fsS -H "authorization: Bearer $(tr -d '\n' <"$E2E_TOKEN_FILE")" "http${status_url#ws}" \
      >"$1/gateway-status.json" 2>/dev/null || true
  fi
  smoke_stop_background "$E2E_GATEWAY_PID" TERM
  E2E_GATEWAY_PID=""
  # The logs artifact keeps this directory; the throwaway token stays out of it.
  if [[ -n "$E2E_TOKEN_FILE" ]]; then rm -f "$E2E_TOKEN_FILE"; fi
}

e2e_app_e2e() { # args... (runs packages/gateway/scripts/app-e2e.ts)
  (cd "$E2E_GATEWAY_DIR" && bun scripts/app-e2e.ts "$@" --url "$E2E_RPC" --token-file "$E2E_TOKEN_FILE")
}

# Records each "PASS|FAIL<TAB>check<TAB>detail" line of a file as a check.
e2e_record_lines() { # label prefix file
  local label="$1" prefix="$2" file="$3" status name detail any=0
  while IFS=$'\t' read -r status name detail; do
    [[ -n "$status" ]] || continue
    any=1
    case "$status" in
      PASS) smoke_record pass "$label: $prefix$name" "$detail" ;;
      FAIL) smoke_record fail "$label: $prefix$name" "$detail" ;;
      *) smoke_record warn "$label: $prefix$status" "$name $detail" ;;
    esac
  done <"$file"
  [[ "$any" -eq 1 ]] || smoke_record fail "$label: ${prefix}checks" "no output, see $(basename "$file")"
}

# Asks the gateway what the app did (`stage`: connected or voice).
e2e_gateway_check() { # label dir stage [app-e2e.ts options...]
  local label="$1" dir="$2" stage="$3"
  shift 3
  e2e_app_e2e check "$stage" "$@" >"$dir/gateway-$stage.txt" 2>&1 || true
  e2e_record_lines "$label" "gateway: " "$dir/gateway-$stage.txt"
}

# Waits until a line matching `pattern` is in `file`. Returns 1 on timeout.
e2e_wait_line() { # file pattern seconds
  local file="$1" pattern="$2" seconds="$3" waited=0
  while [[ "$waited" -lt $((seconds * 2)) ]]; do
    if [[ -f "$file" ]] && grep -Eq "$pattern" "$file"; then return 0; fi
    sleep 0.5
    waited=$((waited + 1))
  done
  return 1
}

# Records the app's own PASS/FAIL lines (from its report file) and native playback's lines.
e2e_record_app_report() { # label report-file
  local label="$1" report="$2"
  if [[ ! -s "$report" ]]; then
    smoke_record fail "$label: app report" "the app wrote no report (was it launched with the e2e arguments?)"
    return 0
  fi
  local line step detail
  while IFS= read -r line; do
    line="${line#* }" # drop the timestamp
    case "$line" in
      PASS\ *)
        step="${line#PASS }"
        detail="${step#*: }"
        smoke_record pass "$label: app: ${step%%: *}" "$detail"
        ;;
      FAIL\ *)
        step="${line#FAIL }"
        detail="${step#*: }"
        smoke_record fail "$label: app: ${step%%: *}" "$detail"
        ;;
    esac
  done <"$report"
  if ! grep -q " DONE$" "$report"; then
    smoke_record fail "$label: app: finished its script" "no DONE line within ${E2E_TIMEOUT}s; last: $(tail -n 1 "$report")"
  fi
  # What native playback did with the reply (no output device on a CI Mac is a warning).
  local playback
  playback="$(grep -E ' playback: ' "$report" | cut -d' ' -f2- | tr '\n' ';' | sed 's/;$//' || true)"
  if [[ -z "$playback" ]]; then
    smoke_record warn "$label: native playback" "no playback lines from SWAAudioBridge"
  elif grep -Eq ' playback: (failed|unavailable)' "$report"; then
    smoke_record warn "$label: native playback" "$playback"
  else
    smoke_record pass "$label: native playback" "$playback"
  fi
  {
    printf '\n**%s: app report**\n\n```\n' "$label"
    cut -c 1-300 "$report"
    printf '```\n'
  } >>"$SMOKE_NOTES"
}

# Checks that the gateway's agent names are on screen, with Vision text recognition.
e2e_check_agents_on_screen() { # label png agents-file tools-dir
  local label="$1" png="$2" agents="$3" tools="$4"
  if [[ ! -s "$png" ]]; then
    smoke_record fail "$label: agents on screen" "screenshot not captured"
    return 0
  fi
  if [[ -z "$E2E_OCR_TOOL" ]]; then
    if xcrun swiftc -O "$SMOKE_SCRIPTS_DIR/ocr.swift" -o "$tools/ocr" >"$tools/ocr-swiftc.log" 2>&1; then
      E2E_OCR_TOOL="$tools/ocr"
    else
      smoke_record warn "$label: agents on screen" "could not compile ocr.swift: $(tail -c 300 "$tools/ocr-swiftc.log")"
      return 0
    fi
  fi
  local text="${png%.png}-text.txt"
  if ! "$E2E_OCR_TOOL" "$png" >"$text" 2>&1; then
    smoke_record warn "$label: agents on screen" "text recognition failed: $(tail -c 200 "$text")"
    return 0
  fi
  local name found=() missing=()
  while IFS=$'\t' read -r name _; do
    [[ -n "$name" ]] || continue
    if grep -Fqi "$name" "$text"; then found+=("$name"); else missing+=("$name"); fi
  done <"$agents"
  if [[ ${#found[@]} -gt 0 ]]; then
    smoke_record pass "$label: agents on screen" "found ${found[*]}${missing[*]:+; not read: ${missing[*]}}"
  else
    smoke_record fail "$label: agents on screen" "none of the gateway's agents (${missing[*]:-none listed}) read on $(basename "$png"); text seen: $(tr '\n' '|' <"$text" | cut -c 1-200)"
  fi
}
