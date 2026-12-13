/**
 * Who an utterance is for. The app is always listening, so the gateway must leave alone what is
 * not meant for it (ordinary talk, a call, its own voice coming back) and answer only what names
 * the orchestrator or one of its own agents, or follows up on what it just said.
 */
import { describe, expect, it } from "@effect/vitest"
import { Agent, AgentId, type Attention, PendingQuestion, personasFor } from "@swa/protocol"
import { assignPersonas } from "../src/agents/PersonaRegistry.ts"
import { type AddressDecision, decideAddress, editDistance } from "../src/t3/Addressing.ts"

const WORK = personasFor("work")
const PERSONAL = personasFor("personal")

const agent = (name: string, status: Agent["status"] = "working") =>
  new Agent({
    id: AgentId.make(`thread-${name.toLowerCase()}`),
    projectId: "proj-work",
    projectName: "Work",
    title: `${name} task`,
    environment: "work",
    persona: WORK.find((p) => p.name === name)!,
    status,
    pending: status === "waiting"
      ? new PendingQuestion({ requestId: "r", kind: "approval", summary: "Wants to run a shell command", options: [] })
      : null,
    hasMoreDetail: false,
    updatedAtMs: 1
  })

const AGENTS = [agent("George", "waiting"), agent("Michael"), agent("Emma", "error")]
const PEERS = ["Heart", "Bella", "Puck"]

const decide = (
  text: string,
  options: {
    attention?: Attention
    primary?: boolean
    recentSpoken?: ReadonlyArray<string>
    playingAtOpen?: ReadonlyArray<string>
  } = {}
): AddressDecision =>
  decideAddress({
    text,
    attention: options.attention ?? "ambient",
    primary: options.primary ?? true,
    agents: AGENTS,
    peerNames: PEERS,
    orchestratorNames: ["nova"],
    recentSpoken: options.recentSpoken ?? [],
    ...(options.playingAtOpen ? { playingAtOpen: options.playingAtOpen } : {})
  })

const handle = (text: string, via: string) => ({ _tag: "Handle", text, via })
const ignore = (reason: string) => ({ _tag: "Ignore", reason })

describe("decideAddress: said out of the blue", () => {
  const rows: ReadonlyArray<readonly [string, object]> = [
    ["", ignore("empty")],
    ["  ...  ", ignore("empty")],
    ["um", ignore("empty")],
    ["Nova", handle("", "orchestrator")],
    ["Nova?", handle("", "orchestrator")],
    ["Nova, how's everyone doing?", handle("how's everyone doing?", "orchestrator")],
    ["hey Nova how is everyone doing", handle("how is everyone doing", "orchestrator")],
    ["Okay so Nova, status", handle("status", "orchestrator")],
    ["Nova, how is everyone doing?", handle("how is everyone doing?", "orchestrator")],
    // Speech-to-text's near-misses of the name, in the leading position only.
    ["Nova, status report", handle("status report", "orchestrator")],
    ["Nava what did I miss", handle("what did I miss", "orchestrator")],
    // Ordinary talk.
    ["No, that's fine", ignore("not_addressed")],
    ["Now let's look at the numbers", ignore("not_addressed")],
    ["I told George yesterday that the build was broken", ignore("not_addressed")],
    ["I think Michael is going to love this", ignore("not_addressed")],
    ["So if we ship on Monday the client can review it Tuesday, does that work for everyone?", ignore("not_addressed")],
    ["Can you all hear me? I think my mic was muted", ignore("not_addressed")],
    ["My heart says ship it", ignore("not_addressed")],
    ["I asked Micheal about it", ignore("not_addressed")],
    ["the supernova demo is at noon", ignore("not_addressed")],
    // An agent's name alone never opens a conversation: these are colleagues on a call.
    ["George, can you share your screen?", ignore("not_addressed")],
    ["George, rebase onto main", ignore("not_addressed")],
    ["George, go ahead", ignore("not_addressed")],
    ["George no", ignore("not_addressed")],
    ["Michael stop", ignore("not_addressed")],
    ["George", ignore("not_addressed")],
    ["Thanks, Michael.", ignore("not_addressed")],
    ["tell Michael to add a retry header", ignore("not_addressed")],
    ["approve George", ignore("not_addressed")],
    ["stop Emma's run", ignore("not_addressed")],
    ["what's George up to?", ignore("not_addressed")],
    ["Micheal, run the tests", ignore("not_addressed")],
    ["Bella, stop", ignore("not_addressed")],
    // The orchestrator's name, then one of our agents.
    ["Nova, tell George to stop", handle("tell George to stop", "agent")],
    ["Nova, George, stop", handle("George, stop", "agent")],
    ["Nova, tell George to rebase onto main", handle("tell George to rebase onto main", "agent")],
    ["Nova, what's Emma up to", handle("what's Emma up to", "agent")],
    ["Nova, approve George", handle("approve George", "agent")],
    // A one-letter slip in a leading name of five letters or more reaches the agent, spelled right.
    ["Nova, Micheal, run the tests", handle("Michael, run the tests", "agent")],
    ["Nova, Goerge, approve", handle("George, approve", "agent")],
    // After the orchestrator's name, the agent still needs a vocative with a pause or a verb.
    ["Nova, George stop", handle("George stop", "orchestrator")],
    ["Nova, I told George yesterday", handle("I told George yesterday", "orchestrator")],
    // The other gateway's agents are theirs.
    ["Nova, Bella, stop", ignore("peer_agent")],
    ["Nova, tell Bella to use the blue theme", ignore("peer_agent")],
    ["Nova, Heart, how's the pipeline?", ignore("peer_agent")],
    ["Nova, what's Puck up to?", ignore("peer_agent")]
  ]
  for (const [text, want] of rows) {
    it(`${JSON.stringify(text)} -> ${JSON.stringify(want)}`, () => {
      expect(decide(text)).toEqual(want)
    })
  }

  it("only the primary gateway answers for the orchestrator; the gateway that owns the agent answers for it", () => {
    expect(decide("Nova, how's everyone doing?", { primary: false })).toEqual(ignore("not_primary"))
    expect(decide("Nova", { primary: false })).toEqual(ignore("not_primary"))
    expect(decide("Nova, tell George to stop", { primary: false })).toEqual(handle("tell George to stop", "agent"))
    expect(decide("Nova, George, stop", { primary: false })).toEqual(handle("George, stop", "agent"))
    expect(decide("Nova, George stop", { primary: false })).toEqual(ignore("not_primary"))
  })

  it("two gateways never both answer one utterance", () => {
    // The other gateway owns Bella and Heart; this one owns George, Michael and Emma.
    const other = (text: string, primary: boolean) =>
      decideAddress({
        text,
        attention: "ambient",
        primary,
        agents: [],
        peerNames: AGENTS.map((a) => a.persona.name),
        orchestratorNames: ["nova"],
        recentSpoken: []
      })
    for (const text of ["Nova", "Nova, how's everyone doing?", "Nova, George, stop", "Nova, tell George to rebase onto main", "Nova, George stop", "George, stop", "Nova, Bella, stop"]) {
      for (const primary of [true, false]) {
        const ours = decide(text, { primary })
        const theirs = other(text, !primary)
        expect([ours._tag, theirs._tag], `${text} (we are ${primary ? "" : "not "}primary)`).not.toEqual(["Handle", "Handle"])
      }
    }
  })
})

describe("decideAddress: follow-ups and typed text", () => {
  it("a follow-up needs no name, but a peer's name or the orchestrator's on the other gateway still rule", () => {
    expect(decide("yes", { attention: "followUp" })).toEqual(handle("yes", "followUp"))
    expect(decide("and the logout bug too", { attention: "followUp" })).toEqual(handle("and the logout bug too", "followUp"))
    expect(decide("tell Bella to stop", { attention: "followUp" })).toEqual(ignore("peer_agent"))
    expect(decide("Nova, go quiet", { attention: "followUp", primary: false })).toEqual(ignore("not_primary"))
    expect(decide("Nova, go quiet", { attention: "followUp" })).toEqual(handle("go quiet", "orchestrator"))
    expect(decide("uh", { attention: "followUp" })).toEqual(ignore("empty"))
  })

  const followUps: ReadonlyArray<readonly [string, object]> = [
    // Addressed: a leading vocative with a pause, an addressing verb at the start, a question about it.
    ["George, rebase onto main", handle("George, rebase onto main", "agent")],
    ["George: rebase onto main", handle("George: rebase onto main", "agent")],
    ["hey George, are the tests green?", handle("George, are the tests green?", "agent")],
    ["George", handle("George", "agent")],
    ["tell Michael to add a retry header", handle("tell Michael to add a retry header", "agent")],
    ["ask Michael whether the retries work", handle("ask Michael whether the retries work", "agent")],
    ["approve George", handle("approve George", "agent")],
    ["stop Emma's run", handle("stop Emma's run", "agent")],
    ["what's George up to?", handle("what's George up to?", "agent")],
    ["how's Michael doing", handle("how's Michael doing", "agent")],
    ["Micheal, run the tests", handle("Michael, run the tests", "agent")],
    // Not addressed: no pause after the name, or the name at the end. Still a follow-up.
    ["George rebase onto main", handle("George rebase onto main", "followUp")],
    ["Michael stop", handle("Michael stop", "followUp")],
    ["George no", handle("George no", "followUp")],
    ["can you check the webhook logs, Michael?", handle("can you check the webhook logs, Michael?", "followUp")],
    ["Thanks, Michael.", handle("Thanks, Michael.", "followUp")],
    ["yes, George", handle("yes, George", "followUp")],
    // The other gateway's agents, by the same forms.
    ["Bella, stop", ignore("peer_agent")],
    ["Heart, how's the pipeline?", ignore("peer_agent")],
    ["Bella stop", handle("Bella stop", "followUp")]
  ]
  for (const [text, want] of followUps) {
    it(`follow-up ${JSON.stringify(text)} -> ${JSON.stringify(want)}`, () => {
      expect(decide(text, { attention: "followUp" })).toEqual(want)
    })
  }

  it("typed text is always handled", () => {
    expect(decide("what is the weather like", { attention: "direct" })).toEqual(handle("what is the weather like", "direct"))
    expect(decide("ok", { attention: "direct" })).toEqual(handle("ok", "direct"))
    expect(decide("Nova, status", { attention: "direct", primary: false })).toEqual(handle("status", "direct"))
    expect(decide("George, rebase onto main", { attention: "direct" })).toEqual(handle("George, rebase onto main", "agent"))
    // A name without a pause does not address the agent here either; the router's typed grammar
    // still reads it.
    expect(decide("George rebase onto main", { attention: "direct" })).toEqual(handle("George rebase onto main", "direct"))
  })
})

describe("decideAddress: the gateway's own voice coming back", () => {
  const announcement = "George here. Tests pass and the pull request is up."
  const approval = "George needs your approval to run a shell command. Say George, approve, or George, decline."

  it("an utterance that is mostly what was just said is an echo", () => {
    expect(decide("Tests pass and the pull request is up", { recentSpoken: [announcement] })).toEqual(ignore("echo"))
    expect(decide("George here, tests pass and the pull request is up", { recentSpoken: [announcement] })).toEqual(ignore("echo"))
    expect(decide("tests pass and the pull request", { attention: "followUp", recentSpoken: [announcement] }))
      .toEqual(ignore("echo"))
    expect(decide("needs your approval to run a shell command", { attention: "followUp", recentSpoken: [approval] }))
      .toEqual(ignore("echo"))
  })

  it("short real commands are never swallowed because the announcement suggested them", () => {
    expect(decide("Nova, George, approve", { recentSpoken: [approval] })).toEqual(handle("George, approve", "agent"))
    expect(decide("approve", { attention: "followUp", recentSpoken: [approval] })).toEqual(handle("approve", "followUp"))
    expect(decide("George, decline", { attention: "followUp", recentSpoken: [approval] }))
      .toEqual(handle("George, decline", "agent"))
    expect(decide("George, approve the shell command please", { attention: "followUp", recentSpoken: [approval] }))
      .toEqual(handle("George, approve the shell command please", "agent"))
  })

  it("a command that opens with an addressing verb is not an echo of the line that mentioned the agent", () => {
    const needs = "George needs your approval to run a shell command."
    expect(decide("tell George to run a command", { attention: "followUp", recentSpoken: [needs] }))
      .toEqual(handle("tell George to run a command", "agent"))
    expect(decide("approve George's shell command", { attention: "followUp", recentSpoken: [needs] }))
      .toEqual(handle("approve George's shell command", "agent"))
    expect(decide("Nova, tell George to run a shell command", { recentSpoken: [needs] }))
      .toEqual(handle("tell George to run a shell command", "agent"))
    // A near-verbatim copy is still the speaker.
    expect(decide("George needs your approval to run a shell command", { attention: "followUp", recentSpoken: [needs] }))
      .toEqual(ignore("echo"))
  })

  it("any run of the words of a line still playing when the capture opened is the speaker, however short", () => {
    const howTo = "George needs your approval. Say George, approve, or George, decline."
    expect(decide("George, approve.", { attention: "followUp", playingAtOpen: [howTo] })).toEqual(ignore("echo"))
    expect(decide("George, decline", { attention: "followUp", playingAtOpen: [howTo] })).toEqual(ignore("echo"))
    expect(decide("decline", { attention: "followUp", playingAtOpen: [howTo] })).toEqual(ignore("echo"))
    expect(decide("approve, or George", { attention: "followUp", playingAtOpen: [howTo] })).toEqual(ignore("echo"))
    // Not a contiguous run of it: the user's own words.
    expect(decide("George, approve it", { attention: "followUp", playingAtOpen: [howTo] }))
      .toEqual(handle("George, approve it", "agent"))
    expect(decide("decline George", { attention: "followUp", playingAtOpen: [howTo] }))
      .toEqual(handle("decline George", "agent"))
    // After the line ended (not playing at open), repeating the instructed phrase works.
    expect(decide("George, approve.", { attention: "followUp", recentSpoken: [howTo] }))
      .toEqual(handle("George, approve.", "agent"))
    // Typed text is never an echo.
    expect(decide("George, approve.", { attention: "direct", playingAtOpen: [howTo] }))
      .toEqual(handle("George, approve.", "agent"))
  })

  it("typed text is never an echo, and nothing spoken long ago counts", () => {
    expect(decide("Tests pass and the pull request is up", { attention: "direct", recentSpoken: [announcement] }))
      .toEqual(handle("Tests pass and the pull request is up", "direct"))
    expect(decide("Tests pass and the pull request is up", { attention: "followUp" }))
      .toEqual(handle("Tests pass and the pull request is up", "followUp"))
  })
})

describe("persona pools", () => {
  it("are disjoint, keep the demo rosters' names, and no two names (or the orchestrator's) are a letter apart", () => {
    const work = WORK.map((p) => p.name.toLowerCase())
    const personal = PERSONAL.map((p) => p.name.toLowerCase())
    expect(work.filter((n) => personal.includes(n))).toEqual([])
    expect(work).toEqual(expect.arrayContaining(["michael", "emma", "george"]))
    expect(personal).toEqual(expect.arrayContaining(["heart", "bella", "puck"]))
    const all = [...work, ...personal, "nova"]
    for (const [i, a] of all.entries()) {
      for (const b of all.slice(i + 1)) expect(editDistance(a, b, 1), `${a} / ${b}`).toBeGreaterThan(1)
    }
  })

  it("a thread stored under the other pool's name gets a name from this pool and is reported as renamed", () => {
    const out = assignPersonas({
      threadIds: ["t1", "t2"],
      existing: [
        { threadId: "t1", personaId: "heart", assignedAtMs: 1, lastSeenAtMs: 1 },
        { threadId: "t2", personaId: "george", assignedAtMs: 1, lastSeenAtMs: 1 }
      ],
      pool: WORK,
      nowMs: 10
    })
    expect(WORK.map((p) => p.id)).toContain(out.personas.get("t1")!.id)
    expect(out.personas.get("t2")!.id).toBe("george")
    expect(out.renamed).toEqual(["t1"])
  })
})
