// The shared file record's three look-ups (Stage 5b C1, docs/refactor/stage5b-file-coordination.md 4.4, 4.5; spec
// FILES-012, FILES-015, FILES-017): files_status, files_changes and files_diff, the same names, inputs and results on
// every engine (they are on the one tool list, classed "files") for helpers and orchestrators alike.
//
//   files_status   where a file is (revision, step), its newest change, how many changes since your last read, your
//                  last read; with changes_since, the change sets since one (or since your last note).
//   files_changes  a file's change register: every entry between two positions (default: from the version you
//                  read), oldest first, 50 a page; the steps of a change still in progress; older ones from git.
//   files_diff     the diff of one change (rev 9: r8 → r9), one step (rev "9b") or between two positions, capped.
//
// None of them is a read (FILES-002: asking never counts as reading, so a later edit still meets the read check) and
// none moves the agent's notes on (its cursor); none ever sends a file's text except the diff that was asked for.
// Who is asking comes from the transport (the step hook's agent id, or the Codex run's id), never from the arguments
// (TOOLS-032). Offered only while files.notices is "on" (fileDesk.ts sets the desk); with it off or shadow, today's
// tool lists are exactly as they were.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import path from 'node:path'
import { CHANGES_PAGE, FILE_NOTE_MAX, RESERVE_MAX, RESERVE_WAIT_MS, SUBMIT_TEXT_MAX, clockAt, entryWords, holderWords, parsePos, patternTest, posLabel, refusalWords, whoWords, type ChangeEntry, type Numbers, type Position, type StepEntry, type Who } from '../shared/fileDesk'
import type { FileDesk } from './fileDeskCore'
import { createCallerMap, type HookInput } from './planCore'
import { CODEX_RUN_META } from './deviceMcpHttpCore'

export const FILE_DESK_TOOL_NAMES = { status: 'files_status', changes: 'files_changes', diff: 'files_diff', reserve: 'files_reserve', release: 'files_release', submit: 'files_submit', update: 'files_update' } as const
export const FILE_DESK_TOOL_FULL_NAMES = Object.values(FILE_DESK_TOOL_NAMES).map((n) => `mcp__vibedeck__${n}`)

export interface FileToolsDesk {
  offered: () => boolean // files.notices is "on" (and the record runs)
  reserveOffered?: () => boolean // files.reserve is "on" (C2: files_reserve and files_release)
  acceptOffered?: () => boolean // files.accept is "on" (C4: files_submit)
  copiesOffered?: () => boolean // files.copies is "on" (C5: files_update; files_submit defaults to the helper's own copy)
  desk: () => FileDesk | null
  who: (projectId: string, agentId: string, engine?: string) => Who
  homes: (project: { id: string; path: string }) => string[]
  numbers?: (projectId: string) => Numbers
  liveRun?: (projectId: string, runId: string) => boolean
}
let desk: FileToolsDesk | null = null
export const setFileToolsDesk = (d: FileToolsDesk | null): void => { desk = d }

// The calling agent of a Claude Code step (the PreToolUse hook notes tool_use_id → agent: orchestrator.ts).
const callers = createCallerMap(400, FILE_DESK_TOOL_FULL_NAMES, true)
export function noteFileToolCaller(projectId: string, input: HookInput): void {
  callers.note(projectId, input)
}
function callerOf(projectId: string, extra: unknown): { agentId: string; engine?: string } {
  const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta
  const run = meta?.[CODEX_RUN_META]
  if (typeof run === 'string' && run && (desk?.liveRun?.(projectId, run) ?? true)) return { agentId: run, engine: 'codex' }
  const id = typeof meta?.['claudecode/toolUseId'] === 'string' ? (meta['claudecode/toolUseId'] as string) : undefined
  return { agentId: callers.who(projectId, id, undefined) }
}

const POS = z.union([z.number().int().min(0), z.string().min(1).max(40)])
const posOf = (v: unknown): Position | null => (typeof v === 'number' ? { rev: v, step: 0 } : typeof v === 'string' ? parsePos(v) : null)
const iso = (t: number | null | undefined) => (t ? new Date(t).toISOString() : null)
const text = (v: unknown) => ({ content: [{ type: 'text' as const, text: typeof v === 'string' ? v : JSON.stringify(v) }] })
const refuse = (why: string) => ({ content: [{ type: 'text' as const, text: why }], isError: true })

// One register entry as the tools give it: every field, never a file's text.
function entryOut(e: ChangeEntry & { stepList?: StepEntry[] }, n: Numbers) {
  return {
    rev: e.rev, state: e.state, words: entryWords(e, n), who: whoWords(e, n), role: e.role, engine: e.engine, job: (e.job && n.job?.(e.job)) || e.job, task: (e.task && n.task?.(e.task)) || e.task,
    taskTitle: e.taskTitle, project: e.project, agents: e.agents, outsideEdit: e.outside, author: e.author, changeSets: e.changeSets, commits: e.commits, landedIn: e.landedIn,
    steps: e.steps, summary: e.summary, interfaces: e.interfaces, ...(e.interfacesMore ? { interfacesMore: e.interfacesMore } : {}), withFiles: e.withFiles,
    firstAt: iso(e.firstAt), lastAt: iso(e.lastAt), closedAt: iso(e.closedAt), ...(e.placeholder ? { placeholder: true } : {}),
    ...(e.stepList ? { stepList: e.stepList.map((s) => ({ step: posLabel({ rev: s.rev, step: s.step }), kind: s.kind, agent: s.agent, role: s.role, engine: s.engine, changeSet: s.changeSet, commit: s.commit, landedIn: s.landedIn, summary: s.summary, interfaces: s.interfaces, at: iso(s.at) })) } : {})
  }
}

interface Ctx { d: FileToolsDesk; fd: FileDesk; who: Who; n: Numbers }
function ctx(project: Project, extra: unknown): Ctx | string {
  const d = desk
  if (!d || !d.offered()) return 'The shared file record is switched off right now, so this look-up is not available.'
  const fd = d.desk()
  if (!fd) return 'The shared file record is not available right now (it could not be opened); carry on without it.'
  const c = callerOf(project.id, extra)
  return { d, fd, who: d.who(project.id, c.agentId, c.engine), n: d.numbers?.(project.id) ?? {} }
}

export function fileDeskTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [...lookups(project), ...reserveTools(project), ...submitTools(project), ...updateTools(project)]
}

// ---- C5: files_update (design 6.3), offered while files.copies is "on" ----

const UPDATE_HELP = "Bring your own copy of this project (the one Evani.App made for your task) up to date with the main version: git merges the main version into your copy's branch. A clean merge moves your copy's base forward; if something clashes, your copy is left mid-merge with the clashing files listed, for you to resolve there and commit (Evani.App never resolves a clash itself), or call this with abort: true to undo the merge. Commit your own work in the copy first. Nothing in the main version changes."

function updateTools(project: Project): SdkMcpToolDefinition<any>[] {
  if (!desk?.copiesOffered?.()) return []
  return [
    tool(FILE_DESK_TOOL_NAMES.update, UPDATE_HELP,
      { abort: z.boolean().optional().describe('Undo a merge files_update left in your copy (a clash you would rather not resolve now)') },
      async (args, extra) => {
        const d = desk
        if (!d || !d.copiesOffered?.()) return outcome('refused', { code: 'off', text: 'Copies are switched off right now: bring your work up to date as you would without them.' })
        const fd = d.desk()
        if (!fd) return outcome('refused', { code: 'unavailable', text: 'The shared file record is not available right now; carry on without it.' })
        const c = callerOf(project.id, extra)
        const who = d.who(project.id, c.agentId, c.engine)
        const r = await fd.copies.update(who, { abort: !!args.abort })
        const status = r.status === 'updated' || r.status === 'current' || r.status === 'aborted' ? 'done' : 'refused'
        return outcome(status, { code: r.status, text: r.text, ...(r.files?.length ? { files: r.files } : {}), ...(r.base ? { base: r.base } : {}), ...(r.folder ? { copy: r.folder } : {}) })
      })
  ]
}

// ---- C4: files_submit (design 7.1), offered while files.accept is "on" ----

function actx(project: Project, extra: unknown): Ctx | string {
  const d = desk
  if (!d || !d.acceptOffered?.()) return 'Submissions are switched off right now: join your work as you would without them.'
  const fd = d.desk()
  if (!fd) return 'The shared file record is not available right now (it could not be opened); join your work as you would without it.'
  const c = callerOf(project.id, extra)
  return { d, fd, who: d.who(project.id, c.agentId, c.engine), n: d.numbers?.(project.id) ?? {} }
}

const SUBMIT_HELP = "Ask for the work in your own copy of this project (a git worktree) to join the main version, as one change: all its files together, or none. Name your copy (copy: its folder) or its branch or commit (head); only committed work joins. Say what it changes (summary) and what else it affects (effects); list files your change relies on but did not change (relies_on, with the version you read and the names you use), and a line per file if you like (file_notes). Evani.App works out the changed files from git, then checks: your reservations (a file reserved by nobody is reserved for you now; one held by someone else is refused with who has it, and one whose reservation ended while you were away is late: read it again first); that no file you changed moved on in the main version since your copy's base (else every change since is listed: bring your copy up to date, reconcile, submit again); that nothing you rely on changed since the version you relied on (else it comes back for a look with every change since: submit again with reviewed: [\"api.ts@5\"]); then git combines it. Sending the same submission again never applies it twice. A busy main folder is a wait: it carries on by itself."

function submitTools(project: Project): SdkMcpToolDefinition<any>[] {
  if (!desk?.acceptOffered?.()) return []
  return [
    tool(FILE_DESK_TOOL_NAMES.submit, SUBMIT_HELP,
      {
        copy: z.string().min(1).max(1000).optional().describe('The folder of your own copy (a git worktree of this project); its committed HEAD joins. Default: the copy Evani.App made for your task'),
        head: z.string().min(1).max(200).optional().describe('Or a branch or commit of this repository to join'),
        summary: z.string().min(1).max(SUBMIT_TEXT_MAX * 2).describe('What the change does, in one line (kept to 200 characters)'),
        effects: z.string().max(SUBMIT_TEXT_MAX * 2).optional().describe('What other parts it affects ("getUser() returns null for guests"), in one line'),
        relies_on: z.array(z.object({
          path: z.string().min(1).max(1000),
          rev: POS.optional().describe("The version you relied on (default: the one you read, else your copy's base)"),
          interfaces: z.array(z.string().min(1).max(120)).max(20).optional().describe('The names in it your change uses')
        })).max(50).optional(),
        file_notes: z.array(z.object({ path: z.string().min(1).max(1000), note: z.string().min(1).max(FILE_NOTE_MAX * 2), interfaces: z.array(z.string().min(1).max(120)).max(8).optional() })).max(200).optional()
          .describe('One line per file for its change register (else the summary and effects)'),
        reviewed: z.array(z.string().min(3).max(1100)).max(50).optional().describe("\"api.ts@5\": you checked a relied-on file's changes up to that version"),
        changed: z.array(z.string().min(1).max(1000)).max(500).optional().describe("Your own list of the files you changed (git's list is what counts)"),
        id: z.string().min(1).max(120).optional().describe("A submission id (default: your task and your copy's commit, so sending the same work again is the same submission)")
      },
      async (args, extra) => {
        const c = actx(project, extra)
        if (typeof c === 'string') return outcome('refused', { code: 'off', text: c })
        const homes = c.d.homes(project)
        const home = await c.fd.locate('.evani-scope-probe', project.path, homes)
        if (!home) return outcome('refused', { code: 'not-git', text: 'Evani.App keeps no record of this project folder yet, so there is no main version to join. Nothing was applied.' })
        // C5: a helper with a copy made by Evani.App submits it unless it names another.
        const own = !args.copy && !args.head && c.who.task ? c.fd.copies.byTask(c.who.task) : null
        const copyRoot = args.copy ? path.resolve(project.path, args.copy) : own ? own.folder : null
        // A path the helper names: inside its copy, or relative to the project folder → the same file in the main version.
        const relOf = async (raw: string): Promise<string | null> => {
          if (copyRoot && path.isAbsolute(raw)) {
            const r = path.relative(copyRoot, raw)
            if (r && !r.startsWith('..') && !path.isAbsolute(r)) return r.split(path.sep).join('/')
          }
          const at = await c.fd.locate(raw, project.path, homes)
          return at && at.scope.id === home.scope.id ? at.rel : null
        }
        const reliesOn: { path: string; pos?: Position | null; interfaces?: string[] }[] = []
        for (const r of args.relies_on ?? []) {
          const rel = await relOf(r.path)
          if (!rel) continue
          const pos = r.rev !== undefined ? posOf(r.rev) : null
          reliesOn.push({ path: rel, ...(pos ? { pos } : {}), ...(r.interfaces?.length ? { interfaces: r.interfaces } : {}) })
        }
        const fileNotes: { path: string; note: string; interfaces?: string[] }[] = []
        for (const f of args.file_notes ?? []) {
          const rel = await relOf(f.path)
          if (rel) fileNotes.push({ path: rel, note: f.note, ...(f.interfaces?.length ? { interfaces: f.interfaces } : {}) })
        }
        const reviewed: { path: string; pos: Position }[] = []
        for (const raw of args.reviewed ?? []) {
          const at = raw.lastIndexOf('@')
          const pos = at > 0 ? parsePos(raw.slice(at + 1)) : null
          const rel = at > 0 ? await relOf(raw.slice(0, at)) : null
          if (rel && pos) reviewed.push({ path: rel, pos })
        }
        const changed: string[] = []
        for (const raw of args.changed ?? []) { const rel = await relOf(raw); if (rel) changed.push(rel) }
        const r = await c.fd.submit({
          who: c.who, scope: home.scope.id, copy: copyRoot, head: args.head ?? null, id: args.id ?? null, summary: args.summary, effects: args.effects ?? null,
          reliesOn, fileNotes, reviewed, changed: args.changed ? changed : null, numbers: c.n, codex: c.who.engine === 'codex', platform: process.platform
        })
        const { status, ...rest } = r
        return outcome(status, { ...rest })
      })
  ]
}

// ---- C2: files_reserve and files_release (design 4.5, 5), offered while files.reserve is "on" ----

function rctx(project: Project, extra: unknown): Ctx | string {
  const d = desk
  if (!d || !d.reserveOffered?.()) return 'Reservations are switched off right now: change files as you would without them.'
  const fd = d.desk()
  if (!fd) return 'The shared file record is not available right now (it could not be opened); carry on without it.'
  const c = callerOf(project.id, extra)
  return { d, fd, who: d.who(project.id, c.agentId, c.engine), n: d.numbers?.(project.id) ?? {} }
}
const outcome = (status: 'done' | 'refused' | 'waiting', o: Record<string, unknown>) => ({ content: [{ type: 'text' as const, text: JSON.stringify({ status, ...o }) }], ...(status === 'refused' ? { isError: true } : {}) })

function reserveTools(project: Project): SdkMcpToolDefinition<any>[] {
  if (!desk?.reserveOffered?.()) return []
  return [
    tool(FILE_DESK_TOOL_NAMES.reserve,
      `Reserve files before you change them (up to ${RESERVE_MAX}, all or nothing; paths relative to your project folder, or full paths, all in one folder). Others can still read a file you reserved, but not change it. You need to have read a file's current version first (a new file needs none); your first edit of a free file you read reserves it by itself, so call this for a set of files that must change together, or to wait for a file. If someone else has one, you're told who (job, task, project) and until when, and you're queued: with wait: true this call waits for it (up to 5 minutes; it becomes yours the moment it's free, all your files at once, and you carry on by yourself); without, you're told at your next step when it's free. A reservation ends when you give it back (files_release), when your task ends, or after 20 minutes without a step from you.`,
      {
        paths: z.array(z.string().min(1).max(1000)).min(1).max(RESERVE_MAX),
        wait: z.boolean().optional().describe('If someone else has one of them: wait for it in this call (a wait, never a failure) instead of being told later')
      },
      async (args, extra) => {
        const c = rctx(project, extra)
        if (typeof c === 'string') return outcome('refused', { code: 'off', text: c })
        const located: { scope: number; rel: string; raw: string }[] = []
        const unknown: string[] = []
        for (const raw of args.paths) {
          const at = await c.fd.locate(raw, project.path, c.d.homes(project))
          if (at) located.push({ scope: at.scope.id, rel: at.rel, raw })
          else unknown.push(raw)
        }
        if (!located.length) return outcome('refused', { code: 'not-tracked', text: `Not files of a folder Evani.App keeps a record of: ${unknown.join(', ')}. Nothing was reserved (you can change them without a reservation).` })
        const scopes = new Set(located.map((l) => l.scope))
        if (scopes.size > 1) return outcome('refused', { code: 'one-folder', text: refusalWords({ why: 'one-folder' }) })
        const scope = located[0].scope
        const rels = located.map((l) => l.rel)
        const done = (granted: { path: string; fence: number }[], had: string[]) => outcome('done', {
          reserved: granted.map((g) => ({ path: g.path, reservation: g.fence })), ...(had.length ? { alreadyYours: had } : {}), ...(unknown.length ? { notTracked: unknown } : {}),
          text: `${[...granted.map((g) => g.path), ...had].join(', ')} ${granted.length + had.length === 1 ? 'is' : 'are'} yours until you give ${granted.length + had.length === 1 ? 'it' : 'them'} back (files_release), your task ends, or 20 minutes pass without a step from you. Others can still read ${granted.length + had.length === 1 ? 'it' : 'them'}.`
        })
        const r = c.fd.reserveFiles(c.who, scope, rels, { wait: !!args.wait })
        if (!r) return outcome('refused', { code: 'unavailable', text: 'The shared file record could not decide right now; change the files as you would without a reservation.' })
        if (r.ok) return done(r.granted, r.had)
        const words = refusalWords(r, c.n, { askerProject: project.id, tools: true })
        const holder = 'holder' in r ? { holder: holderWords(r.holder, c.n, project.id), ...('until' in r ? { until: clockAt(r.until) } : {}), ...('place' in r ? { place: r.place } : {}) } : {}
        if (args.wait && (r.why === 'held' || r.why === 'hold')) {
          const signal = (extra as { signal?: AbortSignal } | undefined)?.signal
          const g = await c.fd.reservations.waitFor(c.who, scope, rels, RESERVE_WAIT_MS, signal)
          if (g) return done(g, [])
          const place = c.fd.reservations.queuePlace(scope, r.path, c.who.agent)
          return outcome('waiting', {
            code: 'file-reserved', path: r.path, ...holder, ...(place ? { place } : {}),
            text: `Still waiting for ${r.path} (${'holder' in r ? holderWords(r.holder, c.n, project.id) : 'its holder'} has it)${place ? `; you are number ${place} in its queue` : ''}. It becomes yours the moment it's free, and you'll be told at your next step. Call files_reserve with wait: true again to keep waiting here, or do something else meanwhile.`,
            instead: ['call files_reserve again with wait: true', 'work on other files and carry on when told']
          })
        }
        return outcome('refused', {
          code: r.why === 'held' || r.why === 'hold' ? 'file-reserved' : r.why, path: 'path' in r ? r.path : null, ...holder, text: words,
          instead: r.why === 'held' || r.why === 'hold' ? ['call files_reserve with wait: true', 'do something else first; you will be told when it is free'] : r.why === 'deadlock' ? ['finish with or give back the file the other task waits for (files_release)'] : ['read the file again, then reserve it']
        })
      }),

    tool(FILE_DESK_TOOL_NAMES.release,
      'Give reservations back once you are done with the files (paths, or all: true for every file you hold in your project folder). The next one waiting for each file gets it, or is told it is free.',
      {
        paths: z.array(z.string().min(1).max(1000)).max(RESERVE_MAX).optional(),
        all: z.boolean().optional()
      },
      async (args, extra) => {
        const c = rctx(project, extra)
        if (typeof c === 'string') return outcome('refused', { code: 'off', text: c })
        if (!args.all && !args.paths?.length) return outcome('refused', { code: 'what', text: 'Name the files (paths), or all: true.' })
        const byScope = new Map<number, string[]>()
        if (args.all) {
          const home = await c.fd.locate('.evani-scope-probe', project.path, c.d.homes(project))
          if (home) byScope.set(home.scope.id, [])
        }
        for (const raw of args.paths ?? []) {
          const at = await c.fd.locate(raw, project.path, c.d.homes(project))
          if (!at) continue
          const list = byScope.get(at.scope.id) ?? []
          list.push(at.rel)
          byScope.set(at.scope.id, list)
        }
        const released: string[] = []
        for (const [scope, rels] of byScope) released.push(...c.fd.releaseFiles(c.who, scope, args.all && !rels.length ? null : rels))
        return outcome('done', { released, text: released.length ? `Given back: ${released.join(', ')}.` : 'You held none of those files.' })
      })
  ]
}

function lookups(project: Project): SdkMcpToolDefinition<any>[] {
  if (!desk?.offered()) return []
  return [
    tool(FILE_DESK_TOOL_NAMES.status,
      "Who is changing a file, and where it is: for each file (paths relative to your project folder, or full paths; or a pattern with * and **), its revision (9, or 9b while a task is still changing it), its newest change (who: job, task, orchestrator or helper, engine, or outside Evani.App; when; summary), how many changes there were since you last read it, and your last read. With changes_since (\"C38\", or \"cursor\" for since your last note), also the change sets since then. It never counts as reading a file and never moves your change notes on.",
      {
        paths: z.array(z.string().min(1).max(1000)).max(50).optional(),
        pattern: z.string().min(1).max(300).optional().describe('A file pattern instead of paths: * within a folder, ** across folders (at most 50 files)'),
        changes_since: z.string().min(1).max(40).optional().describe('List the change sets after this one ("C38"), or "cursor": since your last change note')
      },
      async (args, extra) => {
        const c = ctx(project, extra)
        if (typeof c === 'string') return refuse(c)
        if (!args.paths?.length && !args.pattern && !args.changes_since) return refuse('Name the files (paths), a pattern, or changes_since.')
        const wanted = args.paths ?? []
        const located = new Map<number, { scope: NonNullable<Awaited<ReturnType<FileDesk['locate']>>>['scope']; rels: string[] }>()
        const unknown: string[] = []
        for (const raw of wanted) {
          const at = await c.fd.locate(raw, project.path, c.d.homes(project))
          if (!at) { unknown.push(raw); continue }
          const g = located.get(at.scope.id) ?? { scope: at.scope, rels: [] }
          g.rels.push(at.rel)
          located.set(at.scope.id, g)
        }
        // The project folder's own record: for a pattern, and for changes_since on its own.
        const home = args.pattern || args.changes_since ? await c.fd.locate('.evani-scope-probe', project.path, c.d.homes(project)) : null
        if (home && !located.has(home.scope.id) && !args.pattern) located.set(home.scope.id, { scope: home.scope, rels: [] })
        if (args.pattern) {
          if (home) {
            const test = patternTest(args.pattern)
            const rels = c.fd.files(home.scope.id).filter(test).slice(0, 50)
            const g = located.get(home.scope.id) ?? { scope: home.scope, rels: [] }
            g.rels.push(...rels)
            located.set(home.scope.id, g)
          }
        }
        if (!located.size) return text({ files: [], note: unknown.length ? `Not files of a folder Evani.App keeps a record of: ${unknown.join(', ')}` : 'Evani.App keeps no record of this folder yet (it starts once an agent reads or changes a file here).' })
        const folders = [...located.values()].map((g) => {
          const files = c.fd.statusOf(c.who, g.scope.id, [...new Set(g.rels)]).map((f) => (f.tracked ? { ...f, newest: f.newest ? entryOut(f.newest, c.n) : null } : { path: f.path, tracked: false, note: 'not a file Evani.App keeps a record of (new, ignored or outside the folder)' }))
          let changeSets: unknown
          if (args.changes_since) {
            const since = args.changes_since === 'cursor' ? (c.fd.toldCs(g.scope.id, c.who.agent) ?? 0) : Number(/^C?(\d+)$/i.exec(args.changes_since.trim())?.[1] ?? NaN)
            if (Number.isFinite(since)) {
              const r = c.fd.changeSetsSince(g.scope.id, since)
              changeSets = { since: `C${since}`, sets: r.sets.map((s) => ({ id: s.id, kind: s.kind, by: s.by_agent, role: s.by_role, job: (s.job && c.n.job?.(s.job)) || s.job, task: (s.task && c.n.task?.(s.task)) || s.task, project: s.project, summary: s.summary, files: s.files, commit: s.commit_id, at: iso(s.at) })), ...(r.more ? { more: r.more } : {}) }
            } else changeSets = { note: 'changes_since takes a change set ("C38") or "cursor"' }
          }
          // C2: who has each file reserved, and until when (with files.reserve on).
          const reserving = !!c.d.reserveOffered?.()
          const withHolders = reserving ? files.map((f) => {
            if (!('pos' in f)) return f
            const h = c.fd.reservations.holderOf(g.scope.id, f.path)
            return { ...f, reservedBy: h ? (h.agent === c.who.agent ? 'you' : holderWords(h, c.n, project.id)) : null, ...(h ? { reservedUntil: clockAt(h.until), ...(h.state === 'task-hold' ? { heldForItsTask: true } : {}), ...(h.queue ? { queue: h.queue } : {}) } : {}) }
          }) : files
          return { folder: g.scope.root, branch: g.scope.branch || null, atChangeSet: `C${g.scope.seq}`, files: withHolders, ...(changeSets ? { changeSets } : {}), ...(reserving ? {} : { reservations: 'Reservations are not switched on yet.' }) }
        })
        return text({ folders, ...(unknown.length ? { unknown } : {}), note: 'Nothing here counts as reading a file. files_changes lists every change to one; files_diff shows one.' })
      },
      { annotations: { readOnlyHint: true } }),

    tool(FILE_DESK_TOOL_NAMES.changes,
      'The change register of one file: every change between two versions, oldest first (by default every change since the version you last read; since: 6 for "changes since r6"), each with its revision, who made it (job, task, orchestrator or helper, engine, project; or outside Evani.App with git\'s author), its change sets and commits, when, its summary and the names it affects, the other files the same change touched, and whether it was an outside edit; the steps (9a, 9b …) of a change still in progress (and of a finished one while kept, with steps: true). 50 a page (page: 1 for the next). Older changes come from git history, saying so. Never the file\'s text; never a read; never moves your change notes on.',
      {
        path: z.string().min(1).max(1000),
        since: POS.optional().describe('Every change after this version: 6, "r6" or "9b". Default: the version you last read (else every change kept)'),
        to: POS.optional().describe('Up to this version (default: now)'),
        steps: z.boolean().optional().describe("Also list a finished change's steps while they are kept"),
        page: z.number().int().min(0).max(1000).optional()
      },
      async (args, extra) => {
        const c = ctx(project, extra)
        if (typeof c === 'string') return refuse(c)
        const at = await c.fd.locate(args.path, project.path, c.d.homes(project))
        if (!at) return refuse(`${args.path} is not a file of a folder Evani.App keeps a record of.`)
        const read = c.fd.lastRead(at.scope.id, c.who.agent, at.rel)
        const from = args.since !== undefined ? posOf(args.since) : read ? { rev: read.rev, step: read.step } : { rev: 0, step: 0 }
        const to = args.to !== undefined ? posOf(args.to) : undefined
        if (!from || to === null) return refuse('since and to take a version: 6, "r6" or "9b".')
        const r = await c.fd.changesOf(at.scope.id, at.rel, { from, ...(to ? { to } : {}), steps: !!args.steps, page: args.page ?? 0 })
        const f = c.fd.file(at.scope.id, at.rel)
        return text({
          path: at.rel, folder: at.scope.root, now: f?.pos ?? null, from: posLabel(from), fromWhat: args.since !== undefined ? 'as asked' : read ? 'the version you last read' : 'the start of the register',
          entries: r.entries.map((e) => entryOut(e, c.n)), ...(r.more ? { more: r.more, next: `files_changes ${at.rel} page=${(args.page ?? 0) + 1}`, pageSize: CHANGES_PAGE } : {}),
          ...(r.older ? { older: r.older } : {}),
          note: 'Asking never counts as reading the file and never moves your change notes on. files_diff shows any change: rev 9 (r8 → r9) or rev "9b" (one step).'
        })
      },
      { annotations: { readOnlyHint: true } }),

    tool(FILE_DESK_TOOL_NAMES.diff,
      'The diff of one file: of one change (rev: 9 shows r8 → r9), of one step (rev: "9b"), or between two versions (from, to; by default from the version you last read to now). At most 400 lines ("truncated: N more lines" when longer). It never counts as reading the file and never moves your change notes on.',
      {
        path: z.string().min(1).max(1000),
        rev: POS.optional().describe('One change (9) or one step ("9b")'),
        from: POS.optional().describe('From this version (default: the one you last read)'),
        to: POS.optional().describe('To this version (default: now)')
      },
      async (args, extra) => {
        const c = ctx(project, extra)
        if (typeof c === 'string') return refuse(c)
        const at = await c.fd.locate(args.path, project.path, c.d.homes(project))
        if (!at) return refuse(`${args.path} is not a file of a folder Evani.App keeps a record of.`)
        const rev = args.rev !== undefined ? posOf(args.rev) : undefined
        const read = c.fd.lastRead(at.scope.id, c.who.agent, at.rel)
        const from = args.from !== undefined ? posOf(args.from) : read ? { rev: read.rev, step: read.step } : undefined
        const to = args.to !== undefined ? posOf(args.to) : undefined
        if (rev === null || from === null || to === null) return refuse('rev, from and to take a version: 9, "r9" or "9b".')
        if (!rev && !from) return refuse(`You haven't read ${at.rel}, so there is no "version you read" to start from: give rev (one change) or from.`)
        const r = await c.fd.diffOf(at.scope.id, at.rel, rev ? { rev } : { from: from!, ...(to ? { to } : {}) })
        return text({ path: at.rel, from: r.from, to: r.to, ...(r.note ? { note: r.note } : {}), ...(r.truncated ? { truncated: r.truncated } : {}), diff: r.text })
      },
      { annotations: { readOnlyHint: true } })
  ]
}
