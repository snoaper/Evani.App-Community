// Disk clean-up's record of what gets made, the app side (no Electron): what a helper's step made, where that
// belongs, and the note written for it in the project's own record (`<project>/.evani/files.jsonl`, the one
// implementation in scripts/fileRecord.mjs, shared with the check scripts).
//
// Two ways something gets on the record:
//   - Evani.App's own save paths note what they hand out themselves (evaniDirCore.ts evaniFolder, diskScanCore.ts
//     makeTaggedDir; for scripts: scripts/retentionTag.mjs taggedDir, scripts/devWork.mjs devWorkDir);
//   - a helper's steps are read as they finish (noteStep, from the PostToolUse hook in diskClean.ts): a file it
//     wrote, a folder it made, a working copy it added (`git worktree add`), a clone, a build or temp folder it set
//     (CARGO_TARGET_DIR, --target-dir, TEMP). The note says who (the helper's task) and for which job.
// One note is one folder Evani.App hands out or one place a helper wrote in, never every file inside it, so the
// record stays small (it prunes itself). Nothing is noted for the project's own source files, git's, Claude's or
// Evani.App's own records, or anything inside one of the project's working copies (the copy itself is the thing).
// A path outside the project, its working copies, Evani.App's work folder and its data folder is noted in full, as
// what it is (the folder a step made or set, or the file it wrote): that is what the "Saved outside Evani.App's
// folders" list is made from, so each line can be sized exactly and nothing next to it is ever looked at.
//
// Tests: tests/diskRecordPaths.test.mjs (temp folders only).

import fs from 'node:fs'
import nodePath from 'node:path'
import { legacyClassOf, tagOf, PROTECTED_DIRS } from '../shared/diskRetention'
import { EVANI_DIR, evaniPathOf } from '../shared/evaniDir'
import { isProgressPath } from '../shared/progressShots'
import type { FileCategoryId } from '../shared/diskCategories'
import { gitBashPath, shellTouches, shellWords } from './fileActivityCore'
import { forgetMade, madeFor, pruneMade, readMade, recordMade, type MadeEntry, type MadeInput } from '../../scripts/fileRecord.mjs'

export { forgetMade, madeFor, pruneMade, readMade, recordMade }
export type { MadeEntry, MadeInput }

// ---- What a step made ----

export type MadeKind = 'file' | 'dir' | 'worktree' | 'clone' | 'build' | 'temp'

export interface MadeThing {
  raw: string // the path as written
  cwd: string // the folder it is relative to
  kind: MadeKind
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const NOT_A_PATH = /[$*?`{}\[\]<>|]|:\/\/|^-$|^\/dev\/|^nul$/i
const ok = (w: string | undefined): w is string => !!w && !NOT_A_PATH.test(w) && w.length < 400

// A build, temp or cache folder set for a command: `CARGO_TARGET_DIR=E:\x cargo build`, `$env:TEMP = 'E:\x'`.
const BUILD_VARS = /^(CARGO_TARGET_DIR|npm_config_cache|PIP_CACHE_DIR|HF_HOME|TORCH_HOME)$/i
const TEMP_VARS = /^(TEMP|TMP|TMPDIR)$/i
// A flag that names the folder a command builds or writes into.
const DIR_FLAGS: Record<string, MadeKind> = {
  '--target-dir': 'build', '--out-dir': 'dir', '--outdir': 'dir', '--output-dir': 'dir', '--cache-dir': 'build',
  '--user-data-dir': 'dir', '--work-dir': 'dir', '--workdir': 'dir', '--build-dir': 'build', '--data-dir': 'dir'
}
const WORKTREE_VALUE_OPTS = new Set(['-b', '-B', '--reason', '--orphan'])
const CLONE_VALUE_OPTS = new Set(['-b', '--branch', '--depth', '-o', '--origin', '-c', '--config', '--reference', '--separate-git-dir', '--template', '-j', '--jobs', '--filter', '-u', '--upload-pack', '--shallow-since', '--shallow-exclude'])

// What one shell command line makes, best effort: folders it creates, a working copy or clone it adds, build and temp
// folders it sets, and the files it writes (fileActivityCore.ts shellTouches).
export function madeByShell(command: string, flavour: 'bash' | 'powershell', startCwd: string): MadeThing[] {
  const out: MadeThing[] = []
  let cwd = startCwd
  const add = (raw: string | undefined, kind: MadeKind) => {
    if (ok(raw) && raw !== '~' && !raw.startsWith('~')) out.push({ raw, cwd, kind })
  }
  const envKind = (name: string): MadeKind | null => (BUILD_VARS.test(name) ? 'build' : TEMP_VARS.test(name) ? 'temp' : null)
  for (const all of shellWords(command.slice(0, 20_000), flavour)) {
    const words = [...all]
    // `NAME=value` before the command, `export NAME=value`, `$env:NAME = 'value'`, `set NAME=value`.
    for (let i = 0; i < words.length; i++) {
      const eq = /^(?:\$env:)?([A-Za-z_]\w*)=(.+)$/.exec(words[i])
      if (eq && envKind(eq[1])) add(eq[2], envKind(eq[1])!)
      const ps = /^\$env:([A-Za-z_]\w*)$/i.exec(words[i])
      if (ps && words[i + 1] === '=' && envKind(ps[1])) add(words[i + 2], envKind(ps[1])!)
      const flag = /^(--[a-z-]+)(?:=(.+))?$/.exec(words[i])
      if (flag && DIR_FLAGS[flag[1]]) add(flag[2] ?? words[i + 1], DIR_FLAGS[flag[1]])
    }
    while (words.length && (/^[A-Za-z_]\w*=/.test(words[0]) || ['sudo', 'command', 'time', 'exec', 'nohup', 'env', '&', '.'].includes(words[0]))) words.shift()
    if (!words.length) continue
    const name = words[0].replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase()
    const args = words.slice(1)
    if (name === 'cd' || name === 'pushd' || name === 'set-location' || name === 'sl' || name === 'chdir') {
      const target = args.find((a) => !a.startsWith('-'))
      if (ok(target) && target !== '~') cwd = joinCwd(cwd, target)
      continue
    }
    if (name === 'mkdir' || name === 'md') {
      for (const a of args) if (!a.startsWith('-')) add(a, 'dir')
    } else if (name === 'new-item' || name === 'ni') {
      const at = args.findIndex((a) => /^-(path|literalpath)$/i.test(a))
      const isDir = args.some((a, i) => /^-(itemtype|type)$/i.test(a) && /^directory$/i.test(args[i + 1] ?? ''))
      add(at >= 0 ? args[at + 1] : args.find((a) => !a.startsWith('-')), isDir ? 'dir' : 'file')
    } else if (name === 'git') {
      // git [-C <dir>] worktree add [options] <path> [<commit>]; git clone [options] <url> <dir>
      let i = 0
      let at = cwd
      while (i < args.length && args[i].startsWith('-')) {
        if (args[i] === '-C' && ok(args[i + 1])) at = joinCwd(at, args[i + 1])
        i += args[i] === '-C' || args[i] === '-c' ? 2 : 1
      }
      const sub = args[i]?.toLowerCase()
      const rest = args.slice(i + 1)
      if (sub === 'worktree' && rest[0]?.toLowerCase() === 'add') {
        for (let k = 1; k < rest.length; k++) {
          if (WORKTREE_VALUE_OPTS.has(rest[k])) k++
          else if (!rest[k].startsWith('-')) {
            if (ok(rest[k])) out.push({ raw: rest[k], cwd: at, kind: 'worktree' })
            break
          }
        }
      } else if (sub === 'clone') {
        const plain: string[] = []
        for (let k = 0; k < rest.length; k++) {
          if (CLONE_VALUE_OPTS.has(rest[k])) k++
          else if (!rest[k].startsWith('-')) plain.push(rest[k])
        }
        if (plain.length >= 2 && !/:\/\//.test(plain[plain.length - 1])) out.push({ raw: plain[plain.length - 1], cwd: at, kind: 'clone' })
      }
    }
  }
  // The files it writes: redirects, tee, touch, cp/mv destinations, Set-Content, Out-File, Copy-Item.
  for (const t of shellTouches(command, flavour, startCwd)) if (t.kind === 'edit') out.push({ raw: t.raw, cwd: t.cwd, kind: 'file' })
  return out
}

const joinCwd = (cwd: string, target: string): string => {
  const t = gitBashPath(target)
  return nodePath.win32.isAbsolute(t) || t.startsWith('/') ? t : `${cwd.replace(/[\\/]+$/, '')}/${t}`
}

// What one tool call makes (Write, Edit and their kin, Bash, PowerShell); nothing for a step that only reads.
export function madeByStep(toolName: string, input: unknown, cwd: string): MadeThing[] {
  const t = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  switch (toolName) {
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
      return str(t.file_path) ? [{ raw: str(t.file_path), cwd, kind: 'file' }] : []
    case 'NotebookEdit':
      return str(t.notebook_path) ? [{ raw: str(t.notebook_path), cwd, kind: 'file' }] : []
    case 'Bash':
      return madeByShell(str(t.command), 'bash', cwd)
    case 'PowerShell':
      return madeByShell(str(t.command), 'powershell', cwd)
    default:
      return []
  }
}

// ---- Where it belongs ----

export interface NoteContext {
  root: string // the project folder
  worktrees?: readonly string[] // the working copies git lists for it
  workBase?: string | null // Evani.App's own work folder (every checkout's is under it)
  dataDir?: string | null // the app's data folder
  tmpDir?: string | null // the system temp folder
  home?: string | null
  windows?: boolean // Windows-style paths (default: this system's)
}

export interface Note {
  path: string // the full path of what is noted (the folder handed out, or the place written in)
  category: FileCategoryId
  purpose: string
  outside?: boolean // not in the project, its working copies, the work folder or the data folder
  // Outside only: the same command makes it again (a build or temp folder it set); a folder, a file, a render, a
  // download or a clone can't be made again by itself.
  again?: boolean
}

const PURPOSE: Record<MadeKind, string> = { file: 'files a helper wrote', dir: 'a folder a helper made', worktree: 'a helper’s working copy', clone: 'a clone a helper made', build: 'build output', temp: 'temp files' }

// The note for one thing a step made, or null when nothing is noted for it (source files, git's and Claude's own,
// the project's records, anything inside a working copy or the data folder).
export function noteFor(thing: MadeThing, ctx: NoteContext): Note | null {
  const windows = ctx.windows ?? process.platform === 'win32'
  const P = windows ? nodePath.win32 : nodePath.posix
  const fix = (s: string): string => (windows ? gitBashPath(s) : s)
  const fold = (s: string): string => (windows ? s.toLowerCase() : s)
  if (!thing.raw || /^~/.test(thing.raw)) return null
  const abs = P.resolve(fix(ctx.root), fix(thing.cwd || ctx.root), fix(thing.raw))
  const relTo = (parent: string | null | undefined): string | null => {
    if (!parent) return null
    const rel = P.relative(fold(P.resolve(fix(parent))), fold(abs))
    if (rel.startsWith('..') || P.isAbsolute(rel)) return null
    // The parts as written (their own case), not the folded ones.
    return P.relative(P.resolve(fix(parent)), abs).split(P.sep).join('/')
  }
  const under = (parent: string, ...parts: string[]): string => P.join(P.resolve(fix(parent)), ...parts)
  const purpose = PURPOSE[thing.kind]

  // A working copy is noted wherever it is added: git lists it for the project, which is what makes it the project's.
  if (thing.kind === 'worktree') return relTo(ctx.root) === '' ? null : { path: abs, category: 'worktree', purpose }
  // Inside one of its working copies: nothing (the copy itself is the thing).
  for (const w of ctx.worktrees ?? []) if (relTo(w) !== null) return null

  const rel = relTo(ctx.root)
  if (rel !== null) {
    if (!rel) return null // the project folder itself
    // Keep an exact build record alongside the containing job's scratch
    // note. Other files in that folder are never rebuildable by association.
    if (thing.kind === 'build' && (/^\.evani\/worktrees\/target-col\d+(?:-[a-z0-9_]+)*$/i.test(rel)
        || /^\.evani\/tmp\/[^/]+\/(?:target(?:-[\w-]+)?|check-target)$/i.test(rel)
        || /^target(?:-[a-z0-9_-]+)?$/i.test(rel))) {
      return { path: abs, category: 'build-cache', purpose, again: true }
    }
    const parts = rel.split('/')
    const low = parts.map((p) => p.toLowerCase())
    // `.evani/tmp/<name>` and `.evani/shots/<name>` (a file straight under them is its own item).
    const ev = evaniPathOf(parts)
    if (ev) {
      const depth = isProgressPath(rel) ? 4 : 3
      const top = parts.slice(0, Math.min(parts.length, depth))
      return { path: under(ctx.root, ...top), category: ev.kind === 'tmp' ? 'scratch' : isProgressPath(rel) ? 'progress-shot' : 'screenshot', purpose }
    }
    if (low[0] === EVANI_DIR) return null // the rest of .evani: results and records, never cleaned
    // A tagged folder: `.evani-build-<label>/<version>`, `.evani-keep-<label>`, the older `.evani-tmp-*` / `.evani-shot-*`.
    const tagAt = parts.findIndex((p) => tagOf(p))
    if (tagAt >= 0 && !low.slice(0, tagAt).some((p) => PROTECTED_DIRS.has(p))) {
      const cls = tagOf(parts[tagAt])!
      if (cls === 'keep') return { path: under(ctx.root, ...parts.slice(0, tagAt + 1)), category: 'kept', purpose }
      const top = parts.slice(0, Math.min(parts.length, tagAt + 2))
      return { path: under(ctx.root, ...top), category: cls === 'build' ? 'build' : cls === 'shot' ? 'screenshot' : 'scratch', purpose }
    }
    if (low.some((p) => PROTECTED_DIRS.has(p))) return null // git's, Claude's, Evani.App's own, packages
    // A leftover of a known kind by its name (`.tmp-x/`, `x.log`, a loose screenshot): temp files and pictures only.
    for (let i = 0; i < parts.length; i++) {
      const sub = parts.slice(0, i + 1).join('/')
      const cls = legacyClassOf(sub, i < parts.length - 1 || thing.kind !== 'file')
      if (cls === 'tmp' || cls === 'shot') return { path: under(ctx.root, ...parts.slice(0, i + 1)), category: cls === 'tmp' ? 'scratch' : 'screenshot', purpose }
      if (cls) return null // caches and installers keep their own rules; nothing is noted
    }
    return null // the project's own files
  }

  // The app's data folder: its own records and caches, each with its own keeper.
  if (relTo(ctx.dataDir) !== null) return null

  // Evani.App's work folder: `<checkout>/<name>` (a build or test copy) or `test-tmp/<run>`.
  const work = relTo(ctx.workBase)
  if (work !== null) {
    const parts = work.split('/').filter(Boolean)
    if (parts.length < 2) return null
    const top = under(ctx.workBase!, parts[0], parts[1])
    return { path: top, category: parts[0].toLowerCase() === 'test-tmp' ? 'test-scratch' : 'dev-work', purpose }
  }

  // Anywhere else: outside Evani.App's folders ("External Project Files": src/main/diskExternalCore.ts). What the
  // same command makes again (a build or temp folder it set) is told from what it can't (shared/diskCategories.ts).
  const again = thing.kind === 'build' || thing.kind === 'temp'
  return { path: outsidePlace(abs, ctx, P), category: again ? 'external-temp' : 'external-result', purpose, outside: true, ...(again ? { again: true } : {}) }
}

// What is noted for a path outside Evani.App's folders: the thing itself (the folder a step made or set, the file
// it wrote), so the list says exactly what was saved there and its size is that thing's alone. In the system temp
// folder it is the entry at the top that the path is in (one per tool run), so a run's many files are one line.
export function outsidePlace(abs: string, ctx: Pick<NoteContext, 'tmpDir' | 'home' | 'windows'>, P: typeof nodePath.posix = (ctx.windows ?? process.platform === 'win32') ? nodePath.win32 : nodePath.posix): string {
  const fold = (s: string): string => (P.sep === '\\' ? s.toLowerCase() : s)
  if (!ctx.tmpDir) return abs
  const base = P.resolve(ctx.tmpDir)
  const rel = P.relative(fold(base), fold(abs))
  if (!rel || rel.startsWith('..') || P.isAbsolute(rel)) return abs
  return P.join(base, P.relative(base, abs).split(P.sep)[0])
}

// ---- Noting a helper's step ----

export interface StepInput {
  tool_name?: string
  tool_input?: unknown
  cwd?: string
  agent_id?: string
  session_id?: string
}

// What was looked at before a step ran (stepBefore): every path the step would be noted for, and which of them were
// already there. A path that was looked at and was not there, and is there once the step has finished, was made by
// that step: the proof Disk clean-up needs before it removes anything outside Evani.App's own folders.
export interface StepBefore {
  looked: ReadonlySet<string>
  there: ReadonlySet<string>
}

// Before a step runs: the paths it would be noted for, and which already exist. Never throws (null: not looked at,
// so the step's notes carry no proof).
export function stepBefore(input: StepInput, ctx: NoteContext, o: { exists?: (abs: string) => boolean } = {}): StepBefore | null {
  try {
    const exists = o.exists ?? ((abs: string) => fs.existsSync(abs))
    const looked = new Set<string>()
    const there = new Set<string>()
    for (const thing of madeByStep(str(input.tool_name), input.tool_input, str(input.cwd) || ctx.root)) {
      const note = noteFor(thing, ctx)
      if (!note || looked.has(note.path)) continue
      looked.add(note.path)
      if (exists(note.path)) there.add(note.path)
    }
    return { looked, there }
  } catch {
    return null
  }
}

// Note what a finished step made, in the project's record. `by`: who (the helper's task, or "Orchestrator").
// Only what is really there is noted. `before`: what stepBefore saw before the step ran; a note of something that was
// looked at then and was not there says so (`created`: the step made it). Returns the notes written. Never throws.
export function noteStep(
  input: StepInput,
  ctx: NoteContext,
  by: string,
  o: { exists?: (abs: string) => boolean; env?: Record<string, string | undefined>; now?: () => number; before?: StepBefore | null } = {}
): (Note & { created?: boolean })[] {
  const out: (Note & { created?: boolean })[] = []
  try {
    const exists = o.exists ?? ((abs: string) => fs.existsSync(abs))
    const job = str(input.agent_id) || str(input.session_id)
    const seen = new Set<string>()
    for (const thing of madeByStep(str(input.tool_name), input.tool_input, str(input.cwd) || ctx.root)) {
      const note = noteFor(thing, ctx)
      if (!note || seen.has(note.path) || !exists(note.path)) continue
      seen.add(note.path)
      const created = !!o.before && o.before.looked.has(note.path) && !o.before.there.has(note.path)
      const entry = { path: note.path, category: note.category, by, purpose: note.purpose, ...(job ? { job } : {}), ...(created ? { created: true } : {}), ...(note.again ? { again: true } : {}) }
      if (recordMade(ctx.root, entry, { ...(o.env ? { env: o.env } : {}), ...(o.now ? { now: o.now } : {}) })) out.push({ ...note, ...(created ? { created: true } : {}) })
    }
  } catch {
    // A step that can't be read leaves no note: what it made reads as "unknown origin", the safe way round.
  }
  return out
}

// ---- The two halves of noting a step, as the app wires them (diskClean.ts) ----
//
// A session tells Evani.App about a step twice, on two different lines: before it runs (PreToolUse, which reaches
// activity.ts and its listeners) and when it has finished (PostToolUse, PostToolUseFailure or PermissionDenied, which
// reach addinHooks.ts and ITS listeners, never activity.ts). Until 13 Nov 2026 both halves listened on the first line,
// so the second half never ran and nothing a helper made was ever written down (measured that day: a record of 32
// lines, none by a helper, beside 182 working copies; docs/artefact-lifecycle.md, "5 Whys"). So `before` goes on the
// first line and `after` on the second, and tests/diskRecordWiring.test.mjs keeps them there.
export const MAKING_TOOLS: ReadonlySet<string> = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell'])
export const BEFORES_MAX = 500 // steps whose "what was there before" is kept until they finish

export interface StepProject {
  id: string
  path: string
}

export interface StepNoterDeps {
  ctx: (project: StepProject) => NoteContext
  by: (project: StepProject, input: StepInput) => string // who made it: the helper's task, or "Orchestrator"
  skip?: (project: StepProject) => boolean // projects whose steps are never noted (EVANI AI's own)
  later?: (fn: () => void) => void // after the hook has answered: a step never waits for its note
  env?: Record<string, string | undefined>
  noted?: (project: StepProject, notes: readonly (Note & { created?: boolean })[], input: StepInput) => void
}

export function stepNoter(d: StepNoterDeps) {
  const befores = new Map<string, StepBefore | null>()
  const making = (project: StepProject, input: any): boolean => !!input && MAKING_TOOLS.has(String(input.tool_name ?? '')) && !!project?.path && !d.skip?.(project)
  const callOf = (input: any): string => (typeof input?.tool_use_id === 'string' ? input.tool_use_id : '')
  return {
    // PreToolUse: which of the places the step names are already there.
    before(project: StepProject, input: any): void {
      const call = callOf(input)
      if (!call || !making(project, input)) return
      // (Steps that never finish leave theirs behind: the oldest go first.)
      if (befores.size >= BEFORES_MAX) befores.delete(befores.keys().next().value as string)
      befores.set(call, stepBefore(input, d.ctx(project)))
    },
    // The step is over. A finished one (also one that ended in an error: it may have made things first) is noted;
    // one that was refused never ran, so only what was kept for it is dropped.
    after(project: StepProject, input: any): void {
      const call = callOf(input)
      const before = call ? (befores.get(call) ?? null) : null
      if (call) befores.delete(call)
      const event = String(input?.hook_event_name ?? '')
      if ((event !== 'PostToolUse' && event !== 'PostToolUseFailure') || !making(project, input)) return
      const run = (): void => {
        const notes = noteStep(input, d.ctx(project), d.by(project, input), { before, ...(d.env ? { env: d.env } : {}) })
        if (notes.length) d.noted?.(project, notes, input)
      }
      if (d.later) d.later(run)
      else run()
    },
    waiting: (): number => befores.size
  }
}
