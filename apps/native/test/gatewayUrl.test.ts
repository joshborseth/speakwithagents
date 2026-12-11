import { describe, expect, it } from "@effect/vitest"
import { describeGatewayError } from "../src/services/GatewayClient.ts"
import { maskGatewayUrl, parseGatewayUrl, redactTokens, validateDrafts } from "../src/settings/gatewayUrl.ts"

const TOKEN = "s3cr3t-token-abcdef123456"

describe("gateway URL validation", () => {
  it("accepts wss:// with host, port, path and token, and masks the token", () => {
    const result = parseGatewayUrl(`wss://your-gateway.example:8443/rpc?token=${TOKEN}`)
    expect(result._tag).toBe("Valid")
    if (result._tag !== "Valid") return
    expect(result.value.url).toBe(`wss://your-gateway.example:8443/rpc?token=${TOKEN}`)
    expect(result.value.scheme).toBe("wss")
    expect(result.value.authority).toBe("your-gateway.example:8443")
    expect(result.value.masked).toBe("wss://your-gateway.example:8443/rpc?token=••••••3456")
    expect(result.value.masked).not.toContain(TOKEN)
    expect(result.value.warning).toBeNull()
  })

  it("drops whitespace and line breaks from a wrapped paste", () => {
    const result = parseGatewayUrl(`  wss://your-gateway.example/rpc\n?token=${TOKEN.slice(0, 10)}\n${TOKEN.slice(10)}  `)
    expect(result._tag === "Valid" && result.value.url).toBe(`wss://your-gateway.example/rpc?token=${TOKEN}`)
  })

  it("accepts ws:// with a warning about App Transport Security", () => {
    const result = parseGatewayUrl("ws://192.0.2.10:7777/rpc?token=abc")
    expect(result._tag).toBe("Valid")
    if (result._tag !== "Valid") return
    expect(result.value.warning).toContain("local network")
    expect(result.value.masked).toBe("ws://192.0.2.10:7777/rpc?token=••••••")
  })

  it("keeps other query parameters and masks only the token", () => {
    const result = parseGatewayUrl(`WSS://your-gateway.example/rpc?client=phone&token=${TOKEN}`)
    expect(result._tag === "Valid" && result.value.masked).toBe(
      "wss://your-gateway.example/rpc?client=phone&token=••••••3456"
    )
  })

  it.each([
    ["", "Paste a gateway URL."],
    ["your-gateway.example/rpc?token=abc", "Not a URL"],
    ["https://your-gateway.example/rpc?token=abc", "Use wss:// instead of https://"],
    ["http://your-gateway.example/rpc?token=abc", "Use ws:// instead of http://"],
    ["ftp://your-gateway.example/rpc?token=abc", "must start with wss://"],
    ["wss://your-gateway.example/rpc", "needs a ?token= parameter"],
    ["wss://your-gateway.example/rpc?token=", "token parameter is empty"],
    ["wss://your-gateway.example:99999/rpc?token=abc", "port must be between"],
    ["wss://user:pass@your-gateway.example/rpc?token=abc", "not before the host"],
    ["wss:///rpc?token=abc", "no valid host"],
    ["wss://your-gateway.example/rpc?token=%E0%A4%A", "not correctly encoded"]
  ])("rejects %j", (input, reason) => {
    const result = parseGatewayUrl(input)
    expect(result._tag).toBe("Invalid")
    expect(result._tag === "Invalid" && result.reason).toContain(reason)
  })

  it("redacts tokens in free text and in URLs that no longer parse", () => {
    expect(redactTokens(`failed to open wss://h/rpc?token=${TOKEN}&x=1`)).toBe("failed to open wss://h/rpc?token=••••••&x=1")
    expect(maskGatewayUrl(`https://h/rpc?token=${TOKEN}`)).not.toContain(TOKEN)
  })

  it("validates both drafts: empty means not set, each non-empty one must parse", () => {
    expect(validateDrafts({ personal: "", work: "  " })).toEqual({
      _tag: "Valid",
      urls: { personalUrl: null, workUrl: null }
    })
    expect(validateDrafts({ personal: `wss://a.example/rpc?token=${TOKEN}`, work: "" })).toEqual({
      _tag: "Valid",
      urls: { personalUrl: `wss://a.example/rpc?token=${TOKEN}`, workUrl: null }
    })
    const invalid = validateDrafts({ personal: `wss://a.example/rpc?token=${TOKEN}`, work: "https://b.example" })
    expect(invalid._tag).toBe("Invalid")
    expect(invalid._tag === "Invalid" && invalid.errors.personal).toBeNull()
    expect(invalid._tag === "Invalid" && invalid.errors.work).toContain("wss://")
  })

  it("describes socket failures in a few words without leaking a token", () => {
    expect(describeGatewayError({ reason: { _tag: "SocketOpenError", kind: "Timeout" } })).toBe("Timed out connecting")
    expect(
      describeGatewayError({
        reason: {
          _tag: "SocketOpenError",
          kind: "Unknown",
          cause: { message: `Expected HTTP 101 response but was '401 Unauthorized' for wss://h/rpc?token=${TOKEN}` }
        }
      })
    ).toBe("Token refused. Paste the pairing URL again")
    // React Native's WebSocket error event has no message; the close reason carries SocketRocket's text.
    expect(
      describeGatewayError(
        { reason: { _tag: "SocketOpenError", kind: "Unknown", cause: { type: "error" } } },
        "Received bad response code from server: 401."
      )
    ).toBe("Token refused. Paste the pairing URL again")
    expect(
      describeGatewayError({
        reason: { _tag: "SocketOpenError", kind: "Unknown", cause: { message: "Could not connect to the server." } }
      })
    ).toBe("Gateway isn't running or can't be reached")
    expect(
      describeGatewayError({
        reason: { _tag: "SocketOpenError", kind: "Unknown", cause: { message: `Unexpected error for wss://h/rpc?token=${TOKEN}` } }
      })
    ).not.toContain(TOKEN)
    expect(describeGatewayError({ reason: { _tag: "SocketCloseError", code: 1006 } })).toBe("Connection dropped")
    expect(describeGatewayError({ reason: { _tag: "SocketCloseError", code: 4401, closeReason: "bad token" } })).toBe(
      "Closed by gateway (4401: bad token)"
    )
  })
})
