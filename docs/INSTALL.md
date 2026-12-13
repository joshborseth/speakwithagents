# Installing SpeakWithAgents

Every push to `main` builds both apps on GitHub Actions and publishes them to the rolling
[`nightly` prerelease](https://github.com/joshborseth/speakwithagents/releases/tag/nightly).
The release is replaced on each build, so these links always fetch the newest one:

| Platform | Download | What it is |
| --- | --- | --- |
| Mac | [`SpeakWithAgents-macOS.zip`](https://github.com/joshborseth/speakwithagents/releases/download/nightly/SpeakWithAgents-macOS.zip) | Universal app (Apple silicon and Intel), ad-hoc signed, not notarized |
| iPhone | [`SpeakWithAgents-iOS.ipa`](https://github.com/joshborseth/speakwithagents/releases/download/nightly/SpeakWithAgents-iOS.ipa) | Unsigned app, to be signed by a sideloading tool with your Apple ID |

`SHA256SUMS.txt` on the same release lists the checksums. The release notes name the commit
each build came from.

The project has no paid Apple Developer Program membership, so neither app is notarized or
distributed through the App Store. Both install fine with a free Apple ID, as described below.

## Mac

Requires macOS 14 or later.

1. Download `SpeakWithAgents-macOS.zip` and open it. Finder unzips it to `SpeakWithAgents.app`.
2. Drag `SpeakWithAgents.app` into **Applications**.
3. Open it. On macOS 15 and later, macOS refuses with "Apple could not verify
   'SpeakWithAgents' is free of malware". That is expected: the app is signed ad hoc, not by an
   identified developer, and is not notarized. Click **Done**, then allow it in one of two ways:
   - **System Settings → Privacy & Security**, scroll to the Security section, click
     **Open Anyway** next to "SpeakWithAgents was blocked", enter your password, and click
     **Open Anyway** again; or
   - in Terminal, remove the download quarantine flag and open it normally:

     ```bash
     xattr -dr com.apple.quarantine /Applications/SpeakWithAgents.app
     open /Applications/SpeakWithAgents.app
     ```

4. When asked, allow microphone access. If you dismissed the prompt, turn it on in
   **System Settings → Privacy & Security → Microphone**.

The app asks for the microphone once it has connected to a gateway, because from then on it
listens all the time unless you mute it. **Option-Space** mutes and unmutes from any app, and the
menu-bar icon dims while the app is muted. Closing the window keeps the app running (and
listening) in the menu bar; reopen the window from the menu-bar icon, the Dock icon or **⌘O**,
open the transcript with **⌘T** or from the menu bar, and quit with **⌘Q**. If another app
already uses Option-Space, the hotkey is unavailable and the rest of the app works normally.

While it listens, Apple's echo cancellation (which keeps the app from hearing its own agents)
lowers other apps' audio slightly. With Bluetooth headphones an open microphone switches them to
call quality, so mute the app when you want full-quality music.

The downloaded Mac app is signed ad hoc, which gives it no Keychain entitlement, so it saves the
gateway URLs (and the tokens in them) in its preferences file in your home folder instead of the
Keychain, without the password prompts an ad-hoc signed app would trigger after every update.

### Updating the Mac app

Quit the app, then replace `/Applications/SpeakWithAgents.app` with the new download and repeat
step 3. Each build has a new ad-hoc signature, so macOS may ask for microphone access again. If
the Microphone switch is on but the app hears nothing, reset the permission and relaunch:

```bash
tccutil reset Microphone "$(defaults read /Applications/SpeakWithAgents.app/Contents/Info CFBundleIdentifier)"
```

## iPhone (sideloading with a free Apple ID)

Requires iOS 17 or later. Apple limits free Apple IDs as follows:

- an installed app stops opening **7 days** after it was signed, until you refresh (re-sign) it;
- at most 3 sideloaded apps can be active at once, and at most 10 app IDs can be registered per
  7 days. SpeakWithAgents needs **two** of those app IDs (the app and its Live Activity widget
  extension), so it counts double toward the limit; refreshing the installed app reuses them.

Use a secondary Apple ID if you prefer: the sideloading tools sign in to Apple with it.

### Option A: SideStore (refreshes on the phone)

[SideStore](https://sidestore.io) runs on the iPhone and can re-sign apps over Wi-Fi without a
computer, so the weekly refresh is a tap.

1. Install SideStore by following its official guide at <https://docs.sidestore.io>. The
   one-time setup needs a computer to create a pairing file and the VPN app the guide names.
2. On the iPhone, download `SpeakWithAgents-iOS.ipa` from the
   [nightly release](https://github.com/joshborseth/speakwithagents/releases/tag/nightly) in
   Safari (it lands in Files → Downloads).
3. In SideStore, open **My Apps**, tap **+**, and choose the `.ipa`.
4. Before the 7 days run out, open SideStore and tap **Refresh All**.

AltStore works the same way with AltServer running on a computer on the same network.

### Option B: Sideloadly (from a Mac or Windows PC)

1. Install [Sideloadly](https://sideloadly.io) on your computer and connect the iPhone by USB.
   Unlock the phone and tap **Trust** if it asks.
2. Drag `SpeakWithAgents-iOS.ipa` into Sideloadly, enter your Apple ID, and click **Start**.
3. Repeat within 7 days to renew. Sideloadly can also renew automatically over Wi-Fi while the
   computer is on.

### First launch on the iPhone

1. If iOS says "Untrusted Developer", open **Settings → General → VPN & Device Management**, tap
   your Apple ID under Developer App, and tap **Trust**.
2. If iOS asks for Developer Mode, turn it on in **Settings → Privacy & Security → Developer
   Mode** and restart the phone when asked.
3. Allow microphone access when SpeakWithAgents asks. It listens continuously while it is not
   muted; tap the screen to mute or unmute. If a phone call or another app takes the microphone,
   the app takes it back by itself; if it cannot (iOS does not let an app start listening from
   the background), it says so aloud and resumes when you open it.

## Connecting the app to your gateway

The app talks to a SpeakWithAgents gateway running next to your T3 Code server. Until you
connect one, it offers demo agents so you can try the interface.

Before the steps below, sign the gateway in to T3 Code (next section) and start it with `serve`.

### Sign the gateway in to T3 Code

The gateway acts in T3 Code as an outside agent. Run this once, as the same user that runs T3 Code,
on the machine where both run:

```bash
cd packages/gateway
bun src/main.ts connect-t3            # add --access read-only or approval-required to limit it
```

It signs in to the T3 server at `T3_ORIGIN` (default `http://127.0.0.1:3773`), approving the
sign-in with a one-time pairing code from the `t3` CLI (`T3_BIN`, default `t3` on your PATH), and
writes the two credentials to `T3_MCP_TOKEN_FILE` and `T3_WS_BEARER_FILE` (readable only by you).
T3's access list shows them as "SpeakWithAgents gateway". It prints only when they expire, about
30 days out. While `serve` runs, the gateway checks daily and signs itself in again 7 days before
either expires, at the access level you chose here, so you do not have to; `bun src/main.ts doctor`
shows both expiry dates. Only `connect-t3` ever chooses an access level: credentials made any other
way (or before this command existed) carry no recorded expiry or access level, so the gateway never
renews them on its own. It leaves them as they are and warns at startup and daily until you run
`connect-t3` once; `doctor` shows the same warning, and so does a missing credential file. For a
second gateway on another T3 server, set `T3_ORIGIN` (and `T3_BASE_DIR` if that T3 keeps its data
elsewhere) and different token file paths before running `connect-t3`.

### Make the gateway reachable and pair the app

1. Make the gateway reachable from your devices over HTTPS. With Tailscale, on the gateway
   machine:

   ```bash
   tailscale serve --bg --https=5443 http://127.0.0.1:8787
   ```

   The app needs `wss://`: iOS refuses unencrypted connections to other machines.
2. Print the URL to paste into the app (it contains the gateway's access token, so treat it like
   a password):

   ```bash
   cd packages/gateway
   bun src/main.ts pair --public-url wss://<your-machine>.<your-tailnet>.ts.net:5443/rpc
   ```

3. Copy the URL (for a second gateway, such as a Work one, copy both URLs together, one per
   line) and open the app. At first launch it reads the clipboard and pairs by itself; iOS may
   ask you to allow the paste. You can also paste by hand: open the pairing screen (shown at
   first launch; on a Mac also from the menu bar or **⌘,**), paste the URL into **Gateway**
   (and the second one into **Second gateway**), and tap **Save**.

Once connected, just talk: start with "Nova" (the orchestrator), for example "Nova, how's
everyone doing?" or "Nova, tell George to run the tests". For a few seconds after anything is
spoken to you, you can answer or name an agent without it. "Nova, go quiet" silences everything
until you say "Nova" again, and "Nova, show me" puts the transcript on screen. To reach these
settings again later,
press and hold anywhere on the main screen (on a Mac, also the menu bar or **⌘,**). The
orchestrator's name is the gateway setting
`SWA_ORCHESTRATOR_NAME` (default `Nova`), with other spellings speech-to-text produces for it in
`SWA_ORCHESTRATOR_ALIASES`; see `.env.example` and the README for how listening works.

The app and its gateways speak one protocol, so update them together: when you install a new app
build, update both the Personal and the Work gateway to the same commit and restart them.

## Building from source in Xcode (fallback)

Use this if you prefer to sign the apps yourself, or the downloads above do not work. You need a
Mac with Xcode 16 or later, Node.js 22, [Bun](https://bun.sh), Ruby with Bundler, and a free Apple
ID added in **Xcode → Settings → Accounts**.

```bash
git clone https://github.com/joshborseth/speakwithagents.git
cd speakwithagents
bun install
cd apps/native
bundle install
```

iPhone:

```bash
bun run pods:ios
open ios/SpeakWithAgents.xcworkspace
```

Mac:

```bash
bun run pods:macos
open macos/SpeakWithAgents.xcworkspace
```

In Xcode, select the app target, open **Signing & Capabilities**, choose your
**Personal Team**, and change the bundle identifier to something unique if Xcode reports it is
taken. Choose your iPhone (connected by USB) or **My Mac** as the destination and press **⌘R**.
An iPhone build made this way also expires after 7 days; run it again from Xcode to renew.
