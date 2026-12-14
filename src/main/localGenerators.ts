// Local models and tools with a usage policy (docs/local-tools.md): the local generators
// (src/shared/localGenerators.ts; LTX-2.3 video first) wired to Electron, the video_clip_* tools'
// work (videoClipTool.ts), the policy gate for workers on a model of the user's own
// (workerAccount.ts), and Settings › Accounts › Local models and tools.
//
//   Where      model-providers.json in Evani.App's data folder, next to the chat providers
//              (modelProviders.ts shares its store). A generator found on this PC is added once,
//              switched on, with its policy read once from its own file (LTX: CAPABILITIES.md).
//   Policy     decideUse (src/shared/usagePolicy.ts), no model call: allow; deny with the reason
//              and what to use instead; ask the user on Evani.App's own card (Allow / Deny),
//              which a helper can't answer for them.
//   Jobs       localGeneratorCore.ts: one at a time, a headroom check before each (the resource
//              check's reading, resourceGuard.ts), started inside Evani.App's app job at below
//              normal priority, stopped by process id, and ended when Evani.App quits or Stop all.
//   Output     <project>/generated/video/clip-<when>-<purpose>.mp4, with a .json note beside it.

import { BrowserWindow, app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  LOCAL_GENERATOR_CATALOG,
  VIDEO_OUTPUT_DIR,
  catalogEntry,
  clipFileName,
  generatorIdFor,
  launcherText,
  secondsOf,
  videoRequestProblem,
  type GeneratorCatalogEntry,
  type LocalGenerator,
  type LocalGeneratorView,
  type LocalToolsView,
  type VideoRequest
} from '../shared/localGenerators'
import { cleanText, decideUse, insteadLine, normalisePolicy, policyExampleProblems, policyFromMarkdown, policyProblem, type UsagePolicy } from '../shared/usagePolicy'
import { badgeOf, isModelProviderId } from '../shared/modelProviders'
import { createJobRunner, headroomVerdict, imagePathCheck, jobLine, taken, type JobRunner } from './localGeneratorCore'
import { modelProviderStore } from './modelProviders'
import { liveHold } from './liveProtectCore'
import { setLocalToolsDesk, VIDEO_CLIP_START_FULL_NAME, type ToolResult } from './videoClipTool'
import { resourceDesk } from './resourceTool'
import { appOwnedCommand, alsoOnStopAll } from './procOwner'
import { lowerPriority } from './workPriority'
import { killTree, killTreeSync } from './killTree'
import { findProject, getState } from './store'
import { keysFolderOf } from '../shared/keyFolder'
import { RUN_WORKER_TOOL_FULL_NAME } from './workerAccountCore'
import * as chat from './chat'

const log = (line: string) => console.log(`[local tools] ${line}`)

const reply = (text: string, isError = false): ToolResult => ({
  content: [{ type: 'text', text }],
  ...(isError ? { isError: true } : {})
})

function broadcast(channel: string, ...args: unknown[]): void {
  for (const w of BrowserWindow.getAllWindows?.() ?? []) if (!w.webContents.isDestroyed()) w.webContents.send(channel, ...args)
}

const store = () => modelProviderStore()

// ---- What is installed ----

const launcherOf = (g: Pick<LocalGenerator, 'root'>, entry: GeneratorCatalogEntry): string => path.join(g.root, entry.launcher.script)
const installed = (g: LocalGenerator): boolean => {
  const entry = catalogEntry(g.catalogId)
  return !!entry && fs.existsSync(launcherOf(g, entry))
}

// The policy a generator's own file describes (read once; the file is never written).
function policyFromFile(file: string, title: string, entry: GeneratorCatalogEntry | undefined, previous: UsagePolicy | null | undefined): UsagePolicy {
  const text = fs.readFileSync(file, 'utf8')
  return policyFromMarkdown(text, {
    title,
    source: file,
    now: Date.now(),
    ...(entry ? { extras: entry.extras } : {}),
    previous: previous ?? null
  })
}

// A generator found on this PC is added once (switched on), with its policy read from its file.
// One the user removed or switched off stays as they left it.
function detect(): void {
  const s = store()
  if (s.damaged()) return
  const saved = s.generators()
  for (const entry of LOCAL_GENERATOR_CATALOG) {
    const id = generatorIdFor(entry.catalogId)
    if (saved.some((g) => g.id === id)) continue
    if (!fs.existsSync(path.join(entry.defaultRoot, entry.launcher.script))) continue
    let policy: UsagePolicy | undefined
    const file = path.join(entry.defaultRoot, entry.policyFile)
    try {
      policy = policyFromFile(file, entry.name, entry, null)
    } catch (e) {
      log(`${entry.name}: couldn't read ${file} (${(e as Error).message}); it asks the user before each use until a policy is added`)
    }
    try {
      s.saveGenerator({
        id,
        catalogId: entry.catalogId,
        kind: entry.kind,
        name: entry.name,
        root: entry.defaultRoot,
        enabled: true,
        ...(policy ? { policy } : {}),
        addedAt: Date.now()
      })
      log(`found ${entry.name} in ${entry.defaultRoot}; added with ${policy ? `its policy from ${entry.policyFile}` : 'no policy (ask first)'}`)
    } catch (e) {
      log(`couldn't add ${entry.name}: ${(e as Error).message}`)
    }
  }
}

// ---- The queue ----

const powershellPath = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

async function headroom(entry: GeneratorCatalogEntry): Promise<{ ok: boolean; why?: string }> {
  const desk = resourceDesk()
  if (!desk?.machine) return { ok: false, why: 'The computer check isn’t ready yet.' }
  const sample = await desk.machine()
  return headroomVerdict(sample, desk.budget?.() ?? 70, entry.needs ?? {})
}

// Another graphics-card job outside this queue (the Motion tab's custom music tracks,
// motionMusicGen.ts): while it runs, clips wait their turn (one GPU job on this PC at a time).
let otherGpuHold: (() => string | null) | null = null
export function setOtherGpuHold(fn: () => string | null): void {
  otherGpuHold = fn
}

let runner: JobRunner | null = null
function jobs(): JobRunner {
  runner ??= createJobRunner({
    now: Date.now,
    newId: () => randomUUID(),
    spawn: (file, args, opts) => spawn(file, args, { windowsHide: true, ...opts }),
    wrap: (file, args) => appOwnedCommand(file, args, { belowNormal: true, gpuHelper: true }), // the work job, below-normal priority, never idle (smoothDesktop.ts)
    lower: (pid) => lowerPriority({ pid }),
    killTree: (pid) => void killTree(pid),
    headroom,
    hold: () => liveHold() ?? otherGpuHold?.() ?? null, // a live stream is on, or another GPU job (a custom music track) runs: new clips wait
    programPath: (p) => (p === 'powershell' ? powershellPath() : process.execPath),
    onChange: changed,
    log
  })
  return runner
}

// Evani.Live Stream's protection (liveStream.ts): the clip being made now (its launcher's pid, to
// pause it and what it started while a broadcast is live) and how many wait.
export const runningClipPids = (): number[] => runner?.livePids() ?? []
export const waitingClips = (): number => runner?.list().filter((j) => j.state === 'queued' || j.state === 'waiting').length ?? 0

// ---- What Settings and the tools see ----

function activityOf(g: LocalGenerator): Pick<LocalGeneratorView, 'activity' | 'jobId' | 'queued'> {
  if (!runner) return {}
  const mine = runner.list().filter((j) => j.generatorId === g.id)
  const running = mine.find((j) => j.state === 'running')
  const waiting = mine.filter((j) => j.state === 'queued' || j.state === 'waiting')
  const out: Pick<LocalGeneratorView, 'activity' | 'jobId' | 'queued'> = {}
  if (running) {
    out.activity = `Making a clip for ${running.projectName}${running.stage ? ` (${running.stage})` : ''}: ${running.progress ?? 0}%`
    out.jobId = running.id
  } else if (waiting[0]?.state === 'waiting') {
    out.activity = `Waiting for room: ${waiting[0].waitingFor ?? 'this PC is busy.'}`
    out.jobId = waiting[0].id
  }
  if (waiting.length) out.queued = waiting.length
  return out
}

function generatorView(g: LocalGenerator): LocalGeneratorView {
  const problems = g.policy ? policyExampleProblems(g.policy) : []
  return {
    ...g,
    installed: installed(g),
    ...activityOf(g),
    ...(problems.length ? { policyProblems: problems } : {})
  }
}

export function localToolsView(): LocalToolsView {
  const s = store()
  const damaged = s.damaged()
  if (damaged) return { generators: [], models: [], damaged }
  return {
    generators: s.generators().map(generatorView),
    models: s.list().map((p) => ({
      id: p.id,
      name: p.name,
      detail: `${badgeOf(p)} · ${p.models[0] ?? ''}`,
      ...(p.policy ? { policy: p.policy } : {})
    }))
  }
}

function changed(): void {
  // A done job whose output is a 3D model shows it in the orchestrator chat (finishedJobs.ts; each result once).
  if (runner) void import('./finishedJobs').then((m) => m.generatorJobsChanged(runner?.list() ?? [])).catch(() => {})
  try {
    broadcast('localTools:changed', localToolsView())
  } catch (e) {
    log(`couldn't tell the window: ${(e as Error).message}`)
  }
}

// The video generator offered to helpers: switched on and installed.
function offeredVideo(): LocalGeneratorView | null {
  const s = store()
  if (s.damaged()) return null
  const g = s.generators().find((x) => x.kind === 'video' && x.enabled && installed(x))
  return g ? generatorView(g) : null
}

// ---- The tools' work ----

const num = (v: unknown): number | undefined => (v === undefined || v === null || v === '' ? undefined : Number(v))

async function startClip(projectId: string, raw: unknown, signal?: AbortSignal): Promise<ToolResult> {
  const a = (raw ?? {}) as Record<string, unknown>
  const s = store()
  const g = s.generators().find((x) => x.kind === 'video' && x.enabled)
  if (!g) return reply('No local video model is switched on in Evani.App (Settings › Accounts › Local models and tools).', true)
  const entry = catalogEntry(g.catalogId)
  if (!entry?.video) return reply(`${g.name} isn’t a video model Evani.App knows how to run.`, true)
  if (!installed(g)) return reply(`${g.name} isn’t installed where Evani.App expects it (${launcherOf(g, entry)}).`, true)
  const purpose = cleanText(a.purpose, 200)
  const prompt = cleanText(a.prompt, 2000)
  if (!purpose) return reply('Say what the clip is for (purpose), in a few words.', true)
  if (!prompt) return reply('Say what the clip shows (prompt): subject, action, camera, light and sound.', true)
  const d = entry.video
  const request: VideoRequest = {
    prompt,
    width: num(a.width) ?? d.width,
    height: num(a.height) ?? d.height,
    frames: num(a.frames) ?? d.frames,
    seed: num(a.seed) ?? Math.floor(Math.random() * 1_000_000_000)
  }
  if (!Number.isInteger(request.seed) || request.seed < 0 || request.seed > 2_147_483_647) return reply('seed must be a whole number from 0 to 2147483647.', true)
  const sizeProblem = videoRequestProblem(request, d)
  if (sizeProblem) return reply(`Not started: ${sizeProblem}`, true)
  let project
  try {
    project = findProject(projectId)
  } catch {
    return reply('This project isn’t in Evani.App any more.', true)
  }
  if (a.image_path !== undefined && a.image_path !== null && a.image_path !== '') {
    // Inside this project only (links followed), never Evani.App's data or the keys folder.
    const img = imagePathCheck(String(a.image_path), project.path, forbiddenFolders())
    if ('problem' in img) return reply(`Not started: ${img.problem}`, true)
    request.imagePath = img.path
  }
  if (!launcherText(prompt)) return reply('Say what the clip shows (prompt) in words: subject, action, camera, light and sound.', true)

  // The usage policy, checked by Evani.App itself (no model call).
  const verdict = decideUse(g.policy, {
    job: purpose,
    content: prompt,
    seconds: secondsOf(request.frames, d.fps)
  })
  if (verdict.decision === 'deny') {
    log(`${project.name}: refused "${purpose}" (${verdict.hit})`)
    return reply(
      `Refused: ${g.name} is not for ${verdict.reason.replace(/[.\s]+$/, '').replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase())} (matched “${verdict.hit}”). ${insteadLine(verdict.useInstead, 'another tool')} Nothing was started.`,
      true
    )
  }
  if (verdict.decision === 'ask') {
    const ok = await chat.askInChat(
      projectId,
      `Use ${g.name} for this?`,
      `A helper wants to make a video clip: “${purpose}”. ${verdict.reason} Allow runs this one clip (about ${secondsOf(request.frames, d.fps)} s, ${request.width} x ${request.height}); Deny stops it.`,
      VIDEO_CLIP_START_FULL_NAME,
      signal
    )
    if (!ok) {
      log(`${project.name}: "${purpose}" not allowed by the user`)
      return reply(`Not started: “${purpose}” isn’t clearly something ${g.name} is for, and the user didn’t allow it. Ask the user before trying again, or use another tool.`, true)
    }
  }

  // A file name no other job has, with nothing (not even a link) at it yet.
  const inUse = new Set(
    jobs()
      .list()
      .map((j) => j.output.toLowerCase())
  )
  const first = clipFileName(new Date(), purpose)
  let rel = `${VIDEO_OUTPUT_DIR}/${first}`
  for (let n = 2; inUse.has(path.join(project.path, rel).toLowerCase()) || taken(path.join(project.path, rel)); n++) rel = `${VIDEO_OUTPUT_DIR}/${first.replace(/\.mp4$/i, `-${n}.mp4`)}`

  const job = jobs().start({
    projectId,
    projectName: project.name,
    projectPath: project.path,
    generatorId: g.id,
    generatorName: g.name,
    root: g.root,
    entry,
    purpose,
    request,
    outputRel: rel,
    forbidden: forbiddenFolders()
  })
  const position = jobs().position(job.id)
  const running = jobs().busy()
  const typical = g.policy?.limits.typicalRun ?? entry.extras.limits?.typicalRun
  return reply(
    [
      `Queued as ${job.id}${verdict.decision === 'allow' ? '' : ' (the user allowed it)'}: ${request.width} x ${request.height}, ${request.frames} frames (about ${secondsOf(request.frames, d.fps)} s), seed ${request.seed}.`,
      liveHold()
        ? `${liveHold()} (The owner is streaming live from the Evani.live tab; the clip waits so the stream stays smooth.)`
        : running && running.id !== job.id
        ? `Another clip is being made first${running.projectId === projectId ? '' : ' (for another project)'}; this one is number ${position} in line.`
        : 'It starts as soon as the PC has room (it checks first, and runs at low priority).',
      `It will be saved as ${job.outputRel.replace(/\\/g, '/')} in this project.${typical ? ` Typical run: ${typical}.` : ''}`,
      `Check it with video_clip_status (job_id ${job.id}) every minute or two; cancel with video_clip_cancel.`
    ].join('\n')
  )
}

// Folders a start image may never come from: Evani.App's data folder and the keys folder.
function forbiddenFolders(): string[] {
  const out: string[] = []
  try {
    out.push(app.getPath('userData'))
  } catch {
    // Not known yet.
  }
  if (process.env.APPDATA) out.push(path.join(process.env.APPDATA, 'Evani.App'), path.join(process.env.APPDATA, 'Evani.App Beta'))
  try {
    out.push(keysFolderOf(getState().settings))
  } catch {
    out.push(keysFolderOf(null))
  }
  return out
}

// A job of this project only: one project's helpers never see or stop another's clips.
const ownJob = (projectId: string, id: string) => jobs().getFor(projectId, id) ?? null

function clipStatus(projectId: string, raw: unknown): ToolResult {
  const id = cleanText((raw as any)?.job_id, 40)
  const now = Date.now()
  if (id) {
    const j = ownJob(projectId, id)
    if (!j) return reply(`There is no video clip job ${id} for this project.`, true)
    return reply(jobLine(j, now, jobs().position(j.id)))
  }
  const mine = jobs().list(projectId).slice(-10)
  const other = jobs().busy()
  const lines = mine.map((j) => `- ${jobLine(j, now, jobs().position(j.id))}`)
  if (other && other.projectId !== projectId) lines.push(`Another project’s clip is being made right now; this project’s wait their turn.`)
  return reply(lines.length ? `This project’s video clips:\n${lines.join('\n')}` : 'No video clips for this project yet. Start one with video_clip_start.')
}

function clipCancel(projectId: string, raw: unknown): ToolResult {
  const id = cleanText((raw as any)?.job_id, 40)
  if (!id) return reply('Say which job to cancel (job_id, from video_clip_start).', true)
  const j = ownJob(projectId, id)
  if (!j) return reply(`There is no video clip job ${id} for this project.`, true)
  if (j.state === 'done' || j.state === 'failed' || j.state === 'cancelled') return reply(`${id} has already ended: ${jobLine(j, Date.now())}`)
  jobs().cancelFor(projectId, id, 'cancelled by a helper')
  return reply(`Cancelled ${id}.${j.state === 'running' ? ' It was stopped and its unfinished file removed.' : ''}`)
}

// ---- Workers on a model of the user's own ----

// "Allow" for a model without a clear policy holds for that project until Evani.App restarts,
// so its workers don't ask on every start.
const allowedThisRun = new Set<string>()

// Before a worker starts on a model of the user's own (workerAccount.ts): its policy, checked by
// Evani.App. ok false: the worker isn't started, and `text` says why (and what to use instead).
export async function providerUseGate(projectId: string, providerId: string, task: { description: string; prompt: string }, signal?: AbortSignal): Promise<{ ok: true } | { ok: false; text: string }> {
  if (!isModelProviderId(providerId)) return { ok: true }
  const p = store().get(providerId)
  if (!p) return { ok: true } // providerSessionFor says it's gone
  const d = decideUse(p.policy, {
    job: task.description,
    content: task.prompt.slice(0, 2000)
  })
  if (d.decision === 'allow') return { ok: true }
  if (d.decision === 'deny') {
    log(`worker on ${p.name} refused (${d.hit})`)
    return {
      ok: false,
      text: `Not started on ${p.name}: it is not for ${d.reason.replace(/[.\s]+$/, '').replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase())} (matched “${d.hit}”). ${insteadLine(d.useInstead, 'a Claude worker')}`
    }
  }
  const key = `${projectId}:${providerId}`
  if (allowedThisRun.has(key)) return { ok: true }
  const ok = await chat.askInChat(
    projectId,
    `Run this worker on ${p.name}?`,
    `“${cleanText(task.description, 120)}”. ${d.reason} Allow lets this project’s workers use ${p.name} until Evani.App restarts; Deny stops this one.`,
    RUN_WORKER_TOOL_FULL_NAME,
    signal
  )
  if (!ok)
    return {
      ok: false,
      text: `Not started on ${p.name}: the user didn’t allow it (it has ${p.policy ? 'no clear match in its usage policy' : 'no usage policy yet'}). Use a Claude worker, or ask the user.`
    }
  allowedThisRun.add(key)
  return { ok: true }
}

// ---- Settings ----

function setPolicy(id: string, raw: unknown): { ok: true; view: LocalToolsView; warnings: string[] } | { ok: false; error: string } {
  const s = store()
  let policy: UsagePolicy | null = null
  if (raw !== null) {
    policy = normalisePolicy({ ...(raw as object), updatedAt: Date.now() })
    if (!policy) return { ok: false, error: 'That policy couldn’t be read.' }
    const why = policyProblem(policy)
    if (why) return { ok: false, error: why }
  }
  try {
    if (isModelProviderId(id)) s.update(id, { policy })
    else s.updateGenerator(id, { policy })
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  }
  changed()
  return {
    ok: true,
    view: localToolsView(),
    warnings: policy ? policyExampleProblems(policy) : []
  }
}

function refreshPolicy(id: string): { ok: true; view: LocalToolsView } | { ok: false; error: string } {
  const s = store()
  const gen = s.generators().find((g) => g.id === id)
  const prov = gen ? undefined : s.get(id)
  const current = gen?.policy ?? prov?.policy
  const entry = gen ? catalogEntry(gen.catalogId) : undefined
  const file = current?.source ?? (gen && entry ? path.join(gen.root, entry.policyFile) : undefined)
  if (!file) return { ok: false, error: 'It isn’t linked to a file.' }
  let policy: UsagePolicy
  try {
    policy = policyFromFile(file, gen?.name ?? prov?.name ?? 'Local tool', entry, current)
  } catch (e) {
    return {
      ok: false,
      error: `Couldn’t read ${path.basename(file)}: ${(e as Error).message}`
    }
  }
  try {
    if (gen) s.updateGenerator(id, { policy })
    else s.update(id, { policy })
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  }
  log(`policy for ${gen?.name ?? prov?.name} read again from ${file}`)
  changed()
  return { ok: true, view: localToolsView() }
}

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerLocalGenerators(handle: Handle): void {
  setLocalToolsDesk({
    start: startClip,
    status: clipStatus,
    cancel: clipCancel,
    offeredVideo
  })
  handle('localTools:list', () => localToolsView())
  handle('localTools:setPolicy', (id: string, policy: unknown) => setPolicy(String(id), policy ?? null))
  handle('localTools:refreshPolicy', (id: string) => refreshPolicy(String(id)))
  handle('localTools:setEnabled', (id: string, on: boolean) => {
    store().updateGenerator(String(id), { enabled: on === true })
    changed()
    return localToolsView()
  })
  handle('localTools:cancelJob', (jobId: string) => {
    runner?.cancel(String(jobId), 'stopped in Settings')
    return localToolsView()
  })
  // Stop all in the processes list, and quitting, end every clip job (and what it started).
  alsoOnStopAll(() => runner?.cancelAll('stopped with Stop all'))
  // Quitting: every launcher Evani.App started that is still running, by its own process id, with
  // what it started (Evani.App's app job ends them too if it doesn't get the chance).
  app.on('before-quit', () => {
    for (const pid of runner?.livePids() ?? []) killTreeSync(pid)
    runner?.cancelAll('Evani.App closed')
  })
  app
    .whenReady()
    .then(() => detect())
    .catch((e) => log(`couldn't look for local tools: ${(e as Error).message}`))
}
