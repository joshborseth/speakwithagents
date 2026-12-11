/**
 * What the user's own words explicitly ask for. Voice acts with no spoken confirmation, so every
 * consequential action (approve, decline, stop, start, send words that would interrupt a run)
 * needs a matching explicit command here, whatever the Host model said. Ordinary phrasing
 * ("Is George done?", "I don't know", "Okay stop" with nobody named) never matches.
 */
import type { Agent } from "@swa/protocol"

/** Lower case, curly quotes made straight, punctuation dropped, single spaces. */
export const normalizeWords = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const wholeWord = (needle: string, haystack: string) =>
  needle.length > 0 && new RegExp(`(?:^|[^a-z0-9'])${escapeRe(needle)}(?:$|[^a-z0-9'])`).test(haystack)

/** Persona names that are also everyday words: they only count when the user addresses them. */
export const COMMON_WORD_NAMES: ReadonlySet<string> = new Set(["heart", "puck", "river", "ruby", "grace", "lily"])

/** Is `name` addressed (not merely mentioned): "Ruby, ...", "hey Ruby", "tell Ruby", "approve Ruby". */
const isAddressed = (name: string, text: string): boolean => {
  const n = escapeRe(name)
  const raw = text.toLowerCase()
  return (
    new RegExp(`^\\s*(?:(?:hey|ok|okay|so)[,\\s]+)?${n}\\s*[,:!]`).test(raw) ||
    new RegExp(`\\b(?:tell|ask|hey|stop|approve|decline|deny|reject|accept|allow|interrupt|cancel|halt|abort)\\s+${n}\\b`).test(raw) ||
    // "..., Ruby?" : a name set off by a comma at the end.
    new RegExp(`,\\s*${n}\\s*[.!?]?\\s*$`).test(raw)
  )
}

/** A title only identifies a thread when it is specific enough: five letters or more than one word. */
const titleIsSpecific = (title: string) => {
  const t = normalizeWords(title)
  return t.length >= 5 || t.split(" ").length > 1
}

/**
 * The agent the user named: a persona name as a whole word (common-word names only when
 * addressed), else a thread title that appears whole, as whole words. Ambiguous: nobody.
 */
export const findNamedAgent = (text: string, agents: ReadonlyArray<Agent>): Agent | null => {
  const said = normalizeWords(text)
  const byName = agents.filter((a) => {
    const name = a.persona.name.toLowerCase()
    if (!wholeWord(name, said)) return false
    return !COMMON_WORD_NAMES.has(name) || isAddressed(name, text)
  })
  if (byName.length === 1) return byName[0]!
  if (byName.length > 1) return null
  const byTitle = agents.filter((a) => titleIsSpecific(a.title) && wholeWord(normalizeWords(a.title), said))
  return byTitle.length === 1 ? byTitle[0]! : null
}

const POLITE = new Set(["please", "thanks", "ok", "okay", "alright", "now", "hey", "host", "then", "just"])

const APPROVE_STRICT = new Set([
  "approve", "approve it", "approve that", "approve the request", "approve the approval", "approve this",
  "accept", "accept it", "accept that", "allow", "allow it", "allow that"
])
const APPROVE_CASUAL = new Set(["approved", "yes", "yep", "yeah", "yes do it", "go ahead", "do it", "run it", "yes go ahead"])
const DECLINE_STRICT = new Set([
  "decline", "decline it", "decline that", "decline the request", "decline this",
  "deny", "deny it", "deny that", "reject", "reject it", "reject that"
])
const DECLINE_CASUAL = new Set(["declined", "no", "nope", "don't", "do not", "don't do it", "do not do it", "no don't"])
const STOP = new Set([
  "stop", "stop it", "stop that", "stop working", "stop what you're doing", "stop everything",
  "cancel", "cancel it", "cancel that", "abort", "abort it", "halt", "interrupt", "interrupt it"
])

export type VoiceCommand =
  | { readonly _tag: "Approve" | "Decline"; readonly target: Agent | null; readonly casual: boolean }
  | { readonly _tag: "Stop"; readonly target: Agent | null }
  | { readonly _tag: "Start" }
  | { readonly _tag: "Tell"; readonly target: Agent; readonly message: string }

/** Opens with a start command ("start a new thread ...", "new thread ...", "spin up ..."). */
export const LEADING_START_RE =
  /^\s*(?:(?:please|okay|ok|hey host|host)[,\s]+)?(?:(?:start|open|create|launch)\s+(?:a\s+)?new\s+thread|new\s+thread|spin\s+up)\b/i

/**
 * Splits off an agent's name at either end of a short command ("George, approve", "approve
 * George", "approve for George", "stop it George"). Returns the remaining words and the agent.
 */
const splitName = (words: Array<string>, agents: ReadonlyArray<Agent>) => {
  const names = agents.map((a) => ({ agent: a, parts: a.persona.name.toLowerCase().split(" ") }))
  for (const { agent, parts } of names) {
    const n = parts.length
    if (words.slice(0, n).join(" ") === parts.join(" ")) return { rest: words.slice(n), agent }
    if (words.slice(-n).join(" ") === parts.join(" ")) {
      let rest = words.slice(0, -n)
      if (rest.at(-1) === "for" || rest.at(-1) === "on") rest = rest.slice(0, -1)
      return { rest, agent }
    }
  }
  return { rest: words, agent: null as Agent | null }
}

const stripPolite = (words: Array<string>) => {
  let w = [...words]
  const trim = () => {
    let changed = true
    while (changed) {
      changed = false
      if (w[0] && POLITE.has(w[0])) (w = w.slice(1)), (changed = true)
      if (w.at(-1) && POLITE.has(w.at(-1)!)) (w = w.slice(0, -1)), (changed = true)
      if (w.at(-2) === "thank" && w.at(-1) === "you") (w = w.slice(0, -2)), (changed = true)
    }
  }
  trim()
  return { trim: (next: Array<string>) => ((w = next), trim(), w), words: () => w }
}

/**
 * The explicit command in what the user said, if any. Approve, decline and stop must be the
 * whole utterance (politeness and an agent name aside). `focused` is the agent the user picked:
 * then the name may be left out and casual yes/no count for its approval.
 */
export const parseCommand = (text: string, agents: ReadonlyArray<Agent>, focused: Agent | null = null): VoiceCommand | null => {
  if (LEADING_START_RE.test(text)) return { _tag: "Start" }

  const tell = matchTell(text, agents)
  if (tell) {
    // "George, decline that" / "tell George to stop": a command addressed by name.
    const inner = parseCommand(tell.message, [tell.target], tell.target)
    if (inner && (inner._tag === "Approve" || inner._tag === "Decline" || inner._tag === "Stop")) return inner
    return tell
  }

  const w = stripPolite(normalizeWords(text).split(" ").filter(Boolean))
  const { rest, agent } = splitName(w.words(), agents)
  const core = w.trim(rest).join(" ")
  if (agent && focused && agent.id !== focused.id) return null
  const target = agent ?? focused

  if (STOP.has(core)) return { _tag: "Stop", target }
  const casualOk = focused !== null
  if (APPROVE_STRICT.has(core) || (casualOk && APPROVE_CASUAL.has(core))) {
    return { _tag: "Approve", target, casual: !APPROVE_STRICT.has(core) }
  }
  if (DECLINE_STRICT.has(core) || (casualOk && DECLINE_CASUAL.has(core))) {
    return { _tag: "Decline", target, casual: !DECLINE_STRICT.has(core) }
  }
  return null
}

/** "tell George to ...", "ask George to ...", "George, ..." : words addressed to an agent. */
const matchTell = (text: string, agents: ReadonlyArray<Agent>): Extract<VoiceCommand, { _tag: "Tell" }> | null => {
  for (const agent of agents) {
    const n = escapeRe(agent.persona.name)
    const tellRe = new RegExp(`^\\s*(?:(?:please|ok|okay|hey)[,\\s]+)?(?:tell|ask)\\s+${n}\\b(?:\\s+(?:to|that))?[,:]?\\s+(.+)$`, "is")
    const addressRe = new RegExp(`^\\s*(?:hey\\s+)?${n}\\s*[,:]\\s*(.+)$`, "is")
    const m = text.match(tellRe) ?? text.match(addressRe)
    const message = m?.[1]?.trim()
    if (message && normalizeWords(message).length > 0) return { _tag: "Tell", target: agent, message }
  }
  return null
}

/** A question rather than an instruction or an answer. */
export const isQuestion = (text: string): boolean =>
  /\?\s*$/.test(text.trim()) ||
  /^(?:what|what's|whats|why|how|when|where|who|which|is|are|was|were|can|could|does|did|will|would|should|has|have)\b/.test(
    normalizeWords(text)
  )

/** Words that ask for some action but name nobody we can act on (so we ask who it was for). */
export const soundsLikeCommand = (text: string): boolean =>
  /\b(?:approve|accept|allow|decline|deny|reject|stop|cancel|abort|halt|interrupt)\b/i.test(text)
