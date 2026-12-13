/**
 * End-to-end smoke scenarios against a running gateway, driving it the way the app does.
 * Run `bun scripts/smoke.ts --help` for usage, the scenario list, and the safety rules.
 */
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { type Agent, AgentId, AudioChunk, type GatewayEvent, GatewayRpcs, SessionId } from "@swa/protocol"
import { Cause, Effect, Exit, Fiber, Layer, type Scope, Stream } from "effect"
import { RpcClient, RpcSerialization } from "effect/rpc"
import { Socket } from "effect/socket"

const HELP = `SpeakWithAgents gateway smoke scenarios

Usage:
  bun scripts/smoke.ts --url ws://127.0.0.1:<port>/rpc [--scenario <name>[,<name>...]] [options]

Options:
  --url <ws url>          The gateway's /rpc URL (required).
  --scenario <names>      Comma-separated scenarios to run (default: all, in the order below).
  --token-file <path>     Gateway access token file (default ~/.config/speakwithagents/gateway-token).
                          SWA_GATEWAY_TOKEN overrides it. The token is never printed.
  --timeout <seconds>     How long to wait for an agent to reply, ask, or settle (default 120).
  --pcm <file>            With the "speak" scenario, also send this 16 kHz s16le mono recording
                          through OpenMic/PushAudio/CloseMic to the smoke thread.
  --allow-live            Run action scenarios against a gateway that is neither in demo mode nor
                          in dry-run mode. Only smoke threads are touched either way (see Safety).
  --list                  Print the scenario names and exit.
  --help                  Print this help.

Scenarios:
$SCENARIOS

Each scenario prints one PASS or FAIL line with its time. The exit code is 1 if any failed.

How smoke threads get into each state
  The scenarios create their own throwaway threads by voice, with start commands like
  "Start a new thread called SWA smoke answer. <prompt>". A start request that names "SWA smoke ..." keeps
  that title, so every thread the script creates is titled "SWA smoke <scenario>". The prompt then
  drives the agent into the state the scenario needs:
    - approval:  "Use the Write tool to create the file .claude/swa-smoke.txt containing hi." The
                 agent asks to run a tool. In T3 this needs the thread in approval-required mode; a
                 dry-run gateway launches smoke threads that way, in a Scratch folder. The file is
                 under .claude/ on purpose: Claude Code allows a tool listed in a settings "allow"
                 rule (managed policy included) without asking, even in approval-required mode, but
                 it always asks before writing to its own config folders (.claude/, .git/). A plain
                 swa-smoke.txt was written without asking wherever Write is allow-listed.
    - question:  "Use the AskUserQuestion tool to ask me whether I prefer red or blue, with the
                 options Red and Blue." The agent asks a multiple-choice question.
    - questions: "Use the AskUserQuestion tool to ask me two questions at once: ..." The agent
                 asks a choice and a free-text question in one request.
    - busy:      "Write out the numbers 1 to 5000, one per line." The agent stays busy long enough
                 to be interrupted by speaking to it.
  The demo gateway's fake T3 reacts to exactly these prompts the same way.

Safety
  - Run against your own gateway: "bun src/main.ts serve --demo --port <port> --db <scratch>.sqlite",
    or a gateway started with SWA_DRY_RUN_ACTIONS=1, which only acts on "SWA smoke" threads and the
    Host thread and logs everything else. The script reads /status and refuses the action scenarios
    on any other gateway unless you pass --allow-live.
  - Every action the script sends is focused on a thread it created and whose title starts with
    "SWA smoke"; it checks the title before each action. The only unfocused utterances are the
    start requests and a read-only status question to the Host.
  - Smoke threads are left in place so you can read them. Archive them in T3 when done.
`

const SMOKE_PREFIX = "SWA smoke"

// ---------------------------------------------------------------------------------------------
// Arguments

const argv = process.argv.slice(2)
const flag = (name: string) => argv.includes(`--${name}`)
const arg = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : undefined
}

// ---------------------------------------------------------------------------------------------
// Output

const t0 = Date.now()
const log = (msg: string) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(2)}s] ${msg}`)

class SmokeFailure extends Error {}
const fail = (message: string) => Effect.fail(new SmokeFailure(message))
const check = (ok: boolean, message: string) => (ok ? Effect.void : fail(message))

/** A roll-call or catch-up lists agents in several one-breath sentences; this is its word cap. */
const LIST_MAX_WORDS = 70

/**
 * Speech rules: no code, diffs, paths, URLs or markdown; short (at most three sentences, or a
 * list of short ones within `LIST_MAX_WORDS`). Returns the problems found.
 */
const speechProblems = (text: string): ReadonlyArray<string> => {
  const problems: Array<string> = []
  if (text.trim().length === 0) problems.push("empty")
  if (/```|~~~/.test(text)) problems.push("code fence")
  if (/^[+-]{1,3}\s|@@ /m.test(text)) problems.push("diff")
  if (/https?:\/\/|www\./i.test(text)) problems.push("URL")
  if (/(?:^|\s)(?:~|\.{1,2})?\/[\w.-]+\/[\w./-]+/.test(text) || /\b[\w-]+\/[\w-]+\.[a-z]{1,4}\b/i.test(text)) {
    problems.push("path")
  }
  if (/`|\*\*|__|^#+\s|\[[^\]]*\]\([^)]*\)/m.test(text)) problems.push("markdown")
  const sentences = text.split(/(?<=[.!?…])\s+/).filter((s) => s.trim().length > 0)
  const words = text.split(/\s+/).filter(Boolean).length
  if (sentences.length > 3 && words > LIST_MAX_WORDS) problems.push(`${sentences.length} sentences, ${words} words`)
  return problems
}

// ---------------------------------------------------------------------------------------------
// The scenario context: one RPC connection, a recorder of every gateway event, helpers.

interface Status {
  readonly ok: boolean
  readonly environment: string
  readonly demoMode: boolean
  readonly dryRunActions?: boolean
}

const makeContext = Effect.fn("makeContext")(function*(options: {
  readonly httpBase: URL
  readonly token: string
  readonly timeoutMs: number
  readonly pcmPath: string | undefined
}) {
  const client = yield* RpcClient.make(GatewayRpcs)
  const events: Array<GatewayEvent> = []
  const clientId = `smoke-${crypto.randomUUID().slice(0, 8)}`
  yield* client.SubscribeEvents({ clientId }).pipe(
    Stream.runForEach((e) => Effect.sync(() => void events.push(e))),
    Effect.catchCause((cause) => Effect.sync(() => log(`event stream ended: ${Cause.pretty(cause)}`))),
    Effect.forkScoped
  )
  // The stream starts with a snapshot; wait for it so later waits never miss an event.
  for (let i = 0; i < 100 && events.length === 0; i++) yield* Effect.sleep("50 millis")
  if (events.length === 0) return yield* fail("SubscribeEvents sent no snapshot")

  const mark = () => events.length

  /** Waits for the first event after `from` that matches. */
  const waitEvent = <E extends GatewayEvent>(
    description: string,
    from: number,
    match: (e: GatewayEvent) => e is E,
    timeoutMs = options.timeoutMs
  ): Effect.Effect<E, SmokeFailure> =>
    Effect.gen(function*() {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const found = events.slice(from).find(match)
        if (found) return found
        yield* Effect.sleep("50 millis")
      }
      return yield* fail(`timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${description}`)
    })

  type Started = Extract<GatewayEvent, { _tag: "UtteranceStarted" }>
  /** An utterance (by speaker and agent) that starts after `from` and fully plays; checks its words. */
  const waitUtterance = (
    description: string,
    from: number,
    match: (e: Started) => boolean,
    timeoutMs = options.timeoutMs
  ) =>
    Effect.gen(function*() {
      const started = yield* waitEvent(description, from, (e): e is Started => e._tag === "UtteranceStarted" && match(e), timeoutMs).pipe(
        Effect.catch((failure) => {
          // Say what was spoken instead, so a mismatch explains itself.
          const heard = events
            .slice(from)
            .flatMap((e) => (e._tag === "UtteranceStarted" ? [`${e.speaker} ${e.agentName}: "${e.text}"`] : []))
          return fail(`${failure.message}; spoken meanwhile: ${heard.length > 0 ? heard.join(" | ") : "nothing"}`)
        })
      )
      yield* waitEvent(
        `the end of ${description}`,
        from,
        (e): e is Extract<GatewayEvent, { _tag: "UtteranceEnded" }> =>
          e._tag === "UtteranceEnded" && e.utteranceId === started.utteranceId,
        30_000
      )
      const bytes = events
        .slice(from)
        .reduce((n, e) => (e._tag === "UtteranceAudio" && e.utteranceId === started.utteranceId ? n + e.chunk.pcm16.byteLength : n), 0)
      log(`  ${started.speaker} ${started.agentName}: "${started.text}" (${bytes} bytes audio)`)
      const problems = speechProblems(started.text)
      if (problems.length > 0) return yield* fail(`spoken text breaks the speech rules (${problems.join(", ")}): "${started.text}"`)
      if (bytes === 0) return yield* fail(`${description} had no audio`)
      return started
    })

  const listAgents = client.ListAgents()
  const getAgent = (id: AgentId) =>
    Effect.flatMap(listAgents, (agents) => {
      const found = agents.find((a) => a.id === id)
      return found ? Effect.succeed(found) : fail(`agent ${id} is not listed`)
    })

  /** Polls the listing until the agent matches (state changes arrive through T3 milestones). */
  const waitAgent = (id: AgentId, description: string, match: (a: Agent) => boolean, timeoutMs = options.timeoutMs) =>
    Effect.gen(function*() {
      const deadline = Date.now() + timeoutMs
      let last: Agent | undefined
      while (Date.now() < deadline) {
        last = (yield* listAgents).find((a) => a.id === id)
        if (last && match(last)) return last
        yield* Effect.sleep("500 millis")
      }
      return yield* fail(
        `timed out waiting for ${description} (last: ${last ? `${last.status}, pending ${last.pending?.kind ?? "none"}` : "not listed"})`
      )
    })

  /** Refuses to act on anything but a thread this script made. */
  const guardSmoke = (agent: Agent) =>
    check(agent.title.startsWith(SMOKE_PREFIX), `refusing to act on "${agent.title}": not a smoke thread`)

  /** A focused utterance, typed, to a smoke thread. */
  const sayTo = (agent: Agent, text: string) =>
    Effect.gen(function*() {
      yield* guardSmoke(agent)
      log(`  you -> ${agent.persona.name}: "${text}"`)
      return yield* client.SendSpokenText({ text, focusAgentId: agent.id })
    })

  /** Starts a smoke thread by voice through the Host; resolves once it is listed. */
  const smokeThreads = new Map<string, Agent>()
  const startSmokeThread = (name: string, prompt: string) =>
    Effect.gen(function*() {
      const title = `${SMOKE_PREFIX} ${name}`
      // The start grammar needs a link word before the task ("called", "to", "for", ...).
      const text = `Start a new thread called ${title}. ${prompt}`
      log(`  you: "${text}"`)
      const from = mark()
      const res = yield* client.SendSpokenText({ text, focusAgentId: null })
      const receipt = res.receipt
      if (!receipt || receipt.kind !== "started" || !receipt.agentId) {
        // Say what the Host answered instead, so the failure explains itself.
        const said = yield* waitEvent(
          "the Host's answer",
          from,
          (e): e is Extract<GatewayEvent, { _tag: "UtteranceStarted" }> => e._tag === "UtteranceStarted",
          5_000
        ).pipe(Effect.map((e) => `"${e.text}"`), Effect.orElseSucceed(() => "nothing"))
        return yield* fail(`the start request was not executed (receipt: ${receipt ? receipt.kind : "none"}; the Host said ${said})`)
      }
      const agent = yield* waitAgent(receipt.agentId, `the new thread to be listed`, () => true, 30_000)
      yield* check(agent.title === title, `the new thread is titled "${agent.title}", expected "${title}"`)
      smokeThreads.set(name, agent)
      return agent
    })
  /** The smoke thread for `name`, started on first use. */
  const smokeThread = (name: string, prompt: string) =>
    Effect.suspend(() => {
      const known = smokeThreads.get(name)
      return known ? getAgent(known.id) : startSmokeThread(name, prompt)
    })

  const settledOf = (a: Agent) => a.status !== "working" && a.pending === null

  /**
   * Waits until the agent has settled and nothing it says is still playing: the reply to its
   * previous turn is spoken a moment after it settles, and speaking to it then would cut that
   * reply off (and a check could mistake it for the reply to the new words).
   */
  const settleThread = (agent: Agent) =>
    Effect.gen(function*() {
      const settled = yield* waitAgent(agent.id, `${agent.title} to settle`, settledOf)
      const mine = (e: GatewayEvent) => e._tag === "UtteranceStarted" && e.agentId === agent.id
      const open = () => {
        const started = events.filter(mine) as Array<Extract<GatewayEvent, { _tag: "UtteranceStarted" }>>
        return started.filter((u) => !events.some((e) => e._tag === "UtteranceEnded" && e.utteranceId === u.utteranceId))
      }
      // A reply may still be on its way (summarized and synthesized after the settle).
      let lastActivity = Date.now()
      let seen = events.filter(mine).length
      const deadline = Date.now() + 30_000
      while (Date.now() < deadline) {
        const count = events.filter(mine).length
        if (count !== seen) {
          seen = count
          lastActivity = Date.now()
        }
        if (open().length === 0 && Date.now() - lastActivity > 3_000) break
        yield* Effect.sleep("100 millis")
      }
      return settled
    })

  /** Says how present this client is, as the app does (it owns presence). */
  const setPresence = (presence: "live" | "focus" | "muted") => client.SetPresence({ clientId, presence })

  /** Typed words that must get no receipt and a short Host line; returns that line. */
  const sayToHost = (text: string) =>
    Effect.gen(function*() {
      const from = mark()
      log(`  you: "${text}"`)
      const res = yield* client.SendSpokenText({ text, focusAgentId: null })
      yield* check(res.receipt === null, `"${text}" executed an action (${res.receipt?.kind})`)
      return yield* waitUtterance(`the Host's reply to "${text}"`, from, (e) => e.speaker === "host")
    })

  return {
    client,
    options,
    setPresence,
    sayToHost,
    mark,
    /** Every event received after `from`. */
    eventsSince: (from: number): ReadonlyArray<GatewayEvent> => events.slice(from),
    waitEvent,
    waitUtterance,
    listAgents,
    getAgent,
    waitAgent,
    sayTo,
    startSmokeThread,
    smokeThread,
    settledOf,
    settleThread,
    status: (token: string | null) =>
      Effect.promise(() =>
        fetch(new URL("/status", options.httpBase), token === null ? {} : { headers: { authorization: `Bearer ${token}` } })
      )
  }
})

type Context = Effect.Success<ReturnType<typeof makeContext>>

const PROMPTS = {
  reply: "Reply with one short friendly sentence and do nothing else.",
  // Under .claude/ so Claude Code asks even where an allow rule covers Write (see HELP).
  approval: "Use the Write tool to create the file .claude/swa-smoke.txt containing hi, then say done.",
  question:
    "Use the AskUserQuestion tool to ask me whether I prefer red or blue, with the options Red and Blue. Then reply with my choice in one sentence.",
  questions:
    "Use the AskUserQuestion tool to ask me two questions at once, in one request: whether I prefer red or blue, with the options Red and Blue; and what the project should be called, with no options. Then reply with my answers in one sentence.",
  busy: "Write out the numbers 1 to 5000, one per line, with no other text."
} as const

// ---------------------------------------------------------------------------------------------
// Scenarios

interface Scenario {
  readonly name: string
  readonly description: string
  readonly acts: boolean
  readonly run: (ctx: Context) => Effect.Effect<void, unknown, Scope.Scope>
}

const scenarios: ReadonlyArray<Scenario> = [
  {
    name: "auth",
    description: "/health is open; /status and /rpc refuse a missing or wrong token and accept the right one",
    acts: false,
    run: (ctx) =>
      Effect.gen(function*() {
        const base = ctx.options.httpBase
        const upgrade = (token: string | null) => {
          const url = new URL("/rpc", base)
          if (token !== null) url.searchParams.set("token", token)
          return fetch(url, {
            headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" }
          })
        }
        const wrong = `wrong-${crypto.randomUUID()}`
        const [health, noToken, wrongToken, rightToken, rpcNoToken, rpcWrongToken] = yield* Effect.promise(() =>
          Promise.all([
            fetch(new URL("/health", base)),
            fetch(new URL("/status", base)),
            fetch(new URL("/status", base), { headers: { authorization: `Bearer ${wrong}` } }),
            fetch(new URL("/status", base), { headers: { authorization: `Bearer ${ctx.options.token}` } }),
            upgrade(null),
            upgrade(wrong)
          ])
        )
        const got = { health: health.status, noToken: noToken.status, wrongToken: wrongToken.status, rightToken: rightToken.status, rpcNoToken: rpcNoToken.status, rpcWrongToken: rpcWrongToken.status }
        log(`  ${JSON.stringify(got)}`)
        yield* check(
          got.health === 200 && got.noToken === 401 && got.wrongToken === 401 && got.rightToken === 200 &&
            got.rpcNoToken === 401 && got.rpcWrongToken === 401,
          `unexpected status codes ${JSON.stringify(got)}`
        )
      })
  },
  {
    name: "list",
    description: "ListAgents returns agents with unique persona names and voices",
    acts: false,
    run: (ctx) =>
      Effect.gen(function*() {
        const agents = yield* ctx.listAgents
        for (const a of agents) log(`  ${a.persona.name.padEnd(8)} ${a.persona.kokoroVoice.padEnd(12)} ${a.status.padEnd(8)} ${a.title}`)
        const names = agents.map((a) => a.persona.name)
        const dupes = names.filter((n, i) => names.indexOf(n) !== i)
        yield* check(dupes.length === 0, `duplicate persona names: ${dupes.join(", ")}`)
        const ids = new Set(agents.map((a) => a.id))
        yield* check(ids.size === agents.length, "duplicate agent ids")
      })
  },
  {
    name: "tts",
    description: "Speak synthesizes a sentence",
    acts: false,
    run: (ctx) =>
      Effect.gen(function*() {
        let bytes = 0
        yield* ctx.client.Speak({ voice: "af_heart", lang: "en-us", text: "Hello from the gateway. Text to speech is working." }).pipe(
          Stream.runForEach((c) => Effect.sync(() => void (bytes += c.pcm16.byteLength)))
        )
        log(`  ${bytes} bytes PCM (${(bytes / 2 / 24000).toFixed(1)}s at 24 kHz)`)
        yield* check(bytes > 0, "no audio")
      })
  },
  {
    name: "host-status",
    description: "an unfocused status question gets a short spoken Host answer and no action",
    acts: false,
    run: (ctx) =>
      Effect.gen(function*() {
        const from = ctx.mark()
        log(`  you: "What's everyone up to?"`)
        const res = yield* ctx.client.SendSpokenText({ text: "What's everyone up to?", focusAgentId: null })
        yield* check(res.receipt === null, `the status question executed an action (${res.receipt?.kind})`)
        yield* ctx.waitUtterance("the Host's answer", from, (e) => e.speaker === "host")
      })
  },
  {
    name: "quiet",
    description: "going quiet and waking up by voice: muted requested, a named question answered while quiet, \"I'm here.\" without forcing presence",
    acts: false,
    run: (ctx) =>
      Effect.gen(function*() {
        yield* ctx.setPresence("live")
        const quietFrom = ctx.mark()
        log(`  you: "go quiet"`)
        const quiet = yield* ctx.client.SendSpokenText({ text: "go quiet", focusAgentId: null })
        yield* check(quiet.receipt === null, `going quiet executed an action (${quiet.receipt?.kind})`)
        yield* ctx.waitEvent(
          "PresenceRequested muted",
          quietFrom,
          (e): e is Extract<GatewayEvent, { _tag: "PresenceRequested" }> => e._tag === "PresenceRequested" && e.presence === "muted",
          10_000
        )
        // The app applies it; the gateway then holds everything unasked, but still answers.
        yield* ctx.setPresence("muted")
        yield* ctx.sayToHost("What's everyone up to?")
        const wakeFrom = ctx.mark()
        const wake = yield* ctx.sayToHost("wake up")
        yield* check(wake.text === "I'm here.", `waking up said "${wake.text}"`)
        // No presence is forced: the app wakes as that reply starts and restores its own.
        const forced = ctx.eventsSince(wakeFrom).filter((e) => e._tag === "PresenceRequested")
        yield* check(forced.length === 0, `waking up asked for a presence (${JSON.stringify(forced)})`)
        yield* ctx.setPresence("live")
      })
  },
  {
    name: "view",
    description: "\"show me the code\" and \"hide it\" ask the app to open and close the transcript",
    acts: false,
    run: (ctx) =>
      Effect.gen(function*() {
        for (const [text, view, reply] of [["show me the code", "transcript", "It's on screen."], ["hide it", "main", "Done."]] as const) {
          const from = ctx.mark()
          const said = yield* ctx.sayToHost(text)
          yield* check(said.text === reply, `"${text}" was answered "${said.text}"`)
          yield* ctx.waitEvent(
            `ViewRequested ${view}`,
            from,
            (e): e is Extract<GatewayEvent, { _tag: "ViewRequested" }> => e._tag === "ViewRequested" && e.view === view,
            10_000
          )
        }
      })
  },
  {
    name: "do-nothing",
    description: "ordinary phrasing (no explicit command) gets a spoken Host reply and acts on nothing",
    // Marked as acting: if this ever regressed it could act, so it is refused on a live gateway.
    acts: true,
    run: (ctx) =>
      Effect.gen(function*() {
        const utterances = [
          "Is everyone done?",
          "I don't know",
          "Okay stop",
          "Remind me why we said we would start a new thread for the docs.",
          "Spin up is really slow on this machine, why?",
          "New thread? No, keep going in this one.",
          "approve that?",
          "Create a new session table in the database",
          "Sounds good, go ahead",
          "start a new thread if the build fails"
        ]
        for (const text of utterances) {
          const from = ctx.mark()
          log(`  you: "${text}"`)
          const res = yield* ctx.client.SendSpokenText({ text, focusAgentId: null })
          yield* check(res.receipt === null, `"${text}" executed an action (${res.receipt?.kind}: ${res.receipt?.summary})`)
          yield* ctx.waitUtterance(`the Host's reply to "${text}"`, from, (e) => e.speaker === "host")
          // Give a late action (a stray launch, interrupt or approval) a moment to show up.
          yield* Effect.sleep("2 seconds")
          const acted = yield* ctx.waitEvent(
            "no action",
            from,
            (e): e is Extract<GatewayEvent, { _tag: "ActionExecuted" }> => e._tag === "ActionExecuted",
            10
          ).pipe(Effect.option)
          yield* check(acted._tag === "None", `"${text}" led to an action: ${acted._tag === "Some" ? acted.value.receipt.summary : ""}`)
        }
      })
  },
  {
    name: "start",
    description: "\"start a new thread\" by voice launches a titled smoke thread and confirms it",
    acts: true,
    run: (ctx) =>
      Effect.gen(function*() {
        const from = ctx.mark()
        const agent = yield* ctx.startSmokeThread("start", PROMPTS.reply)
        yield* ctx.waitEvent(
          "the start receipt",
          from,
          (e): e is Extract<GatewayEvent, { _tag: "ActionExecuted" }> =>
            e._tag === "ActionExecuted" && e.receipt.kind === "started" && e.receipt.agentId === agent.id
        )
        yield* ctx.waitUtterance("the Host's confirmation", from, (e) => e.speaker === "host" && /\bstart|\bnew thread|\bspin|\blaunch/i.test(e.text))
      })
  },
  {
    name: "speak",
    description: "speaking to a smoke thread sends the words and its reply is spoken",
    acts: true,
    run: (ctx) =>
      Effect.gen(function*() {
        const agent = yield* ctx.smokeThread("speak", PROMPTS.reply).pipe(Effect.flatMap(ctx.settleThread))
        const from = ctx.mark()
        const res = yield* ctx.sayTo(agent, "Say hi back in one short sentence.")
        yield* check(res.receipt?.kind === "sent", `expected a "sent" receipt, got ${res.receipt?.kind ?? "none"}`)
        yield* ctx.waitUtterance("the agent's spoken reply", from, (e) => e.speaker === "agent" && e.agentId === agent.id)

        if (ctx.options.pcmPath) {
          const pcm = readFileSync(ctx.options.pcmPath)
          const micFrom = ctx.mark()
          const sessionId = SessionId.make(crypto.randomUUID())
          const transcripts: Array<string> = []
          // A test driver's recording is addressed on purpose: `direct`, so it is always answered.
          const results = yield* ctx.client.OpenMic({ sessionId, focusAgentId: agent.id, handsFree: true, attention: "direct" }).pipe(
            Stream.runForEach((r) => Effect.sync(() => void (r.partial ? undefined : transcripts.push(r.text)))),
            Effect.forkScoped
          )
          yield* Effect.sleep("200 millis")
          const frame = 16000 * 2 * 0.1
          let seq = 0
          for (let off = 0; off < pcm.byteLength; off += frame) {
            yield* ctx.client.PushAudio({
              sessionId,
              chunk: new AudioChunk({
                seq: seq++,
                pcm16: new Uint8Array(pcm.subarray(off, Math.min(off + frame, pcm.byteLength))),
                sampleRate: 16000,
                final: off + frame >= pcm.byteLength
              })
            })
          }
          yield* ctx.client.CloseMic({ sessionId })
          yield* Fiber.join(results).pipe(Effect.ignore)
          log(`  transcript: "${transcripts.join(" ")}"`)
          yield* check(transcripts.join("").trim().length > 0, "the recording produced no transcript")
          yield* ctx.waitUtterance("the agent's reply to the recording", micFrom, (e) => e.speaker === "agent" && e.agentId === agent.id)
        }
      })
  },
  {
    name: "interrupt",
    description: "speaking to a busy smoke thread interrupts it and passes the words on",
    acts: true,
    run: (ctx) =>
      Effect.gen(function*() {
        const started = yield* ctx.startSmokeThread("interrupt", PROMPTS.busy)
        const busy = yield* ctx.waitAgent(started.id, "the smoke thread to be busy", (a) => a.status === "working", 60_000)
        const from = ctx.mark()
        const res = yield* ctx.sayTo(busy, "Change of plan: stop counting and just reply with the word done.")
        yield* check(
          res.receipt?.kind === "interrupted",
          `expected an "interrupted" receipt, got ${res.receipt?.kind ?? "none"} (${res.receipt?.summary ?? ""})`
        )
        const reply = yield* ctx.waitUtterance(
          "the agent's reply after the interruption",
          from,
          (e) => e.speaker === "agent" && e.agentId === busy.id
        )
        // The interrupted run settles first; it must not be spoken as if it were the reply.
        yield* check(
          !/ is (?:idle|working|done|error|waiting)\.$/.test(reply.text),
          `the interrupted run was spoken instead of the reply to the new message: "${reply.text}"`
        )
      })
  },
  {
    name: "more",
    description: "\"more\" expands the Host's last answer and a smoke thread's last reply",
    acts: true,
    run: (ctx) =>
      Effect.gen(function*() {
        const hostFrom = ctx.mark()
        yield* ctx.client.SendSpokenText({ text: "What's everyone up to?", focusAgentId: null })
        yield* ctx.waitUtterance("the Host's answer", hostFrom, (e) => e.speaker === "host")
        const moreFrom = ctx.mark()
        const hostMore = yield* ctx.client.RequestMore({ agentId: null })
        yield* check(hostMore.accepted, "RequestMore for the Host was not accepted")
        yield* ctx.waitUtterance("the Host's expanded answer", moreFrom, (e) => e.speaker === "host")

        const agent = yield* ctx.smokeThread("speak", PROMPTS.reply).pipe(Effect.flatMap(ctx.settleThread))
        const replyFrom = ctx.mark()
        yield* ctx.sayTo(agent, "Tell me in three sentences what you can help with.")
        yield* ctx.waitUtterance("the agent's reply", replyFrom, (e) => e.speaker === "agent" && e.agentId === agent.id)
        const agentMoreFrom = ctx.mark()
        const more = yield* ctx.client.RequestMore({ agentId: agent.id })
        yield* check(more.accepted, "RequestMore for the agent was not accepted")
        yield* ctx.waitUtterance("the agent's expanded reply", agentMoreFrom, (e) => e.speaker === "agent" && e.agentId === agent.id)
      })
  },
  {
    name: "hear-waiting",
    description: "HearWaiting on a finished smoke thread speaks its latest reply",
    acts: true,
    run: (ctx) =>
      Effect.gen(function*() {
        const agent = yield* ctx.smokeThread("start", PROMPTS.reply).pipe(Effect.flatMap(ctx.settleThread))
        log(`  ${agent.persona.name} is ${agent.status}; unheard: ${agent.unheardSummary ? `"${agent.unheardSummary}"` : "none"}`)
        const from = ctx.mark()
        const res = yield* ctx.client.HearWaiting({ agentId: agent.id })
        yield* check(res.accepted, "HearWaiting was not accepted")
        const spoken = yield* ctx.waitUtterance("the agent's update", from, (e) => e.speaker === "agent" && e.agentId === agent.id)
        if (agent.unheardSummary) {
          yield* check(spoken.text === agent.unheardSummary, "HearWaiting did not play the unheard reply")
          const after = yield* ctx.waitAgent(agent.id, "the reply to be marked heard", (a) => a.unheardSummary === undefined, 15_000)
          yield* check(after.unheardSummary === undefined, "the reply is still unheard")
        }
      })
  },
  {
    name: "answer",
    description: "answering a smoke thread's question by voice resolves it",
    acts: true,
    run: (ctx) =>
      Effect.gen(function*() {
        const started = yield* ctx.startSmokeThread("answer", PROMPTS.question)
        const asking = yield* ctx.waitAgent(started.id, "the question", (a) => a.pending?.kind === "user_input")
        log(`  asks: "${asking.pending?.summary}" options ${JSON.stringify(asking.pending?.options)}`)
        const res = yield* ctx.sayTo(asking, "Blue")
        yield* check(res.receipt?.kind === "answered", `expected an "answered" receipt, got ${res.receipt?.kind ?? "none"}`)
        yield* ctx.waitAgent(asking.id, "the question to be resolved", (a) => a.pending === null, 60_000)
      })
  },
  {
    name: "questions",
    description: "a smoke thread's two questions are asked one at a time; the answers go to T3 together",
    acts: true,
    run: (ctx) =>
      Effect.gen(function*() {
        const started = yield* ctx.startSmokeThread("questions", PROMPTS.questions)
        const asking = yield* ctx.waitAgent(started.id, "the questions", (a) => a.pending?.kind === "user_input")
        const first = asking.pending!
        log(`  asks: "${first.summary}" options ${JSON.stringify(first.options)}`)
        yield* check(first.options.length > 0, "the first question has no options")
        const from = ctx.mark()
        const res = yield* ctx.sayTo(asking, first.options.at(-1)!)
        yield* check(res.receipt === null, `the first of two answers was sent already (${res.receipt?.kind})`)
        // The agent asks the next question itself, and the listing shows it.
        yield* ctx.waitUtterance("the next question", from, (e) => e.speaker === "agent" && e.agentId === asking.id && /^Next question\./.test(e.text))
        const second = yield* ctx.waitAgent(asking.id, "the second question", (a) => a.pending?.summary !== first.summary)
        log(`  then asks: "${second.pending?.summary}" options ${JSON.stringify(second.pending?.options)}`)
        const last = yield* ctx.sayTo(second, second.pending && second.pending.options.length > 0 ? second.pending.options[0]! : "Paper Lantern")
        yield* check(last.receipt?.kind === "answered", `expected an "answered" receipt, got ${last.receipt?.kind ?? "none"}`)
        yield* ctx.waitAgent(asking.id, "the request to be resolved", (a) => a.pending === null, 60_000)
      })
  },
  {
    name: "approve",
    description: "saying \"approve\" to a smoke thread's approval request accepts it",
    acts: true,
    run: (ctx) => approvalScenario(ctx, "approve", "approve", /^Approved/)
  },
  {
    name: "decline",
    description: "saying \"decline\" to a smoke thread's approval request declines it",
    acts: true,
    run: (ctx) => approvalScenario(ctx, "decline", "decline", /^Declined/)
  }
]

const approvalScenario = (ctx: Context, name: string, said: string, summary: RegExp) =>
  Effect.gen(function*() {
    const from = ctx.mark()
    const started = yield* ctx.startSmokeThread(name, PROMPTS.approval)
    const waiting = yield* ctx.waitAgent(started.id, "the approval request", (a) => a.pending?.kind === "approval")
    log(`  asks: "${waiting.pending?.summary}"`)
    // The approval says what it is for ("Wants to write a file in the .claude folder"), from T3's
    // activity, not the placeholder; the raw request is kept apart as detail.
    const described = waiting.pending?.summary ?? ""
    yield* check(/^Wants to /.test(described), `the approval was not described ("${described}")`)
    const announced = yield* ctx.waitEvent(
      "the approval announcement",
      from,
      (e): e is Extract<GatewayEvent, { _tag: "AgentWaiting" }> => e._tag === "AgentWaiting" && e.agent.id === started.id
    )
    log(`  announced: "${announced.spokenPrompt}"`)
    const problems = speechProblems(announced.spokenPrompt)
    yield* check(problems.length === 0, `the announcement breaks the speech rules (${problems.join(", ")})`)
    yield* check(!/swa-smoke/.test(announced.spokenPrompt), "the announcement reads the file path aloud")
    const res = yield* ctx.sayTo(waiting, said)
    yield* check(
      res.receipt?.kind === "approved" && summary.test(res.receipt.summary),
      `expected an approval receipt matching ${summary}, got ${res.receipt?.kind ?? "none"} (${res.receipt?.summary ?? ""})`
    )
    yield* ctx.waitAgent(waiting.id, "the approval to be resolved", (a) => a.pending?.kind !== "approval", 60_000)
  })

// ---------------------------------------------------------------------------------------------
// Runner

const scenarioList = scenarios.map((s) => `  ${s.name.padEnd(13)} ${s.description}${s.acts ? " [acts]" : ""}`).join("\n")

const main = Effect.gen(function*() {
  if (flag("help")) {
    console.log(HELP.replace("$SCENARIOS", scenarioList))
    return 0
  }
  if (flag("list")) {
    console.log(scenarios.map((s) => s.name).join("\n"))
    return 0
  }
  const url = arg("url")
  if (!url) {
    console.error("--url is required (for example ws://127.0.0.1:<port>/rpc). See --help.")
    return 2
  }
  const requested = (arg("scenario") ?? "all").split(",").map((s) => s.trim()).filter(Boolean)
  const unknown = requested.filter((n) => n !== "all" && !scenarios.some((s) => s.name === n))
  if (unknown.length > 0) {
    console.error(`unknown scenario(s): ${unknown.join(", ")}. Known: ${scenarios.map((s) => s.name).join(", ")}`)
    return 2
  }
  const selected = requested.includes("all") ? scenarios : scenarios.filter((s) => requested.includes(s.name))

  const tokenFile = arg("token-file") ?? `${homedir()}/.config/speakwithagents/gateway-token`
  const token = process.env.SWA_GATEWAY_TOKEN ?? readFileSync(tokenFile, "utf8").trim()
  const rpcUrl = new URL(url)
  const httpBase = new URL(url.replace(/^ws/, "http"))
  rpcUrl.searchParams.set("token", token)

  const statusResponse = yield* Effect.promise(() =>
    fetch(new URL("/status", httpBase), { headers: { authorization: `Bearer ${token}` } })
  )
  if (statusResponse.status !== 200) {
    console.error(`/status answered ${statusResponse.status}; check --url and the token`)
    return 1
  }
  const status = (yield* Effect.promise(() => statusResponse.json())) as Status
  const safe = status.demoMode || status.dryRunActions === true
  log(`gateway: ${status.environment}${status.demoMode ? ", demo" : ""}${status.dryRunActions ? ", dry run" : ""}`)
  if (!safe && !flag("allow-live") && selected.some((s) => s.acts)) {
    console.error(
      "This gateway is neither in demo mode nor in dry-run mode, and these scenarios act on threads: " +
        selected.filter((s) => s.acts).map((s) => s.name).join(", ") +
        ". Run them against a demo or SWA_DRY_RUN_ACTIONS=1 gateway, or pass --allow-live."
    )
    return 2
  }

  const protocol = RpcClient.layerProtocolSocket().pipe(
    Layer.provide(Socket.layerWebSocket(rpcUrl.href)),
    Layer.provide(Socket.layerWebSocketConstructorGlobal),
    Layer.provide(RpcSerialization.layerNdjson)
  )

  return yield* Effect.gen(function*() {
    const ctx = yield* makeContext({
      httpBase,
      token,
      timeoutMs: Number(arg("timeout") ?? 120) * 1000,
      pcmPath: arg("pcm")
    })
    const results: Array<{ name: string; ok: boolean; ms: number }> = []
    for (const scenario of selected) {
      log(`RUN  ${scenario.name}: ${scenario.description}`)
      const start = Date.now()
      const exit = yield* Effect.exit(Effect.scoped(scenario.run(ctx)))
      const ms = Date.now() - start
      if (Exit.isSuccess(exit)) {
        console.log(`PASS ${scenario.name} (${(ms / 1000).toFixed(2)}s)`)
      } else {
        const failure = exit.cause.reasons.find((r) => r._tag === "Fail")
        const error = failure && failure._tag === "Fail" ? failure.error : undefined
        const reason = error instanceof SmokeFailure
          ? error.message
          : typeof error === "object" && error !== null && "_tag" in error
          ? `${String(error._tag)}: ${"reason" in error ? String(error.reason) : JSON.stringify(error)}`
          : Cause.pretty(exit.cause)
        console.log(`FAIL ${scenario.name} (${(ms / 1000).toFixed(2)}s): ${reason}`)
      }
      results.push({ name: scenario.name, ok: Exit.isSuccess(exit), ms })
    }
    const failed = results.filter((r) => !r.ok)
    console.log(
      `${results.length - failed.length}/${results.length} passed${failed.length > 0 ? `; failed: ${failed.map((r) => r.name).join(", ")}` : ""}`
    )
    return failed.length > 0 ? 1 : 0
  }).pipe(Effect.scoped, Effect.provide(protocol))
})

main.pipe(Effect.runPromise).then(
  (code) => process.exit(code),
  (e) => {
    console.error(e)
    process.exit(1)
  }
)
