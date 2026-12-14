// QQloop's checks for one task: code review, visual review, or both (QQ-13, src/shared/bible/stages.ts). One QQloop
// stage; inside it the helper and the reviewer agree which checks this task needs, from its topic and what it changed.
// The owner's own choice on the brief card always wins; a task saved before this (the 2 Nov split into Code review and
// Visual review) keeps the checks its ticks set. When the helper and the reviewer disagree, both checks run.
//
// Pure: no Electron, no zod, no files (the renderer and the tests import it). The controller (src/main/qqLoopCore.ts)
// decides once per review loop and records the decision on the loop's state (QQState.mode) and in the thread.

import { qqVisualWork } from './qqReviewKinds'
import { QQ_LABEL } from './bible/names'

export type QQMode = 'code' | 'visual' | 'both'
export const QQ_MODES: readonly QQMode[] = ['code', 'visual', 'both']
// Who settled it: the owner on the card, a task saved before the merge, the helper and reviewer together, the reviewer
// alone (the helper didn't say), or a disagreement (so both run).
export type QQModeBy = 'owner' | 'saved' | 'agreed' | 'reviewer' | 'disagreed'

export interface QQModeView { mode: QQMode; why: string }

export interface QQModeDecision {
  mode: QQMode
  by: QQModeBy
  why: string // one short plain reason
  helper?: QQModeView // what the helper asked for (absent: it didn't say)
  reviewer?: QQModeView // the reviewer's reading of the topic and the changes
  at?: number
}

export const qqModeOf = (v: unknown): QQMode | undefined => (typeof v === 'string' && (QQ_MODES as readonly string[]).includes(v) ? (v as QQMode) : undefined)

export const qqModeHasVisual = (m: QQMode | undefined): boolean => m === 'visual' || m === 'both'
export const qqModeHasCode = (m: QQMode | undefined): boolean => m !== 'visual'

// Both views put together: what either wants runs.
export function qqModeUnion(a: QQMode, b: QQMode): QQMode {
  const code = qqModeHasCode(a) || qqModeHasCode(b)
  const visual = qqModeHasVisual(a) || qqModeHasVisual(b)
  return code && visual ? 'both' : visual ? 'visual' : 'code'
}

export const QQ_MODE_WORDS: Record<QQMode, string> = { code: 'code review', visual: 'visual review', both: 'code and visual review' }

// ---- The reviewer's reading: the task's topic and the files it changed ----

// Only something to look at: pictures, 3D models and textures, video, shaders, and styles.
const PICTURE_FILE = /\.(png|jpe?g|webp|gif|bmp|svg|avif|tiff?|psd|exr|hdr|ktx2|dds|tga)$/i
const MODEL_FILE = /\.(glb|gltf|fbx|obj|blend|usdz?|stl|ply|dae)$/i
const VIDEO_FILE = /\.(mp4|webm|mov|mkv|avi|apng)$/i
const SHADER_FILE = /\.(glsl|wgsl|frag|vert|shader|hlsl|metal)$/i
const STYLE_FILE = /\.(css|scss|sass|less|styl)$/i
// A screen: code that draws what a person sees. It counts as visual only when the topic is about the look.
const SCREEN_FILE = /\.(tsx|jsx|vue|svelte|astro|html?)$/i
// The topic is about how a screen looks (wider than QQ-09's card tick, which only ticks itself for a significant result).
const LOOK_WORDS = /\b(ui|ux|screens?|layouts?|look(?:s|ing)?|style[sd]?|styling|design(?:s|ed)?|redesign(?:s|ed)?|visuals?|appearance|theme[sd]?|colou?rs?|fonts?|spacing|align(?:ment|ed)?|render(?:s|ed|ing)?|animation|animat(?:e|ed|ing)|hud|page|website|css|pixel|icons?|images?|pictures?|textures?|shaders?|lighting|camera|scene|3d)\b/i

// Something among these files can be looked at: a picture, model, video, shader, style or screen.
export const qqHasLookFiles = (files: readonly string[]): boolean =>
  files.some((f) => typeof f === 'string' && (PICTURE_FILE.test(f) || MODEL_FILE.test(f) || VIDEO_FILE.test(f) || SHADER_FILE.test(f) || STYLE_FILE.test(f) || SCREEN_FILE.test(f)))

export interface QQReadingInput {
  original?: string // the owner's own words
  title?: string
  goal?: string
  summary?: string // the helper's summary of this review (its words count for the look, never for the card's tick)
  visualCheck?: boolean // the prompt engineer's call on a significant visual result (QQ-09)
  visualTopic?: boolean // the same, as saved on the task at Confirm
  files?: readonly string[] // what the task changed, plus the files in the review's scope
}

const base = (f: string) => f.split(/[\\/]/).pop() ?? f

export function qqReviewerReading(o: QQReadingInput): QQModeView {
  const files = [...new Set((o.files ?? []).filter((f) => typeof f === 'string' && f.trim()))]
  const topicVisual = o.visualTopic === true || qqVisualWork({ original: o.original, title: o.title, goal: o.goal, ...(typeof o.visualCheck === 'boolean' ? { visualCheck: o.visualCheck } : {}) })
  const lookWords = LOOK_WORDS.test([o.original, o.title, o.goal, o.summary].filter(Boolean).join(' \n '))
  const looks = files.filter((f) => PICTURE_FILE.test(f) || MODEL_FILE.test(f) || VIDEO_FILE.test(f) || SHADER_FILE.test(f) || STYLE_FILE.test(f))
  const screens = files.filter((f) => SCREEN_FILE.test(f))
  const code = files.filter((f) => !looks.includes(f) && !screens.includes(f))
  const name = (list: string[]) => list.slice(0, 2).map(base).join(', ') + (list.length > 2 ? ` and ${list.length - 2} more` : '')
  // Screens are code that draws: on a topic about the look, they need both checks.
  const visualScreens = screens.length > 0 && (topicVisual || lookWords)
  const hasVisual = looks.length > 0 || visualScreens || (topicVisual && !files.length)
  const hasCode = code.length > 0 || screens.length > 0
  if (hasVisual && hasCode) {
    const what = looks.length ? `it changed ${name(looks)}` : `it changed screens (${name(screens)}) on a task about the look`
    return { mode: 'both', why: `${what}, and code (${name([...code, ...screens.filter((s) => !looks.includes(s))])})` }
  }
  if (hasVisual) {
    if (looks.length) return { mode: 'visual', why: `it changed only things to look at (${name(looks)})` }
    if (topicVisual && !files.length) return { mode: 'visual', why: 'the task makes something to look at and no code changed' }
    return { mode: 'both', why: `it changed screens (${name(screens)}) on a task about the look` }
  }
  if (topicVisual) {
    // The topic is a picture, model or animation, but only code changed so far: the result still has to be seen.
    return code.length ? { mode: 'both', why: `the task makes something to look at, and it changed code (${name(code)})` } : { mode: 'visual', why: 'the task makes something to look at' }
  }
  if (!files.length) return { mode: 'code', why: 'nothing it changed is a picture or a screen' }
  return { mode: 'code', why: screens.length ? `it changed screens (${name(screens)}), but nothing about how they look` : `only code changed (${name(code)})` }
}

// ---- Agreeing the checks ----

export interface QQNegotiateInput {
  owner?: QQMode // the owner's own choice on the brief card: always wins
  saved?: QQMode // a task saved before the merge: the checks its ticks set
  helper?: { mode: QQMode; why?: string }
  reviewer: QQModeView
  visualReady: boolean // a visual reviewer is there for this task (not on a model of the owner's own, a Claude account signed in)
  now?: number
}

const clip = (s: string | undefined, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length <= n ? t : `${t.slice(0, n - 1).trimEnd()}…`
}

export function qqNegotiate(o: QQNegotiateInput): QQModeDecision {
  const at = o.now !== undefined ? { at: o.now } : {}
  const helper = o.helper ? { helper: { mode: o.helper.mode, why: clip(o.helper.why, 200) || 'no reason given' } } : {}
  const reviewer = { reviewer: { mode: o.reviewer.mode, why: clip(o.reviewer.why, 200) } }
  if (o.owner) return { mode: o.owner, by: 'owner', why: `the owner chose ${QQ_MODE_WORDS[o.owner]} on the task card`, ...helper, ...reviewer, ...at }
  if (o.saved) return { mode: o.saved, by: 'saved', why: `the task card set ${QQ_MODE_WORDS[o.saved]} before ${QQ_LABEL} agreed its checks`, ...helper, ...reviewer, ...at }
  let d: QQModeDecision
  if (!o.helper) d = { mode: o.reviewer.mode, by: 'reviewer', why: `the reviewer's reading: ${clip(o.reviewer.why, 200)}; the helper didn't say`, ...reviewer, ...at }
  else if (o.helper.mode === o.reviewer.mode) d = { mode: o.reviewer.mode, by: 'agreed', why: `the helper and the reviewer agree: ${clip(o.helper.why || o.reviewer.why, 200)}`, ...helper, ...reviewer, ...at }
  else {
    const mode = qqModeUnion(o.helper.mode, o.reviewer.mode)
    d = { mode, by: 'disagreed', why: `the helper asked for ${QQ_MODE_WORDS[o.helper.mode]} (${clip(o.helper.why, 120) || 'no reason given'}) and the reviewer read ${QQ_MODE_WORDS[o.reviewer.mode]} (${clip(o.reviewer.why, 120)}), so both checks run`, ...helper, ...reviewer, ...at }
  }
  // Nobody can look at pictures for this task (a model of the owner's own, no signed-in Claude account): code only, said plainly.
  if (qqModeHasVisual(d.mode) && !o.visualReady) return { ...d, mode: 'code', why: `${d.why}; but no visual reviewer is available for this task, so code review only` }
  return d
}

// A later review in the same loop: code review can grow to both when the work turns out to have a look (never the
// other way, and never over the owner's or a saved choice, nor once visual review alone is running).
export function qqModeUpgrade(prev: QQModeDecision, next: QQModeDecision): QQModeDecision | undefined {
  if (prev.by === 'owner' || prev.by === 'saved' || prev.mode !== 'code' || !qqModeHasVisual(next.mode)) return undefined
  return { ...next, mode: 'both', why: `code review first, then visual review, because ${next.why}` }
}

const BY_WORDS: Record<QQModeBy, string> = {
  owner: 'the owner’s choice',
  saved: 'set on the task card',
  agreed: 'agreed with the helper',
  reviewer: 'the reviewer’s reading',
  disagreed: 'helper and reviewer disagreed, so both'
}

// One plain line for the thread, the review's result and the report.
export const qqModeLine = (d: QQModeDecision): string => `${QQ_LABEL} checks: ${QQ_MODE_WORDS[d.mode]} (${BY_WORDS[d.by]}). Why: ${clip(d.why, 320)}.`

// A later review of the same task where the helper asks for other checks than the ones agreed at its first review: they
// stay (decided once per loop; only code review can grow to both), and the helper is told so with the reason, instead of
// only being asked for pictures it said its work doesn't have (Evani.Dev, 2026-11-26: a carry-on asked twice for "code"
// on a command-line packer fix and got only "The review found no pictures" both times). Nothing is skipped or accepted:
// the owner's choice on the task card is the one thing that changes them (QQ-13, QQ-02, QQ-04). Null: nothing to say.
export function qqModeKeptLine(d: QQModeDecision, asked: QQMode | undefined): string | null {
  if (!asked || asked === d.mode) return null
  return `${QQ_LABEL} checks stay ${QQ_MODE_WORDS[d.mode]} (${BY_WORDS[d.by]}), not the ${QQ_MODE_WORDS[asked]} you asked for: they were agreed at this task's first review and stay for its later reviews, and only the owner's choice on the task card changes them. Why: ${clip(d.why, 320)}.`
}

// The card's choice, as the owner sees it.
export const QQ_MODE_CHOICES: readonly { value: '' | QQMode; label: string }[] = [
  { value: '', label: 'Agreed with the helper' },
  { value: 'code', label: 'Code only' },
  { value: 'visual', label: 'Visual only' },
  { value: 'both', label: 'Code and visual' }
]
