import {
  Agent,
  AgentId,
  type GatewayEvent,
  HOST_MOVEMENT,
  HOST_PERSONA,
  NotSpokenAttachment,
  PendingQuestion,
  personaById,
  TranscriptItem
} from "@swa/protocol"
import { Nocturne } from "../theme/Nocturne.ts"

// The seeded agents, transcript and script of the demo mode (no gateway), also
// used for CI screenshots.

const mustPersona = (id: string) => personaById(id) ?? HOST_PERSONA

export const DEMO_AGENTS: ReadonlyArray<Agent> = [
  new Agent({
    id: AgentId.make("agent-heart"),
    projectId: "proj-blog",
    projectName: "Personal Blog",
    title: "Blog image pipeline",
    environment: "personal",
    persona: mustPersona("heart"),
    status: "done",
    pending: null,
    hasMoreDetail: true,
    updatedAtMs: 1730000100000,
    task: "make the blog images load faster",
    activity: "finished resizing every blog image"
  }),
  new Agent({
    id: AgentId.make("agent-bella"),
    projectId: "proj-recipe",
    projectName: "Recipe App",
    title: "Recipe app onboarding",
    environment: "personal",
    persona: mustPersona("bella"),
    status: "working",
    pending: null,
    hasMoreDetail: false,
    updatedAtMs: 1730000150000,
    task: "build the recipe app onboarding",
    activity: "writing the welcome screens"
  }),
  new Agent({
    id: AgentId.make("agent-puck"),
    projectId: "proj-home",
    projectName: "Home Dashboard",
    title: "Home dashboard tiles",
    environment: "personal",
    persona: mustPersona("puck"),
    status: "waiting",
    pending: new PendingQuestion({
      requestId: "req-puck-1",
      kind: "user_input",
      summary: "Keep the weather tile compact or show a 5-day strip?",
      options: ["Compact", "5-day strip"]
    }),
    hasMoreDetail: true,
    updatedAtMs: 1730000200000,
    task: "redo the home dashboard tiles",
    activity: "waiting on your pick for the weather tile"
  }),
  new Agent({
    id: AgentId.make("agent-michael"),
    projectId: "proj-billing",
    projectName: "Billing",
    title: "Billing webhook fix",
    environment: "work",
    persona: mustPersona("michael"),
    status: "working",
    pending: null,
    hasMoreDetail: true,
    updatedAtMs: 1730000250000,
    task: "fix the billing webhook",
    activity: "running the billing test suite"
  }),
  new Agent({
    id: AgentId.make("agent-emma"),
    projectId: "proj-sso",
    projectName: "Identity",
    title: "SSO login redirect",
    environment: "work",
    persona: mustPersona("emma"),
    status: "error",
    pending: null,
    hasMoreDetail: true,
    updatedAtMs: 1730000300000,
    task: "fix the SSO login redirect",
    activity: "stopped on a failing redirect test"
  }),
  new Agent({
    id: AgentId.make("agent-george"),
    projectId: "proj-auth",
    projectName: "Core Auth",
    title: "Auth refactor",
    environment: "work",
    persona: mustPersona("george"),
    status: "waiting",
    pending: new PendingQuestion({
      requestId: "req-george-1",
      kind: "approval",
      summary: "Session token format changed — review before merge?",
      options: ["Approve", "Review diff"]
    }),
    hasMoreDetail: true,
    updatedAtMs: 1730000350000,
    task: "refactor the auth sessions",
    activity: "waiting for your approval to merge"
  })
]

export const DEMO_TRANSCRIPT: ReadonlyArray<TranscriptItem> = [
  new TranscriptItem({
    id: "tx-1",
    speaker: "you",
    agentId: null,
    agentName: "You",
    threadTitle: "",
    environment: null,
    colorHex: Nocturne.colors.you,
    text: "What's George up to? Did the migration run on staging?",
    canExpandMore: false,
    attachments: [],
    timestampMs: 1730000310000
  }),
  new TranscriptItem({
    id: "tx-2",
    speaker: "host",
    agentId: null,
    agentName: HOST_PERSONA.name,
    threadTitle: "Routing",
    environment: null,
    colorHex: HOST_PERSONA.colorHex,
    text: "George finished the auth refactor. Here he is.",
    canExpandMore: false,
    attachments: [],
    timestampMs: 1730000315000
  }),
  new TranscriptItem({
    id: "tx-3",
    speaker: "agent",
    agentId: AgentId.make("agent-george"),
    agentName: "George",
    threadTitle: "Auth refactor",
    environment: "work",
    colorHex: mustPersona("george").colorHex,
    text: "The auth refactor is done. All forty-two tests pass, though I changed the session token format — want to review before I merge?",
    canExpandMore: true,
    attachments: [
      new NotSpokenAttachment({
        kind: "diff",
        label: "diff · src/auth/session.ts",
        body: [
          "@@ -18,7 +18,9 @@ export function issueSession(user)",
          '-  const token = randomBytes(32).toString("hex");',
          "+  const token = signToken({ sub: user.id, iat: Date.now() });",
          "   await sessions.insert({ userId: user.id, token });"
        ].join("\n")
      })
    ],
    timestampMs: 1730000320000
  })
]

const DEMO_HEARD = "Nova, how is everyone doing?"

const DEMO_ROLL_CALL =
  "Six agents. Two need you: Puck has a question and George wants your approval. Emma hit an error, and Heart finished. Want the rest?"

const agentLine = (agent: Agent, utteranceId: string, text: string): GatewayEvent => ({
  _tag: "UtteranceStarted",
  utteranceId,
  speaker: "agent",
  agentId: agent.id,
  agentName: agent.persona.name,
  threadTitle: agent.title,
  environment: agent.environment,
  colorHex: agent.persona.colorHex,
  accentHex: agent.persona.accentHex,
  movement: agent.persona.movement,
  text,
  canExpandMore: false,
  attachments: [],
  unprompted: true
})

const demoAgent = (id: string) => DEMO_AGENTS.find((a) => a.persona.id === id)!

/**
 * One round of the demo's self-running showcase, as the gateway would send it: the user asks
 * the orchestrator for a roll-call, an agent announces it finished, an agent asks for approval.
 * A step is either a pause (before the round, after the question, after an utterance) or
 * gateway events. `round` keeps utterance ids unique.
 */
export type DemoStep =
  | { readonly _tag: "Events"; readonly events: ReadonlyArray<GatewayEvent> }
  | { readonly _tag: "Pause"; readonly after: "round" | "question" | "utterance" }

export const demoScript = (round: number): ReadonlyArray<DemoStep> => {
  const george = demoAgent("george")
  return [
    { _tag: "Pause", after: "round" },
    {
      _tag: "Events",
      events: [{ _tag: "HostThinking", heardText: DEMO_HEARD, targetHint: null, userSaidId: `demo-you-${round}` }]
    },
    { _tag: "Pause", after: "question" },
    {
      _tag: "Events",
      events: [{
        _tag: "UtteranceStarted",
        utteranceId: `demo-${round}-roll-call`,
        speaker: "host",
        agentId: null,
        agentName: HOST_PERSONA.name,
        threadTitle: "Status",
        environment: "personal",
        colorHex: HOST_PERSONA.colorHex,
        accentHex: HOST_PERSONA.accentHex,
        movement: HOST_MOVEMENT,
        text: DEMO_ROLL_CALL,
        canExpandMore: false,
        attachments: []
      }]
    },
    { _tag: "Pause", after: "utterance" },
    {
      _tag: "Events",
      events: [
        agentLine(demoAgent("heart"), `demo-${round}-heart`, "Heart here. The blog image pipeline is done, and every image is resized.")
      ]
    },
    { _tag: "Pause", after: "utterance" },
    {
      _tag: "Events",
      events: [
        { _tag: "AgentWaiting", agent: george, chime: george.environment, spokenPrompt: george.pending?.summary ?? "" },
        agentLine(george, `demo-${round}-george`, "George here. I need your approval to merge the new session token format.")
      ]
    },
    { _tag: "Pause", after: "utterance" }
  ]
}
