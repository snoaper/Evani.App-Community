// Visual review's "your last change" (docs/qqloop.md): a picture is old only when the helper ITSELF changed its work
// after taking it. Read from the helper's own transcript: the files it edited (and when), and when each of its steps
// that could change files ran. A file another helper or program saved while this helper ran nothing that could have
// saved it (two helpers sharing one folder: Broadside3D, 5 Nov) is someone else's change, and never makes this
// helper's pictures old. A save inside the very step that took one of the pictures is that capture's own output.
// Electron-free: tested in tests/qqOwnChanges.test.mjs.

import path from 'node:path'

export interface QQOwnSteps {
  writes: { path: string; time: number; from?: number; failed?: boolean }[] // files it changed itself (its edit tools, files its commands clearly name), with when; `from`: the command's start
  spans: { from: number; to: number }[] // when each of its steps that could change files ran (a background one: until it reported back)
  // When the transcript read begins (its first step). Before it, the transcript can't say who saved a file: a helper
  // whose run went on over several sessions (a handover, a restart) did its earlier edits in a transcript not read here.
  since?: number
  // The visual-review.json files it wrote or listed under captures in its own request_review calls (answered or not):
  // a shared review rebuilt from the request's deliveries also looks at these, so the pictures of the helper holding the
  // work now are found, not only an older helper's (the website redesign, 10 Nov: a fresh helper's 86 pictures of the
  // built pages were never filed with the request, and the review kept asking for an early concept page's).
  manifests?: string[]
}

const MANIFEST_FILE = /(^|[\\/])visual-review[^\\/]*\.json$/i

export interface QQOwnTool { name: string; input: string; time: number; endTime?: number; reportedAt?: number; isError?: boolean }

export const QQ_SAVED_SLACK_MS = 2000 // a file system's clock may round; a transcript's times are when a line was written

const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const SHELL_TOOLS = new Set(['Bash', 'PowerShell'])
// Steps that never change the helper's files: reading, searching, planning, and waiting on someone (a card, the
// orchestrator, the review itself), which can take minutes while other helpers go on saving theirs.
const NO_CHANGE = new Set([
  'Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'TodoWrite', 'ToolSearch', 'BashOutput', 'TaskOutput', 'KillShell', 'KillBash',
  'TaskStop', 'Monitor', 'ScheduleWakeup', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'ListAgents', 'SendMessage'
])
const NO_CHANGE_EVANI = /^mcp__vibedeck__(ask_user|ask_orchestrator|request_review|request_device|release_device|share_root_cause|submit_plan|plan_update|rules_read|key_get|key_list|list_threads|get_thread|resource_check|next_steps_list|list_devices|evani_search|evani_status|game_engine_status|evani_dev_tab_status)$/

// Shell words that only look. A command made only of these, with no redirect into a file, changes nothing.
const LOOKS = new Set([
  'ls', 'dir', 'cat', 'head', 'tail', 'less', 'grep', 'rg', 'egrep', 'fgrep', 'stat', 'wc', 'file', 'du', 'df', 'pwd', 'cd', 'pushd', 'popd',
  'echo', 'printf', 'which', 'where', 'whoami', 'date', 'sleep', 'true', 'false', 'test', 'type', 'sort', 'uniq', 'cut', 'tr', 'diff', 'cmp',
  'md5sum', 'sha1sum', 'sha256sum', 'basename', 'dirname', 'realpath', 'readlink', 'tree', 'ps', 'tasklist', 'nvidia-smi',
  'get-childitem', 'gci', 'get-content', 'gc', 'select-string', 'get-item', 'test-path', 'get-date', 'write-output', 'write-host', 'get-location',
  'set-location', 'resolve-path', 'measure-object', 'select-object', 'sort-object', 'where-object', 'format-table', 'format-list', 'out-string',
  'get-filehash', 'get-process', 'get-itemproperty'
])
const GIT_LOOKS = new Set(['log', 'status', 'diff', 'show', 'rev-parse', 'ls-files', 'blame', 'describe', 'cat-file', 'reflog', 'shortlog', 'grep', 'branch', 'remote'])

// Whether a shell command can only look (never save a file). Unsure: it may save.
export function looksOnly(command: string): boolean {
  const c = String(command || '')
  if (!c.trim() || /<</.test(c) || /\$\(|`/.test(c)) return false
  // Redirects that throw output away, or join it to another stream, save nothing.
  const kept = c.replace(/\d?>&\d|\d?>>?\s*(?:\/dev\/null|\$null|nul)\b/gi, '')
  if (/>/.test(kept)) return false
  for (const part of kept.split(/&&|\|\||;|\||\r?\n/)) {
    const words = [...part.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3])
    let i = 0
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++
    if (i >= words.length) continue
    const verb = words[i].toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '')
    const args = words.slice(i + 1)
    if (verb === 'git') {
      const sub = args.find((a) => !a.startsWith('-'))
      if (!sub || !GIT_LOOKS.has(sub) || (sub === 'branch' && args.some((a) => /^-[dDmMcC]$|^--(delete|move|copy)/.test(a)))) return false
      continue
    }
    if (verb === 'find') {
      if (args.some((a) => /^-(delete|exec|execdir|ok|fprint)/.test(a))) return false
      continue
    }
    if (verb === 'sed' || verb === 'awk') {
      if (args.some((a) => /^-[A-Za-z]*i|^--in-place/.test(a))) return false
      continue
    }
    if (!LOOKS.has(verb)) return false
  }
  return true
}

// Git steps that only bring committed work into place (2026-11-10, the caption task: the helper's own merge re-saved its
// six finished files at 18:02:48, their content unchanged since its 17:54 commit, and its pictures of them were refused
// twice as "older than your last change"). They copy content already committed, so a save inside one is never the
// helper's change to its work; its own edits still count by their own times. Steps that can undo uncommitted edits
// (checkout, switch, restore, reset, stash, clean) still count, as does anything else in the same command.
const GIT_SYNC = new Set(['merge', 'rebase', 'pull', 'cherry-pick', 'fetch', 'commit', 'add', 'push', 'tag', 'worktree', 'am', 'notes'])

// A shell command split into its steps (at &&, ||, ;, |, & and new lines outside quotes), each a list of words with
// their quotes taken off. Null when it can't be read for sure: a subshell, an input redirect or here-document, an output
// redirect into a file, or an unclosed quote.
export function shellSteps(command: string): string[][] | null {
  const c = String(command || '')
  const steps: string[][] = []
  let words: string[] = []
  let word = ''
  let has = false
  let quote = ''
  const endWord = () => { if (has) words.push(word); word = ''; has = false }
  const endStep = () => { endWord(); if (words.length) steps.push(words); words = [] }
  for (let i = 0; i < c.length; i++) {
    const ch = c[i]
    if (quote) {
      if (quote === '"' && (ch === '`' || (ch === '$' && c[i + 1] === '('))) return null // a subshell runs inside "..." too
      if (ch === quote) quote = ''
      else if (ch === '\\' && quote === '"' && i + 1 < c.length) word += c[++i]
      else word += ch
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; has = true; continue }
    if (ch === '`' || ch === '<' || (ch === '$' && c[i + 1] === '(')) return null
    if (ch === '>') {
      if (/^\d$/.test(word)) { word = ''; has = false } // the stream number of 2> or 1>
      if (c[i + 1] === '>') i++
      if (c[i + 1] === '&' && /\d/.test(c[i + 2] ?? '')) { i += 2; continue } // 2>&1
      let j = i + 1
      while (j < c.length && /[ \t]/.test(c[j])) j++
      let to = ''
      while (j < c.length && !/[\s;&|]/.test(c[j])) to += c[j++]
      if (!/^(?:\/dev\/null|\$null|nul)$/i.test(to)) return null
      i = j - 1
      continue
    }
    if (ch === '&' || ch === '|' || ch === ';' || ch === '\n' || ch === '\r') {
      endStep()
      if ((ch === '&' || ch === '|') && c[i + 1] === ch) i++
      continue
    }
    if (/\s/.test(ch)) { endWord(); continue }
    word += ch
    has = true
  }
  if (quote) return null
  endStep()
  return steps
}

// git's own command word, past its options (-C <dir>, -c <key=value>, --git-dir ...).
function gitSub(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree' || a === '--namespace') { i++; continue }
    if (a.startsWith('-')) continue
    return a.toLowerCase()
  }
  return undefined
}

// Whether a shell command only brings committed work into place with git (merge, rebase, pull, commit ...), with nothing
// else in it but looking. Unsure: no.
export function gitSyncOnly(command: string): boolean {
  const steps = shellSteps(command)
  if (!steps?.length) return false
  let synced = false
  for (const words of steps) {
    let i = 0
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++
    if (i >= words.length) continue
    const verb = words[i].toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '')
    const args = words.slice(i + 1)
    if (verb === 'git') {
      const sub = gitSub(args)
      if (sub && GIT_SYNC.has(sub)) { synced = true; continue }
      if (sub && GIT_LOOKS.has(sub) && !(sub === 'branch' && args.some((a) => /^-[dDmMcC]$|^--(delete|move|copy)/.test(a)))) continue
      return false
    }
    if (!LOOKS.has(verb)) return false
  }
  return synced
}

const keyOf = (f: string) => {
  const n = path.resolve(f)
  return process.platform === 'win32' ? n.toLowerCase() : n
}

// The helper's own steps from its transcript's tool calls. `shellWrites`: the files a shell command clearly names to
// write (threadReview.ts), so an own change survives a later save by someone else.
export function ownStepsFrom(tools: readonly QQOwnTool[], o: { cwd: string; shellWrites?: (command: string, cwd: string) => string[] }): QQOwnSteps {
  const writes: QQOwnSteps['writes'] = []
  const spans: QQOwnSteps['spans'] = []
  const manifests: string[] = []
  let since: number | undefined
  for (const t of tools) {
    if (!t.time) continue
    since = since === undefined ? t.time : Math.min(since, t.time)
    let input: any
    try { input = JSON.parse(t.input || '{}') } catch { input = {} }
    const background = input?.run_in_background === true
    const end = Math.max(t.time, background ? t.reportedAt ?? t.endTime ?? t.time : t.endTime ?? t.time)
    if (EDIT_TOOLS.has(t.name)) {
      const file = input?.file_path || input?.notebook_path
      // A failed edit (its text wasn't found) changed nothing, but it is the edit Evani.App's own record saw.
      if (typeof file === 'string' && file) writes.push({ path: path.resolve(o.cwd, file), time: end, ...(t.isError ? { failed: true } : {}) })
      if (typeof file === 'string' && MANIFEST_FILE.test(file) && !t.isError) manifests.push(path.resolve(o.cwd, file))
      continue // an edit changes its own file only: that write is exact
    }
    if (/request_review$/.test(t.name) && Array.isArray(input?.scope?.captures)) {
      for (const c of input.scope.captures) if (typeof c === 'string' && MANIFEST_FILE.test(c)) manifests.push(path.resolve(o.cwd, c))
    }
    if (NO_CHANGE.has(t.name) || NO_CHANGE_EVANI.test(t.name)) continue
    if (SHELL_TOOLS.has(t.name)) {
      const command = typeof input?.command === 'string' ? input.command : ''
      if (looksOnly(command)) continue
      // A merge, rebase or pull of committed work: not a change to the work (gitSyncOnly).
      if (gitSyncOnly(command)) continue
      for (const file of o.shellWrites?.(command, o.cwd) ?? []) writes.push({ path: file, time: end, from: t.time })
    }
    spans.push({ from: t.time, to: end })
  }
  return { writes, spans, ...(since !== undefined ? { since } : {}), ...(manifests.length ? { manifests: [...new Set(manifests)].slice(-20) } : {}) }
}

export interface LastChange {
  at: number // 0: none
  file?: string
  own?: boolean // false: worked out from save times alone (no transcript)
}

// The work's last change: per file, the helper's own last edit of it, or its save time when that fell inside one of
// the helper's own steps that wasn't a capture (a step during which one of `pictures` was saved). Without `own`
// (no transcript: a Codex helper, the orchestrator) a file's save time stands for it, as before; so it does for a
// file Evani.App saw the helper edit (`edited`, its hook record) whose edit the transcript doesn't hold, but only for a
// save from before the transcript read begins (`since`): one after it is judged by the helper's own steps like any other
// file. Evani.Dev, 9 Nov: the tree helper edited tree.js and the tab's scripts in earlier sessions; hours after it ended,
// the shared review re-ran because another helper saved those same files, and their save times were blamed on it.
// `endedAt`: the helper's run is over (it isn't running now): nothing saved after that is its change, whatever the rest says.
// A save that only fell inside one of its steps (no edit of its own, no write its command names) counts only as the work of
// a child of that step: never for a file another helper edited while it ran (`others`), and, given `roots` (its own work
// folders), only inside them. 11 Dec 2026: a read-only reviewer's long check was blamed for the Gemini builder's save of
// agyAcpCore.ts in another worktree, which made three Workshop pictures look old and re-raised the retake notice.
export function lastOwnChange(o: { files: readonly string[]; edited?: readonly string[]; own?: QQOwnSteps; pictures: readonly number[]; savedAt: (file: string) => number | undefined; endedAt?: number; others?: readonly string[]; roots?: readonly string[] }): LastChange {
  const inside = (t: number, s: { from: number; to: number }) => t >= s.from - QQ_SAVED_SLACK_MS && t <= s.to + QQ_SAVED_SLACK_MS
  const capture = (s: { from: number; to: number }) => o.pictures.some((p) => inside(p, s))
  const changing = o.own ? o.own.spans.filter((s) => !capture(s)) : []
  const ownWrites = new Map<string, number>()
  for (const w of o.own?.writes ?? []) {
    if (w.failed) continue
    if (w.from !== undefined && capture({ from: w.from, to: w.time })) continue // what a capture command wrote beside its pictures
    const k = keyOf(w.path)
    ownWrites.set(k, Math.max(ownWrites.get(k) ?? 0, w.time))
  }
  const written = new Set((o.own?.writes ?? []).map((w) => keyOf(w.path)))
  const unseen = new Set((o.edited ?? []).map(keyOf).filter((k) => !written.has(k)))
  let last: LastChange = { at: 0, own: !!o.own }
  const since = o.own?.since
  const afterEnd = (t: number) => o.endedAt !== undefined && t > o.endedAt + QQ_SAVED_SLACK_MS
  const mine = new Set([...ownWrites.keys(), ...(o.edited ?? []).map(keyOf)])
  const theirs = new Set((o.others ?? []).map(keyOf))
  const roots = (o.roots ?? []).map((r) => keyOf(r).replace(/[\/]+$/, ''))
  const inRoots = (k: string) => !roots.length || roots.some((r) => k === r || k.startsWith(`${r}${path.sep}`) || k.startsWith(`${r}/`))
  // Whether a save inside one of its steps can be its own: a file it edited or wrote itself, else one no other helper
  // edited meanwhile, inside its own work folders (what a child of its own command could have saved).
  const childMay = (k: string) => mine.has(k) || (!theirs.has(k) && inRoots(k))
  for (const f of new Set(o.files.map((x) => path.resolve(x)))) {
    const raw = o.savedAt(f)
    if (raw === undefined) continue // gone: as before, a file that isn't there says nothing about the pictures
    // Saved after the helper's run ended: someone else's save (another helper, a program); its own edit still counts.
    const saved = afterEnd(raw) ? 0 : raw
    // Its own last edit of the file; and the file's save time only when one of its own steps could have made it.
    const blind = !o.own || (unseen.has(keyOf(f)) && (since === undefined || saved < since - QQ_SAVED_SLACK_MS))
    const at = blind ? saved : Math.max(ownWrites.get(keyOf(f)) ?? 0, saved && childMay(keyOf(f)) && changing.some((s) => inside(saved, s)) ? saved : 0)
    if (at > last.at) last = { at, file: f, own: !!o.own }
  }
  return last
}

// The parts of a run othersEdited reads (an AgentRun has them all).
export interface QQRunEdits { id: string; continues?: string; startedAt: number; endedAt?: number; files?: readonly string[] }

// The files the project's other helpers edited (Evani.App's hook record of their edits) while `run` ran: not its own
// chain (the runs it carries on, or that carry it on), only those whose time overlaps its own.
export function othersEdited(runs: readonly QQRunEdits[], run: QQRunEdits, now = Date.now()): string[] {
  const chain = new Set<string>([run.id])
  for (let prev = run.continues; prev && !chain.has(prev); prev = runs.find((r) => r.id === prev)?.continues) chain.add(prev)
  let grew = true
  while (grew) { grew = false; for (const r of runs) if (r.continues && chain.has(r.continues) && !chain.has(r.id)) { chain.add(r.id); grew = true } }
  const from = run.startedAt, to = run.endedAt ?? now
  const out = new Set<string>()
  for (const r of runs) {
    if (chain.has(r.id) || !r.files?.length) continue
    if (r.startedAt > to || (r.endedAt ?? now) < from) continue
    for (const f of r.files) out.add(f)
  }
  return [...out]
}
