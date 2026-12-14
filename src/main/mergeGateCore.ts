// Helpers merge on green (src/shared/mergeOnGreen.ts): the gate on a helper's merge into the project's main working
// branch. A helper merges itself, with no orchestrator approval and no card for the owner, as soon as its checks pass;
// Evani.App only refuses the step while they aren't green, so the main branch is never moved on a failed, skipped or
// timed-out check, or before the automatic final review passed where the task has one.
//
//   gitMergesIn       the `git merge`s a shell command runs, and the folder each runs in (cd, Set-Location, git -C)
//   withUpdates       a rebase, pull or merge in the helper's own branch that changed it counts as a change, so a
//                     check must pass again after it (`npm run test:quick -- --rebased`, MERGE-01), never every check
//                     again (owner's rule 2026-10-31)
//   typeCheckRequired a project whose own merge check is the type-check plus the nearest tests (it has `typecheck` and
//                     `test:quick` scripts, as Evani.App's own repo): a passing type-check must be among the checks after
//                     the latest change. A build, a list-only run or `test:quick -- --no-types` alone isn't enough there.
//   withBranchChanges the files the merged branch changes (git: mergeBranchCore.ts) as changes at the time they last
//                     changed on disk, so shell-only edits need a check after them too
//   workRootOf        the folder the helper works in (its worktree, or the project folder): its edits there count
//   mergeGateDecision allow, or refuse with what to do (fix and check again, or leave the main branch and report)
//
// Pure apart from the doneGateCore readers it reuses (node's path only). addinHooks.ts wires it into every helper's
// PreToolUse on every engine; tests/mergeOnGreen.test.mjs feeds it fake steps.

import path from 'node:path'
import { checkFacts, checkStillRunning, doneGateDecision, scratchIn, shellPart, type CheckFacts, type ToolEvent } from './doneGateCore'
import { MERGE_GATE_WORDS } from '../shared/workHabits'
import { BACKGROUND_CHECK_COUNTS } from '../shared/mergeOnGreen'
import { mergeLineCommitFirst, mergeLineWrongFolder } from '../shared/bible/merging'

const SHELL_TOOLS = new Set(['Bash', 'PowerShell'])
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

// ---- Reading a command ----

// Words of one simple command, with quotes taken off ("a b" and 'a b' stay one word).
function words(segment: string): string[] {
  const out: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  for (const m of segment.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3])
  return out
}

// The simple commands of a shell command line, split at `&&`, `||`, `;`, `|` and line ends outside quotes, with the
// text of heredocs fed to anything but a shell left out (shellPart). A commit or merge message (`-m "…"`) or a note
// written with `cat >> notes <<'EOF'` is never read as commands: a message line "git merge x" or a note saying
// "rebase onto m1" moved nothing (Evani.Dev worker a1dbd8a3c947a5030, 2026-11-23: a note it appended named
// `git rebase`, the gate took it for a branch update, and its passing `cargo xtask check --quick` stopped counting).
export function commandSegments(command: string): string[] {
  const s = shellPart(String(command ?? ''))
  const out: string[] = []
  let cur = ''
  let quote: string | null = null
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      cur += ch
      if (ch === '\\' && quote === '"' && i + 1 < s.length) cur += s[++i]
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      cur += ch
      continue
    }
    const two = s.slice(i, i + 2)
    if (two === '&&' || two === '||') {
      out.push(cur)
      cur = ''
      i++
      continue
    }
    if (ch === ';' || ch === '|' || ch === '\n') {
      out.push(cur)
      cur = ''
      continue
    }
    cur += ch
  }
  out.push(cur)
  return out.map((x) => x.trim()).filter(Boolean)
}

// Git Bash paths (/c/VibeArea/x) as Windows ones; others as they are.
export const fromPosix = (p: string): string => (process.platform === 'win32' && /^\/[a-z]\//i.test(p) ? `${p[1].toUpperCase()}:\\${p.slice(3).replace(/\//g, '\\')}` : p)
// A folder a command names as the shell would read it: `~`, `$VAR`, `${VAR}`, `%VAR%` and `$env:VAR` filled in from the
// environment (an unknown name stays as written). A helper's `cd "$LOCALAPPDATA/Evani.App-dev/…/my-worktree"` is the
// usual way to reach its worktree; read as a plain word it named a folder that does not exist, and its hand-in was not
// recognised (MERGE-04).
export function expandFolder(p: string, env: Record<string, string | undefined> = process.env): string {
  const get = (name: string): string | undefined => {
    const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase())
    return key ? env[key] : undefined
  }
  let out = p
  if (out === '~' || /^~[\\/]/.test(out)) out = (get('HOME') ?? get('USERPROFILE') ?? '~') + out.slice(1)
  return out.replace(/\$\{(\w+)\}|\$env:(\w+)|\$(\w+)|%(\w+)%/gi, (all, a, b, c, d) => get(a ?? b ?? c ?? d) ?? all)
}
const resolveDir = (from: string, to: string, env?: Record<string, string | undefined>): string => path.resolve(fromPosix(from), fromPosix(expandFolder(to, env)))
// A folder word the shell fills in from something Evani.App can't see (a variable it does not know, `$(…)`, a backtick):
// where the step lands is not known for certain.
const UNSURE_WORD = /\$\(|`|\$\{?[A-Za-z_]|\$env:|%[A-Za-z_]\w*%/i
const unsureWord = (to: string, env?: Record<string, string | undefined>): boolean => UNSURE_WORD.test(expandFolder(to, env))

const CD = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl', 'push-location'])
const GIT = /^git(?:\.exe)?$/i

export interface GitMerge {
  dir: string // where it runs
  command: string // that part of the command, for the log
  finishes?: boolean // `git merge --continue`: concludes a merge already in progress
  names?: string[] // what it merges: the words after `merge` that are no options
}

// Each git command in a shell command line: the folder it runs in (cd, Set-Location, git -C), its subcommand and the
// words after it. Only real commands count (commandSegments): never words inside a message or a note.
// gitDir / workTree: a repository named apart from the folder (GIT_DIR=…, `export GIT_DIR=…`, `$env:GIT_DIR = …`,
// `--git-dir`, `--work-tree`); unsure: a folder or repository word held something the shell fills in that Evani.App
// can't see. Variables set earlier in the same command line (`WT=/x; cd "$WT"`) are filled in.
interface GitCall { dir: string; sub: string; rest: string[]; raw: string; gitDir?: string; workTree?: string; unsure?: boolean }
const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s
function gitCallsIn(command: string, cwd: string): GitCall[] {
  let dir = cwd
  let unsureDir = false
  const local: Record<string, string | undefined> = {}
  const env = (): Record<string, string | undefined> => ({ HOME: process.env.USERPROFILE, ...process.env, ...local })
  const out: GitCall[] = []
  for (const raw of commandSegments(command)) {
    const w = words(raw.trim())
    // `export X=…` / `set X=…` / PowerShell `$X = …` / `$env:X = …`: kept for the rest of the line.
    const ps = /^\$(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+))\s*$/i.exec(raw.trim())
    if (ps) {
      local[ps[1]] = expandFolder(ps[2] ?? ps[3] ?? ps[4] ?? '', env())
      continue
    }
    if (w.length && (w[0] === 'export' || w[0].toLowerCase() === 'set')) w.shift()
    const prefix: Record<string, string> = {}
    while (w.length && ASSIGN.test(w[0])) {
      const [, name, value] = ASSIGN.exec(w.shift()!)!
      prefix[name] = expandFolder(value, env())
    }
    if (!w.length) {
      Object.assign(local, prefix) // a line of its own: it stays for the rest of the command
      continue
    }
    // `timeout 60 git …`, `env X=1 git …`, `nohup git …`: still that git step.
    const inner = unwrapped(w)
    if (inner !== w) {
      w.splice(0, w.length, ...inner)
      while (w.length && ASSIGN.test(w[0])) {
        const [, name, value] = ASSIGN.exec(w.shift()!)!
        prefix[name] = expandFolder(value, env())
      }
      if (!w.length) continue
    }
    const head = w[0].toLowerCase()
    if (CD.has(head)) {
      const to = w.slice(1).find((x) => !x.startsWith('-'))
      if (to) {
        unsureDir = unsureWord(to, env())
        dir = resolveDir(dir, to, env())
      }
      continue
    }
    if (!GIT.test(w[0])) continue
    const vars = { ...env(), ...prefix }
    let i = 1
    let at = dir
    let unsure = unsureDir
    let gitDir: string | undefined
    let workTree: string | undefined
    const named = (k: string): string | undefined => Object.entries({ ...local, ...prefix }).find(([n]) => n.toUpperCase() === k)?.[1]
    if (named('GIT_DIR')) gitDir = named('GIT_DIR')
    if (named('GIT_WORK_TREE')) workTree = named('GIT_WORK_TREE')
    while (i < w.length && w[i].startsWith('-')) {
      const eq = /^--(git-dir|work-tree)=(.*)$/.exec(w[i])
      if (w[i] === '-C' && w[i + 1]) {
        unsure = unsure || unsureWord(w[i + 1], vars)
        at = resolveDir(at, w[i + 1], vars)
        i += 2
      } else if (eq) {
        if (eq[1] === 'git-dir') gitDir = eq[2]
        else workTree = eq[2]
        i++
      } else if ((w[i] === '--git-dir' || w[i] === '--work-tree') && w[i + 1]) {
        if (w[i] === '--git-dir') gitDir = w[i + 1]
        else workTree = w[i + 1]
        i += 2
      } else if (w[i] === '-c' && w[i + 1]) i += 2
      else i++
    }
    if (gitDir !== undefined) unsure = unsure || unsureWord(gitDir, vars)
    if (workTree !== undefined) unsure = unsure || unsureWord(workTree, vars)
    if (i < w.length)
      out.push({
        dir: at,
        sub: w[i],
        rest: w.slice(i + 1),
        raw: raw.trim(),
        ...(gitDir !== undefined ? { gitDir: resolveDir(at, gitDir, vars) } : {}),
        ...(workTree !== undefined ? { workTree: resolveDir(at, workTree, vars) } : {}),
        ...(unsure ? { unsure: true } : {})
      })
  }
  return out
}

/** The `git merge`s in a shell command (never `--abort` or `--quit`), each with the folder it runs in. */
export function gitMergesIn(command: string, cwd: string): GitMerge[] {
  const out: GitMerge[] = []
  for (const g of gitCallsIn(command, cwd)) {
    if (g.sub !== 'merge') continue
    const rest = g.rest
    if (rest.some((x) => x === '--abort' || x === '--quit')) continue
    out.push({ dir: g.dir, command: g.raw.slice(0, 300), ...(rest.includes('--continue') ? { finishes: true } : {}), names: rest.filter((x) => !x.startsWith('-')) })
  }
  return out
}

// ---- Every way a git step can move a branch (the cross-project guard, mergeTargetCore.ts) ----

/**
 * One git step that can move a branch: where it runs, the repository it names apart from the folder (GIT_DIR,
 * --git-dir, --work-tree), and what it moves:
 *   moves 'head'      the branch checked out where it runs (merge, pull, cherry-pick, rebase, am, revert, reset, commit)
 *   moves [names]     those branches ('*': every branch; '?': not known from its words: update-ref --stdin, a push
 *                     with no refspec)
 *   into              push: the repository whose branches move, as written ('.', a folder, a remote's name); none: the
 *                     repository where it runs
 *   merge             a plain `git merge` (the merge gate and the line judge it as before)
 * A step that moves nothing (status, log, diff, a merge --abort, a plain branch or checkout) is none of these.
 */
export interface GitLanding {
  dir: string
  gitDir?: string
  workTree?: string
  unsure?: boolean
  sub: string
  command: string
  moves: 'head' | string[]
  into?: string
  from?: string[] // what it brings in, where its words name it (a branch or commit): the gate diffs it like a merge
  merge?: GitMerge
}

const HEAD_MOVES = new Set(['merge', 'pull', 'cherry-pick', 'rebase', 'am', 'revert', 'reset', 'commit', 'filter-branch'])
const STOPS = /^--(?:abort|quit)$/
// Options that take the next word as their value, per step (so the value is not read as a branch or a remote).
const VALUED: Record<string, RegExp> = {
  rebase: /^(?:--onto|-s|--strategy|-X|--strategy-option|-x|--exec|--empty|-r)$/,
  push: /^(?:-o|--push-option|--repo|--receive-pack|--exec)$/,
  fetch: /^(?:--depth|--deepen|--shallow-since|--shallow-exclude|-j|--jobs|--upload-pack|--negotiation-tip|--server-option|-o|--refmap)$/,
  branch: /^(?:-u|--set-upstream-to|--track)$/,
  'update-ref': /^-m$/,
  checkout: /^(?:--conflict|--pathspec-from-file)$/,
  switch: /^(?:--conflict)$/,
  worktree: /^(?:--reason)$/
}
function positionals(sub: string, rest: string[]): string[] {
  const out: string[] = []
  const valued = VALUED[sub]
  for (let i = 0; i < rest.length; i++) {
    const x = rest[i]
    if (x === '--') break
    if (x.startsWith('-') && x.length > 1) {
      if (valued?.test(x)) i++
      continue
    }
    out.push(x)
  }
  return out
}
const branchName = (ref: string): string => ref.replace(/^\+/, '').replace(/^refs\/heads\//, '')
// A refspec's destination (`src:dst` → dst; `src` → src), as a branch name; '' when it names no branch (a tag).
const destOf = (spec: string): string => {
  const s = spec.replace(/^\+/, '')
  const dst = s.includes(':') ? s.slice(s.indexOf(':') + 1) : s
  return /^refs\/(?!heads\/)/.test(dst) ? '' : branchName(dst)
}

/** Every git step in a shell command that can move a branch, with where it runs and what it moves. */
export function gitLandingsIn(command: string, cwd: string): GitLanding[] {
  const out: GitLanding[] = []
  for (const g of gitCallsIn(command, cwd)) {
    const rest = g.rest
    const base = { dir: g.dir, ...(g.gitDir ? { gitDir: g.gitDir } : {}), ...(g.workTree ? { workTree: g.workTree } : {}), ...(g.unsure ? { unsure: true } : {}), sub: g.sub, command: g.raw.slice(0, 300) }
    const pos = positionals(g.sub, rest)
    let moves: GitLanding['moves'] | null = null
    let into: string | undefined
    let from: string[] = []
    if (HEAD_MOVES.has(g.sub)) {
      if (rest.some((x) => STOPS.test(x))) continue
      // `git reset` with no commit, or with paths only, moves nothing; a mode or a commit moves the branch.
      if (g.sub === 'reset' && !rest.some((x) => /^--(?:hard|soft|mixed|keep|merge)$/.test(x)) && !pos.length) continue
      if (g.sub === 'commit' && rest.includes('--dry-run')) continue
      // `git rebase <upstream> <branch>` checks out and moves <branch> first.
      moves = g.sub === 'rebase' && pos.length >= 2 ? [branchName(pos[1])] : 'head'
      const onto = rest.indexOf('--onto')
      if (g.sub === 'merge' || g.sub === 'cherry-pick') from = pos
      else if (g.sub === 'rebase') from = onto >= 0 && rest[onto + 1] ? [rest[onto + 1]] : pos.slice(0, 1)
      else if (g.sub === 'reset') from = pos.slice(0, 1)
    } else if (g.sub === 'update-ref') {
      if (rest.includes('--stdin')) moves = ['?']
      else if (pos[0] && !rest.includes('-d')) {
        moves = [branchName(pos[0])]
        from = pos.slice(1, 2)
      } else if (pos[0]) moves = [branchName(pos[0])]
    } else if (g.sub === 'branch') {
      if (rest.some((x) => /^(?:-[fMCmc]|--force|--move|--copy)$/.test(x) || /^-[a-zA-Z]*[fMC][a-zA-Z]*$/.test(x)) && pos.length) {
        const renames = rest.some((x) => /^-[mMcC]$|^--(?:move|copy)$/.test(x))
        moves = [branchName(renames ? pos[pos.length - 1] : pos[0])]
        from = renames ? pos.slice(0, -1) : pos.slice(1, 2)
      }
    } else if (g.sub === 'checkout' || g.sub === 'switch') {
      const at = rest.findIndex((x) => x === '-B' || (g.sub === 'switch' && (x === '-C' || x === '--force-create')))
      if (at >= 0 && rest[at + 1]) {
        moves = [branchName(rest[at + 1])]
        from = rest.slice(at + 2).filter((x) => !x.startsWith('-')).slice(0, 1)
      }
    } else if (g.sub === 'worktree' && rest[0] === 'add') {
      const at = rest.indexOf('-B')
      if (at >= 0 && rest[at + 1]) moves = [branchName(rest[at + 1])]
    } else if (g.sub === 'push') {
      into = pos[0] ?? '?'
      const specs = pos.slice(1)
      moves = rest.some((x) => x === '--all' || x === '--mirror' || x === '--branches') ? ['*'] : specs.length ? specs.map(destOf).filter(Boolean) : ['?']
      from = specs.map((x) => x.replace(/^\+/, '').split(':')[0]).filter(Boolean)
      if (Array.isArray(moves) && !moves.length) moves = null // tags only
    } else if (g.sub === 'fetch') {
      // Only a refspec with a destination moves a branch of this repository (`git fetch . feat:main`).
      const dests = pos.slice(1).filter((s) => s.includes(':')).map(destOf).filter(Boolean)
      if (dests.length) {
        moves = dests
        if (pos[0] === '.') from = pos.slice(1).filter((x) => x.includes(':')).map((x) => x.replace(/^\+/, '').split(':')[0]).filter(Boolean)
      }
    }
    if (moves === null) continue
    out.push({ ...base, moves, ...(into !== undefined ? { into } : {}), ...(from.length ? { from } : {}), ...(g.sub === 'merge' ? { merge: { dir: g.dir, command: g.raw.slice(0, 300), ...(rest.includes('--continue') ? { finishes: true } : {}), names: rest.filter((x) => !x.startsWith('-')) } } : {}) })
  }
  return out
}

// ---- The merge line's hand-in (MERGE-04) ----

const PACKAGE_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'npm.cmd', 'pnpm.cmd', 'yarn.cmd'])

// The words a command can sit behind and still be that command (`timeout 600 npm run merge:hand-in`, `env X=1 npm …`): taken
// off so the hand-in is seen. On 2026-11-28 `cd … && timeout 600 npm run merge:hand-in` went past the hook unseen, ran, and
// told its helper the line was "not running for this project here" while the line was merging another branch.
const WRAPPERS = new Set(['timeout', 'env', 'nice', 'nohup', 'time', 'command', 'exec', 'stdbuf'])
const WRAPPER_VALUED = /^(?:-[ksnu]|--kill-after|--signal|--adjustment|--unset|-[ioe])$/
function unwrapped(w: string[]): string[] {
  let out = w
  for (let guard = 0; guard < 8 && out.length && WRAPPERS.has(out[0].toLowerCase()); guard++) {
    const head = out[0].toLowerCase()
    let i = 1
    // Its options (`timeout -k 5s --signal=KILL`, `nice -n 10`, `env -i`), and their values where they take one.
    while (i < out.length && out[i].startsWith('-')) i += WRAPPER_VALUED.test(out[i]) ? 2 : 1
    if (head === 'timeout' && i < out.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(out[i])) i++ // its duration
    while (i < out.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(out[i])) i++ // env X=1 …
    out = out.slice(i)
  }
  return out
}

// Git steps that move the checked-out branch's commit (never a read: status, log, diff, show, rev-parse).
const BRANCH_MOVES = new Set(['commit', 'rebase', 'reset', 'cherry-pick', 'am', 'pull', 'revert', 'checkout', 'switch', 'merge'])
const NODE = /^node(?:\.exe)?$/i
const LINE_SCRIPT = /(?:^|[\\/])merge-line\.mjs$/

// npm's own options that take the next word as their value (`--loglevel silent`, `-w pkg`); `--x=y` carries its own.
const RUNNER_VALUED = /^(?:--loglevel|--workspace|-w|--userconfig|--registry|--script-shell)$/

/** The script a package runner's words run (`run -s merge:hand-in` → merge:hand-in): its own options skipped. */
function runnerScript(rest: string[]): string | undefined {
  for (let i = 0; i < rest.length; i++) {
    const x = rest[i]
    if (x === 'run' || x === 'run-script') continue
    if (x === '--') return rest[i + 1]
    if (x.startsWith('-')) {
      if (RUNNER_VALUED.test(x)) i++
      continue
    }
    return x
  }
  return undefined
}

/**
 * The merge line's hand-in commands in a shell command (`npm run merge:hand-in`, `node scripts/merge-line.mjs hand-in`),
 * each with the folder it runs in (cd, Set-Location). Only real commands count, never words in a message or a note.
 */
export function handInsIn(command: string, cwd: string): { dir: string; command: string }[] {
  let dir = cwd
  const out: { dir: string; command: string }[] = []
  for (const raw of commandSegments(command)) {
    const w0 = words(raw.trim())
    while (w0.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w0[0])) w0.shift()
    const w = unwrapped(w0)
    if (!w.length) continue
    const head = w[0].toLowerCase()
    if (CD.has(head)) {
      const to = w.slice(1).find((x) => !x.startsWith('-'))
      if (to) dir = resolveDir(dir, to)
      continue
    }
    // `npm --prefix <folder> run merge:hand-in` (also -C, --cwd) runs in that folder.
    let at = dir
    const rest: string[] = []
    for (let i = 1; i < w.length; i++) {
      const flag = /^(--prefix|--cwd|-C)(?:=(.*))?$/.exec(w[i])
      if (!flag) { rest.push(w[i]); continue }
      const to = flag[2] ?? w[++i]
      if (to) at = resolveDir(at, to)
    }
    const viaNpm = PACKAGE_RUNNERS.has(head) && runnerScript(rest) === 'merge:hand-in'
    const script = NODE.test(w[0]) ? w.findIndex((x) => LINE_SCRIPT.test(x)) : -1
    if (viaNpm) out.push({ dir: at, command: raw.trim().slice(0, 300) })
    else if (script > 0 && w[script + 1] === 'hand-in') out.push({ dir, command: raw.trim().slice(0, 300) })
  }
  return out
}

/** A merge command's own message (its `-m "…"`, first line), for the line's merge commit; undefined when it has none. */
export function mergeMessageOf(command: string): string | undefined {
  const m = /(?:^|\s)(?:-m|--message)(?:=|\s+)(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/.exec(String(command ?? ''))
  const text = (m?.[1] ?? m?.[2] ?? '').replace(/\\(.)/g, '$1').split(/\r?\n/)[0].trim()
  return text || undefined
}

// ---- The helper's steps ----

// A step that brought other work into the helper's own branch: a rebase, pull, merge, cherry-pick or am that went
// through and wasn't already up to date (or a rebase --continue that finished one). Never merge-base or merge-tree,
// and never those words inside a commit message or a note (commandSegments).
const UPDATES = new Set(['rebase', 'pull', 'merge', 'cherry-pick', 'am'])
const NOTHING_NEW = /\b(?:already up[ -]to[ -]date|is up to date|up to date\.|nothing to commit|no rebase in progress)\b/i
const ABORTS = /^--(?:abort|quit|skip)$/

/** Does this command run a git step that can bring other work into the branch (whatever its result)? */
export const updatesBranch = (command: string): boolean =>
  gitCallsIn(command, '.').some((g) => UPDATES.has(g.sub) && !g.rest.some((x) => ABORTS.test(x)))

/** The helper's steps with each branch update that changed something turned into a change in `root` (so the
 *  checks that count are the ones after it). */
export function withUpdates(events: readonly ToolEvent[], root: string): ToolEvent[] {
  return events.map((e) => {
    if (!SHELL_TOOLS.has(e.name) || !e.result || e.result.error) return e
    const command = String(e.input.command ?? '')
    if (!updatesBranch(command) || NOTHING_NEW.test(e.result.text)) return e
    return { id: e.id, name: 'Edit', input: { file_path: path.join(root, '.git-branch-update') }, result: { error: false, text: 'branch updated' }, ...(e.at !== undefined ? { at: e.at } : {}) }
  })
}

// ---- What the merge really brings in (git) ----
// A helper that changed files only with shell commands (sed -i, a heredoc, a script, git apply, a checkout from another
// branch, a generator) showed the gate no change, so its merge needed no check (found 2026-11-23 by helper
// ad0c50320c78539f1 while fixing the worktree merge gate). Git decides it now: the files the merged branch changes since
// its merge base (mergeBranchCore.ts branchChangesAsync), and when the last of them changed on disk in the worktree that
// has the branch checked out. Those changes join the helper's steps at that time, so a check counts only if it started
// after them. With no such worktree the time isn't known: they go before every step, so a passing check anywhere in its
// run is needed. Stricter only: the Edit and Write steps still count as before, and an empty or notes-only diff adds nothing.

export interface BranchChanges {
  files: readonly string[] // the merge's changed files, as git names them (relative to the repository's top)
  lastChangeAt: number | null // when the last of them changed on disk in the merged branch's worktree (ms); null: not known
}

/** The helper's steps with the merged branch's real changes (no docs or scratch files) placed among them by time, as
 *  files in `root` (its work folder: any checkout of the repository names them alike). */
export function withBranchChanges(events: readonly ToolEvent[], branch: BranchChanges | null | undefined, root: string): ToolEvent[] {
  if (!branch) return [...events]
  const files = branch.files.map((f) => path.resolve(root, f)).filter((f) => realChangeIn(root, f))
  if (!files.length) return [...events]
  // Before the first step that started after the last change (a step started at that very moment counts as before it);
  // no step after it: at the end. Unknown, or none of its steps has a time (a transcript without them): at the start.
  const t = events.some((e) => e.at !== undefined) ? branch.lastChangeAt : null
  const at = t === null ? 0 : (() => { const i = events.findIndex((e) => e.at !== undefined && e.at > t); return i < 0 ? events.length : i })()
  const changes: ToolEvent[] = files.map((file, k) => ({ id: `git-branch-change-${k}`, name: 'Edit', input: { file_path: file }, result: { error: false, text: 'changed on the merged branch' }, ...(t !== null ? { at: t } : {}) }))
  return [...events.slice(0, at), ...changes, ...events.slice(at)]
}

const inside = (folder: string, file: string): boolean => {
  const f = path.resolve(folder).toLowerCase()
  const x = path.resolve(folder, file).toLowerCase()
  return x === f || x.startsWith(f.endsWith(path.sep) ? f : f + path.sep)
}

// A real change in that folder: not a note or doc, and not Evani.App's scratch space there (.evani/tmp, .evani/shots),
// which the done gate doesn't count either (doneGateCore.ts checkFacts). A helper keeping its notes in the project's
// .evani/tmp while it works in a worktree on another drive was judged in the project folder, where it had changed
// nothing, instead of its worktree (2026-11-23, Evani.Dev worker a1dbd8a3c947a5030).
const DOC_FILE = /\.(md|mdx|markdown|txt|rst|adoc)$/i
export const realChangeIn = (folder: string, file: string): boolean => !!file && inside(folder, file) && !DOC_FILE.test(file) && !scratchIn(file, folder)

/**
 * The folder the helper works in. `merged`: the worktree that has the branch being merged checked out, when one has
 * (the branch decides, wherever the worktree lives, another drive included). Else the candidate holding most of its
 * real changes (its worktree), else the first (the project).
 */
export function workRootOf(events: readonly ToolEvent[], candidates: readonly string[], merged?: string | null): string {
  if (merged) return merged
  let best = candidates[0]
  let most = 0
  for (const c of candidates) {
    const n = events.filter((e) => EDIT_TOOLS.has(e.name) && e.result && !e.result.error && realChangeIn(c, String(e.input.file_path ?? e.input.notebook_path ?? ''))).length
    if (n > most) {
      best = c
      most = n
    }
  }
  return best
}

export interface WorktreeBranch { folder: string; branch: string | null; head: string | null }

/** The worktree (of the project's own git worktrees) whose checked-out branch or commit a merge names, if any. */
export function mergedWorktree(merges: readonly GitMerge[], trees: readonly WorktreeBranch[]): string | null {
  const names = merges.flatMap((m) => m.names ?? []).map((n) => n.replace(/^refs\/heads\//, ''))
  for (const t of trees) {
    if (t.branch && names.includes(t.branch)) return t.folder
    if (t.head && names.some((n) => /^[0-9a-f]{7,40}$/i.test(n) && t.head!.toLowerCase().startsWith(n.toLowerCase()))) return t.folder
  }
  return null
}

/**
 * The worktree whose branch one `git merge` hands to the merge line (MERGE-04): the project's own worktree that has the
 * named branch checked out, never the project folder and never the main branch. `explicit`: the worktree the hand-in
 * command ran in. The list names a branch and no commit (a worktree's HEAD file says `ref: …`), so the caller asks git
 * for the commit there. Null: no one branch to take (a merge being concluded, two branches at once, a commit id, a
 * branch with no worktree of its own): that merge goes on as before.
 */
export function handInTree(merges: readonly GitMerge[], trees: readonly WorktreeBranch[], o: { project: string; main: string | null; explicit?: WorktreeBranch | null }): WorktreeBranch | null {
  if (!o.main || merges.length !== 1 || merges[0].finishes) return null
  const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
  const names = (merges[0].names ?? []).map((n) => n.replace(/^refs\/heads\//, ''))
  const found = o.explicit ? [o.explicit] : trees.filter((t) => !!t.branch && names.includes(t.branch) && !same(t.folder, o.project))
  const tree = found.length === 1 ? found[0] : null
  if (!tree?.branch || tree.branch === o.main || same(tree.folder, o.project)) return null
  return tree
}

/**
 * The hand-in command (`npm run merge:hand-in`) as the one hand-in (MERGE-04): the worktree it hands in, and the merge it
 * stands for, judged by the same gate as any merge of that branch into the main branch (checks after the last change,
 * the final review, the type-check). The worktree is the one the command runs in, else the one the helper's shell is in
 * (`cwd`): a folder the command's words could not name (a variable, a link) never lets it pass unrecognised.
 *   null     the command is not a hand-in
 *   refuse   a hand-in that names no worktree of this project (the project folder itself, a folder that is none): the
 *            words for the helper, who is refused instead of being told afterwards that its branch was never taken
 *   tree + merges   the hand-in: `merges` is what the gate judges
 */
export type HandInTarget = { tree: WorktreeBranch; merges: GitMerge[] } | { refuse: string }
export function handInTarget(command: string, cwd: string, trees: readonly WorktreeBranch[], project: string): HandInTarget | null {
  const asks = handInsIn(command, cwd)
  if (!asks.length) return null
  // A commit (or another git step that moves the branch) in the same step: the branch is read before the step runs, so the
  // line would take the commit before it and the command would then say the new one is "not in the merge line" (2026-11-28,
  // feat/social-link-settings: `git commit … && npm run merge:hand-in`). Refused: the hand-in is its own step.
  const moves = gitCallsIn(command, cwd).find((g) => BRANCH_MOVES.has(g.sub))
  if (moves) return { refuse: mergeLineCommitFirst(`git ${moves.sub}`) }
  const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
  const inside = (folder: string, file: string) => { const f = path.resolve(folder).toLowerCase(); const x = path.resolve(file).toLowerCase(); return x === f || x.startsWith(f + path.sep) }
  const own = trees.filter((t) => !!t.branch && !same(t.folder, project))
  for (const dir of [asks[0].dir, cwd]) {
    const tree = own.find((t) => inside(t.folder, dir))
    if (tree) return { tree, merges: [{ dir: project, command: asks[0].command, names: [tree.branch!] }] }
  }
  return { refuse: mergeLineWrongFolder(asks[0].dir) }
}

/** The facts the gate judges: the helper's steps in its own work folder, branch updates counted as changes, and the
 *  files the merged branch changes (git, `branch`) as changes at the time they last changed. */
export function mergeFacts(events: readonly ToolEvent[], candidates: readonly string[], merged?: string | null, branch?: BranchChanges | null): CheckFacts {
  const root = workRootOf(events, candidates, merged)
  return checkFacts(withUpdates(withBranchChanges(events, branch, root), root), root)
}

// ---- The decision ----

export type { MergeRefusal } from '../shared/bible/merging'
import type { MergeRefusal, MergeCheckName } from '../shared/bible/merging'

// A type-check: the quick check (it runs the type-check first; NOT_A_CHECK already leaves out `--list` and `--no-types`),
// the project's typecheck script, tsc itself, or the release gate.
export const TYPECHECK_RE = /\btest:quick\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:typecheck|type-check)\b|\btsc\b|\brelease:gate\b/i

/** Does this project's merge need a passing type-check? Its package.json scripts (Evani.App's repo: yes; most: no). */
export const typeCheckRequired = (scripts: Record<string, unknown> | null | undefined): boolean =>
  !!scripts && typeof scripts.typecheck === 'string' && typeof scripts['test:quick'] === 'string'

export interface MergeGateInput {
  merges: readonly GitMerge[]
  intoMain: (dir: string) => boolean // the branch checked out there is the project's main working branch
  facts: CheckFacts | null // null: none of its steps were seen (no check either)
  review?: string | null // why the automatic final review hasn't passed (null or unset: passed, or it has none)
  typeCheck?: boolean // a passing type-check must be among its checks after its latest change (typeCheckRequired)
  // Project sync (review 4, SF-7): this helper works for a job typed on the owner's other PC, in that job's own work
  // folder. Its merges count only inside that folder: nothing of the job is merged into this PC's project.
  syncWork?: string | null
  // The project's own check (orchestratorUnstickCore.ts mergeCheckFor), so a refusal names it: `cargo xtask check
  // --quick` in a Rust repo, never `npm run test:quick` there. It only changes the words: any passing check after the
  // latest change counts, as before.
  check?: MergeCheckName | null
}

export type MergeGateResult = { allow: true; intoMain: boolean; flaky?: string[] } | { allow: false; why: MergeRefusal; reason: string }

import { WHY, MERGE_GATE_NEXT, mergeRefusalText } from '../shared/bible/merging' // words: the Evani Bible
export { MERGE_GATE_NEXT, mergeRefusalText }



// Green: a check passed after its latest change (or it fails only in someone else's files), or it changed nothing and
// its latest check, if any, didn't fail.
// With `typeCheck`, a type-check (TYPECHECK_RE) must be among the checks that passed after its latest change.
function checkVerdict(facts: CheckFacts | null, typeCheck = false): MergeRefusal | null {
  if (!facts) return 'unchecked'
  const check = doneGateDecision({ enabled: false, facts, stopHookActive: false }).check
  if (!check) return 'unchecked'
  if (check.state === 'passed' || check.state === 'others') {
    if (typeCheck && facts.changed.length && !facts.checks.some((c) => !c.denied && !c.pending && (c.ok || c.others) && TYPECHECK_RE.test(c.command))) return 'untyped'
    return null
  }
  if (check.state === 'failing') return 'failing'
  if (check.state === 'none') {
    const last = facts.checks.filter((c) => !c.denied).at(-1)
    if (last?.pending) return 'running'
    return last && !last.ok && !last.others ? 'failing' : null
  }
  if (checkStillRunning(check)) return 'running'
  return facts.checks.at(-1)?.denied ? 'refused' : 'unchecked'
}

// A branch project sync made for a job that another PC typed and this PC runs: evani-sync/<the job's id>.
export const SYNC_JOB_BRANCH = /(?:^|[\/:])evani-sync\/[0-9a-f]{32}(?![0-9a-f])/

// A merge that would bring a synced job's work into this PC's own project (review 4, SF-7): any merge outside the
// job's own work folder by a helper that works for such a job, and any merge anywhere else that names such a job's
// branch. That work goes back to the PC it was typed on, where the owner brings it in; here it is never merged,
// green checks or not.
export function syncJobMerge(merges: readonly GitMerge[], syncWork?: string | null): boolean {
  const inWork = (dir: string): boolean => !!syncWork && inside(syncWork, dir)
  return merges.some((m) => !inWork(m.dir) && (!!syncWork || (m.names ?? []).some((n) => SYNC_JOB_BRANCH.test(n))))
}

export function mergeGateDecision(i: MergeGateInput): MergeGateResult {
  if (syncJobMerge(i.merges, i.syncWork)) return { allow: false, why: 'sync-job', reason: mergeRefusalText('sync-job') }
  const intoMain = i.merges.some((m) => i.intoMain(m.dir))
  if (!intoMain) return { allow: true, intoMain: false }
  const why = checkVerdict(i.facts, !!i.typeCheck) ?? (i.review ? 'review' : null)
  if (why) return { allow: false, why, reason: mergeRefusalText(why, i.review, i.check) }
  // A green run may name test files that were unreliable under load (passed on a lone re-run): allowed, and listed for the report.
  const flaky = [...new Set((i.facts?.checks ?? []).flatMap((c) => (c.ok ? c.flaky ?? [] : [])))]
  return { allow: true, intoMain: true, ...(flaky.length ? { flaky } : {}) }
}
