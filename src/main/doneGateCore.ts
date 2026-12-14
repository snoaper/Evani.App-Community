// "Done means checked" (docs/addins-proposal.md, add-in 2), the decision.
//
// When a worker ends its turn (SubagentStop), Evani.App reads its transcript: if
// it changed files and no check has passed since its last change, the stop is
// blocked once with a reason (DONE_GATE_REASON, TEST-02). It never runs
// anything itself: the worker runs the check through its own permissions, so at
// "Ask me for everything" the user is asked as usual.
//
// It never loops and never traps a worker:
//   - when stop_hook_active is set (the stop after a block), or the worker was
//     already blocked since its last change, the stop always goes through and the
//     card says "Not checked: <why>";
//   - a check the user's permissions refused counts as an answer ("I couldn't get
//     permission"): no block;
//   - a check that fails only in files the worker didn't touch is "someone else's
//     files", not a block;
//   - research and read-only workers, and workers that changed no files (or only
//     notes and docs), are never blocked;
//   - nor are workers Evani.App itself is pausing or asking for a handoff note.
//
// Pure: hook inputs and transcript text in, a decision out
// (tests/doneGate.test.mjs feeds it fake transcripts). addinHooks.ts wires it. The reads are testSourceReader (a
// failing test file: does it import what the worker changed?) and outputTail (a background check's output file), and resolveBackground takes another reader.

import fs from 'node:fs'
import path from 'node:path'
import type { RunCheck } from '../shared/doneCheck'
import { backgroundOk, backgroundResults, checkKey, type BackgroundResult } from '../shared/qqAuto'
import { flakyFilesOf } from '../shared/flakyTests'

import { DONE_GATE_REASON } from '../shared/bible/merging' // words: the Evani Bible
export { DONE_GATE_REASON }

// What the block says (the proposal's reason, with what Evani.App saw first).
import { blockReason } from '../shared/bible/merging' // words: the Evani Bible
export { blockReason }

// ---- Reading a worker's transcript ----

export interface ToolEvent {
  id: string
  name: string
  input: Record<string, unknown>
  result?: { error: boolean; text: string } // unset: no result yet
  background?: boolean // sent to the background: no result yet because it hasn't finished, not because it was refused
  // When it started (ms; its transcript line's timestamp, or when the hooks first saw it). The merge gate places the
  // files a merged branch changes among the steps by it (mergeGateCore.ts withBranchChanges): a check counts only if it
  // started after the last of them changed on disk. Unset: not known.
  at?: number
}

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : '')).join('\n')
}

const KEEP_TEXT = 6000 // the end of a result is where failures are summed up

// Every tool call in a transcript (one JSON object per line), with its result.
export function toolEvents(jsonl: string): ToolEvent[] {
  const events: ToolEvent[] = []
  const byId = new Map<string, ToolEvent>()
  for (const line of jsonl.split('\n')) {
    if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) continue
    let e: any
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    const content = e?.message?.content
    if (!Array.isArray(content)) continue
    for (const b of content) {
      if (b?.type === 'tool_use' && typeof b.id === 'string') {
        const ev: ToolEvent = { id: b.id, name: String(b.name ?? ''), input: b.input && typeof b.input === 'object' ? b.input : {} }
        if (SHELL_TOOLS.has(ev.name) && ev.input.run_in_background === true) ev.background = true
        const at = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN
        if (Number.isFinite(at)) ev.at = at
        events.push(ev)
        byId.set(ev.id, ev)
      } else if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string') {
        const ev = byId.get(b.tool_use_id)
        if (!ev) continue
        // A background command's result only says it started: not an answer (an error still is one).
        if (ev.background && b.is_error !== true) continue
        const text = textOf(b.content)
        ev.result = { error: b.is_error === true, text: text.length > KEEP_TEXT ? text.slice(-KEEP_TEXT) : text }
      }
    }
  }
  return events
}

// ---- The same, from the hooks as the worker works ----
// Claude Code writes a worker's transcript in batches, so at SubagentStop the
// file may not have its last steps yet. Every worker's steps also pass through
// Evani.App's hooks in this process, so they are kept here as they happen
// (changes, commands and browser looks only, results clipped): that is what the
// gate reads, with the transcript filling in anything from before a restart.

export interface ToolEventLog {
  hook(input: any): void // PreToolUse, PostToolUse, PostToolUseFailure, PermissionDenied of a worker
  events(agentId: string): ToolEvent[] // in order; a step that never got a result was refused (denied)
  forget(agentId: string): void
}

const responseText = (r: unknown): string => {
  if (typeof r === 'string') return r
  // A tool server's answer (an MCP check tool): its text blocks, whole, so the clip keeps the end where
  // the result is summed up (a JSON cut at 2000 characters lost it).
  if (Array.isArray(r)) return textOf(r)
  if (r && typeof r === 'object' && Array.isArray((r as { content?: unknown }).content)) return textOf((r as { content: unknown[] }).content)
  if (r && typeof r === 'object') {
    const o = r as Record<string, unknown>
    if (typeof o.stdout === 'string' || typeof o.stderr === 'string') return `${o.stdout ?? ''}\n${o.stderr ?? ''}${o.interrupted ? '\n(interrupted)' : ''}`
    try {
      return JSON.stringify(r).slice(0, 2000)
    } catch {
      return ''
    }
  }
  return ''
}

export function createToolLog(maxAgents = 300): ToolEventLog {
  const byAgent = new Map<string, ToolEvent[]>()
  const kept = (name: string) => EDIT_TOOLS.has(name) || SHELL_TOOLS.has(name) || BROWSER_LOOK.test(name) || isCheckTool(name)
  const listOf = (agentId: string) => {
    let list = byAgent.get(agentId)
    if (!list) {
      list = []
      byAgent.set(agentId, list)
      if (byAgent.size > maxAgents) byAgent.delete(byAgent.keys().next().value!)
    }
    return list
  }
  const clipText = (t: string) => (t.length > KEEP_TEXT ? t.slice(-KEEP_TEXT) : t)
  return {
    hook(input) {
      const agentId = input?.agent_id
      const name = String(input?.tool_name ?? '')
      const id = String(input?.tool_use_id ?? '')
      if (!agentId || !id || !kept(name)) return
      const list = listOf(agentId)
      let ev = list.find((e) => e.id === id)
      if (!ev) {
        ev = { id, name, input: input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {}, at: Date.now() }
        list.push(ev)
      }
      const event = input.hook_event_name
      if (event === 'PostToolUse') {
        const r = input.tool_response
        // A command sent to the background hasn't finished: no result yet, and not refused either.
        if ((r && typeof r === 'object' && (r as { backgroundTaskId?: unknown }).backgroundTaskId) || (ev.input.run_in_background === true && SHELL_TOOLS.has(name))) {
          ev.background = true
          return
        }
        ev.result = { error: !!(r && typeof r === 'object' && (r as { interrupted?: unknown }).interrupted), text: clipText(responseText(r)) }
      } else if (event === 'PostToolUseFailure') ev.result = { error: true, text: clipText(String(input.error ?? '')) }
      else if (event === 'PermissionDenied') ev.result = { error: true, text: `Permission to use ${name} has been denied. ${String(input.reason ?? '')}` }
    },
    events(agentId) {
      // A step still without a result when the worker ends its turn never ran: it was refused.
      // (A command sent to the background is still running, not refused.)
      return (byAgent.get(agentId) ?? []).map((e) => (e.result || e.background ? e : { ...e, result: { error: true, text: 'Permission to use this tool has been denied (it never ran).' } }))
    },
    forget(agentId) {
      byAgent.delete(agentId)
    }
  }
}

// The hooks' steps, with any earlier ones only the transcript has (before a restart).
export function mergeEvents(fromTranscript: ToolEvent[], fromHooks: ToolEvent[]): ToolEvent[] {
  const seen = new Set(fromHooks.map((e) => e.id))
  return [...fromTranscript.filter((e) => !seen.has(e.id)), ...fromHooks]
}

// The end of a background run's output file (its last KEEP_TEXT bytes; '' when it can't be read).
// Bounded: a huge log is never read whole.
export function outputTail(file: string | undefined): string {
  if (!file) return ''
  let fd: number | undefined
  try {
    fd = fs.openSync(file, 'r')
    const size = fs.fstatSync(fd).size
    const length = Math.min(size, KEEP_TEXT)
    const buf = Buffer.alloc(length)
    fs.readSync(fd, buf, 0, length, size - length)
    return buf.toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd) } catch { /* already closed */ }
  }
}

// A command sent to the background reports back later, only in the worker's transcript (a
// <task-notification> with its status, exit code and output file: shared/qqAuto.ts
// backgroundResults), never in the hooks. Without this a check that ran in the background stayed
// "pending" for good: the done gate and the delivery check said "its last check ran in the
// background" on every look, and the thread's test or delivery stage never resolved.
// Finished: the step gets its result (passed, or failed with its output). Killed (the worker
// stopped it): no longer pending and not a check. Still running (no notification): unchanged.
export function resolveBackground(events: ToolEvent[], results: ReadonlyMap<string, BackgroundResult>, readOutput: (file: string | undefined) => string = outputTail): ToolEvent[] {
  if (!results.size) return events
  return events.map((e) => {
    if (e.result || !e.background) return e
    const r = results.get(e.id)
    if (!r) return e
    if (r.status === 'killed' || r.status === 'stopped') return { ...e, background: false }
    const output = readOutput(r.outputFile)
    const ok = backgroundOk(r, output, FAIL_RE)
    if (ok === undefined) return e
    // A pass is proven by its real exit code or by its output; a notice with neither (and no readable output file) proves nothing.
    if (ok && r.exitCode === undefined && !output) return e
    const text = output || `Background run ${r.status}${r.exitCode !== undefined ? ` (exit code ${r.exitCode})` : ''}.`
    return { ...e, result: { error: !ok, text: text.length > KEEP_TEXT ? text.slice(-KEEP_TEXT) : text } }
  })
}

// Every tool call in a finished worker's transcript, its background checks resolved from their
// notifications (the delivery checks, threadRepair.ts).
export const transcriptEvents = (jsonl: string, readOutput?: (file: string | undefined) => string): ToolEvent[] =>
  resolveBackground(toolEvents(jsonl), backgroundResults(jsonl), readOutput)

// ---- What counts as a change, and as a check ----

const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const SHELL_TOOLS = new Set(['Bash', 'PowerShell'])
// Notes and docs: changing only these needs no check.
const DOC_FILE = /\.(md|mdx|markdown|txt|rst|adoc)$/i
// Scratch files: Evani.App's own work folders inside a project (`.evani/tmp`, `.evani/shots`, the rest of `.evani/`, and
// the old loose `.evani-tmp-*` / `.evani-shot-*` folders). A throwaway script or capture there is never a code change
// that needs a check after it (2026-10-30, thread abfebf7fa091dbe02: "delivery unconfirmed" because its last write was
// a probe script under .evani/tmp that it then ran, so its passing checks before it no longer counted).
export const SCRATCH_FILE = /(?:^|[\\/])\.evani(?:[\\/]|-tmp[^\\/]*[\\/]|-shot[^\\/]*[\\/])/i

// Tests, type-checkers, linters and builds (borrowed from the add-ins analysis, widened). Cargo's
// project runners count too (`cargo xtask check`, `cargo make test`, `cargo nextest run`, `cargo +nightly
// test`): a project's own documented gate (Evani.Dev's AGENTS.md: "Done means `cargo xtask check` is
// clean") was not a check here, so its passing runs never counted and the shared review refused the
// work for want of a check (the material viewer, 2026-10-23; tests/reviewGateChecks.test.mjs).
export const CHECK_RE =
  /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|tests|typecheck|type-check|lint|check|build|verify|e2e)\b|npx\s+(?:tsc|vitest|jest|eslint|playwright\s+test|electron-vite\s+build|vite\s+build)\b|node\s+--test\b|\btsc\b|\bvitest\b|\bjest\b|\bpytest\b|python3?\s+-m\s+(?:pytest|unittest|mypy)\b|\bgo\s+(?:test|build|vet)\b|\bcargo\s+(?:\+\S+\s+)?(?:(?:xtask|x|make|hack)\s+)?(?:test|tests|check|build|clippy|lint|ci|verify)\b|\bcargo\s+(?:\+\S+\s+)?nextest\b|\bflutter\s+(?:test|analyze|build)\b|\bdart\s+(?:test|analyze)\b|gradlew|\bmvn\s+(?:test|verify|package)\b|\bdotnet\s+(?:test|build)\b|\bmake\s+(?:test|check)\b|\beslint\b|\bruff\b|\bmypy\b|electron-vite\s+build|\bvite\s+build\b|playwright\s+test)/i

// Signs a check failed even when its exit code was hidden (e.g. piped through tail). With the runners
// above counted, so are the ways their failure shows when the exit code is hidden: a status the worker
// echoed itself (`; echo "exit=$?"`, "exit code 2", "exited with code 1") and a gate's own summary
// ("evani check: 2 errors, 1 warning").
export const FAIL_RE =
  /(ℹ fail [1-9]|# fail [1-9]|error TS\d{3,5}|\b[1-9]\d* (failing|failed)\b|Tests? failed|BUILD FAILED|npm ERR!|^FAILED\b|\bFAILURES?\b ?!|Found [1-9]\d* errors?|error: could not compile|\bAssertionError\b|\bexit(?:\s*code)?\s*[=:]\s*[1-9]|\bexit(?:ed with)? code [1-9]|\bcheck: [1-9]\d* errors?\b)/im

// A foreground check cut short before it finished (the worker, the orchestrator or you interrupted it: Claude Code marks
// its result "interrupted") with no failure shown in what it printed: not a check result either way, as a background run
// it stopped itself isn't (resolveBackground). It was counted as a failing check, so a helper whose full suite was cut
// short on the orchestrator's word, after its focused checks passed, read "partly delivered" (2026-10-30, threads
// a14950e35af1d0435 and a2d5d61d59b7b5097). A failure it printed before it was cut short still counts.
export const cutShort = (r: { error: boolean; text: string } | undefined): boolean =>
  !!r?.error && /\(interrupted\)\s*$/.test(r.text) && !FAIL_RE.test(r.text)

// A project's own check tool on a tool server (an MCP tool named like a check: the Evani.Dev engine's
// `mcp__evani-live__evani_check`, "the same as `cargo xtask check`"). Evani.App's own servers are never
// one: their resource_check, thread_check or publish checks check nothing about the work.
const OWN_TOOL_SERVERS = new Set(['vibedeck', 'evani', 'claude-in-chrome', 'claude_browser', 'claude_ai_claude_docs'])
export function isCheckTool(name: string): boolean {
  const parts = String(name ?? '').split('__')
  if (parts.length < 3 || parts[0] !== 'mcp') return false
  if (OWN_TOOL_SERVERS.has(parts.slice(1, -1).join('__').toLowerCase())) return false
  return /(?:^|[_-])(?:check|checks|test|tests|typecheck|lint|verify)$/i.test(parts[parts.length - 1])
}
// How a check tool's run reads in the check list (its name and arguments).
export const checkToolCommand = (e: Pick<ToolEvent, 'name' | 'input'>): string => {
  let args = ''
  try { args = Object.keys(e.input ?? {}).length ? ` ${JSON.stringify(e.input)}` : '' } catch { args = '' }
  return `${e.name}${args}`.slice(0, 300)
}

// A refusal by the permission system (or the user) rather than a failing check.
const DENIED_RE =
  /(permission to use .* (has been )?denied|doesn'?t want to proceed|user (has )?(rejected|denied|declined)|user declined this|was (blocked|denied) by|requires approval|this step was not allowed|safety level doesn'?t let)/i

// Evani.App's own pauses and handoff requests (toolGate.ts, leanCore.ts): not a check.
// (Under its old name, VibeDeck, in older threads.)
// A step one of Evani.App's own gates refused before it ran (its PreToolUse answer, "PreToolUse:Bash hook error: Evani.App
// (MERGE-01): …") never ran either: no check result. A refused merge whose message named the check it had passed
// ("…; cargo xtask check --quick clean") was counted as a failing check (Evani.Dev worker a1dbd8a3c947a5030, 2026-11-23).
const VIBEDECK_REFUSAL = /^(?:PreToolUse:\S+ hook error: )?(?:VibeDeck|Evani\.App) \([A-Z]+-\d+\):|^(?:VibeDeck|Evani\.App) (is pausing|:)|The user paused (this job|the work)|hand over to a fresh worker/i

const INTERPRETER = /^(?:node|nodejs|deno(?:\s+run)?|bun|tsx|ts-node|python3?|py|ruby|php|bash|sh|pwsh|powershell(?:\.exe)?(?:\s+-file)?|cmd\s+\/c)\b/i

const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase()
// A scratch file of this project: SCRATCH_FILE on its path inside the project only, so a project that itself lives in
// such a folder (a test copy under `.evani-tmp-*`, a work copy under `.evani/tmp`) still has its real changes checked.
export const scratchIn = (file: string, projectPath: string | undefined): boolean => {
  if (!file || !projectPath) return false
  const root = norm(path.resolve(projectPath)), full = norm(path.resolve(projectPath, file))
  return full.startsWith(`${root}/`) && SCRATCH_FILE.test(full.slice(root.length + 1))
}

// The command runs a script the worker changed ("running the changed command").
export function runsChangedFile(command: string, changed: string[]): boolean {
  const scripts = changed.filter((f) => /\.(m?js|cjs|ts|mts|py|rb|php|sh|ps1|bat|cmd)$/i.test(f)).map((f) => path.basename(f).toLowerCase())
  if (!scripts.length) return false
  for (const segment of command.split(/&&|\|\||;|\n/)) {
    const s = segment.trim().replace(/^(?:cd\s+\S+\s*)/i, '')
    if (!INTERPRETER.test(s) && !/^\.?[\\/]/.test(s)) continue
    const words = s.split(/\s+/).map((w) => w.replace(/^["']|["']$/g, ''))
    if (words.some((w) => scripts.includes(path.basename(w).toLowerCase()))) return true
  }
  return false
}

// Runs that check nothing though they name a runner (2026-10-31 review): a list-only or dry run (`npm run test:quick --
// --list` runs no test and exits 0), and the quick check with its type-check switched off (the merge gate is the
// type-check plus the nearest tests and the smoke set, src/shared/workHabits.ts MERGE_GATE_WORDS).
export const NOT_A_CHECK = /(?:^|\s)--(?:list|list-tests|listTests|dry-run)(?=\s|$|["'])|\btest:quick\b[^\n;&|]*\s--no-types\b/i

// A command's own words, as a shell runs them: the text of heredocs fed to anything but a shell (a script, a note written
// with `cat >> notes <<'EOF'`) and commit or merge messages (`-m "…"`, `--message='…'`) left out. A message or a note that
// names a check ("cargo xtask check --quick clean") runs none: such a commit counted as a passing check, a note as
// another, and a merge so worded as a refused one (Evani.Dev worker a1dbd8a3c947a5030, 2026-11-23).
const MESSAGE_ARG = /(^|\s)(?:-m|--message)(?:=|\s+)(?:"(?:[^"\\]|\\.)*"|'[^']*')/g
export const shellPart = (command: string): string => heredocs(String(command ?? '')).shell
export const commandText = (command: string): string => shellPart(command).replace(MESSAGE_ARG, '$1')

export const isCheckCommand = (command: string, changed: string[] = []): boolean => {
  const text = commandText(command)
  return (CHECK_RE.test(text) && !NOT_A_CHECK.test(text)) || runsChangedFile(text, changed)
}

// ---- Which check a run was, for the shared review's "the latest run decides" ----
// The review's gate matched "the same check" by the whole command text (checkKey). A one-off command
// that edited a file and ran a test in one go (`cd x && python - <<'EOF' …edit… EOF` then `cargo test …`)
// could then only be cleared by that exact text again, which can't be re-run once its edit is in: a
// later passing run of the same test and a clean `cargo xtask check` didn't count (Evani.Dev worker
// a1e4bd378e06abc59, 2026-11-05; tests/reviewGateStaleCheck.test.mjs). So a check is known by its
// check part only (the test, type-check, lint or build commands in it, as checkKey reads each), never
// by a script's text or the edits around it.

// Heredoc bodies (`<<'EOF'` … `EOF`). Fed to a shell (bash, sh, pwsh) they are commands and stay;
// fed to anything else (python, node, cat > file) they are a script's or a file's text.
const HEREDOC = /<<-?[ \t]*(["']?)([A-Za-z_][\w-]*)\1([^\n]*)\n(?:([\s\S]*?)\n)?[ \t]*\2[ \t]*(?=\n|$)/g
const SHELL_FED = /(?:^|[\s;&|(])(?:bash|sh|zsh|pwsh|powershell)(?:\.exe)?(?:\s+-\S+)*\s*$/i
function heredocs(command: string): { shell: string; scripts: string[] } {
  const scripts: string[] = []
  const shell = command.replace(HEREDOC, (_m, _q: string, tag: string, rest: string, body: string | undefined, at: number) => {
    const before = command.slice(command.lastIndexOf('\n', at) + 1, at)
    if (SHELL_FED.test(before)) return `<<${tag}${rest}\n${body ?? ''}`
    scripts.push(body ?? '')
    return `<<${tag}${rest}`
  })
  return { shell, scripts }
}

// A command that changes files as well (or only): a script writing files, sed -i, Set-Content, a patch.
const WRITES_CODE = /\bopen\([^)]*,\s*(?:mode\s*=\s*)?['"][wax]b?\+?['"]|\.write\(|\bwrite_(?:text|bytes)\(|\bwriteFile(?:Sync)?\(|\bfs\.(?:write|append|copyFile|rename)|\bos\.(?:replace|rename|remove)\(|\bshutil\.(?:copy|move)|\bFile\.(?:write|open)\b|\b(?:Set|Add)-Content\b|\bOut-File\b/i
const WRITES_SHELL = /\bsed\s+(?:-[^i\s]*\s+)*-[a-z]*i|\bperl\s+(?:-\S+\s+)*-[a-z]*i|\b(?:Set|Add)-Content\b|\bOut-File\b|\bgit\s+(?:apply|am|restore|checkout\s+--)\b|\bpatch\s+-p\d|\bapply_patch\b|\b(?:cat|echo|printf)\b[^\n|;&]*?(?<![\d&])>>?\s*(?!&|\/dev\/null)[^\s&|;]+|\btee\s+(?:-a\s+)?(?!-)[^\s&|;]+/i
const INLINE_CODE = /\b(?:python3?|node|deno|ruby|perl)\s+-[ce]\b/i
export function editsFiles(command: string): boolean {
  const { shell, scripts } = heredocs(command)
  return WRITES_SHELL.test(shell) || scripts.some((s) => WRITES_CODE.test(s)) || (INLINE_CODE.test(shell) && WRITES_CODE.test(shell))
}

// A full project check: the project's whole gate, with nothing narrowing it (no test filter, no grep).
// A clean run of one after the last change settles every check that failed before it.
// A project's own quick gate (`npm run test:quick`, also after a rebase: `-- --rebased`) is its merge gate (TEST-01,
// REPO-14: the type-check, the nearest tests and the smoke set) and counts as its whole gate here; narrowed by a file
// list (`-- --only a,b`) it doesn't.
const FULL_CHECK = /^(?:(?:npm|pnpm|yarn|bun) (?:run )?test|(?:npm|pnpm|yarn|bun) run release:gate|(?:npm|pnpm|yarn|bun) run test:quick(?: --(?: --rebased)?)?|cargo (?:\+\S+ )?(?:xtask|x|make|hack) (?:check|ci|verify)(?: --(?:full|all|workspace|release|locked))*|cargo (?:\+\S+ )?test(?: --(?:workspace|all|all-targets|all-features|release|locked))*|make (?:check|test)|pytest|python3? -m pytest|go test \.\/\.\.\.)$/
// Output sent to a file (`> check.log`, `>> out.txt`) runs the same check; `2>&1` is checkKey's.
const REDIRECT = /\s*\d?>>?(?!&)\s*(?:"[^"]*"|'[^']*'|[^\s;&|]+)/g
const segmentKey = (segment: string): string => checkKey(segment.replace(/\s*2>&1/g, '').replace(REDIRECT, ''))

export interface CheckIdentity {
  key: string // the same check has the same key, however it was run
  full: boolean // a full project check (FULL_CHECK, or a project check tool run with no arguments)
  oneOff: boolean // it edits files and runs no separate check: it can't be run again as it was
}
export function checkIdentity(command: string, changed: string[] = []): CheckIdentity {
  const text = String(command ?? '').trim()
  // A project's check tool (checkToolCommand: its name, then its arguments as JSON).
  if (/^mcp__\S+$/.test(text) || /^mcp__\S+ [{[]/.test(text)) {
    const name = text.split(' ')[0]
    return { key: checkKey(text), full: name === text && isCheckTool(name) && /(?:^|_)checks?$/i.test(name.split('__').at(-1) ?? ''), oneOff: false }
  }
  const segments = heredocs(text).shell.split(/&&|\|\||;|\n/).map((s) => s.trim()).filter(Boolean)
  const checks = segments.filter((s) => isCheckCommand(s, changed)).map(segmentKey).filter(Boolean)
  if (checks.length) return { key: checks.join(' && '), full: checks.some((k) => FULL_CHECK.test(k)), oneOff: false }
  if (editsFiles(text)) return { key: `one-off: ${checkKey(text)}`, full: false, oneOff: true }
  const key = checkKey(text)
  return { key, full: FULL_CHECK.test(key), oneOff: false }
}

// ---- Type-checks: the project's own type-check settles an earlier one-off type-check ----
// A worker's one-off `npx tsc --noEmit -p tsconfig.node.json` (a mistyped config) failed and blocked its review for
// good, though `npm run typecheck` and `npm run test:quick` passed after it (the lean-memory job, 2026-11-09;
// tests/reviewGateStaleCheck.test.mjs). A type-check is known as one (TYPE_CHECK), and a clean run of the project's
// own type-check script (PROJECT_TYPE_CHECK, its whole type-check) after it settles it.
const TYPE_CHECK = /(?:^|\s)(?:npx\s+)?(?:tsc|vue-tsc|svelte-check|mypy)\b|(?:npm|pnpm|yarn|bun) run (?:typecheck|type-check|check-types|types|tsc)\b/
const PROJECT_TYPE_CHECK = /^(?:npm|pnpm|yarn|bun) run (?:typecheck|type-check|check-types)$/

// ---- A check that never ran: what it was pointed at doesn't exist ----
// A test, type-check or script run on a path or script name that isn't there checked nothing: its failure is about
// the command's own target, not the code, and no later run of the work can ever pass it as typed. It is no check
// result (as a refused run isn't), so it never blocks the review. Only when the missing name is one the command itself
// names (a test's own missing import or file stays a real failure).
const MISSING_TARGET: readonly RegExp[] = [
  /error TS5058: The specified path does not exist: '([^']+)'/g,
  /error TS5057: Cannot find a tsconfig\.json file at the specified directory: '([^']+)'/g,
  /error TS6053: File '([^']+)' not found/g,
  /error TS5083: Cannot read file '([^']+)'/g,
  /Cannot find module '([^']+)'/g,
  /Could not find '([^']+)'/g,
  /can't open file '([^']+)'/g,
  /Missing script: "?([^"\s]+)"?/g,
  /ERROR: file or directory not found: (\S+)/g,
  /^[^\n:]*?: ([^\s:]+): No such file or directory/gm,
  /ENOENT: no such file or directory, (?:open|stat|lstat|scandir) '([^']+)'/g
]
const baseOf = (p: string) => p.replace(/\\\\/g, '/').replace(/\\/g, '/').replace(/^["']|["']$/g, '').split('/').filter(Boolean).at(-1)?.toLowerCase() ?? ''
export function missingTarget(command: string, output: string): boolean {
  const text = String(output ?? '')
  if (!text) return false
  const words = new Set(heredocs(String(command ?? '')).shell.split(/[\s"'=;&|()<>]+/).map(baseOf).filter((w) => w.length >= 3))
  // Any other failure in its output (a real type error, a failing test) keeps it a failing check.
  const STATUS_ONLY = /^npm ERR!|\bexit(?:\s*code)?\s*[=:]\s*[1-9]|\bexit(?:ed with)? code [1-9]/i
  const missingLine = (l: string) => MISSING_TARGET.some((re) => new RegExp(re.source, re.flags.replace('g', '')).test(l))
  if (text.split(/\r?\n/).some((l) => FAIL_RE.test(l) && !STATUS_ONLY.test(l.trim()) && !missingLine(l))) return false
  let named = 0
  for (const re of MISSING_TARGET) {
    for (const m of text.matchAll(re)) {
      const name = baseOf(m[1] ?? '')
      if (!name || !words.has(name)) return false // a missing file the command doesn't name: a real failure
      named++
    }
  }
  return named > 0
}

// The checks that still stand, in order: every pass, and each failure nothing later settled. A failure
// is settled by a later passing run of the same check (checkIdentity), or by a clean full project check
// after it (the project's quick gate counts: FULL_CHECK); a type-check also by a later pass of the project's own
// type-check script; a one-off script that edited files (it can't be run again) also by a later pass of a check
// its text names. A failure after the last full check with no later pass of its own still stands, and
// failures are never dropped to fit: only passes give way to the `keep` limit. A run that failed only because its
// own target isn't there (missingTarget) checked nothing and is left out.
export function standingChecks<C extends { command: string; ok: boolean; output?: string }>(checks: readonly C[], changed: string[] = [], keep = 8): C[] {
  checks = checks.filter((c) => c.ok || !missingTarget(c.command, c.output ?? ''))
  const ids = checks.map((c) => checkIdentity(c.command, changed))
  const lastFull = ids.findLastIndex((id, i) => checks[i].ok && id.full)
  const words = (s: string) => ` ${s.toLowerCase().replace(/[[\]'"`,()]/g, ' ').replace(/\s+/g, ' ').trim()} `
  const typeCheck = (i: number) => ids[i].key.split(' && ').every((k) => TYPE_CHECK.test(k))
  const projectTypeCheck = (j: number) => ids[j].key.split(' && ').some((k) => PROJECT_TYPE_CHECK.test(k))
  const settled = (i: number) => {
    if (i < lastFull) return true
    for (let j = i + 1; j < checks.length; j++) {
      if (!checks[j].ok) continue
      if (ids[j].key === ids[i].key) return true
      if (typeCheck(i) && projectTypeCheck(j)) return true
      if (ids[i].oneOff && ids[j].key.length >= 6 && words(checks[i].command).includes(words(ids[j].key))) return true
    }
    return false
  }
  const standing = checks.filter((c, i) => c.ok || !settled(i))
  const failures = standing.filter((c) => !c.ok).length
  let passes = Math.max(0, keep - failures)
  return standing.slice().reverse().filter((c) => !c.ok || passes-- > 0).reverse()
}

// A command as the refusal shows it: a script's text and a leading cd left out, short.
export function readableCommand(command: string, n = 120): string {
  const t = String(command ?? '')
    .replace(HEREDOC, (_m, q: string, tag: string, rest: string) => `<<${q}${tag}${q}${rest} … ${tag}`)
    .replace(/node\s+(?:"[^"]*run-low\.mjs"|'[^']*run-low\.mjs'|\S*run-low\.mjs)\s+/gi, '')
    .replace(/^\s*cd\s+(?:"[^"]*"|'[^']*'|[^\s;&]+)\s*(?:&&|;)\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

// Files a failing check's output points at (type errors, stack frames, test files).
export function failureFiles(output: string): string[] {
  const out = new Set<string>()
  const add = (f: string) => {
    const p = f.replace(/^file:\/\/\/?/, '').replace(/^\.\//, '')
    if (/node_modules|node:internal|^internal\//i.test(p)) return
    out.add(norm(p))
  }
  const FILE = String.raw`((?:[A-Za-z]:)?[\w@.\-\\/]+\.(?:ts|tsx|js|jsx|mjs|cjs|mts|vue|svelte|py|go|rs|dart|kt|java|cs))`
  for (const m of output.matchAll(new RegExp(`${FILE}\\((\\d+),(\\d+)\\):\\s*error`, 'g'))) add(m[1])
  for (const m of output.matchAll(new RegExp(`${FILE}:(\\d+)(?::\\d+)?\\s*[-:]\\s*(?:error|Error)`, 'g'))) add(m[1])
  for (const m of output.matchAll(new RegExp(`(?:✖|FAIL|FAILED|not ok \\d+ -)\\s+${FILE}`, 'g'))) add(m[1])
  for (const m of output.matchAll(new RegExp(`\\bat\\s+(?:.*?\\()?(?:file:///)?${FILE}:\\d+:\\d+`, 'g'))) add(m[1])
  return [...out]
}

// A failing test file covers one of the worker's changed files: its source imports it
// ('../src/shared/doneCheck.ts', '../shared/doneCheck', require('./doneCheck.js')). An "index" file
// needs its folder too, so a test of some other folder's index isn't counted.
export function coversChanged(source: string, changed: string[]): boolean {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return changed.some((file) => {
    const p = norm(file)
    const stem = path.posix.basename(p).replace(/\.[^.]+$/, '')
    if (stem.length < 3) return false
    const key = stem === 'index' ? `${path.posix.basename(path.posix.dirname(p))}/index` : stem
    return new RegExp(`[/\\\\]${esc(key)}(?:\\.[cm]?[jt]sx?)?['"\`]`, 'i').test(source)
  })
}

const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i

// Whether every file a failure names is outside the worker's own changes. A failing test counts as
// the worker's own when the test file is one it changed, or (with `source`, which reads a named test
// file's text) when the test imports a file it changed: the test covers its code.
export function failsOnlyInOthers(output: string, changed: string[], source?: (file: string) => string | undefined): boolean {
  const named = failureFiles(output)
  if (!named.length) return false
  const mine = changed.map(norm)
  const isMine = (f: string) => mine.some((m) => m === f || m.endsWith(`/${f}`) || f.endsWith(`/${m}`) || (f.includes('/') ? false : path.posix.basename(m) === f))
  const covers = (f: string) => {
    if (!source || !TEST_FILE.test(f)) return false
    const text = source(f)
    return !!text && coversChanged(text, changed)
  }
  return !named.some((f) => isMine(f) || covers(f))
}

// Reads a named test file (relative to the project, or absolute) for failsOnlyInOthers, bounded.
export function testSourceReader(projectPath: string): (file: string) => string | undefined {
  const seen = new Map<string, string | undefined>()
  return (file) => {
    const full = path.resolve(projectPath, file)
    if (seen.has(full)) return seen.get(full)
    let text: string | undefined
    try {
      const st = fs.statSync(full)
      text = st.isFile() && st.size <= 1_000_000 ? fs.readFileSync(full, 'utf8') : undefined
    } catch {
      text = undefined
    }
    seen.set(full, text)
    return text
  }
}

// ---- The facts about one worker's run ----

export interface CheckFacts {
  changed: string[] // files it changed (inside the project, not docs), in order
  checks: { command: string; ok: boolean; denied: boolean; others: boolean; pending?: boolean; flaky?: string[] }[] // after its last change only; pending: running in the background
  failedTotal: number // check runs that failed during the whole run
  lastEdit: string | null // the tool call id of its last change
  visualCheck: boolean // it looked at the page in the browser after its last change (web files)
}

const WEB_FILE = /\.(html?|css|scss|less|jsx|tsx|vue|svelte|astro)$/i
const BROWSER_LOOK = /^mcp__claude-in-chrome__(computer|read_page|get_page_text|navigate|find)$|^mcp__Claude_Browser__/

export function checkFacts(events: ToolEvent[], projectPath: string): CheckFacts {
  const root = norm(path.resolve(projectPath))
  const inProject = (f: string) => {
    const full = norm(path.resolve(projectPath, f))
    return full === root || full.startsWith(`${root}/`)
  }
  const changed: string[] = []
  let lastEditIndex = -1
  events.forEach((e, i) => {
    if (!EDIT_TOOLS.has(e.name) || !e.result || e.result.error) return
    const file = String(e.input.file_path ?? e.input.notebook_path ?? '')
    if (!file || DOC_FILE.test(file) || scratchIn(file, projectPath) || !inProject(file)) return
    const full = path.resolve(projectPath, file)
    if (!changed.includes(full)) changed.push(full)
    lastEditIndex = i
  })
  let failedTotal = 0
  const checks: CheckFacts['checks'] = []
  let visualCheck = false
  const source = testSourceReader(projectPath)
  events.forEach((e, i) => {
    if (BROWSER_LOOK.test(e.name) && i > lastEditIndex && e.result && !e.result.error) visualCheck = true
    // A project's check tool counts like a check command (isCheckTool).
    const tool = isCheckTool(e.name)
    if (!SHELL_TOOLS.has(e.name) && !tool) return
    const command = tool ? checkToolCommand(e) : String(e.input.command ?? '')
    if (!e.result) {
      // Still running in the background: the worker is waiting on it, nothing to judge yet.
      if (e.background && i > lastEditIndex && isCheckCommand(command, changed)) checks.push({ command: command.slice(0, 300), ok: false, denied: false, others: false, pending: true })
      return
    }
    if (!tool && !isCheckCommand(command, changed)) return
    const text = e.result.text
    if (VIBEDECK_REFUSAL.test(text.trim()) || cutShort(e.result)) return
    const denied = e.result.error && DENIED_RE.test(text.slice(0, 600))
    const ok = !e.result.error && !FAIL_RE.test(text)
    if (!ok && !denied) failedTotal++
    // Test files the run named unreliable under load (passed on a lone re-run, scripts/flakyRetry.mjs): a note on a green check.
    const flaky = ok ? flakyFilesOf(text) : []
    if (i > lastEditIndex) checks.push({ command: command.slice(0, 300), ok, denied, others: !ok && !denied && failsOnlyInOthers(text, changed, source), ...(flaky.length ? { flaky } : {}) })
  })
  return {
    changed,
    checks,
    failedTotal,
    lastEdit: lastEditIndex >= 0 ? events[lastEditIndex].id : null,
    visualCheck: visualCheck && changed.some((f) => WEB_FILE.test(f))
  }
}

// The checks a worker ran after its last change, with their output, as the shared review's local-check
// gate reads them (qqLoopControl.ts; promptStagesRuntimeCore.ts delivery): check commands
// (isCheckCommand) and project check tools (isCheckTool), by the same rules as checkFacts. A check sent
// to the background counts once its result is in (`background`: its transcript's notifications); one
// it stopped itself, or one refused before it ran (a permission, Evani.App's own pause), is no result.
// The latest run of the same check decides (standingChecks): an earlier failure that a later run of the
// same check, or a clean full project check, passed doesn't block; one nothing settled still does.
export function checksFromEvents(events: readonly ToolEvent[], changed: string[], background?: () => ReadonlyMap<string, BackgroundResult>, readOutput: (file: string | undefined) => string = outputTail, projectPath?: string): { command: string; ok: boolean; output: string }[] {
  const lastEdit = events.findLastIndex((e) => EDIT_TOOLS.has(e.name) && !!e.result && !e.result.error && !scratchIn(String(e.input.file_path ?? e.input.notebook_path ?? ''), projectPath))
  let results: ReadonlyMap<string, BackgroundResult> | undefined
  const checks = events.slice(lastEdit + 1).flatMap((e) => {
    const tool = isCheckTool(e.name)
    const command = tool ? checkToolCommand(e) : String(e.input.command ?? '')
    if (!tool && (!SHELL_TOOLS.has(e.name) || !command || !isCheckCommand(command, changed))) return []
    if (!e.result) {
      if (!e.background) return []
      // Still running (no notification yet): not a check result either way.
      results ??= background?.() ?? new Map()
      const r = results.get(e.id)
      // The worker stopped it itself (a hung server, a run it replaced): not a check result either
      // (resolveBackground), never a "failing check" that blocks the shared review.
      if (r?.status === 'killed' || r?.status === 'stopped') return []
      const output = readOutput(r?.outputFile)
      const ok = backgroundOk(r, output, FAIL_RE)
      return ok === undefined ? [] : [{ command, ok, output: output || `Background run ${r!.status}${r!.exitCode !== undefined ? ` (exit code ${r!.exitCode})` : ''}.` }]
    }
    if (/never ran|has been denied/i.test(e.result.text.slice(0, 200)) || VIBEDECK_REFUSAL.test(e.result.text.trim()) || cutShort(e.result)) return []
    return [{ command, ok: !e.result.error && !FAIL_RE.test(e.result.text), output: e.result.text }]
  })
  return standingChecks(checks, changed)
}

// Why the shared review refuses a delivery for its checks (promptStagesRuntimeCore.ts delivery), in
// words that let the worker put it right: none seen since its last change (and what counts as one), or
// every check that still fails, each by its command (readableCommand) and its failing line. The
// opening sentence stays as it always read.
export const LOCAL_CHECK_REFUSAL = 'Run a successful local check before submitting combined work.'
export function localCheckRefusal(checks: readonly { command: string; ok: boolean; output?: string }[]): string {
  const clip = (s: string, n: number) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t }
  const failed = checks.filter((c) => !c.ok)
  if (failed.length) {
    const named = failed.map((c) => {
      const line = String(c.output ?? '').split('\n').map((l) => l.trim()).filter((l) => FAIL_RE.test(l)).at(-1)
      return `\`${readableCommand(c.command, failed.length > 1 ? 100 : 140)}\` failed${line ? ` (${clip(line, failed.length > 1 ? 120 : 160)})` : ''}`
    })
    const what = failed.length === 1 ? `Its latest run of ${named[0]}.` : `${failed.length} checks failed in their latest runs: ${named.map((t, i) => `${i + 1}) ${t}`).join('; ')}.`
    const oneOff = failed.some((c) => editsFiles(c.command))
    const settle = oneOff
      ? ' A one-off command that also edited files needn’t be run again as it was: a passing run of its check on its own, or a clean run of the project’s full check (for example cargo xtask check or npm test), settles it.'
      : ' A clean run of the project’s full check (for example cargo xtask check or npm test) after your last change settles earlier failures too.'
    return `${LOCAL_CHECK_REFUSAL} ${what} Fix ${failed.length === 1 ? 'it and run it' : 'them and run each'} again until it passes, then call request_review again.${settle}`
  }
  return `${LOCAL_CHECK_REFUSAL} No check from this worker was seen since its last change. A check is a test, type-check, lint or build command it runs itself with Bash or PowerShell (for example npm test, cargo test, cargo xtask check, pytest), or the project's own check tool (for example evani_check). Run one, let it pass, then call request_review again.`
}

// It changed files outside the project's folder (another copy or worktree of the work), not
// counting notes, docs or temporary files: the confirmation pass (deliveryConfirmCore.ts) keeps
// such a thread for your review even though the project's own history shows no change.
export function editedOutside(events: ToolEvent[], projectPath: string): boolean {
  const root = norm(path.resolve(projectPath))
  return events.some((e) => {
    if (!EDIT_TOOLS.has(e.name) || !e.result || e.result.error) return false
    const file = String(e.input.file_path ?? e.input.notebook_path ?? '')
    if (!file || DOC_FILE.test(file) || /[\\/](?:te?mp|\.evani-tmp[^\\/]*|\.evani[\\/](?:tmp|shots))[\\/]/i.test(file)) return false
    const full = norm(path.resolve(projectPath, file))
    return full !== root && !full.startsWith(`${root}/`)
  })
}

// ---- The decision ----

export interface GateInput {
  enabled: boolean // the Settings switch
  facts: CheckFacts | null // null: the transcript couldn't be read (never block on a guess)
  stopHookActive: boolean // the stop after a block
  blockedAtEdit?: string | null // the last change it was already blocked at, if any
  readOnly?: boolean // the research worker (or another that can't edit)
  skip?: boolean // Evani.App is pausing it, or asked it for a handoff note
  holding?: boolean // it stopped to wait on its own background checks (workerInterimCore.ts)
}

export type GateResult = { block: true; reason: string; check: RunCheck } | { block: false; check: RunCheck | null }

// A check still running in the background when the worker stopped: no result yet, so the saved
// check says so. Its notification may arrive later (resolveBackground): such a saved check is worked
// out again from the transcript (deliveryConfirmCore.ts), not kept as the last word.
export const NOTE_STILL_RUNNING = 'its checks were still running.'
export const NOTE_BACKGROUND = 'its last check ran in the background, so Evani.App didn’t see the result.'
export const checkStillRunning = (c: RunCheck | null | undefined): boolean =>
  c?.state === 'unchecked' && (c.note === NOTE_STILL_RUNNING || c.note === NOTE_BACKGROUND)

export function doneGateDecision(i: GateInput): GateResult {
  const f = i.facts
  if (!f) return { block: false, check: null }
  const failed = f.failedTotal
  if (!f.changed.length) return { block: false, check: { state: 'none', failed } }
  const last = f.checks.filter((c) => !c.denied).at(-1)
  // Its latest check is still running in the background: it stopped to wait for it. Not a failure,
  // not a refusal, and not a reason to send it back to run another one.
  if (last?.pending && !f.checks.at(-1)?.denied) {
    const note = i.holding ? NOTE_STILL_RUNNING : NOTE_BACKGROUND
    return { block: false, check: { state: 'unchecked', failed, note } }
  }
  if (last?.ok || (!last && f.visualCheck)) return { block: false, check: { state: 'passed', failed } }
  if (last && !last.ok && last.others) return { block: false, check: { state: 'others', failed } }
  // Its latest try at a check was refused (the permission system, or the user): it can't get permission.
  const refused = !!f.checks.at(-1)?.denied
  const check: RunCheck = refused
    ? { state: 'unchecked', failed, note: 'it couldn’t get permission to run a check.' }
    : last
      ? { state: 'failing', failed }
      : { state: 'unchecked', failed }
  // Off, read-only, paused, already asked, or it couldn't get permission: it finishes as it is.
  if (!i.enabled || i.readOnly || i.skip || i.stopHookActive || refused || (i.blockedAtEdit && i.blockedAtEdit === f.lastEdit)) return { block: false, check }
  return { block: true, reason: blockReason(!!last), check }
}
