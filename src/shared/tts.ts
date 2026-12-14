// EVANI AI's spoken voice: the settings, the voices to choose from, and the plain
// logic around speaking. Pure (no runtime imports), so the main process, the
// window and the Node tests (tests/tts.test.mjs) share it.
//
//   Providers   kokoro: Kokoro-82M, a local neural voice (British voices, one
//                       download of ~330 MB in Settings > Voice, then offline).
//                       Runs in Evani.App's speech process (src/main/tts.ts).
//               system: the computer's own offline voices (Windows: Microsoft
//                       Hazel, Susan, George...), always there, no download.
//               No online voices: nothing EVANI AI says leaves the computer.
//   resolveTessVoice   the voice to use now, falling back (with a note) when
//                      the chosen one isn't available
//   speechText         what to say: markdown and links out, a few names spelled out
//   splitForSpeech     sentence by sentence, so a long reply starts at once
//   trimSilence        Kokoro pads each piece with silence; keep a little

import type { KokoroVoiceMix } from './kokoro'

// ---- Settings (Settings > Voice > EVANI AI's voice; settings.tessVoice) ----

export interface TessVoiceSettings {
  // 'kokoro:<voice id>' (e.g. 'kokoro:bf_emma') or 'system:<voice name>'.
  voice: string
  speed: number // Kokoro voices, 0.7..1.3 (1 = the voice's own pace)
  rate: number // the computer's voices, 0.5..1.5
  pitch: number // the computer's voices, 0.5..1.5
}

// Calm and composed: Emma, a touch slower than her natural pace.
export const TESS_VOICE_DEFAULTS: TessVoiceSettings = {
  voice: 'kokoro:bf_emma',
  speed: 0.95,
  rate: 1,
  pitch: 0.9 // Windows voices go one step lower: a little warmer
}

export const SPEED_RANGE = { min: 0.7, max: 1.3 }
export const RATE_RANGE = { min: 0.5, max: 1.5 }
export const PITCH_RANGE = { min: 0.5, max: 1.5 }

const clamp = (value: unknown, range: { min: number; max: number }, fallback: number) => {
  const n = Number(value)
  return Number.isFinite(n) ? Math.min(range.max, Math.max(range.min, n)) : fallback
}

// The saved settings, with defaults for anything missing or out of range.
export function tessVoiceSettings(settings: { tessVoice?: Partial<TessVoiceSettings> } | null | undefined): TessVoiceSettings {
  const s = settings?.tessVoice ?? {}
  const d = TESS_VOICE_DEFAULTS
  return {
    voice: typeof s.voice === 'string' && /^(kokoro|system):./.test(s.voice) ? s.voice : d.voice,
    speed: clamp(s.speed, SPEED_RANGE, d.speed),
    rate: clamp(s.rate, RATE_RANGE, d.rate),
    pitch: clamp(s.pitch, PITCH_RANGE, d.pitch)
  }
}

export const PREVIEW_LINE = "Good evening. Gauntlet's build finished. Two items are waiting for your review."

// ---- Kokoro (local neural) ----

export interface KokoroVoice {
  id: string // 'bf_emma'
  name: string
  gender: 'female' | 'male'
  accent: string
  note: string
  mix: KokoroVoiceMix
}

const kv = (id: string, name: string, gender: 'female' | 'male', note: string): KokoroVoice => ({
  id,
  name,
  gender,
  accent: 'British',
  note,
  mix: [{ id, weight: 1 }]
})

// Kokoro's British English voices. Its authors grade Emma the best of them;
// she is also the lowest and calmest (median pitch on the preview line: Emma
// 180 Hz, Lily 198, Isabella 222, Alice 235).
export const KOKORO_VOICES: KokoroVoice[] = [
  kv('bf_emma', 'Emma', 'female', 'low and calm (recommended)'),
  kv('bf_lily', 'Lily', 'female', 'a little higher'),
  kv('bf_isabella', 'Isabella', 'female', 'higher and brighter'),
  kv('bf_alice', 'Alice', 'female', 'the highest'),
  {
    id: 'emma_isabella',
    name: 'Emma & Isabella',
    gender: 'female',
    accent: 'British',
    note: 'a blend, between the two',
    mix: [
      { id: 'bf_emma', weight: 0.6 },
      { id: 'bf_isabella', weight: 0.4 }
    ]
  },
  kv('bm_george', 'George', 'male', 'the best graded male voice'),
  kv('bm_fable', 'Fable', 'male', ''),
  kv('bm_lewis', 'Lewis', 'male', ''),
  kv('bm_daniel', 'Daniel', 'male', '')
]

export const kokoroVoice = (id: string) => KOKORO_VOICES.find((v) => v.id === id)

// The model, downloaded once from Hugging Face (pinned revision, checked
// against its published hashes) into Evani.App's app-data folder.
export const KOKORO_MODEL = {
  id: 'kokoro-82m',
  label: 'Kokoro 82M',
  repo: 'onnx-community/Kokoro-82M-v1.0-ONNX',
  revision: '1939ad2a8e416c0acfeecc08a694d14ef25f2231',
  model: 'onnx/model.onnx', // full precision: the best quality, and the fastest on a CPU
  files: [
    'tokenizer.json',
    'onnx/model.onnx',
    ...[...new Set(KOKORO_VOICES.flatMap((v) => v.mix.map((m) => m.id)))].map((id) => `voices/${id}.bin`)
  ],
  approxMB: 330,
  license: 'Apache-2.0'
}

export interface KokoroStatus {
  ready: boolean // downloaded and checked
  downloading: boolean
  bytes?: number
  total?: number
  sizeMB?: number
  error?: string // the last download failed
  engineError?: string // downloaded, but the speech process couldn't run it
}

// ---- The computer's voices (speechSynthesis) ----

export interface SystemVoice {
  name: string
  lang: string
  localService: boolean
  default?: boolean
}

const FEMALE = /\b(hazel|susan|libby|sonia|maisie|zira|aria|jenny|eva|catherine|heera|linda|natasha|clara|emily|hayley|heather|kate|serena|moira|fiona|karen|samantha|tessa|victoria|female)\b/i
const MALE = /\b(george|ryan|thomas|david|mark|guy|james|richard|sean|ravi|daniel|oliver|arthur|alfie|male)\b/i

export function systemVoiceGender(name: string): 'female' | 'male' | undefined {
  if (FEMALE.test(name)) return 'female'
  if (MALE.test(name)) return 'male'
  return undefined
}

const ACCENTS: Record<string, string> = {
  'en-gb': 'British',
  'en-us': 'American',
  'en-au': 'Australian',
  'en-ca': 'Canadian',
  'en-ie': 'Irish',
  'en-in': 'Indian',
  'en-nz': 'New Zealand',
  'en-za': 'South African'
}

export function systemVoiceAccent(lang: string): string | undefined {
  const l = lang.toLowerCase().replace('_', '-')
  return ACCENTS[l] ?? (l.startsWith('en') ? 'English' : undefined)
}

// "Microsoft Hazel - English (United Kingdom)" -> "Microsoft Hazel"
export const systemVoiceName = (name: string) => name.replace(/\s+-\s+.*$/, '').replace(/\s+Desktop$/, '')

// How well a voice suits EVANI AI: British, female, natural-sounding first.
function systemScore(v: SystemVoice): number {
  const lang = v.lang.toLowerCase().replace('_', '-')
  let score = 0
  if (lang === 'en-gb') score += 100
  else if (lang.startsWith('en')) score += 40
  else score -= 200
  const gender = systemVoiceGender(v.name)
  if (gender === 'female') score += 50
  if (gender === 'male') score -= 30
  if (/natural/i.test(v.name)) score += 30
  if (/hazel/i.test(v.name)) score += 10
  if (/libby|sonia/i.test(v.name)) score += 12
  if (/susan/i.test(v.name)) score += 5
  return score
}

// Offline voices only (nothing said may leave the computer), best first.
export function rankSystemVoices(voices: SystemVoice[]): SystemVoice[] {
  return voices
    .filter((v) => v.localService)
    .map((v, i) => ({ v, i, s: systemScore(v) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.v)
}

// ---- Which voice now ----

export type ResolvedVoice =
  | { provider: 'kokoro'; voice: KokoroVoice; speed: number; fallback?: string }
  | { provider: 'system'; voice: SystemVoice | null; rate: number; pitch: number; fallback?: string }

export interface VoiceEnvironment {
  kokoro: Pick<KokoroStatus, 'ready' | 'engineError'> | null // null: not known yet
  systemVoices: SystemVoice[]
}

// The voice EVANI AI speaks with. When the chosen voice can't be used, the best
// other one, with `fallback` saying why (shown in Settings > Voice).
export function resolveTessVoice(settings: TessVoiceSettings, env: VoiceEnvironment): ResolvedVoice {
  const [provider, ...rest] = settings.voice.split(':')
  const id = rest.join(':')
  const ranked = rankSystemVoices(env.systemVoices)
  const system = (voice: SystemVoice | null, fallback?: string): ResolvedVoice => ({
    provider: 'system',
    voice,
    rate: settings.rate,
    pitch: settings.pitch,
    ...(fallback ? { fallback } : {})
  })
  const best = ranked[0] ?? null
  const bestName = best ? systemVoiceName(best.name) : ''
  const noVoices = 'This computer has no offline voices, so EVANI AI can’t speak.'

  if (provider === 'kokoro') {
    const voice = kokoroVoice(id)
    const k = env.kokoro
    if (k?.ready && !k.engineError) {
      if (voice) return { provider: 'kokoro', voice, speed: settings.speed }
      return { provider: 'kokoro', voice: KOKORO_VOICES[0], speed: settings.speed, fallback: `Kokoro has no voice “${id}”; using Emma.` }
    }
    if (!best) return system(null, noVoices)
    const why = !k
      ? `Using ${bestName} until Kokoro is ready.`
      : k.engineError
        ? `Kokoro couldn’t start (${k.engineError}), so EVANI AI uses ${bestName}.`
        : `Kokoro isn’t downloaded yet, so EVANI AI uses ${bestName} until you download it.`
    return system(best, why)
  }

  const chosen = ranked.find((v) => v.name === id)
  if (chosen) return system(chosen)
  if (!best) return system(null, noVoices)
  return system(best, `${systemVoiceName(id) || 'That voice'} isn’t installed on this computer; using ${bestName}.`)
}

// ---- What to say ----

// How the name is said: written in capitals (EVANI AI) a speech engine may spell it out
// letter by letter, so it gets the plain words "Evani" and "A I" instead.
const SPELL: [RegExp, string][] = [
  [/\bEVANI[\s.-]*A\.?\s?I\b/gi, 'Evani A I'],
  [/\bVibeDeck\b/g, 'Vibe Deck'],
  [/\bEvani\.App\b/gi, 'Evani app'],
  [/\bnpm\b/g, 'N P M'],
  [/\bCLI\b/g, 'C L I'],
  [/\bMCP\b/g, 'M C P'],
  [/\bUI\b/g, 'U I'],
  [/\bAPI\b/g, 'A P I']
]

// Plain words from a reply that may contain markdown, links or symbols.
export function speechText(text: string): string {
  let t = String(text ?? '')
    // A web answer's "Sources:" list and its [1] marks are for reading, not saying.
    .replace(/(^|\n)[ \t>*_#-]*sources?[*_]*:[\s\S]*$/i, '')
    .replace(/ ?\[\d{1,2}\]/g, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*+•]|\d+[.)])\s+/gm, '')
    .replace(/(\*\*|__|\*|_|~~)(?=\S)([^*_~]+?)(?<=\S)\1/g, '$2')
    .replace(/\s&\s/g, ' and ')
    .replace(/\s*(?:→|->|=>)\s*/g, ' to ')
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, '')
    .replace(/[ \t]+/g, ' ')
  for (const [re, said] of SPELL) t = t.replace(re, said)
  return t
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => (/[.!?…:;,]$/.test(l) ? l : `${l}.`))
    .join(' ')
    .trim()
}

const ABBREVIATIONS = new Set(['mr', 'mrs', 'ms', 'dr', 'prof', 'st', 'mt', 'etc', 'vs', 'eg', 'ie', 'no', 'jr', 'sr', 'approx', 'inc', 'ltd', 'co'])

// Sentences (each at most `max` characters, longer ones split at a comma or a
// space), so speaking can start after the first one is ready.
export function splitForSpeech(text: string, max = 220): string[] {
  const t = text.replace(/\s+/g, ' ').trim()
  if (!t) return []
  const sentences: string[] = []
  let start = 0
  const re = /[.!?…]+["'’”)\]]*(?=\s+|$)/g
  for (let m = re.exec(t); m; m = re.exec(t)) {
    const end = m.index + m[0].length
    const before = t.slice(start, m.index).split(' ').pop()?.replace(/\./g, '').toLowerCase() ?? ''
    const next = t.slice(end).trimStart()
    if (m[0][0] === '.' && (ABBREVIATIONS.has(before) || /^[a-z]$/i.test(before))) continue // "Mr. Smith", "e.g. this"
    if (m[0][0] === '.' && next && /^[a-z]/.test(next)) continue // "v1.2 is", "... and so on"
    sentences.push(t.slice(start, end).trim())
    start = end
  }
  if (start < t.length) sentences.push(t.slice(start).trim())

  const out: string[] = []
  for (let s of sentences.filter(Boolean)) {
    while (s.length > max) {
      const head = s.slice(0, max)
      let cut = Math.max(head.lastIndexOf(', '), head.lastIndexOf('; '), head.lastIndexOf(': '), head.lastIndexOf(' – '), head.lastIndexOf(' — '))
      if (cut < max * 0.4) cut = head.lastIndexOf(' ')
      if (cut <= 0) cut = max - 1
      out.push(s.slice(0, cut + 1).trim())
      s = s.slice(cut + 1).trim()
    }
    if (s) out.push(s)
  }
  return out
}

// ---- Kokoro's padding ----

// Cut leading and trailing silence down to `keepLead`/`keepTrail` seconds
// (10 ms windows quieter than 3% of the loudest one count as silence).
export function trimSilence(samples: Float32Array, sampleRate: number, keepLead = 0.03, keepTrail = 0.1): Float32Array {
  const win = Math.max(1, Math.round(sampleRate / 100))
  const n = Math.floor(samples.length / win)
  if (n < 3) return samples
  const rms = new Float32Array(n)
  let peak = 0
  for (let w = 0; w < n; w++) {
    let e = 0
    for (let i = w * win; i < (w + 1) * win; i++) e += samples[i] * samples[i]
    rms[w] = Math.sqrt(e / win)
    if (rms[w] > peak) peak = rms[w]
  }
  if (peak <= 1e-4) return samples.subarray(0, 0)
  const th = peak * 0.03
  let first = 0
  while (first < n && rms[first] <= th) first++
  let last = n - 1
  while (last > first && rms[last] <= th) last--
  const from = Math.max(0, first * win - Math.round(keepLead * sampleRate))
  const to = Math.min(samples.length, (last + 1) * win + Math.round(keepTrail * sampleRate))
  return samples.slice(from, to)
}

// The pause between two sentences when they're spoken one after the other.
export const SENTENCE_PAUSE = 0.24
