import { MovementSignature, Persona } from "./Domain.ts"

export const HOST_MOVEMENT = new MovementSignature({
  id: "host-calm",
  breathRate: 0.92,
  tightness: 0.98,
  sparkRate: 0.85,
  twitchiness: 0.55,
  writheSpeed: 0.9
})

/**
 * The orchestrator: the voice the user asks about every agent, and the name they call it by.
 * A gateway may be configured with another name; this is the default the app shows.
 */
export const HOST_PERSONA = new Persona({
  id: "host",
  name: "Nova",
  kokoroVoice: "af_nova",
  lang: "en-us",
  colorHex: "#b0bce8",
  accentHex: "#e6b8cc",
  movement: HOST_MOVEMENT
})

/**
 * Distinct Kokoro voices + Nocturne bioluminescent hues + per-agent creature
 * movement signatures so each T3 thread feels unmistakably alive and distinct.
 */
export const AGENT_PERSONAS: ReadonlyArray<Persona> = [
  new Persona({
    id: "george",
    name: "George",
    kokoroVoice: "bm_george",
    lang: "en-gb",
    colorHex: "#ff8044",
    accentHex: "#ffd1b3",
    movement: new MovementSignature({
      id: "george-heavy",
      breathRate: 0.76,
      tightness: 0.88,
      sparkRate: 0.92,
      twitchiness: 0.72,
      writheSpeed: 0.78
    })
  }),
  new Persona({
    id: "heart",
    name: "Heart",
    kokoroVoice: "af_heart",
    lang: "en-us",
    colorHex: "#f25c8a",
    accentHex: "#ffc4d8",
    movement: new MovementSignature({
      id: "heart-warm",
      breathRate: 1.0,
      tightness: 0.96,
      sparkRate: 1.05,
      twitchiness: 0.62,
      writheSpeed: 1.02
    })
  }),
  new Persona({
    id: "michael",
    name: "Michael",
    kokoroVoice: "am_michael",
    lang: "en-us",
    colorHex: "#52c6f8",
    accentHex: "#c2eeff",
    movement: new MovementSignature({
      id: "michael-steady",
      breathRate: 0.86,
      tightness: 0.91,
      sparkRate: 1.12,
      twitchiness: 0.58,
      writheSpeed: 0.95
    })
  }),
  new Persona({
    id: "puck",
    name: "Puck",
    kokoroVoice: "am_puck",
    lang: "en-us",
    colorHex: "#68dc94",
    accentHex: "#ccf7dd",
    movement: new MovementSignature({
      id: "puck-sparky",
      breathRate: 1.28,
      tightness: 1.02,
      sparkRate: 1.48,
      twitchiness: 1.24,
      writheSpeed: 1.32
    })
  }),
  new Persona({
    id: "bella",
    name: "Bella",
    kokoroVoice: "af_bella",
    lang: "en-us",
    colorHex: "#f5ae52",
    accentHex: "#ffe0b2",
    movement: new MovementSignature({
      id: "bella-fluid",
      breathRate: 1.08,
      tightness: 0.95,
      sparkRate: 1.1,
      twitchiness: 0.75,
      writheSpeed: 1.15
    })
  }),
  new Persona({
    id: "emma",
    name: "Emma",
    kokoroVoice: "bf_emma",
    lang: "en-gb",
    colorHex: "#b088ff",
    accentHex: "#e3d4ff",
    movement: new MovementSignature({
      id: "emma-electric",
      breathRate: 1.14,
      tightness: 0.9,
      sparkRate: 1.38,
      twitchiness: 1.12,
      writheSpeed: 1.22
    })
  }),
  new Persona({
    id: "fenrir",
    name: "Fenrir",
    kokoroVoice: "am_fenrir",
    lang: "en-us",
    colorHex: "#ff6b6b",
    accentHex: "#ffc9c9",
    movement: new MovementSignature({
      id: "fenrir-coiled",
      breathRate: 0.72,
      tightness: 0.85,
      sparkRate: 1.25,
      twitchiness: 1.18,
      writheSpeed: 0.88
    })
  }),
  new Persona({
    id: "alice",
    name: "Alice",
    kokoroVoice: "bf_alice",
    lang: "en-gb",
    colorHex: "#4fd1c5",
    accentHex: "#b2f5ea",
    movement: new MovementSignature({
      id: "alice-crystalline",
      breathRate: 1.02,
      tightness: 0.93,
      sparkRate: 1.18,
      twitchiness: 0.82,
      writheSpeed: 1.06
    })
  })
]

const extraPersona = (
  id: string,
  name: string,
  kokoroVoice: string,
  lang: "en-us" | "en-gb",
  colorHex: string,
  accentHex: string,
  [breathRate, tightness, sparkRate, twitchiness, writheSpeed]: readonly [number, number, number, number, number]
): Persona =>
  new Persona({
    id,
    name,
    kokoroVoice,
    lang,
    colorHex,
    accentHex,
    movement: new MovementSignature({ id: `${id}-signature`, breathRate, tightness, sparkRate, twitchiness, writheSpeed })
  })

/**
 * The rest of the English kokoro-v1.0 voices (af_nova stays with the Host), each with a short,
 * distinct first name that speech-to-text hears reliably. Together with the eight above this gives
 * 27 personas, so the gateway can keep every listed agent's name unique.
 */
const EXTRA_PERSONAS: ReadonlyArray<Persona> = [
  extraPersona("ruby", "Ruby", "af_alloy", "en-us", "#e5484d", "#ffc7c9", [1.04, 0.94, 1.16, 0.86, 1.08]),
  extraPersona("nora", "Nora", "af_aoede", "en-us", "#d6a2f0", "#f2dcfc", [0.94, 0.97, 0.98, 0.6, 0.96]),
  extraPersona("jessica", "Jessica", "af_jessica", "en-us", "#ff9ec4", "#ffe0ec", [1.12, 0.93, 1.22, 0.92, 1.14]),
  extraPersona("kate", "Kate", "af_kore", "en-us", "#7aa7ff", "#d3e2ff", [1.0, 0.92, 1.3, 1.0, 1.1]),
  extraPersona("nicole", "Nicole", "af_nicole", "en-us", "#c9a0ff", "#ebdcff", [0.88, 0.98, 0.9, 0.5, 0.92]),
  extraPersona("river", "River", "af_river", "en-us", "#3fb8af", "#c4f0ec", [0.96, 0.9, 1.02, 0.66, 1.2]),
  extraPersona("sarah", "Sarah", "af_sarah", "en-us", "#f7c948", "#fdedb5", [1.06, 0.96, 1.08, 0.74, 1.0]),
  extraPersona("skye", "Skye", "af_sky", "en-us", "#8fd3fe", "#dcf2ff", [1.18, 1.0, 1.26, 0.96, 1.24]),
  extraPersona("adam", "Adam", "am_adam", "en-us", "#c2703d", "#f0cfb8", [0.8, 0.87, 0.96, 0.7, 0.84]),
  extraPersona("owen", "Owen", "am_echo", "en-us", "#5fa8d3", "#cbe6f5", [0.9, 0.9, 1.06, 0.64, 0.98]),
  extraPersona("eric", "Eric", "am_eric", "en-us", "#9acd32", "#e2f5bd", [1.1, 0.95, 1.2, 1.02, 1.12]),
  extraPersona("liam", "Liam", "am_liam", "en-us", "#20c997", "#c0f2e2", [1.16, 0.97, 1.34, 1.08, 1.18]),
  extraPersona("oscar", "Oscar", "am_onyx", "en-us", "#8892b0", "#d7dbea", [0.74, 0.86, 0.88, 0.62, 0.8]),
  extraPersona("hugo", "Hugo", "am_santa", "en-us", "#e8590c", "#ffd0b5", [0.82, 0.9, 1.0, 0.56, 0.86]),
  extraPersona("grace", "Grace", "bf_isabella", "en-gb", "#f783ac", "#ffd6e5", [0.98, 0.95, 1.04, 0.68, 1.04]),
  extraPersona("lily", "Lily", "bf_lily", "en-gb", "#b5e48c", "#e6f7d6", [1.2, 0.99, 1.28, 1.1, 1.2]),
  extraPersona("daniel", "Daniel", "bm_daniel", "en-gb", "#4c6ef5", "#cdd6fd", [0.84, 0.89, 1.02, 0.6, 0.9]),
  extraPersona("felix", "Felix", "bm_fable", "en-gb", "#fab005", "#feeab0", [1.22, 1.01, 1.4, 1.2, 1.26]),
  extraPersona("lewis", "Lewis", "bm_lewis", "en-gb", "#748ffc", "#d5ddfe", [0.78, 0.88, 0.94, 0.66, 0.82])
]

/** Every agent persona: the original eight first, then the extended set. Names and voices are unique. */
export const ALL_AGENT_PERSONAS: ReadonlyArray<Persona> = [...AGENT_PERSONAS, ...EXTRA_PERSONAS]

/**
 * Persona ids per environment. The two pools are disjoint, so with a Personal and a Work gateway
 * a name always means one agent. Nora is in neither pool: it is one letter from the
 * orchestrator's name, and speech-to-text mixes them up.
 */
const POOL_IDS: Readonly<Record<"personal" | "work", ReadonlyArray<string>>> = {
  personal: ["heart", "bella", "puck", "alice", "ruby", "jessica", "kate", "river", "skye", "adam", "eric", "lily", "felix"],
  work: ["george", "michael", "emma", "fenrir", "nicole", "sarah", "owen", "liam", "oscar", "hugo", "grace", "daniel", "lewis"]
}

/** The personas a gateway of this environment names its agents from. */
export const personasFor = (environment: "personal" | "work"): ReadonlyArray<Persona> =>
  POOL_IDS[environment].map((id) => ALL_AGENT_PERSONAS.find((p) => p.id === id)!)

export const personaById = (id: string): Persona | undefined =>
  id === HOST_PERSONA.id ? HOST_PERSONA : ALL_AGENT_PERSONAS.find((p) => p.id === id)
