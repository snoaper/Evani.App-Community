// The Motion tab's main side: a motion graphic built live as code, shown in the tab while an agent
// writes it (src/renderer/src/components/MotionPanel.tsx), with checkpoints, steering and exports.
//
//   - Each motion has its own Motion AI (motionAgentsCore.ts): one still working when another motion
//     is opened keeps working behind it and its result lands in it; at most 3 work at once.
//   - The motion on screen per project: a session (motionCore.ts) with one checkpoint per agent
//     step, undo / redo / go back, the stage's verdict per version, notes; the stage server
//     (motionServeCore.ts) serves its page on 127.0.0.1.
//   - Who the tab's composer talks to (the driver): the tab's own AI, one Claude session with
//     Evani.dev's steering (evaniDevAiCore.ts createGameAi, steer: true: a message sent mid-turn goes
//     into that turn at its next step), or a thread, steered through the queue like a project chat.
//   - The hidden MotionHost in the window (MotionHost.tsx) answers requests: check a new version,
//     draw a frame, export. Export bytes come back in pieces and are saved under exports/.
//   - The agent tools (motionTool.ts) for threads: motion_open, motion_write, motion_frame...
//
// Nothing here reverts by itself: a broken version stays on screen with its error, and the agent
// that made it is told at once.

import { app, shell, type BrowserWindow } from 'electron'
import { createSdkMcpServer, query as sdkQuery, tool } from '@anthropic-ai/claude-agent-sdk'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import runtimeJs from './motion-runtime/runtime.js?raw'
import stageHtml from './motion-runtime/stage.html?raw'
import kitJs from '../../marketing/videos/src/engine.js?raw'
import songKitJs from './motion-runtime/song.js?raw'
import { SONG_PACK_DIR } from '../shared/motionSongPack'
import { SONG_KIT_COPY } from './motionCore'
import {
  MOTION_DIR,
  MOTION_FORMATS,
  MOTION_MANIFEST,
  MOTION_REQUEST,
  MOTION_STATE_DIR,
  MOTION_UPDATE,
  MOTION_UPLOAD_CHUNK,
  formatLabel,
  isSlug,
  jobLabel,
  stageSrc,
  timestampPrompt,
  type MotionAgentMark,
  type MotionAiView,
  type MotionCurrent,
  type MotionDriver,
  type MotionExport,
  type MotionFileResult,
  type MotionFormat,
  type MotionJob,
  type MotionProgress,
  type MotionReply,
  type MotionRequest,
  type MotionResult,
  type MotionSendResult,
  type MotionStageReport,
  type MotionView
} from '../shared/motion'
import { frameCount, timeLabel } from '../shared/motionTime'
import { DURATION_HELP, formatDuration, isTargetSeconds } from '../shared/motionDuration'
import { MOTION_PRODUCER_NOTE } from '../shared/motionProducer'
import type { Project } from '../shared/types'
import { devWorkerChoice, devWorkerLabel } from '../shared/evaniDev'
import { rosterFor, workerByName, workerPolicyOf, workerRunOf } from '../shared/workers'
import {
  MOTION_AI_SERVER,
  MOTION_AI_TOOL_NAMES,
  MOTION_SYSTEM,
  STAGE_WAIT_MS,
  addExport,
  aiSaved,
  copyPicture,
  createMotion,
  createMotionSession,
  describeMotionStep,
  ensureKitCopy,
  kitExports,
  listMotions,
  motionChatRecap,
  motionDir,
  motionNowLine,
  motionPrefix,
  nextExportName,
  readExports,
  readManifest,
  readMotionChat,
  readMotionRecord,
  setMotionArchived,
  writeMotionChat,
  type MotionChat,
  stageVerdict,
  writableRel,
  writeMotionFiles,
  type MotionSession
} from './motionCore'
import { createMotionServer } from './motionServeCore'
import { SEGMENT_MAX_WORKERS, segmentWorkers } from '../shared/motionSegments'
import { exportMemoryNeed, isMemoryStopMessage, memoryRoom, sectionsForMemory } from '../shared/motionMemory'
import { budgetPercentOf } from '../shared/resourceBudget'
import { memoryNow } from './systemMemory'
import { startMotionMemoryWatch } from './motionMemoryWatch'
import { endMotionExport, endMotionSound, queueMotionExport, queueMotionSound, setMotionExportStopper } from './computerQueue'
import { motionExportTitle, motionSoundTitle } from '../shared/computerQueue'
import { createMotionJobMaker, motionJobReply, type MotionJobArgs } from './motionJobCore'
import { applyDucking, parseDucking } from '../shared/motionDucking'
import { addExampleSong, exampleFileName, setSongTake } from '../shared/motionSongClip'
import { SONG_EXAMPLE_JS } from '../shared/motionSongExample'
import { writeFileAtomicSync } from './atomicWriteCore'
import { musicLine, musicNow, musicVerdict, setMusicUserFile, syncComposedMusic } from './motionMusicCore'
import { makeCustomTrack, musicGen } from './motionMusicGen'
import type { MotionMusicInfo } from '../shared/motion'
import { agentMark, createMotionDesk, limitError, motionKey } from './motionAgentsCore'
import { createFilmAi, filmKey, type MotionAi, type MotionTarget } from './motionCodexCore'
import { refreshFilm, motionModels, motionTarget, keepFilmTarget, readFilmTarget, launchFilm, checkFilm } from './motionCodex'
import { createGameAi, listLayout, type AiRun } from './evaniDevAiCore'
import { motionSendTag, planMotionSend } from './motionSendCore'
import type { ImageAttachment } from '../shared/types'
import { findFfmpeg } from './kitVideoCore'
import { parseProjectId } from './browserCore'
import { findProject, getState } from './store'
import { getActivity, onHookEvent } from './activity'
import { queue } from './queueControl'
import { accountName, ownSession } from './procOwner'
import { accountOf, configDirFor, defaultConfigDir } from './accountDirs'
import { projectClaudeEnv } from './accounts'
import { pauseGate } from './pauseGateCore'
import { liveHold } from './liveProtectCore'
import { holdKeepRunning } from './keepRunning'
import { MOTION_TOOL_FULL_NAMES, noteMotionCaller, setMotionLiveRunCheck, setMotionToolDesk, type MotionToolResult } from './motionTool'
import { helperCoreText, orchestratorOptions } from './orchestrator'
import { helperSessionName, helperSessionOptions, isHelperSession, registerHelperSession } from './workerAccountCore'
import { helperStepAsking } from './threadDirect'
import { motionAutoAllow, motionFolderNote, motionFolders, motionHelperGuard, motionHelperOptions, motionWritableOthers, type MotionProjectRef } from './motionAiSessionCore'
import { isAssistant } from '../shared/assistant'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

const AI_WORKER = 'opus-medium' // the tab's AI when no model is picked (falls back to sonnet-medium)
const AI_FALLBACK = 'sonnet-medium'
const CHECK_MS = 20_000
const FRAME_MS = 60_000
const EXPORT_IDLE_MS = 3 * 60_000 // an export that reports nothing for this long has stalled
const EXPORT_QUEUED_MS = 30 * 60_000 // how long an export may wait its turn (another project's export first)
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024 * 1024
const MAX_TEXT_FILE = 2 * 1024 * 1024
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

let win: BrowserWindow | null = null
let ffmpeg = false
let ffmpegLooked = false

// ---- The motion on screen, per project ----

interface Open {
  projectId: string
  key: string // motionKey(the folder)
  slug: string
  session: MotionSession
  stageUrl: string
  driver: MotionDriver
  job: MotionJob | null
  jobRequest: string | null
  jobQueue?: AbortController | null // its export waits for a place in the computer queue
  exports: MotionExport[]
  ai: MotionAi | null
  target?: MotionTarget
  unregister?: () => void // its Motion AI's helper session (workerAccountCore.ts registerHelperSession)
  lastWhy: string // the prompt the tab's AI is working on (its checkpoints' "why")
  threadWhy: string // the last prompt sent to a driving thread
  undoNote: string | null // told to the AI with the next message after an undo
  checking: number | null // the version the host is checking
  checkNext: number | null // a newer one to check after it
  turnVersion: number // the version when the last message went to its AI (a newer one: it made something)
}

// Each motion has its own Motion AI (motionAgentsCore.ts): `opened` is the motion on screen per
// project; a motion whose AI still works when another is opened stays alive behind it on the desk.
const desk = createMotionDesk<Open>()
const opened = desk.shown

// Evani.motion Audio's bundled CC0 sample pack (resources/motion-samples): in the packaged app under
// <app>/resources, in a checkout beside src. Looked up once.
let packDir: string | null | undefined
function songPackDir(): string | null {
  if (packDir !== undefined) return packDir
  const roots = [app.getAppPath(), path.join(__dirname, '..', '..'), process.cwd()]
  packDir = roots.map((r) => path.join(r, 'resources', SONG_PACK_DIR)).find((d) => fs.existsSync(path.join(d, 'pack.json'))) ?? null
  return packDir
}

const server = createMotionServer({
  runtime: () => runtimeJs,
  stageTemplate: () => stageHtml,
  kit: () => kitJs,
  songKit: () => songKitJs,
  samplesDir: () => songPackDir(),
  manifestOf: (dir) => readManifest(dir).manifest,
  versionOf: (dir) => {
    for (const o of desk.all()) if (sameDir(o.session.dir, dir)) return o.session.version
    return 1
  }
})

// Motions whose AI works now, in every project (the limit is MOTION_MAX_WORKING).
const workingNow = (): number => desk.all().filter((o) => !!o.ai?.busy).length

const sameDir = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
const one = (s: unknown, n: number): string => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)
const text = (t: string, isError = false): MotionToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })

function projectOf(raw: unknown): Project | null {
  const id = parseProjectId(raw)
  if (!id) return null
  try {
    return findProject(id)
  } catch {
    return null
  }
}

// ---- What the window shows ----

function aiView(project: Project | null, o: Open | undefined): MotionAiView {
  if (o?.target?.kind === 'orchestrator') return { mode: 'orchestrator', note: 'This provider uses the project orchestrator.', running: false, busy: false, lines: [] }
  const ai = o?.ai
  return { mode: 'direct', running: !!ai?.running, busy: !!ai?.busy, ...(ai?.doing ? { doing: ai.doing } : {}), lines: ai?.lines ?? (o ? chatOf(o.session.dir)?.lines : null) ?? [] }
}

// Threads that worked on this project's motions (a Motion tool call, or an edit inside a motion
// folder). Only these are offered under "Talking to": any other running thread has nothing to do
// with the motion, and listing every helper in the project read like a leak.
const helpers = new Map<string, Set<string>>()
function noteHelper(projectId: string, agentId: string | null | undefined): void {
  if (!agentId || agentId === 'orchestrator') return
  const set = helpers.get(projectId) ?? new Set<string>()
  if (set.has(agentId)) return
  set.add(agentId)
  helpers.set(projectId, set)
  emit(projectId)
}
function helpersOf(o: Open): { id: string; title: string }[] {
  const set = helpers.get(o.projectId)
  const out: { id: string; title: string }[] = []
  for (const id of set ?? []) {
    if (liveRun(o.projectId, id)) out.push({ id, title: threadTitle(o.projectId, id) })
    else set?.delete(id)
  }
  return out
}

function currentOf(o: Open): MotionCurrent {
  return { ...o.session.view(), stageUrl: o.stageUrl, exports: o.exports, job: o.job, driver: o.driver, helpers: helpersOf(o) }
}

export function motionView(rawProjectId: unknown): MotionView {
  const project = projectOf(rawProjectId)
  const projectId = project?.id ?? String(rawProjectId ?? '')
  lookForFfmpeg()
  if (!project) return { projectId, motions: [], current: null, ai: aiView(null, undefined), ffmpeg }
  const o = opened.get(project.id)
  let motions: MotionView['motions'] = []
  try {
    motions = motionsOf(project.path)
  } catch {
    // No motion folder yet.
  }
  let defaultModel = ''
  try { defaultModel = filmKey(motionTarget(project)) } catch { /* the picker can still select another account */ }
  const models = motionModels().map(({ key, label }) => ({ key, label }))
  return { projectId: project.id, models, defaultModel, selectedModel: o?.target ? filmKey(o.target) : defaultModel, motions, current: o ? currentOf(o) : null, ai: aiView(project, o), ffmpeg, agents: agentsOf(project.id), working: workingNow() }
}

// The Jobs list reads every motion's files; the view goes out several times a second while a motion
// opens or its AI works, so the list is reused for a moment (a new or archived motion clears it).
const LIST_MS = 1500
const listCache = new Map<string, { at: number; list: MotionView['motions'] }>()
function motionsOf(projectPath: string): MotionView['motions'] {
  const key = path.resolve(projectPath).toLowerCase()
  const have = listCache.get(key)
  if (have && Date.now() - have.at < LIST_MS) return have.list
  const list = listMotions(projectPath)
  listCache.set(key, { at: Date.now(), list })
  return list
}
const listChanged = (projectPath: string) => listCache.delete(path.resolve(projectPath).toLowerCase())

// The dots by the other motions in the selector: one working behind, or how it ended there.
function agentsOf(projectId: string): Record<string, MotionAgentMark> {
  const out: Record<string, MotionAgentMark> = {}
  for (const [slug, m] of desk.marks(projectId)) out[slug] = m
  for (const o of desk.behind(projectId)) if (o.ai) out[o.slug] = agentMark({ busy: o.ai.busy, doing: o.ai.doing, lines: o.ai.lines, sinceVersion: o.turnVersion, version: o.session.version })
  return out
}

const dirty = new Set<string>()
let emitTimer: NodeJS.Timeout | null = null
function emit(projectId: string): void {
  dirty.add(projectId)
  if (emitTimer) return
  emitTimer = setTimeout(() => {
    emitTimer = null
    const ids = [...dirty]
    dirty.clear()
    if (!win || win.isDestroyed()) return
    for (const id of ids) win.webContents.send(MOTION_UPDATE, motionView(id))
  }, 30)
}

function lookForFfmpeg(): void {
  if (ffmpegLooked) return
  ffmpegLooked = true
  void findFfmpeg()
    .then((p) => {
      ffmpeg = !!p
    })
    .catch(() => {})
}

export function setMotionUi(window: BrowserWindow): void {
  win = window
}

// ---- Requests to the hidden MotionHost ----

type Pending = { resolve: (r: MotionReply) => void; timer: NodeJS.Timeout; ms: number }
const pending = new Map<string, Pending>()

type RequestBody = MotionRequest extends infer R ? (R extends { id: string } ? Omit<R, 'id'> : never) : never

// ms: how long to wait for a first answer; idleMs (exports): how long between progress messages
// once the work has started (keepAlive), so a job waiting its turn isn't timed out as stalled.
function ask(req: RequestBody, ms: number, id: string = randomUUID(), idleMs = ms): Promise<MotionReply> {
  if (!win || win.isDestroyed()) return Promise.resolve({ ok: false, error: 'The Evani.App window isn’t open.' })
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      resolve({ ok: false, error: 'The preview didn’t answer in time.' })
    }, ms)
    pending.set(id, { resolve, timer, ms: idleMs })
    win!.webContents.send(MOTION_REQUEST, { ...req, id })
  })
}

// Progress keeps a long request (an export) alive.
function keepAlive(id: string): void {
  const p = pending.get(id)
  if (!p) return
  clearTimeout(p.timer)
  p.timer = setTimeout(() => {
    pending.delete(id)
    p.resolve({ ok: false, error: 'The export stopped making progress.' })
  }, p.ms)
}

function reply(rawId: unknown, raw: unknown): void {
  const id = String(rawId ?? '')
  const p = pending.get(id)
  if (!p) return
  pending.delete(id)
  clearTimeout(p.timer)
  const r = raw as MotionReply
  p.resolve(r && typeof r === 'object' && typeof (r as { ok?: unknown }).ok === 'boolean' ? r : { ok: false, error: 'The preview sent an answer that made no sense.' })
}

// A new version is on disk: the host loads it hidden and reports ready / error (so a checkpoint is
// marked even when the tab isn't on screen). One at a time; only the newest waiting one runs next.
function check(o: Open, version: number): void {
  if (o.checking !== null) {
    o.checkNext = version
    return
  }
  o.checking = version
  void ask({ kind: 'check', projectId: o.projectId, slug: o.session.slug, url: stageSrc({ stageUrl: o.stageUrl, version }, true), version }, CHECK_MS).finally(() => {
    o.checking = null
    const next = o.checkNext
    o.checkNext = null
    if (next !== null && next > version && desk.isLive(o) && !o.session.closed) check(o, next)
  })
}

// ---- Opening a motion ----

async function openMotion(project: Project, rawSlug: unknown): Promise<Open | null> {
  let slug = typeof rawSlug === 'string' && isSlug(rawSlug) ? rawSlug : null
  if (!slug) {
    // The newest one in the Jobs list (archived ones only open when asked for by name).
    const list = listMotions(project.path).filter((m) => !m.archivedAt)
    if (!list.length) return null
    slug = [...list].sort((a, b) => b.updatedAt - a.updatedAt)[0].slug
  }
  const dir = motionDir(project.path, slug)
  if (fs.lstatSync(path.dirname(dir)).isSymbolicLink() || fs.lstatSync(dir).isSymbolicLink()) throw Error('Open a motion folder inside the project, without links.')
  if (!fs.existsSync(path.join(dir, 'motion.json')) && !fs.existsSync(dir)) throw new Error(`There’s no motion called ${slug}.`)
  const have = opened.get(project.id)
  if (have && sameDir(have.session.dir, dir) && !have.session.closed) return have
  const savedTarget = readFilmTarget(project, dir)
  // Its AI was still working behind the one on screen: back on screen as it is (nothing restarts).
  const back = desk.takeBack(project.id, motionKey(dir))
  if (have) leave(have)
  if (back && !back.session.closed) {
    opened.set(project.id, back)
    desk.mark(project.id, back.slug, null)
    emitAll()
    return back
  }
  if (back) closeOpen(back, 'moved')
  desk.mark(project.id, slug, null)
  const stageUrl = await server.stageUrl(dir)
  ensureKitCopy(dir, kitJs)
  ensureKitCopy(dir, songKitJs, SONG_KIT_COPY)
  sweepUploads(dir)
  const o: Open = {
    projectId: project.id,
    key: motionKey(dir),
    slug,
    session: null as unknown as MotionSession,
    stageUrl,
    driver: { kind: 'ai' },
    job: null,
    jobRequest: null,
    exports: readExports(dir),
    target: savedTarget ?? (chatOf(dir)?.sessionId ? { kind: 'claude' } : undefined),
    ai: null,
    lastWhy: '',
    threadWhy: '',
    undoNote: null,
    checking: null,
    checkNext: null,
    turnVersion: 0
  }
  o.session = createMotionSession({
    dir,
    slug,
    // Its first look at the files runs in the background, in small pieces, with "Opening the
    // motion…" in the preview meanwhile: a large motion no longer freezes the app while it opens.
    background: true,
    onChange: () => emit(project.id),
    onVersion: (v) => {
      // The export reads the folder as it renders, so a change now would mix two versions in one video.
      if (o.job?.state === 'running') cancelJob(o, `Export stopped: the motion changed (version ${v}) while it was exporting. Export again to get the new version.`)
      check(o, v)
    }
  })
  opened.set(project.id, o)
  // The version on screen is known once the first look is done (an outside change since the last
  // checkpoint makes a new one): checked then, and the tab hears it.
  void o.session.ready.then(() => {
    if (o.session.closed) return
    check(o, o.session.version)
    emit(project.id)
  })
  emit(project.id)
  return o
}

// ---- Each motion keeps its own chat (open another motion and come back: it's still there) ----
// Before, opening another motion closed Motion AI and wiped its chat: a producer's questions
// ("who is it for, how long?") vanished and the film stayed on its starter scene with nothing
// saying why. Now the chat (and the conversation's id) is kept per motion folder, in memory and in
// .motion/chat.json, and the next Motion AI for that motion starts from it.

const chats = new Map<string, MotionChat>()
const chatKey = (dir: string) => path.resolve(dir).toLowerCase()
const chatTimers = new Map<string, NodeJS.Timeout>()

function chatOf(dir: string): MotionChat | null {
  const have = chats.get(chatKey(dir))
  if (have) return have
  const read = readMotionChat(dir)
  if (read) chats.set(chatKey(dir), read)
  return read
}

// The chat as it is now, into memory at once and onto disk shortly after (now: at once).
function keepChat(dir: string, chat: MotionChat, now = false): void {
  const key = chatKey(dir)
  chats.set(key, chat)
  const t = chatTimers.get(key)
  if (t) clearTimeout(t)
  chatTimers.delete(key)
  const save = () => {
    chatTimers.delete(key)
    const c = chats.get(key)
    try {
      if (c) writeMotionChat(dir, c)
    } catch {
      // Kept in memory; the file is only for restarts.
    }
  }
  if (now) save()
  else chatTimers.set(key, setTimeout(save, 1500))
}

// Closed for good (the app quitting, or a motion nobody works on any more). Opening another motion
// never cuts a reply off now: a motion whose AI works moves behind instead (leave).
function closeOpen(o: Open, why: 'moved' | 'quit'): void {
  if (o.ai) {
    // A reply that was still coming is cut off (only when Evani.App closes): the chat says so.
    const cut = o.ai.busy && why === 'quit' ? [{ id: randomUUID(), who: 'note' as const, text: 'Motion AI stopped when you closed Evani.App. Send again to carry on.', at: Date.now(), bad: true }] : []
    keepChat(o.session.dir, { lines: [...o.ai.lines, ...cut], sessionId: o.ai.sessionId }, true)
  }
  // Detached first: close() forgets its chat and says so through onChange, which must not save
  // that empty chat over the one just kept.
  const ai = o.ai
  o.ai = null
  ai?.close(why === 'quit' ? 'quit' : 'moved')
  o.unregister?.()
  o.unregister = undefined
  o.session.close()
  server.unregister(o.session.dir)
  if (o.job?.state === 'running') cancelJob(o)
  desk.drop(o)
}

// Another motion goes on screen. One whose AI is working keeps working behind it, and its result
// lands in it (the owner: it was stopped before, "Motion AI stopped when you opened another
// motion"); any other closes (its chat stays with the motion).
function leave(o: Open): void {
  if (!o.ai?.busy) return closeOpen(o, 'moved')
  // The export reads the folder on screen; the AI behind keeps changing it.
  if (o.job?.state === 'running') cancelJob(o, 'Export stopped: you opened another motion. Export again from this one when you’re back.')
  desk.hide(o)
}

// A motion behind whose AI finished: closed, with a mark for the dot by its name (until it's opened).
function retire(o: Open): void {
  if (!desk.isBehind(o) || !o.ai || o.ai.busy) return
  desk.mark(o.projectId, o.slug, agentMark({ busy: false, lines: o.ai.lines, sinceVersion: o.turnVersion, version: o.session.version }))
  closeOpen(o, 'moved')
  emitAll(o.projectId)
}

// Every project with a motion open hears it (the working count is shared by all of them).
function emitAll(also?: string): void {
  const ids = new Set(desk.all().map((o) => o.projectId))
  if (also) ids.add(also)
  for (const id of ids) emit(id)
}

async function open(rawProjectId: unknown, rawSlug: unknown): Promise<MotionView> {
  const project = projectOf(rawProjectId)
  if (!project) return motionView(rawProjectId)
  // Restore the transcript without launching a provider until the first message.
  await openMotion(project, rawSlug).catch(() => null)
  return motionView(project.id)
}

// targetSeconds: the Duration box's length in whole seconds (src/shared/motionDuration.ts); the tab
// requires it, so a new motion from the form without a valid one is refused here too.
async function create(rawProjectId: unknown, rawTitle: unknown, rawTarget: unknown, rawBrief?: unknown, rawModel?: unknown): Promise<MotionResult> {
  const project = projectOf(rawProjectId)
  if (!project) return { ok: false, error: 'No project.' }
  const title = one(rawTitle, 120)
  if (!title) return { ok: false, error: 'Give the motion a name first.', view: motionView(project.id) }
  if (!isTargetSeconds(rawTarget)) return { ok: false, error: `Set how long the video should be. ${DURATION_HELP}`, view: motionView(project.id) }
  // Its brief goes straight to a new Motion AI: not while the most that may work at once already do.
  let target: MotionTarget
  try {
    if (!rawModel) await refreshFilm(project)
    target = motionTarget(project, rawModel)
    if (rawModel) await refreshFilm(project, target)
    checkFilm(project, target)
  } catch (e) { return { ok: false, error: (e as Error).message } }
  if (target.kind !== 'orchestrator') {
    const full = limitError(workingNow())
    if (full) return { ok: false, error: full, view: motionView(project.id) }
  }
  try {
    // The brief (when the form sends it) also chooses the music (motionMusicCore.ts).
    const { slug } = createMotion(project.path, title, rawTarget, typeof rawBrief === 'string' ? rawBrief.slice(0, 8000) : undefined)
    keepFilmTarget(project, motionDir(project.path, slug), target)
    listChanged(project.path)
    const created = await openMotion(project, slug)
    if (!created || opened.get(project.id) !== created) throw Error('The open film changed before the brief was sent.')
    return { ok: true, view: motionView(project.id) }
  } catch (e) {
    return { ok: false, error: `Couldn’t make it: ${one((e as Error).message, 200)}`, view: motionView(project.id) }
  }
}

// The Jobs list's Archive (on) and Restore (off). Nothing is deleted: the motion keeps its folder,
// history, chat and exports, and only leaves the list. Archiving the one on screen opens the newest
// other job in its place (or the empty page when there is none); its Motion AI, if working, carries
// on behind as when another motion is opened.
async function archive(rawProjectId: unknown, rawSlug: unknown, rawOn: unknown): Promise<MotionResult> {
  const project = projectOf(rawProjectId)
  if (!project) return { ok: false, error: 'No project.' }
  const slug = typeof rawSlug === 'string' && isSlug(rawSlug) ? rawSlug : null
  const on = rawOn !== false
  listChanged(project.path)
  if (!slug || !setMotionArchived(project.path, slug, on)) return { ok: false, error: 'That motion isn’t there any more.', view: motionView(project.id) }
  listChanged(project.path)
  const o = opened.get(project.id)
  if (on && o?.slug === slug) {
    const next = listMotions(project.path).find((m) => !m.archivedAt && m.slug !== slug)
    if (next) await openMotion(project, next.slug).catch(() => null)
    else leave(o)
  }
  emitAll(project.id)
  return { ok: true, view: motionView(project.id) }
}

// ---- The tab's own AI ----

function aiRunOf(project: Project, rawWorker: unknown): { run: AiRun; label: string } {
  const picked = typeof rawWorker === 'string' ? devWorkerChoice({ worker: rawWorker }, project) : null
  const roster = rosterFor(workerPolicyOf(project))
  const w = roster.find((x) => x.name === (picked ?? AI_WORKER)) ?? workerByName(picked ?? AI_WORKER) ?? workerByName(AI_FALLBACK)!
  const r = workerRunOf(w)
  return { run: { model: r.model, ...(r.effort ? { effort: r.effort } : {}) }, label: devWorkerLabel(w.name) }
}

// The AI's own two tools: the picture at a moment, and the stage's state. Always its own motion's,
// even while another motion is on screen (it works behind it).
function aiServer(project: Project, o: Open) {
  const mine = () => (desk.isLive(o) && !o.session.closed ? o : undefined)
  return [
      tool(
        'motion_frame',
        'The picture of the motion at moment t (seconds), exactly as the export draws it. width: the picture width (default 960).',
        { t: z.number().min(0), width: z.number().int().min(64).max(1920).optional() },
        async (args) => frameOf(mine(), args)
      ),
      tool('motion_status', 'Whether the page plays or what broke (with its console), the checkpoints and the exports.', {}, async () => {
        const m = mine()
        return m ? text(statusText(m)) : text('Motion closed.', true)
      }),
      tool(
        'motion_add_picture',
        'Copy a picture from the project (a screenshot, a logo, an icon) into the motion folder so the film can show it. from: its path in the project; to: where in the motion folder (default assets/<its name>). One checkpoint.',
        { from: z.string().max(500), to: z.string().max(200).optional() },
        async (args) => addPictureTo(project, mine(), args)
      )
    ]
}

function ensureAi(project: Project, o: Open): MotionAi {
  if (o.ai) return o.ai
  const dir = o.session.dir
  const rel = path.relative(project.path, dir).split(path.sep).join('/')
  const place = { root: project.path, gameDir: dir, game: rel }
  const seed = chatOf(dir)
  let ai: MotionAi | null = null
  let wasBusy = false
  // Its folders: the motion's own, its project, and the other registered projects (read-only unless the
  // motion's record says it is about them). Known to the hooks as a helper session while it lives.
  const folders = motionFolders(dir, refOf(project), getState().projects.filter((p) => !isAssistant(p) && p.path && fs.existsSync(p.path)).map(refOf), readMotionRecord(dir))
  const helperId = `motion-ai:${o.slug}`
  o.unregister?.()
  o.unregister = registerHelperSession(project.id, helperId, `Motion AI (${o.slug})`, motionWritableOthers(folders))
  const changed = () => {
    if (!ai || o.ai !== ai) return
    keepChat(dir, { lines: [...ai.lines], sessionId: ai.sessionId })
    if (ai.busy !== wasBusy) {
      wasBusy = ai.busy
      emitAll(project.id)
    }
    if (!ai.busy && desk.isBehind(o)) setTimeout(() => retire(o), 0)
    emit(project.id)
  }
  const prefix = () => motionPrefix({ rel, manifest: o.session.manifest, layout: listLayout(dir), kit: kitExports(kitJs), music: musicLineOf(project.path, o.slug) })
  const now = () => motionNowLine({ version: o.session.version, stage: o.session.stage, manifest: o.session.manifest, problems: o.session.problems })
  const target = o.target
  if (target?.kind === 'codex') {
    const definitions = [...aiServer(project, o), tool('motion_write',
      'Save complete text files relative to this film. One checkpoint per call. Returns preview feedback.',
      { files: z.array(z.object({ path: z.string().max(200), content: z.string() })).min(1).max(20), why: z.string().max(300).optional() },
      async ({ files, why }) => {
        const saved = writeMotionFiles(dir, files)
        if (!saved.ok) return text(saved.reason, true)
        const verdict = await aiSaved(o.session, why || o.lastWhy)
        return text([verdict || 'Files unchanged.', composedNote(project.path, o.slug)].filter(Boolean).join(' '))
      })]
    ai = createFilmAi({
      target, seed: seed?.lines ?? [], changed, now,
      prefix: lines => [prefix(), motionChatRecap(lines)].filter(Boolean).join('\n\n'),
      saveThread: id => {
        target.threadId = id
        keepFilmTarget(project, dir, target)
      },
      launch: turn => launchFilm(project, target, turn,
        [MOTION_SYSTEM, helperCoreText(project, 'every-agent'),
          'Your working directory is the project root. Your film is in ' + rel + '. Native file access is read-only. Save only with motion_write using paths relative to this film. Use motion_add_picture for project images. Inspect motion_status and motion_frame after editing. Ask questions in your reply.'].join('\n\n'), {
          definitions: () => definitions,
          async call(_project, _id, def, args, signal) {
            await o.session.ready
            if (signal.aborted || turn.signal.aborted || o.ai !== ai || !desk.isLive(o) || o.session.closed) return text('Motion closed.', true)
            checkFilm(project, target)
            return def.handler(args, { signal } as any)
          }
        })
    })
    o.ai = ai
    return ai
  }
  const made = createGameAi({
    seed: seed ?? undefined,
    query: sdkQuery as any,
    place,
    env: projectClaudeEnv(project),
    claudePath: getState().settings.claudePath.trim() || undefined,
    // A project helper: a worker's tools and approval rules (the shared path below), plus its own tools.
    system: `${MOTION_SYSTEM}

${motionFolderNote(folders)}

${helperCoreText(project, 'every-agent')}`,
    mcp: { name: MOTION_AI_SERVER, tools: MOTION_AI_TOOL_NAMES, server: () => createSdkMcpServer({ name: MOTION_AI_SERVER, version: '1.0.0', tools: aiServer(project, o) }) },
    guard: (t, input) => motionHelperGuard(folders, t, input),
    shape: (own) => motionHelperOptions(helperBase(project, helperId, o.slug), own, { folders, guard: (t, input) => motionHelperGuard(folders, t, input), autoAllow: (t, input) => motionAutoAllow(folders, t, input) }),
    describe: describeMotionStep,
    // One checkpoint per step; the AI hears whether the new version loaded or what broke.
    // A composed score in the save is recorded (or its mistake told), after the stage's verdict.
    onWrite: () => {
      if (o.session.closed) return null
      const saved = aiSaved(o.session, o.lastWhy)
      const music = composedNote(project.path, o.slug)
      return saved && music ? saved.then((v) => `${v} ${music}`) : saved
    },
    steer: true,
    // A fresh conversation for a chat that has lines already (the old one is gone): with a recap.
    prefix: () => [prefix(), motionChatRecap(ai?.lines ?? [])].filter(Boolean).join('\n\n'),
    nowLine: now,
    // Restart & update: nothing new starts while it pauses, and a reply that's coming is waited for.
    preTool: () => pauseGate.preTool(project.id),
    gate: () => pauseGate.blocked('gameAi', project.id),
    track: () => pauseGate.track('gameAi', `Motion AI (${o.slug})`, project.id, false),
    own: (options) => ownSession(options, { name: `Motion AI (${o.slug})`, kind: 'studio', account: accountName(accountOf(project)), project: project.path, projectId: project.id }),
    onChange: changed
  })
  ai = made
  o.ai = made
  return made
}

const refOf = (p: Project): MotionProjectRef => ({ id: p.id, name: p.name, path: p.path })

// The helper session a worker in a session of its own gets (built for the project's account), its
// steps' cards asked the way a helper's are (threadDirect.ts). Built at every start, so a tool, rule or
// setting added since reaches it on its next start.
function helperBase(project: Project, id: string, slug: string): Record<string, any> {
  const account = accountOf(project)
  const built = orchestratorOptions(project, helperStepAsking(project, id), { account })
  return helperSessionOptions(built, { id, name: `Motion AI (${slug})`, env: (built.env ?? {}) as Record<string, string>, configDir: configDirFor(account), defaultConfigDir: defaultConfigDir() })
}

// ---- Talking to whoever drives the tab ----

const liveRun = (projectId: string, agentId: string) => getActivity(projectId).runs.some((r) => r.id === agentId && !r.endedAt)
const threadTitle = (projectId: string, agentId: string) => one(getActivity(projectId).runs.find((r) => r.id === agentId)?.task, 80) || helperSessionName(projectId, agentId) || 'a worker'

const threadText = (o: Open, body: string) =>
  `[From the Motion tab, motion/${o.session.slug}, version ${o.session.version} on screen] ${body}\n(Use motion_write or edit the folder; motion_frame and motion_status show the result.)`

async function send(rawProjectId: unknown, rawText: unknown, rawAt: unknown, rawWorker?: unknown, rawImages?: unknown, expectedSlug?: unknown): Promise<MotionSendResult> {
  const project = projectOf(rawProjectId)
  if (!project) return { ok: false, error: 'No project.' }
  // The words and the pictures that go with them (paste, drop or + in the composer): checked like every AI box.
  const plan = planMotionSend(rawText, rawImages)
  if (!plan.ok) return plan
  const { typed, images } = plan
  const at = typeof rawAt === 'number' && Number.isFinite(rawAt) && rawAt >= 0 ? rawAt : null
  const o = opened.get(project.id)
  if (!o) return { ok: false, error: 'Open or make a motion first.' }
  if (expectedSlug && o.slug !== expectedSlug) return { ok: false, error: 'The open film changed. Reopen your film before sending the brief.' }
  const body = timestampPrompt(typed, at)
  if (o.driver.kind === 'thread') {
    const agentId = o.driver.agentId
    if (!liveRun(project.id, agentId)) return { ok: false, error: `${o.driver.title} has finished. Pick Motion AI or another thread to talk to.` }
    o.threadWhy = body
    o.session.attribute({ who: `Worker: ${o.driver.title}`, whoKind: 'agent', why: body }, 120_000)
    await queue.sendToThread(project.id, agentId, threadText(o, body), 'steer', images, true)
    o.session.note('info', `Sent to ${o.driver.title}: ${body}`, 'You')
    return { ok: true, to: 'thread', steered: true }
  }
  try {
    const target = o.target
    if (!o.ai?.busy) await refreshFilm(project, target)
    if (opened.get(project.id) !== o || o.target !== target || o.driver.kind !== 'ai') return { ok: false, error: 'The film or model changed. Send again.' }
    o.target ??= motionTarget(project)
  } catch (e) { return { ok: false, error: (e as Error).message } }
  if (o.target.kind === 'orchestrator') {
    // Another account or provider for this project: the orchestrator takes it, with the tools.
    queue.send(project.id, `From the Motion tab (motion/${o.session.slug}): ${body}\nHave a worker build it live with motion_open and motion_write (the user watches the Motion tab). ${MOTION_PRODUCER_NOTE}`, images, 'queue', { byYou: true })
    o.session.note('info', `Sent to the orchestrator: ${body}`, 'You')
    return { ok: true, to: 'thread', steered: false }
  }
  return sendToAi(project, o, body, rawWorker, images)
}

// The brief or message into this motion's own Motion AI (the tab's composer, the New form, and the
// orchestrator's motion_create_job all end here). A working AI is steered; a new run waits while the
// most allowed already work.
function sendToAi(project: Project, o: Open, body: string, rawWorker?: unknown, images: ImageAttachment[] = []): MotionSendResult {
  if (o.ai?.stopping) return { ok: false, error: 'Motion AI is stopping. Send again when it finishes.' }
  if (!o.ai?.busy) {
    const full = limitError(workingNow())
    if (full) return { ok: false, error: full }
  }
  try {
    o.target ??= motionTarget(project)
    checkFilm(project, o.target, images.length > 0)
    if (!o.ai) keepFilmTarget(project, o.session.dir, o.target)
  } catch (e) { return { ok: false, error: (e as Error).message } }
  const ai = ensureAi(project, o)
  const steered = ai.busy
  if (!steered) o.turnVersion = o.session.version
  const note = o.undoNote
  o.undoNote = null
  o.lastWhy = body
  const { run, label } = o.target.kind === 'codex'
    ? { run: o.target, label: [o.target.model, o.target.effort].filter(Boolean).join(' · ') }
    : aiRunOf(project, rawWorker)
  ai.send(note ? `${note}\n\n${body}` : body, run, { shown: body, tag: motionSendTag(label, images), ...(images.length ? { images } : {}) })
  emit(project.id)
  return { ok: true, to: 'ai', steered }
}

async function stop(rawProjectId: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  const project = projectOf(rawProjectId)
  const o = project ? opened.get(project.id) : undefined
  if (!project || !o) return { ok: false, error: 'Nothing is being built here.' }
  if (o.driver.kind === 'thread') {
    if (!liveRun(project.id, o.driver.agentId)) return { ok: false, error: `${o.driver.title} has finished already.` }
    await queue.sendToThread(project.id, o.driver.agentId, `[From the Motion tab] Stop now: the user pressed Stop. Make no more changes to motion/${o.session.slug} and wait for their next message.`, 'steer', [], true)
    o.session.note('info', `Asked ${o.driver.title} to stop.`, 'You')
    return { ok: true }
  }
  if (!o.ai?.busy) return { ok: false, error: 'Motion AI isn’t working on anything.' }
  await o.ai.halt()
  o.session.note('info', 'Stopped Motion AI.', 'You')
  emit(project.id)
  return { ok: true }
}

function setDriver(rawProjectId: unknown, raw: unknown): MotionView {
  const project = projectOf(rawProjectId)
  const o = project ? opened.get(project.id) : undefined
  if (!project || !o) return motionView(rawProjectId)
  const id = String(raw ?? '')
  if (id.startsWith('model:')) {
    if (o.ai?.busy) throw Error('Wait for this film to finish before changing models.')
    const target = motionTarget(project, id.slice(6))
    if (o.target && filmKey(o.target) === filmKey(target)) return motionView(project.id)
    const chat = chatOf(o.session.dir)
    keepFilmTarget(project, o.session.dir, target)
    const old = o.ai
    o.ai = null
    old?.close('moved')
    o.unregister?.()
    o.unregister = undefined
    o.target = target
    if (chat) keepChat(o.session.dir, { lines: [...chat.lines, { id: randomUUID(), who: 'note', text: 'Model changed. The new conversation starts with a recap of this film.', at: Date.now() }], sessionId: null }, true)
  } else if (id === 'ai' || !id) o.driver = { kind: 'ai' }
  else if (liveRun(project.id, id)) o.driver = { kind: 'thread', agentId: id, title: threadTitle(project.id, id) }
  emit(project.id)
  return motionView(project.id)
}

// ---- Checkpoints ----

function moved(rawProjectId: unknown, how: 'undo' | 'redo' | 'restore', rawId?: unknown): MotionResult {
  const project = projectOf(rawProjectId)
  const o = project ? opened.get(project.id) : undefined
  if (!project || !o) return { ok: false, error: 'Open a motion first.' }
  const r = how === 'undo' ? o.session.undo() : how === 'redo' ? o.session.redo() : o.session.restore(Number(rawId))
  if (!r.ok) return { ok: false, error: r.error, view: motionView(project.id) }
  // The AI (or the thread) hears it with its next message: the files changed under it.
  const what = r.entry.why ? `“${one(r.entry.why, 120)}”` : r.entry.summary
  o.undoNote = `(The user ${how === 'redo' ? 'redid a change' : 'went back'}: the files are now as they were after ${what}. Read them again before you change them.)`
  return { ok: true, view: motionView(project.id) }
}

// rawSlug: the motion the page was of (a hidden check of one working behind the one on screen goes
// to it, never to the motion on screen); left out, the one on screen.
function stageReport(rawProjectId: unknown, raw: unknown, rawSlug?: unknown): void {
  const project = projectOf(rawProjectId)
  const slug = typeof rawSlug === 'string' && isSlug(rawSlug) ? rawSlug : null
  const o = project ? (slug ? desk.find(project.id, slug) : opened.get(project.id)) : undefined
  if (!o || !raw || typeof raw !== 'object') return
  o.session.stageReport(raw as MotionStageReport)
}

// The read-only code view: a file of the motion now, or as a checkpoint had it.
function readFile(rawProjectId: unknown, rawRel: unknown, rawEntry: unknown): MotionFileResult {
  const project = projectOf(rawProjectId)
  const o = project ? opened.get(project.id) : undefined
  if (!o) return { ok: false, error: 'Open a motion first.' }
  const w = writableRel(String(rawRel ?? ''))
  if (!w.ok) return { ok: false, error: w.reason }
  let buf: Buffer | null = null
  if (typeof rawEntry === 'number' && Number.isInteger(rawEntry) && rawEntry > 0) {
    buf = o.session.fileAt(rawEntry, w.rel)
    if (!buf) return { ok: false, error: 'That checkpoint has no such file.' }
  } else {
    const full = path.join(o.session.dir, ...w.rel.split('/'))
    try {
      const real = fs.realpathSync(full)
      const base = fs.realpathSync(o.session.dir)
      if (path.relative(base, real).startsWith('..')) return { ok: false, error: 'That file isn’t in the motion folder.' }
      const st = fs.statSync(real)
      if (!st.isFile()) return { ok: false, error: 'That isn’t a file.' }
      if (st.size > MAX_TEXT_FILE) return { ok: true, text: '', bytes: st.size, binary: true }
      buf = fs.readFileSync(real)
    } catch {
      return { ok: false, error: 'That file is gone.' }
    }
  }
  const binary = buf.subarray(0, 8000).includes(0)
  return { ok: true, text: binary ? '' : buf.toString('utf8'), bytes: buf.length, binary }
}

// ---- Pictures and status (the AI's tools and the threads' tools) ----

const frame = (projectId: string, args: { t: number; width?: number }): Promise<MotionToolResult> => frameOf(opened.get(projectId), args)

async function frameOf(o: Open | undefined, args: { t: number; width?: number }): Promise<MotionToolResult> {
  if (!o) return text('No motion is open in the Motion tab. Open one with motion_open.', true)
  await o.session.ready
  const projectId = o.projectId
  const m = o.session.manifest
  const t = Math.max(0, Math.min(Number(args.t) || 0, m.duration))
  const width = Math.min(Math.max(64, Math.round(args.width ?? 960)), m.width)
  const height = Math.max(2, Math.round((width * m.height) / m.width / 2) * 2)
  const r = await ask({ kind: 'frame', projectId, slug: o.session.slug, url: stageSrc({ stageUrl: o.stageUrl, version: o.session.version }, true), t, width, height, fps: m.fps, duration: m.duration }, FRAME_MS)
  if (!r.ok || !r.png) return text(`Couldn’t draw that moment: ${r.ok ? 'no picture came back.' : r.error}`, true)
  return { content: [{ type: 'image', data: r.png, mimeType: 'image/png' }, { type: 'text', text: `Version ${o.session.version} at ${timeLabel(t)} (${width}x${height}).` }] }
}

// The tab's AI copies a project picture into the motion: one checkpoint, then the stage's verdict.
async function addPictureTo(project: Project, o: Open | undefined, args: { from: string; to?: string }): Promise<MotionToolResult> {
  if (!o || o.session.closed) return text('No motion is open in the Motion tab.', true)
  const r = copyPicture({ root: project.path, dir: o.session.dir }, args.from, args.to)
  if (!r.ok) return text(r.reason, true)
  const verdict = aiSaved(o.session, o.lastWhy)
  return text(`Added ${r.rel} (use it from the scene as '${r.rel}', e.g. loadImages({ shot: '${r.rel}' }) then card(parent, 'shot', null, width)). ${verdict ? await verdict : 'It was there already.'}`)
}

function statusText(o: Open): string {
  const s = o.session
  const v = s.view()
  const m = v.manifest
  const lines = [
    `Motion "${v.title}" (motion/${v.slug}): ${m.width}x${m.height}, ${m.fps} fps, ${m.duration} s, entry ${m.entry}.${m.targetSeconds ? ` Target length asked for: ${formatDuration(m.targetSeconds)} (${m.targetSeconds} s).` : ''}`,
    ...(s.opening ? ['It is still opening (Evani.App is looking at its files); the version below may change once that is done.'] : []),
    `Version ${v.version} on screen: ${s.stage.state === 'ready' ? 'it plays fine' : s.stage.state === 'error' ? `it has a problem${s.stage.where ? ` (${s.stage.where})` : ''}: ${one(s.stage.error, 600)}` : 'it is loading'}.`,
    ...(v.manifestProblems.length ? [`motion.json: ${v.manifestProblems.join(' ')}`] : []),
    ...(s.stage.warning ? [`Check: ${s.stage.warning}`] : []),
    ...(s.stage.logs.length ? [`Console: ${s.stage.logs.slice(-10).map((l) => `[${l.level}] ${one(l.text, 300)}`).join(' | ')}`] : []),
    `Driven by: ${o.driver.kind === 'ai' ? 'Motion AI' : o.driver.title}.`,
    `Checkpoints (newest first): ${[...v.history.entries].reverse().slice(0, 8).map((e) => `#${e.id}${e.id === v.history.head ? ' (on screen)' : ''} ${e.state} by ${e.who}: ${one(e.why || e.summary, 100)}`).join('; ') || 'none'}.`,
    `Files: ${v.files.map((f) => f.rel).slice(0, 40).join(', ')}.`,
    o.job ? `Export: ${jobLabel(o.job)} (job ${o.job.id}).` : 'No export running.',
    `Exports: ${o.exports.slice(-5).map((e) => `${e.file} (${e.codec}, ${e.frames} frames, ${e.duration} s${e.note ? `; ${e.note}` : ''})`).join('; ') || 'none yet'}.`
  ]
  return lines.join('\n')
}

function status(projectId: string): MotionToolResult {
  const o = opened.get(projectId)
  if (!o) {
    const project = projectOf(projectId)
    const list = project ? listMotions(project.path) : []
    return text(`No motion is open in the Motion tab.${list.length ? ` Motions here: ${list.map((m) => m.slug).join(', ')}.` : ''} Open or make one with motion_open.`)
  }
  return text(statusText(o))
}

// ---- Making a motion's sound for Play (the window's background worker) in the computer queue ----
// A five-minute motion's sound is seconds of one core (music composed, tracks mixed): it waits for a
// place like any heavy job and gives it back when done. A window that never says so (closed
// meanwhile) gives it back after SOUND_HOLD_MS.

const SOUND_HOLD_MS = 5 * 60_000
const soundHolds = new Map<string, NodeJS.Timeout>()

async function soundBegin(rawProjectId: unknown, rawTitle: unknown): Promise<{ ok: true; jobId: string } | { ok: false; error: string }> {
  const project = projectOf(rawProjectId)
  if (!project) return { ok: false, error: 'No project.' }
  const jobId = randomUUID()
  const got = await queueMotionSound({ jobId, projectId: project.id, projectName: project.name, title: motionSoundTitle(one(rawTitle, 120)) })
  if (got !== 'admitted') return { ok: false, error: 'it was taken out of the computer queue' }
  const t = setTimeout(() => soundEnd(jobId, 'the window never said the sound was made'), SOUND_HOLD_MS)
  t.unref?.()
  soundHolds.set(jobId, t)
  return { ok: true, jobId }
}

function soundEnd(rawJobId: unknown, why = 'the sound is made'): void {
  const jobId = String(rawJobId ?? '')
  const t = soundHolds.get(jobId)
  if (!t) return
  clearTimeout(t)
  soundHolds.delete(jobId)
  endMotionSound(jobId, why)
}

// ---- Exports ----

interface Upload {
  projectId: string
  jobId: string
  tmp: string
  bytes: number
}
const uploads = new Map<string, Upload>()

function dropUpload(id: string): void {
  const u = uploads.get(id)
  if (!u) return
  uploads.delete(id)
  fs.promises.rm(u.tmp, { force: true }).catch(() => {})
}

// A job that ended without a saved video: none of its half-sent bytes stay in .motion/.
function dropJobUploads(jobId: string): void {
  for (const [id, u] of [...uploads]) if (u.jobId === jobId) dropUpload(id)
}

// Half-sent videos left in .motion/ by an earlier run (the app closed mid-save); never one in use.
function sweepUploads(dir: string): void {
  const state = path.join(dir, MOTION_STATE_DIR)
  const inUse = new Set([...uploads.values()].map((u) => path.resolve(u.tmp).toLowerCase()))
  let names: string[] = []
  try {
    names = fs.readdirSync(state)
  } catch {
    return
  }
  for (const n of names) {
    if (!/^upload-[\w-]+\.part$/.test(n)) continue
    const full = path.join(state, n)
    if (!inUse.has(path.resolve(full).toLowerCase())) fs.promises.rm(full, { force: true }).catch(() => {})
  }
}

// The host stops a job main has given up on (a timeout), so it doesn't run later anyway.
function stopInHost(jobId: string): void {
  void ask({ kind: 'cancel', jobId }, 10_000)
}

function startExport(projectId: string, format: MotionFormat, by: string): { ok: true; jobId: string } | { ok: false; error: string } {
  const o = opened.get(projectId)
  if (!o) return { ok: false, error: 'Open a motion first.' }
  if (!MOTION_FORMATS.includes(format)) return { ok: false, error: 'Pick MP4, WebM or GIF.' }
  if (o.job?.state === 'running') return { ok: false, error: 'An export is already running. Wait for it or stop it first.' }
  if (o.session.opening) return { ok: false, error: 'The motion is still opening. Export once it shows in the preview.' }
  // Evani.Live Stream is live: the video encoder and graphics card are the stream's until it ends.
  if (liveHold()) return { ok: false, error: 'A live stream is running, so exports wait until it ends. Export again once the stream has stopped.' }
  const job: MotionJob = { id: randomUUID(), format, state: 'running', phase: 'starting', done: 0, total: 0, startedAt: Date.now(), by }
  o.job = job
  const requestId = randomUUID()
  o.jobRequest = requestId
  const session = o.session
  const manifest = session.manifest
  emit(projectId)
  // The stage page on the segment addresses too, for a long export's segments (none when this
  // computer refuses them: the export is then made by one worker, as before).
  const urls = server
    .segmentUrls(session.dir, SEGMENT_MAX_WORKERS + 1)
    .then((all) => all.slice(1).map((u) => stageSrc({ stageUrl: u, version: session.version }, true)))
    .catch(() => [] as string[])
  const stoppedReply: MotionReply = { ok: false, error: 'Export stopped.' }
  const live = () => job.state === 'running' && o.jobRequest === requestId
  // While it runs (waiting for its place, then until its answer: done, failed, stopped or timed out),
  // the window's page keeps full speed even when the window is minimised or covered (keepRunning.ts).
  const letGo = holdKeepRunning(`Motion export ${job.id}`)
  // The idle timer starts with the job's first progress: until then it may be waiting its turn.
  const asked = urls
    .then(async (segmentUrls): Promise<MotionReply> => {
      // Stopped while the addresses were being got: the window never starts it.
      if (!live()) return stoppedReply
      // How many sections (the same plan the window makes: src/shared/motionSegments.ts), so the queue counts its cores.
      const frames = format === 'gif' ? frameCount(manifest.duration, manifest.fps > 15 ? 15 : Math.max(1, manifest.fps)) : frameCount(manifest.duration, manifest.fps)
      // Sections by free memory as well as cores, within the owner's budget (src/shared/motionMemory.ts; 2026-12-08: six
      // sections chosen by cores alone took the PC to 98% memory).
      const budget = budgetPercentOf(getState().settings)
      const memorySections = sectionsForMemory(memoryRoom(memoryNow(), budget))
      const workers = segmentUrls.length >= 2 ? segmentWorkers(frames, os.cpus().length, segmentUrls.length, memorySections) : 1
      job.sections = workers
      // A place in the computer queue first (it shows there under the project, with its sections). It starts only with
      // room for its expected memory, always (computerQueueCore.ts memShortFor).
      const waiting = new AbortController()
      o.jobQueue = waiting
      const project = getState().projects.find((p) => p.id === projectId)
      const admitted = queueMotionExport({ jobId: job.id, projectId, projectName: project?.name, title: motionExportTitle(manifest.title || session.slug, formatLabel(format), workers), sections: workers, memNeedBytes: exportMemoryNeed(workers) }, waiting.signal)
      // Admitted at once unless it has to wait: then the tab says so until it starts.
      const shown = setTimeout(() => {
        if (live()) {
          job.queued = true
          emit(projectId)
        }
      }, 300)
      const got = await admitted
      clearTimeout(shown)
      if (o.jobQueue === waiting) o.jobQueue = null
      if (job.queued) {
        job.queued = false
        emit(projectId)
      }
      if (got !== 'admitted' || !live()) return stoppedReply
      // The memory watch (motionMemoryWatch.ts): what the window held before its stages open, then a look every few
      // seconds while it runs; it ends with the export, however that ends.
      const memWatch = startMotionMemoryWatch({
        jobId: job.id,
        label: `${manifest.title || session.slug}, ${formatLabel(format)}`,
        projectId,
        sections: workers,
        marker: path.join(app.getPath('userData'), 'WebView2').toLowerCase(),
        ask: (r) => void ask({ kind: 'memory', jobId: job.id, ...r }, 10_000),
        // The owner's Stop on the memory warning: this export only.
        stop: () => {
          if (o.job?.id === job.id) cancelJob(o, 'Stopped from the memory warning.')
        },
        log: (line) => console.info(`[motion] ${line}`),
        budget: () => budgetPercentOf(getState().settings)
      })
      await Promise.race([memWatch.ready, new Promise((r) => setTimeout(r, 10_000))])
      if (!live()) {
        memWatch.end()
        return stoppedReply
      }
      return ask({ kind: 'export', projectId, slug: session.slug, url: stageSrc({ stageUrl: o.stageUrl, version: session.version }, true), urls: segmentUrls, workers, format, manifest, jobId: job.id }, EXPORT_QUEUED_MS, requestId, EXPORT_IDLE_MS).finally(() => memWatch.end())
    })
  void asked.finally(letGo)
  void asked.then(async (r) => {
    // However it ended, its place in the computer queue is given back.
    // Memory ran short: a clean stop with plain words (motionMemory.ts memoryStopMessage), shown as a failure, not a Stop.
    const memoryStop = !r.ok && isMemoryStopMessage(r.error)
    endMotionExport(job.id, r.ok ? 'export finished' : memoryStop ? 'export stopped: memory ran short' : /stopped/i.test(r.error) ? 'export stopped' : 'export failed')
    if (o.jobRequest === requestId) o.jobRequest = null
    if (o.job?.id !== job.id || job.state !== 'running') {
      dropJobUploads(job.id)
      return
    }
    if (!r.ok || !r.export) {
      job.state = !memoryStop && /stopped/i.test(r.ok ? '' : r.error) ? 'cancelled' : 'failed'
      job.message = r.ok ? 'No video came back.' : one(r.error, 300)
      stopInHost(job.id)
      dropJobUploads(job.id)
      session.note('error', jobLabel(job))
      emit(projectId)
      return
    }
    const x = r.export
    const u = uploads.get(x.uploadId)
    if (!u || u.jobId !== job.id || !u.bytes) {
      job.state = 'failed'
      job.message = 'The video’s bytes never arrived.'
      dropJobUploads(job.id)
      emit(projectId)
      return
    }
    // Only this upload is the video; any other the job began is dropped.
    for (const [id, other] of [...uploads]) if (other.jobId === job.id && id !== x.uploadId) dropUpload(id)
    job.phase = 'saving'
    emit(projectId)
    try {
      const ext = x.format === 'gif' ? 'gif' : x.format === 'webm' ? 'webm' : 'mp4'
      const rel = nextExportName(session.dir, session.slug, ext)
      const full = path.join(session.dir, ...rel.split('/'))
      await fs.promises.mkdir(path.dirname(full), { recursive: true })
      await fs.promises.rename(u.tmp, full)
      uploads.delete(x.uploadId)
      const e: MotionExport = {
        file: rel,
        format: x.format,
        bytes: u.bytes,
        at: Date.now(),
        frames: x.frames,
        duration: x.duration,
        width: x.width,
        height: x.height,
        audio: !!x.audio,
        codec: one(x.codec, 60),
        ...(x.note ? { note: one(x.note, 300) } : {}),
        ...(typeof x.lufs === 'number' && Number.isFinite(x.lufs) ? { lufs: Math.round(x.lufs * 10) / 10 } : {})
      }
      o.exports = addExport(session.dir, e)
      job.state = 'done'
      job.file = rel
      if (e.note) job.note = e.note
      session.note('info', `${formatLabel(e.format)} saved: ${rel} (${e.codec}).${e.note ? ` ${e.note}` : ''}`, by)
    } catch (err) {
      dropUpload(x.uploadId)
      job.state = 'failed'
      job.message = `Couldn’t save it: ${one((err as Error).message, 200)}`
    }
    emit(projectId)
  })
  return { ok: true, jobId: job.id }
}

// Stop on the export's row in the computer queue stops the export.
setMotionExportStopper((jobId) => {
  for (const o of opened.values()) if (o.job?.id === jobId) cancelJob(o, 'Export stopped from the computer queue.')
})

function cancelExport(rawProjectId: unknown, why?: string): void {
  const project = projectOf(rawProjectId)
  const o = project ? opened.get(project.id) : undefined
  if (o) cancelJob(o, why)
}

function cancelJob(o: Open, why?: string): void {
  if (!o.job || o.job.state !== 'running') return
  const job = o.job
  job.state = 'cancelled'
  if (why) {
    job.message = why
    o.session.note('info', why)
  }
  stopInHost(job.id)
  dropJobUploads(job.id)
  // Out of the computer queue (waiting or running).
  o.jobQueue?.abort()
  o.jobQueue = null
  job.queued = false
  endMotionExport(job.id, 'stopped by you')
  // The export request ends now; whatever the host sends later is dropped.
  if (o.jobRequest) reply(o.jobRequest, { ok: false, error: 'Export stopped.' })
  emit(o.projectId)
}

function progress(raw: unknown): void {
  const p = raw as MotionProgress
  if (!p || typeof p.jobId !== 'string') return
  for (const o of opened.values()) {
    if (o.job?.id !== p.jobId || o.job.state !== 'running') continue
    if (['starting', 'audio', 'frames', 'finishing', 'saving'].includes(p.phase)) o.job.phase = p.phase
    if (Number.isFinite(p.done)) o.job.done = Math.max(0, Math.floor(p.done))
    if (Number.isFinite(p.total)) o.job.total = Math.max(0, Math.floor(p.total))
    if (p.note) o.job.note = one(p.note, 300)
    if (o.jobRequest) keepAlive(o.jobRequest)
    emit(o.projectId)
  }
}

function uploadBegin(rawJobId: unknown): { ok: true; uploadId: string } | { ok: false; error: string } {
  const jobId = String(rawJobId ?? '')
  for (const o of opened.values()) {
    if (o.job?.id !== jobId || o.job.state !== 'running') continue
    const uploadId = randomUUID()
    const tmp = path.join(o.session.dir, MOTION_STATE_DIR, `upload-${uploadId}.part`)
    try {
      fs.mkdirSync(path.dirname(tmp), { recursive: true })
      fs.writeFileSync(tmp, '')
    } catch (e) {
      return { ok: false, error: `Couldn’t start saving: ${one((e as Error).message, 200)}` }
    }
    uploads.set(uploadId, { projectId: o.projectId, jobId, tmp, bytes: 0 })
    o.job.phase = 'saving'
    if (o.jobRequest) keepAlive(o.jobRequest)
    emit(o.projectId)
    return { ok: true, uploadId }
  }
  return { ok: false, error: 'That export isn’t running any more.' }
}

async function uploadChunk(rawId: unknown, raw: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  const u = uploads.get(String(rawId ?? ''))
  if (!u) return { ok: false, error: 'That export isn’t being saved any more.' }
  const bytes = raw instanceof Uint8Array ? raw : raw instanceof ArrayBuffer ? new Uint8Array(raw) : null
  if (!bytes || bytes.length > MOTION_UPLOAD_CHUNK + 1024) return { ok: false, error: 'A piece of the video was the wrong size.' }
  if (u.bytes + bytes.length > MAX_UPLOAD_BYTES) return { ok: false, error: 'The video is too big to save.' }
  await fs.promises.appendFile(u.tmp, bytes)
  // Stopped while this piece was being written: the write may have made the file again.
  if (uploads.get(String(rawId ?? '')) !== u) {
    await fs.promises.rm(u.tmp, { force: true }).catch(() => {})
    return { ok: false, error: 'That export isn’t being saved any more.' }
  }
  u.bytes += bytes.length
  const o = opened.get(u.projectId)
  if (o?.jobRequest) keepAlive(o.jobRequest)
  return { ok: true }
}

function reveal(rawProjectId: unknown, rawFile: unknown): void {
  const project = projectOf(rawProjectId)
  const o = project ? opened.get(project.id) : undefined
  if (!o) return
  const e = o.exports.find((x) => x.file === rawFile)
  if (e) shell.showItemInFolder(path.join(o.session.dir, ...e.file.split('/')))
}

// ---- Threads driving the tab (the agent tools, and their own file edits) ----

// A thread's own Write / Edit inside the motion on screen: one checkpoint, credited to it.
onHookEvent((project, event, _activity, input) => {
  if (event === 'PreToolUse') noteMotionCaller(project.id, input)
  const t = String(input?.tool_name ?? '')
  const agentId = typeof input?.agent_id === 'string' && input.agent_id ? input.agent_id : null
  // A Motion AI's own saves are its checkpoints already (aiSaved), never a worker's.
  if (isHelperSession(project.id, agentId)) return
  if (event === 'PreToolUse' && MOTION_TOOL_FULL_NAMES.includes(t)) noteHelper(project.id, agentId)
  const o = opened.get(project.id)
  if (!o || o.session.closed) return
  if (!WRITE_TOOLS.has(t)) return
  const file = String(input?.tool_input?.file_path ?? input?.tool_input?.notebook_path ?? '')
  if (!file) return
  const rel = path.relative(o.session.dir, path.resolve(o.session.dir, file))
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return
  noteHelper(project.id, agentId)
  const who = agentId ? `Worker: ${threadTitle(project.id, agentId)}` : 'Orchestrator'
  const why = o.driver.kind === 'thread' && o.driver.agentId === agentId ? o.threadWhy : ''
  if (event === 'PreToolUse') o.session.attribute({ who, whoKind: 'agent', why }, 30_000)
  else if (event === 'PostToolUse') o.session.record({ who, whoKind: 'agent', why })
})

setMotionLiveRunCheck(liveRun)

async function toolOpen(projectId: string, agentId: string, args: { slug?: string; title?: string }): Promise<MotionToolResult> {
  const project = projectOf(projectId)
  if (!project) return text('No project.', true)
  let slug: string | null = args.slug && isSlug(args.slug) ? args.slug : null
  if (args.slug && !slug) return text('That slug isn’t a motion name (lowercase letters, digits and dashes).', true)
  if (!slug && args.title) {
    slug = createMotion(project.path, one(args.title, 120)).slug
    listChanged(project.path)
  }
  const o = await openMotion(project, slug)
  if (!o) return text('There are no motions here yet. Give a title to make one.', true)
  await o.session.ready
  if (agentId !== 'orchestrator' && liveRun(project.id, agentId)) {
    o.driver = { kind: 'thread', agentId, title: threadTitle(project.id, agentId) }
    noteHelper(project.id, agentId)
  }
  emit(project.id)
  return text(`${statusText(o)}\nThe folder: ${o.session.dir}. The kit's source (read-only): ${path.join(o.session.dir, MOTION_STATE_DIR, 'kit', 'engine.js')}.`)
}

async function toolWrite(projectId: string, agentId: string, args: { files: unknown; why?: string }): Promise<MotionToolResult> {
  const o = opened.get(projectId)
  if (!o) return text('No motion is open in the Motion tab. Open one with motion_open first.', true)
  await o.session.ready
  const w = writeMotionFiles(o.session.dir, args.files)
  if (!w.ok) return text(w.reason, true)
  if (liveRun(projectId, agentId)) noteHelper(projectId, agentId)
  const who = agentId === 'orchestrator' ? 'Orchestrator' : `Worker: ${threadTitle(projectId, agentId)}`
  const e = o.session.record({ who, whoKind: 'agent', why: one(args.why, 300) || (o.driver.kind === 'thread' && o.driver.agentId === agentId ? o.threadWhy : '') })
  if (!e) return text('Saved, but nothing changed: the files were the same already.')
  const s = await o.session.waitStage(o.session.version, STAGE_WAIT_MS)
  return text(`Checkpoint #${e.id} (${e.summary}). ${stageVerdict(s)}`, s?.state === 'error')
}

// motion_create_job: the New button plus the first message, for the orchestrator (motionJobCore.ts
// checks the input and keeps one job's steps apart from another's). It uses the tab's own steps:
// create() makes the folder (the Jobs list), open() puts it on screen with its own Motion AI,
// sendToAi() starts it with the brief and the target length.
const jobMakers = new Map<string, ReturnType<typeof createMotionJobMaker>>()
function jobMakerOf(project: Project): ReturnType<typeof createMotionJobMaker> {
  let maker = jobMakers.get(project.id)
  if (!maker) {
    const now = (): Project => projectOf(project.id) ?? project // its account settings may change between calls
    maker = createMotionJobMaker({
      mode: args => motionTarget(now(), undefined, args).kind === 'orchestrator' ? 'orchestrator' : 'direct',
      limit: () => limitError(workingNow()),
      make: async (title, seconds, brief, args) => {
        const p = now()
        const target = motionTarget(p, undefined, args)
        checkFilm(p, target)
        const { slug } = createMotion(p.path, title, seconds, brief)
        keepFilmTarget(p, motionDir(p.path, slug), target)
        listChanged(now().path)
        await open(project.id, slug)
        return { slug, title }
      },
      start: (slug, message) => {
        const o = desk.find(project.id, slug)
        if (!o || o.session.closed) return { ok: false, error: 'It did not open in the Motion tab.' }
        o.session.note('info', 'Started by the orchestrator.', 'Orchestrator')
        const r = sendToAi(now(), o, message, null)
        return r.ok ? { ok: true } : r
      }
    })
    jobMakers.set(project.id, maker)
  }
  return maker
}

async function toolCreateJob(projectId: string, _agentId: string, args: MotionJobArgs): Promise<MotionToolResult> {
  const project = projectOf(projectId)
  if (!project) return text('No project.', true)
  await refreshFilm(project)
  const r = await jobMakerOf(project)(args)
  if (!r.ok) return text(r.error, true)
  return text(motionJobReply(r))
}

function toolExport(projectId: string, agentId: string, format: MotionFormat): MotionToolResult {
  const by = agentId === 'orchestrator' ? 'Orchestrator' : `Worker: ${threadTitle(projectId, agentId)}`
  const r = startExport(projectId, format, by)
  return r.ok ? text(`Export started (job ${r.jobId}). Check it with motion_export_status.`) : text(r.error, true)
}

function toolExportStatus(projectId: string, jobId?: string): MotionToolResult {
  const o = opened.get(projectId)
  if (!o) return text('No motion is open in the Motion tab.', true)
  const j = o.job && (!jobId || o.job.id === jobId) ? o.job : null
  const last = o.exports.slice(-5).map((e) => `${e.file}: ${e.codec}, ${e.width}x${e.height}, ${e.frames} frames, ${e.duration} s, ${e.audio ? 'with sound' : 'no sound'}${e.note ? ` (${e.note})` : ''}`)
  return text(`${j ? `${jobLabel(j)}${j.file ? `: ${j.file}` : ''}.` : jobId ? 'That job isn’t the current one.' : 'No export running.'}\nFinished: ${last.join('; ') || 'none yet'}.\nFolder: ${o.session.dir}`)
}

setMotionToolDesk({
  open: toolOpen,
  createJob: toolCreateJob,
  write: toolWrite,
  frame,
  status,
  exportStart: toolExport,
  exportStatus: toolExportStatus
})

// ---- Music: why it was chosen, "Not this music", and the optional custom-track maker ----

function musicLineOf(projectPath: string, slug: string): string {
  try {
    return musicLine(projectPath, slug)
  } catch {
    return ''
  }
}

const slugOf = (raw: unknown): string | null => (typeof raw === 'string' && isSlug(raw) ? raw : null)

// A music change the user made: one checkpoint (so Undo brings the old music back) and a note
// for the motion's AI, so it doesn't write the old clip back.
function afterMusicChange(project: Project, slug: string, why: string): void {
  const o = desk.find(project.id, slug)
  if (o && !o.session.closed) {
    o.session.record({ who: 'You', whoKind: 'you', why })
    o.undoNote = `${o.undoNote ? `${o.undoNote} ` : ''}(The user changed the music: ${why} motion.json's music clip is new: read motion.json again before you change it, and keep that clip.)`
  }
  emit(project.id)
}

// After a save: a new composed score is recorded as the AI's choice; one that can't play is named,
// so the AI fixes it (the picked style plays meanwhile). '' when there is nothing to say.
function composedNote(projectPath: string, slug: string): string {
  try {
    const s = syncComposedMusic(projectPath, slug)
    if (s.state === 'composed' && s.recorded) return `Music: your composed score plays (${s.summary}).`
    if (s.state === 'invalid') return `Music: the composed score on the music clip can't play: ${s.problem} ${s.fellBack ? 'The clip had no style, so a picked style was added as the fallback; it plays until you fix the score.' : 'The picked style plays until you fix it.'}`
  } catch {
    // The music book is only a record; the save itself stands.
  }
  return ''
}

function musicInfo(rawProjectId: unknown, rawSlug: unknown): MotionMusicInfo {
  const project = projectOf(rawProjectId)
  const slug = slugOf(rawSlug)
  const gen = musicGen().status()
  // A score a thread wrote (not the tab's own AI) is recorded here, the first time the box looks.
  if (project && slug) composedNote(project.path, slug)
  return { music: project && slug ? musicNow(project.path, slug) : null, gen }
}

// "Not this music" on a composed piece: whoever builds the motion is asked for a different piece.
// False when nobody can take it (the motion isn't open, its thread has finished, the AI is full).
function askToCompose(project: Project, slug: string, request: string): boolean {
  const o = desk.find(project.id, slug)
  if (!o || o.session.closed) return false
  if (o.driver.kind === 'thread') {
    if (!liveRun(project.id, o.driver.agentId)) return false
    void queue.sendToThread(project.id, o.driver.agentId, threadText(o, request), 'steer', [], true).catch(() => {})
    o.session.note('info', `Asked ${o.driver.title} for a different piece of music.`, 'You')
    return true
  }
  try { o.target ??= motionTarget(project) } catch { return false }
  if (o.target.kind === 'orchestrator') {
    queue.send(project.id, `From the Motion tab (motion/${slug}): ${request}\nHave a worker change it with motion_open and motion_write. ${MOTION_PRODUCER_NOTE}`, [], 'queue', { byYou: true })
    return true
  }
  return sendToAi(project, o, request).ok
}

function musicFeedback(rawProjectId: unknown, rawSlug: unknown, rawVerdict: unknown): { ok: true; message: string; info: MotionMusicInfo } | { ok: false; error: string } {
  const project = projectOf(rawProjectId)
  const slug = slugOf(rawSlug)
  if (!project || !slug) return { ok: false, error: 'No motion is open.' }
  const verdict = rawVerdict === 'like' ? 'like' : 'reject'
  const r = musicVerdict(project.path, slug, verdict, { compose: (request) => askToCompose(project, slug, request) })
  if (!r.ok) return r
  if (verdict === 'reject' && !r.composing) afterMusicChange(project, slug, `you said "not this music", so it now plays "${r.choice?.label}".`)
  return { ok: true, message: r.message, info: musicInfo(project.id, slug) }
}

async function musicMake(rawProjectId: unknown, rawSlug: unknown): Promise<{ ok: true; message: string; info: MotionMusicInfo } | { ok: false; error: string }> {
  const project = projectOf(rawProjectId)
  const slug = slugOf(rawSlug)
  if (!project || !slug) return { ok: false, error: 'No motion is open.' }
  const r = await makeCustomTrack(project.path, slug)
  if (!r.ok) return r
  afterMusicChange(project, slug, 'a custom track made on this PC now plays as the music.')
  return { ok: true, message: r.cached ? 'This track was made before; it plays again.' : 'The custom track is ready and plays as the music.', info: musicInfo(project.id, slug) }
}

// ---- Ducking: the Ducking box's settings, written into motion.json's audio clips ----

const clipIds = (raw: unknown): string[] =>
  Array.isArray(raw) ? [...new Set(raw.filter((x): x is string => typeof x === 'string' && !!x.trim() && x.length <= 64).map((x) => x.trim()))].slice(0, 200) : []

// One change from the box: the targets get the settings (or lose them), sounds no longer targeted
// lose theirs. One checkpoint (Undo brings the old sound back) and a note for the motion's AI.
function duckingSave(rawProjectId: unknown, rawSlug: unknown, rawChange: unknown): { ok: true; message: string } | { ok: false; error: string } {
  const project = projectOf(rawProjectId)
  const slug = slugOf(rawSlug)
  if (!project || !slug) return { ok: false, error: 'No motion is open.' }
  const c = rawChange && typeof rawChange === 'object' ? (rawChange as Record<string, unknown>) : {}
  const targets = clipIds(c.targets)
  if (!targets.length) return { ok: false, error: 'Pick a sound to lower.' }
  const problems: string[] = []
  const ducking = c.ducking === null || c.ducking === undefined ? null : parseDucking(c.ducking, 'Ducking', problems)
  if (problems.length) return { ok: false, error: problems[0] }
  const file = path.join(project.path, MOTION_DIR, slug, MOTION_MANIFEST)
  let raw: Record<string, unknown>
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('not an object')
    raw = j
  } catch {
    return { ok: false, error: 'motion.json couldn’t be read, so the ducking wasn’t saved.' }
  }
  const r = applyDucking(raw.audio, { targets, ducking, keepOff: c.keepOff === true, clear: clipIds(c.clear) })
  if (!r.changed.length) return { ok: false, error: 'That sound isn’t in motion.json any more.' }
  writeFileAtomicSync(file, JSON.stringify({ ...raw, audio: r.audio }, null, 2) + '\n')
  const names = targets.map((t) => `"${t}"`).join(', ')
  const why = ducking ? `ducking for ${names}: ${ducking.depth} dB under ${ducking.key.join(', ')}.` : `ducking off for ${names}.`
  const o = desk.find(project.id, slug)
  if (o && !o.session.closed) {
    o.session.record({ who: 'You', whoKind: 'you', why: `Changed the ${why}` })
    o.undoNote = `${o.undoNote ? `${o.undoNote} ` : ''}(The user changed the ${why} motion.json's audio clips have new "ducking" settings: read motion.json again before you change it, and keep them.)`
  }
  emit(project.id)
  return { ok: true, message: ducking ? 'Ducking saved.' : 'Ducking is off.' }
}

// The Music editor (Evani.motion Audio): "Add the example song" writes the example song module into
// the motion folder and puts it on the music; "Record take" saves the live take on the song's clip
// ({ take: null } clears it). Only ever from the user's own click in the editor.
function songSave(rawProjectId: unknown, rawSlug: unknown, rawChange: unknown): { ok: true; message: string } | { ok: false; error: string } {
  const project = projectOf(rawProjectId)
  const slug = slugOf(rawSlug)
  if (!project || !slug) return { ok: false, error: 'No motion is open.' }
  const c = rawChange && typeof rawChange === 'object' ? (rawChange as Record<string, unknown>) : {}
  const dir = path.join(project.path, MOTION_DIR, slug)
  const file = path.join(dir, MOTION_MANIFEST)
  let raw: Record<string, unknown>
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('not an object')
    raw = j
  } catch {
    return { ok: false, error: 'motion.json couldn’t be read, so nothing was changed.' }
  }
  let why: string
  let r: ReturnType<typeof addExampleSong>
  if (c.action === 'example') {
    const name = exampleFileName((n) => {
      try {
        return fs.readFileSync(path.join(dir, n), 'utf8')
      } catch {
        return null
      }
    }, SONG_EXAMPLE_JS)
    r = addExampleSong(raw.audio, name)
    if (!r.ok) return r
    try {
      if (!fs.existsSync(path.join(dir, name))) writeFileAtomicSync(path.join(dir, name), SONG_EXAMPLE_JS)
    } catch (e) {
      return { ok: false, error: `The example song couldn’t be saved: ${e instanceof Error ? e.message : String(e)}` }
    }
    why = `added the example song (${name}) to the music. motion.json's audio has a "song" clip: read motion.json and ${name} again before you change them, and keep them unless asked`
  } else if (c.action === 'take' && typeof c.id === 'string') {
    r = setSongTake(raw.audio, c.id, c.take)
    if (!r.ok) return r
    why = c.take ? `recorded a live DJ take on the song "${c.id}". Its clip in motion.json has a "take" (the live moves): keep it unless asked` : `cleared the live take on the song "${c.id}"`
  } else return { ok: false, error: 'Unknown music change.' }
  writeFileAtomicSync(file, JSON.stringify({ ...raw, audio: r.audio }, null, 2) + '\n')
  const o = desk.find(project.id, slug)
  if (o && !o.session.closed) {
    o.session.record({ who: 'You', whoKind: 'you', why: `In the Music editor: ${why.split('.')[0]}.` })
    o.undoNote = `${o.undoNote ? `${o.undoNote} ` : ''}(The user ${why}.)`
  }
  emit(project.id)
  return { ok: true, message: r.message }
}

// ---- Wiring ----

export function registerMotion(handle: Handle): void {
  setMusicUserFile(path.join(app.getPath('userData'), 'motion-music-feedback.json'))
  handle('motion:music', (projectId: unknown, slug: unknown) => musicInfo(projectId, slug))
  handle('motion:musicVerdict', (projectId: unknown, slug: unknown, verdict: unknown) => musicFeedback(projectId, slug, verdict))
  // Install only ever runs from the user's own click on Install in the Music controls.
  handle('motion:musicInstall', () => musicGen().install())
  handle('motion:musicMake', (projectId: unknown, slug: unknown) => musicMake(projectId, slug))
  handle('motion:ducking', (projectId: unknown, slug: unknown, change: unknown) => duckingSave(projectId, slug, change))
  handle('motion:song', (projectId: unknown, slug: unknown, change: unknown) => songSave(projectId, slug, change))
  handle('motion:view', (projectId: unknown) => motionView(projectId))
  handle('motion:open', (projectId: unknown, slug: unknown) => open(projectId, slug))
  handle('motion:create', (projectId: unknown, title: unknown, targetSeconds: unknown, brief?: unknown, model?: unknown) => create(projectId, title, targetSeconds, brief, model))
  handle('motion:archive', (projectId: unknown, slug: unknown, on: unknown) => archive(projectId, slug, on))
  handle('motion:send', (projectId: unknown, text: unknown, at: unknown, worker?: unknown, images?: unknown, slug?: unknown) => send(projectId, text, at, worker, images, slug))
  handle('motion:stop', (projectId: unknown) => stop(projectId))
  handle('motion:undo', (projectId: unknown) => moved(projectId, 'undo'))
  handle('motion:redo', (projectId: unknown) => moved(projectId, 'redo'))
  handle('motion:restore', (projectId: unknown, id: unknown) => moved(projectId, 'restore', id))
  handle('motion:driver', (projectId: unknown, driver: unknown) => setDriver(projectId, driver))
  handle('motion:stage', (projectId: unknown, report: unknown, slug?: unknown) => stageReport(projectId, report, slug))
  handle('motion:file', (projectId: unknown, rel: unknown, entryId: unknown) => readFile(projectId, rel, entryId))
  handle('motion:export', (projectId: unknown, format: unknown) => {
    const project = projectOf(projectId)
    if (!project) return { ok: false, error: 'No project.' }
    return startExport(project.id, String(format) as MotionFormat, 'You')
  })
  handle('motion:cancelExport', (projectId: unknown) => cancelExport(projectId))
  handle('motion:soundBegin', (projectId: unknown, title: unknown) => soundBegin(projectId, title))
  handle('motion:soundEnd', (jobId: unknown) => soundEnd(jobId))
  handle('motion:reveal', (projectId: unknown, file: unknown) => reveal(projectId, file))
  handle('motion:reply', (requestId: unknown, r: unknown) => reply(requestId, r))
  handle('motion:progress', (p: unknown) => progress(p))
  handle('motion:uploadBegin', (jobId: unknown) => uploadBegin(jobId))
  handle('motion:uploadChunk', (uploadId: unknown, bytes: unknown) => uploadChunk(uploadId, bytes))
}

// The app quitting: every AI session, watcher, upload and the stage server end.
export function stopMotion(): void {
  // Every motion's AI, on screen or working behind; one that fails to close never keeps the others
  // (or the rest of quitting) from going.
  for (const o of desk.all()) {
    try {
      closeOpen(o, 'quit')
    } catch {
      desk.drop(o)
    }
  }
  for (const id of [...uploads.keys()]) dropUpload(id)
  for (const [id, p] of pending) {
    clearTimeout(p.timer)
    pending.delete(id)
    p.resolve({ ok: false, error: 'Evani.App is closing.' })
  }
  if (emitTimer) clearTimeout(emitTimer)
  emitTimer = null
  server.stop()
}
