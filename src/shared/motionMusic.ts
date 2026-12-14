// Choosing the music for a motion video, without any model call (tests/motionMusic.test.mjs).
//
// Why this exists: every new motion used to start on the same "upbeat" groove at 118 bpm, and the
// agent kept it. Now each built-in music style carries tags (moods, energy, tempo range, tone),
// and chooseMusic scores every style against the video:
//   - its brief and title words (each style has words it fits and words it clashes with),
//   - its palette (dark, bright, pastel or neon colours),
//   - its pace (cuts or beats per second, 0..1) and its length,
//   - what the last 5 videos in the project used (a penalty, strongest for the latest),
//   - likes and rejections: a style rejected in this project is never chosen again unless every
//     style is rejected; a rejection in another project is a mild penalty.
// When nothing clearly fits it takes the closest mood (never one fixed default). The result says
// which style, tempo and variant (seed) it chose and why, so the choice can be seen and debugged.

import { PRESETS, musicVariant } from './motionAudio'

export type MusicTone = 'bright' | 'warm' | 'dark' | 'neon'

export interface MusicStyle {
  preset: string // the motionAudio preset name
  label: string
  moods: string[] // plain words, shown to the agent and the user
  energy: number // 0 calm .. 1 intense
  tempo: [number, number] // bpm range
  tone: MusicTone
  fits: string[] // brief words (stems) that point to it
  clashes: string[] // brief words that point away from it
}

export const MUSIC_STYLES: readonly MusicStyle[] = [
  {
    preset: 'upbeat', label: 'Upbeat groove', moods: ['upbeat', 'happy', 'confident'], energy: 0.7, tempo: [112, 126], tone: 'bright',
    fits: ['launch', 'product', 'feature', 'announce', 'new', 'update', 'release', 'app', 'promo', 'happy', 'upbeat', 'fun', 'social', 'startup', 'win', 'success', 'celebrat', 'summer'],
    clashes: ['sad', 'calm', 'grief', 'memorial', 'horror', 'meditat', 'sleep']
  },
  {
    preset: 'chill', label: 'Chill groove', moods: ['relaxed', 'warm', 'easy-going'], energy: 0.35, tempo: [82, 96], tone: 'warm',
    fits: ['chill', 'relax', 'cafe', 'coffee', 'travel', 'weekend', 'lifestyle', 'recipe', 'cook', 'food', 'vlog', 'tour', 'walkthrough', 'easy', 'sunday', 'beach'],
    clashes: ['hype', 'action', 'sport', 'urgent', 'horror', 'battle']
  },
  {
    preset: 'cinematic', label: 'Cinematic', moods: ['epic', 'dramatic', 'grand'], energy: 0.55, tempo: [80, 100], tone: 'dark',
    fits: ['cinematic', 'epic', 'trailer', 'story', 'journey', 'history', 'documentary', 'hero', 'reveal', 'world', 'vision', 'mission', 'inspir', 'adventure', 'legend', 'game', 'fantasy'],
    clashes: ['cute', 'kids', 'silly', 'chill', 'coffee']
  },
  {
    preset: 'pulse', label: 'Driving pulse', moods: ['driving', 'techy', 'focused'], energy: 0.75, tempo: [118, 130], tone: 'neon',
    fits: ['tech', 'code', 'developer', 'ai', 'data', 'api', 'software', 'cloud', 'cyber', 'security', 'speed', 'fast', 'performance', 'engine', 'automation', 'robot', 'saas', 'dashboard'],
    clashes: ['calm', 'gentle', 'kids', 'wedding', 'memorial']
  },
  {
    preset: 'lofi', label: 'Lo-fi beat', moods: ['laid-back', 'nostalgic', 'cosy'], energy: 0.3, tempo: [70, 86], tone: 'warm',
    fits: ['lofi', 'lo-fi', 'study', 'cosy', 'cozy', 'night', 'rain', 'notes', 'journal', 'tutorial', 'tips', 'learn', 'how', 'guide', 'homework', 'reading', 'book', 'diary', 'retro'],
    clashes: ['epic', 'hype', 'sport', 'action', 'launch']
  },
  {
    preset: 'ambient', label: 'Ambient calm', moods: ['calm', 'spacious', 'peaceful'], energy: 0.1, tempo: [60, 76], tone: 'warm',
    fits: ['calm', 'ambient', 'meditat', 'mindful', 'wellness', 'spa', 'yoga', 'sleep', 'nature', 'space', 'ocean', 'breath', 'peace', 'quiet', 'slow', 'zen', 'health', 'therapy'],
    clashes: ['hype', 'party', 'sport', 'fast', 'action', 'sale', 'launch']
  },
  {
    preset: 'bright', label: 'Bright and clean', moods: ['optimistic', 'clean', 'friendly'], energy: 0.55, tempo: [100, 116], tone: 'bright',
    fits: ['business', 'corporate', 'company', 'team', 'onboard', 'welcome', 'explain', 'explainer', 'service', 'finance', 'bank', 'insurance', 'clean', 'simple', 'friendly', 'school', 'education', 'customer', 'brand', 'pitch', 'launch', 'product', 'feature', 'app'],
    clashes: ['horror', 'dark', 'grief', 'party', 'battle']
  },
  {
    preset: 'tension', label: 'Tension (dark, suspense)', moods: ['suspense', 'mysterious', 'dark'], energy: 0.45, tempo: [76, 92], tone: 'dark',
    fits: ['tension', 'suspense', 'mystery', 'mysterious', 'dark', 'horror', 'thriller', 'crime', 'secret', 'danger', 'warning', 'threat', 'hack', 'scam', 'risk', 'night', 'shadow', 'investigat', 'problem'],
    clashes: ['happy', 'kids', 'wedding', 'party', 'cute', 'celebrat', 'birthday']
  },
  {
    preset: 'playful', label: 'Playful bounce', moods: ['playful', 'quirky', 'cheerful'], energy: 0.6, tempo: [108, 126], tone: 'bright',
    fits: ['playful', 'fun', 'kids', 'children', 'cute', 'pet', 'dog', 'cat', 'toy', 'cartoon', 'silly', 'quirky', 'game', 'puzzle', 'party', 'birthday', 'family', 'emoji', 'sticker', 'candy'],
    clashes: ['serious', 'corporate', 'horror', 'grief', 'memorial', 'epic']
  },
  {
    preset: 'retro', label: 'Retro synthwave', moods: ['retro', 'neon', 'nostalgic'], energy: 0.6, tempo: [96, 112], tone: 'neon',
    fits: ['retro', 'synthwave', '80s', 'eighties', 'neon', 'arcade', 'vintage', 'nostalg', 'pixel', 'vhs', 'cyberpunk', 'night', 'drive', 'car', 'city', 'gaming'],
    clashes: ['kids', 'calm', 'wedding', 'nature']
  },
  {
    preset: 'hype', label: 'Hype (high energy)', moods: ['energetic', 'intense', 'bold'], energy: 0.95, tempo: [126, 140], tone: 'neon',
    fits: ['hype', 'sport', 'fitness', 'gym', 'workout', 'race', 'action', 'extreme', 'energy', 'sale', 'deal', 'black friday', 'countdown', 'esport', 'battle', 'challenge', 'fast', 'power', 'drop', 'tiktok', 'reel'],
    clashes: ['calm', 'gentle', 'sad', 'sleep', 'meditat', 'memorial', 'spa']
  },
  {
    preset: 'gentle', label: 'Gentle and warm', moods: ['gentle', 'heartfelt', 'tender'], energy: 0.2, tempo: [70, 88], tone: 'warm',
    fits: ['gentle', 'heartfelt', 'love', 'wedding', 'family', 'baby', 'thank', 'thanks', 'memory', 'memorial', 'tribute', 'charity', 'community', 'care', 'kind', 'emotional', 'story', 'mother', 'father', 'home', 'garden'],
    clashes: ['hype', 'action', 'horror', 'sport', 'sale', 'tech']
  }
]

export const RECENT_WINDOW = 5 // how many recent videos in the project count against a style

// Words that say how calm or intense the brief is, without naming a style.
const CALM_WORDS = ['calm', 'slow', 'soft', 'gentle', 'relax', 'quiet', 'peace', 'sad', 'emotional', 'sleep', 'tender', 'subtle', 'minimal', 'elegant', 'luxury']
const INTENSE_WORDS = ['fast', 'energ', 'hype', 'bold', 'loud', 'intense', 'exciting', 'punchy', 'quick', 'dynamic', 'urgent', 'action', 'explosive', 'power', 'big']

export interface MusicBrief {
  text?: string // the brief and title, as written
  palette?: string[] // colours (#rgb, #rrggbb) from the design
  pace?: number // 0 slow .. 1 fast (from cuts, beats or the user's words); unset when unknown
  seconds?: number // the video's length
}

export interface MusicHistoryEntry {
  slug: string
  preset: string
  bpm?: number
  seed?: number
  at: number
  reason?: string
  src?: string // a custom track (a file) instead of a style
}

export interface MusicFeedback {
  preset?: string // a style
  src?: string // or a custom track file in a motion
  score?: string // or a piece the Motion AI composed (motionScore.ts scoreKey); never bans a style
  style?: string // a composed piece's closest style
  variant?: string // a composed piece in one line (scoreSummary), so the AI can avoid writing it again
  verdict: 'like' | 'reject'
  at: number
  slug?: string
}

export interface MusicScore {
  preset: string
  score: number
  why: string[]
}

export interface MusicChoice {
  preset: string
  label: string
  bpm: number
  seed: number
  variant: string // "D dorian, i-VII-VI-VII, lofi drums, walk bass, pluck lead"
  score: number
  fallback: boolean // nothing clearly fitted: the closest mood was taken
  forced: boolean // every style was rejected in this project, so the least-bad one was used anyway
  reason: string // one plain sentence: what was chosen and why
  ranking: MusicScore[] // every style, best first (for debugging)
}

export interface MusicContext {
  seedKey: string // the video's own key (its folder name): same key, same variant
  recent?: MusicHistoryEntry[] // this project's choices, oldest first
  feedback?: MusicFeedback[] // this project's likes and rejections
  elsewhere?: MusicFeedback[] // the user's likes and rejections in other projects
  exclude?: string[] // styles to leave out this time (the one the user just turned down)
}

export function hashString(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193)
  h ^= h >>> 15
  h = Math.imul(h, 0x2c1b3c6d)
  h ^= h >>> 12
  return h >>> 0
}

const tokens = (text: string): string[] =>
  String(text ?? '')
    .toLowerCase()
    .replace(/[’']/g, '')
    .split(/[^a-z0-9-]+/)
    .filter((w) => w.length >= 2)

// A stem matches a word that starts with it (celebrat -> celebration); short stems must match whole.
function matches(words: string[], joined: string, stem: string): boolean {
  if (stem.includes(' ')) return joined.includes(stem)
  if (stem.length <= 3) return words.includes(stem)
  return words.some((w) => w.startsWith(stem))
}

function hexToRgb(c: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(c ?? '').trim())
  if (!m) return null
  let h = m[1]
  if (h.length === 3) h = h.split('').map((x) => x + x).join('')
  return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255]
}

// The palette's overall tone: dark, neon (dark with vivid colours), pastel/warm, or bright.
export function paletteTone(palette: string[] | undefined): { tone: MusicTone; words: string } | null {
  const cols = (palette ?? []).map(hexToRgb).filter((x): x is [number, number, number] => !!x)
  if (!cols.length) return null
  let light = 0
  let sat = 0
  let vivid = 0
  for (const [r, g, b] of cols) {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
    const l = (mx + mn) / 2
    const s = mx === mn ? 0 : (mx - mn) / (1 - Math.abs(2 * l - 1))
    light += l
    sat += s
    if (s > 0.6 && l > 0.35 && l < 0.75) vivid++
  }
  light /= cols.length
  sat /= cols.length
  if (light < 0.32 && vivid > 0) return { tone: 'neon', words: 'a dark palette with vivid colours' }
  if (light < 0.32) return { tone: 'dark', words: 'a dark palette' }
  if (light > 0.72 && sat < 0.55) return { tone: 'warm', words: 'a soft, pale palette' }
  return { tone: 'bright', words: 'a bright palette' }
}

const TONE_NEAR: Record<MusicTone, Record<MusicTone, number>> = {
  bright: { bright: 1, warm: 0.5, neon: 0.3, dark: 0 },
  warm: { warm: 1, bright: 0.5, dark: 0.2, neon: 0 },
  dark: { dark: 1, neon: 0.6, warm: 0.2, bright: 0 },
  neon: { neon: 1, dark: 0.6, bright: 0.3, warm: 0 }
}

const styleOf = (preset: string): MusicStyle | undefined => MUSIC_STYLES.find((s) => s.preset === preset)

// Score every style and pick one. Pure and deterministic: the same brief, history and feedback
// always give the same choice.
export function chooseMusic(brief: MusicBrief, ctx: MusicContext): MusicChoice {
  const words = tokens(brief.text ?? '')
  const joined = ` ${words.join(' ')} `
  const seedBase = hashString(ctx.seedKey || brief.text || 'motion')

  // How calm or intense the video is: the brief's words first, then its pace.
  let calm = 0
  let intense = 0
  for (const w of CALM_WORDS) if (matches(words, joined, w)) calm++
  for (const w of INTENSE_WORDS) if (matches(words, joined, w)) intense++
  const wordEnergy = calm || intense ? 0.5 + 0.35 * Math.tanh((intense - calm) / 1.5) : null
  const pace = Number.isFinite(brief.pace) ? Math.max(0, Math.min(1, brief.pace as number)) : null
  let target: number | null = wordEnergy !== null && pace !== null ? (wordEnergy * 2 + pace) / 3 : wordEnergy ?? pace
  // A very short video leans livelier, a long one calmer (easier to listen to for minutes).
  const secs = Number.isFinite(brief.seconds) ? (brief.seconds as number) : null
  const lengthNudge = secs === null ? 0 : secs <= 15 ? 0.1 : secs >= 120 ? -0.1 : 0
  const tone = paletteTone(brief.palette)

  const recent = (ctx.recent ?? []).filter((h) => h.preset).slice(-RECENT_WINDOW)
  const rejectedHere = new Set((ctx.feedback ?? []).filter((f) => f.verdict === 'reject' && f.preset).map((f) => f.preset as string))
  // A later like lifts an earlier rejection (and the other way round): the latest verdict counts.
  const latest = (list: MusicFeedback[] | undefined): Map<string, 'like' | 'reject'> => {
    const m = new Map<string, 'like' | 'reject'>()
    for (const f of [...(list ?? [])].sort((a, b) => a.at - b.at)) if (f.preset) m.set(f.preset, f.verdict)
    return m
  }
  const here = latest(ctx.feedback)
  for (const [p, v] of here) if (v === 'like') rejectedHere.delete(p)
  const away = latest(ctx.elsewhere)
  const exclude = new Set(ctx.exclude ?? [])

  const known = new Set(PRESETS.filter((p) => p.kind === 'music').map((p) => p.name))
  const styles = MUSIC_STYLES.filter((s) => known.has(s.preset))
  let anyFit = false
  const fitting = new Map<string, boolean>()
  const scored = styles.map((s) => {
    const why: string[] = []
    let score = 0
    // brief words
    const hit = s.fits.filter((f) => matches(words, joined, f))
    const clash = s.clashes.filter((f) => matches(words, joined, f))
    if (hit.length) {
      score += Math.min(3, hit.length) * 2
      anyFit = true
      // quote the brief's own word ("meditation"), not the stem it matched ("meditat")
      const said = hit.slice(0, 3).map((stem) => (stem.includes(' ') ? stem : words.find((w) => w.startsWith(stem)) ?? stem))
      why.push(`the brief mentions ${said.map((x) => `"${x}"`).join(', ')}`)
    }
    // the brief naming the style's own mood ("upbeat", "relaxed", "epic") counts extra
    const moodHit = [s.preset, ...s.moods].filter((m) => matches(words, joined, m))
    if (moodHit.length) {
      score += Math.min(2, moodHit.length) * 1.5
      anyFit = true
      if (!hit.length) why.push(`the brief asks for ${moodHit.slice(0, 2).map((x) => `"${x}"`).join(', ')}`)
    }
    if (clash.length) {
      score -= Math.min(2, clash.length) * 2
      why.push(`but ${clash.slice(0, 2).map((x) => `"${x}"`).join(', ')} points away from it`)
    }
    // energy
    let energyFits = false
    if (target !== null) {
      const t = Math.max(0, Math.min(1, target + lengthNudge))
      score += 2 * (1 - 2 * Math.abs(s.energy - t))
      energyFits = Math.abs(s.energy - t) <= 0.2
      if (energyFits) why.push(`its energy suits a ${t < 0.35 ? 'calm' : t > 0.7 ? 'lively' : 'steady'} video`)
    } else if (lengthNudge) {
      score += lengthNudge > 0 ? s.energy * 0.6 : (1 - s.energy) * 0.6
    }
    // palette
    if (tone) {
      const near = TONE_NEAR[tone.tone][s.tone]
      score += 1.5 * near - 0.5
      if (near === 1) why.push(`it matches ${tone.words}`)
    }
    // recent use in this project: the latest counts most
    const lastIdx = recent.map((h) => h.preset).lastIndexOf(s.preset)
    if (lastIdx >= 0) {
      const age = recent.length - 1 - lastIdx // 0 = the latest video
      const pen = Math.max(1, 4 - age * 0.75)
      score -= pen
      why.push(age === 0 ? 'the last video used it' : `one of the last ${RECENT_WINDOW} videos used it`)
    }
    // feedback
    const v = here.get(s.preset)
    if (v === 'like') {
      score += 1
      why.push('you liked it before')
    }
    const w = away.get(s.preset)
    if (w === 'reject' && v !== 'like') {
      score -= 0.75
      why.push('you turned it down in another project')
    } else if (w === 'like') score += 0.3
    // a tiny per-video spread, so two videos with no clues don't land on the same style
    score += ((hashString(`${ctx.seedKey}|${s.preset}`) % 1000) / 1000) * 0.3
    // Does it genuinely suit this video (its words, its mood or its energy), with nothing against it?
    fitting.set(s.preset, !clash.length && (hit.length > 0 || moodHit.length > 0 || energyFits))
    return { preset: s.preset, score: Math.round(score * 1000) / 1000, why }
  })

  // When nothing in the brief pointed anywhere, rank by mood: the closest energy and tone to what
  // we know, or (with nothing at all) the middle of the range, with the per-video spread deciding.
  const fallback = !anyFit
  if (fallback) {
    const t = target !== null ? Math.max(0, Math.min(1, target + lengthNudge)) : 0.55 + lengthNudge
    for (const sc of scored) {
      const s = styleOf(sc.preset) as MusicStyle
      sc.score = Math.round((sc.score + 1.2 * (1 - 2 * Math.abs(s.energy - t))) * 1000) / 1000
      sc.why.push('closest mood to the brief')
    }
  }

  const ranking = [...scored].sort((a, b) => b.score - a.score || a.preset.localeCompare(b.preset))
  const allowed = ranking.filter((r) => !rejectedHere.has(r.preset) && !exclude.has(r.preset))
  const notExcluded = ranking.filter((r) => !exclude.has(r.preset))
  const forced = allowed.length === 0
  let best = allowed[0] ?? notExcluded[0] ?? ranking[0]
  // Back to back: the project's last video's style is skipped whenever another style also suits
  // this one (or nothing clearly fits, so any other style is as good).
  const lastStyle = recent.length ? recent[recent.length - 1].preset : null
  if (!forced && best.preset === lastStyle) {
    const alt = allowed.find((r) => r.preset !== lastStyle && (fallback || fitting.get(r.preset)))
    if (alt) {
      best = alt
      best.why.push('the closest match was used by the last video here')
    }
  }
  const style = styleOf(best.preset) as MusicStyle

  // Tempo inside the style's range: the video's energy (or pace) and the variant decide.
  const span = style.tempo[1] - style.tempo[0]
  const lean = target !== null ? Math.max(0, Math.min(1, target + lengthNudge)) : (hashString(`${ctx.seedKey}|bpm`) % 1000) / 1000
  const bpm = Math.round(style.tempo[0] + span * (0.25 + 0.5 * lean))
  const seed = (seedBase ^ hashString(best.preset)) >>> 0
  const v = musicVariant(best.preset, seed)
  const variant = v ? `${v.key}, ${v.progression}, ${v.drums} drums, ${v.bass} bass, ${v.lead} lead` : best.preset

  const because = best.why.filter((x) => !x.startsWith('but ') && !x.includes('used it') && !x.includes('turned it down'))
  const reason = forced
    ? `"${style.label}" was used although you turned it down here, because every style has been turned down in this project.`
    : fallback
      ? `Nothing in the brief clearly pointed to a style, so "${style.label}" was picked as the closest mood${recent.length ? ', skipping what recent videos used' : ''}.`
      : `"${style.label}" (${style.moods.join(', ')}) because ${because.join(', and ') || 'it scored best'}.`
  return { preset: best.preset, label: style.label, bpm, seed, variant, score: best.score, fallback, forced, reason, ranking }
}

// The palette and pace a motion's design shows: its background and every #colour in its code, and
// how often it cuts (markers per second). Cheap text reading; no rendering.
export function designOf(o: { background?: string; code?: string; markers?: number; duration?: number }): Pick<MusicBrief, 'palette' | 'pace' | 'seconds'> {
  const palette: string[] = []
  if (o.background) palette.push(o.background)
  const seen = new Set<string>()
  for (const m of String(o.code ?? '').matchAll(/#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/g)) {
    const c = m[0].toLowerCase()
    if (seen.has(c)) continue
    seen.add(c)
    palette.push(c)
    if (seen.size >= 24) break
  }
  const out: Pick<MusicBrief, 'palette' | 'pace' | 'seconds'> = {}
  if (palette.length) out.palette = palette
  if (Number.isFinite(o.duration) && (o.duration as number) > 0) {
    out.seconds = o.duration
    if (Number.isFinite(o.markers) && (o.markers as number) > 1) out.pace = Math.max(0, Math.min(1, ((o.markers as number) / (o.duration as number)) / 0.5))
  }
  return out
}

// The agent's guide to the music: one line per style with its tags (constant text: it goes into
// the prompt cache).
export function musicCatalogueLines(): string[] {
  return MUSIC_STYLES.map((s) => `${s.preset}: ${s.label}; ${s.moods.join(', ')}; energy ${Math.round(s.energy * 10)}/10; ${s.tempo[0]}-${s.tempo[1]} bpm; ${s.tone} tone`)
}
