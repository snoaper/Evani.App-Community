// The Motion tab's own bookkeeping for one project's motion folders, without Electron (motion.ts
// wires it to the window, the AI session and the agent tools; tests/motionCore.test.mjs drives it).
//
//   - Motion folders: <project>/motion/<slug>/ with motion.json and the agent's own code. A new one
//     starts from a small template (a scene.js on the motion kit, music chosen for its brief and a pop).
//   - The session for the folder on screen: a version number the stage page reloads on, one
//     checkpoint per agent step (motionHistoryCore.ts) with who made it and why, the stage's
//     ready / error per version (which marks a checkpoint good or broken), notes, and a watcher
//     that checkpoints outside changes once they settle (300 ms).
//   - The tab's AI: where it may read and write (checkMotionTool), its constant system prompt,
//     the folder's frozen context (motionPrefix) and the per-turn <now> line.
//   - The exports list (.motion/exports.json) and the next free export name.

import fs from 'node:fs'
import path from 'node:path'
import {
  DEFAULT_MANIFEST,
  MOTION_DIR,
  MOTION_EXPORTS_DIR,
  MOTION_MANIFEST,
  MOTION_STATE_DIR,
  durationMismatch,
  isSlug,
  parseManifest,
  slugify,
  type MotionCurrent,
  type MotionExport,
  type MotionHistoryEntry,
  type MotionJobState,
  type MotionManifest,
  type MotionNote,
  type MotionOpening,
  type MotionStage,
  type MotionStageReport,
  type MotionSummary,
  type MotionWhoKind
} from '../shared/motion'
import type { DevChatLine } from '../shared/evaniDev'
import { PRESETS } from '../shared/motionAudio'
import { chooseMusic, musicCatalogueLines, type MusicChoice } from '../shared/motionMusic'
import { MOTION_SCORE_GUIDE } from '../shared/motionScore'
import { MOTION_SONG_GUIDE } from '../shared/motionSong'
import { pickMusic, recordChoice } from './motionMusicCore'
import { isTargetSeconds } from '../shared/motionDuration'
import { MOTION_PRODUCER_RULES } from '../shared/motionProducer'
import { createMotionHistory, trackedFiles } from './motionHistoryCore'

export const SETTLE_MS = 300
export const MAX_NOTES = 30
export const MAX_LOGS = 30
export const MAX_WRITE_FILES = 20
export const MAX_WRITE_BYTES = 2 * 1024 * 1024 // one file written through motion_write
export const STAGE_WAIT_MS = 15_000
export const KIT_COPY = `${MOTION_STATE_DIR}/kit/engine.js` // a read-only copy of the kit for the agent to read
export const SONG_KIT_COPY = `${MOTION_STATE_DIR}/kit/song.js` // and of Evani.motion Audio's song builder

const one = (s: unknown, n: number): string => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

// ---- Motion folders ----

export const motionsDir = (projectPath: string): string => path.join(projectPath, MOTION_DIR)
export const motionDir = (projectPath: string, slug: string): string => path.join(motionsDir(projectPath), slug)

export function readManifest(dir: string): { manifest: MotionManifest; problems: string[] } {
  let text: string
  try {
    text = fs.readFileSync(path.join(dir, MOTION_MANIFEST), 'utf8')
  } catch {
    return { manifest: { ...DEFAULT_MANIFEST, audio: [], markers: [] }, problems: ['motion.json is missing, so the defaults are used.'] }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text.replace(/^﻿/, ''))
  } catch (e) {
    return { manifest: { ...DEFAULT_MANIFEST, audio: [], markers: [] }, problems: [`motion.json isn’t valid JSON (${one((e as Error).message, 120)}), so the defaults are used.`] }
  }
  return parseManifest(raw)
}

// When a folder last changed: its manifest, its entry or its newest checkpoint.
function updatedAt(dir: string): number {
  let at = 0
  for (const rel of [MOTION_MANIFEST, 'scene.js', 'index.html', `${MOTION_STATE_DIR}/history/index.json`]) {
    try {
      at = Math.max(at, fs.statSync(path.join(dir, ...rel.split('/'))).mtimeMs)
    } catch {
      // Not there.
    }
  }
  return Math.round(at)
}

// The project's motions, newest first. A folder counts when it has a motion.json.
export function listMotions(projectPath: string): MotionSummary[] {
  let names: fs.Dirent[]
  try {
    names = fs.readdirSync(motionsDir(projectPath), { withFileTypes: true })
  } catch {
    return []
  }
  const out: MotionSummary[] = []
  for (const e of names) {
    if (!e.isDirectory() || !isSlug(e.name)) continue
    const dir = motionDir(projectPath, e.name)
    if (!fs.existsSync(path.join(dir, MOTION_MANIFEST))) continue
    const { manifest } = readManifest(dir)
    const archivedAt = motionArchivedAt(dir)
    out.push({ slug: e.name, title: manifest.title, duration: manifest.duration, updatedAt: updatedAt(dir), state: motionJobState(dir), ...(archivedAt ? { archivedAt } : {}) })
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt || a.slug.localeCompare(b.slug))
}

// ---- Jobs: how each motion stands, and archiving (.motion/archived.json; nothing is deleted) ----

const archiveFile = (dir: string) => path.join(dir, MOTION_STATE_DIR, 'archived.json')

export function motionArchivedAt(dir: string): number | null {
  try {
    const at = Number(JSON.parse(fs.readFileSync(archiveFile(dir), 'utf8'))?.at)
    return Number.isFinite(at) && at > 0 ? at : null
  } catch {
    return null
  }
}

// Archive (on) or bring back (off) one motion. Only the small marker file changes; the motion's
// folder, history, chat and exports stay as they are. False when there's no such motion.
export function setMotionArchived(projectPath: string, slug: string, on: boolean, now = Date.now()): boolean {
  if (!isSlug(slug)) return false
  const dir = motionDir(projectPath, slug)
  if (!fs.existsSync(path.join(dir, MOTION_MANIFEST))) return false
  const file = archiveFile(dir)
  if (!on) {
    try {
      fs.rmSync(file, { force: true })
    } catch {
      return false
    }
    return true
  }
  ensureStateIgnored(dir)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ at: now }))
  fs.renameSync(tmp, file)
  return true
}

// ---- The job's own record (.motion/job.json): its brief and the projects it is linked to ----
// Evani.App's own (agents never write .motion/), so a Motion AI can't widen its own folders: the
// read-only rule for other projects (motionAiSessionCore.ts) reads "what this motion is about" here.

export interface MotionRecord {
  brief?: string
  about?: string[] // other projects this motion is about: their ids, names or folders
}

const recordFile = (dir: string) => path.join(dir, MOTION_STATE_DIR, 'job.json')

export function readMotionRecord(dir: string): MotionRecord {
  try {
    const raw = JSON.parse(fs.readFileSync(recordFile(dir), 'utf8'))
    const brief = typeof raw?.brief === 'string' && raw.brief.trim() ? one(raw.brief, 4000) : ''
    const about = Array.isArray(raw?.about) ? raw.about.filter((x: unknown): x is string => typeof x === 'string' && !!x.trim()).map((x: string) => x.trim()).slice(0, 20) : []
    return { ...(brief ? { brief } : {}), ...(about.length ? { about } : {}) }
  } catch {
    return {}
  }
}

export function writeMotionRecord(dir: string, record: MotionRecord): void {
  ensureStateIgnored(dir)
  const file = recordFile(dir)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n')
  fs.renameSync(tmp, file)
}

// Read again only when one of its files changed (the tab asks on every change it shows).
const jobStateCache = new Map<string, { key: string; state: MotionJobState }>()
const JOB_STATE_FILES = ['history/index.json', 'chat.json', 'exports.json']

export function motionJobState(dir: string): MotionJobState {
  const files = JOB_STATE_FILES.map((rel) => path.join(dir, MOTION_STATE_DIR, ...rel.split('/')))
  const key = files
    .map((f) => {
      try {
        const s = fs.statSync(f)
        return `${s.mtimeMs}:${s.size}`
      } catch {
        return '-'
      }
    })
    .join('|')
  const cacheKey = path.resolve(dir).toLowerCase()
  const have = jobStateCache.get(cacheKey)
  if (have?.key === key) return have.state
  const read = (f: string): any => {
    try {
      return JSON.parse(fs.readFileSync(f, 'utf8'))
    } catch {
      return null
    }
  }
  const index = read(files[0])
  const entries: { id?: unknown; state?: unknown }[] = Array.isArray(index?.entries) ? index.entries : []
  const head = entries.find((e) => e?.id === index?.head) ?? entries[entries.length - 1]
  const chatLines: { who?: unknown; bad?: unknown }[] = Array.isArray(read(files[1])?.lines) ? read(files[1]).lines : []
  const last = chatLines[chatLines.length - 1]
  const exported = readExports(dir).length > 0
  const state: MotionJobState =
    (last?.who === 'note' && last.bad === true) || head?.state === 'broken' ? 'failed' : exported ? 'exported' : entries.length > 1 ? 'worked' : 'new'
  jobStateCache.set(cacheKey, { key, state })
  return state
}

// The template a new motion starts from: a placeholder card on the motion kit, so the first preview
// shows something and the agent sees the contract in use.
// `music`: the style, tempo and variant chosen for this motion (motionMusicCore.ts pickMusic); without
// one, the title alone picks it (never one fixed default).
export function templateFiles(title: string, targetSeconds?: number, music?: { preset: string; bpm: number; seed: number }): { manifest: Record<string, unknown>; scene: string } {
  const name = one(title, 120) || DEFAULT_MANIFEST.title
  const m = music ?? chooseMusic({ text: name, ...(isTargetSeconds(targetSeconds) ? { seconds: targetSeconds } : {}) }, { seedKey: slugify(name, []) })
  const manifest = {
    title: name,
    width: 1920,
    height: 1080,
    fps: 30,
    duration: 8,
    // The length the user asked for (whole seconds); the 8 s above is only the placeholder card's.
    ...(isTargetSeconds(targetSeconds) ? { targetSeconds } : {}),
    entry: 'scene.js',
    background: DEFAULT_MANIFEST.background,
    audio: [
      { id: 'music', kind: 'music', preset: m.preset, bpm: m.bpm, seed: m.seed, at: 0, gain: 0.6, fadeOut: 1 },
      { id: 'pop', kind: 'sfx', preset: 'pop', at: 1.2, gain: 0.8 }
    ],
    markers: [{ t: 1.2, label: 'Tag pops in' }]
  }
  // A placeholder until the producer has planned the film: never the user's words as a headline
  // (they are usually a request, "Make a motion graphic about...", not copy for the screen).
  const scene = `// ${name.replace(/[\r\n]/g, ' ')}: a motion graphic for Evani.App's Motion tab.
// A placeholder until the film is planned. Everything follows the time t: window.seek(t) draws the
// moment t (seconds). makeStage from the kit sets up #stage and seek(t) from the scenes below; each
// scene's update gets its own local time.
import { makeStage, headline, pill, paper, blob, drift, pop, C } from '/kit/engine.js'

const duration = 8
const scenes = [{ id: 'intro', start: 0, end: duration }]

makeStage({
  scenes,
  duration,
  build: ([intro]) => {
    paper(intro)
    const dots = [blob(intro, 220, C.pink, 1500, 120), blob(intro, 140, C.lime, 1640, 760), blob(intro, 90, C.blue, 220, 840)]
    const title = headline(intro, [[{ t: 'A new film', mark: C.yellow }], 'starts here'], { x: 140, y: 360, size: 120 })
    const tag = pill(intro, 'Planning the scenes…', { size: 34 })
    tag.style.left = '150px'
    tag.style.top = '700px'
    return [
      (lt) => {
        dots.forEach((d, i) => drift(d, lt, 0.1 + i * 0.12, i))
        title.update(lt, 0.3)
        pop(tag, lt, 1.2)
      }
    ]
  }
})
`
  return { manifest, scene }
}

// A new motion folder from the template, with music chosen for its brief (or title), avoiding what
// the project's last videos used and what the user turned down; the choice and its reason go into
// the project's music book (motion/.motion/music.json). Returns its slug and folder.
export function createMotion(projectPath: string, title: string, targetSeconds?: number, brief?: string): { slug: string; dir: string; music: MusicChoice } {
  const root = motionsDir(projectPath)
  fs.mkdirSync(root, { recursive: true })
  if (fs.lstatSync(root).isSymbolicLink()) throw Error('Choose a motion folder inside the project, without links.')
  let taken: string[] = []
  try {
    taken = fs.readdirSync(root)
  } catch {
    // None yet.
  }
  const slug = slugify(title, taken.map((n) => n.toLowerCase()))
  const dir = motionDir(projectPath, slug)
  fs.mkdirSync(dir, { recursive: true })
  const words = one(brief, 4000)
  const music = pickMusic(projectPath, { slug, title, ...(words ? { brief: words } : {}), ...(isTargetSeconds(targetSeconds) ? { seconds: targetSeconds } : {}) })
  const t = templateFiles(title, targetSeconds, music)
  fs.writeFileSync(path.join(dir, MOTION_MANIFEST), JSON.stringify(t.manifest, null, 2) + '\n')
  fs.writeFileSync(path.join(dir, 'scene.js'), t.scene)
  ensureStateIgnored(dir)
  try {
    // The brief, for "what is this motion about" (other projects stay read-only unless it is about them).
    if (words) writeMotionRecord(dir, { brief: words })
  } catch {
    // Without it, other projects simply stay read-only.
  }
  try {
    recordChoice(projectPath, slug, music, 'new', words || title)
  } catch {
    // The record is for seeing and debugging the choice; the motion is made either way.
  }
  return { slug, dir, music }
}

// Evani.App's own folder inside a motion stays out of the user's git.
export function ensureStateIgnored(dir: string): void {
  const state = path.join(dir, MOTION_STATE_DIR)
  try {
    fs.mkdirSync(state, { recursive: true })
    const ignore = path.join(state, '.gitignore')
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n')
  } catch {
    // Only tidiness.
  }
}

// The kit, copied where the agent can read it (the app's own copy isn't in the project).
export function ensureKitCopy(dir: string, kit: string, rel: string = KIT_COPY): void {
  const file = path.join(dir, ...rel.split('/'))
  try {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === kit) return
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, kit)
  } catch {
    // The agent can still use the kit; it just can't read its source.
  }
}

// ---- Paths agents may write (the tab's AI and motion_write) ----

const BLOCKED = new Set([MOTION_STATE_DIR, MOTION_EXPORTS_DIR, 'node_modules', '.git'])
const SECRET = /^(\.env(\..*)?|\.git-credentials|\.netrc|_netrc|\.npmrc|\.pypirc|\.pgpass|id_(rsa|ed25519|ecdsa|dsa)(\..*)?|credentials(\..*)?)$|\.(pem|key|p12|pfx|kdbx|keystore|jks)$/i
// Folders that hold keys and logins: nothing under them is read.
const SECRET_DIR = /^\.(ssh|aws|gnupg|azure|kube|docker)$/i
const secretPath = (rel: string): boolean => {
  const segs = rel.split('/').filter(Boolean)
  return SECRET.test(segs[segs.length - 1] ?? '') || segs.some((s) => SECRET_DIR.test(s))
}

// A path inside the motion folder that may be written: the clean relative path, or why not.
export function writableRel(raw: string): { ok: true; rel: string } | { ok: false; reason: string } {
  const rel = String(raw ?? '').replace(/\\/g, '/').replace(/^\.\/+/, '')
  if (!rel || rel.length > 200) return { ok: false, reason: 'Give a file path inside the motion folder, like scene.js.' }
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return { ok: false, reason: `${rel}: use a path relative to the motion folder, like scene.js.` }
  const segs = rel.split('/')
  if (segs.some((s) => !s || /[. ]$/.test(s))) return { ok: false, reason: `${rel}: only plain paths inside the motion folder.` }
  if (BLOCKED.has(segs[0].toLowerCase()) || segs.some((s) => s.startsWith('.') || s.toLowerCase() === 'node_modules')) return { ok: false, reason: `${rel}: ${MOTION_STATE_DIR}/ and ${MOTION_EXPORTS_DIR}/ are Evani.App’s own, and hidden files are never written.` }
  if (SECRET.test(segs[segs.length - 1])) return { ok: false, reason: `${rel}: that kind of file holds secrets and is never written here.` }
  if (/[<>:"|?*\u0000-\u001f]/.test(rel)) return { ok: false, reason: `${rel}: the name has characters files can’t have.` }
  return { ok: true, rel }
}

// A Codex save crosses out of its read-only sandbox through this handler. Check the
// existing directory chain too, so a link cannot redirect a relative save into a different film.
function linkedDestination(dir: string, rel: string): boolean {
  let at = path.dirname(dir)
  for (const part of [path.basename(dir), ...rel.split('/')]) {
    at = path.join(at, part)
    try {
      if (fs.lstatSync(at).isSymbolicLink()) return true
    } catch (e) {
      return (e as NodeJS.ErrnoException).code !== 'ENOENT'
    }
  }
  return false
}

// motion_write: every file checked first, then each written (temp file, then renamed).
export function writeMotionFiles(dir: string, files: unknown): { ok: true; written: string[] } | { ok: false; reason: string } {
  if (!Array.isArray(files) || !files.length) return { ok: false, reason: 'Give at least one file: [{ path, content }].' }
  if (files.length > MAX_WRITE_FILES) return { ok: false, reason: `At most ${MAX_WRITE_FILES} files per call.` }
  const plan: { rel: string; content: string }[] = []
  for (const f of files) {
    const r = writableRel((f as { path?: unknown })?.path as string)
    if (!r.ok) return r
    const content = (f as { content?: unknown })?.content
    if (typeof content !== 'string') return { ok: false, reason: `${r.rel}: content must be the file’s text.` }
    if (Buffer.byteLength(content) > MAX_WRITE_BYTES) return { ok: false, reason: `${r.rel} is over 2 MB; split it up.` }
    if (linkedDestination(dir, r.rel)) return { ok: false, reason: 'Choose a path without links inside this motion.' }
    plan.push({ rel: r.rel, content })
  }
  const written: string[] = []
  for (const f of plan) {
    const abs = path.join(dir, ...f.rel.split('/'))
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    const tmp = `${abs}.${process.pid}.motion-tmp`
    fs.writeFileSync(tmp, f.content, { flag: 'wx' })
    fs.renameSync(tmp, abs)
    written.push(f.rel)
  }
  return { ok: true, written }
}

// ---- The tab's AI ----

export const MOTION_AI_SERVER = 'motion_ai'
export const MOTION_AI_TOOLS = ['motion_frame', 'motion_status', 'motion_add_picture'] as const
export const MOTION_AI_TOOL_NAMES = MOTION_AI_TOOLS.map((t) => `mcp__${MOTION_AI_SERVER}__${t}`)
export const MOTION_AI_BUILTINS = ['Read', 'Glob', 'Grep', 'Edit', 'Write'] as const
const READS = new Set(['Read', 'Glob', 'Grep'])
const WRITES = new Set(['Edit', 'Write'])

export interface MotionPlace {
  root: string // the project folder: readable
  dir: string // the motion folder: writable (the session's cwd)
}

function inside(base: string, p: string): string | null {
  const rel = path.relative(path.resolve(base), path.resolve(base, p))
  if (rel === '') return ''
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null
  return rel.split(path.sep).join('/')
}

function pathOf(tool: string, input: Record<string, unknown>, cwd: string): string {
  if (tool === 'Glob') {
    if (typeof input.path === 'string' && input.path) return path.resolve(cwd, input.path)
    const pattern = typeof input.pattern === 'string' ? input.pattern : ''
    if (path.isAbsolute(pattern)) return path.resolve(pattern.split(/[*?[{]/)[0] || cwd)
    return cwd
  }
  if (tool === 'Grep') return typeof input.path === 'string' && input.path ? path.resolve(cwd, input.path) : cwd
  return typeof input.file_path === 'string' ? path.resolve(cwd, input.file_path) : ''
}

// Every tool call of the tab's AI, checked (PreToolUse and canUseTool): its two MCP tools; reads
// anywhere in the project (never secrets); writes only inside the motion folder, never in
// .motion/, exports/ or hidden names. No shell, no web.
export function checkMotionTool(place: MotionPlace, tool: string, input: Record<string, unknown>): { ok: true } | { ok: false; reason: string } {
  if (MOTION_AI_TOOL_NAMES.includes(tool)) return { ok: true }
  if (!READS.has(tool) && !WRITES.has(tool)) return { ok: false, reason: `${tool} isn’t available here: use Read, Glob, Grep, Edit, Write, motion_frame or motion_status.` }
  const p = pathOf(tool, input ?? {}, place.dir)
  if (!p) return { ok: false, reason: 'No file path given.' }
  const inRoot = inside(place.root, p)
  const inDir = inside(place.dir, p)
  if (inRoot === null && inDir === null) return { ok: false, reason: 'Only files inside the project folder can be read.' }
  if (secretPath(inRoot ?? inDir ?? '') || secretPath(inDir ?? '')) return { ok: false, reason: 'That file holds secrets and is never read or written here.' }
  if (tool === 'Grep' && inDir === null) {
    // Grep shows file contents, and a folder search would reach .env files and keys too: outside
    // the motion folder it searches one file at a time.
    let file = false
    try {
      file = fs.statSync(p).isFile()
    } catch {
      // not there: Grep finds nothing anyway
    }
    if (!file) return { ok: false, reason: 'Grep searches the motion folder or one file. To look across the project, find files with Glob, then Read or Grep one of them.' }
  }
  if (READS.has(tool)) return { ok: true }
  if (inDir === null || inDir === '') return { ok: false, reason: 'Only files inside the motion folder can be changed.' }
  const w = writableRel(inDir)
  return w.ok ? { ok: true } : { ok: false, reason: w.reason }
}

export const MAX_PICTURE_BYTES = 20 * 1024 * 1024
const PICTURE = /\.(png|jpe?g|webp|gif|svg|avif)$/i

// motion_add_picture: a picture from anywhere in the project (a screenshot, a logo) copied into the
// motion folder, so the film can show the real thing (the stage only serves the motion folder).
export function copyPicture(place: MotionPlace, from: unknown, to: unknown): { ok: true; rel: string } | { ok: false; reason: string } {
  const src = typeof from === 'string' && from.trim() ? path.resolve(place.root, from.trim()) : ''
  if (!src) return { ok: false, reason: 'Give the picture’s path in the project.' }
  if (inside(place.root, src) === null) return { ok: false, reason: 'Only pictures inside the project folder can be used.' }
  if (!PICTURE.test(src)) return { ok: false, reason: 'Only pictures (png, jpg, webp, gif, svg, avif) can be added this way.' }
  let size: number
  try {
    const real = fs.realpathSync(src)
    if (inside(fs.realpathSync(place.root), real) === null) return { ok: false, reason: 'Only pictures inside the project folder can be used.' }
    const st = fs.statSync(real)
    if (!st.isFile()) return { ok: false, reason: 'That isn’t a file.' }
    size = st.size
  } catch {
    return { ok: false, reason: 'There’s no picture there.' }
  }
  if (size > MAX_PICTURE_BYTES) return { ok: false, reason: 'That picture is over 20 MB.' }
  const want = typeof to === 'string' && to.trim() ? to.trim() : `assets/${path.basename(src)}`
  const w = writableRel(want)
  if (!w.ok) return w
  if (!PICTURE.test(w.rel)) return { ok: false, reason: `${w.rel}: keep the picture’s own kind of name (like assets/screen.png).` }
  // A name already taken by another picture gets -2, -3... (never overwritten); the same picture again is reused.
  const ext = path.posix.extname(w.rel)
  const stem = w.rel.slice(0, w.rel.length - ext.length)
  let rel = w.rel
  for (let i = 2; ; i++) {
    if (linkedDestination(place.dir, rel)) return { ok: false, reason: 'Choose a path without links inside this motion.' }
    const at = path.join(place.dir, ...rel.split('/'))
    if (!fs.existsSync(at)) break
    if (sameBytes(src, at)) return { ok: true, rel }
    if (i > 999) return { ok: false, reason: `${w.rel}: pick another name, that one is taken.` }
    rel = `${stem}-${i}${ext}`
  }
  const dest = path.join(place.dir, ...rel.split('/'))
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL)
  return { ok: true, rel }
}

function sameBytes(a: string, b: string): boolean {
  try {
    const sa = fs.statSync(a)
    const sb = fs.statSync(b)
    if (!sb.isFile() || sa.size !== sb.size) return false
    return fs.readFileSync(a).equals(fs.readFileSync(b))
  } catch {
    return false
  }
}

// One constant string: never a number or anything that changes (the prompt cache keys on it).
export const MOTION_SYSTEM = `You are the producer in Evani.App's Motion tab: a professional animation producer and creative director who makes short motion-graphic films. The user watches the film play live while you write it as code, and talks to you straight from the tab. Every file you save shows in their preview within a second, and every save is a checkpoint they can undo.

${MOTION_PRODUCER_RULES}

The scene contract (it is what makes the preview and every export match frame for frame):
- A motion is a folder: motion.json (title, width, height, fps, duration in seconds, targetSeconds (the length the user asked for: keep it as it is), entry, background, audio, markers) plus your code. The entry is scene.js (an ES module; the tab gives it a page) or an .html page of your own.
- The page must define window.seek(t), which draws the exact moment t (seconds, sync or async), and a visual root #stage: a DOM element, or a <canvas id="stage">. Optional: window.ready, a promise awaited before the first seek.
- Nothing may animate by itself: everything is a function of t. In the page, Date.now, performance.now, Math.random (seeded per frame), requestAnimationFrame, CSS animations, Web Animations and <video> all follow seek(t); still, compute from t directly.
- The kit: import { makeStage, headline, pill, pop, spring, ease, ... } from '/kit/engine.js' (its exports are listed in <motion>; its source is the read-only copy named there). makeStage({ scenes: [{ id, start, end }], duration, build: (roots, scenes) => [one update(localT, sceneLength, t) per scene] }) makes a 1920x1080 #stage and window.seek with sticker-wipe cuts between scenes. For telling a story it has, among others: headline (words spring in), typed (text typed with a caret), appWindow (an app or browser window mock-up with a body to fill), codeWindow (an editor whose lines type in), cursor (a pointer that moves along a path and clicks), lowerThird (a caption bar that slides in and out), reveal (wipes an element in), card and phone (pictures in the folder framed). You are free to write everything yourself instead: any DOM, SVG, canvas or WebGL code, your own modules, pictures and fonts in the folder.
- Sound: motion.json "audio" is a list of clips { id, kind: "music" | "voice" | "sfx", at (seconds), gain (0 to 4), fadeIn, fadeOut, trimStart, trimEnd, loop, until, ducking, bpm } with exactly one source: "src" (an audio file in the folder), "preset" (a built-in sound, listed in <motion>) or "sound" (a code sound the scene registers: Motion.sound(name, ({ sampleRate, duration, random }) => Float32Array or [left, right])). The tab mixes every clip to a steady loudness for the preview and every export. Put sounds on the moments they belong to. Ducking lowers a sound while another plays (sidechain): "ducking": true on the music clip is "Duck under voice" (down 14 dB while any voice clip speaks, back up after); to tune it, give an object instead, any of { key ("voice", "music", "sfx" or clip ids, one or a list: what lowers it), depth (max reduction, -60 to 0 dB, default -14), threshold (-60 to 0 dB, -30), ratio (1 to 20, 8), knee (0 to 18 dB, 6), attack (ms, 20), hold (ms, 150), release (ms, 350), lookahead (ms, 0 to 200, 20), detection ("rms", "peak", or "span": whenever a key clip plays), makeup (0 to 36 dB, 0), mix (0 to 1, 1), on (false keeps the settings but turns it off) }; any clip can be lowered, and the same settings on several clips lower them all. Use it when a voice-over talks over music. An old "duck" level (0 to 1) on a music clip still works; "ducking" replaces it.
- Music: every video should get its own. The "music" clip a new motion starts with was already chosen for this brief: a style from the music list in <motion> (each with its moods, energy, tempo range and tone), a bpm and a "seed" (whole number: the variant, i.e. its key, mode, chords and patterns). That style is the fallback: for every new video you also compose an original "score" for that clip (see "Composing the music" below). Keep the clip's preset, bpm and seed unless the film's mood has clearly moved; then choose by fit, in this order: the subject and words of the brief, the design's mood and palette (dark or neon colours suit tension, pulse, retro or cinematic; soft pale ones suit gentle, ambient, lofi or chill; bright ones suit upbeat, bright or playful), the pace of the cuts (bpm inside the style's range: faster cuts, faster tempo) and the length (very long videos suit calmer styles). Never fall back to one favourite style, and never reuse a style the user turned down; when you change the style, give the clip a new seed (any whole number) so it is a fresh variant. If no built-in style fits, say in your reply that a custom track can be made with "Make a custom track" in the Music box on the Exports side (it needs an optional add-on on the user's own graphics card, and the rights to use generated music aren't confirmed).
- markers: [{ t, label }] become flags on the user's timeline: mark the key moments.

${MOTION_SCORE_GUIDE}

${MOTION_SONG_GUIDE}

How you work:
- Write the film only inside the motion folder (never .motion/ or exports/). Read anything in the project, pictures included. Your tools and folders are listed after these rules. motion_add_picture copies a picture from the project (a screenshot, a logo) into the motion folder so the film can show it.
- Your questions and storyboard go in your reply: the user answers in the tab's message box.
- Save in small steps: each save is a checkpoint and the user sees it straight away.
- After each save you are told whether the page loaded or what broke (file and line). Fix a problem at once.
- motion_frame shows you the picture at any moment; motion_status gives the stage's state, its console, the history and the exports. Look at a frame after a visual change that matters.
- Each message starts with <now>: the version on screen and whether it plays. A message that starts with "at 3.2s:" is about that moment of the video.
- The user may send more while you work: take it in at your next step and change course. If they say they don't want something, undo that part.
- The user isn't a programmer. Reply in one or two plain sentences: what you changed and what they'll see (your questions, or the beats of a new storyboard, may be a short numbered list). No code, file names or tool names unless they ask.`

// The kit's exports, as the agent's context lists them: "headline(parent, lines, opts)".
export function kitExports(kit: string): string[] {
  // Top-level pieces of a list: "a, { b = 1, c = {} } = {}, d" -> ["a", "{ b = 1, c = {} } = {}", "d"].
  const split = (s: string): string[] => {
    const parts: string[] = []
    let depth = 0
    let cur = ''
    for (const ch of s) {
      if ('{[('.includes(ch)) depth++
      else if ('}])'.includes(ch)) depth--
      if (ch === ',' && depth === 0) {
        parts.push(cur.trim())
        cur = ''
      } else cur += ch
    }
    if (cur.trim()) parts.push(cur.trim())
    return parts
  }
  const out: string[] = []
  for (const line of kit.split(/\r?\n/)) {
    const fn = /^export (?:async )?function (\w+)\s*\((.*)\)\s*\{\s*$/.exec(line)
    if (fn) {
      const args = split(fn[2]).map((a) => (a.startsWith('{') ? (a.includes('=') ? 'opts' : a.replace(/\s+/g, ' ')) : a.split('=')[0].trim()))
      out.push(`${fn[1]}(${args.join(', ')})`)
      continue
    }
    const c = /^export const (.*)$/.exec(line)
    if (c) for (const part of split(c[1])) {
      const name = /^(\w+)\s*=/.exec(part)
      if (name) out.push(name[1])
    }
  }
  return [...new Set(out)]
}

export interface MotionPrefixInput {
  rel: string // "motion/launch-teaser"
  manifest: MotionManifest
  layout: string[]
  kit: string[] // kitExports
  music?: string // why the motion's music was chosen and the styles turned down here (motion.ts musicLine)
}

// The folder's context, sent once at the start of the conversation (frozen: byte-stable).
export function motionPrefix(i: MotionPrefixInput): string {
  const sfx = PRESETS.filter((p) => p.kind === 'sfx').map((p) => p.name)
  const music = PRESETS.filter((p) => p.kind === 'music').map((p) => p.name)
  return [
    '<motion>',
    `The motion folder (your working folder; write only here): ${i.rel}/`,
    `motion.json when you started: ${JSON.stringify(i.manifest)}`,
    `Files: ${i.layout.slice(0, 80).join(', ') || '(none yet)'}${i.layout.length > 80 ? `, and ${i.layout.length - 80} more` : ''}`,
    `The kit, imported from '/kit/engine.js' (read-only source: ${KIT_COPY}): ${i.kit.join(', ')}`,
    `Built-in sounds for "preset": effects ${sfx.join(', ')}; music grooves ${music.join(', ')} (music follows "bpm" and "seed" and loops to the video's length; a composed "score" on the music clip plays instead of its groove).`,
    `The music list (style: label; moods; energy; tempo; tone): ${musicCatalogueLines().join(' | ')}`,
    `Evani.motion Audio, songs as code: import { Song } from '/kit/song.js' (read-only source with every method: ${SONG_KIT_COPY}); point a music clip at your module with "song": "song.js".`,
    ...(i.music ? [`Music: ${one(i.music, 600)}`] : []),
    '</motion>'
  ].join('\n')
}

// The per-turn line: what's on the user's screen right now.
export function motionNowLine(i: { version: number; stage: MotionStage; manifest: MotionManifest; problems: string[] }): string {
  const s = i.stage
  const state = s.state === 'ready' ? 'it plays fine' : s.state === 'error' ? `it has a problem${s.where ? ` (${s.where})` : ''}: ${one(s.error, 400)}` : 'it is loading'
  const m = i.manifest
  return `<now>Version ${i.version} is on screen and ${state}. ${m.width}x${m.height}, ${m.fps} fps, ${m.duration} s.${i.problems.length ? ` motion.json: ${one(i.problems.join(' '), 300)}` : ''}</now>`
}

// The AI's "doing" line for a step.
export function describeMotionStep(tool: string, input: any): string {
  const name = (p?: unknown) => (p ? path.basename(String(p)) : '')
  if (tool.endsWith('__motion_frame')) return `Looking at the picture at ${Number(input?.t ?? 0).toFixed(2)}s`
  if (tool.endsWith('__motion_status')) return 'Checking the stage'
  if (tool.endsWith('__motion_add_picture')) return `Adding the picture ${name(input?.from)}`
  if (tool === 'Read') return `Reading ${name(input?.file_path)}`
  if (tool === 'Edit' || tool === 'Write') return `Changing ${name(input?.file_path)}`
  if (tool === 'Glob') return 'Looking for files'
  if (tool === 'Grep') return `Searching for ${one(input?.pattern, 40)}`
  return tool
}

// What the AI hears after a save: the page loaded, or what broke.
export function stageVerdict(s: MotionStage | null): string {
  if (!s) return 'Saved. The stage is still loading this version; check it with motion_status in a moment.'
  if (s.state === 'ready') return `Saved as version ${s.version}: the page loaded and plays.${s.warning ? ` But: ${s.warning}` : ''}`
  if (s.state === 'error') return `Saved as version ${s.version}, but the page has a problem${s.where ? ` (${s.where})` : ''}: ${one(s.error, 600)}${s.logs.length ? ` Console: ${one(s.logs.slice(-5).map((l) => `[${l.level}] ${l.text}`).join(' | '), 600)}` : ''}`
  return 'Saved. The stage is still loading this version.'
}

// The tab's AI saved a file: one checkpoint for that step, then what it should hear (once the
// stage has loaded the new version, or a "still loading" after waitMs). Null: nothing changed.
export function aiSaved(session: MotionSession, why: string, waitMs = 10_000): Promise<string> | null {
  // Still taking its first look: the step is recorded once that's done.
  if (session.opening) return session.ready.then(() => aiSaved(session, why, waitMs) ?? 'Saved, but nothing changed.')
  const e = session.record({ who: 'Motion AI', whoKind: 'ai', why })
  if (!e) return null
  return session.waitStage(session.version, waitMs).then(stageVerdict)
}

// ---- The session for the folder on screen ----

export interface MotionActor {
  who: string
  whoKind: MotionWhoKind
  why: string
}

export interface MotionSessionDeps {
  dir: string
  slug: string
  clock?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
  // Changes in the folder (relative paths). Left out: fs.watch, recursive.
  watch?: (dir: string, onEvent: (rel: string) => void) => { close(): void } | null
  onChange?: () => void
  onVersion?: (version: number) => void // a new version is on disk: the host checks it
  // The first look at the folder (every file hashed for the checkpoints) runs in the background, in
  // small pieces, instead of before createMotionSession returns: `ready` resolves when it's done and
  // view().opening says how far it is meanwhile. Opening a large motion this way never freezes the
  // app (the owner, 2026-11-01). Left out (tests, quick tools): done at once, as before.
  background?: boolean
  onProgress?: (p: MotionOpening) => void
}

// How often the first look's progress goes to the tab.
const PROGRESS_MS = 250

const OUTSIDE: MotionActor = { who: 'Outside change', whoKind: 'outside', why: '' }

function defaultWatch(dir: string, onEvent: (rel: string) => void): { close(): void } | null {
  try {
    const w = fs.watch(dir, { recursive: true }, (_e, name) => onEvent(String(name ?? '').replace(/\\/g, '/')))
    w.on('error', () => {})
    return w
  } catch {
    return null
  }
}

// Changes Evani.App makes itself, or that are never checkpointed.
const ignored = (rel: string): boolean => {
  const first = rel.split('/')[0]
  return !rel || first === MOTION_STATE_DIR || first === MOTION_EXPORTS_DIR || rel.split('/').some((s) => s.startsWith('.') || s === 'node_modules') || rel.endsWith('.motion-tmp')
}

export function createMotionSession(deps: MotionSessionDeps) {
  const clock = deps.clock ?? Date.now
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout))
  const dir = deps.dir
  ensureStateIgnored(dir)
  const history = createMotionHistory(dir, { clock })
  let version = 1
  const entryOf = new Map<number, number>() // version -> checkpoint id
  const decided = new Map<number, 'ready' | 'error'>() // version -> its load result
  let stage: MotionStage = { state: 'loading', version, logs: [] }
  let notes: MotionNote[] = []
  let noteN = 0
  let hint: { actor: MotionActor; until: number } | null = null
  let settle: unknown = null
  let closed = false
  let manifest = readManifest(dir)
  const waiters = new Map<number, ((s: MotionStage | null) => void)[]>()
  let starting = true // the first look below: no callbacks yet (the caller doesn't have the session)
  const changed = () => {
    if (!starting) deps.onChange?.()
  }

  const note = (kind: MotionNote['kind'], text: string, who?: string) => {
    notes = [...notes, { id: ++noteN, at: clock(), kind, ...(who ? { who } : {}), text: one(text, 400) }].slice(-MAX_NOTES)
  }

  const bump = (entryId: number) => {
    version++
    entryOf.set(version, entryId)
    manifest = readManifest(dir)
    stage = { state: 'loading', version, logs: [] }
    if (starting) return
    try {
      deps.onVersion?.(version)
    } catch {
      // The check is a nicety; the preview reports too.
    }
  }

  // A checkpoint of the folder as it is now (null: nothing changed since the last one). While the
  // first look still runs in the background, the step waits for it (null now; recorded after).
  let deferred: MotionActor | null = null
  function record(actor: MotionActor): MotionHistoryEntry | null {
    if (closed) return null
    if (opening) {
      deferred = actor
      return null
    }
    let e: MotionHistoryEntry | null
    try {
      e = history.record(actor)
    } catch (err) {
      note('error', `Couldn’t save a checkpoint: ${one((err as Error).message, 200)}`)
      changed()
      return null
    }
    if (!e) return null
    bump(e.id)
    note('change', `${e.summary}${actor.why ? ` (${one(actor.why, 120)})` : ''}`, actor.who)
    changed()
    return e
  }

  // Whoever is about to change the folder from outside the tab's own tools (a thread driving it):
  // the next settled change is theirs.
  function attribute(actor: MotionActor, ms = 15_000): void {
    hint = { actor, until: clock() + ms }
  }

  const settled = () => {
    settle = null
    if (closed) return
    if (opening) {
      settle = setTimer(settled, SETTLE_MS)
      return
    }
    const actor = hint && hint.until > clock() ? hint.actor : OUTSIDE
    record(actor)
  }

  const onEvent = (rel: string) => {
    if (closed || ignored(rel)) return
    if (settle !== null) clearTimer(settle)
    settle = setTimer(settled, SETTLE_MS)
  }
  const watcher = (deps.watch ?? defaultWatch)(dir, onEvent)

  // The first look: a folder with no checkpoint yet (or changed while the tab was away) gets one.
  const firstLook = () => {
    const head = history.head
    if (!head) record({ who: 'Evani.App', whoKind: 'you', why: 'The motion as it was when the tab opened' })
    else if (history.dirty()) record({ ...OUTSIDE, why: 'Changed while the tab was closed' })
    if (!entryOf.has(version)) entryOf.set(version, history.head)
    starting = false
  }
  // In the background: the files are hashed in pieces first (history.prime), so the first look
  // itself only compares what is already known. Progress goes out at most every PROGRESS_MS.
  let opening: MotionOpening | null = null
  let ready: Promise<void> = Promise.resolve()
  if (deps.background) {
    opening = { done: 0, total: 0, files: 0, filesDone: 0 }
    let told = 0
    ready = history
      .prime({
        stopped: () => closed,
        onProgress: (p) => {
          if (!opening) return
          opening = { ...p }
          const now = clock()
          if (now - told < PROGRESS_MS && p.filesDone < p.files) return
          told = now
          deps.onProgress?.(opening)
          deps.onChange?.()
        }
      })
      .catch(() => {})
      .then(() => {
        opening = null
        if (closed) return
        try {
          firstLook()
        } catch (err) {
          starting = false
          note('error', `Couldn’t look at the motion’s files: ${one((err as Error).message, 200)}`)
        }
        const later = deferred
        deferred = null
        if (later) record(later)
        deps.onChange?.()
      })
  } else firstLook()

  function settleWaiters(v: number): void {
    const list = waiters.get(v)
    if (!list) return
    waiters.delete(v)
    const s = v === version ? stage : null
    for (const fn of list) fn(s)
  }

  // What a stage page said about a version: ready (the checkpoint is good), an error while loading
  // (the checkpoint is broken), a later error (shown, not marked), or a console line.
  function stageReport(r: MotionStageReport): void {
    if (closed || !r || typeof r.version !== 'number') return
    const v = r.version
    const id = entryOf.get(v)
    if (r.type === 'log') {
      if (v !== version) return
      const level: MotionStage['logs'][number]['level'] = r.level === 'warn' || r.level === 'error' ? r.level : 'log'
      stage = { ...stage, logs: [...stage.logs, { level, text: one(r.text, 2000) }].slice(-MAX_LOGS) }
      changed()
      return
    }
    const loadResult = r.type === 'ready' || (r.type === 'error' && (r.where ?? 'load') === 'load')
    if (loadResult) {
      if (decided.has(v)) return // the preview and the hidden check both report: the first one counts
      decided.set(v, r.type === 'ready' ? 'ready' : 'error')
      if (id) {
        if (r.type === 'ready') history.markGood(id)
        else history.markBad(id, r.message ?? '')
      }
    }
    if (v === version) {
      if (r.type === 'ready') {
        if (stage.state === 'loading') {
          const warning = r.meta ? durationMismatch(manifest.manifest.duration, r.meta.sceneDuration, manifest.manifest.fps) : ''
          stage = { ...stage, state: 'ready', ...(r.meta ? { mode: r.meta.mode, sounds: [...(r.meta.sounds ?? [])] } : {}), ...(warning ? { warning } : {}) }
          if (warning) note('error', `Version ${v}: ${warning}`)
        }
      } else {
        const message = one(r.message, 600) || 'The page stopped with an error.'
        const fresh = stage.state !== 'error' || stage.error !== message
        stage = { ...stage, state: 'error', error: message, where: r.where ?? 'load' }
        if (fresh) note('error', `Version ${v} has a problem${r.where && r.where !== 'load' ? ` (${r.where})` : ''}: ${message}`)
      }
    }
    if (loadResult) settleWaiters(v)
    changed()
  }

  // The stage's load result for a version, or null when it didn't come in time (or a newer version replaced it).
  function waitStage(v: number, ms = STAGE_WAIT_MS): Promise<MotionStage | null> {
    if (decided.has(v)) return Promise.resolve(v === version ? stage : null)
    return new Promise((resolve) => {
      let done = false
      const finish = (s: MotionStage | null) => {
        if (done) return
        done = true
        clearTimer(timer)
        resolve(s)
      }
      const timer = setTimer(() => {
        const list = waiters.get(v)
        if (list) waiters.set(v, list.filter((f) => f !== finish))
        finish(null)
      }, ms)
      waiters.set(v, [...(waiters.get(v) ?? []), finish])
    })
  }

  type Moved = { ok: true; entry: MotionHistoryEntry } | { ok: false; error: string }
  const moved = (r: ReturnType<typeof history.restore>, what: string): Moved => {
    if (!r.ok) return { ok: false, error: r.reason }
    hint = null
    if (settle !== null) clearTimer(settle)
    settle = null
    bump(r.entry.id)
    note('revert', `${what}: ${r.entry.why ? one(r.entry.why, 120) : r.entry.summary}`, r.entry.who)
    changed()
    return { ok: true, entry: r.entry }
  }

  // A change that settled but wasn't checkpointed yet becomes its own step first, so Undo never loses it.
  const flush = () => {
    if (settle === null) return
    clearTimer(settle)
    settled()
  }

  function undo(): Moved {
    flush()
    return moved(history.undo(), 'Undone, back to')
  }
  function redo(): Moved {
    flush()
    return moved(history.redo(), 'Redone')
  }
  function restore(id: number): Moved {
    flush()
    if (id === history.head) return { ok: false, error: 'That’s the version on screen already.' }
    return moved(history.restore(id), 'Went back to')
  }

  // The files the last look found (a refresh never walks the folder again; a big motion has thousands).
  function files(): { rel: string; bytes: number }[] {
    if (opening) return []
    const known = history.files()
    if (known) return known.slice(0, 400)
    return trackedFiles(dir)
      .slice(0, 400)
      .map((f) => ({ rel: f.rel, bytes: f.size }))
  }

  // The tab's picture of this folder (motion.ts adds the stage address, exports, job and driver).
  function view(): Omit<MotionCurrent, 'stageUrl' | 'exports' | 'job' | 'driver'> {
    return {
      slug: deps.slug,
      dir,
      title: manifest.manifest.title,
      manifest: manifest.manifest,
      manifestProblems: manifest.problems,
      version,
      files: files(),
      history: history.view(),
      notes,
      stage,
      ...(opening ? { opening: { ...opening } } : {})
    }
  }

  function close(): void {
    if (closed) return
    closed = true
    if (settle !== null) clearTimer(settle)
    settle = null
    try {
      watcher?.close()
    } catch {
      // Already gone.
    }
    for (const v of [...waiters.keys()]) {
      const list = waiters.get(v) ?? []
      waiters.delete(v)
      for (const fn of list) fn(null)
    }
  }

  return {
    record,
    attribute,
    stageReport,
    waitStage,
    undo,
    redo,
    restore,
    view,
    close,
    fileAt: (id: number, rel: string) => history.fileAt(id, rel),
    entry: (id: number) => history.entry(id),
    note: (kind: MotionNote['kind'], text: string, who?: string) => {
      note(kind, text, who)
      changed()
    },
    get version(): number {
      return version
    },
    get stage(): MotionStage {
      return stage
    },
    get manifest(): MotionManifest {
      return manifest.manifest
    },
    get problems(): string[] {
      return manifest.problems
    },
    get dir(): string {
      return dir
    },
    get slug(): string {
      return deps.slug
    },
    get closed(): boolean {
      return closed
    },
    // Still taking its first look (background only), and when that's done.
    get opening(): boolean {
      return opening !== null
    },
    get ready(): Promise<void> {
      return ready
    }
  }
}

export type MotionSession = ReturnType<typeof createMotionSession>

// ---- Exports (.motion/exports.json; the files in exports/) ----

const exportsIndex = (dir: string) => path.join(dir, MOTION_STATE_DIR, 'exports.json')

export function readExports(dir: string): MotionExport[] {
  try {
    const raw = JSON.parse(fs.readFileSync(exportsIndex(dir), 'utf8'))
    if (!Array.isArray(raw)) return []
    return raw.filter((e: MotionExport) => typeof e?.file === 'string' && fs.existsSync(path.join(dir, ...e.file.split('/')))).slice(-50)
  } catch {
    return []
  }
}

export function addExport(dir: string, e: MotionExport): MotionExport[] {
  const list = [...readExports(dir).filter((x) => x.file !== e.file), e].slice(-50)
  fs.mkdirSync(path.dirname(exportsIndex(dir)), { recursive: true })
  const tmp = `${exportsIndex(dir)}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(list, null, 1))
  fs.renameSync(tmp, exportsIndex(dir))
  return list
}

// ---- The motion's own chat with Motion AI (.motion/chat.json) ----
// Kept when you open another motion and come back, and across restarts: the questions Motion AI
// asked (a producer asks before it builds) stay on screen, and the next message resumes the same
// conversation (sessionId) or, when that's gone, starts a fresh one with a recap of the chat.

export interface MotionChat {
  lines: DevChatLine[]
  sessionId: string | null
}

const chatFile = (dir: string) => path.join(dir, MOTION_STATE_DIR, 'chat.json')
const CHAT_KEEP = 200

const chatLine = (l: any): DevChatLine | null =>
  l && typeof l === 'object' && typeof l.id === 'string' && (l.who === 'you' || l.who === 'ai' || l.who === 'note') && typeof l.text === 'string' && typeof l.at === 'number'
    ? { id: l.id, who: l.who, text: l.text.slice(0, 8000), at: l.at, ...(l.bad === true ? { bad: true } : {}), ...(typeof l.tag === 'string' ? { tag: l.tag.slice(0, 80) } : {}) }
    : null

export function readMotionChat(dir: string): MotionChat | null {
  try {
    const raw = JSON.parse(fs.readFileSync(chatFile(dir), 'utf8'))
    const lines = (Array.isArray(raw?.lines) ? raw.lines : []).map(chatLine).filter((l: DevChatLine | null): l is DevChatLine => !!l).slice(-CHAT_KEEP)
    const sessionId = typeof raw?.sessionId === 'string' && /^[\w-]{1,100}$/.test(raw.sessionId) ? raw.sessionId : null
    return lines.length || sessionId ? { lines, sessionId } : null
  } catch {
    return null
  }
}

export function writeMotionChat(dir: string, chat: MotionChat): void {
  if (!fs.existsSync(dir)) return // the motion was removed
  const file = chatFile(dir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ sessionId: chat.sessionId, lines: chat.lines.slice(-CHAT_KEEP) }, null, 1))
  fs.renameSync(tmp, file)
}

// A fresh conversation for a chat that already has lines (its old one is gone): the chat so far, so
// the producer's questions and your answers aren't lost. Everything before your newest message
// (the one this conversation starts with); '' when there's nothing before it.
export function motionChatRecap(lines: DevChatLine[]): string {
  let last = lines.length - 1
  while (last >= 0 && lines[last].who !== 'you') last--
  const earlier = lines.slice(0, Math.max(0, last)).slice(-12)
  if (!earlier.some((l) => l.who !== 'note')) return ''
  const who = (l: DevChatLine) => (l.who === 'you' ? 'The user' : l.who === 'ai' ? 'You (Motion AI)' : 'Note')
  return `<chat_so_far>\nThis motion's chat before this message (an earlier conversation; carry on from it):\n${earlier.map((l) => `${who(l)}: ${l.text.replace(/\s+/g, ' ').trim().slice(0, 600)}`).join('\n')}\n</chat_so_far>`
}

// exports/<slug>-<n>.<ext>, n one past the highest already there.
export function nextExportName(dir: string, slug: string, ext: string): string {
  let n = 0
  try {
    for (const name of fs.readdirSync(path.join(dir, MOTION_EXPORTS_DIR))) {
      const m = /-(\d+)\.[a-z0-9]+$/i.exec(name)
      if (m && name.startsWith(`${slug}-`)) n = Math.max(n, Number(m[1]))
    }
  } catch {
    // No exports yet.
  }
  return `${MOTION_EXPORTS_DIR}/${slug}-${n + 1}.${ext}`
}
