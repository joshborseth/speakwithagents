/**
 * What the user's own words explicitly ask for. Voice acts with no spoken confirmation, so every
 * consequential action (approve, decline, stop, start, send words that would interrupt a run)
 * comes from here and only from here: a small closed grammar that must consume the WHOLE
 * utterance (fillers and politeness aside). The Host model never originates an action.
 *
 *   APPROVE / DECLINE  "approve George", "George, approve that", "approve George's migration",
 *                      "approve the request from George", "George, yes", "George, don't"
 *   STOP               "stop Michael", "Michael, stop", "stop Michael's run", "tell Michael to stop"
 *   TELL               "tell/ask/have/message/let Michael (to|that) ...", "Michael, ..."
 *   START              "start a new thread (in <project>) (to|for|about|called ... <task>)"
 *
 * Typed text (`strict: false`) also accepts a name with no pause after it ("Michael stop",
 * "Michael add a retry header" for a name that is not an everyday word) and a name at the end
 * ("go ahead, George"). Words from the always-on mic (`strict: true`) do not: there a name only
 * addresses an agent as a leading vocative with a pause or right after an addressing verb, so a
 * colleague saying "George go ahead" or "yes George" on a call acts on nothing.
 *
 * Anything else (a question, a negation, a condition or hedge, past or future tense, reported
 * speech, a self-correction, a second command) does not parse, so nothing happens.
 */
import type { Agent, Presence } from "@swa/protocol"

/**
 * Contractions as speech-to-text often writes them, without the apostrophe ("dont", "cant"):
 * read exactly like the apostrophe form, so a negation is always seen as one.
 */
const CONTRACTIONS: Readonly<Record<string, string>> = {
  dont: "don't", doesnt: "doesn't", didnt: "didn't", wont: "won't", cant: "can't", cannot: "can't",
  shouldnt: "shouldn't", wouldnt: "wouldn't", couldnt: "couldn't", isnt: "isn't", arent: "aren't",
  wasnt: "wasn't", werent: "weren't", havent: "haven't", hasnt: "hasn't", hadnt: "hadn't", mustnt: "mustn't",
  neednt: "needn't", aint: "ain't", im: "i'm", ive: "i've", youre: "you're", thats: "that's", whats: "what's",
  hows: "how's", whos: "who's", wheres: "where's"
}
/** One word: lower case, straight apostrophe, the apostrophe form of a contraction. */
const canonicalWord = (word: string): string => {
  const w = word.toLowerCase().replace(/[’‘]/g, "'")
  return CONTRACTIONS[w] ?? w
}

/** Lower case, curly quotes made straight, contractions spelled out, punctuation dropped, single spaces. */
export const normalizeWords = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^a-z0-9' ]+/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map(canonicalWord)
    .join(" ")

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const wholeWord = (needle: string, haystack: string) =>
  needle.length > 0 && new RegExp(`(?:^|[^a-z0-9'])${escapeRe(needle)}(?:$|[^a-z0-9'])`).test(haystack)

/** Persona names that are also everyday words: they only count when the user addresses them. */
export const COMMON_WORD_NAMES: ReadonlySet<string> = new Set(["heart", "puck", "river", "ruby", "grace", "lily"])

const isCommonName = (agent: Agent) => COMMON_WORD_NAMES.has(agent.persona.name.toLowerCase())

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
 * The agent the user mentioned (for spoken replies about it, never for acting): a persona name as
 * a whole word (common-word names only when addressed), else a thread title that appears whole,
 * as whole words. Ambiguous: nobody.
 */
export const findNamedAgent = (text: string, agents: ReadonlyArray<Agent>): Agent | null => {
  const said = normalizeWords(text)
  const byName = agents.filter((a) => {
    const name = a.persona.name.toLowerCase()
    if (!wholeWord(name, said) && !said.split(" ").includes(`${name}'s`)) return false
    return !COMMON_WORD_NAMES.has(name) || isAddressed(name, text)
  })
  if (byName.length === 1) return byName[0]!
  if (byName.length > 1) return null
  const byTitle = agents.filter((a) => titleIsSpecific(a.title) && wholeWord(normalizeWords(a.title), said))
  return byTitle.length === 1 ? byTitle[0]! : null
}

// ---------------------------------------------------------------------------------------------
// Questions
// ---------------------------------------------------------------------------------------------

const QUESTION_OPENER = new RegExp(
  String.raw`^(?:what|what's|whats|why|how|how's|when|where|who|who's|which|is|isn't|are|aren't|was|wasn't|were|can|can't|could|couldn't|does|doesn't|did|didn't|will|won't|would|wouldn't|should|shouldn't|shall|may|might|has|hasn't)\b` +
    // "do you think", but not "do it" or "do not do it"
    String.raw`|^(?:do|don't) (?:you|we|i|they|he|she)\b` +
    String.raw`|^have (?:you|we|i|they|he|she|it|any|all|everyone|anybody)\b`
)

/**
 * A question rather than an instruction: it ends with a question mark, or (speech-to-text often
 * drops the mark) opens like one ("should I...", "is...", "what did..."). "do it" and "do not do
 * it" are not questions. A question never approves, declines, stops, starts or answers anything.
 */
export const isQuestion = (text: string): boolean => {
  if (/\?\s*["')\]]*\s*$/.test(text.trim())) return true
  const w = normalizeWords(text).replace(/^(?:(?:ok|okay|so|and|but|hey|um|uh|well|yeah|alright)\s+)+/, "")
  return QUESTION_OPENER.test(w)
}

// ---------------------------------------------------------------------------------------------
// Tokens and fillers
// ---------------------------------------------------------------------------------------------

interface Tok {
  /** Lower-case word, or "," for any pause punctuation. */
  readonly w: string
  readonly start: number
  readonly end: number
}

const tokenize = (text: string): Array<Tok> => {
  const out: Array<Tok> = []
  for (const m of text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}'’-]*|[,;:.!—–]+|\s-+\s/gu)) {
    const raw = m[0]
    const start = m.index
    if (!/[\p{L}\p{N}]/u.test(raw)) {
      if (out.length > 0 && out.at(-1)!.w !== ",") out.push({ w: ",", start, end: start + raw.length })
      continue
    }
    const w = canonicalWord(raw.replace(/['’-]+$/, ""))
    out.push({ w, start, end: start + raw.length })
  }
  while (out.at(-1)?.w === ",") out.pop()
  return out
}

const LEADING_FILLERS = [
  "okay so", "ok so", "alright so", "all right so", "go ahead and", "can you", "could you", "would you", "will you",
  "um", "uh", "erm", "hmm", "so", "okay", "ok", "yeah", "well", "alright", "all right", "hey", "please", "and", "now",
  "just", "hey host", "host"
].map((f) => f.split(" ")).sort((a, b) => b.length - a.length)
const TRAILING_FILLERS = ["please", "thanks", "thank you", "now", "right now", "then", "okay", "ok"]
  .map((f) => f.split(" "))
  .sort((a, b) => b.length - a.length)

const startsWith = (toks: ReadonlyArray<Tok>, i: number, words: ReadonlyArray<string>) =>
  words.every((w, k) => toks[i + k]?.w === w)

/** Takes fillers and politeness off both ends ("um", "okay so", "please", "thank you"). */
const stripFillers = (input: ReadonlyArray<Tok>): Array<Tok> => {
  let toks = [...input]
  const words = () => toks.filter((t) => t.w !== ",").length
  let changed = true
  while (changed) {
    changed = false
    while (toks[0]?.w === ",") toks = toks.slice(1)
    for (const f of LEADING_FILLERS) {
      // Keep at least one word: "okay" alone or "yeah" alone is what was said.
      if (startsWith(toks, 0, f) && words() > f.length) {
        toks = toks.slice(f.length)
        changed = true
        break
      }
    }
    while (toks.at(-1)?.w === ",") toks = toks.slice(0, -1)
    for (const f of TRAILING_FILLERS) {
      if (toks.length > f.length && startsWith(toks, toks.length - f.length, f) && words() > f.length) {
        toks = toks.slice(0, -f.length)
        changed = true
        break
      }
    }
  }
  while (toks[0]?.w === ",") toks = toks.slice(1)
  while (toks.at(-1)?.w === ",") toks = toks.slice(0, -1)
  return toks
}

// ---------------------------------------------------------------------------------------------
// Grammar combinators: each yields every way it can match from position i.
// ---------------------------------------------------------------------------------------------

interface Caps {
  readonly target?: Agent
  readonly rest?: readonly [number, number]
  readonly project?: readonly [number, number]
  readonly casual?: readonly [number, number]
  readonly bareComma?: boolean
}
interface Ctx {
  readonly toks: ReadonlyArray<Tok>
  readonly agents: ReadonlyArray<Agent>
}
type P = (ctx: Ctx, i: number, caps: Caps) => Iterable<readonly [number, Caps]>

/** One of the phrases; a pause inside a phrase is allowed ("yes, go ahead"). */
const lit = (...phrases: Array<string>): P => {
  const alts = phrases.map((p) => p.split(" "))
  return function*(ctx, i, caps) {
    for (const words of alts) {
      let at = i
      let ok = true
      for (const [k, w] of words.entries()) {
        if (k > 0 && ctx.toks[at]?.w === ",") at++
        if (ctx.toks[at]?.w !== w) {
          ok = false
          break
        }
        at++
      }
      if (ok) yield [at, caps]
    }
  }
}
const seq = (...ps: Array<P>): P =>
  function*(ctx, i, caps) {
    const go = function*(k: number, at: number, c: Caps): Iterable<readonly [number, Caps]> {
      if (k === ps.length) {
        yield [at, c]
        return
      }
      for (const [next, c2] of ps[k]!(ctx, at, c)) yield* go(k + 1, next, c2)
    }
    yield* go(0, i, caps)
  }
const alt = (...ps: Array<P>): P =>
  function*(ctx, i, caps) {
    for (const p of ps) yield* p(ctx, i, caps)
  }
const opt = (p: P): P =>
  function*(ctx, i, caps) {
    yield* p(ctx, i, caps)
    yield [i, caps]
  }
const empty: P = function*(_ctx, i, caps) {
  yield [i, caps]
}
/** A pause the user may or may not have made (speech-to-text drops most commas). */
const comma = opt(lit(","))
const reqComma = lit(",")
/** Records the span `p` matched under `key`. */
const capture = (key: "rest" | "project" | "casual", p: P): P =>
  function*(ctx, i, caps) {
    for (const [j, c] of p(ctx, i, caps)) yield [j, { ...c, [key]: [i, j] as const }]
  }

/** Words that end a noun phrase: they belong to a longer sentence, not a command. */
const NOT_NP = new Set([
  "and", "or", "but", "if", "when", "once", "unless", "until", "after", "before", "not", "no", "never", "don't",
  "later", "tomorrow", "yesterday", "earlier", "maybe", "probably", "actually", "wait", "it's", "is", "was", "are",
  "were", "should", "would", "could", "might", "will", "i", "you", "we", "they", "he", "she", ","
])
/** A short noun phrase: one to `max` plain words ("request", "session token migration"). */
const np = (max: number): P =>
  function*(ctx, i, caps) {
    for (let n = 1; n <= max; n++) {
      const t = ctx.toks[i + n - 1]
      if (!t || NOT_NP.has(t.w) || ctx.agents.some((a) => a.persona.name.toLowerCase() === t.w)) return
      yield [i + n, caps]
    }
  }
/** Everything to the end of the utterance (at least one word). */
const restP: P = function*(ctx, i, caps) {
  if (ctx.toks.slice(i).some((t) => t.w !== ",")) yield [ctx.toks.length, { ...caps, rest: [i, ctx.toks.length] }]
}

type TargetForm = {
  /** Persona names that are everyday words ("Grace", "River"). */
  readonly common: boolean
  /** A thread title: "noun" needs "thread"/"agent" after it, "tell" (after a tell verb) does not. */
  readonly title: false | "noun" | "tell"
  /** "George's": the possessive form instead of the bare name. */
  readonly possessive?: boolean
}

const titleWords = (agent: Agent) => normalizeWords(agent.title).split(" ").filter(Boolean)

/** One agent, by persona name (or possessive), or by its whole specific title in the allowed form. */
const target = (form: TargetForm): P =>
  function*(ctx, i, caps) {
    const t = ctx.toks[i]
    if (!t) return
    for (const agent of ctx.agents) {
      const name = agent.persona.name.toLowerCase()
      if (form.possessive ? t.w === `${name}'s` : t.w === name) {
        if (!isCommonName(agent) || form.common) yield [i + 1, { ...caps, target: agent }]
      }
      if (form.title && !form.possessive && titleIsSpecific(agent.title)) {
        const words = titleWords(agent)
        for (const lead of [0, 1]) {
          if (lead === 1 && t.w !== "the") continue
          if (!startsWith(ctx.toks, i + lead, words)) continue
          const after = i + lead + words.length
          const noun = ctx.toks[after]?.w === "thread" || ctx.toks[after]?.w === "agent"
          if (noun) yield [after + 1, { ...caps, target: agent }]
          if (form.title === "tell") yield [after, { ...caps, target: agent }]
        }
      }
    }
  }

const ANY_NAME: TargetForm = { common: true, title: "noun" }
const PLAIN_NAME: TargetForm = { common: false, title: false }
const POSSESSIVE: TargetForm = { common: false, title: false, possessive: true }

/**
 * The agent addressed at the start of an utterance: "George, ..." (any name or "the X thread, ..."
 * with the pause), or, unless `strict`, "George ..." with no pause for a name that is not an
 * everyday word.
 */
const addressed = (then: P, strict: boolean): P =>
  strict
    ? seq(target(ANY_NAME), reqComma, then)
    : alt(
      seq(target(ANY_NAME), reqComma, then),
      seq(target(PLAIN_NAME), then)
    )

const APPROVE_V = lit("approve", "accept", "allow")
const DECLINE_V = lit("decline", "deny", "reject")
const STOP_V = lit("stop", "interrupt", "cancel", "abort", "halt")
/**
 * What may be approved or declined: a pronoun, or the pending request itself ("the request",
 * "that tool call", "his migration"). "approve the invoice" is not an approval of the request.
 */
const REQUEST_NOUNS = [
  "request", "command", "change", "changes", "tool call", "action", "step", "edit", "write", "run", "plan",
  "permission", "migration", "one", "approval"
]
const OBJ = alt(
  lit("it", "that", "this", "them"),
  seq(lit("the", "that", "this", "your", "his", "her", "their"), lit(...REQUEST_NOUNS))
)
const STOP_OBJ = lit(
  "it", "that", "this", "everything", "working", "working on it", "working on that", "working on this",
  "what you're doing", "what you are doing", "the run", "your run", "the task"
)
const CASUAL_APPROVE = lit("yes", "yep", "yeah", "go ahead", "do it", "yes do it", "yes go ahead", "run it", "go for it")
const CASUAL_DECLINE = lit("no", "nope", "don't", "do not", "don't do it", "do not do it", "no don't", "don't run it")

/** Approve or decline with verb set `v` and casual words `k`. */
const decisionForms = (v: P, k: P, focused: boolean, strict: boolean): Array<P> => [
  // approve George / approve, George / approve the billing webhook fix thread
  seq(v, comma, target(ANY_NAME)),
  // approve that George / approve it, Grace
  seq(v, OBJ, target(PLAIN_NAME)),
  seq(v, OBJ, reqComma, target(ANY_NAME)),
  // George, decline / (typed) George approve that
  addressed(seq(comma, v, opt(OBJ)), strict),
  // approve George's request / approve George's session token migration
  seq(v, target(POSSESSIVE), np(3)),
  // approve the request from George / approve it for George (not with an everyday-word name)
  seq(v, OBJ, lit("for", "from", "by"), target(PLAIN_NAME)),
  // George, yes / George, don't / (typed) George go ahead
  addressed(seq(comma, capture("casual", k)), strict),
  // (typed) go ahead George / yes, George
  ...(strict ? [] : [
    seq(capture("casual", k), comma, target(PLAIN_NAME)),
    seq(capture("casual", k), reqComma, target(ANY_NAME))
  ]),
  ...(focused ? [seq(v, opt(OBJ)), capture("casual", k)] : [])
]

const stopForms = (focused: boolean, strict: boolean): Array<P> => [
  seq(STOP_V, comma, target(ANY_NAME)),
  addressed(seq(comma, STOP_V, opt(STOP_OBJ)), strict),
  seq(STOP_V, STOP_OBJ, comma, target(PLAIN_NAME)),
  seq(STOP_V, target(POSSESSIVE), np(2)),
  ...(focused ? [seq(STOP_V, opt(STOP_OBJ))] : [])
]

const TELL_V = lit("tell", "ask", "have", "message", "let")
const tellForms = (strict: boolean): Array<P> => [
  // tell Michael to ..., let Michael know ..., ask the billing webhook fix to ...
  seq(TELL_V, target({ common: true, title: "tell" }), opt(lit("know")), opt(lit("to", "that")), comma, restP),
  // Michael, ... / the login bug thread, ...
  seq(target(ANY_NAME), reqComma, restP),
  // (typed) Michael add a retry header (no pause: checked for an imperative below)
  ...(strict ? [] : [seq(capture("casual", empty), target(PLAIN_NAME), restP)])
]

const START_V = lit("start", "spin up", "create", "open", "begin", "launch", "kick off")
const TASK_LINK = ["to", "for", "about", "that", "called", "named", "titled"]
/** A project name after in/on/under: up to four words, not running into the task. */
const projectWords: P = function*(ctx, i, caps) {
  for (let n = 1; n <= 4; n++) {
    const t = ctx.toks[i + n - 1]
    if (!t || t.w === "," || TASK_LINK.includes(t.w)) return
    yield [i + n, { ...caps, project: [i, i + n] as const }]
  }
}
const startForm: P = seq(
  START_V,
  opt(lit("a", "an")),
  opt(lit("new")),
  lit("thread", "agent"),
  opt(seq(lit("in", "on", "under"), opt(lit("the")), projectWords, opt(lit("project")))),
  opt(alt(seq(comma, lit(...TASK_LINK), restP), seq(reqComma, restP)))
)

/** Every way `p` consumes all of `toks`. */
const fullMatches = (p: P, ctx: Ctx): Array<Caps> => {
  const out: Array<Caps> = []
  for (const [end, caps] of p(ctx, 0, {})) if (end === ctx.toks.length) out.push(caps)
  return out
}

// ---------------------------------------------------------------------------------------------
// Guards on free text (a message for an agent, a task for a new thread)
// ---------------------------------------------------------------------------------------------

const SELF_CORRECTION = /\b(?:no wait|wait no|actually no|actually don't|actually never ?mind|never ?mind|scratch that|forget it|forget that|hold on|i mean no)\b/
const HEDGED = /\b(?:or not|or should i|or maybe|i can't decide|not sure)\b/
const SECOND_COMMAND =
  /\b(?:and|then|also|plus)\s+(?:then\s+)?(?:tell|ask|have|message|approve|accept|allow|decline|deny|reject|stop|interrupt|cancel|start|spin up)\b/
const TRAILING_NEGATION = /(?:^|\s)(?:don't|do not|no|not yet|never|actually don't)\s*$/

/** Free text that takes itself back, hedges, or packs in a second command. */
const unsureText = (text: string, secondCommand: boolean) => {
  const w = normalizeWords(text)
  return SELF_CORRECTION.test(w) || HEDGED.test(w) || TRAILING_NEGATION.test(w) || (secondCommand && SECOND_COMMAND.test(w))
}

/** Words that cannot open an instruction ("Michael is slow", "Michael said stop"). */
const NOT_IMPERATIVE = new Set([
  "is", "was", "isn't", "wasn't", "are", "were", "be", "been", "being", "has", "had", "hasn't", "hadn't", "have",
  "does", "did", "doesn't", "didn't", "do", "will", "won't", "would", "wouldn't", "can", "can't", "could", "couldn't",
  "should", "shouldn't", "may", "might", "must", "said", "says", "told", "thinks", "thought", "seems", "seemed",
  "looks", "looked", "keeps", "kept", "wants", "wanted", "needs", "needed", "and", "or", "but", "if", "when", "too",
  "also", "again", "still", "just", "never", "always", "probably", "maybe", "already", "really", "the", "a", "an",
  "it", "that", "this", "who", "which", "what", "whose", "approved", "declined", "stopped", "finished", "done",
  "s", "'s", "got", "gets", "went", "goes", "came", "comes"
])
export const looksImperative = (word: string | undefined) =>
  word !== undefined && !NOT_IMPERATIVE.has(word) && !/(?:ed|ing)$/.test(word) && !/[^su]s$/.test(word)

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

export type VoiceCommand =
  | {
    readonly _tag: "Approve" | "Decline"
    readonly target: Agent
    /** Said with yes/no words ("George, yes"): for an agent with a question, it is the answer. */
    readonly casual: boolean
    /** The words of the decision as said ("yes", "approve that"). */
    readonly words: string
  }
  | { readonly _tag: "Stop"; readonly target: Agent }
  | {
    readonly _tag: "Start"
    /** What the new thread is for, in the user's words ("" when they did not say). */
    readonly task: string
    /** The project the user named ("in Work"), "" when none. */
    readonly project: string
  }
  | {
    readonly _tag: "Tell"
    readonly target: Agent
    readonly message: string
    /** The message is a question (for an agent waiting on the user: say what it asks instead). */
    readonly question: boolean
  }

const slice = (text: string, toks: ReadonlyArray<Tok>, span: readonly [number, number] | undefined) => {
  if (!span || span[0] >= span[1]) return ""
  const words = toks.slice(span[0], span[1]).filter((t) => t.w !== ",")
  if (words.length === 0) return ""
  const end = words.at(-1)!.end
  // Keep the closing punctuation of the last word ("... do nothing else.").
  const closing = text.slice(end).match(/^[.!?…"')\]]*/)?.[0] ?? ""
  return text.slice(words[0]!.start, end + closing.length).trim()
}

/** All distinct parses of one kind (by tag and target). One target: that command; two: ambiguous. */
const onlyOne = <A extends { readonly target: Agent }>(found: ReadonlyArray<A>): A | null | "ambiguous" => {
  const ids = new Set(found.map((f) => f.target.id))
  if (ids.size === 0) return null
  return ids.size === 1 ? found[0]! : "ambiguous"
}

export interface ParseOptions {
  /** Words from the always-on mic: only the addressing forms with a pause or a leading verb (see above). */
  readonly strict?: boolean | undefined
}

/**
 * The explicit command in what the user said, if any. The whole utterance must be the command
 * (fillers and politeness aside). `focused` is the agent the user picked: then the name may be
 * left out ("approve", "yes", "stop"). Commands naming another agent target that agent.
 */
export const parseCommand = (
  text: string,
  agents: ReadonlyArray<Agent>,
  focused: Agent | null = null,
  options: ParseOptions = {}
): VoiceCommand | null => {
  const strict = options.strict === true
  const roster = focused && !agents.some((a) => a.id === focused.id) ? [...agents, focused] : agents
  const toks = stripFillers(tokenize(text))
  if (toks.length === 0) return null
  const ctx: Ctx = { toks, agents: roster }
  const asked = text.includes("?")
  const firstWords = toks.filter((t) => t.w !== ",").map((t) => t.w).join(" ")
  const asksQuestion = asked || QUESTION_OPENER.test(firstWords)

  if (!asksQuestion) {
    // START
    const start = fullMatches(startForm, ctx)[0]
    if (start) {
      const task = slice(text, toks, start.rest)
      if (task && unsureText(task, false)) return null
      return { _tag: "Start", task, project: slice(text, toks, start.project) }
    }

    // APPROVE / DECLINE
    const withFocus = (caps: Caps) => caps.target ?? focused
    const decisions: Array<Extract<VoiceCommand, { _tag: "Approve" | "Decline" }>> = []
    for (const [tag, v, k] of [["Approve", APPROVE_V, CASUAL_APPROVE], ["Decline", DECLINE_V, CASUAL_DECLINE]] as const) {
      for (const caps of fullMatches(alt(...decisionForms(v, k, focused !== null, strict)), ctx)) {
        const t = withFocus(caps)
        if (t) decisions.push({ _tag: tag, target: t, casual: caps.casual !== undefined, words: slice(text, toks, caps.casual) || text.trim() })
      }
    }
    if (decisions.length > 0) {
      const tags = new Set(decisions.map((d) => d._tag))
      const one = onlyOne(decisions)
      return tags.size === 1 && one !== "ambiguous" ? one : null
    }

    // STOP
    const stops = fullMatches(alt(...stopForms(focused !== null, strict)), ctx)
      .map((caps) => withFocus(caps))
      .filter((t): t is Agent => t !== null)
      .map((t) => ({ _tag: "Stop" as const, target: t }))
    if (stops.length > 0) {
      const one = onlyOne(stops)
      return one === "ambiguous" ? null : one
    }
  }

  // TELL (a question to an agent is still words for it)
  const tells: Array<Extract<VoiceCommand, { _tag: "Tell" }>> = []
  for (const caps of fullMatches(alt(...tellForms(strict)), ctx)) {
    if (!caps.target || !caps.rest) continue
    const restToks = toks.slice(caps.rest[0], caps.rest[1]).filter((t) => t.w !== ",")
    // "tell Michael and Emma to stop": two agents at once is nobody in particular.
    if (["and", "or", "&", "plus"].includes(restToks[0]?.w ?? "")) return null
    // No pause after the name: only an instruction counts ("Michael add a retry header", not
    // "Michael is slow" or "Michael said stop").
    if (caps.casual !== undefined && !looksImperative(restToks[0]?.w)) continue
    const message = slice(text, toks, caps.rest)
    if (!message) continue
    tells.push({ _tag: "Tell", target: caps.target, message, question: asked || isQuestion(message) })
  }
  const tell = onlyOne(tells)
  if (tell === null || tell === "ambiguous") return null
  // A tell form that starts with a question word ("Is Michael done") never gets here: the
  // grammar needs the name or a tell verb first.
  if (unsureText(tell.message, true)) return null
  if (tell.question) return tell
  // "George, decline that" / "tell Michael to stop": a command for the addressed agent.
  const inner = parseCommand(tell.message, roster, tell.target, options)
  if (inner && inner._tag !== "Start") {
    // "Emma, approve George's request": a command for someone else inside words for Emma.
    if (inner.target.id !== tell.target.id) return null
    if (inner._tag !== "Tell") return inner
  }
  // "Michael stop after this step": a stop with more to it is not a stop, and sending it would
  // interrupt the run anyway. (An approval with more to it, "approve the invoice", stays words
  // for the agent: one waiting on an approval gets the approval read back instead.)
  if (STOP_VERBS.has(normalizeWords(tell.message).split(" ")[0] ?? "")) return null
  return tell
}

const STOP_VERBS: ReadonlySet<string> = new Set(["stop", "interrupt", "cancel", "abort", "halt"])

/** Only a decision word ("yes", "nope", "go ahead", "sure"): nothing to send on its own. */
const DECISION_ONLY: ReadonlySet<string> = new Set([
  "yes", "yeah", "yep", "yup", "no", "nope", "nah", "go ahead", "do it", "don't", "do not", "don't do it",
  "do not do it", "okay", "ok", "sure", "fine", "yes please", "no thanks", "go for it", "yes do it",
  "yes go ahead", "no don't", "sounds good", "approve", "approved", "decline", "declined", "alright", "all right"
])
export const isBareDecision = (text: string): boolean => {
  const words = stripFillers(tokenize(text)).filter((t) => t.w !== ",").map((t) => t.w).join(" ")
  return DECISION_ONLY.has(words)
}

/**
 * Decision words that commit to an answer on their own. Acknowledgements ("okay", "fine",
 * "alright", "sounds good") are left out: said right after an approval request they are as
 * likely to mean "heard you" as "go ahead".
 */
const APPROVE_ONLY: ReadonlySet<string> = new Set([
  "yes", "yeah", "yep", "yup", "sure", "go ahead", "do it", "go for it", "yes do it", "yes go ahead", "approve",
  "approved", "approve it", "approve that"
])
const DECLINE_ONLY: ReadonlySet<string> = new Set([
  "no", "nope", "nah", "don't", "do not", "don't do it", "do not do it", "no don't", "decline", "declined",
  "decline it", "decline that"
])

/**
 * The whole utterance as a bare decision with no name ("approve", "yes", "no thanks"), else
 * null. A question ("yes?") or anything more ("yes but first...", "I don't know yet") is null.
 */
export const bareDecisionOf = (text: string): "accept" | "decline" | null => {
  if (text.includes("?")) return null
  const words = stripFillers(tokenize(text)).filter((t) => t.w !== ",").map((t) => t.w).join(" ")
  return APPROVE_ONLY.has(words) ? "accept" : DECLINE_ONLY.has(words) ? "decline" : null
}

/**
 * Words that do not commit to anything: a question, a hedge, or thinking aloud ("the weekly
 * forecast might be too big, what do you think"). They never answer an agent's question.
 */
export const isTentative = (text: string): boolean =>
  text.includes("?") || isQuestion(text) || unsureText(text, false) ||
  /\b(?:might|maybe|perhaps|probably|not sure|what do you think|do you think|should i|should we|i guess|i wonder|wondering|thinking about|hmm)\b/
    .test(normalizeWords(text))

/** A start command ("start a new thread to fix the login bug"), with what it is for. */
export const parseStart = (text: string): Extract<VoiceCommand, { _tag: "Start" }> | null => {
  const command = parseCommand(text, [])
  return command?._tag === "Start" ? command : null
}

/** Is this an explicit start command (the whole utterance)? */
export const isStartCommand = (text: string): boolean => parseStart(text) !== null

/** Words that ask for some action but name nobody we can act on (so we say how to ask). */
export const soundsLikeCommand = (text: string): boolean =>
  /\b(?:approve|accept|allow|decline|deny|reject|stop|cancel|abort|halt|interrupt)\b/i.test(text)

/**
 * Words for an agent waiting on an approval that are a real instruction ("use a local database
 * instead", "don't run it on staging, use a local database"): sent, which interrupts the run.
 * Decision talk ("yes but first...", "I don't know yet", "approve no wait decline") is not: the
 * approval is read back instead.
 */
export const isInstruction = (message: string): boolean => {
  if (isQuestion(message)) return false
  const words = normalizeWords(message).split(" ").filter(Boolean)
  if (words.length < 2 || unsureText(message, true)) return false
  const DECISION = new Set([
    "yes", "yeah", "yep", "no", "nope", "approve", "approved", "accept", "allow", "decline", "declined", "deny",
    "reject", "ok", "okay", "sure", "fine", "go", "do", "wait", "hold", "maybe", "if", "i", "i'll", "i'm", "i'd",
    "you", "we", "it", "it's", "that", "this", "later", "not", "know", "please", "thanks"
  ])
  // "Michael is better, approve his": talk about something, not an instruction.
  if (["is", "was", "are", "were", "has", "had", "said", "says", "will", "would", "should", "'s"].includes(words[1] ?? "")) {
    return false
  }
  let i = 0
  // "don't run it on staging, use ...": a negative instruction counts when it says what to do.
  if (words[0] === "don't" || (words[0] === "do" && words[1] === "not")) {
    i = words[0] === "don't" ? 1 : 2
    if (words.length - i < 3) return false
  }
  const first = words[i]
  return first !== undefined && !DECISION.has(first) && looksImperative(first)
}

/** Significant words (four letters or more, not filler) of a phrase. */
const SIGNIFICANT_STOP = new Set(["that", "this", "with", "from", "about", "thread", "agent", "there", "their", "they", "what", "when"])
export const significantWords = (text: string): Array<string> =>
  normalizeWords(text).split(" ").filter((w) => w.length >= 4 && !SIGNIFICANT_STOP.has(w))

/**
 * A tell form whose target the grammar could not resolve ("tell the webhook one to add a retry"):
 * the target phrase and the words after it. The Host may resolve the phrase to an agent; the
 * router checks the phrase shares a significant word with that agent's name or title.
 */
export const looseTell = (text: string): { readonly phrase: string; readonly message: string } | null => {
  const toks = stripFillers(tokenize(text))
  if (toks.length === 0 || !["tell", "ask", "have", "message", "let"].includes(toks[0]!.w)) return null
  const link = toks.findIndex((t, i) => i > 1 && (t.w === "to" || t.w === "that" || t.w === "know"))
  if (link < 0) return null
  let from = link + 1
  if (toks[link]!.w === "know" && ["that", "to"].includes(toks[from]?.w ?? "")) from++
  const phraseToks = toks.slice(1, link)
  // "tell Michael or Emma to...": more than one agent, or a pause, is nobody in particular.
  if (phraseToks.some((t) => [",", "and", "or", "&", "plus"].includes(t.w))) return null
  const phrase = slice(text, toks, [1, link])
  const message = slice(text, toks, [from, toks.length])
  if (!phrase || !message || unsureText(message, true)) return null
  return { phrase, message }
}

// ---------------------------------------------------------------------------------------------
// The orchestrator's own requests: status, one agent's brief, presence, catch-up
// ---------------------------------------------------------------------------------------------

/**
 * What the user asks the orchestrator itself (how everyone is doing, one agent's brief, going
 * quiet or waking up, catching up, showing or hiding the transcript), answered without the Host
 * model so it is instant and works in demo mode. Like the commands, the WHOLE utterance must be the request (fillers and
 * politeness aside): "mute the notifications in the settings page" is not "mute".
 */
export type OrchestratorIntent =
  /** "how's everyone doing", "status", "roll call"; `needsYou`: "who needs me". */
  | { readonly _tag: "Status"; readonly scope: "all" | "needsYou" }
  /** "what's George up to", "how's George doing", "George, status". `name` is lower case. */
  | { readonly _tag: "AboutAgent"; readonly name: string }
  | { readonly _tag: "Presence"; readonly presence: Presence }
  /** "catch me up", "what did I miss". */
  | { readonly _tag: "CatchUp" }
  /** "show me", "open the transcript" (`transcript`); "hide it", "close the transcript" (`main`). */
  | { readonly _tag: "View"; readonly view: "transcript" | "main" }

const GROUP = String.raw`(?:every ?one|everybody|all of you|you all|you guys|the team|all (?:of )?(?:my |the )?agents|(?:my|the) agents|things|everything|it)`

const NEEDS_YOU_RE = new RegExp(
  "^(?:" +
    [
      String.raw`who needs me`,
      String.raw`who needs (?:my attention|an answer|an approval|anything|something)(?: from me)?`,
      String.raw`(?:does )?any(?:one|body) need me`,
      String.raw`is any(?:one|body) waiting (?:on|for) me`,
      String.raw`who's waiting(?: on me| for me)?`,
      String.raw`who is waiting(?: on me| for me)?`,
      String.raw`what needs my attention`
    ].join("|") +
    ")$"
)

const STATUS_RE = new RegExp(
  "^(?:" +
    [
      String.raw`(?:give me |get me )?(?:a |the )?(?:quick )?status(?: report| update| check)?(?: on (?:everyone|everybody|everything|all|the agents|my agents))?`,
      String.raw`roll ?call`,
      String.raw`how(?:'s| is| are) ${GROUP}(?: doing| going| getting on| looking)?`,
      String.raw`how are we doing`,
      String.raw`what(?:'s| is| are) (?:${GROUP}) (?:up to|doing|working on)`,
      String.raw`what(?:'s| is) (?:going on|happening|the status|the situation|the latest)`,
      String.raw`(?:give me |i need |can i get |let me have )?(?:an |a |the )?(?:quick )?(?:update|status update|rundown|overview)`,
      String.raw`where are we(?: at)?`
    ].join("|") +
    ")$"
)

const CATCH_UP_RE = new RegExp(
  "^(?:" +
    [
      String.raw`catch me up`,
      String.raw`what did i miss`,
      String.raw`what have i missed`,
      String.raw`any updates?`,
      String.raw`anything new`,
      String.raw`what's new`,
      String.raw`what is new`,
      String.raw`fill me in`,
      String.raw`what happened while i was (?:away|gone|out)`
    ].join("|") +
    ")$"
)

/** Coming back from quiet: "wake up", "I'm here", "you can talk". */
const WAKE_RE =
  /^(?:wake up|wake|unmute|unmute yourself|resume|start listening|you can talk(?: again)?|you can speak(?: again)?|i'm here|i am here|i'm back|i am back)$/

const PRESENCE_RES: ReadonlyArray<readonly [Presence, RegExp]> = [
  [
    "muted",
    /^(?:(?:go|be|stay|keep) quiet|quiet|mute|mute yourself|mute (?:the |your )?mic(?:rophone)?|go to sleep|sleep|stop listening|stand ?by|go on standby)$/
  ],
  [
    "focus",
    /^(?:hold (?:the |my |all |your )?updates|hold off on (?:the )?updates|focus mode|(?:turn on |enable |go into |switch to )(?:focus|quiet) mode|quiet mode|do not disturb|don't disturb me|no updates(?: for now| for)?)$/
  ],
  [
    "live",
    /^(?:resume updates|resume the updates|updates on|turn (?:the )?updates (?:back )?on|back to normal|(?:turn on |switch to )?(?:live|normal) mode|(?:turn off |exit |leave )(?:focus|quiet) mode)$/
  ],
  ["live", WAKE_RE]
]

/**
 * Asking to see what is never spoken (the transcript: code, diffs, paths), or to put it away.
 * Only these short phrases, whole: "show me how the login flow works" asks for work, not a view.
 */
const VIEW_RES: ReadonlyArray<readonly ["transcript" | "main", RegExp]> = [
  [
    "transcript",
    /^(?:show me|show me (?:that|it|this|the code|the diff|the changes|the transcript|the history)|show (?:the |me the )?(?:code|diff|transcript|history)|open (?:the |my )?(?:transcript|history)|put (?:it|that|this) on (?:the )?screen|let me see (?:it|that|this|the code|the diff))$/
  ],
  [
    "main",
    /^(?:hide (?:it|that|this|the transcript|the history|the code)|close (?:it|that|this|the transcript|the history)|put (?:it|that|this) away)$/
  ]
]

/** A wake phrase ("wake up", "I'm here", "unmute"): coming back from quiet. */
export const isWakePhrase = (text: string): boolean => WAKE_RE.test(plainWords(text))

/** The utterance as plain lower-case words, fillers and politeness off both ends. */
const plainWords = (text: string): string =>
  stripFillers(tokenize(text)).filter((t) => t.w !== ",").map((t) => t.w).join(" ")

/** One agent asked about, by any of `names` (lower case). */
const aboutRes = (n: string): ReadonlyArray<RegExp> => [
  new RegExp(`^what(?:'s| is) (${n}) (?:up to|doing|working on)$`),
  new RegExp(`^how(?:'s| is) (${n})(?: doing| going| getting on| coming along)?$`),
  new RegExp(`^(?:what(?:'s| is) )?(${n})(?:'s)? status(?: report| update)?$`),
  new RegExp(`^(?:what(?:'s| is) the )?status (?:of|on|for) (${n})$`),
  new RegExp(`^(${n}) (?:what are you|what're you) (?:up to|doing|working on)$`),
  new RegExp(`^(${n}) (?:how are you doing|how's it going|what's your status|give me an update|update)$`),
  new RegExp(`^(?:give me |get me )?(?:an |a )?update (?:on|from) (${n})$`),
  new RegExp(`^(?:any )?news (?:from|on) (${n})$`),
  new RegExp(`^where(?:'s| is) (${n}) at$`)
]

/**
 * The orchestrator request in the utterance, if the whole utterance is one. `names` are the
 * persona names that may be asked about (this gateway's agents and the other gateway's).
 */
export const parseOrchestratorIntent = (text: string, names: ReadonlyArray<string>): OrchestratorIntent | null => {
  const w = plainWords(text)
  if (w.length === 0) return null
  for (const [presence, re] of PRESENCE_RES) if (re.test(w)) return { _tag: "Presence", presence }
  for (const [view, re] of VIEW_RES) if (re.test(w)) return { _tag: "View", view }
  if (CATCH_UP_RE.test(w)) return { _tag: "CatchUp" }
  if (NEEDS_YOU_RE.test(w)) return { _tag: "Status", scope: "needsYou" }
  if (STATUS_RE.test(w)) return { _tag: "Status", scope: "all" }
  const lower = names.map((n) => n.toLowerCase()).filter((n) => /^[a-z]+$/.test(n))
  if (lower.length === 0) return null
  const alternation = lower.map(escapeRe).join("|")
  for (const re of aboutRes(alternation)) {
    const m = w.match(re)
    if (m) return { _tag: "AboutAgent", name: m[1]! }
  }
  return null
}

/** Filler, stalling, acknowledgement or asking to hear it again: said, but not an answer. */
const NOT_AN_ANSWER_RE = new RegExp(
  "^(?:" +
    [
      String.raw`(?:um+|uh+|erm+|hmm+|mm+|ah+|oh|huh|eh)`,
      String.raw`(?:what|sorry|pardon|excuse me|come again|say (?:that|it) again|repeat (?:that|it)|one more time)`,
      String.raw`(?:hang on|hold on|wait|one sec(?:ond)?|one moment|just a (?:sec|second|moment|minute)|wait a (?:sec|second|moment|minute)|give me a (?:sec|second|moment|minute))`,
      String.raw`(?:let me think|let me think about (?:it|that)|i need to think(?: about (?:it|that))?|thinking)`,
      String.raw`(?:i don't know|i do not know|i don't know yet|no idea|i'm not sure|not sure|i'm not sure yet|not sure yet|no clue|good question)`,
      String.raw`(?:okay|ok|alright|all right|got it|right|cool|nice|thanks|thank you|mhm|uh huh)`
    ].join("|") +
    ")$"
)

/**
 * Words that are not an answer to an agent's question even though one is awaited: a hedge or a
 * question (`isTentative`), filler, stalling ("hang on", "let me think"), not knowing yet, an
 * acknowledgement ("okay"), or asking to hear it again ("what?").
 */
export const isNotAnAnswer = (text: string): boolean => {
  const w = plainWords(text)
  if (w.length === 0) return true
  // A plain yes or no ("no", "nope") answers a yes-or-no question.
  if (bareDecisionOf(text) !== null) return false
  return isTentative(text) || NOT_AN_ANSWER_RE.test(w) || /\b(?:let me think|hang on|hold on|i don't know)\b/.test(w)
}

/** "yes" to "Want the rest?": a plain yes, "go on", "sure". */
export const isPlainYes = (text: string): boolean =>
  /^(?:yes|yeah|yep|yup|sure|yes please|go on|go ahead|continue|keep going|tell me|okay|ok)$/.test(plainWords(text))
