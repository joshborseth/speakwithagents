import { MovementSignature, Persona } from "./Domain.ts"

export const HOST_MOVEMENT = new MovementSignature({
  id: "host-calm",
  breathRate: 0.92,
  tightness: 0.98,
  sparkRate: 0.85,
  twitchiness: 0.55,
  writheSpeed: 0.9
})

export const HOST_PERSONA = new Persona({
  id: "host",
  name: "Host",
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

/** Deterministic persona assignment from a T3 thread ID (can be overridden per entity). */
export const personaForThreadId = (threadId: string): Persona => {
  let hash = 2166136261
  for (let i = 0; i < threadId.length; i++) {
    hash ^= threadId.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  const index = (hash >>> 0) % AGENT_PERSONAS.length
  return AGENT_PERSONAS[index]!
}

export const personaById = (id: string): Persona | undefined =>
  id === HOST_PERSONA.id ? HOST_PERSONA : AGENT_PERSONAS.find((p) => p.id === id)
