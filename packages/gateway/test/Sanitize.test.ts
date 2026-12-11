import { describe, expect, it } from "@effect/vitest"
import {
  firstMessageFor,
  parseDirective,
  sanitizeForSpeech,
  SHORT_MAX_WORDS,
  taskFromUtterance,
  titleFromTask
} from "../src/t3/HostRouter.ts"

const sentences = (s: string) => s.split(/(?<=[.!?…])\s+(?=[A-Z0-9"'(])/).filter(Boolean)

/** Nothing that reads as code, a diff, a path, a link or markdown syntax. */
const expectClean = (s: string) => {
  expect(s).not.toMatch(/`|\*\*|__|~~|^\s*#|\]\(|<\/?\w+>/m)
  expect(s).not.toMatch(/https?:\/\/|www\.|\.com\b|\.dev\b/)
  expect(s).not.toMatch(/\b[\w.-]+\/[\w./-]+/)
  expect(s).not.toMatch(/\.(?:ts|tsx|js|json|md|swift|py|sql|yml)\b/)
  expect(s).not.toMatch(/[{}]|=>|@@|\|/)
}

describe("sanitizeForSpeech", () => {
  it("keeps the short pass to at most two sentences and expands the rest on more", () => {
    const out = sanitizeForSpeech("One. Two is here. Three follows. Four ends it.")
    expect(out.shortSpoken).toBe("One. Two is here.")
    expect(out.fullSpoken).toBe("One. Two is here. Three follows. Four ends it.")
    expect(out.canExpandMore).toBe(true)
  })

  it("caps a single run-on sentence by words", () => {
    const long = `${Array.from({ length: 120 }, (_, i) => `word${i % 10 === 0 ? "," : ""}`).join(" ")}.`
    const out = sanitizeForSpeech(long)
    expect(out.shortSpoken.split(/\s+/).length).toBeLessThanOrEqual(SHORT_MAX_WORDS)
    expect(out.shortSpoken.endsWith("…")).toBe(true)
    expect(out.canExpandMore).toBe(true)
  })

  it("caps more at a speakable length and points at the transcript", () => {
    const text = Array.from({ length: 60 }, (_, i) => `Sentence number ${i} has a few words in it.`).join(" ")
    const out = sanitizeForSpeech(text)
    expect(out.fullSpoken.split(/\s+/).length).toBeLessThan(240)
    expect(out.fullSpoken).toMatch(/The rest is in your transcript\.$/)
  })

  it("moves fenced code (also ~~~ and unterminated fences) into attachments", () => {
    const out = sanitizeForSpeech(
      "I added a helper.\n\n~~~ts\nexport const x = () => 1;\n~~~\nThen I wired it up.\n```python\nprint('hi')"
    )
    expect(out.shortSpoken).toBe("I added a helper. Then I wired it up.")
    expect(out.attachments.map((a) => [a.kind, a.label])).toEqual([["code", "ts snippet"], ["code", "python snippet"]])
    expectClean(out.fullSpoken)
  })

  it("recognizes raw (unfenced) diffs", () => {
    const out = sanitizeForSpeech(
      "Here is the change:\ndiff --git a/x b/x\n@@ -1 +1 @@\n-old line\n+new line\nThat fixes the bug."
    )
    expect(out.attachments[0]?.kind).toBe("diff")
    expect(out.fullSpoken).toBe("Here is the change: That fixes the bug.")
  })

  it("never reads file paths: rooted, relative, home, nested, or bare file names", () => {
    const out = sanitizeForSpeech(
      "I edited /home/user/app/main.ts, ./scripts/run.sh and ~/notes/todo.md. Also lib/util/strings.ts and README.md changed."
    )
    expectClean(out.fullSpoken)
    expect(out.attachments.find((a) => a.kind === "paths")?.body.split("\n")).toEqual([
      "/home/user/app/main.ts",
      "./scripts/run.sh",
      "~/notes/todo.md",
      "lib/util/strings.ts",
      "README.md"
    ])
  })

  it("keeps product names that look like files (Node.js, Next.js)", () => {
    const out = sanitizeForSpeech("I upgraded Node.js and Next.js.")
    expect(out.shortSpoken).toBe("I upgraded Node.js and Next.js.")
  })

  it("never reads links: markdown links keep their words, bare URLs become 'a link'", () => {
    const out = sanitizeForSpeech(
      "See [the pull request](https://github.com/acme/app/pull/12) for details. The docs are at https://example.com/docs?a=1."
    )
    expect(out.shortSpoken).toBe("See the pull request for details. The docs are at a link.")
    expect(out.attachments.find((a) => a.label.endsWith("links"))?.body).toBe(
      "https://github.com/acme/app/pull/12\nhttps://example.com/docs?a=1"
    )
    expectClean(out.fullSpoken)
  })

  it("strips markdown: headings, bullets, numbered lists, emphasis, quotes, rules, tables, html", () => {
    const out = sanitizeForSpeech([
      "## Summary",
      "**Done.** The *build* passes.",
      "",
      "- First fix",
      "- Second fix",
      "1. Then this",
      "> quoted note",
      "---",
      "| file | lines |",
      "|------|-------|",
      "| a    | 3     |",
      "<details>extra</details>"
    ].join("\n"))
    expectClean(out.fullSpoken)
    expect(out.fullSpoken).toBe("Done. The build passes. First fix. Second fix. Then this. quoted note extra")
    expect(out.attachments.map((a) => a.label)).toEqual(["table"])
  })

  it("never reads code in inline spans, but speaks plain words in them", () => {
    const out = sanitizeForSpeech("I renamed `issueSession(user)` and set `staging` as the target. Run `bun test` later.")
    expect(out.fullSpoken).toBe("I renamed that code and set staging as the target. Run bun test later.")
    expect(out.attachments.map((a) => a.body)).toEqual(["issueSession(user)"])
  })

  it("drops commit hashes and uuids", () => {
    const out = sanitizeForSpeech("Committed as 3f9c2ab1 on run 6b1e2d0c-1f2a-4c3b-9d8e-123456789abc.")
    expect(out.shortSpoken).not.toMatch(/3f9c2ab1|6b1e2d0c/)
  })

  it("speaks a fallback when everything was code", () => {
    expect(sanitizeForSpeech("```diff\n-a\n+b\n```").shortSpoken).toBe("Done — the full code diff is in your transcript.")
    expect(sanitizeForSpeech("```\nls -la\n```").shortSpoken).toBe("Done — the details are in your transcript.")
  })

  it("keeps every result within 1-3 sentences and clean, for a realistic agent reply", () => {
    const raw = [
      "## Result",
      "I fixed the flaky test in `packages/gateway/test/Gateway.test.ts` by awaiting the fiber.",
      "The root cause was a race between `Stream.runForEach` and `Fiber.join`; see https://effect.website/docs.",
      "",
      "```ts",
      "yield* Fiber.join(listener)",
      "```",
      "",
      "Files changed: packages/gateway/test/Gateway.test.ts, packages/gateway/src/rpc/GatewayHub.ts"
    ].join("\n")
    const out = sanitizeForSpeech(raw)
    for (const text of [out.shortSpoken, out.fullSpoken]) expectClean(text)
    expect(sentences(out.shortSpoken).length).toBeGreaterThanOrEqual(1)
    expect(sentences(out.shortSpoken).length).toBeLessThanOrEqual(3)
    expect(out.shortSpoken).toContain("I fixed the flaky test in that file by awaiting the fiber.")
  })
})

describe("parseDirective", () => {
  it("accepts every action, tolerating prose and code fences around the JSON", () => {
    for (const action of ["route", "approve", "decline", "answer", "interrupt", "start", "more", "host_reply"]) {
      expect(parseDirective(`\`\`\`json\n{"action":"${action}"}\n\`\`\``)?.action).toBe(action)
    }
    expect(parseDirective('Sure! {"action":"host_reply","spoken":"Hi"}')?.spoken).toBe("Hi")
  })

  it("rejects non-JSON, unknown actions and malformed JSON", () => {
    expect(parseDirective("no json here")).toBeNull()
    expect(parseDirective('{"action":"delete_everything"}')).toBeNull()
    expect(parseDirective('{"action":"route",')).toBeNull()
    expect(parseDirective("{not json}")).toBeNull()
  })

  it("normalizes missing or mistyped fields instead of trusting them", () => {
    expect(parseDirective('{"action":"route","agentId":42,"message":["x"]}')).toEqual({
      action: "route",
      agentId: null,
      message: "",
      spoken: "",
      title: "",
      project: ""
    })
    expect(parseDirective('{"action":"route","agentId":"mcp:launch:abc"}')?.agentId).toBe("mcp:launch:abc")
  })
})

describe("titleFromTask", () => {
  it("makes a short title from the first clause, cut at a word", () => {
    expect(titleFromTask("start a new thread to add dark mode. Then ship it")).toBe("Add dark mode")
    expect(titleFromTask("a".repeat(10) + " " + "word ".repeat(30)).length).toBeLessThanOrEqual(60)
    expect(titleFromTask("SWA smoke start 1, reply ok")).toBe("SWA smoke start 1, reply ok")
  })
})

describe("the first message of a voice-started thread", () => {
  const said = "Start a new thread SWA smoke speak. Reply with one short friendly sentence and do nothing else."
  it("uses the user's words when the Host's message is only the title (seen live)", () => {
    expect(firstMessageFor("SWA smoke speak", "SWA smoke speak", said)).toBe(
      "SWA smoke speak. Reply with one short friendly sentence and do nothing else."
    )
    expect(firstMessageFor("", "SWA smoke speak", said)).toBe(taskFromUtterance(said))
    expect(firstMessageFor("Reply", "x", said)).toBe(taskFromUtterance(said))
  })
  it("keeps a real task the Host wrote", () => {
    expect(firstMessageFor("Add a dark mode toggle to settings", "Dark mode toggle", "start a new thread for dark mode")).toBe(
      "Add a dark mode toggle to settings"
    )
  })
  it("takes the start command off the user's words", () => {
    expect(taskFromUtterance("Please start a new thread to fix the login bug")).toBe("fix the login bug")
    expect(taskFromUtterance("spin up a thread for release notes")).toBe("release notes")
    expect(taskFromUtterance("Fix the build")).toBe("Fix the build")
  })
})
