import type { Environment } from "@swa/protocol"

/** A gateway URL that passed validation, plus a token-masked form for display. */
export interface ParsedGatewayUrl {
  /** The URL to connect to, with pasted whitespace removed and the scheme lower-cased. */
  readonly url: string
  readonly scheme: "ws" | "wss"
  /** `host` or `host:port`. */
  readonly authority: string
  /** The URL with its `token` value masked, safe to show on screen. */
  readonly masked: string
  /** Set for a `ws:` URL: iOS App Transport Security allows it only on a local network. */
  readonly warning: string | null
}

export type GatewayUrlResult =
  | { readonly _tag: "Valid"; readonly value: ParsedGatewayUrl }
  | { readonly _tag: "Invalid"; readonly reason: string }

export const GATEWAY_URL_PLACEHOLDER = "wss://your-gateway.example/rpc?token=…"

const URL_PATTERN = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/i
const HOST_PATTERN = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/i

const safeDecode = (value: string): string | null => {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "))
  } catch {
    return null
  }
}

/** Masks a secret, keeping its last four characters only when it is long enough to stay secret. */
export const maskSecret = (secret: string): string => secret.length > 12 ? `••••••${secret.slice(-4)}` : "••••••"

/** Replaces every `token=` value in `text` with a mask, so status text and logs never show it. */
export const redactTokens = (text: string): string =>
  text.replace(/([?&]token=)[^&#\s'"]*/gi, (_, prefix: string) => `${prefix}••••••`)

/**
 * Parses one pasted gateway URL, such as `wss://your-gateway.example/rpc?token=…`.
 * Whitespace anywhere in the string is dropped: a long URL pasted from a chat
 * or a wrapped terminal line often carries line breaks.
 */
export const parseGatewayUrl = (raw: string): GatewayUrlResult => {
  const input = raw.replace(/\s+/g, "")
  if (input.length === 0) {
    return { _tag: "Invalid", reason: "Paste a gateway URL." }
  }
  const match = URL_PATTERN.exec(input)
  if (match === null) {
    return { _tag: "Invalid", reason: "Not a URL. It should look like wss://host:port/rpc?token=…" }
  }
  const scheme = match[1]!.toLowerCase()
  const authority = match[2]!
  const path = match[3] ?? ""
  const query = match[4] ?? ""
  const fragment = match[5] ?? ""

  if (scheme === "http" || scheme === "https") {
    return {
      _tag: "Invalid",
      reason: `Use ${scheme === "https" ? "wss" : "ws"}:// instead of ${scheme}://.`
    }
  }
  if (scheme !== "ws" && scheme !== "wss") {
    return { _tag: "Invalid", reason: "The URL must start with wss:// (or ws://)." }
  }
  if (authority.includes("@")) {
    return { _tag: "Invalid", reason: "Put the token in ?token=, not before the host." }
  }
  const host = HOST_PATTERN.exec(authority)
  if (host === null || host[1]!.length === 0) {
    return { _tag: "Invalid", reason: "The URL has no valid host." }
  }
  if (host[2] !== undefined) {
    const port = Number(host[2])
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { _tag: "Invalid", reason: "The port must be between 1 and 65535." }
    }
  }

  let token: string | null = null
  const params = query.length > 1 ? query.slice(1).split("&") : []
  const maskedParams: Array<string> = []
  for (const param of params) {
    const eq = param.indexOf("=")
    const key = eq === -1 ? param : param.slice(0, eq)
    const value = eq === -1 ? "" : param.slice(eq + 1)
    if (key === "token") {
      const decoded = safeDecode(value)
      if (decoded === null) {
        return { _tag: "Invalid", reason: "The token is not correctly encoded." }
      }
      token = decoded
      maskedParams.push(`token=${maskSecret(decoded)}`)
    } else {
      maskedParams.push(param)
    }
  }
  if (token === null) {
    return { _tag: "Invalid", reason: "The URL needs a ?token= parameter." }
  }
  if (token.length === 0) {
    return { _tag: "Invalid", reason: "The token parameter is empty." }
  }

  return {
    _tag: "Valid",
    value: {
      url: `${scheme}://${authority}${path}${query}${fragment}`,
      scheme,
      authority,
      masked: `${scheme}://${authority}${path}?${maskedParams.join("&")}`,
      warning: scheme === "ws"
        ? "ws:// is unencrypted. iOS allows it only on a local network; use wss:// over the internet."
        : null
    }
  }
}

/** The masked form of a URL for display, redacting the token even when it no longer parses. */
export const maskGatewayUrl = (raw: string): string => {
  const parsed = parseGatewayUrl(raw)
  return parsed._tag === "Valid" ? parsed.value.masked : redactTokens(raw.replace(/\s+/g, ""))
}

/** The two gateway URLs the app stores. `null` means not set. */
export interface GatewayUrls {
  readonly personalUrl: string | null
  readonly workUrl: string | null
}

export const EMPTY_GATEWAY_URLS: GatewayUrls = { personalUrl: null, workUrl: null }

export const hasAnyGateway = (urls: GatewayUrls): boolean => urls.personalUrl !== null || urls.workUrl !== null

export const urlFor = (urls: GatewayUrls, env: Environment): string | null =>
  env === "personal" ? urls.personalUrl : urls.workUrl

export interface DraftErrors {
  readonly personal: string | null
  readonly work: string | null
}

/**
 * Validates the two drafts from the settings screen. An empty draft means
 * "not set"; every non-empty draft must parse.
 */
export const validateDrafts = (drafts: { readonly personal: string; readonly work: string }):
  | { readonly _tag: "Valid"; readonly urls: GatewayUrls }
  | { readonly _tag: "Invalid"; readonly errors: DraftErrors } =>
{
  const check = (draft: string): { readonly url: string | null; readonly error: string | null } => {
    if (draft.trim().length === 0) return { url: null, error: null }
    const parsed = parseGatewayUrl(draft)
    return parsed._tag === "Valid"
      ? { url: parsed.value.url, error: null }
      : { url: null, error: parsed.reason }
  }
  const personal = check(drafts.personal)
  const work = check(drafts.work)
  if (personal.error !== null || work.error !== null) {
    return { _tag: "Invalid", errors: { personal: personal.error, work: work.error } }
  }
  return { _tag: "Valid", urls: { personalUrl: personal.url, workUrl: work.url } }
}

/**
 * The gateway URLs in clipboard text, when it holds one or two valid ones and nothing else:
 * the first is the gateway, the second the second gateway, separated by whitespace or line
 * breaks. Anything else (other words around them, a third URL) is null: text that only looks
 * close must never connect anywhere.
 */
export const pairingUrlsIn = (text: string): GatewayUrls | null => {
  const parts = text.trim().split(/\s+/).filter((p) => p.length > 0)
  if (parts.length < 1 || parts.length > 2) return null
  const urls: Array<string> = []
  for (const part of parts) {
    const parsed = parseGatewayUrl(part)
    if (parsed._tag === "Invalid") return null
    urls.push(parsed.value.url)
  }
  return { personalUrl: urls[0]!, workUrl: urls[1] ?? null }
}
