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

const REQUEST_NOUNS = ["request", "approval", "permission"]
const APPROVE_STRICT = new Set([
  "approve", "approve it", "approve that", "approve this", ...REQUEST_NOUNS.map((n) => `approve the ${n}`),
  "accept", "accept it", "accept that", "accept the request", "allow", "allow it", "allow that"
])
const APPROVE_CASUAL = new Set(["approved", "yes", "yep", "yeah", "yes do it", "go ahead", "do it", "run it", "yes go ahead"])
const DECLINE_STRICT = new Set([
  "decline", "decline it", "decline that", "decline this", ...REQUEST_NOUNS.map((n) => `decline the ${n}`),
  "deny", "deny it", "deny that", ...REQUEST_NOUNS.map((n) => `deny the ${n}`),
  "reject", "reject it", "reject that", ...REQUEST_NOUNS.map((n) => `reject the ${n}`)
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

/**
 * A question rather than an instruction: it ends with a question mark, or opens like one
 * ("should I...", "is...", "can you..."). A question never approves, declines, stops, starts or
 * answers anything.
 */
export const isQuestion = (text: string): boolean => {
  if (/\?\s*["')\]]*\s*$/.test(text.trim())) return true
  const w = normalizeWords(text).replace(/^(?:(?:ok|okay|so|and|but|hey|um|uh|well)\s+)+/, "")
  return /^(?:what|what's|whats|why|how|how's|when|where|who|who's|which|is|isn't|are|aren't|was|were|can|could|does|doesn't|did|didn't|will|would|should|shall|may|might|do|has|hasn't)\b/.test(w) ||
    /^have (?:you|we|i|they|he|she|it|any|all|everyone|anybody|they)\b/.test(w)
}

const START_VERB = String.raw`(?:start|open|create|launch|kick\s+off|spin\s+up|begin|make)`
const START_OBJECT = String.raw`(?:a\s+|an\s+|another\s+)?(?:new\s+|fresh\s+|separate\s+)?(?:thread|agent|session|chat|conversation)`
/** The start command itself, at the very beginning (politeness aside). */
export const LEADING_START_RE = new RegExp(
  String.raw`^\s*(?:(?:please|okay|ok|alright|hey host|host|now)[,\s]+)*${START_VERB}\s+${START_OBJECT}\b`,
  "i"
)

/**
 * A real start command: an imperative verb and a thread object at the start ("start a new
 * thread to...", "spin up an agent for..."), followed by what it is for, not a question and not
 * taken back ("New thread? No, keep going", "Spin up is really slow, why?" do not count).
 */
export const isStartCommand = (text: string): boolean => {
  const m = text.match(LEADING_START_RE)
  if (!m) return false
  if (isQuestion(text)) return false
  const rest = normalizeWords(text.slice(m[0].length))
  if (rest.split(" ").filter(Boolean).length === 0) return false
  // "start a new thread? no", "start a new thread, actually don't"
  return !/^(?:no|not|never|nope|actually|wait|don't|do not|cancel|scratch that|never mind|nevermind)\b/.test(rest) &&
    !/\b(?:don't|do not|never mind|nevermind|not yet|scratch that)\s*$/.test(rest)
}

const NAME_END_LINKERS = new Set(["for", "on", "from", "by", "to"])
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
      // "approve it for George", "approve the request from George"
      if (rest.length > 1 && NAME_END_LINKERS.has(rest.at(-1)!)) rest = rest.slice(0, -1)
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
 * whole utterance (politeness and an agent name aside: "approve George", "approve George's
 * request", "approve the request from George"). `focused` is the agent the user picked: then
 * the name may be left out and casual yes/no count for it. A name of another agent targets that
 * agent. A question is never a command (it may still be words addressed to an agent).
 */
export const parseCommand = (text: string, agents: ReadonlyArray<Agent>, focused: Agent | null = null): VoiceCommand | null => {
  if (isStartCommand(text)) return { _tag: "Start" }
  const question = isQuestion(text)

  const tell = matchTell(text, agents)
  if (tell) {
    if (question) return tell
    // "George, decline that" / "tell George to stop": a command addressed by name.
    const inner = parseCommand(tell.message, [tell.target], tell.target)
    if (inner && (inner._tag === "Approve" || inner._tag === "Decline" || inner._tag === "Stop")) return inner
    return tell
  }
  if (question) return null

  let words = normalizeWords(text).split(" ").filter(Boolean)
  // "approve George's request": the possessive names the agent.
  let possessor: Agent | null = null
  const possessive = agents.filter((a) => words.includes(`${a.persona.name.toLowerCase()}'s`))
  if (possessive.length > 1) return null
  if (possessive.length === 1) {
    possessor = possessive[0]!
    const token = `${possessor.persona.name.toLowerCase()}'s`
    words = words.map((x) => (x === token ? "the" : x))
  }
  const w = stripPolite(words)
  const { rest, agent: split } = possessor ? { rest: w.words(), agent: null } : splitName(w.words(), agents)
  const core = w.trim(rest).join(" ")
  const agent = possessor ?? split
  const target = agent ?? focused
  const casualOk = focused !== null && target?.id === focused.id

  if (STOP.has(core)) return { _tag: "Stop", target }
  if (APPROVE_STRICT.has(core) || (casualOk && APPROVE_CASUAL.has(core))) {
    return { _tag: "Approve", target, casual: !APPROVE_STRICT.has(core) }
  }
  if (DECLINE_STRICT.has(core) || (casualOk && DECLINE_CASUAL.has(core))) {
    return { _tag: "Decline", target, casual: !DECLINE_STRICT.has(core) }
  }
  return null
}

/** How the user can refer to an agent when addressing it: its name, or its specific title. */
const addressForms = (agent: Agent): Array<string> => {
  const forms = [escapeRe(agent.persona.name)]
  if (titleIsSpecific(agent.title)) {
    const title = normalizeWords(agent.title).split(" ").map(escapeRe).join("\\s+")
    forms.push(`(?:the\\s+)?${title}(?:\\s+(?:thread|agent))?`)
  }
  return forms
}

/**
 * Words addressed to one agent: "tell/ask/have/message George (to/that) ...", "let George know
 * ...", "George, ...", "hey George: ...", or the same with its thread title ("tell the billing
 * webhook fix to ..."). Two agents addressed at once, or none: no match.
 */
const matchTell = (text: string, agents: ReadonlyArray<Agent>): Extract<VoiceCommand, { _tag: "Tell" }> | null => {
  const found: Array<Extract<VoiceCommand, { _tag: "Tell" }>> = []
  for (const agent of agents) {
    for (const addr of addressForms(agent)) {
      const tellRe = new RegExp(
        `^\\s*(?:(?:please|ok|okay|hey|so|alright|now)[,\\s]+)*(?:tell|ask|have|message|let)\\s+${addr}\\b(?:\\s+know)?(?:\\s+(?:to|that))?[,:]?\\s+(.+)$`,
        "is"
      )
      const addressRe = new RegExp(`^\\s*(?:(?:hey|ok|okay|so|alright)[,\\s]+)*${addr}\\s*[,:]\\s*(.+)$`, "is")
      const m = text.match(tellRe) ?? text.match(addressRe)
      const message = m?.[1]?.trim()
      if (!message || normalizeWords(message).length === 0) continue
      // "tell Michael and Emma to stop": two agents at once is nobody in particular.
      if (/^(?:and|or|&|plus|as well as)\b/i.test(message)) return null
      if (!found.some((f) => f.target.id === agent.id)) found.push({ _tag: "Tell", target: agent, message })
      break
    }
  }
  return found.length === 1 ? found[0]! : null
}

/** Words that ask for some action but name nobody we can act on (so we ask who it was for). */
export const soundsLikeCommand = (text: string): boolean =>
  /\b(?:approve|accept|allow|decline|deny|reject|stop|cancel|abort|halt|interrupt)\b/i.test(text)
