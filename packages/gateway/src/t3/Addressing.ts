import type { Agent, Attention } from "@swa/protocol"
import { COMMON_WORD_NAMES, normalizeWords, parseCommand, parseOrchestratorIntent } from "./VoiceCommands.ts"

/**
 * Was this utterance meant for the agents, and for this gateway?
 *
 * The app is always listening, so most of what it hears is not for the agents: the user thinking
 * aloud, a video call, someone else in the room, even the agents' own voices coming back through
 * the speaker. The app sends every utterance to every gateway; each gateway transcribes it and
 * asks this one question before it does anything. An utterance that is left alone is never
 * shown, logged or answered.
 *
 * Said out of the blue (`ambient`), only an utterance that starts with the orchestrator's name is
 * for the agents: the agents have ordinary first names, and a colleague on a call saying "George,
 * go ahead" must never approve anything. After the orchestrator's name, or in a follow-up, an
 * agent is addressed only by a leading vocative with a pause ("George, ...", "George" alone), an
 * addressing verb at the start ("tell George ...", "approve George", "stop George's run"), or a
 * question about it ("what's George up to"). A name anywhere else ("I told George yesterday",
 * "thanks, George") addresses nobody. When unsure, the gateway leaves the words alone.
 */
export interface AddressInput {
  /** The transcript. */
  readonly text: string
  /** How sure the app is that this is meant for the agents; absent from older apps (`direct`). */
  readonly attention: Attention
  /** Whether this gateway answers for the orchestrator (with two gateways, only one does). */
  readonly primary: boolean
  /** This gateway's agents. */
  readonly agents: ReadonlyArray<Agent>
  /** Names of the agents on the app's other gateway: theirs to answer, not ours. */
  readonly peerNames: ReadonlyArray<string>
  /** The orchestrator's name and the other ways speech-to-text spells it, lower case. */
  readonly orchestratorNames: ReadonlyArray<string>
  /** What this gateway said aloud in the last few seconds, newest last. */
  readonly recentSpoken: ReadonlyArray<string>
  /**
   * The lines this gateway was still playing when the capture opened. Any run of their words is
   * the speaker leaking into the mic, however short ("George, approve." out of "Say George,
   * approve, or George, decline.").
   */
  readonly playingAtOpen?: ReadonlyArray<string> | undefined
}

export type IgnoreReason = "empty" | "not_addressed" | "peer_agent" | "not_primary" | "echo"

export type AddressDecision =
  | {
    readonly _tag: "Handle"
    /**
     * The words to route: the transcript without leading fillers or the orchestrator's name. An
     * agent's name stays (the router needs it), spelled the way the agent is named.
     */
    readonly text: string
    /**
     * Why it is ours: `agent` names one of our agents, `orchestrator` names the orchestrator,
     * `followUp` and `direct` are the app's own judgement.
     */
    readonly via: "agent" | "orchestrator" | "followUp" | "direct"
  }
  | { readonly _tag: "Ignore"; readonly reason: IgnoreReason }

interface Word {
  readonly w: string
  readonly start: number
  readonly end: number
}

const wordsOf = (text: string): Array<Word> =>
  [...text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}'’]*/gu)].map((m) => ({
    w: m[0].toLowerCase().replace(/’/g, "'").replace(/'+$/, ""),
    start: m.index,
    end: m.index + m[0].length
  }))

/** Words said before the real start of an utterance ("hey Nova", "okay so George, ..."). */
const LEADING_FILLERS: ReadonlySet<string> = new Set(["hey", "ok", "okay", "so", "um", "uh", "yo", "hi", "alright", "hello", "erm", "hmm"])

/** Verbs that address the agent named right after them ("tell George", "approve Bella's ..."). */
const ADDRESSING_VERBS: ReadonlySet<string> = new Set([
  "tell", "ask", "have", "message", "let", "approve", "accept", "allow", "decline", "deny", "reject", "stop",
  "interrupt", "cancel", "halt", "abort"
])

/** Words after a vocative name that make it a command ("George, approve", "Nova, stop"): the echo guard's test. */
const COMMAND_WORDS: ReadonlySet<string> = new Set([
  ...ADDRESSING_VERBS, "yes", "no", "yeah", "nope", "don't", "go", "do", "start", "run", "rebase", "merge", "push",
  "commit", "fix", "add", "remove", "update", "check", "open", "close", "deploy", "revert", "retry", "try", "use",
  "make", "write", "delete", "continue", "keep", "skip", "mute", "hold", "resume"
])

/**
 * Edit distance counting a swap of two neighbouring letters as one edit ("Micheal" is one from
 * "Michael"), giving up (returning `max + 1`) once it is certainly above `max`.
 */
export const editDistance = (a: string, b: string, max = 2): number => {
  if (Math.abs(a.length - b.length) > max) return max + 1
  const d: Array<Array<number>> = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)))
  for (let i = 1; i <= a.length; i++) {
    let rowMin = Infinity
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let v = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2]![j - 2]! + 1)
      d[i]![j] = v
      rowMin = Math.min(rowMin, v)
    }
    if (rowMin > max) return max + 1
  }
  return d[a.length]![b.length]!
}

/** Is there a pause right after this word ("George, ...", "George: ...", "George?")? */
const pauseAfter = (text: string, word: Word) => /^\s*[,:;!?.—–]/.test(text.slice(word.end))

/**
 * Does `text` address `name` (lower case): as a vocative at the start with a pause after it
 * ("George, ...", "George: ...", "George" alone), after an addressing verb at the start ("tell
 * George", "approve George's request"), or as a question about it ("what's George up to")?
 * "George stop" (no pause) and "..., George?" (at the end) do not.
 */
const addressesName = (text: string, words: ReadonlyArray<Word>, name: string): boolean => {
  const first = words[0]
  if (!first) return false
  if (first.w === name && (words.length === 1 || pauseAfter(text, first))) return true
  if (ADDRESSING_VERBS.has(first.w) && (words[1]?.w === name || words[1]?.w === `${name}'s`)) return true
  return parseOrchestratorIntent(text, [name])?._tag === "AboutAgent"
}

/** Our agents the text addresses: by the forms above, or by an explicit command (mic grammar) for one of them. */
const addressedAgents = (text: string, agents: ReadonlyArray<Agent>): ReadonlyArray<Agent> => {
  const words = wordsOf(text)
  const command = parseCommand(text, agents, null, { strict: true })
  return agents.filter((a) => {
    if (command && command._tag !== "Start" && command.target.id === a.id) return true
    return addressesName(text, words, a.persona.name.toLowerCase())
  })
}

const addressedPeers = (text: string, peerNames: ReadonlyArray<string>): boolean => {
  const words = wordsOf(text)
  return peerNames.some((p) => addressesName(text, words, p.toLowerCase()))
}

/**
 * The text with its first word replaced by the one name (five letters or more, not an everyday
 * word) it is a letter away from: "Micheal, run the tests" becomes "Michael, run the tests".
 * Only the leading word is ever corrected; a word that is already a known name is left alone.
 */
const correctLeadingName = (
  text: string,
  names: ReadonlyArray<string>,
  known: ReadonlySet<string>
): string | null => {
  const first = wordsOf(text)[0]
  if (!first || known.has(first.w) || first.w.length < 4) return null
  const close = names.filter((n) => {
    const lower = n.toLowerCase()
    return lower.length >= 5 && !COMMON_WORD_NAMES.has(lower) && editDistance(first.w, lower, 1) === 1
  })
  if (close.length !== 1) return null
  return `${text.slice(0, first.start)}${close[0]}${text.slice(first.end)}`
}

/** An echo has at least this many words, most of them in what was just said aloud. */
const ECHO_MIN_WORDS = 4
const ECHO_OVERLAP = 0.75
/** A named command is an echo only when nearly every word of it was just said, in order. */
const ECHO_NEAR_VERBATIM = 0.9

/** The length of the longest in-order (not necessarily adjacent) run of `a` inside `b`. */
const inOrderOverlap = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): number => {
  const prev = new Array<number>(b.length + 1).fill(0)
  for (let i = 1; i <= a.length; i++) {
    let diag = 0
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]!
      prev[j] = a[i - 1] === b[j - 1] ? diag + 1 : Math.max(prev[j]!, prev[j - 1]!)
      diag = up
    }
  }
  return prev[b.length]!
}

/**
 * Is the utterance this gateway's own speech coming back through the mic? Most of its words
 * (at least four of them) must appear, in order, in something said in the last few seconds. An
 * utterance that opens with a command for someone ("George, approve the migration", "tell George
 * to run it") counts only when it is a near-verbatim copy of what was said, so a short real
 * command is never swallowed just because the announcement suggested it.
 */
const isEcho = (text: string, recentSpoken: ReadonlyArray<string>, vocativeCommand: boolean): boolean => {
  const said = normalizeWords(text).split(" ").filter(Boolean)
  if (said.length < ECHO_MIN_WORDS) return false
  return recentSpoken.some((spoken) => {
    const heard = normalizeWords(spoken).split(" ").filter(Boolean)
    const overlap = inOrderOverlap(said, heard) / said.length
    if (vocativeCommand) {
      return ` ${heard.join(" ")} `.includes(` ${said.join(" ")} `) || (said.length >= 6 && overlap >= ECHO_NEAR_VERBATIM)
    }
    return overlap >= ECHO_OVERLAP
  })
}

/** Strips leading fillers and then a vocative orchestrator name, reporting whether it was there. */
const stripLeading = (
  text: string,
  orchestratorNames: ReadonlyArray<string>,
  known: ReadonlySet<string>
): { readonly rest: string; readonly orchestrator: boolean } => {
  const words = wordsOf(text)
  let i = 0
  while (i < words.length && LEADING_FILLERS.has(words[i]!.w)) i++
  const isOrchestrator = (w: string) =>
    orchestratorNames.includes(w) ||
    (!known.has(w) && w.length >= 3 && orchestratorNames.some((n) => n.length >= 4 && editDistance(w, n, 1) === 1))
  const orchestrator = i < words.length && isOrchestrator(words[i]!.w)
  if (orchestrator) i++
  const rest = i < words.length ? text.slice(words[i]!.start).trim() : ""
  return { rest, orchestrator }
}

/**
 * Is the utterance a fragment of a line that was still playing when the capture opened? Its
 * words, all of them, are one unbroken run of that line's words. Length does not matter: the
 * speaker leaking "George, approve" out of "Say George, approve, or George, decline." is no
 * command. Lines that had already ended do not count, so repeating the phrase afterwards works.
 */
const isFragmentOfPlaying = (text: string, playing: ReadonlyArray<string>): boolean => {
  const said = normalizeWords(text)
  if (said.length === 0) return false
  return playing.some((line) => ` ${normalizeWords(line)} `.includes(` ${said} `))
}

/**
 * Does the utterance open with a command for someone: a name and then a command word ("George,
 * approve"), an addressing verb and then a name ("tell George to run it"), or a whole command?
 */
const opensWithNamedCommand = (rest: string, agents: ReadonlyArray<Agent>, known: ReadonlySet<string>, orchestrator: boolean) => {
  const words = wordsOf(rest)
  if (orchestrator && words.length > 0 && COMMAND_WORDS.has(words[0]!.w)) return true
  if (words.length < 2) return false
  const second = words[1]!.w.replace(/'s$/, "")
  if (ADDRESSING_VERBS.has(words[0]!.w) && known.has(second)) return true
  if (!known.has(words[0]!.w)) return false
  return COMMAND_WORDS.has(words[1]!.w) || parseCommand(rest, agents, null, { strict: true }) !== null
}

export const decideAddress = (input: AddressInput): AddressDecision => {
  const all = wordsOf(input.text)
  if (all.length === 0) return { _tag: "Ignore", reason: "empty" }
  const agentNames = input.agents.map((a) => a.persona.name)
  const known = new Set([...agentNames, ...input.peerNames].map((n) => n.toLowerCase()))
  const orchestratorNames = input.orchestratorNames.map((n) => n.toLowerCase())
  const { rest, orchestrator } = stripLeading(input.text, orchestratorNames, known)

  if (
    input.attention !== "direct" &&
    (isFragmentOfPlaying(input.text, input.playingAtOpen ?? []) ||
      isEcho(input.text, input.recentSpoken, opensWithNamedCommand(rest, input.agents, known, orchestrator)))
  ) {
    return { _tag: "Ignore", reason: "echo" }
  }

  if (rest.length === 0 && !orchestrator) {
    // Nothing but fillers: typed text is still what the user sent.
    return input.attention === "direct"
      ? { _tag: "Handle", text: input.text.trim(), via: "direct" }
      : { _tag: "Ignore", reason: "empty" }
  }

  // Out of the blue, only the orchestrator's name opens a conversation, whatever names follow.
  if (input.attention === "ambient" && !orchestrator) return { _tag: "Ignore", reason: "not_addressed" }

  // One of our agents (by any gateway, primary or not); else a near-miss of a name in the
  // leading position; else the other gateway's agents, which are theirs.
  if (rest.length > 0) {
    if (addressedAgents(rest, input.agents).length > 0) return { _tag: "Handle", text: rest, via: "agent" }
    const corrected = correctLeadingName(rest, agentNames, known)
    if (corrected && addressedAgents(corrected, input.agents).length > 0) {
      return { _tag: "Handle", text: corrected, via: "agent" }
    }
    if (addressedPeers(rest, input.peerNames)) return { _tag: "Ignore", reason: "peer_agent" }
    const correctedPeer = correctLeadingName(rest, input.peerNames, known)
    if (correctedPeer && addressedPeers(correctedPeer, input.peerNames)) return { _tag: "Ignore", reason: "peer_agent" }
  }

  if (input.attention === "direct") return { _tag: "Handle", text: rest, via: "direct" }
  // The orchestrator's name: only the primary gateway answers, even for a follow-up, so two
  // gateways never both answer "Nova, ...".
  if (orchestrator) return input.primary ? { _tag: "Handle", text: rest, via: "orchestrator" } : { _tag: "Ignore", reason: "not_primary" }
  return { _tag: "Handle", text: rest, via: "followUp" }
}
