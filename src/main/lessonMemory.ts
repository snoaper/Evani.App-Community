// Per-project lesson memory, wired to the running app (the rules: src/shared/lessonMemory.ts; the design: docs/lesson-memory.md).
//
// Off unless Settings.lessonMemory is true: every function here returns '' or does nothing while it is off.
//   Store    one small JSON file per project in Evani.App's own data folder, next to its saved activity:
//            <userData>/lessons/<projectId>.json (never in the project folder, where a helper could write it directly).
//   Inject   lessonStartNote(): at a helper's start, Claude and Codex alike, into its start brief (never the system prompt):
//              - a Claude helper in the orchestrator's session: orchestrator.ts's SubagentStart hook (additionalContext);
//              - a Claude helper in a session of its own: workerAccount.ts, before its first message;
//              - an OpenAI (Codex) helper: workerAccount.ts, in its first input.
//   Capture  lessonsAtEnd(): the helper's final report (its submit_report form's lesson fields, else its text's Lesson lines):
//              - a Claude helper in the orchestrator's session: its SubagentStop hook (last_assistant_message, in full);
//              - a helper in a session of its own (Claude or Codex): workerAccount.ts at its end, with its full report;
//              - any other end: activity.ts's onRunEnded, with the report it kept.
//   View     IPC lessons:list / lessons:delete (Settings > AI & replies > Helpers > "Learn from earlier jobs").
// No model is called here and no task runs again: the lesson rides in the report the helper writes anyway.

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { AgentRun } from '../shared/types'
import { RESEARCHER } from '../shared/research'
import { captureLesson, deleteLesson, emptyStore, lessonsForStart, prune, readStore, type LessonStore, type LessonsView } from '../shared/lessonMemory'
import { getActivity, onHookEvent, onRunEnded } from './activity'
import { findProject } from './store'
import { lessonsOn, setLessonsOnForTests } from './lessonMemoryMode'
export { lessonsOn }

let dirOverride: string | null | undefined
/** Tests: where the stores live (null: nowhere) and the switch without the settings file. */
export function setLessonMemoryForTests(o: { dir?: string | null; on?: boolean | null }): void {
  if ('dir' in o) dirOverride = o.dir
  if ('on' in o) setLessonsOnForTests(o.on ?? null)
  cache.clear()
}

function baseDir(): string | null {
  if (dirOverride !== undefined) return dirOverride
  try { return path.join(app.getPath('userData'), 'lessons') } catch { return null }
}
const safe = (s: string): string => s.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
const fileOf = (projectId: string): string | null => { const b = baseDir(); return b && projectId ? path.join(b, `${safe(projectId)}.json`) : null }
const cache = new Map<string, LessonStore>()

function load(projectId: string): LessonStore {
  const had = cache.get(projectId)
  if (had) return had
  let s = emptyStore(projectId)
  try {
    const file = fileOf(projectId)
    if (file && fs.existsSync(file)) s = readStore(JSON.parse(fs.readFileSync(file, 'utf8')), projectId, Date.now())
  } catch {
    s = emptyStore(projectId)
  }
  cache.set(projectId, s)
  return s
}

function save(s: LessonStore): void {
  try {
    const file = fileOf(s.projectId)
    if (!file) return
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(s))
    fs.renameSync(tmp, file)
  } catch {
    // A lesson that can't be saved is simply not kept: it never gets in the way of a start or an end.
  }
}

// A file a lesson names, still in the project (relative to its folder). Unknown: kept.
function existsIn(projectId: string): (p: string) => boolean {
  const root = (() => { try { return findProject(projectId)?.path ?? null } catch { return null } })()
  return (p: string) => {
    if (!root) return true
    const rel = p.replace(/^\.?\//, '')
    return fs.existsSync(path.resolve(root, rel))
  }
}

type RunLike = Pick<AgentRun, 'id' | 'worker'> & Partial<Pick<AgentRun, 'task' | 'tabHelper' | 'launchedFrom' | 'codexModel' | 'formReport'>>
/** Helpers that take part: not a custom tab's (Evani.commons rounds and other tabs keep their own briefs) nor the researcher. */
export function takesPart(run: RunLike | undefined | null): boolean {
  if (!run) return false
  if (run.tabHelper || run.launchedFrom === 'tab') return false
  if (run.worker === RESEARCHER) return false
  return true
}
const runOf = (projectId: string, runId: string): AgentRun | undefined => { try { return getActivity(projectId).runs.find((r) => r.id === runId) } catch { return undefined } }

/**
 * The lessons note for a helper starting now ('' while off, for a tab's helper or the researcher, or a second call for the
 * same run): the fenced hints that best fit its brief, and the ask for its own lesson. Never throws.
 */
export function lessonStartNote(projectId: string, runId: string, brief: string, run?: RunLike | null): string {
  try {
    if (!lessonsOn() || !projectId || !runId) return ''
    if (!takesPart(run ?? runOf(projectId, runId))) return ''
    const s = load(projectId)
    const note = lessonsForStart(s, { projectId, runId, brief, now: Date.now() })
    if (note) save(s)
    return note
  } catch {
    return ''
  }
}

/** A helper's final report, full text: its votes and its one lesson. Nothing while off. Never throws. */
export function lessonsAtEnd(projectId: string, runId: string, text: string | null | undefined, engine?: string): void {
  try {
    if (!lessonsOn() || !projectId || !runId) return
    const run = runOf(projectId, runId)
    if (run && !takesPart(run)) return
    const s = load(projectId)
    const form = run?.formReport?.form as { lesson?: unknown; lesson_votes?: unknown } | undefined
    const out = captureLesson(s, { projectId, runId, task: run?.task ?? '', engine: engine ?? (run?.codexModel ? 'codex' : 'claude'), text, form, now: Date.now() }, existsIn(projectId))
    if (out.lesson !== 'none' || out.votes) {
      save(s)
      console.log(`[lessons] ${projectId.slice(0, 8)} ${runId.slice(0, 8)}: lesson ${out.lesson}${out.id ? ` ${out.id}` : ''}${out.why ? ` (${out.why})` : ''}, ${out.votes} vote${out.votes === 1 ? '' : 's'}`)
    }
  } catch {
    // Never in the way of a report.
  }
}

export function lessonsView(projectId: string): LessonsView {
  const s = load(projectId)
  try { prune(s, Date.now(), existsIn(projectId)) } catch { /* shown as kept */ }
  return { on: lessonsOn(), lessons: s.lessons.map((l) => ({ ...l })), recent: s.recent.slice(-5) }
}
export function removeLesson(projectId: string, id: string): LessonsView {
  const s = load(projectId)
  if (deleteLesson(s, String(id))) save(s)
  return lessonsView(projectId)
}

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void
let started = false
export function registerLessonMemory(handle: Handle): void {
  handle('lessons:list', (projectId: string) => lessonsView(String(projectId ?? '')))
  handle('lessons:delete', (projectId: string, id: string) => removeLesson(String(projectId ?? ''), String(id ?? '')))
  if (started) return
  started = true
  // A Claude helper in the orchestrator's session ends: its last message is its report, in full.
  onHookEvent((project, event, _a, input) => {
    if (event !== 'SubagentStop' || !input?.agent_id) return
    lessonsAtEnd(project.id, String(input.agent_id), String(input.last_assistant_message ?? ''), 'claude')
  })
  // Any other end (the report it kept); a run whose lesson was already read adds nothing twice.
  onRunEnded((projectId, runId, how, summary) => {
    if (how === null) lessonsAtEnd(projectId, runId, summary)
  })
}
