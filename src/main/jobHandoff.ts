// Moving a running job to the owner's other PC, wired to the real app (docs/job-handoff.md). The exchange and its
// records are jobHandoffCore.ts; this file says what a job is here, parks and carries on its helpers (the job pause, by
// the handoff), packs its conversations and working changes, and on the receiving PC writes them back and carries the
// job on in its own work folder. Messages and files go through the sync engine's Evani.Link (projectSync.ts): no new
// transport, nothing through a git remote.
//
// Only the window's own click starts a move (job:handoff:start, through index.ts handle(), which answers its own window
// only), and the window names a PC by its place in the list, never by its id.

import { app, BrowserWindow } from 'electron'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { createJobHandoff, type HelperNow, type JobNow, type Offer } from './jobHandoffCore'
import { HANDOFF_MAX_BYTES, handoffChoices, type HandoffPc, type HandoffView } from '../shared/jobHandoff'
import { fromOtherPcLead, jobSubmissionId, NOT_ALLOWED } from '../shared/projectSync'
import { setHandoffReceiver, syncEngineForHandoff } from './projectSync'
import { getActivity, endRuns, startOwnSessionRun, updateExternalRun } from './activity'
import { findProject, getState } from './store'
import { dropJobPause, jobPauseOf, pauseJobForHandoff, resumeJobAfterHandoff } from './jobPause'
import { toolGate } from './toolGate'
import * as chat from './chat'
import { agentFile, sessionFile } from './transcript'
import { accountOf, projectsDirFor, projectSlug } from './accountDirs'
import { promoteThreadTranscript } from './threadDirectCore'
import { jobsAllowedFrom } from './linkJobsGate'
import { requireModelAllowed } from '../shared/modelToggles'
import { writeFileAtomicSync } from './atomicWriteCore'
import type { AgentRun } from '../shared/types'

const dir = () => path.join(app.getPath('userData'), 'job-handoff')
const log = (line: string) => console.log(`[handoff] ${line}`)
const isCodex = (r: AgentRun): boolean => !!r.codexThreadId || !!r.codexModel || /^codex\b/i.test(r.model ?? '')

// ---- The jobs the window asked to move: the request and its helpers ----

interface JobMeta {
  projectId: string
  title: string
  asked: string // what the owner asked (the request's own words)
  submissionId: string // the request's id ('' for a thread with no request)
  runIds: string[]
}
const metaFile = () => path.join(dir(), 'jobs.json')
const metas = new Map<string, JobMeta>(Object.entries(readJson(metaFile()) ?? {}))
const keyOf = (projectId: string, jobKey: string) => `${projectId}\u0000${jobKey}`
const saveMetas = () => {
  fs.mkdirSync(dir(), { recursive: true })
  writeFileAtomicSync(metaFile(), JSON.stringify(Object.fromEntries(metas)))
}
function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

// Its helpers now: the ones it was asked with, and any fresh worker that carried one of them on since.
function runsOf(m: JobMeta): AgentRun[] {
  const runs = getActivity(m.projectId).runs
  const ids = new Set(m.runIds)
  for (let grew = true; grew; ) {
    grew = false
    for (const r of runs) if (!ids.has(r.id) && r.continues && ids.has(r.continues)) (ids.add(r.id), (grew = true))
  }
  // The latest of each chain is the one that works; the ones it carried on are ended.
  return runs.filter((r) => ids.has(r.id))
}

function helperNow(projectId: string, r: AgentRun, parkedByUs: boolean): HelperNow {
  const pause = jobPauseOf(r.id)
  const inStep = toolGate.inFlightOf(r.id).length > 0
  if (r.archived || r.end?.kind === 'stopped') return { id: r.id, state: 'stopped', safe: false, inStep: false }
  if (pause) {
    if (pause.by === 'handoff' && parkedByUs) {
      if (pause.phase !== 'paused') return { id: r.id, state: 'parking', safe: false, inStep }
      // In its own session: its saved checkpoint must be a safe one. In its orchestrator's session: the pause only
      // reaches "paused" after its step was refused and nothing of it runs (jobPauseCore.ts safePoint).
      const safe = r.workerSessionId ? !!r.claudeCheckpoint?.safe && r.claudeCheckpoint.session === r.workerSessionId : true
      return { id: r.id, state: 'parked', safe, inStep: false }
    }
    return { id: r.id, state: 'paused', safe: false, inStep }
  }
  if (r.paused) return { id: r.id, state: 'paused', safe: false, inStep }
  if (!r.endedAt) return { id: r.id, state: 'running', safe: false, inStep }
  return { id: r.id, state: 'ended', safe: true, inStep: false }
}

// What is tied to this PC: waits until it ends, or can't move (plain words).
function tiesOf(projectId: string, runs: AgentRun[]): { wait: string[]; refuse: string[] } {
  const project = findProject(projectId)
  const wait: string[] = []
  const refuse: string[] = []
  for (const r of runs) {
    if (r.endedAt && !jobPauseOf(r.id)) continue
    if (r.closing) refuse.push(`its helper “${r.task}” is being closed`)
    if (isCodex(r)) refuse.push(`its helper “${r.task}” runs on OpenAI, which can’t move to another PC yet`)
    else if (r.modelProvider) refuse.push(`its helper “${r.task}” runs on ${r.modelProvider.name}, which can’t move to another PC yet`)
    if (r.wait?.for.kind === 'you') refuse.push('it is waiting for your answer on a card here: answer it first, then move it')
    if (r.wait?.for.kind === 'device') refuse.push(`it holds ${r.wait.for.device} on this PC`)
    if (r.life?.waitsFor) wait.push(`waiting for ${r.life.waitsFor} to finish`)
    // Files it changed outside the project folder and outside its own work copy can't be brought along safely.
    const outside = (r.files ?? []).find((f) => !inside(f, project.path) && !(r.copy && inside(f, r.copy.folder)))
    if (outside) refuse.push(`its helper “${r.task}” changed files outside the project folder (${path.dirname(outside)})`)
  }
  return { wait: [...new Set(wait)], refuse: [...new Set(refuse)] }
}
const inside = (file: string, folder: string): boolean => {
  const rel = path.relative(path.resolve(folder), path.resolve(file))
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function jobNow(projectId: string, jobKey: string): JobNow | null {
  const m = metas.get(keyOf(projectId, jobKey))
  if (!m) return null
  const runs = runsOf(m)
  if (!runs.length) return null
  const ours = new Set(handoff.peek().out.filter((r) => r.projectId === projectId && r.jobKey === jobKey).flatMap((r) => r.parked))
  const helpers = runs.map((r) => helperNow(projectId, r, ours.has(r.id)))
  const project = getState().projects.find((p) => p.id === projectId)
  const turnBusy = !!m.submissionId && chat.chatStatus(projectId).busy && project?.startTurn?.submissionId === m.submissionId
  const ties = tiesOf(projectId, runs)
  return { title: m.title, helpers, turnBusy, stopped: helpers.every((h) => h.state === 'stopped'), wait: ties.wait, refuse: ties.refuse }
}

// ---- The package: one gzip of JSON, sent as one file over Evani.Link ----

interface PackHelper {
  id: string
  task: string
  worker: string
  model: string
  effort?: string
  steps: number
  startedAt: number
  plan?: AgentRun['plan']
  planStepOffset?: number
  summary?: string
  transcript: string // its conversation, as Claude Code saved it
  folder: 'project' | 'copy'
  copy?: Bundle
  messages: string[] // the owner's messages to it that hadn't been delivered
}
interface Bundle {
  data: string // base64 of the git bundle
  fileId: string
  commit: string
  base: string
}
interface Package {
  v: 1
  job: string // the job's new id (it names the PC it moved from)
  title: string
  asked: string
  from: string // the PC's name
  project?: Bundle
  helpers: PackHelper[]
}

function transcriptOf(projectId: string, r: AgentRun): string {
  const project = findProject(projectId)
  const file = r.workerSessionId ? sessionFile(project, r.workerSessionId) : agentFile(project, r.id, r.sessionId)?.file
  if (!file || !fs.existsSync(file)) throw new Error(`the conversation of “${r.task}” couldn’t be found`)
  return fs.readFileSync(file, 'utf8')
}

async function bundleOf(projectId: string, pc: string, folder: string, job: string): Promise<Bundle | undefined> {
  const engine = syncEngineForHandoff()
  const p = await engine.handoffPack(projectId, pc, folder, job)
  if (p.kind === 'empty') return undefined
  if (p.kind !== 'packed') throw new Error(p.kind === 'failed' ? p.why : 'some of its files need your yes first')
  try {
    return { data: fs.readFileSync(p.file).toString('base64'), fileId: p.fileId, commit: p.commit, base: p.base }
  } finally {
    fs.rmSync(p.file, { force: true })
  }
}

async function pack(projectId: string, jobKey: string, pc: string, id: string): Promise<{ file: string; size: number; sha256: string; models: string[]; helpers: number }> {
  const m = metas.get(keyOf(projectId, jobKey))
  if (!m) throw new Error('the job isn’t known here any more')
  const project = findProject(projectId)
  const engine = syncEngineForHandoff()
  const job = jobIdForMove(engine, pc, id)
  const runs = runsOf(m).filter((r) => !r.endedAt || jobPauseOf(r.id)) // the ones still to carry on
  const queued = (await import('./queueControl')).queue.getQueue(projectId).threads ?? []
  const helpers: PackHelper[] = []
  for (const r of runs) {
    const copy = r.copy?.folder && fs.existsSync(r.copy.folder) ? await bundleOf(projectId, pc, r.copy.folder, job) : undefined
    helpers.push({
      id: r.id,
      task: r.task,
      worker: r.worker,
      model: r.model ?? '',
      ...(r.effort ? { effort: String(r.effort) } : {}),
      steps: r.steps,
      startedAt: r.startedAt,
      ...(r.plan ? { plan: r.plan } : {}),
      ...(r.planStepOffset ? { planStepOffset: r.planStepOffset } : {}),
      ...(r.summary ? { summary: r.summary } : {}),
      transcript: transcriptOf(projectId, r),
      folder: r.copy ? 'copy' : 'project',
      ...(copy ? { copy } : {}),
      messages: queued.filter((q) => q.agentId === r.id && q.state === 'queued').map((q) => q.text)
    })
  }
  const pkg: Package = { v: 1, job, title: m.title, asked: m.asked, from: osName(), project: await bundleOf(projectId, pc, project.path, job), helpers }
  const data = zlib.gzipSync(Buffer.from(JSON.stringify(pkg)))
  if (data.length > HANDOFF_MAX_BYTES) throw new Error('its work is too big to send in one go')
  const link = engine.handoffLink()
  const file = `handoff-${id}.pkg`
  fs.mkdirSync(link.outDir(), { recursive: true })
  fs.writeFileSync(path.join(link.outDir(), file), data)
  const models = [...new Set(helpers.map((h) => h.model).filter(Boolean))]
  return { file, size: data.length, sha256: createHash('sha256').update(data).digest('hex'), models, helpers: helpers.length }
}
const osName = (): string => (process.env.COMPUTERNAME || 'your other PC').slice(0, 60)

// The moved job's id names this PC (a job belongs to the PC it was typed on: docs/sync-with.md section 2): made once per
// handoff, so a repeat packs under the same id.
const moveJobs = new Map<string, string>()
function jobIdForMove(engine: ReturnType<typeof syncEngineForHandoff>, _pc: string, id: string): string {
  let job = moveJobs.get(id)
  if (!job) {
    const me = engine.peek().me?.id ?? ''
    job = `${me.slice(0, 16)}${randomBytes(8).toString('hex')}`
    moveJobs.set(id, job)
  }
  return job
}

// ---- On the receiving PC ----

const stageDir = (id: string) => path.join(dir(), 'in', id)

function check(from: string, projectId: string, offer: Offer): string {
  if (!jobsAllowedFrom(from)) return 'Jobs from other PCs are switched off on this PC.'
  const project = getState().projects.find((p) => p.id === projectId)
  if (!project) return 'this project isn’t on that PC any more'
  for (const model of offer.models) {
    try {
      requireModelAllowed(model, true)
    } catch {
      return `its helper’s model (${model}) isn’t on for this PC’s accounts`
    }
  }
  return ''
}

async function stage(from: string, projectId: string, offer: Offer, file: string): Promise<{ ok: true; staged: string } | { ok: false; why: string }> {
  const data = fs.readFileSync(file)
  if (createHash('sha256').update(data).digest('hex') !== offer.sha256) return { ok: false, why: 'its work arrived damaged' }
  let pkg: Package
  try {
    pkg = JSON.parse(zlib.gunzipSync(data, { maxOutputLength: HANDOFF_MAX_BYTES * 4 }).toString('utf8'))
  } catch {
    return { ok: false, why: 'its work couldn’t be read' }
  }
  if (pkg?.v !== 1 || !Array.isArray(pkg.helpers) || typeof pkg.job !== 'string') return { ok: false, why: 'its work couldn’t be read' }
  const engine = syncEngineForHandoff()
  const out = stageDir(offer.id)
  fs.mkdirSync(out, { recursive: true })
  const opened: { project?: { work: string; branch: string; commit: string }; copies: Record<string, { work: string; branch: string }> } = { copies: {} }
  const open = async (b: Bundle, job: string): Promise<{ work: string; branch: string; commit: string }> => {
    const bundle = path.join(out, `${b.fileId}.bundle`)
    fs.writeFileSync(bundle, Buffer.from(b.data, 'base64'))
    const r = await engine.handoffUnpack(from, projectId, bundle, b, job)
    fs.rmSync(bundle, { force: true })
    if (r.kind !== 'ready') throw new Error(r.kind === 'refused' ? r.why : 'its files couldn’t be opened')
    return { work: r.work, branch: r.branch, commit: r.commit }
  }
  try {
    if (pkg.project) opened.project = await open(pkg.project, pkg.job)
    for (const h of pkg.helpers) if (h.copy) opened.copies[h.id] = await open(h.copy, createHash('sha256').update(`${pkg.job}\n${h.id}`).digest('hex').slice(0, 32).replace(/^.{16}/, pkg.job.slice(0, 16)))
  } catch (e) {
    fs.rmSync(out, { recursive: true, force: true })
    return { ok: false, why: String((e as Error)?.message ?? e).slice(0, 200) }
  }
  writeFileAtomicSync(path.join(out, 'job.json'), JSON.stringify({ pkg, opened }))
  return { ok: true, staged: out }
}

async function startHere(from: string, projectId: string, _offer: Offer, staged: string): Promise<void> {
  const { pkg, opened } = readJson(path.join(staged, 'job.json')) as { pkg: Package; opened: { project?: { work: string; branch: string; commit: string }; copies: Record<string, { work: string; branch: string }> } }
  const project = findProject(projectId)
  const engine = syncEngineForHandoff()
  const fromName = engine.handoffPeers(projectId).find((p) => p.pc === from)?.name ?? 'your other PC'
  const submissionId = jobSubmissionId(pkg.job)
  const lead = fromOtherPcLead(fromName, opened.project?.work ?? null, opened.project?.branch ?? null)
  const request = `${lead}\n[Moved here] The owner moved this job here from ${fromName} while it was running. Its helpers already carry on here from where they were, each in its own saved conversation: don't start them again or start replacements; their reports come to you as usual. What the owner asked:\n${pkg.asked || pkg.title}`
  await engine.movedIn(from, projectId, pkg.job, request, opened.project ?? null)
  // The parent first: the request goes in as one from the other PC, under every rule of this PC.
  await (await import('./promptEngineer')).sendSyncedPrompt(projectId, request, submissionId, false)
  const account = accountOf(project)
  for (const h of pkg.helpers) {
    try {
      const sessionId = randomUUID()
      const folder = path.join(projectsDirFor(account), projectSlug(project.path))
      fs.mkdirSync(folder, { recursive: true })
      fs.writeFileSync(path.join(folder, `${sessionId}.jsonl`), promoteThreadTranscript(h.transcript, sessionId), { flag: 'wx' })
      const work = opened.copies[h.id]?.work ?? opened.project?.work
      const note =
        `The owner moved this job from ${fromName} to this PC while you were working on it. Carry on exactly where you left off, with everything you already know; do not repeat steps that already took effect. ` +
        (work ? `Your files, as they were there (uncommitted work included), are now in ${work}: work there, not in the paths your earlier steps used. ` : '') +
        (h.messages.length ? `The owner's messages that were waiting for you: ${h.messages.map((t) => `“${t}”`).join(' ')} ` : '') +
        'Report as usual when the task is done.'
      startOwnSessionRun(project, { agentId: h.id, worker: h.worker, task: h.task, prompt: note }, { submittedRequest: { submissionId, projectId, owner: '', text: pkg.asked || pkg.title } })
      // Its record as it was (plan, steps, model), at rest with a safe checkpoint, then carried on in its conversation.
      updateExternalRun(projectId, h.id, { model: h.model, ...(h.effort ? { effort: h.effort as AgentRun['effort'] } : {}), steps: h.steps, startedAt: h.startedAt, ...(h.plan ? { plan: h.plan } : {}), ...(h.planStepOffset ? { planStepOffset: h.planStepOffset } : {}), account, workerSessionId: sessionId, claudeCheckpoint: { at: Date.now(), session: sessionId, model: h.model, safe: true }, endedAt: Date.now(), routeNote: `Moved here from ${fromName}` })
      const run = getActivity(projectId).runs.find((r) => r.id === h.id)
      if (!run) throw new Error('its record couldn’t be made')
      const { resumeClaudeHelper } = await import('./threadDirect')
      await resumeClaudeHelper(projectId, run, note, () => true, false, { afterPause: true })
    } catch (e) {
      log(`couldn't carry ${h.id} on here: ${String((e as Error)?.message ?? e).slice(0, 200)}`)
      chat.postNotice(projectId, `A helper of the job moved from ${fromName} (“${h.task}”) couldn’t start here: ${String((e as Error)?.message ?? e).slice(0, 160)}. Its conversation is kept; the orchestrator can carry it on.`, 'error')
    }
  }
  fs.rmSync(staged, { recursive: true, force: true })
}

// ---- The controller ----

const store = () => path.join(dir(), 'state.json')
const handoff = createJobHandoff({
  now: Date.now,
  newId: () => randomBytes(16).toString('hex'),
  load: () => readJson(store()),
  save: (v) => {
    fs.mkdirSync(dir(), { recursive: true })
    writeFileAtomicSync(store(), JSON.stringify(v))
  },
  targets: (projectId) => targetsOf(projectId),
  // Not synced with that PC yet: the ordinary Sync with… set-up first, both PCs' yes (docs/job-handoff.md section 1a).
  sync: {
    state: (projectId, pc) => syncEngineForHandoff().handoffLinked(projectId).find((p) => p.pc === pc)?.state ?? 'none',
    bind: (projectId, pc) => syncEngineForHandoff().handoffBind(projectId, pc)
  },
  send: (pc, projectId, m) => syncEngineForHandoff().handoffSend(pc, projectId, m),
  link: {
    expectFile: (id, from, size, sha) => syncEngineForHandoff().handoffLink().expectFile(id, from, size, sha),
    unexpectFile: (id) => syncEngineForHandoff().handoffLink().unexpectFile(id),
    sendFile: (to, id, file, size, sha) => syncEngineForHandoff().handoffLink().sendFile(to, id, file, size, sha),
    file: (id) => syncEngineForHandoff().handoffLink().file(id),
    deleteFile: (id) => syncEngineForHandoff().handoffLink().deleteFile(id)
  },
  sender: {
    job: jobNow,
    park: (projectId, id, name) => {
      void pauseJobForHandoff(projectId, id, name).catch((e) => log(`couldn't park ${id}: ${(e as Error)?.message ?? e}`))
    },
    unpark: async (projectId, id) => {
      await resumeJobAfterHandoff(projectId, id, 'it wasn’t moved')
    },
    pack,
    dropPack: (file) => fs.rmSync(path.join(syncEngineForHandoff().handoffLink().outDir(), file), { force: true }),
    moved: (projectId, jobKey, name, parked, pc) => {
      const m = metas.get(keyOf(projectId, jobKey))
      // This PC gives it up: the helpers it parked end here as moved (their pause is let go; nothing of them runs here).
      for (const id of parked) dropJobPause(projectId, id)
      endRuns(projectId, parked, `Moved to ${name}: it carries on there.`, null)
      // A job of this PC's own, placed there and started: its end and its changes come back as for any placed job.
      if (m) void syncEngineForHandoff().movedOut(projectId, pc, m.asked || m.title).catch(() => null)
      chat.postNotice(projectId, `Moved the job “${m?.title ?? 'job'}” to ${name}. It carries on there; its changes come back here when it is done.`, 'info')
    },
    back: (projectId, jobKey) => {
      const m = metas.get(keyOf(projectId, jobKey))
      chat.postNotice(projectId, `The job “${m?.title ?? 'job'}” carries on here: it never started on the other PC.`, 'info')
    }
  },
  receiver: {
    check,
    stage,
    start: startHere,
    discard: (_projectId, staged) => fs.rmSync(staged, { recursive: true, force: true })
  },
  changed: (projectId) => {
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send('jobHandoff:changed', projectId)
  },
  log
})

function targetsOf(projectId: string): { pc: string; name: string; needsSync: boolean }[] {
  try {
    const engine = syncEngineForHandoff()
    return handoffChoices(engine.handoffPeers(projectId), engine.handoffLinked(projectId), engine.myApp(), Date.now())
  } catch {
    return []
  }
}

// The window names a PC by its place in this list (sorted by name), never by its id.
function pcsOf(projectId: string): (HandoffPc & { pc: string })[] {
  return targetsOf(projectId)
    .sort((a, b) => a.name.localeCompare(b.name) || (a.pc < b.pc ? -1 : 1))
    .map((t, i) => ({ n: i + 1, name: t.name, pc: t.pc }))
}

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerJobHandoff(handle: Handle, o: { headless: boolean }): void {
  const projectIdOf = (v: unknown): string => {
    if (typeof v !== 'string' || !getState().projects.some((p) => p.id === v)) throw new Error(NOT_ALLOWED)
    return v
  }
  // The PCs that can take a job of this project now (none: the icon isn't shown), and the moves to show.
  handle('jobHandoff:state', (projectId: unknown): { pcs: HandoffPc[]; moves: HandoffView[] } => {
    const id = projectIdOf(projectId)
    return { pcs: pcsOf(id).map(({ n, name }) => ({ n, name })), moves: handoff.views(id) }
  })
  handle('jobHandoff:start', (projectId: unknown, job: unknown, n: unknown) => {
    const id = projectIdOf(projectId)
    const j = job as { key?: unknown; title?: unknown; asked?: unknown; submissionId?: unknown; runIds?: unknown }
    if (!j || typeof j.key !== 'string' || !Array.isArray(j.runIds) || !j.runIds.every((x) => typeof x === 'string')) throw new Error(NOT_ALLOWED)
    const known = new Set(getActivity(id).runs.map((r) => r.id))
    const runIds = (j.runIds as string[]).filter((x) => known.has(x)).slice(0, 50)
    if (!runIds.length) throw new Error('That job isn’t running here.')
    const submissionId = typeof j.submissionId === 'string' ? j.submissionId : ''
    // A job that came from another PC already belongs to that PC's sync: it isn't moved on again.
    if (submissionId && syncEngineForHandoff().jobFromOtherPc(submissionId)) throw new Error('This job came from another PC, so it can’t be moved on from here.')
    const target = pcsOf(id).find((p) => p.n === n)
    if (!target) throw new Error('That PC can’t take a job right now.')
    metas.set(keyOf(id, j.key), { projectId: id, title: String(j.title ?? '').slice(0, 200) || 'Job', asked: String(j.asked ?? '').slice(0, 20_000), submissionId, runIds })
    saveMetas()
    return handoff.start(id, j.key, target.pc)
  })
  handle('jobHandoff:cancel', (projectId: unknown, job: unknown) => handoff.cancel(projectIdOf(projectId), String(job ?? '')))
  setHandoffReceiver((from, projectId, body) => void handoff.receive(from, projectId, body))
  if (o.headless) return
  app.whenReady().then(() => {
    const timer = setInterval(() => void handoff.tick().catch((e) => log(`tick failed: ${(e as Error)?.message ?? e}`)), 1000)
    timer.unref?.()
    app.once('will-quit', () => {
      clearInterval(timer)
      handoff.stop()
    })
  })
}
