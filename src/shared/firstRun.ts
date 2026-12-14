// First-time setup: what a brand-new Evani.App shows before its main window, in
// order. Pure rules, shared by the main process (src/main/firstRun.ts, which saves
// them in <userData>/first-run.json) and the window (components/FirstRun.tsx), and
// tested on their own (tests/firstRun.test.mjs).
//
//   look       "Which look do you like?": light, dark or Sticker Shop, applied at once
//              (or follow Windows; can be skipped)
//   update     check the download site; a newer signed version is downloaded,
//              installed and Evani.App reopens, then setup carries on here
//   evani      sign in to (or create) an Evani account
//   projects   where all project folders live (Settings › General › Projects folder),
//              before any AI is connected
//   ai         connect Claude and/or ChatGPT (or skip for now, with a reminder)
//   tools      the program each connected AI works through (Claude Code, Codex):
//              found, or installed, and checked by running it
//   tutorial   the main window opens and the short tour runs
//   done       never shown again
//
// Progress is saved after every step, so quitting part-way opens at the same
// step next time. Someone who already used Evani.App on this computer (settings
// saved before this version) goes straight to done. "done" never goes back,
// except through Settings' hidden "Run first-time setup again".

export const FIRST_RUN_STEPS = ['look', 'update', 'evani', 'projects', 'ai', 'tools', 'tutorial'] as const
export type FirstRunStep = (typeof FIRST_RUN_STEPS)[number]
export type FirstRunAt = FirstRunStep | 'done'

export type AiProvider = 'claude' | 'openai'
export type LinkedAi = Record<AiProvider, boolean> & { custom?: boolean }
export const AI_PROVIDERS: readonly AiProvider[] = ['claude', 'openai']

// What became of the update check: the latest version already, updates off for
// this copy, no connection, failed, or an update was being installed.
export type UpdateResult = 'latest' | 'off' | 'offline' | 'failed' | 'applied'

export interface FirstRunState {
  v: 1
  at: FirstRunAt
  startedAt: number
  doneAt?: number
  // Why it is done: finished here, or skipped because this computer already used Evani.App.
  doneWhy?: 'finished' | 'existing-user'
  update?: {
    // An update was being installed: from this version to that one (the next start checks).
    installing?: { from: string; to: string; at: number }
    result?: UpdateResult
    note?: string // plain words, shown on the update step when it couldn't finish
  }
  // The projects folder step is finished (this folder chosen and saved in settings).
  // Progress saved before the step existed has none: see parseFirstRun.
  projectsFolder?: string
  // "Skip for now" on the AI step: in without an AI account, with a reminder until one is connected.
  aiSkipped?: boolean
}

export const FIRST_RUN_FILE = 'first-run.json'

// The check for an update may take this long at most; then setup carries on.
export const UPDATE_CHECK_TIMEOUT_MS = 15_000
// A download that makes no progress for this long has failed (setup carries on).
export const UPDATE_STALL_MS = 120_000
// An update that was installing but the next start is still the old version: it
// didn't take. After this long it's no longer "just installed", it simply failed.
export const UPDATE_INSTALL_GRACE_MS = 30 * 60_000

// ---- Reading and starting ----

export function newFirstRun(existingUser: boolean, now: number): FirstRunState {
  if (existingUser) return { v: 1, at: 'done', startedAt: now, doneAt: now, doneWhy: 'existing-user' }
  return { v: 1, at: 'look', startedAt: now }
}

const AT: readonly FirstRunAt[] = [...FIRST_RUN_STEPS, 'done']

// Whatever first-run.json held, as a clean state; null when it holds nothing usable.
export function parseFirstRun(raw: unknown): FirstRunState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (!AT.includes(r.at as FirstRunAt)) return null
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const out: FirstRunState = { v: 1, at: r.at as FirstRunAt, startedAt: num(r.startedAt) ?? 0 }
  if (num(r.doneAt) !== undefined) out.doneAt = num(r.doneAt)
  if (r.doneWhy === 'finished' || r.doneWhy === 'existing-user') out.doneWhy = r.doneWhy
  if (r.aiSkipped === true) out.aiSkipped = true
  if (typeof r.projectsFolder === 'string' && r.projectsFolder.trim()) out.projectsFolder = r.projectsFolder.slice(0, 500)
  // Progress saved before the projects folder step existed: someone sitting on the AI step
  // goes back one step to choose it first (later steps carry on; the default folder stands).
  if (out.at === 'ai' && !out.projectsFolder) out.at = 'projects'
  const u = r.update
  if (u && typeof u === 'object' && !Array.isArray(u)) {
    const uu = u as Record<string, unknown>
    const update: NonNullable<FirstRunState['update']> = {}
    const inst = uu.installing as Record<string, unknown> | undefined
    if (inst && typeof inst === 'object' && typeof inst.from === 'string' && typeof inst.to === 'string' && num(inst.at) !== undefined) {
      update.installing = { from: inst.from, to: inst.to, at: num(inst.at)! }
    }
    if (['latest', 'off', 'offline', 'failed', 'applied'].includes(uu.result as string)) update.result = uu.result as UpdateResult
    if (typeof uu.note === 'string' && uu.note) update.note = uu.note.slice(0, 300)
    if (Object.keys(update).length) out.update = update
  }
  return out
}

// Did this computer use Evani.App before this version? Settings saved before the
// first start of this version is the sign (a clean install has none).
export function isExistingUser(f: { settingsExisted: boolean; userProjects: number }): boolean {
  return f.settingsExisted || f.userProjects > 0
}

// At start: the saved state (or a new one), with an update that was being
// installed settled: the new version is running (applied: carry on to sign-in),
// or it isn't (failed: stay on the update step and say so).
export function resumeFirstRun(saved: FirstRunState | null, f: { existingUser: boolean; version: string; now: number; newer: (a: string, b: string) => boolean }): FirstRunState {
  const s = saved ?? newFirstRun(f.existingUser, f.now)
  const inst = s.update?.installing
  if (!inst) return s
  const { installing: _, ...rest } = s.update!
  if (f.version === inst.to || f.newer(f.version, inst.from)) {
    // Reopened on the new version.
    return { ...s, at: s.at === 'update' ? 'evani' : s.at, update: { ...rest, result: 'applied', note: undefined } }
  }
  if (f.now - inst.at < UPDATE_INSTALL_GRACE_MS) {
    return { ...s, update: { ...rest, result: 'failed', note: `The update to ${inst.to} didn’t install. You can carry on with this version; Evani.App tries again later.` } }
  }
  return { ...s, update: { ...rest, result: 'failed' } }
}

// ---- Moving on ----

export function stepIndex(at: FirstRunAt): number {
  return at === 'done' ? FIRST_RUN_STEPS.length : FIRST_RUN_STEPS.indexOf(at)
}

export function nextOf(at: FirstRunStep): FirstRunAt {
  const i = FIRST_RUN_STEPS.indexOf(at)
  return i < FIRST_RUN_STEPS.length - 1 ? FIRST_RUN_STEPS[i + 1] : 'done'
}

// Step `from` is finished: on to the next. Only from the step it is at, so a
// late or repeated message (two windows, a double click) never skips a step or
// goes back; done stays done.
export function advance(s: FirstRunState, from: FirstRunStep, now: number): FirstRunState {
  if (s.at !== from) return s
  const at = nextOf(from)
  return at === 'done' ? { ...s, at, doneAt: now, doneWhy: 'finished' } : { ...s, at }
}

// The update check's outcome on the update step. An install in progress is
// remembered (the next start settles it); anything else moves on to sign-in,
// except a failure or no connection, which stays with "Try again" and "Continue".
export function updateFinished(s: FirstRunState, r: { result: Exclude<UpdateResult, 'applied'>; note?: string } | { installing: { from: string; to: string }; at: number }, now: number): FirstRunState {
  if (s.at !== 'update') return s
  if ('installing' in r) return { ...s, update: { installing: { ...r.installing, at: r.at } } }
  const update = { result: r.result, ...(r.note ? { note: r.note } : {}) }
  if (r.result === 'latest' || r.result === 'off') return advance({ ...s, update }, 'update', now)
  return { ...s, update }
}

// The projects folder step is finished with this (already checked and saved) folder.
export function projectsChosen(s: FirstRunState, folder: string, now: number): FirstRunState {
  if (s.at !== 'projects') return s
  return advance({ ...s, projectsFolder: folder }, 'projects', now)
}

// "Skip for now" on the AI step.
export function skipAi(s: FirstRunState, now: number): FirstRunState {
  if (s.at !== 'ai') return s
  return advance({ ...s, aiSkipped: true }, 'ai', now)
}

// Settings › General › Run first-time setup again (for testing it).
export function restartFirstRun(now: number): FirstRunState {
  return { v: 1, at: 'look', startedAt: now }
}

// ---- What the window shows ----

// The setup screen covers the main window for these steps; the tutorial runs over it.
export function coversApp(s: FirstRunState | null): boolean {
  return !!s && s.at !== 'done' && s.at !== 'tutorial'
}

// The Evani sign-in screen (AccountGate) stands aside while setup does its own
// look, update and sign-in steps; after that it works as usual.
export function accountGateDeferred(s: FirstRunState | null): boolean {
  return !!s && (s.at === 'look' || s.at === 'update' || s.at === 'evani')
}

// The AI step can be left once at least one account is connected; or skipped.
export function aiCanContinue(linked: LinkedAi): boolean {
  return linked.claude || linked.openai || linked.custom === true
}

// The reminder over the main window: skipped the AI step and still nothing connected.
export function aiReminder(s: FirstRunState | null, linked: LinkedAi): boolean {
  return !!s && s.aiSkipped === true && (s.at === 'tools' || s.at === 'tutorial' || s.at === 'done') && !aiCanContinue(linked)
}

// The tools step: only for connected AIs.
export function toolsFor(linked: LinkedAi): AiProvider[] {
  return AI_PROVIDERS.filter((p) => linked[p] || (p === 'claude' && linked.custom))
}

export const PROVIDER_NAME: Record<AiProvider, string> = { claude: 'Claude', openai: 'ChatGPT' }
export const TOOL_NAME: Record<AiProvider, string> = { claude: 'Claude Code', openai: 'Codex' }

// Each step's short title, for the step dots.
export const STEP_TITLE: Record<FirstRunStep, string> = {
  look: 'Look',
  update: 'Update',
  evani: 'Evani account',
  projects: 'Projects folder',
  ai: 'AI accounts',
  tools: 'Tools',
  tutorial: 'Tour'
}

// ---- The tools: finding, installing and checking each AI's program ----

export type ToolPhase = 'checking' | 'missing' | 'installing' | 'verifying' | 'ready' | 'failed'

export interface ToolStatus {
  provider: AiProvider
  phase: ToolPhase
  version?: string
  path?: string
  // installing: the installer's latest plain line, and when it began
  line?: string
  startedAt?: number
  error?: string // failed: plain words
}

// The update step's progress, for the window.
export type UpdateProgress =
  | { phase: 'checking' }
  | { phase: 'downloading'; version: string; percent: number }
  | { phase: 'installing'; version: string }
  | { phase: 'finished'; result: Exclude<UpdateResult, 'applied'>; note?: string }

// What the window needs besides the saved state, worked out by the main process.
export interface FirstRunFacts {
  evaniSignedIn: boolean
  evaniName?: string
  linked: LinkedAi
  customName?: string
  // The account each connected AI signed in as, when known (an email or a plan).
  linkedAs: Partial<Record<AiProvider, string>>
  version: string
  // The projects folder as saved in settings now: the projects step suggests it.
  projectsRoot: string
}

export interface FirstRunView {
  state: FirstRunState | null // null: first-time setup is off for this copy (test copies, the side-by-side one)
  facts: FirstRunFacts
}

// ---- The projects folder step ----

// What the check treats as dangerous. Passed in so the rules stay pure and testable.
export interface FolderRules {
  windows: boolean
  // Never a place for projects: the folder itself or anything inside (Windows, Program Files,
  // ProgramData, the app's own data folder).
  protectedFolders: string[]
  // Fine to sit inside, but not to be picked as the whole (a user's home folder, C:\Users).
  notThemselves: string[]
}

export type FolderCheck = { ok: true; folder: string } | { ok: false; problem: string }

// Plain-words check of a chosen projects folder, before anything is created.
export function checkProjectsFolder(raw: string, rules: FolderRules): FolderCheck {
  const w = rules.windows
  const sep = w ? '\\' : '/'
  const clean = (p: string) => {
    const x = p.trim().replace(/^"(.*)"$/, '$1').trim()
    return (w ? x.replace(/\//g, '\\') : x).replace(w ? /\\+$/ : /\/+$/, '')
  }
  const key = (p: string) => (w ? clean(p).toLowerCase() : clean(p))
  const folder = clean(raw)
  if (!raw.trim()) return { ok: false, problem: 'Choose a folder first.' }
  const driveRoot = w && /^[a-z]:$/i.test(folder)
  const absolute = w ? driveRoot || /^[a-z]:\\/i.test(folder) || /^\\\\[^\\]/.test(folder) : folder.startsWith('/')
  if (!absolute) return { ok: false, problem: 'Choose a full folder location, for example ' + (w ? 'C:\\Users\\You\\Documents\\Evani Projects' : '/home/you/Evani Projects') + '.' }
  if (w && /[<>"|?*]/.test(folder.replace(/^[a-z]:/i, ''))) return { ok: false, problem: 'That folder name has a character Windows doesn’t allow ( < > " | ? * ).' }
  if (driveRoot || (!w && folder === '')) return { ok: false, problem: 'That’s a whole drive. Pick a folder on it instead, so your projects stay tidy and your system files stay safe.' }
  if (w && /^\\\\[^\\]+(\\[^\\]+)?$/.test(folder)) return { ok: false, problem: 'That’s a whole network share. Pick a folder inside it instead.' }
  const k = key(folder)
  for (const p of rules.protectedFolders) {
    const q = key(p)
    if (q && (k === q || k.startsWith(q + sep))) return { ok: false, problem: 'That place is used by your computer or by Evani.App itself. Pick a folder of your own, like one in Documents.' }
  }
  for (const p of rules.notThemselves) {
    if (key(p) === k) return { ok: false, problem: 'Pick a folder inside there, not that place itself, so your projects stay together.' }
  }
  return { ok: true, folder }
}
