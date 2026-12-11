#!/usr/bin/env bash
# Prints the UDID of an available iPhone simulator on iOS 17 or later (the app's minimum),
# choosing the newest iOS runtime and preferring an iPhone "Pro" model (Dynamic Island).
# Creates one when the machine has a suitable runtime but no device for it.
#
#   SIM=$(apps/native/scripts/pick-ios-simulator.sh)
#
# Diagnostics go to stderr; stdout carries only the UDID.
set -euo pipefail

MIN_IOS="${SWA_MIN_IOS:-17.0}"

devices_json="$(xcrun simctl list devices available -j)"
udid="$(
  printf '%s' "$devices_json" | MIN_IOS="$MIN_IOS" python3 -c '
import json, os, re, sys

minimum = tuple(int(p) for p in os.environ["MIN_IOS"].split("."))
data = json.load(sys.stdin)
candidates = []
for runtime, devices in data.get("devices", {}).items():
    match = re.search(r"SimRuntime\.iOS-(\d+)-(\d+)", runtime)
    if not match:
        continue
    version = (int(match.group(1)), int(match.group(2)))
    if version < minimum:
        continue
    for device in devices:
        name = device.get("name", "")
        if not device.get("isAvailable", True) or not name.startswith("iPhone"):
            continue
        # Prefer a Pro (not Max), then any non-SE iPhone, then anything.
        rank = 2 if ("Pro" in name and "Max" not in name) else (1 if "SE" not in name else 0)
        booted = 1 if device.get("state") == "Booted" else 0
        candidates.append((version, rank, booted, name, device["udid"]))
if candidates:
    candidates.sort()
    version, _, _, name, udid = candidates[-1]
    print(f"{udid}\t{name} (iOS {version[0]}.{version[1]})")
'
)"

if [[ -z "$udid" ]]; then
  echo "No available iPhone simulator on iOS >= $MIN_IOS; trying to create one." >&2
  created="$(
    xcrun simctl list runtimes available -j | MIN_IOS="$MIN_IOS" python3 -c '
import json, os, sys

minimum = tuple(int(p) for p in os.environ["MIN_IOS"].split("."))
runtimes = [
    r for r in json.load(sys.stdin).get("runtimes", [])
    if r.get("platform", "iOS") == "iOS" and r.get("isAvailable", True)
    and tuple(int(p) for p in r.get("version", "0").split(".")[:2]) >= minimum
]
if not runtimes:
    sys.exit(0)
runtimes.sort(key=lambda r: tuple(int(p) for p in r["version"].split(".")))
runtime = runtimes[-1]
types = [t for t in runtime.get("supportedDeviceTypes", []) if t.get("name", "").startswith("iPhone")]
if not types:
    sys.exit(0)
pro = [t for t in types if "Pro" in t["name"] and "Max" not in t["name"]]
chosen = (pro or types)[-1]
print(chosen["identifier"] + "\t" + runtime["identifier"] + "\t" + chosen["name"])
'
  )"
  if [[ -z "$created" ]]; then
    echo "error: no iOS >= $MIN_IOS simulator runtime with an iPhone device type is installed." >&2
    xcrun simctl list runtimes >&2 || true
    exit 1
  fi
  IFS=$'\t' read -r device_type runtime_id device_name <<<"$created"
  new_udid="$(xcrun simctl create "SpeakWithAgents $device_name" "$device_type" "$runtime_id")"
  udid="$new_udid	$device_name (created, $runtime_id)"
fi

echo "Simulator: ${udid#*$'\t'} -> ${udid%%$'\t'*}" >&2
printf '%s\n' "${udid%%$'\t'*}"
