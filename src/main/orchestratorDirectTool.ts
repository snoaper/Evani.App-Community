// Stage 6 T5: the orchestrator's own reads on every engine (docs/refactor/stage6-tools.md 5.1): project_read (a file,
// with offset and limit), project_search (file names and text) and quick_check (a fixed menu of read-only checks: git
// status, log, diff --stat, branch, worktree list, the test files, the npm scripts). Offered to the orchestrator while
// tools.orchestratorDirect is on (orchestrator.ts orchestratorVibedeckTools), so a Claude, Evani Cloud, local or OpenAI
// orchestrator answers "what's the git status" or reads one report itself instead of starting a helper for it.
//
// They only read, so they need no card (allowedVibedeckTools). Every path passes the same private-data check as any read
// (dataGuard.ts), and the keys folder is never read here: a key's value never goes to the orchestrator (KEYS-011). The
// git checks run without a shell, with fixed arguments, at below-normal priority, for 20 s and 8 000 characters at most,
// and never take git's optional locks (a helper's commit is never held up). The rules and limits: orchestratorDirectCore.ts.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { getState } from './store'
import { dataGuardHook } from './dataGuard'
import { keysFolder } from './keyFolderGate'
import {
  QUICK_CHECK_MAX_CHARS, QUICK_CHECK_TIMEOUT_MS, QUICK_GIT, READ_DEFAULT_LINES, READ_MAX_BYTES, READ_MAX_LINES, SEARCH_MAX_FILE_BYTES, SEARCH_MAX_FILES,
  SEARCH_MAX_RESULTS, SEARCH_SKIP_DIRS, SEARCH_TIME_MS, clipOutput, globToRegex, isTestFile, looksBinary, npmScriptsText, quickCheckMenu, quickCheckOf,
  readSlice, searchPattern, type QuickCheckId
} from './orchestratorDirectCore'

export const DIRECT_TOOL_NAMES = { read: 'project_read', search: 'project_search', check: 'quick_check' } as const
export const DIRECT_TOOL_FULL_NAMES = Object.values(DIRECT_TOOL_NAMES).map((n) => `mcp__vibedeck__${n}`)

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
const done = (text: string): ToolResult => ({ content: [{ type: 'text', text }] })
const refused = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true })

const live = (project: Project): Project => getState().projects.find((p) => p.id === project.id) ?? project
const fold = (s: string): string => (process.platform === 'win32' ? s.toLowerCase() : s)
function inside(dir: string, file: string): boolean {
  const rel = path.relative(fold(path.resolve(dir)), fold(path.resolve(file)))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}
const expandHome = (p: string): string => (p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? path.join(os.homedir(), p.slice(1)) : p)
const resolveIn = (project: Project, p: string): string => path.resolve(project.path, expandHome(String(p ?? '').trim()))
const shown = (project: Project, full: string): string => (inside(project.path, full) ? path.relative(project.path, full).replace(/\\/g, '/') || '.' : full)

/**
 * The same checks as any read: Evani.App's private data, and never the keys folder for the orchestrator. null: fine.
 * `search`: a folder a search starts from (refused when the keys folder lies inside it too); `dir`: a folder a search walks into.
 */
function readRefusal(project: Project, full: string, search: false | 'root' | 'dir' = false): string | null {
  const answer = dataGuardHook(project.id, { hook_event_name: 'PreToolUse', tool_name: search ? 'Grep' : 'Read', tool_input: search ? { path: full, pattern: 'x' } : { file_path: full }, cwd: project.path }, project.path) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }
  if (answer?.hookSpecificOutput?.permissionDecision === 'deny') return answer.hookSpecificOutput.permissionDecisionReason ?? 'Evani.App refused this read.'
  let keys = ''
  try { keys = keysFolder() } catch { keys = '' }
  if (keys && (inside(keys, full) || (search === 'root' && inside(full, keys)))) return 'That is the keys folder: a key’s value never goes to the orchestrator. Use key_list to see which keys exist and key_get to give one to the project.'
  return null
}

// ---- project_read ----

async function projectRead(project: Project, a: { path: string; offset?: number; limit?: number }): Promise<ToolResult> {
  const p = live(project)
  const full = resolveIn(p, a.path)
  const why = readRefusal(p, full)
  if (why) return refused(why)
  let st: fs.Stats
  try {
    st = await fs.promises.stat(full)
  } catch {
    return refused(`There’s no file at ${shown(p, full)}. project_search finds files by name.`)
  }
  if (st.isDirectory()) {
    const entries = (await fs.promises.readdir(full, { withFileTypes: true })).sort((x, y) => Number(y.isDirectory()) - Number(x.isDirectory()) || x.name.localeCompare(y.name))
    const lines = entries.slice(0, 500).map((e) => `${e.name}${e.isDirectory() ? '/' : ''}`)
    return done(`${shown(p, full)} is a folder with ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}${entries.length > 500 ? ' (the first 500)' : ''}:\n${lines.join('\n')}`)
  }
  if (st.size > READ_MAX_BYTES) return refused(`${shown(p, full)} is ${Math.round(st.size / 1024 / 1024)} MB, too big to read here. Search it with project_search, or have a helper look at it.`)
  const buf = await fs.promises.readFile(full)
  if (looksBinary(buf)) return refused(`${shown(p, full)} is a binary file (${buf.length.toLocaleString('en-GB')} bytes); it isn’t shown as text.`)
  const s = readSlice(buf.toString('utf8'), a.offset ?? 1, a.limit ?? READ_DEFAULT_LINES)
  if (s.total === 0) return done(`${shown(p, full)} is empty.`)
  if (s.from > s.total) return done(`${shown(p, full)} has ${s.total} lines; offset ${s.from} is past its end.`)
  return done(`${shown(p, full)}: lines ${s.from}–${s.to} of ${s.total}${s.more ? ` (more: offset ${s.to + 1})` : ''}\n${s.text}`)
}

// ---- project_search ----

interface Walked { rel: string; full: string }
/** The files under a folder, skipping bulk folders and private places; stops at the file and time caps. */
async function walk(p: Project, root: string, stop: () => boolean): Promise<{ files: Walked[]; cut: boolean }> {
  const files: Walked[] = []
  const queue = [root]
  let cut = false
  let n = 0
  while (queue.length) {
    if (stop() || files.length >= SEARCH_MAX_FILES) { cut = true; break }
    const dir = queue.shift()!
    let entries: fs.Dirent[]
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (SEARCH_SKIP_DIRS.has(e.name) || readRefusal(p, full, 'dir')) continue
        queue.push(full)
      } else if (e.isFile()) {
        files.push({ rel: path.relative(root, full).replace(/\\/g, '/'), full })
        if (files.length >= SEARCH_MAX_FILES) break
      }
    }
    // Let the app breathe on a big folder.
    if (++n % 50 === 0) await new Promise((r) => setImmediate(r))
  }
  return { files, cut }
}

async function projectSearch(project: Project, a: { pattern?: string; glob?: string; path?: string; regex?: boolean; max?: number }): Promise<ToolResult> {
  const p = live(project)
  if (!a.pattern && !a.glob) return refused('Give a pattern (text to find inside files), a glob (file names, e.g. "**/*.test.mjs" or "PROGRESS.md"), or both.')
  const root = a.path ? resolveIn(p, a.path) : p.path
  const why = readRefusal(p, root, 'root')
  if (why) return refused(why)
  try {
    if (!(await fs.promises.stat(root)).isDirectory()) return refused(`${shown(p, root)} isn’t a folder. To read one file, use project_read.`)
  } catch {
    return refused(`There’s no folder at ${shown(p, root)}.`)
  }
  const text = a.pattern ? searchPattern(a.pattern, !!a.regex) : null
  if (a.pattern && !text) return refused(`That pattern isn’t a valid regular expression. Leave regex off to search for the words as written.`)
  const names = a.glob ? globToRegex(a.glob) : null
  const max = Math.min(SEARCH_MAX_RESULTS, Math.max(1, Math.floor(a.max ?? 50)))
  const started = Date.now()
  const stop = () => Date.now() - started > SEARCH_TIME_MS
  const { files, cut } = await walk(p, root, stop)
  const out: string[] = []
  let more = false
  let skipped = 0
  for (const f of files) {
    if (names && !names.test(f.rel)) continue
    if (!text) {
      if (out.length >= max) { more = true; break }
      out.push(f.rel)
      continue
    }
    if (stop()) { more = true; break }
    let buf: Buffer
    try {
      const st = await fs.promises.stat(f.full)
      if (st.size > SEARCH_MAX_FILE_BYTES) { skipped++; continue }
      buf = await fs.promises.readFile(f.full)
    } catch { continue }
    if (looksBinary(buf)) continue
    const lines = buf.toString('utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (!text.test(lines[i])) continue
      if (out.length >= max) { more = true; break }
      const line = lines[i].trim()
      out.push(`${f.rel}:${i + 1}: ${line.length > 200 ? `${line.slice(0, 199)}…` : line}`)
    }
    if (more) break
  }
  const where = shown(p, root)
  const what = [a.pattern ? `“${a.pattern}”` : '', a.glob ? `files named ${a.glob}` : ''].filter(Boolean).join(' in ')
  const notes = [more ? `the first ${max} shown (give max, a narrower glob or a folder for others)` : '', cut ? `stopped after ${files.length.toLocaleString('en-GB')} files or ${SEARCH_TIME_MS / 1000} s` : '', skipped ? `${skipped} file${skipped === 1 ? '' : 's'} over 1 MB not searched` : ''].filter(Boolean)
  if (!out.length) return done(`No match for ${what} under ${where}${notes.length ? ` (${notes.join('; ')})` : ''}.`)
  return done(`${out.length} match${out.length === 1 ? '' : 'es'} for ${what} under ${where}${notes.length ? ` (${notes.join('; ')})` : ''}:\n${out.join('\n')}`)
}

// ---- quick_check ----

// A plain project folder often has no repository. Don't launch Git just to
// discover that. Respect nested projects, worktrees, bare repos, symlinks
// and explicit Git environments. Any uncertainty leaves the answer to Git.
async function outsideGitTree(cwd: string): Promise<boolean> {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || /^[/\\]{2}/.test(cwd)) return false
  let dir = await fs.promises.realpath(cwd).catch(() => '')
  for (let depth = 0; dir && depth < 32; depth++) {
    for (const name of ['.git', 'HEAD']) {
      try {
        await fs.promises.lstat(path.join(dir, name))
        return false
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
      }
    }
    const parent = path.dirname(dir)
    if (parent === dir) return true
    dir = parent
  }
  return false
}

/** git with fixed arguments in the project folder: no shell, below-normal priority, no optional locks, bounded. */
function git(cwd: string, args: readonly string[]): Promise<{ ok: boolean; text: string; code?: number | string }> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof execFile> | null = null
    try {
      child = execFile('git', [...args], { cwd, timeout: QUICK_CHECK_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat' } }, (err, stdout, stderr) => {
        const out = `${String(stdout ?? '')}${stderr ? `${stdout ? '\n' : ''}${String(stderr)}` : ''}`.trim()
        if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') return resolve({ ok: false, text: 'git isn’t available on this computer.' })
        if (err && (err as { killed?: boolean }).killed) return resolve({ ok: false, text: `It took over ${QUICK_CHECK_TIMEOUT_MS / 1000} s and was stopped; have a helper run it.` })
        resolve({ ok: true, text: out, ...(err ? { code: (err as { code?: number | string }).code } : {}) })
      })
      if (child.pid) try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL) } catch { /* it still runs */ }
    } catch (e) {
      resolve({ ok: false, text: `git couldn’t start: ${(e as Error).message}` })
    }
  })
}

async function quickCheck(project: Project, a: { check: string }): Promise<ToolResult> {
  const p = live(project)
  const check: QuickCheckId | null = quickCheckOf(a.check)
  if (!check) return refused(`quick_check runs only its menu: ${quickCheckMenu()}. Anything else goes to a helper.`)
  if (check === 'npm scripts') {
    try {
      return done(`npm scripts in ${path.join(p.path, 'package.json')}:\n${clipOutput(npmScriptsText(await fs.promises.readFile(path.join(p.path, 'package.json'), 'utf8')))}`)
    } catch {
      return done('This project has no package.json.')
    }
  }
  if (check === 'test files') {
    const started = Date.now()
    const { files, cut } = await walk(p, p.path, () => Date.now() - started > SEARCH_TIME_MS)
    const tests = files.map((f) => f.rel).filter(isTestFile).sort()
    if (!tests.length) return done(`No test files found in ${p.path}${cut ? ' (the search stopped early)' : ''}.`)
    return done(`${tests.length} test file${tests.length === 1 ? '' : 's'} in ${p.path}${cut ? ' (the search stopped early)' : ''}:\n${clipOutput(tests.join('\n'))}`)
  }
  if (await outsideGitTree(p.path)) return done(`${check} in ${p.path}: not a Git repository.`)
  const r = await git(p.path, QUICK_GIT[check])
  if (!r.ok) return refused(`${check}: ${r.text}`)
  const body = r.text ? clipOutput(r.text, QUICK_CHECK_MAX_CHARS) : '(nothing to show)'
  return done(`${check} in ${p.path}${r.code !== undefined ? ` (git ended with code ${r.code})` : ''}:\n${body}`)
}

// ---- The definitions ----

export const PROJECT_READ_DESCRIPTION =
  'Read a file yourself (the orchestrator’s own reads, on every engine): a path relative to the project folder, or a full path (a report in another copy of the project, your memory folder). Numbered lines; offset (1-based line) and limit (lines, default 400, at most 2000) for long files. A folder lists its entries. ' +
  'Evani.App’s private data and the keys folder are never read (key_list and key_get are for keys). This tool only reads.'
export const PROJECT_SEARCH_DESCRIPTION =
  'Search the project yourself (the orchestrator’s own search, on every engine): file names with glob (e.g. "**/*.test.mjs", "PROGRESS.md") and/or text inside files with pattern (the words as written, case-insensitive; regex: true for a regular expression). path: another folder to search (default the project folder). ' +
  'Bulk folders (node_modules, .git, build output, .evani) are skipped; at most 100 results (max), 20 000 files and a few seconds. It only reads.'
export const QUICK_CHECK_DESCRIPTION =
  `A quick read-only check you run yourself, from a fixed menu: ${quickCheckMenu()}. In the project folder, without a shell, at most 20 s and 8 000 characters. For other commands follow the current request’s route.`

export const directShapes = {
  read: {
    path: z.string().min(1).max(1000).describe('The file (or folder) to read: relative to the project folder, or a full path'),
    offset: z.number().int().min(1).optional().describe('The first line to show (1-based); default 1'),
    limit: z.number().int().min(1).max(READ_MAX_LINES).optional().describe(`How many lines to show; default ${READ_DEFAULT_LINES}`)
  },
  search: {
    pattern: z.string().min(1).max(500).optional().describe('Text to find inside files (case-insensitive)'),
    glob: z.string().min(1).max(300).optional().describe('File names to match, e.g. "**/*.ts" or "PROGRESS.md"'),
    path: z.string().min(1).max(1000).optional().describe('The folder to search; default the project folder'),
    regex: z.boolean().optional().describe('pattern is a regular expression'),
    max: z.number().int().min(1).max(SEARCH_MAX_RESULTS).optional().describe('How many results at most (default 50)')
  },
  check: {
    check: z.string().min(1).max(40).describe(`One of: ${quickCheckMenu()}`)
  }
}

const guarded = <A>(fn: (a: A) => Promise<ToolResult>) => async (a: A): Promise<ToolResult> => {
  try {
    return await fn(a)
  } catch (e) {
    return refused(`It couldn’t be done: ${(e as Error).message}`)
  }
}

/** The three reads, bound to the calling project. */
export function orchestratorDirectTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(DIRECT_TOOL_NAMES.read, PROJECT_READ_DESCRIPTION, directShapes.read, guarded((a) => projectRead(project, a))),
    tool(DIRECT_TOOL_NAMES.search, PROJECT_SEARCH_DESCRIPTION, directShapes.search, guarded((a) => projectSearch(project, a))),
    tool(DIRECT_TOOL_NAMES.check, QUICK_CHECK_DESCRIPTION, directShapes.check, guarded((a) => quickCheck(project, a)))
  ]
}
