import {
  Agent,
  AgentId,
  HOST_PERSONA,
  NotSpokenAttachment,
  PendingQuestion,
  personaById,
  TranscriptItem
} from "@swa/protocol"
import { Nocturne } from "../theme/Nocturne.ts"

// The seeded agents and transcript of the demo mode (no gateway), also used
// for CI screenshots.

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
    updatedAtMs: 1730000100000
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
    updatedAtMs: 1730000150000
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
    updatedAtMs: 1730000200000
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
    updatedAtMs: 1730000250000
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
    updatedAtMs: 1730000300000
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
    updatedAtMs: 1730000350000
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
    agentName: "Host",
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
