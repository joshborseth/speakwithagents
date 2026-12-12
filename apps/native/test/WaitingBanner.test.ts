import { describe, expect, it } from "@effect/vitest"
import { Agent, AgentId, PendingQuestion, personaById } from "@swa/protocol"
import { bannerChoices, bannerSummary, bannerTitle } from "../src/components/WaitingBanner.ts"

const agent = (pending: PendingQuestion | null, status: "waiting" | "working" = "waiting") =>
  new Agent({
    id: AgentId.make("agent-george"),
    projectId: "proj-auth",
    projectName: "Core Auth",
    title: "Auth refactor",
    environment: "work",
    persona: personaById("george")!,
    status,
    pending,
    hasMoreDetail: false,
    updatedAtMs: 1
  })

const question = (kind: "approval" | "user_input", options: ReadonlyArray<string>, requestId = "req-1") =>
  new PendingQuestion({ requestId, kind, summary: "?", options: [...options] })

const labels = (a: Agent) => bannerChoices(a).map((c) => c.label)

describe("WaitingBanner title and chips", () => {
  it("an approval asks for approval with Approve / Decline, ignoring its options", () => {
    const a = agent(question("approval", ["Approve", "Review diff"]))
    expect(bannerTitle(a)).toBe("George needs your approval")
    expect(labels(a)).toEqual(["Approve", "Decline"])
    expect(bannerChoices(a).map((c) => c.decision)).toEqual(["accept", "decline"])
  })

  it("a question with options offers its options (up to three) as answers", () => {
    const a = agent(question("user_input", ["Compact", "5-day strip", "Grid", "List"]))
    expect(bannerTitle(a)).toBe("George has a question")
    expect(labels(a)).toEqual(["Compact", "5-day strip", "Grid"])
    expect(bannerChoices(a).every((c) => c.decision === "accept" && c.answer === c.label)).toBe(true)
  })

  it("a free-form question offers no chips", () => {
    const a = agent(question("user_input", []))
    expect(bannerTitle(a)).toBe("George has a question")
    expect(labels(a)).toEqual([])
  })

  it("the gateway's placeholder request offers no chips", () => {
    expect(labels(agent(question("approval", [], "pending")))).toEqual([])
  })

  it("an approval's second line says what it is for; the placeholder says nothing", () => {
    const write = new PendingQuestion({
      requestId: "req-1",
      kind: "approval",
      summary: "Wants to write a file in the .claude folder",
      options: [],
      detail: ".claude/swa-smoke.txt"
    })
    expect(bannerSummary(agent(write))).toBe("Wants to write a file in the .claude folder")
    expect(bannerSummary(agent(new PendingQuestion({ ...write, summary: "Waiting for your input" })))).toBeNull()
    expect(bannerSummary(new Agent({ ...agent(write), unheardSummary: "George wants to write a file." })))
      .toBe("George wants to write a file.")
  })

  it("an agent with nothing pending has an update", () => {
    const a = agent(null, "working")
    expect(bannerTitle(a)).toBe("George has an update")
    expect(labels(a)).toEqual([])
  })
})
