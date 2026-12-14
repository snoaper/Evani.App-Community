// The Motion tab's shared shapes and helpers (MotionPanel.tsx, src/main/motion*.ts, the agent
// tools in motionTool.ts). A motion project is a folder, <project>/motion/<slug>/, holding
// motion.json (this file's manifest) and the agent's own code: a page that defines
// window.seek(t) and a #stage (the scene contract, src/main/motion-runtime/runtime.js). Preview
// and every export call the same seek(t), so what you see is what you export.
// Pure: no DOM, no Electron, no Node. tests/motion.test.mjs.

import type { DevChatLine } from './evaniDev'
import { isTargetSeconds } from './motionDuration'
import { MOTION_MAX_FPS, MOTION_MAX_SECONDS, frameCount, timeLabel } from './motionTime'

export const MOTION_DIR = 'motion' // inside the project folder
export const MOTION_MANIFEST = 'motion.json'
export const MOTION_STATE_DIR = '.motion' // Evani.App's own: checkpoints (never written by agents)
export const MOTION_EXPORTS_DIR = 'exports'
export const MOTION_MAX_SIDE = 3840
export const MOTION_MIN_SIDE = 16
export const MOTION_MAX_LINES = 40

export type MotionFormat = 'mp4' | 'webm' | 'gif'
export const MOTION_FORMATS: readonly MotionFormat[] = ['mp4', 'webm', 'gif']

// ---- The manifest (motion.json) ----

export interface MotionMarker {
  t: number
  label: string
}

export interface MotionManifest {
  title: string
  width: number
  height: number
  fps: number
  duration: number
  // The length the user asked for when starting the motion, in whole SECONDS (the new-motion form's
  // Duration box, src/shared/motionDuration.ts). A target for the planner, with no upper limit, so it
  // is not capped like `duration` (what plays now, up to MOTION_MAX_SECONDS). Absent in motions made
  // before the box existed and in motions a thread opened.
  targetSeconds?: number
  entry: string // "scene.js" (an ES module; the runtime gives it a page) or an .html page of its own
  background: string
  audio: unknown[] // parsed by motionAudio.ts parseAudioClips (the mix and the timeline's clips)
  markers: MotionMarker[]
}

export const DEFAULT_MANIFEST: MotionManifest = {
  title: 'Untitled motion',
  width: 1920,
  height: 1080,
  fps: 30,
  duration: 8,
  entry: 'scene.js',
  background: '#fff4d6',
  audio: [],
  markers: []
}

const ENTRY = /^(?!.*\.\.)(?!\.)[A-Za-z0-9_\-./]{1,120}\.(m?js|html?)$/
const COLOR = /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,20}|(rgb|rgba|hsl|hsla)\([0-9.,%\s/]{3,60}\)|transparent)$/

const numIn = (x: unknown, a: number, b: number): number | null => (typeof x === 'number' && Number.isFinite(x) && x >= a && x <= b ? x : null)
const text = (x: unknown, n: number): string => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

// motion.json, checked. Anything wrong falls back to the default and is named in plain words, so
// a half-written manifest still previews (the agent sees the problems in motion_status).
export function parseManifest(raw: unknown): { manifest: MotionManifest; problems: string[] } {
  const problems: string[] = []
  const m: MotionManifest = { ...DEFAULT_MANIFEST, audio: [], markers: [] }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { manifest: m, problems: ['motion.json isn’t a JSON object, so the defaults are used.'] }
  const r = raw as Record<string, unknown>
  if (r.title !== undefined) m.title = text(r.title, 120) || DEFAULT_MANIFEST.title
  const side = (key: 'width' | 'height') => {
    if (r[key] === undefined) return
    const v = numIn(r[key], MOTION_MIN_SIDE, MOTION_MAX_SIDE)
    if (v === null) return problems.push(`The ${key} must be a number from ${MOTION_MIN_SIDE} to ${MOTION_MAX_SIDE}; ${m[key]} is used.`)
    // Video encoders want even sides.
    const even = Math.round(v / 2) * 2
    if (even !== v) problems.push(`The ${key} ${v} was rounded to ${even} (videos need even sizes).`)
    m[key] = even
  }
  side('width')
  side('height')
  if (r.fps !== undefined) {
    const v = numIn(r.fps, 1, MOTION_MAX_FPS)
    if (v === null) problems.push(`fps must be from 1 to ${MOTION_MAX_FPS}; ${m.fps} is used.`)
    else m.fps = Math.round(v)
  }
  if (r.duration !== undefined) {
    const v = numIn(r.duration, 0.1, MOTION_MAX_SECONDS)
    if (v === null) problems.push(`duration must be from 0.1 to ${MOTION_MAX_SECONDS} seconds; ${m.duration} is used.`)
    else m.duration = Math.round(v * 1000) / 1000
  }
  if (r.targetSeconds !== undefined) {
    // Optional and never a problem: a bad value is just dropped.
    if (isTargetSeconds(r.targetSeconds)) m.targetSeconds = r.targetSeconds
  }
  if (r.entry !== undefined) {
    if (typeof r.entry === 'string' && ENTRY.test(r.entry) && !r.entry.split('/').some((s) => !s || s.startsWith('.'))) m.entry = r.entry
    else problems.push('entry must be a .js, .mjs or .html file inside the folder; scene.js is used.')
  }
  if (r.background !== undefined) {
    if (typeof r.background === 'string' && COLOR.test(r.background.trim())) m.background = r.background.trim()
    else problems.push('background must be a colour such as #fff4d6.')
  }
  if (r.audio !== undefined) {
    if (Array.isArray(r.audio)) m.audio = r.audio.slice(0, 64)
    else problems.push('audio must be a list of sounds.')
  }
  if (r.markers !== undefined) {
    if (!Array.isArray(r.markers)) problems.push('markers must be a list.')
    else
      for (const k of r.markers.slice(0, 50)) {
        const t = numIn((k as any)?.t, 0, MOTION_MAX_SECONDS)
        if (t === null) continue
        m.markers.push({ t, label: text((k as any)?.label, 60) || timeLabel(t) })
      }
    m.markers.sort((a, b) => a.t - b.t)
  }
  return { manifest: m, problems }
}

export const manifestFrames = (m: Pick<MotionManifest, 'duration' | 'fps'>): number => frameCount(m.duration, m.fps)

// ---- Names ----

export const SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/
export const isSlug = (s: unknown): s is string => typeof s === 'string' && SLUG.test(s)

// "Launch teaser!" -> "launch-teaser"; a name already taken gets -2, -3...
export function slugify(title: string, taken: readonly string[] = []): string {
  const base =
    String(title ?? '')
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/g, '') || 'motion'
  const used = new Set(taken)
  if (!used.has(base)) return base
  for (let i = 2; i < 1000; i++) if (!used.has(`${base}-${i}`)) return `${base}-${i}`
  return `${base}-${Date.now() % 100000}`
}

// A new motion is started from what the user typed, which is usually a request ("Make a motion
// graphic about our sign-in screen") rather than a name. The folder gets a short working title from
// it (the producer gives the video its real title in motion.json); the words themselves go to the
// producer as the brief and are never put on screen as they are.
const REQUEST_LEAD =
  /^(?:(?:please|hey|hi|ok|okay|so|can you|could you|would you|will you|i want|i'd like|i would like|i need|i'd love|we need|we want|let's|lets|help me|(?:you|u) to|(?:you|u) (?:can|could|should))[,\s]+)*(?:(?:make|create|build|produce|do|design|animate|generate|render|put together|show)\s+(?:me\s+|us\s+)?)?(?:(?:a|an|the|some|one)\s+)?(?:(?:short|quick|little|small|new|cool|fun|nice|simple|\d+[\s-]*(?:s|sec|second|seconds|min|minute|minutes))[\s,-]+)*(?:(?:motion[\s-]*graphics?|motion|animation|animated|explainer|teaser|trailer|promo|video|clip|reel|movie|film|ad|advert)[\s,-]+){0,3}(?:(?:about|for|on|of|showing|that shows|explaining|introducing|presenting|to show|to explain)\s+)?/i

export function motionTitleFromBrief(text: string): string {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!raw) return ''
  const rest = raw.replace(REQUEST_LEAD, '').replace(/^[\s,.:;-]+/, '') || raw
  const words = rest.split(' ').filter(Boolean)
  let title = words.slice(0, 6).join(' ').replace(/[\s,.:;!?-]+$/, '')
  if (words.length > 6) title += '…'
  return (title.charAt(0).toUpperCase() + title.slice(1)).slice(0, 80)
}

// ---- Prompts from the tab ----

// A prompt sent from a chosen moment on the timeline carries it as plain context.
export function timestampPrompt(text: string, t: number | null | undefined): string {
  const body = String(text ?? '').trim()
  if (t === null || t === undefined || !Number.isFinite(t) || t < 0) return body
  return `at ${timeLabel(t)}: ${body}`
}

// "at 3.2s: make it red" -> 3.2 (the timeline shows where a prompt was about).
export function promptTime(text: string): number | null {
  const m = /^at (?:(\d+):)?(\d+(?:\.\d+)?)s?:\s/.exec(String(text ?? ''))
  if (!m) return null
  return (m[1] ? Number(m[1]) * 60 : 0) + Number(m[2])
}

// ---- History (checkpoints, src/main/motionHistoryCore.ts) ----

export type MotionWhoKind = 'ai' | 'agent' | 'you' | 'outside'

export interface MotionHistoryEntry {
  id: number
  at: number
  who: string // "Motion AI", "Worker: Build the teaser", "You", "Outside change"
  whoKind: MotionWhoKind
  why: string // the prompt or tool step it came from
  summary: string // "scene.js changed, audio/pop.wav added"
  files: string[] // the paths it changed
  state: 'pending' | 'good' | 'broken'
  error?: string
}

export interface MotionHistory {
  head: number // the entry the files on disk are at (0: none yet)
  canUndo: boolean
  canRedo: boolean
  entries: MotionHistoryEntry[] // oldest first
}

export const EMPTY_HISTORY: MotionHistory = { head: 0, canUndo: false, canRedo: false, entries: [] }

export interface MotionNote {
  id: number
  at: number
  kind: 'change' | 'revert' | 'info' | 'error'
  who?: string
  text: string
}

// ---- What the tab shows ----

export interface MotionSummary {
  slug: string
  title: string
  duration: number
  updatedAt: number
  state?: MotionJobState // how it stands, for the Jobs list
  archivedAt?: number // archived (out of the Jobs list until "Show archived"; nothing is deleted)
}

// ---- The Jobs list (the right-hand panel's past motions) ----
// new: only the starter card so far; worked: Motion AI or a thread made something that plays;
// failed: the last request made nothing, or the version on screen is broken; exported: saved as a video.
export type MotionJobState = 'new' | 'worked' | 'failed' | 'exported'
export const MOTION_JOB_WORD: Record<MotionJobState, string> = { new: 'Not started', worked: 'Worked', failed: 'Failed', exported: 'Exported' }

// The list as shown: newest change first, archived ones only when asked for (then only those).
export function motionJobs(motions: MotionSummary[], archived = false): MotionSummary[] {
  return motions.filter((m) => !!m.archivedAt === archived).sort((a, b) => b.updatedAt - a.updatedAt || a.slug.localeCompare(b.slug))
}

export interface MotionStage {
  state: 'loading' | 'ready' | 'error'
  version: number // the page version this state is about
  error?: string
  where?: string
  logs: { level: 'log' | 'warn' | 'error'; text: string }[]
  mode?: 'dom' | 'canvas'
  sounds?: string[] // code sounds the scene registered (Motion.sound)
  warning?: string // loaded, but something doesn't add up (the scene's length isn't motion.json's)
}

export interface MotionExport {
  file: string // relative to the motion folder: exports/teaser-3.mp4
  format: MotionFormat
  bytes: number
  at: number
  frames: number
  duration: number
  width: number
  height: number
  audio: boolean
  codec: string // "H.264 + AAC", "VP9 + Opus", "GIF"
  note?: string // a fallback taken, in plain words
  lufs?: number
}

export interface MotionJob {
  id: string
  format: MotionFormat
  state: 'running' | 'done' | 'failed' | 'cancelled'
  phase: 'starting' | 'audio' | 'frames' | 'finishing' | 'saving'
  done: number
  total: number
  startedAt: number
  message?: string
  file?: string
  note?: string
  by?: string // who started it: "You" or an agent
  queued?: boolean // waiting for a place in the computer queue
  sections?: number // made in this many sections at the same time
}

export type MotionDriver = { kind: 'ai' } | { kind: 'thread'; agentId: string; title: string }

export interface MotionCurrent {
  slug: string
  dir: string
  title: string
  manifest: MotionManifest
  manifestProblems: string[]
  version: number // bumps on every change on disk (the stage reloads)
  stageUrl: string // http://127.0.0.1:<port>/m/<token>/stage.html (add ?v=<version>)
  files: { rel: string; bytes: number }[]
  history: MotionHistory
  notes: MotionNote[]
  stage: MotionStage
  exports: MotionExport[]
  job: MotionJob | null
  driver: MotionDriver
  // Running helpers (threads) that have worked on this project's motions (Motion tools or edits in a
  // motion folder): the only threads the "Talking to" list offers besides Motion AI.
  helpers?: { id: string; title: string }[]
  // Set while main still takes its first look at the folder (src/main/motionCore.ts, background):
  // the preview shows "Opening the motion…" with this progress and loads the page once it's gone.
  opening?: MotionOpening
}

// How far the first look at a motion's files is (bytes and files).
export interface MotionOpening {
  done: number
  total: number
  files: number
  filesDone: number
}

export interface MotionAiView {
  mode: 'direct' | 'orchestrator'
  note?: string
  running: boolean
  busy: boolean
  doing?: string
  lines: DevChatLine[]
}

// Each motion has its own Motion AI (src/main/motionAgentsCore.ts): one keeps working when you open
// another, and the selector shows a dot by each other motion saying how its AI is doing.
export type MotionAgentStatus = 'working' | 'done' | 'ask' | 'error'
export interface MotionAgentMark {
  status: MotionAgentStatus
  text: string // the dot's tooltip, in plain words
  at: number
}
// How many motions' AIs may work at the same time (across every project).
export const MOTION_MAX_WORKING = 3
export const MOTION_LIMIT_TEXT = `Maximum ${MOTION_MAX_WORKING} motions working at one time. Wait for one to finish or stop it.`

export interface MotionView {
  models?: { key: string; label: string }[]
  selectedModel?: string
  defaultModel?: string
  projectId: string
  motions: MotionSummary[]
  current: MotionCurrent | null
  ai: MotionAiView
  ffmpeg: boolean // a user-installed ffmpeg was found (it can turn a WebM into an MP4)
  agents?: Record<string, MotionAgentMark> // by slug: the other motions' AIs (working, finished, asking, stopped)
  working?: number // motions whose AI is working now, in every project (the limit is MOTION_MAX_WORKING)
}

// The saved sound mix's name: the stage address (its token is new each time a motion is opened, and
// differs per folder, so two projects' "intro" or a reopened motion never share a mix) plus the version.
export const motionMixKey = (stageUrl: string, version: number): string => `${String(stageUrl ?? '').split(/[?#]/)[0]}@${version}`

export const stageSrc =(c: Pick<MotionCurrent, 'stageUrl' | 'version'>, capture = false): string => `${c.stageUrl}?v=${c.version}${capture ? '&capture=1' : ''}`

// ---- Main <-> renderer requests (the hidden MotionHost answers them) ----

// What a stage page said about one version (the preview, or the host's hidden check): it loaded
// (ready, with what it is), it failed (error, where), or a console line (log).
export interface MotionStageMeta {
  width: number
  height: number
  fps: number
  duration: number
  mode: 'dom' | 'canvas'
  sounds: string[]
  sceneDuration?: number // the length the scene's own code gives (the kit's makeStage), when it says
}

// The scene's own length against motion.json's: a sentence when they disagree (more than a frame).
export function durationMismatch(manifestDuration: number, sceneDuration: unknown, fps = 30): string {
  if (typeof sceneDuration !== 'number' || !Number.isFinite(sceneDuration) || !(manifestDuration > 0)) return ''
  if (Math.abs(sceneDuration - manifestDuration) <= 1 / Math.max(1, fps)) return ''
  const s = (n: number) => `${Math.round(n * 100) / 100}s`
  return `The scene's code says it lasts ${s(sceneDuration)} but motion.json says ${s(manifestDuration)}: the timeline, sound and exports use motion.json's ${s(manifestDuration)}, so make the two match.`
}

export interface MotionStageReport {
  version: number
  type: 'ready' | 'error' | 'log'
  meta?: MotionStageMeta
  where?: string
  message?: string
  level?: 'log' | 'warn' | 'error'
  text?: string
}

// The stage page's own messages (window.parent <-> the iframe; every one has motion: 1).
export const isStageMessage = (d: unknown): d is { motion: 1; type: string; [k: string]: unknown } =>
  !!d && typeof d === 'object' && (d as { motion?: unknown }).motion === 1 && typeof (d as { type?: unknown }).type === 'string'

export type MotionRequest =
  | { id: string; kind: 'frame'; projectId: string; slug: string; url: string; t: number; width: number; height: number; fps: number; duration: number }
  // urls: the same stage page on the segment addresses (a long export makes its segments there).
  | { id: string; kind: 'export'; projectId: string; slug: string; url: string; urls?: string[]; workers?: number; format: MotionFormat; manifest: MotionManifest; jobId: string; scale?: number }
  | { id: string; kind: 'cancel'; jobId: string }
  // The memory watch (src/main/motionMemoryWatch.ts) on a running export: swap the `recycle` fullest stages for fresh
  // ones, run one section fewer (`shed`), or end it because memory ran short (`stop`: memoryStopMessage).
  | { id: string; kind: 'memory'; jobId: string; recycle?: number; shed?: boolean; stop?: boolean }
  // Load that version hidden, report ready or error with motionStage, then reply.
  | { id: string; kind: 'check'; projectId: string; slug: string; url: string; version: number }

export type MotionReply =
  | { ok: true; png?: string; width?: number; height?: number; export?: Omit<MotionExport, 'file' | 'bytes' | 'at'> & { uploadId: string } }
  | { ok: false; error: string }

export interface MotionProgress {
  jobId: string
  phase: MotionJob['phase']
  done: number
  total: number
  note?: string
}

export const MOTION_UPDATE = 'motion:update'
export const MOTION_REQUEST = 'motion:request'
export const MOTION_UPLOAD_CHUNK = 2 * 1024 * 1024 // export bytes go to main in pieces this size

export type MotionResult = { ok: true; view: MotionView } | { ok: false; error: string; view?: MotionView }
export type MotionSendResult = { ok: true; to: 'ai' | 'thread'; steered: boolean } | { ok: false; error: string }
export type MotionFileResult = { ok: true; text: string; bytes: number; binary: boolean } | { ok: false; error: string }

// ---- Plain words ----

export const formatLabel = (f: MotionFormat): string => (f === 'mp4' ? 'MP4' : f === 'webm' ? 'WebM' : 'GIF')

export function jobLabel(j: MotionJob): string {
  const pct = j.total > 0 ? Math.min(100, Math.round((j.done / j.total) * 100)) : 0
  if (j.state === 'done') return `${formatLabel(j.format)} saved`
  if (j.state === 'failed') return `The ${formatLabel(j.format)} export failed${j.message ? `: ${j.message}` : '.'}`
  if (j.state === 'cancelled') return 'Export stopped.'
  if (j.queued) return 'Waiting for a place in the computer queue…'
  if (j.phase === 'audio') return 'Mixing the sound…'
  if (j.phase === 'frames') return `Making frames: ${j.done} of ${j.total} (${pct}%)`
  if (j.phase === 'finishing') return 'Putting the video together…'
  if (j.phase === 'saving') return 'Saving…'
  return 'Getting ready…'
}

export function bytesLabel(n: number): string {
  if (!Number.isFinite(n) || n < 0) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

// What a set of changed files reads as in the history: "scene.js changed", "3 files changed".
export function changeSummary(added: string[], changed: string[], removed: string[]): string {
  const parts: string[] = []
  const say = (xs: string[], verb: string) => {
    if (!xs.length) return
    parts.push(xs.length === 1 ? `${xs[0]} ${verb}` : `${xs.length} files ${verb}`)
  }
  say(changed, 'changed')
  say(added, 'added')
  say(removed, 'removed')
  return parts.join(', ') || 'No change'
}

// The Motion tab's music controls (motion:music): what the motion plays as music and why, and the
// optional custom-track maker's state (src/main/motionMusicCore.ts, motionMusicGenCore.ts).
export interface MotionMusicInfo {
  // composed: a piece the Motion AI wrote for this video plays; scoreProblem: its score can't play.
  music: { preset?: string; label?: string; bpm?: number; src?: string; reason?: string; variant?: string; liked?: boolean; composed?: boolean; scoreProblem?: string; song?: boolean } | null
  gen: { installed: boolean; state: 'idle' | 'installing' | 'waiting' | 'making' | 'done' | 'failed'; message: string; progress?: number; rights: string; size: string }
}
