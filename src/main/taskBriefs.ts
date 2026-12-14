// Stage 6 T7: each task's original brief, kept by Evani.App from the task's first start (docs/refactor/stage6-tools.md
// 3.1, the packet's carry-on part). Every later start of the same task (a handover, a worker switch, a resume, a fresh
// helper for its thread, a start that names the task) gets it word for word in its start packet, whether or not the first
// helper's transcript is still there (the live evidence of 2026-10-28: carry-on prompts said "the original task's full text
// isn't available here", an OpenAI helper has no Claude transcript at all, and transcripts age out).
//
// One small JSON file per task, by the task's root run id (Stage 5 S3's StartIds.root): <data>/briefs/<project>/<root>.json,
// written once, through a temporary file and a rename; the newest 2000 per project are kept. Kept in the shadow too (a file
// in Evani.App's own data, never given to anyone while the switch is shadow), so tasks begun before the switch goes on
// have theirs. Never throws: a brief that can't be kept or read leaves today's path (the transcript) to find it.

import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { carryOnBrief, ownWords as ownWordsOf, rootBriefPlan } from '../shared/rootBrief'
import { startPacketMode } from './startPacketMode'

// `tabMessage`: a carry-on of a custom tab's helper keeps the tab's newest message to that helper beside the root brief
// (src/shared/rootBrief.ts).
export interface TaskBrief { v: 1; root: string; title: string; brief: string; at: number; jobId?: string; taskId?: string; tabMessage?: string }

const KEEP = 2000
let dirOverride: string | null | undefined
/** Tests: where the briefs are kept (null: nowhere). */
export function setTaskBriefsDir(dir: string | null | undefined): void {
  dirOverride = dir
  cache.clear()
}
function baseDir(): string | null {
  if (dirOverride !== undefined) return dirOverride
  try { return path.join(app.getPath('userData'), 'briefs') } catch { return null }
}
const safe = (s: string): string => s.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
const fileOf = (projectId: string, root: string): string | null => {
  const base = baseDir()
  return base ? path.join(base, safe(projectId), `${safe(root)}.json`) : null
}
const cache = new Map<string, TaskBrief | null>()
let writes = 0

/** The task's own words: a carry-on's wrapping and an earlier packet taken off; '' when it holds no original text. */
export const ownWords = ownWordsOf

/**
 * Keep the first brief of the task whose first helper is `root`, once. `brief`: that start's own prompt. A text that is
 * itself a carry-on with no original in it keeps nothing (a later start may still bring the original).
 */
export function keepTaskBrief(projectId: string, root: string, o: { title: string; brief: string; jobId?: string; taskId?: string; tabMessage?: string }, now = Date.now()): boolean {
  try {
    const file = fileOf(projectId, root)
    if (!file || !root) return false
    const words = ownWords(o.brief)
    if (!words) return false
    if (cache.get(`${projectId}\u0000${root}`) || fs.existsSync(file)) return false
    const rec: TaskBrief = { v: 1, root, title: String(o.title ?? '').slice(0, 300), brief: words, at: now, ...(o.jobId ? { jobId: o.jobId } : {}), ...(o.taskId ? { taskId: o.taskId } : {}), ...(o.tabMessage ? { tabMessage: o.tabMessage } : {}) }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(rec))
    fs.renameSync(tmp, file)
    cache.set(`${projectId}\u0000${root}`, rec)
    if (++writes % 50 === 0) trim(path.dirname(file))
    return true
  } catch {
    return false
  }
}

/** The task's original brief, or null (none kept: a task begun before Stage 6 T7, or one whose first start had no words). */
export function taskBriefOf(projectId: string, root: string | undefined): TaskBrief | null {
  if (!root) return null
  const key = `${projectId}\u0000${root}`
  if (cache.has(key)) return cache.get(key) ?? null
  let rec: TaskBrief | null = null
  try {
    const file = fileOf(projectId, root)
    if (file && fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (raw?.v === 1 && typeof raw.brief === 'string' && raw.brief.trim()) rec = raw as TaskBrief
    }
  } catch {
    rec = null
  }
  if (cache.size > 500) cache.clear()
  cache.set(key, rec)
  return rec
}

// The newest KEEP files of a project's folder stay (by when each was written).
function trim(dir: string): void {
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
    if (files.length <= KEEP) return
    files.sort((a, b) => b.t - a.t)
    for (const { f } of files.slice(KEEP)) {
      try { fs.rmSync(path.join(dir, f), { force: true }) } catch { /* the next trim tries again */ }
    }
    cache.clear()
  } catch {
    // Trimming never gets in the way of a start.
  }
}

/** A task's first start keeps its brief (activity.ts, at each helper's start): the store's one writer besides the transcript fallback. */
export function keepFirstBrief(projectId: string, run: { id: string; task: string; start?: { root: string; jobId: string; taskId: string } }, prompt: string | undefined): void {
  if (startPacketMode() === 'off' || !prompt || !run.start || run.start.root !== run.id) return
  keepTaskBrief(projectId, run.id, { title: run.task, brief: prompt, jobId: run.start.jobId, taskId: run.start.taskId })
}

// ---- Each worker's root brief (src/shared/rootBrief.ts): kept at its start, read by every carry-on ----

type BriefRun = { id: string; task: string; briefKey?: string; continues?: string }

/**
 * A starting worker's root brief, kept (or the record of the worker it carries on, inherited): returns the key to
 * save as its briefKey, or undefined (nothing usable: carry-ons then fall back to its transcript). Never throws.
 * Kept whatever the start-packet switch says: the record is Evani.App's own data, only quoted back into carry-ons.
 */
export function keepRootBrief(projectId: string, run: BriefRun, prompt: string | null | undefined, before?: BriefRun | null): string | undefined {
  try {
    const kept = before?.briefKey ? taskBriefOf(projectId, before.briefKey) : null
    const plan = rootBriefPlan({ prompt, before: before ? { key: kept ? before.briefKey : undefined, kept, tabMessage: tabMessageOf(projectId, before.id) } : null })
    if (!plan) return undefined
    if ('inherit' in plan) return plan.inherit
    const key = run.id
    keepTaskBrief(projectId, key, { title: run.task, brief: plan.keep.brief, ...(plan.keep.tabMessage ? { tabMessage: plan.keep.tabMessage } : {}) })
    return taskBriefOf(projectId, key) ? key : undefined
  } catch {
    return undefined
  }
}

/** The "original task" for a carry-on of `run`: its kept root brief once (with its tab's newest message), or null. */
export function carryOnBriefOf(projectId: string, run: Pick<BriefRun, 'id' | 'briefKey'> | null | undefined): string | null {
  if (!run?.briefKey) return null
  try {
    return carryOnBrief(taskBriefOf(projectId, run.briefKey), tabMessageOf(projectId, run.id))
  } catch {
    return null
  }
}

/** Its kept root brief alone, without the tab's message: for a fresh helper that is given the tab's message itself. */
export function rootBriefOf(projectId: string, run: Pick<BriefRun, 'briefKey'> | null | undefined): string | null {
  if (!run?.briefKey) return null
  try {
    return taskBriefOf(projectId, run.briefKey)?.brief?.trim() || null
  } catch {
    return null
  }
}

// The newest message a custom tab sent one of its helpers (customTabs.ts wakeAgent): one small file per helper,
// replaced by each message, so a carry-on of that helper starts from the tab's current brief.
const tabFileOf = (projectId: string, runId: string): string | null => {
  const base = baseDir()
  return base && runId ? path.join(base, safe(projectId), 'tab', `${safe(runId)}.json`) : null
}

export function keepTabMessage(projectId: string, runId: string, text: string, now = Date.now()): void {
  try {
    const file = tabFileOf(projectId, runId)
    const message = String(text ?? '').trim()
    if (!file || !message) return
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, text: message, at: now }))
    fs.renameSync(tmp, file)
    if (++writes % 50 === 0) trim(path.dirname(file))
  } catch {
    // A message that can't be kept leaves the carry-on with the root brief alone.
  }
}

export function tabMessageOf(projectId: string, runId: string | undefined): string | null {
  try {
    const file = runId ? tabFileOf(projectId, runId) : null
    if (!file || !fs.existsSync(file)) return null
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    return raw?.v === 1 && typeof raw.text === 'string' && raw.text.trim() ? raw.text : null
  } catch {
    return null
  }
}
