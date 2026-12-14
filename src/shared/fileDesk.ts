// The shared file record (Stage 5b, docs/refactor/stage5b-file-coordination.md; spec docs/spec/files.md):
// the pure part. Positions (9, 9a, 9b …), the words of a register entry, the summary and interfaces Evani.App
// works out from a diff (git's hunk headers: no model, no code analysis), the commit trailers that line the
// register up with git (design 3.8), the line that covers every change since the version an agent knew, the whole
// change note and the start digest (design 4.2, 4.3: step C1), and the job timeline's file sentences (design 9). No fs,
// no git, no clock: src/main/fileDeskCore.ts is the store. Tests: tests/fileDesk.test.mjs, tests/fileNotices.test.mjs.

// ---- Positions: revision 9, its steps 9a, 9b … (design 3.6) ----

// A file's place in its register. step 0: the whole revision (a closed change, or a file nobody changed since);
// step n > 0: the n-th step of change `rev` while its task still works on it ("9c" is { rev: 9, step: 3 }).
export interface Position { rev: number; step: number }

// 1 → a, 26 → z, 27 → aa, 702 → zz, 703 → aaa, 1000 → all (bijective base 26, so every step has a letter, none
// repeats and there is no last one). A step is stored as a plain number; the letters are only how it is shown. A
// number too big to hold exactly (never a real step: parsePos refuses such labels) shows as ".n" instead of looping.
export function stepLetters(step: number): string {
  let n = Math.floor(step)
  if (!Number.isSafeInteger(n)) return `.${n}`
  let out = ''
  while (n > 0) {
    n -= 1
    out = String.fromCharCode(97 + (n % 26)) + out
    n = Math.floor(n / 26)
  }
  return out
}

export function posLabel(p: Position): string {
  return `${p.rev}${p.step > 0 ? stepLetters(p.step) : ''}`
}

// "9", "9c", "r9aa", "api.ts@9b" → its position; anything else null. A label too long to be a real position (a
// garbled commit trailer: past 2^53 two labels would round to the same step, and ~220 letters to Infinity) is null.
export function parsePos(s: string): Position | null {
  const m = /^r?(\d+)([a-z]*)$/i.exec(String(s ?? '').trim().replace(/^.*@/, ''))
  if (!m) return null
  let step = 0
  for (const ch of m[2].toLowerCase()) step = step * 26 + (ch.charCodeAt(0) - 96)
  const rev = Number(m[1])
  return Number.isSafeInteger(rev) && Number.isSafeInteger(step) ? { rev, step } : null
}

// The same place: a closed change equals its last step ("an agent that read 9c, the last step, has read 9").
export function samePlace(a: Position, b: Position, stepsOfRev: (rev: number) => number | null): boolean {
  if (a.rev !== b.rev) return false
  if (a.step === b.step) return true
  const n = stepsOfRev(a.rev)
  const whole = (p: Position) => p.step === 0 || (n !== null && p.step >= n)
  return whole(a) && whole(b)
}

// ---- What is kept, and for how long (design 3.6, 3.7; the owner can change the numbers) ----

export const KEEP_DAYS = 180 // every register entry this long …
export const KEEP_NEWEST = 100 // … and the newest this many of each file, whatever their age
export const OUTSIDE_RUN_MS = 30 * 60_000 // outside edits to one file this close together are one change
export const IDLE_CLOSE_MS = 30 * 60_000 // a change with no task (an orchestrator's own notes) closes after this long without a step
export const NO_JOB_HOLD_MS = 24 * 3600_000 // a read by an agent with no job (an orchestrator) holds steps this long
export const SUMMARY_MAX = 200
export const INTERFACES_MAX = 8
export const WITH_FILES_MAX = 20
export const REBUILD_JUMP = 1000 // a rebuilt revision git can't place jumps this far, so a number is never given twice

// ---- Who changed it ----

export type Role = 'orchestrator' | 'helper' | 'outside'
export type StepKind = 'in-place' | 'shell' | 'outside' | 'commit' | 'accepted' | 'rebuilt'

export interface Who {
  agent: string // `${project}/${engine agent id}`; 'outside' for an outside change
  project: string
  role: Role
  engine?: string // claude, claude-own, codex, local, cloud
  job?: string // S0 ids
  task?: string
  taskTitle?: string
  author?: string // git's author of a hand commit
}

export const OUTSIDE: Who = { agent: 'outside', project: '', role: 'outside' }

// The key a change is opened under: one task's work on the file (design 3.6). An agent with no task (an
// orchestrator, an agent the job record doesn't know yet) is its own; every outside edit is "outside".
export function taskKey(w: Pick<Who, 'agent' | 'role' | 'task'>): string {
  if (w.role === 'outside') return 'outside'
  return w.task ? `task:${w.task}` : `agent:${w.agent}`
}

// ---- One register entry, as the tools and notes put it ----

export interface ChangeEntry {
  path: string
  rev: number
  state: 'open' | 'closed'
  outside: boolean
  placeholder: boolean // a gap a rebuild couldn't place (design 3.8)
  kind: StepKind
  job: string | null
  task: string | null
  taskTitle: string | null
  agents: string[]
  role: Role
  engine: string | null
  project: string | null
  author: string | null
  changeSets: string[]
  commits: string[]
  steps: number
  summary: string
  interfaces: string[]
  interfacesMore: number
  withFiles: string[]
  fromHash: string | null
  toHash: string | null
  firstAt: number
  lastAt: number
  closedAt: number | null
  landedIn: string | null
  // The notice clock (C1): when the change opened (its first step) and when it was compacted; a note tells it once at
  // each (design 4.3).
  openTick?: number
  closeTick?: number | null
}

export interface StepEntry {
  path: string
  rev: number
  step: number
  seq: number
  changeSet: string
  kind: StepKind
  agent: string
  role: Role
  engine: string | null
  job: string | null
  task: string | null
  commit: string | null
  landedIn: string | null
  summary: string
  interfaces: string[]
  fromHash: string | null
  toHash: string | null
  deleted: boolean
  at: number
}

// Every change between the position an agent knew and now (design 3.6: "nothing reads only the newest entry"):
// one item per finished change (compacted, however many steps it had); for a change still in progress, its steps.
export type SinceItem =
  | { kind: 'change'; entry: ChangeEntry } // a closed change after the known position
  | { kind: 'finished'; entry: ChangeEntry; knewStep: number; steps: StepEntry[] } // "r9 done; you knew 9b" (+ the steps since, while kept)
  | { kind: 'progress'; entry: ChangeEntry; steps: StepEntry[] } // a change still in progress: its steps after the known one

// ---- Words ----

const squash = (s: unknown): string => String(s ?? '').replace(/\s+/g, ' ').trim()
export function clip(s: unknown, n: number): string {
  const t = squash(s)
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}

// The names a diff's hunks touch, from git's hunk headers ("@@ -12,7 +12,8 @@ export function login(") and the
// declarations on its changed lines: plain word matches, no code analysis (design 3.6).
const DECL = /\b(?:function\*?|class|interface|type|enum|struct|trait|impl|def|fn|func|sub|module|namespace)\s+([A-Za-z_$][\w$]*)/g
const ASSIGNED = /\b(?:const|let|var|export\s+const|export\s+let)\s+([A-Za-z_$][\w$]*)\s*[:=]/g
const METHOD = /^\s*(?:(?:public|private|protected|static|async|override|readonly)\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{]*)?\{\s*$/
export function interfacesOf(diff: string, max = 50): string[] {
  const out: string[] = []
  const add = (n: string | undefined) => {
    if (n && !out.includes(n) && !/^(if|for|while|switch|catch|return|function|else|do|try|new|await)$/.test(n) && out.length < max) out.push(n)
  }
  for (const line of String(diff ?? '').split('\n')) {
    let text: string
    if (line.startsWith('@@')) text = line.replace(/^@@[^@]*@@\s?/, '')
    else if ((line.startsWith('+') || line.startsWith('-')) && !line.startsWith('+++') && !line.startsWith('---')) text = line.slice(1)
    else continue
    for (const m of text.matchAll(DECL)) add(m[1])
    for (const m of text.matchAll(ASSIGNED)) add(m[1])
    const meth = METHOD.exec(text)
    if (meth) add(meth[1])
  }
  return out
}

// Evani.App's own line for a change it saw (in place, by a command, outside): what it touched, from the diff.
export function summaryOf(o: { kind: StepKind; created?: boolean; deleted?: boolean; interfaces?: readonly string[]; added?: number; removed?: number; by?: string }): string {
  const who = o.kind === 'shell' ? `a command ${o.by ?? 'an agent'} ran` : o.kind === 'outside' ? 'outside Evani.App' : o.kind === 'commit' ? 'a commit made outside Evani.App' : ''
  if (o.deleted) return clip(`deleted${who ? ` (${who})` : ''}`, SUMMARY_MAX)
  if (o.created) return clip(`new file${who ? ` (${who})` : ''}${o.interfaces?.length ? `: ${o.interfaces.slice(0, 4).map(nameWords).join(', ')}` : ''}`, SUMMARY_MAX)
  const names = (o.interfaces ?? []).slice(0, 4)
  const lines = o.added !== undefined || o.removed !== undefined ? ` (+${o.added ?? 0} −${o.removed ?? 0})` : ''
  const what = names.length ? `touches ${names.map(nameWords).join(', ')}${(o.interfaces?.length ?? 0) > names.length ? ` and ${(o.interfaces?.length ?? 0) - names.length} more` : ''}` : 'changed'
  return clip(`${what}${lines}${who ? `, ${who}` : ''}`, SUMMARY_MAX)
}
const nameWords = (n: string): string => (/^[A-Za-z_$][\w$]*$/.test(n) && /^[a-z_$]/.test(n) ? `${n}()` : n)

// A change's one line once its task is done (design 3.6): the task's own line for the file when it gave one
// (C4's fileNotes), else its steps' summaries joined and clipped.
export function combinedSummary(stepSummaries: readonly string[], own?: string | null): string {
  if (own && squash(own)) return clip(own, SUMMARY_MAX)
  const seen: string[] = []
  for (const s of stepSummaries.map(squash).filter(Boolean)) if (!seen.includes(s)) seen.push(s)
  if (stepSummaries.length <= 1) return clip(seen[0] ?? 'changed', SUMMARY_MAX)
  return clip(`${stepSummaries.length} steps: ${seen.join('; ') || 'changed'}`, SUMMARY_MAX)
}

// The interfaces of several steps, in first-seen order, at most INTERFACES_MAX (the rest counted).
export function mergeInterfaces(lists: readonly (readonly string[])[], max = INTERFACES_MAX): { names: string[]; more: number } {
  const all: string[] = []
  for (const l of lists) for (const n of l) if (n && !all.includes(n)) all.push(n)
  return { names: all.slice(0, max), more: Math.max(0, all.length - max) }
}

// Who, in words: "J9·T1 “Fix login” (Claude helper)", "outside Evani.App (by hand)", "outside Evani.App (commit 4f1c2e0, Ann)".
// `project`: a project's name, for a reservation held from another project ("project Evani.Dev"; C2).
export interface Numbers { job?: (id: string) => string | null; task?: (id: string) => string | null; project?: (id: string) => string | null }
const ENGINE_WORDS: Record<string, string> = { claude: 'Claude', 'claude-own': 'Claude', codex: 'OpenAI', local: 'local model', cloud: 'Evani Cloud', app: 'Evani.App' }
export function whoWords(e: Pick<ChangeEntry, 'outside' | 'placeholder' | 'role' | 'engine' | 'job' | 'task' | 'taskTitle' | 'author' | 'commits' | 'agents'>, n: Numbers = {}): string {
  if (e.placeholder) return 'changes made in place (details lost when the record was rebuilt)'
  if (e.outside) {
    const commit = e.commits[e.commits.length - 1]
    return commit ? `outside Evani.App (commit ${commit.slice(0, 7)}${e.author ? `, ${e.author}` : ''})` : 'outside Evani.App (by hand)'
  }
  const label = (e.task && n.task?.(e.task)) || (e.job && n.job?.(e.job)) || null
  const engine = e.engine ? ENGINE_WORDS[e.engine] ?? e.engine : ''
  const role = e.role === 'orchestrator' ? 'orchestrator' : 'helper'
  const title = e.taskTitle ? ` “${clip(e.taskTitle, 40)}”` : ''
  return `${label ?? (e.role === 'orchestrator' ? 'the orchestrator' : 'a helper')}${label ? title : ''} (${engine ? `${engine} ` : ''}${role})`
}

// One entry: "r7 J9·T1 “Fix login” (Claude helper, 4 steps): login() now returns the user id [login] (with api.ts)".
// `summaryMax` / `bare`: shorter words for a note that must fit its budget (design 4.3).
export function entryWords(e: ChangeEntry, n: Numbers = {}, o: { summaryMax?: number; bare?: boolean } = {}): string {
  const steps = e.steps > 1 ? `, ${e.steps} steps` : ''
  const who = whoWords(e, n)
  const whoSteps = steps && who.endsWith(')') ? `${who.slice(0, -1)}${steps})` : `${who}${steps}`
  const ifaces = !o.bare && e.interfaces.length ? ` [${e.interfaces.join(', ')}${e.interfacesMore ? ` +${e.interfacesMore}` : ''}]` : ''
  const withFiles = !o.bare && e.withFiles.length ? ` (with ${e.withFiles.slice(0, 2).map((p) => p.replace(/^.*\//, '')).join(', ')}${e.withFiles.length > 2 ? ` +${e.withFiles.length - 2}` : ''})` : ''
  return `r${e.rev} ${whoSteps}: ${o.summaryMax ? clip(e.summary, o.summaryMax) : e.summary}${ifaces}${withFiles}`
}

// Where the position an agent knew comes from (design 4.3), in a note's words: "(you read r6)".
// C4 (a submission): `base` the version its copy started from (or was last brought up to), `relied` the version it
// relied on, `reviewed` the version it said it checked up to.
export type KnownFrom = 'read' | 'own' | 'task-start' | 'base' | 'relied' | 'reviewed'
const KNOWN_WORDS: Record<KnownFrom, (p: string) => string> = {
  read: (p) => `you read r${p}`,
  own: (p) => `after your own change, r${p}`,
  'task-start': (p) => `r${p} when your task started`,
  base: (p) => `your copy's base r${p}`,
  relied: (p) => `you relied on r${p}`,
  reviewed: (p) => `you checked up to r${p}`
}

// One line for one file covering EVERY change since the position the agent knew (design 4.3): up to 3 changes
// spelled out; with more, the 2 most relevant (one touching a name the agent relies on, then an outside edit,
// then the newest), in revision order, and the rest counted by who. C0 built it; C1's notes send it with
// `knownFrom` (the "(you read r6)" part, "in progress" when the only change is still being made, the newest
// step's names) and `maxChars` (shorter words, never dropping the count or the call that lists them all).
// `refusal` (C3): the line inside a refused edit, which always counts its changes (no "one note when it's done").
export function spanLine(o: { path: string; known: Position; now: Position; items: readonly SinceItem[]; usesNames?: readonly string[]; numbers?: Numbers; max?: number; knownFrom?: KnownFrom; maxChars?: number; refusal?: boolean }): string {
  const n = o.numbers ?? {}
  const count = o.items.length
  const notice = !!o.knownFrom
  const progressOnly = notice && !o.refusal && count > 0 && o.items.every((i) => i.kind === 'progress' && !i.entry.outside)
  const known = o.knownFrom ? ` (${KNOWN_WORDS[o.knownFrom](posLabel(o.known))})` : ''
  const head = `${o.path} ${posLabel(o.known)} → ${posLabel(o.now)}${known}: ${progressOnly ? 'in progress' : `${count} change${count === 1 ? '' : 's'}`}`
  const relies = new Set(o.usesNames ?? [])
  const touchesYours = (i: SinceItem) => i.entry.interfaces.some((x) => relies.has(x)) || (i.kind !== 'change' && i.steps.some((s) => s.interfaces.some((x) => relies.has(x))))
  const max = o.max ?? 3
  let shown: SinceItem[]
  if (o.items.length <= max) shown = [...o.items]
  else {
    const ranked = [...o.items].sort((a, b) => (touchesYours(b) ? 1 : 0) - (touchesYours(a) ? 1 : 0) || (b.entry.outside ? 1 : 0) - (a.entry.outside ? 1 : 0) || b.entry.rev - a.entry.rev)
    shown = ranked.slice(0, 2).sort((a, b) => a.entry.rev - b.entry.rev)
  }
  const rest = o.items.filter((i) => !shown.includes(i))
  const byWho = new Map<string, number>()
  for (const i of rest) {
    const k = i.entry.outside ? 'outside' : (i.entry.task && n.task?.(i.entry.task)) || (i.entry.job && n.job?.(i.entry.job)) || (i.entry.role === 'orchestrator' ? 'orchestrator' : 'helper')
    byWho.set(k, (byWho.get(k) ?? 0) + 1)
  }
  const more = rest.length ? `; +${rest.length} more (${[...byWho].map(([k, v]) => `${k} ×${v}`).join(', ')}): files_changes ${o.path} since=${posLabel(o.known)}` : ''
  const build = (w: { summaryMax?: number; bare?: boolean }): string => {
    const word = (i: SinceItem): string => {
      if (i.kind === 'change' || (i.kind === 'progress' && i.entry.outside && notice)) return entryWords(i.entry, n, w)
      if (i.kind === 'finished') return `${entryWords(i.entry, n, w)} (done; you knew ${posLabel({ rev: i.entry.rev, step: i.knewStep })})`
      const newest = i.steps[i.steps.length - 1]
      const summary = w.summaryMax ? clip(i.entry.summary, w.summaryMax) : i.entry.summary
      const names = notice && !w.bare && newest?.interfaces.length ? ` [${newest.interfaces.slice(0, 4).join(', ')}]` : ''
      return `r${i.entry.rev} ${whoWords(i.entry, n)} is changing it, ${i.entry.steps} step${i.entry.steps === 1 ? '' : 's'} so far, newest: ${summary}${names}${progressOnly ? '; one note when it’s done' : ''}`
    }
    const parts = shown.map((i) => `${word(i)}${touchesYours(i) ? ' (you use it)' : ''}`)
    return `${head} — ${parts.join('; ')}${more}`
  }
  let line = build({})
  if (!o.maxChars) return line
  for (const w of [{ summaryMax: 100 }, { summaryMax: 60 }, { summaryMax: 60, bare: true }, { summaryMax: 30, bare: true }]) {
    if (line.length <= o.maxChars) return line
    line = build(w)
  }
  if (line.length <= o.maxChars) return line
  // Still too long (a very long path or title): no change spelled out, only who made them and the call that lists them;
  // the count and the call always stay whole (a line may then run past its share: the note drops a line instead).
  const all = new Map<string, number>()
  for (const i of o.items) {
    const k = i.entry.outside ? 'outside' : (i.entry.task && n.task?.(i.entry.task)) || (i.entry.job && n.job?.(i.entry.job)) || (i.entry.role === 'orchestrator' ? 'orchestrator' : 'helper')
    all.set(k, (all.get(k) ?? 0) + 1)
  }
  return `${head} — by ${[...all].map(([k, v]) => `${k} ×${v}`).join(', ')}: files_changes ${o.path} since=${posLabel(o.known)}`
}

// ---- Change notes and the start digest (design 4.2, 4.3; step C1, switch files.notices) ----

export const NOTICE_MAX = 1500 // a whole note, about (design 4.3; measured on the stand-in runs)
export const NOTICE_LINE_MAX = 300 // one file's line
export const NOTICE_FILES_MAX = 6 // file lines in one note; the rest counted
export const DIGEST_MAX = 1200 // the start digest (design 4.2)
export const DIFF_LINES_MAX = 400 // files_diff (design 4.4)
export const CHANGES_PAGE = 50 // files_changes: entries a page
export const NOTICE_HEAD = '[Evani.App · files] Changed since the version you knew:'
export const NOTICE_TAIL = 'Nothing was reloaded: files_changes lists every change to a file, files_diff shows any of them.'

// One file of a note: every change since the position the agent knew, its own changes left out.
export interface NoticeFile {
  path: string // as the agent can pass it back to files_changes (relative to its project's folder, else full)
  known: Position
  knownFrom: KnownFrom
  now: Position
  items: SinceItem[]
  usesNames?: readonly string[] // the names its own changed lines use ("you use it")
}

// The note before a step (design 4.3): one line per file (at most NOTICE_FILES_MAX), a count of the files it
// knows beyond those, a count of other files that changed, and the closing line; about NOTICE_MAX characters in
// all, never a line of any file's text. Null when there is no file line to give (counts alone make no note).
export function noticeText(o: { files: readonly NoticeFile[]; moreKnown?: number; others?: number; othersSince?: string | null; numbers?: Numbers }): string | null {
  if (!o.files.length) return null
  // As many file lines as fit (at most NOTICE_FILES_MAX), the rest counted: the note never runs past its budget.
  for (let count = Math.min(NOTICE_FILES_MAX, o.files.length); count >= 1; count--) {
    const files = o.files.slice(0, count)
    const moreKnown = (o.moreKnown ?? 0) + (o.files.length - count)
    const tail: string[] = []
    if (moreKnown) tail.push(`- ${moreKnown} more file${moreKnown === 1 ? '' : 's'} you know changed too (files_status lists them).`)
    if (o.others) tail.push(`- ${o.others} other file${o.others === 1 ? '' : 's'} changed that you haven't read (files_status changes_since=${o.othersSince ?? 'cursor'}).`)
    const fixed = NOTICE_HEAD.length + NOTICE_TAIL.length + tail.reduce((a, l) => a + l.length + 1, 0) + 2
    const each = Math.min(NOTICE_LINE_MAX, Math.floor((NOTICE_MAX - fixed) / files.length) - 3)
    const lines = files.map((f) => `- ${spanLine({ path: f.path, known: f.known, now: f.now, items: f.items, usesNames: f.usesNames, numbers: o.numbers, knownFrom: f.knownFrom, maxChars: Math.max(80, each) })}`)
    const text = [NOTICE_HEAD, ...lines, ...tail, NOTICE_TAIL].join('\n')
    if (text.length <= NOTICE_MAX || count === 1) return text
  }
  return null
}

// The start digest (design 4.2): the current picture of the folder, never the whole record.
export interface DigestInput {
  atSeq: number // the folder's newest change set (C41)
  newestAgoMs: number | null
  progress: { path: string; entry: ChangeEntry; pos: Position }[] // other work changing a file now
  progressMore: number
  recent: { path: string; entry: ChangeEntry }[] // changed in the last hour by someone else, newest first
  recentMore: number
  named: { path: string; pos: Position; entry: ChangeEntry | null }[] // files its brief names
  tools: boolean // files_status and the others are offered (the switch is on)
  numbers?: Numbers
  // C2 (files.reserve on): files someone else has reserved now, and the reservation hint.
  reserved?: { path: string; holder: Holder; until: number }[]
  reservedMore?: number
  reserveTools?: boolean
  project?: string // the helper's own project (another project's holder is named with it)
  // C3 (files.staleEdits on): the task works in place (no copy of its own: C5), so its edits are checked one file at a
  // time; `plain`: the folder isn't a git repository (FILES-106).
  inPlace?: { plain: boolean; why?: string }
  // C5 (files.copies on): the helper's own copy, made by Evani.App (its line comes first: where to work).
  copy?: { folder: string; branch: string; base: string; main: string; resumed?: boolean; startsThere?: boolean }
}
const ago = (ms: number | null): string => (ms === null ? '' : ms < 90_000 ? ', newest change just now' : ms < 90 * 60_000 ? `, newest change ${Math.round(ms / 60_000)} min ago` : ms < 36 * 3600_000 ? `, newest change ${Math.round(ms / 3600_000)} h ago` : `, newest change ${Math.round(ms / 86_400_000)} days ago`)
export function digestText(d: DigestInput): string {
  const n = d.numbers ?? {}
  const head = `Files (Evani.App's shared record of this folder, at C${d.atSeq}${ago(d.newestAgoMs)}):`
  const toolLine = d.tools ? "files_status shows any file's revision, newest change and who is changing it; files_changes lists every change to it; files_diff shows any of them." : ''
  const build = (sumMax: number, keep: number): string => {
    const lines = [head]
    if (d.copy) lines.push(copyLine(d.copy))
    const progress = d.progress.slice(0, keep)
    if (progress.length) lines.push(`- Being changed now: ${progress.map((p) => `${p.path} r${posLabel(p.pos)} by ${whoWords(p.entry, n)}${p.entry.steps > 1 ? `, ${p.entry.steps} steps so far` : ''}`).join('; ')}${d.progressMore + d.progress.length - progress.length ? `; +${d.progressMore + d.progress.length - progress.length} more` : ''}.`)
    const recent = d.recent.slice(0, keep)
    if (recent.length) lines.push(`- Changed in the last hour: ${recent.map((r) => `${r.path} r${r.entry.rev} (${whoWords(r.entry, n)}: ${clip(r.entry.summary, sumMax)})`).join('; ')}${d.recentMore + d.recent.length - recent.length ? `; +${d.recentMore + d.recent.length - recent.length} more` : ''}.`)
    if (!progress.length && !recent.length) lines.push('- Nobody else is changing a file here now, and nothing changed in the last hour.')
    const reserved = (d.reserved ?? []).slice(0, keep)
    const reservedMore = (d.reservedMore ?? 0) + (d.reserved?.length ?? 0) - reserved.length
    if (reserved.length) lines.push(`- Reserved now: ${reserved.map((r) => `${r.path} by ${holderWords(r.holder, n, d.project)}, until about ${clockAt(r.until)}`).join('; ')}${reservedMore ? `; +${reservedMore} more` : ''}.`)
    const named = d.named.slice(0, keep)
    if (named.length) lines.push(`- Named in your task: ${named.map((f) => `${f.path} at r${posLabel(f.pos)}${f.entry ? ` (newest: ${entryWords(f.entry, n, { summaryMax: sumMax, bare: true })})` : ''}`).join('; ')}.`)
    if (d.inPlace && !d.copy) lines.push(inPlaceLine(d.inPlace))
    if (d.reserveTools) lines.push("Reserve a file before you change it (files_reserve; your first edit reserves it if it's free and you read it).")
    if (toolLine) lines.push(toolLine)
    return lines.join('\n')
  }
  for (const [sumMax, keep] of [[120, 3], [70, 3], [50, 2], [40, 1]] as const) {
    const t = build(sumMax, keep)
    if (t.length <= DIGEST_MAX) return t
  }
  return clip(build(30, 1), DIGEST_MAX)
}

// The names an agent's own changed lines use (a plain word match, design 4.3 "you use it"): identifiers of three or
// more characters in the text it put in or took out. Never stored: only a set of names, kept in memory.
const NOT_NAMES = new Set(['the', 'and', 'for', 'const', 'let', 'var', 'function', 'return', 'export', 'import', 'from', 'class', 'interface', 'type', 'new', 'this', 'that', 'with', 'true', 'false', 'null', 'undefined', 'async', 'await', 'else', 'while', 'case', 'break', 'default', 'string', 'number', 'boolean', 'void', 'any', 'public', 'private', 'static', 'def', 'self', 'not'])
export function namesUsed(text: string, max = 400): string[] {
  const out = new Set<string>()
  for (const m of String(text ?? '').matchAll(/[A-Za-z_$][\w$]{2,}/g)) {
    if (!NOT_NAMES.has(m[0])) out.add(m[0])
    if (out.size >= max) break
  }
  return [...out]
}

// A file pattern (files_status): `*` within a folder, `**` across folders, `?` one character; plain text matches a
// path that ends with it.
export function patternTest(pattern: string): (p: string) => boolean {
  const pat = String(pattern ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!/[*?]/.test(pat)) return (p) => p === pat || p.endsWith(`/${pat}`)
  let re = ''
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i]
    if (ch === '*' && pat[i + 1] === '*') {
      re += pat[i + 2] === '/' ? '(?:.*/)?' : '.*'
      i += pat[i + 2] === '/' ? 2 : 1
    } else if (ch === '*') re += '[^/]*'
    else if (ch === '?') re += '[^/]'
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  const rx = new RegExp(`^${re}$`)
  return (p) => rx.test(p) || (!pat.includes('/') && rx.test(p.replace(/^.*\//, '')))
}

// A diff cut at DIFF_LINES_MAX lines, saying how many more there were (design 4.4).
export function clipDiff(text: string, max = DIFF_LINES_MAX): { text: string; truncated: number } {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
  if (lines.length <= max) return { text: lines.join('\n'), truncated: 0 }
  return { text: `${lines.slice(0, max).join('\n')}\ntruncated: ${lines.length - max} more lines`, truncated: lines.length - max }
}

// ---- Reservations (C2, design 5): who has a file, and what to do about it ----

export const RESERVE_MAX = 20 // files in one reservation, all or nothing (Collaborate's LEASE_MAX_FILES)
export const RESERVE_IDLE_MS = 20 * 60_000 // a reservation ends after this long without a step from its holder
export const TASK_HOLD_MS = 10 * 60_000 // after its agent ends, only its own task may take the file this long
export const OPEN_STEP_MAX_MS = 2 * 3600_000 // a tool call still open (waiting for the owner) counts as alive this long (Q-FILES-02)
export const RESERVE_WAIT_MS = 5 * 60_000 // files_reserve with wait: one call waits at most this long, then says so
export const FENCE_BLOCK = 1000 // fencing numbers are saved beside the database a block ahead (never given twice)

// Why a reservation ended. Ended by its holder: released, accepted, taken (its task's next agent took the hold).
// Ended by something else (late work from its holder is refused until it reads the file again): the rest.
export type EndedWhy = 'released' | 'accepted' | 'taken' | 'idle' | 'agent' | 'task' | 'outside' | 'command' | 'restart' | 'hold-over'
export const ENDED_BY_OTHERS: ReadonlySet<string> = new Set(['idle', 'agent', 'task', 'outside', 'command', 'restart', 'hold-over'])
const ENDED_WORDS: Record<string, string> = {
  released: 'you gave it back', accepted: 'its change joined the main version', taken: 'your task picked it back up',
  idle: '20 minutes without a step from you', agent: 'your session ended', task: 'your task ended', outside: 'the file was changed outside Evani.App',
  command: 'a command another agent ran changed the file', restart: 'Evani.App started again', 'hold-over': 'nobody of your task took it back within 10 minutes'
}
export const endedWords = (why: string | null | undefined): string => ENDED_WORDS[String(why ?? '')] ?? clip(why ?? 'it ended', 80)

// A reservation's holder, as the record keeps it.
export interface Holder {
  agent: string // `${project}/${engine agent id}`, or `task:<id>` for a task's hold
  project: string
  role?: string | null
  engine?: string | null
  job?: string | null
  task?: string | null
  title?: string | null
}

const pad2 = (n: number) => String(n).padStart(2, '0')
export const clockAt = (ms: number): string => { const d = new Date(ms); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}` }

// "J9·T1 “Fix login” (Claude helper, project Evani.Dev)": the project only when it isn't the asker's own.
export function holderWords(h: Holder, n: Numbers = {}, askerProject?: string): string {
  const label = (h.task && n.task?.(h.task)) || (h.job && n.job?.(h.job)) || null
  const engine = h.engine ? ENGINE_WORDS[h.engine] ?? h.engine : ''
  const role = h.role === 'orchestrator' ? 'orchestrator' : 'helper'
  const title = label && h.title ? ` “${clip(h.title, 40)}”` : ''
  const other = askerProject !== undefined && h.project && h.project !== askerProject ? `, project ${n.project?.(h.project) ?? h.project}` : ''
  return `${label ?? (h.role === 'orchestrator' ? 'the orchestrator' : 'another helper')}${title} (${engine ? `${engine} ` : ''}${role}${other})`
}

// The refusals (design 5.3, 5.5) in plain words, each saying what to do instead.
export type ReserveRefusalWords =
  | { why: 'held'; path: string; holder: Holder; until: number; place: number }
  | { why: 'hold'; path: string; holder: Holder; until: number; place: number }
  | { why: 'read-first'; path: string }
  | { why: 'stale-read'; path: string; read: Position; now: Position }
  | { why: 'ended'; path: string; fence: number; endedAt: number; endedWhy: string }
  | { why: 'deadlock'; path: string; holder: Holder; waitsFor: string; yours: string }
  | { why: 'too-many' }
  | { why: 'one-folder' }
export function refusalWords(r: ReserveRefusalWords, n: Numbers = {}, o: { askerProject?: string; edit?: boolean; tools?: boolean } = {}): string {
  const name = (p: string) => p
  const wait = o.tools ? 'Do something else first, or call files_reserve with wait: true to wait for it.' : 'Do something else first; you will be told when it is free.'
  switch (r.why) {
    case 'held':
      return `${name(r.path)} is reserved by ${holderWords(r.holder, n, o.askerProject)} until about ${clockAt(r.until)}.\nYou are number ${r.place} in the queue and will be told when it's free. You can read it meanwhile.\n${wait}`
    case 'hold':
      return `${name(r.path)} is held for ${holderWords({ ...r.holder, role: r.holder.role ?? 'helper' }, n, o.askerProject)} until about ${clockAt(r.until)}: its helper's session ended and the task is being picked back up, so only that task may take it until then.\nYou are number ${r.place} in the queue and will be told when it's free. You can read it meanwhile.\n${wait}`
    case 'read-first':
      return `Read ${name(r.path)} before you change it: Evani.App reserves a file for you only once you have read its current version (a new file needs no read). Nothing was changed.`
    case 'stale-read':
      return `${name(r.path)} changed since you read it (you read r${posLabel(r.read)}, it is at r${posLabel(r.now)} now). Read it again, then change it. Nothing was changed.`
    case 'ended':
      return `Your reservation #${r.fence} on ${name(r.path)} ended at ${clockAt(r.endedAt)} (${endedWords(r.endedWhy)}).\nNothing of yours was applied. Read the file again and reserve it if your task still needs it.`
    case 'deadlock':
      return `Waiting for ${name(r.path)} would never end: ${holderWords(r.holder, n, o.askerProject)} holds it and is itself waiting for ${r.waitsFor}, which you hold (${r.yours}). You are not queued for it.\nFinish with ${r.yours} or give it back (files_release), then ask again.`
    case 'too-many':
      return `Reserve at most ${RESERVE_MAX} files at once. Nothing was reserved.`
    case 'one-folder':
      return 'Reserve the files of one folder at a time (they are in different shared folders). Nothing was reserved.'
  }
}

// What a holder or a waiter is told at its next step (design 5.4: "the holder is told", "the next agent in the queue is
// told the file is free").
export type ReserveNews =
  | { kind: 'ended'; path: string; fence: number; at: number; why: string }
  | { kind: 'free'; path: string; at: number; by?: Holder | null; taken?: Holder | null; place?: number }
  | { kind: 'granted'; path: string; fence: number; at: number; by?: Holder | null; read?: Position | null; now?: Position | null }
export const RESERVE_NEWS_HEAD = '[Evani.App · files] Your reservations:'
export function newsWords(items: readonly ReserveNews[], n: Numbers = {}, askerProject?: string): string | null {
  if (!items.length) return null
  const line = (x: ReserveNews): string => {
    switch (x.kind) {
      case 'ended': return `- Your reservation #${x.fence} on ${x.path} ended at ${clockAt(x.at)} (${endedWords(x.why)}). Read it again before you change it; your first edit reserves it again if it's free.`
      case 'free': return x.taken
        ? `- ${x.path} is free of ${x.by ? holderWords(x.by, n, askerProject) : 'its holder'}, and ${holderWords(x.taken, n, askerProject)} was waiting for it first and has it now.${x.place ? ` You are number ${x.place} in its queue.` : ''}`
        : `- ${x.path} is free now${x.by ? ` (${holderWords(x.by, n, askerProject)} finished with it)` : ''}: reserve it if you still need it.`
      case 'granted': {
        const moved = x.read && x.now && posKey(x.read) !== posKey(x.now)
        return `- ${x.path} is yours now (reservation #${x.fence})${x.by ? `: ${holderWords(x.by, n, askerProject)} finished with it` : ''}.${moved ? ` It changed while you waited (r${posLabel(x.read!)} → r${posLabel(x.now!)}): read it again before you change it.` : x.read === null ? ' Read it before you change it.' : ''}`
      }
    }
  }
  return [RESERVE_NEWS_HEAD, ...items.slice(0, 8).map(line), ...(items.length > 8 ? [`- ${items.length - 8} more: files_status shows who has each file.`] : [])].join('\n')
}

// ---- In-place edits checked against the version the agent has (C3, design 7.6; switch files.staleEdits) ----

// Why an in-place edit was refused: the file moved on since the version the agent has (`stale`, with every change
// since: the register's span, never only the newest); it has no version of the file at all (`unread`); or another
// agent's edit of it is landing this very moment, on disk but not in the record yet (`busy`).
export type StaleWhy = 'stale' | 'unread' | 'busy'
export interface StaleRefusal {
  why: StaleWhy
  path: string // as the agent can pass it back (relative to its project's folder, else full)
  now: Position
  known?: Position // stale: the version it has
  knownFrom?: KnownFrom // stale: where that came from (its read, or its own last change)
  items?: readonly SinceItem[] // stale: every change since `known`, in revision order
  keptFrom?: number // the file's oldest revision still in the register (older ones come from git: design 3.7)
  by?: Holder | null // busy: whose edit is landing
}
export const STALE_LINE_MAX = 900 // the span line inside a refusal (a refusal may say more than a note's line)

// How a read counts on this engine: Claude Code's Read; an OpenAI helper has no Read tool, so a plain shell read Evani.App
// can see (design 4.1: shell reads are recorded as best it can see them).
export function readHint(path: string, o: { codex?: boolean; platform?: string } = {}): string {
  if (!o.codex) return 'Read it again'
  const quoted = /\s/.test(path) ? `"${path}"` : path
  return `Read it again with a plain read Evani.App can see (${(o.platform ?? 'win32') === 'win32' ? `Get-Content ${quoted}` : `cat ${quoted}`})`
}

// The refusal (design 7.6): what happened, every change since the version it has (one line, as a note gives it), and
// what to do instead. Nothing of the edit was made; reading the file again lets the same edit go ahead.
export function staleWords(r: StaleRefusal, n: Numbers = {}, o: { askerProject?: string; codex?: boolean; platform?: string } = {}): string {
  const hint = readHint(r.path, o)
  switch (r.why) {
    case 'unread':
      return `${hint.replace(/^Read it again/, `Read ${r.path} first`)}, then make your edit: Evani.App checks every edit against the version you read, and it has no read of yours for this file (a new file needs none). Nothing was changed.`
    case 'busy':
      return `${r.path} is being changed right now by ${r.by ? holderWords(r.by, n, o.askerProject) : 'another agent'} (its edit is on disk but not in the record yet), so your edit was not made.\n${hint} in a moment, then make your edit on the new version. Nothing was changed.`
    case 'stale': {
      const known = r.known ?? { rev: 0, step: 0 }
      const items = r.items ?? []
      const line = spanLine({ path: r.path, known, now: r.now, items, numbers: n, knownFrom: r.knownFrom ?? 'read', maxChars: STALE_LINE_MAX, refusal: true })
      const tidied = r.keptFrom && r.keptFrom > known.rev + 1 ? `\n(Changes before r${r.keptFrom} were tidied out of the register; files_changes ${r.path} since=${posLabel(known)} lists them from git's history.)` : ''
      return `${r.path} changed since the version you have, so your edit was not made:\n- ${line}${tidied}\n${hint}, then make your edit on the new version (r${posLabel(r.now)}). Nothing was changed.`
    }
  }
}

// The start packet's line for a task that works in place (design 6.1, FILES-106): there is no copy of its own (C5 makes
// copies), so its edits are checked one file at a time against what it read, and join one at a time.
export function inPlaceLine(o: { plain?: boolean; why?: string }): string {
  return `- You work in place here (${o.plain ? 'this folder is not a git repository, so there is no copy of your own and no all-at-once change' : o.why ? `no copy of your own: ${o.why}` : 'no copy of your own yet'}): each edit is checked against the version you last read, and if the file moved on it is refused with every change since; read it again and carry on. Your files join one at a time.`
}

// ---- Copies made by Evani.App (C5, design 6; switch files.copies) ----

// Disk use stays bounded (the owner: "we need to conserve space"): a copy holds only the project's tracked files (git
// shares one history between the main folder and every copy; big ignored folders such as node_modules are linked, not
// copied), it is tidied as soon as its task has ended and its work is in the main version, and no new copy is made past
// these limits or when the disk is low: that helper works in place instead, and its start packet says so (FILES-106).
// A copy holding work that isn't in the main version is never deleted, whatever the limits.
export const COPIES_PER_FOLDER = 6 // copies of one main folder at a time (in use, or kept for work not joined yet)
export const COPIES_TOTAL = 16 // copies across every folder on this PC
export const COPY_FREE_MIN_BYTES = 10 * 1024 ** 3 // a new copy leaves at least this much of its disk free …
export const COPY_FREE_MIN_SHARE = 0.1 // … and at least this share of it
export const COPY_START_WAIT_MS = 2 * 60_000 // a required copy still pending at this deadline holds the worker
export const COPY_MAKE_MS = 10 * 60_000 // git's own limit for making one copy (a checkout of every tracked file)

// Why a helper works in place although copies are on (its start packet says it in these words).
export type CopyWhy = 'plain' | 'no-task' | 'orchestrator' | 'limit' | 'disk' | 'git' | 'unavailable'
export const COPY_WHY_WORDS: Record<CopyWhy, string> = {
  plain: 'this folder is not a git repository',
  'no-task': 'Evani.App could not tell which task this is',
  orchestrator: 'the orchestrator works in the main folder',
  limit: 'there are already as many copies of this folder as Evani.App keeps at once',
  disk: 'the disk is too full for another copy',
  git: 'git could not make one just now',
  unavailable: 'the shared file record is not available just now'
}

// The start packet's line for a helper with a copy (design 6.2, 4.2): where it is, that its work is private until it
// joins, and how it joins and keeps up. `startsThere`: the helper's own folder is the copy (an OpenAI run).
export function copyLine(o: { folder: string; branch: string; base: string; main: string; resumed?: boolean; startsThere?: boolean }): string {
  const where = o.startsThere ? 'You start in it' : 'Make every change there, not in the project folder (commands too: cd into it first)'
  return `- Your copy: ${o.folder} (branch ${o.branch}, from ${o.base.slice(0, 7)} of ${o.main})${o.resumed ? ', the same copy you worked in before' : ''}. ${where}; nothing you change there reaches the main version until it is accepted. Commit your work in it, then files_submit joins it (all its files together, or none); files_update brings your copy up to date. It is tidied once your task ends and its work has joined; work that hasn't joined is never deleted.`
}

// A Write or Edit of the main folder by a helper that has a copy (design 6.2: the folder lock steers it into its copy).
export function redirectWords(o: { path: string; inCopy: string; folder: string }): string {
  return `You work in your own copy of this project (${o.folder}), so ${o.path} was not changed in the project folder. Make this change in your copy instead: ${o.inCopy}. Nothing was changed.`
}

// files_update's answers (design 6.3): git's own merge of the main version into the copy; a clash stays in the copy for
// the helper to resolve (Evani.App never resolves one itself: the owner's deferral).
export function updateWords(o: { status: 'updated' | 'current' | 'conflict' | 'aborted' | 'uncommitted' | 'merging' | 'no-copy'; main: string; base?: string; files?: readonly string[] }): string {
  const files = (o.files ?? []).slice(0, 8).join(', ') + ((o.files?.length ?? 0) > 8 ? ` and ${(o.files?.length ?? 0) - 8} more` : '')
  switch (o.status) {
    case 'updated': return `Your copy is up to date with the main version (${o.main}${o.base ? ` at ${o.base.slice(0, 7)}` : ''}): git merged it in cleanly. Check your work still fits, commit, then files_submit.`
    case 'current': return `Your copy already holds everything in the main version (${o.main}${o.base ? ` at ${o.base.slice(0, 7)}` : ''}). Nothing to bring in.`
    case 'conflict': return `The main version clashes with your copy in ${files}. git left your copy mid-merge: resolve those files in your copy, commit, then files_submit; or call files_update with abort: true to undo the merge. Nothing in the main version changed.`
    case 'aborted': return 'The merge in your copy was undone: your copy is as it was before files_update.'
    case 'uncommitted': return `Your copy has changes that aren't committed (${files}): commit them in your copy first, then call files_update again. Nothing was changed.`
    case 'merging': return 'Your copy is in the middle of a merge already: resolve the clashing files and commit, or call files_update with abort: true.'
    case 'no-copy': return 'You have no copy of your own made by Evani.App (you work in place): your edits join one at a time as you make them, so there is nothing to bring up to date.'
  }
}

// A position as one number for Collaborate's lease desk ("the revision it read"), which compares plain numbers.
const POS_KEY = 1_000_000
export const posKey = (p: Position): number => p.rev * POS_KEY + Math.min(Math.max(0, p.step), POS_KEY - 1)

// What a helper's wait for a file reads, everywhere a wait is shown (S1): "Waiting for J9·T1 to finish login.ts".
export function fileWaitName(path: string): string {
  return path.replace(/^.*\//, '')
}

// ---- The job's timeline (design 9; S0's record gains five kinds): plain sentences ----

export type FilesEventKind = 'files.reserved' | 'files.released' | 'files.submitted' | 'files.accepted' | 'files.returned'
export const FILES_EVENT_KINDS: readonly FilesEventKind[] = ['files.reserved', 'files.released', 'files.submitted', 'files.accepted', 'files.returned']
const RELEASE_WHY: Record<string, string> = {
  accepted: 'its change joined the main version', ended: 'its task ended', task: 'its task ended', agent: 'its agent ended; held 10 minutes for its task', idle: '20 minutes without a step',
  outside: 'changed outside Evani.App', command: 'a command another agent ran changed it', released: 'given back', restart: 'Evani.App started again; held 10 minutes for its task', 'hold-over': 'its task did not take it back'
}
const filesWords = (paths: readonly string[]): string => {
  const names = paths.map((p) => p.replace(/^.*\//, ''))
  if (names.length <= 1) return names[0] ?? 'no files'
  if (names.length === 2) return `${names[0]} and ${names[1]}`
  return `${names[0]}, ${names[1]} and ${names.length - 2} more`
}
export function filesEventText(kind: FilesEventKind, d: { paths: readonly string[]; why?: string; changeSet?: string; submission?: string; reason?: string }): string {
  const f = filesWords(d.paths)
  switch (kind) {
    case 'files.reserved': return `Reserved ${f}`
    case 'files.released': return `Released ${f}${d.why ? ` (${RELEASE_WHY[d.why] ?? clip(d.why, 80)})` : ''}`
    case 'files.submitted': return `Asked for its change to ${d.paths.length === 1 ? f : `${d.paths.length} files`} to join the main version${d.submission ? ` (${clip(d.submission, 60)})` : ''}`
    case 'files.accepted': return `Its change to ${d.paths.length > 2 ? `${d.paths.length} files` : f} joined the main version${d.changeSet ? ` as ${d.changeSet}` : ''}`
    case 'files.returned': return `Sent back: ${clip(d.reason ?? `${f} changed since`, 200)}`
  }
}

// ---- Guarded acceptance (C4, design 7; switch files.accept): a copy's work joins the main version ----

export const SUBMIT_TEXT_MAX = 200 // a submission's summary, and its effects (design 7.1)
export const FILE_NOTE_MAX = 160 // a file's own line for its register entry
export const MAIN_FOLDER_WAIT_MS = 5 * 60_000 // files_submit waits this long in its call for a busy main folder, then carries on by itself
export const SUBMIT_SPANS_MAX = 6 // file lines spelled out in one answer; the rest counted

// What a submission was answered (design 7.4). `accepted` is the only "done"; `main-folder` the only "waiting";
// everything else is a refusal that changed nothing, saying what to do instead (a step to take, never a block).
export type SubmitCode =
  | 'accepted' | 'main-folder'
  | 'reservation-ended' | 'file-reserved' | 'newer-revision' | 'review' | 'reconcile'
  | 'not-git' | 'not-a-copy' | 'no-changes' | 'uncommitted' | 'unavailable' | 'off'

// One file's every change since a position the submission stood on (its copy's base, what it relied on).
export interface SubmitSpan { path: string; known: Position; knownFrom: KnownFrom; now: Position; items: readonly SinceItem[]; usesNames?: readonly string[] }

function spanLines(spans: readonly SubmitSpan[], n: Numbers): string[] {
  const lines = spans.slice(0, SUBMIT_SPANS_MAX).map((s) => `- ${spanLine({ path: s.path, known: s.known, now: s.now, items: s.items, usesNames: s.usesNames, numbers: n, knownFrom: s.knownFrom, maxChars: STALE_LINE_MAX, refusal: true })}`)
  if (spans.length > SUBMIT_SPANS_MAX) lines.push(`- ${spans.length - SUBMIT_SPANS_MAX} more files changed too (files_status shows each).`)
  return lines
}
// How a copy is brought up to date before C5's files_update exists: git's own rebase, in the copy. A rebase, not a
// merge: the merge line (MERGE-04) sends back a branch that holds a merge commit of its own (scripts/merge-line.mjs).
export const updateHint = (branch: string): string => `bring your copy up to date with the main version (in your copy: git rebase ${branch || 'the main branch'}), reconcile anything that clashes`

// A late submission (design 5.5, 7.2 step 3): the helper's reservation ended (its session ended, it went quiet, the file
// was changed outside Evani.App …) and it hasn't read the file since. Told plainly what changed since its copy's base,
// and the way on: read it again and submit again. Nothing was applied; nothing waits on anyone.
export function lateWords(o: { path: string; fence: number; endedAt: number; endedWhy: string; spans: readonly SubmitSpan[]; branch: string; hint: string }, n: Numbers = {}): string {
  const changed = o.spans.length
    ? `What changed in the main version since your copy's base:\n${spanLines(o.spans, n).join('\n')}`
    : `Nothing changed in ${o.path} since your copy's base.`
  const forward = o.spans.length ? `${o.hint}, ${updateHint(o.branch)}, then submit again.` : `${o.hint}, then submit again: it then goes ahead.`
  return `Your reservation #${o.fence} on ${o.path} ended at ${clockAt(o.endedAt)} (${endedWords(o.endedWhy)}), so this submission is late and was not accepted. Nothing of yours was applied.\n${changed}\n${forward}`
}

// A changed file moved on in the main version since the copy's base (design 7.2 step 4): every change since, never
// only the newest.
export function newerWords(spans: readonly SubmitSpan[], o: { branch: string }, n: Numbers = {}): string {
  return `Not accepted: ${spans.length === 1 ? `${spans[0].path} changed` : `${spans.length} of your files changed`} in the main version since your copy's base, and your change would overwrite ${spans.length === 1 ? 'that' : 'those changes'}:\n${spanLines(spans, n).join('\n')}\nNothing was applied. ${updateHint(o.branch).replace(/^b/, 'B')}, then submit again.`
}

// A relied-on file changed since the version relied on (design 7.2 step 6): every change since, those touching a
// declared interface marked; submitted again naming the version checked up to, it goes ahead.
export function reviewWords(spans: readonly SubmitSpan[], n: Numbers = {}): string {
  const reviewed = spans.map((s) => `"${s.path}@${posLabel(s.now)}"`).join(', ')
  return `Sent back for a look: ${spans.length === 1 ? 'a file' : 'files'} your change relies on changed since the version you relied on:\n${spanLines(spans, n).join('\n')}\nNothing was applied. Check your change still fits, then submit again with reviewed: [${reviewed}].`
}

export function reconcileWords(files: readonly string[], o: { branch: string }): string {
  return `Not accepted: git can't combine your change with the main version cleanly${files.length ? ` (it clashes in ${files.slice(0, 8).join(', ')}${files.length > 8 ? ` and ${files.length - 8} more` : ''})` : ''}. Nothing was applied. ${updateHint(o.branch).replace(/^b/, 'B')} in your copy, then submit again.`
}

export function waitingWords(): string {
  return 'Waiting for the main folder (git is busy there, or a file is open in another program). Your submission carries on by itself the moment it is free, and you are told at your next step; nothing to do meanwhile but other work.'
}

// Accepted (design 7.4): the change set, each file's new position, and what it read or relied on that changed (information only).
export function acceptedWords(o: { changeSet: string; commit: string; files: readonly { path: string; pos: Position }[]; info?: readonly string[]; repeat?: boolean }): string {
  const files = o.files.slice(0, 8).map((f) => `${f.path} r${posLabel(f.pos)}`).join(', ')
  const more = o.files.length > 8 ? ` and ${o.files.length - 8} more` : ''
  const head = `${o.repeat ? 'Already accepted (this same submission was sent again; nothing was applied twice). ' : ''}Your change joined the main version as ${o.changeSet} (commit ${o.commit.slice(0, 7)}): ${files}${more}. Your reservations on ${o.files.length === 1 ? 'it were' : 'them were'} given back.`
  return o.info?.length ? `${head}\nFor information (nothing to do unless it matters to you):\n${o.info.map((l) => `- ${l}`).join('\n')}` : head
}

// ---- Commit trailers: the register lined up with git (design 3.8; C4 writes them, C0 reads them to rebuild) ----

export interface FileTrailer { path: string; pos: Position; summary: string; interfaces: string[] }
export interface Trailers { changeSet?: string; submission?: string; job?: { label: string; jobId?: string; taskId?: string }; files: FileTrailer[] }

const noBar = (s: string): string => clip(String(s ?? '').replace(/\|/g, '/'), SUMMARY_MAX)
export function fileTrailer(t: FileTrailer): string {
  return `Evani-File: ${t.path} r${posLabel(t.pos)} | ${noBar(t.summary)} | ${t.interfaces.slice(0, INTERFACES_MAX).map((x) => x.replace(/[|,]/g, ' ').trim()).join(', ')}`
}
export function formatTrailers(t: Trailers): string {
  const lines: string[] = []
  if (t.changeSet) lines.push(`Evani-Change-Set: ${t.changeSet}`)
  if (t.submission) lines.push(`Evani-Submission: ${t.submission}`)
  if (t.job) lines.push(`Evani-Job: ${t.job.label}${t.job.jobId ? ` job=${t.job.jobId}` : ''}${t.job.taskId ? ` task=${t.job.taskId}` : ''}`)
  for (const f of t.files) lines.push(fileTrailer(f))
  return lines.join('\n')
}
export function parseTrailers(message: string): Trailers {
  const out: Trailers = { files: [] }
  for (const raw of String(message ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim()
    let m: RegExpExecArray | null
    if ((m = /^Evani-Change-Set:\s*(\S+)/.exec(line))) out.changeSet = m[1]
    else if ((m = /^Evani-Submission:\s*(\S+)/.exec(line))) out.submission = m[1]
    else if ((m = /^Evani-Job:\s*(\S+)(.*)$/.exec(line))) out.job = { label: m[1], ...(/\bjob=(\S+)/.test(m[2]) ? { jobId: /\bjob=(\S+)/.exec(m[2])![1] } : {}), ...(/\btask=(\S+)/.test(m[2]) ? { taskId: /\btask=(\S+)/.exec(m[2])![1] } : {}) }
    else if ((m = /^Evani-File:\s*(.+?)\s+r(\d+[a-z]*)\s*\|\s*([^|]*?)\s*(?:\|\s*(.*))?$/.exec(line))) {
      const pos = parsePos(m[2])
      if (pos) out.files.push({ path: m[1], pos, summary: m[3], interfaces: (m[4] ?? '').split(',').map((x) => x.trim()).filter(Boolean) })
    }
  }
  return out
}

// ---- The owner's view (C6, design 9; switch files.view): who has each file, and its revision ----
//
// The Files tab marks each file someone has reserved (who: the job and task, its title and which AI; since when and
// until when; a hold kept for a task whose helper stopped; how many wait for it) or is changing right now (a task's
// change in progress), with the file's revision ("r9b": change 9, its second step; "r9" once the task is done), and
// lists the helpers' own copies of the folder (C5). Each job's row on the Threads tab names the files its job holds.
// Worked out in the main process from the record, read only (fileDeskCore.ts viewOf, jobFilesOf; wired in fileDesk.ts),
// drawn by FilesPanel.tsx and JobFiles.tsx. The words and shapes here are pure.

export const VIEW_FILES_MAX = 200 // files marked in one view; the rest counted
export const JOB_FILES_MAX = 20 // files listed for one job; the rest counted

// Who, as a mark shows it: short on the mark ("J9·T1", "Evani.Dev's J4·T1", "Orchestrator"), in full in its tooltip.
export interface ViewWho {
  label: string
  words: string // "J9·T1 “Fix login” (Claude helper)", with the project when it is another one's
}
export interface ViewReserved { by: ViewWho; since: number; until: number; kept: boolean; waiting: number; fence: number }
export interface ViewChanging { by: ViewWho; rev: string; steps: number; since: number; at: number }
export interface ViewFile {
  path: string // relative to the project's folder (forward slashes); a file of the same repository outside it: its full path
  inside: boolean // inside the project's folder (the tree has a row for it)
  rev: string // its revision now: "12", "9b"
  reserved?: ViewReserved // files.reserve on only (otherwise a reservation is hypothetical: C2's shadow)
  changing?: ViewChanging // a task's change in progress (not an outside edit)
}
export interface ViewCopy {
  label: string // "J12·T2"
  by: ViewWho
  state: 'in-use' | 'kept'
  why: string | null // kept: why (its work isn't in the main version yet …)
  branch: string
  folder: string
  since: number
}
export interface FileDeskView { files: ViewFile[]; more: number; copies: ViewCopy[]; reserving: boolean; at: number }

export function viewWho(h: Holder, n: Numbers = {}, ownProject?: string): ViewWho {
  const label = (h.task && n.task?.(h.task)) || (h.job && n.job?.(h.job)) || (h.role === 'orchestrator' ? 'Orchestrator' : 'A helper')
  return { label, words: holderWords(h, n, ownProject) }
}

const stepWord = (rev: string): string => {
  const p = parsePos(rev)
  return p && p.step > 0 ? ` (change ${p.rev}, step ${stepLetters(p.step)}: it becomes r${p.rev} when its task is done)` : ''
}

// The mark on a file's row: a lock for a reservation (a hold kept for a task too), a pencil for a change in progress.
export function viewMark(f: ViewFile): { kind: 'reserved' | 'kept' | 'changing'; label: string; rev: string } {
  const by = f.reserved?.by ?? f.changing?.by
  return { kind: f.reserved ? (f.reserved.kept ? 'kept' : 'reserved') : 'changing', label: by?.label ?? '', rev: `r${f.rev}` }
}

// The mark's tooltip: everything, in plain words.
export function viewTip(f: ViewFile): string {
  const lines = [f.path]
  const r = f.reserved
  if (r) {
    lines.push(r.kept
      ? `Kept for ${r.by.words} until ${clockAt(r.until)}: its helper stopped, and only its own task can take it back.`
      : `Reserved by ${r.by.words} since ${clockAt(r.since)}. It keeps it while it works (free by ${clockAt(r.until)} if it goes quiet).`)
    if (r.waiting) lines.push(`${r.waiting} waiting for it.`)
  }
  const c = f.changing
  if (c) {
    const same = r && r.by.label === c.by.label
    const steps = `${c.steps} step${c.steps === 1 ? '' : 's'} so far, the last at ${clockAt(c.at)}`
    lines.push(same ? `Its change r${c.rev.replace(/[a-z]+$/, '')} is in progress: ${steps}.` : `Being changed by ${c.by.words}: change r${c.rev.replace(/[a-z]+$/, '')} in progress, ${steps}.`)
  }
  lines.push(`Revision now: r${f.rev}${stepWord(f.rev)}.`)
  return lines.join('\n')
}

// Which tree rows carry a mark, and how many marked files each folder holds (on the way to them).
export function viewTreeMarks(v: FileDeskView | null | undefined): { files: Map<string, ViewFile>; folders: Map<string, number> } {
  const files = new Map<string, ViewFile>()
  const folders = new Map<string, number>()
  for (const f of v?.files ?? []) {
    if (!f.inside) continue
    files.set(f.path, f)
    const parts = f.path.split('/')
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/')
      folders.set(dir, (folders.get(dir) ?? 0) + 1)
    }
  }
  return { files, folders }
}

// A helper's own copy (C5), in the Files tab's list.
export function copyTip(c: ViewCopy): string {
  return [
    `${c.by.words} works in its own copy of this folder since ${clockAt(c.since)}.`,
    c.state === 'kept' ? `Kept: ${c.why ?? 'its work isn’t in the main version yet'}.` : 'In use: its work joins the main version only through Evani.App’s checks.',
    `Folder: ${c.folder}`,
    `Branch: ${c.branch}`
  ].join('\n')
}

// The files a job holds, on its row (Threads tab).
export interface JobFile {
  path: string // relative to the job's project folder; outside it: its full path
  rev: string
  task: string | null // "J9·T1"
  kept: boolean // a hold kept for its task (its helper stopped)
  until: number
}
export interface JobFiles { files: JobFile[]; more: number }
export function jobFilesText(j: JobFiles): { line: string; tip: string } {
  const name = (p: string) => p.replace(/^.*\//, '')
  const shown = j.files.slice(0, 3).map((f) => `${name(f.path)} (r${f.rev})`)
  const rest = j.files.length - shown.length + j.more
  const line = `Holds ${shown.join(', ')}${rest > 0 ? ` +${rest} more` : ''}`
  const tip = [
    `Files this job has reserved now (no one else can change them meanwhile):`,
    ...j.files.map((f) => `${f.path} · r${f.rev}${f.task ? ` · ${f.task}` : ''}${f.kept ? ` · kept for its task until ${clockAt(f.until)}` : ''}`),
    ...(j.more ? [`… and ${j.more} more`] : [])
  ].join('\n')
  return { line, tip }
}
// The files of the jobs one row shows (a request's row can hold more than one job), together; null when none hold any.
export function filesOfJobs(files: Record<string, JobFiles> | undefined, jobIds: readonly string[]): JobFiles | null {
  if (!files) return null
  const out: JobFiles = { files: [], more: 0 }
  for (const id of new Set(jobIds)) {
    const j = files[id]
    if (!j) continue
    out.files.push(...j.files)
    out.more += j.more
  }
  return out.files.length || out.more ? out : null
}
