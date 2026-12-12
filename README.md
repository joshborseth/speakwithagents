# SpeakWithAgents

Talk to your [T3 Code](https://t3.codes) agents by voice, hands-free, while you work. One native iOS & macOS app paired with a local Effect v4 voice gateway — built end-to-end with bleeding-edge **Effect v4**, **`effect/ui` + `@effect/ui-native`** (no React), **`effect-machine`**, embedded **Hex** speech-to-text, and local **Kokoro** voices.

## How it works

The app listens all the time unless you mute it. There is nothing to hold or press: you talk, and the orchestrator (**Nova**) and your agents answer in their own voices.

- **Start with "Nova".** Words said out of the blue are answered only when they start with the orchestrator's name: "Nova, how's everyone doing?", "Nova, tell George to rebase onto main", or just "Nova" and then talk. Anything else is ignored, not shown and not logged. The agents have ordinary first names, so a name alone never starts a conversation: a colleague on a call saying "George, go ahead" approves nothing.
- **Then just talk.** For about 8 seconds after something is spoken to you (and while it is still speaking), you need no "Nova": "George, rebase onto main", "tell Bella to stop", "tell me more". Talking over an agent stops it at once. Every agent has a short persona name and its own voice.
- **Answer out loud.** Right after an agent asks for approval, "approve" or "decline" answers it. Right after it asks a question, say one of its options, or, when it gave none, just say your answer. An agent with several questions asks them one at a time and sends your answers together.
- **Ask the orchestrator.** "Nova, how's everyone doing?" (or "status") gives a short roll-call: how many agents, who needs you, who failed, who finished, who is working. "What's George up to?" is answered by George. Other questions go to the orchestrator's own T3 thread.
- **Agents speak up.** When an agent finishes or needs you, it says so itself, name first, after a soft cue, and only when nobody is talking. Several waiting at once become one catch-up from Nova.
- **Hold updates.** "Nova, hold updates" (or "focus mode") keeps listening but only agents that need you speak up; "catch me up", "what did I miss" or "resume updates" brings the rest.
- **Go quiet, come back.** "Nova, go quiet" (or "mute", "go to sleep", "stand by") silences everything: no voices, no cues. The microphone stays open only to hear its name, so "Nova" or "Nova, I'm back" wakes it and catches you up.
- **See the code.** Code, diffs and paths are never read aloud. "Nova, show me" puts the transcript on screen (on a Mac the window comes forward); "hide it" puts it away.
- **Mute.** Tap the screen or press **⌥ Space** on a Mac to close the microphone. Nothing leaves the device while it is muted, and only a tap or the hotkey reopens it.
- **It looks after itself.** If the microphone is taken away (a phone call, another app), the app takes it back on its own and tells you aloud if it cannot.

The screen is one living orb in the speaker's color and one line of text: what is being said or heard. Below it, a quiet row of your agents' first names.

With a Personal and a Work gateway connected, every utterance goes to both. Persona names are unique across the two, so a name always reaches one agent, and only the Personal gateway (or Work, when it is the only one) answers for Nova.

On a Mac, Apple's echo cancellation (which keeps agents from hearing themselves) lowers other apps' audio slightly while the app listens. With Bluetooth headphones, an open microphone switches them to call quality. Mute when you want full-quality music.

## Architecture

T3 Code remains the sole agent backend. SpeakWithAgents is a pure voice abstraction on top of it:

```
iOS / macOS App (@effect/ui-native + Swift Living Tangle)
   │  Effect RPC over WebSocket (/rpc) + Effect EventLog (/eventlog)
   ▼
Effect v4 Gateway (Bun — one instance per environment: Personal & Work)
   ├── STT:  @kitlangton/hex/effect -> hex service --embedded (Parakeet / Whisper)
   ├── Host: Dedicated T3 thread (routes intent, zero-confirmation actions, 1-3 sentence summaries)
   ├── T3:   T3 MCP HTTP/SSE (threads, events/stream, questions) + T3 WS RPC (approvals)
   ├── TTS:  Warm Kokoro-ONNX worker (distinct voice + movement signature per agent)
   └── Core: effect/cluster (AgentThread entities) · effect/workflow (TurnDelivery) · effect/eventlog · @effect/opentelemetry
```

## Workspace layout

- `packages/protocol` — Shared Effect Schema domain, per-agent Kokoro voices & creature movement signatures, `effect/rpc` contract, and `effect/eventlog` schema.
- `packages/gateway` — Effect v4 gateway server + CLI (`serve`, `doctor`, `setup-hex`), embedded Hex STT, resident Kokoro TTS worker, T3 MCP + WS client, Host router, Cluster/Workflow/EventLog/OTel layers.
- `apps/native` — Single `@effect/ui-native` codebase for iOS and macOS (`react-native@0.83.10` + `react-native-macos@0.83.1`), Nocturne Living Tangle visual design, `effect-machine` voice state machine, and native Swift modules:
  - `SWALivingTangleView.swift` — 120fps tight neural-fiber creature registered via `EffectUI.register` with per-agent movement signatures.
  - `SWAAudioBridge.swift` — `AVAudioEngine` always-on 16kHz PCM mic capture (AEC) + 24kHz streaming playback + instant barge-in cutoff.
  - `SWAHapticsAndSound.swift` / `SWASoundCue.swift` — short sound cues and haptics: barge-in snap, distinct Personal vs Work chimes, subtle thinking pulse.
  - `SWALiveActivity.swift` & `SWALiveActivityWidget.swift` — local iPhone Dynamic Island & Lock Screen Live Activity (works with free Apple ID sideloading).
  - `SWAMenuBarAndHotkey.swift` — macOS menu-bar constellation icon (dimmed while muted) + popover + global `⌥ Space` mute hotkey.
- `design/mockups` — Signed-off interactive HTML mockups (`nocturne-d-synapse.html`).

## Quick start (Linux gateway + tests)

```bash
bun install
bun run typecheck
bun run test
bun run test:macos
```

### Run the gateway in demo mode (no T3 tokens or speech models needed)

```bash
bun run gateway serve --demo --env personal --port 8787
```

### Run the gateway against your live T3 Code server with embedded Hex + Kokoro

1. Copy `.env.example` to `.env` and point `T3_MCP_TOKEN_FILE` / `T3_WS_BEARER_FILE` to your local T3 auth tokens.
2. Install the standalone Linux Hex binary for embedded STT:
   ```bash
   bun run gateway setup-hex
   ```
3. Verify prerequisites:
   ```bash
   bun run gateway doctor
   ```
4. Launch Personal (and optionally a second instance under your work Linux user for Work):
   ```bash
   bun run gateway serve --env personal --port 8787 --db ./data/personal.sqlite
   ```

Every setting is read in one place (`packages/gateway/src/config/GatewayConfig.ts`); `.env.example` lists them all. `SWA_ORCHESTRATOR_NAME` (default `Nova`) is the name you say to reach the orchestrator, and `SWA_ORCHESTRATOR_ALIASES` lists other spellings speech-to-text produces for it. The app and the gateways speak one protocol: when you update the app, update both gateways (Personal and Work) to the same version. Invalid values (for example a non-numeric `SWA_HOST_TIMEOUT_MS` or an unknown `HEX_MODEL`) stop the gateway at startup with a message naming the variable. One SQLite file (WAL mode) holds the cluster, the turn-delivery workflows and the event log. A turn waiting to be heard survives a restart, and a turn already spoken is not offered again. `/rpc` and `/eventlog` both require the gateway token. `/eventlog` is read-only for clients and uses Effect RPC's binary framing (`RpcSerialization.layerSchemaBinary()`). Clients without WebCrypto (Hermes), which cannot sign in to `/eventlog`, read the same lines through the `ListSpeechHistory` RPC on `/rpc`.

## Download & install (Mac and iPhone)

Every push to `main` publishes fresh builds to the rolling [`nightly` prerelease](https://github.com/joshborseth/speakwithagents/releases/tag/nightly):

- **Mac:** [`SpeakWithAgents-macOS.zip`](https://github.com/joshborseth/speakwithagents/releases/download/nightly/SpeakWithAgents-macOS.zip), a universal app, ad-hoc signed (not notarized, so allow it once under Privacy & Security).
- **iPhone:** [`SpeakWithAgents-iOS.ipa`](https://github.com/joshborseth/speakwithagents/releases/download/nightly/SpeakWithAgents-iOS.ipa), unsigned, for sideloading with SideStore, AltStore or Sideloadly and a free Apple ID (re-sign every 7 days).

Step-by-step instructions, including first launch and building from source, are in **[docs/INSTALL.md](./docs/INSTALL.md)**.

## Building & sideloading on Apple devices (free Apple ID)

GitHub Actions builds the apps on macOS runners: `.github/workflows/apple.yml` on every pull request (workflow artifacts) and `.github/workflows/release.yml` on every push to `main` (the `nightly` release); both use `.github/workflows/build-apple.yml`. The same workflow also launches both apps as smoke tests (the iOS app in a simulator, the Mac app on the runner), once plain and once with `-swa.demo YES -swa.forceMotion YES`, and fails when an app crashes, logs a fatal JavaScript error, renders a blank screen or (in the demo) shows a Living Tangle that does not move; a nightly release is published only when they pass. A third launch, `e2e`, runs the real app against a demo gateway started on the runner: the app gets the gateway URL and token as launch arguments (`-swa.e2e.gatewayUrl`, loopback only, never saved) and starts listening once connected, with its microphone playing a recorded 16 kHz clip (`-swa.e2e.micClip`) that asks Nova a question by name; nothing is pressed. It fails unless the gateway's `/status` counters show the app connected with its token, received its agents, streamed the clip through `OpenMic`/`PushAudio`/`CloseMic` and was sent the spoken reply, the app's test driver reports each step (`live mode`, `connected`, `agents`, `listening`, `heard`, `reply`, `reply audio`, `settled`), and the agent names can be read on a screenshot (`apps/native/scripts/lib/gateway-e2e.sh`). Screenshots and `summary.md` are kept as the small `launch-smoke-ios-screenshots` and `launch-smoke-macos-screenshots` workflow artifacts; logs and crash reports as `launch-smoke-ios-logs` and `launch-smoke-macos-logs`. To run them on your own Mac after `pod install`:

```bash
cd apps/native
APP="$(scripts/build-ios-simulator.sh | tail -n 1)" && scripts/ios-simulator-smoke.sh "$APP" ios/build/launch-smoke
scripts/macos-launch-smoke.sh /path/to/SpeakWithAgents.app macos/build/launch-smoke
```

To build and run on your iPhone from Xcode with a free Apple ID instead (7-day re-sign, no paid Developer Program required):

```bash
cd apps/native
bun run bundle:ios
cd ios && RCT_NEW_ARCH_ENABLED=1 bundle exec pod install
open SpeakWithAgents.xcworkspace
```

Select your Personal Team in Xcode → Signing & Capabilities, plug in your iPhone, and hit Run (`⌘R`). Local ActivityKit Live Activities work without remote push entitlements.

## License

MIT — see [LICENSE](./LICENSE).
