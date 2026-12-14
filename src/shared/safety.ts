// Safety: how much Evani.App may allow by itself when Claude asks permission for
// a step while you're away ("I'm away") or during Burn mode, and your own
// safety guide: instructions in your words that every agent is given.
//
//   Level (one setting, next to "I'm away"):
//     ask       Ask me for everything: nothing is allowed by itself (as before:
//               refused while you're away, declined in Burn mode)
//     low       Allow low-risk: reading, and editing files inside the project
//     most      Allow most: also running commands, and the internet
//     all       Allow all except irreversible: also outside the project folder
//   Never allowed by itself, at any level: anything that can't be undone or
//   goes outward (deleting, discarding work, committing or pushing, publishing,
//   deploying, sending messages, spending money, changing Windows settings,
//   restarting Evani.App), and any step Evani.App can't place.
//
//   A project on Bypass permissions wins over the level for its ordinary steps
//   (src/shared/bypass.ts): they never wait for you there.
//
//   Each permission request is sorted into one of six kinds of step
//   (stepCategory), from its tool and what it acts on.
//
//   The guide is yours: written and saved only in Settings (never by an agent,
//   a tool or EVANI AI; src/main/safety.ts keeps it sealed). A project can have its
//   own, used instead of the general one.
//
// Pure (types and pure helpers only), so the main process, the window and the
// tests share it (tests/safety.test.mjs).

import { askKinds, type AskKind } from './away'
import { REASONS, classifyCommand, type CommandShell } from './tessCommand'
import { safetyGuideText } from './bible/owner' // words: the Evani Bible

export type SafetyLevel = 'ask' | 'low' | 'most' | 'all'
export const SAFETY_LEVELS: readonly SafetyLevel[] = ['ask', 'low', 'most', 'all']
export const DEFAULT_SAFETY_LEVEL: SafetyLevel = 'ask'

export const isSafetyLevel = (v: unknown): v is SafetyLevel => typeof v === 'string' && (SAFETY_LEVELS as readonly string[]).includes(v)

export type SafetyCategory = 'read' | 'edit' | 'command' | 'web' | 'outside' | 'irreversible'
export const SAFETY_CATEGORIES: readonly SafetyCategory[] = ['read', 'edit', 'command', 'web', 'outside', 'irreversible']

export const CATEGORY_LABEL: Record<SafetyCategory, string> = {
  read: 'Reading files and looking things up',
  edit: 'Editing files in the project',
  command: 'Running commands (builds, tests, scripts)',
  web: 'The internet (web pages, downloads, the browser)',
  outside: 'Anything outside the project folder',
  irreversible: "Things that can't be undone or go outward (deleting, committing, publishing, sending, paying)"
}

const ALLOWS: Record<SafetyLevel, readonly SafetyCategory[]> = {
  ask: [],
  low: ['read', 'edit'],
  most: ['read', 'edit', 'command', 'web'],
  all: ['read', 'edit', 'command', 'web', 'outside']
}

export const SAFETY_LEVEL_INFO: Record<SafetyLevel, { label: string; short: string; description: string }> = {
  ask: {
    label: 'Ask me for everything',
    short: 'asks you for every step',
    description:
      "Nothing is allowed by itself. While you're away, steps that need your permission are refused, and Burn mode skips them. " +
      "A project on Bypass permissions still doesn't stop to ask; it asks only before publishing to a live website or publishing a package, or making a payment."
  },
  low: {
    label: 'Allow low-risk',
    short: 'allows reading and editing in the project',
    description: 'Reading files and editing files inside the project are allowed by themselves. Everything else still waits for you.'
  },
  most: {
    label: 'Allow most',
    short: 'allows most steps inside the project',
    description: 'Also running commands (builds, tests, scripts) and using the internet. Anything outside the project folder still waits for you.'
  },
  all: {
    label: "Allow all except what can't be undone",
    short: "allows everything except what can't be undone",
    description: "Everything except steps that can't be undone or go outward: deleting, committing or pushing, publishing, sending messages, spending money."
  }
}

export const allowsCategory = (level: SafetyLevel, category: SafetyCategory): boolean => category !== 'irreversible' && ALLOWS[level].includes(category)

export const allowedCategories = (level: SafetyLevel): SafetyCategory[] => SAFETY_CATEGORIES.filter((c) => allowsCategory(level, c))

// "Safety: allows reading and editing in the project" (next to "I'm away").
export const safetyStatusText = (level: SafetyLevel): string => `Safety: ${SAFETY_LEVEL_INFO[level].short}`

// ---- What kind of step a permission request is ----

export interface SafetyStep {
  tool: string
  category: SafetyCategory
  why: string // plain words
}

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'TodoWrite', 'TodoRead', 'Task', 'Agent', 'ExitPlanMode', 'BashOutput', 'ListMcpResourcesTool', 'ReadMcpResourceTool'])
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const SHELL_TOOLS: Record<string, CommandShell> = { Bash: 'powershell', PowerShell: 'powershell' }
const WEB_TOOLS = new Set(['WebFetch', 'WebSearch'])
const CHROME = /^mcp__claude-in-chrome__/

// Whatever a reason list says that can't be undone or goes outward.
const IRREVERSIBLE_REASONS = new Set<string>([REASONS.deletes, REASONS.discards, REASONS.outward, REASONS.kills, REASONS.registry, REASONS.system, REASONS.power, REASONS.permissions, REASONS.hidden, REASONS.git, REASONS.claude])

const norm = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
export function insideFolder(folder: string, file: string): boolean {
  if (!folder || !file) return false
  const root = norm(folder)
  const target = norm(file)
  if (/^[a-z]:\\|^\\\\/.test(target)) return target === root || target.startsWith(`${root}\\`)
  // A relative path: inside, unless it climbs out.
  return !target.split('\\').includes('..')
}

const pathOf = (input: Record<string, unknown>): string => String(input.file_path ?? input.notebook_path ?? input.path ?? '')

// ---- The project's own work folders ----
// Helpers do the owner's authorised work in working copies of the project (its git worktrees, such as
// C:\VibeArea\evani-app-t9 next to the project) and in Evani.App's dev work folder for it. Steps there are the
// project's own work, not "outside the project": an edit or a test run in a helper's worktree is as undoable as
// one in the project folder (the owner, 2026-10-29: "why am i seeing these"). The main process says which folders
// they are (src/main/workFolders.ts); with none given (tests, the window) only the project folder counts.
export type WorkFolderSource = (projectPath: string) => readonly string[]
let workFolderSource: WorkFolderSource | null = null
export function setWorkFolderSource(fn: WorkFolderSource | null): void {
  workFolderSource = fn
}
export function workFoldersOf(projectPath: string): string[] {
  if (!projectPath || !workFolderSource) return []
  try {
    return workFolderSource(projectPath).filter((f) => typeof f === 'string' && /^[a-z]:[\\/]|^\\\\/i.test(f))
  } catch {
    return []
  }
}
const ABSOLUTE = /^[a-z]:[\\/]|^\\\\/i
/** Inside the project folder or one of its work folders (a work folder only for full paths). */
export function insideProject(projectPath: string, file: string): boolean {
  if (insideFolder(projectPath, file)) return true
  return ABSOLUTE.test(file) && workFoldersOf(projectPath).some((f) => insideFolder(f, file))
}

// Evani.App's own helper scripts (its data folder's tools, such as run-low.mjs, which every agent is told to start
// heavy work with): running one reads nothing private and changes nothing there.
const EVANI_TOOL = /(appdata[\\/]+roaming|\$\{?env:appdata\}?|%appdata%|\$\{?appdata\}?)[\\/]+["']?evani\.app[\\/]+tools[\\/]+[\w.-]+\.(mjs|cjs|js)\b/gi
const isEvaniTool = (p: string): boolean => new RegExp(EVANI_TOOL.source, 'i').test(p)

// ---- Folders a command names ----
// The paths a command line names that may lie outside the project: Windows
// (C:\ or C:/), Git Bash drives (/c/...), network shares (\\server), your home
// (~, $HOME, %USERPROFILE%), the usual Unix folders (/tmp, /usr...) and
// relative paths that climb (..). Flags like /c or /IM, URLs and /dev/null aren't paths.
const UNIX_ROOTS = /^\/(tmp|usr|etc|var|home|root|mnt|opt|bin|sbin|proc|sys|users|volumes|private|lib|srv|boot)(\/|$)/i
const HOME = /^(~|\$home\b|\$\{home\}|\$env:userprofile\b|%userprofile%|\$env:home\b)/i
const HARMLESS = /^\/dev\/(null|stdout|stderr|stdin|tty)$/i

function pathLike(t: string): boolean {
  if (HARMLESS.test(t)) return false
  return /^[a-z]:[\\/]/i.test(t) || /^\\\\[^\\]/.test(t) || /^\/[a-z]\/./i.test(t) || UNIX_ROOTS.test(t) || HOME.test(t) || /(^|[\\/])\.\.([\\/]|$)/.test(t)
}

export function commandPaths(command: string): string[] {
  const out: string[] = []
  for (const m of command.matchAll(/"([^"]*)"|'([^']*)'|([^\s"'|;&<>()]+)/g)) {
    let t = (m[1] ?? m[2] ?? m[3] ?? '').trim()
    const flag = /^-{1,2}[\w-]+[=:](.+)$/.exec(t) // --out=C:/x
    if (flag) t = flag[1]
    if (t && pathLike(t)) out.push(t)
  }
  return out
}

// A path as a Windows path from the project folder, '..' worked out; null: outside for sure (home, Unix folders).
function resolveFrom(folder: string, p: string): string | null {
  if (HOME.test(p) || UNIX_ROOTS.test(p)) return null
  let abs = p
  const drive = /^\/([a-z])(\/.*)?$/i.exec(p)
  if (drive) abs = `${drive[1]}:${drive[2] ?? '\\'}`
  else if (!/^[a-z]:[\\/]/i.test(p) && !/^\\\\/.test(p)) abs = `${folder}\\${p}`
  const unc = abs.startsWith('\\\\')
  const parts: string[] = []
  for (const part of abs.split(/[\\/]+/)) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (parts.length <= 1) return null // above the drive
      parts.pop()
    } else parts.push(part)
  }
  return (unc ? '\\\\' : '') + parts.join('\\')
}

// A command line's parts, in the order they run: split at ; && || and new lines (not inside quotes).
function commandParts(command: string): string[] {
  const parts: string[] = []
  let cur = ''
  let quote = ''
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (quote) {
      if (c === quote) quote = ''
      cur += c
    } else if (c === '"' || c === "'") {
      quote = c
      cur += c
    } else if (c === ';' || c === '\n' || ((c === '&' || c === '|') && command[i + 1] === c)) {
      parts.push(cur)
      cur = ''
      if (c !== ';' && c !== '\n') i++
    } else cur += c
  }
  parts.push(cur)
  return parts.map((p) => p.trim()).filter(Boolean)
}

const CD = /^(cd|chdir|pushd|set-location|sl)$/i
const SHELL_VARIABLE = /\$(\{?[A-Za-z_]|\d|\()|%[A-Za-z_][A-Za-z0-9_]*%/

// The folder a part moves into (`cd platform`), from `base`; null when it can't be placed
// (a variable, a subshell or block whose cd doesn't last, a flag it doesn't know), undefined when it isn't a cd.
function cdTarget(part: string, base: string | null): string | null | undefined {
  const words = [...part.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? '')
  const lead = words[0] ?? ''
  const bare = lead.replace(/^[({]+/, '')
  if (!CD.test(bare)) return undefined
  if (bare !== lead || base === null) return null
  const args = words.slice(1).filter((w) => !/^\/d$/i.test(w) && w !== '--')
  const arg = args[0]
  if (!arg || args.length > 1 || arg.startsWith('-') || SHELL_VARIABLE.test(arg)) return null
  return resolveFrom(base, arg)
}

// Whether a command names any folder or file outside the project folder. Paths are taken
// from the folder the command is in at that point: after `cd platform`, `../x` is in the project.
// `skip`: paths that don't count (writesOutside skips scratch and temp folders).
export function commandLeavesFolder(command: string, projectPath: string, skip?: (path: string) => boolean): boolean {
  if (!projectPath) return true
  const roots = [projectPath, ...workFoldersOf(projectPath)].map(norm)
  const inside = (abs: string | null) => {
    if (abs === null) return false
    const target = norm(abs)
    return roots.some((root) => target === root || target.startsWith(`${root}\\`))
  }
  let base: string | null = projectPath
  for (const part of commandParts(command)) {
    for (const p of commandPaths(part)) {
      if (skip?.(p)) continue
      // After a cd that can't be placed, only a full path can be placed.
      const absolute = /^[a-z]:[\\/]|^\\\\|^\/[a-z]\//i.test(p)
      if (!inside(base === null && !absolute ? null : resolveFrom(base ?? projectPath, p))) return true
    }
    const moved = cdTarget(part, base)
    if (moved !== undefined) base = moved
  }
  return false
}

// ---- Shell steps that destroy things ----
// The plain-words scan (away.ts) reads "delete", "overwrite", "truncate" anywhere in a command, so an
// ordinary in-project edit whose new code says `watchers.delete(fn)` read as "deletes things". In-project
// edits (string replacement, a redirect, Set-Content, Out-File, sed -i, the editor tools) can be undone
// from git, so for commands the delete reading comes from what the command does instead: the command
// reader's deletes and discards, the step shapes below, writes outside the project (scratch and temp
// folders aside) and anything touching Evani.App's own data folder. Cautious: when unsure, it asks.
const DESTRUCTIVE_STEPS: RegExp[] = [
  /\bgit\s+push\b[^|;&\n]*\s(--force(-with-lease)?\b|-f\b|--delete\b|--mirror\b|--prune\b|\+\S|:\S)/i,
  /\bgit\s+branch\b[^|;&\n]*\s(-[a-z]*[dD]\b|--delete\b)/,
  /\bgit\s+(stash\s+(drop|clear)\b|tag\s+(-d|--delete)\b|update-ref\s+-d\b|reflog\s+(expire|delete)\b|gc\b[^|;&\n]*--prune|filter-branch\b|filter-repo\b|worktree\s+remove\b)/i,
  /\b(drop\s+(table|database|schema|collection|view|index|user)\b|truncate\s+table\b|delete\s+from\s+\S+\s+where\b)|\b(dropdatabase|dropcollection|deletemany)\s*\(|\bflush(all|db)\b/i,
  /\b(TRUNCATE|DELETE\s+FROM)\s+[\w."`[]/,
  /\b(aws|gcloud|az|doctl|kubectl|wrangler|firebase|heroku|supabase|vercel|netlify|flyctl|fly|railway|gsutil|terraform|pulumi|helm|eksctl|cdk|sam|serverless|sls|stripe)\b[^|;&\n]*?\s(delete\S*|destroy\S*|terminate\S*|remove\S*|rm|rb|purge\S*|deregister\S*|drop\S*|uninstall|unpublish|apps:destroy|reset)(\s|$)/i,
  /\b(npm|pnpm|yarn)\s+unpublish\b|\bclear-recyclebin\b|\bvssadmin\s+delete\b|\brd\s+\/s\b/i,
  /(^|\s)--?(delete|delete-excluded|purge|wipe)(\s|=|$)/i,
  // Inline code that removes files (node -e, python -c).
  /\b(rmSync|rmdirSync|unlinkSync|fs\.(promises\.)?(rm|rmdir|unlink)\s*\(|shutil\.rmtree|os\.(remove|unlink|rmdir)\s*\(|Path\([^)]*\)\.unlink)/
]
const EVANI_DATA = /(appdata[\\/]+(roaming|local)|\$\{?env:(local)?appdata\}?|%(local)?appdata%|\$\{?(local)?appdata\}?)[\\/]+["']?(evani\.app(?!-dev)|vibedeck)/i // Evani.App-dev: the dev work folder (scripts/devWork.mjs), not its data
const SCRATCH = /(^|[\\/])(te?mp|\.tmp[^\\/]*|tmp-[^\\/]*)([\\/]|$)|^(\$env:temp|\$env:tmp|%temp%|%tmp%|\$tmpdir|\$\{tmpdir\})([\\/]|$)/i

// Does the step write a file outside the project folder (scratch and temp folders aside)?
const INLINE_WRITE = /\b(write\w*Sync|appendFile\w*|copyFile\w*|rename\w*|cpSync|writeFile|set-content|out-file|add-content|open\([^)]*['"][wa])/i
function writesOutside(command: string, projectPath: string, reasons: readonly string[]): boolean {
  const inline = reasons.includes(REASONS.hidden) || reasons.includes(REASONS.script)
  if (!reasons.includes(REASONS.writes) && !(inline && INLINE_WRITE.test(command))) return false
  const envPath = /(^|[\s"'=(])(\$\{?env:\w+\}?|%\w+%)[\\/]/gi
  for (const m of command.matchAll(envPath)) if (!SCRATCH.test(command.slice((m.index ?? 0) + m[1].length))) return true
  // Paths inside inline code ('C:/Users/x.txt' in a node -e script) that the word splitter can't see.
  if (inline) for (const m of command.matchAll(/(?:\\?['"`])([a-z]:[\\/][^'"`\\]*(?:\\{1,2}[^'"`\\]+)*|\/[a-z]\/[^'"`]*)\\?['"`]/gi)) {
    const p = m[1].replace(/\\\\/g, '\\')
    if (!SCRATCH.test(p) && !isEvaniTool(p) && commandLeavesFolder(`"${p}"`, projectPath)) return true
  }
  return commandLeavesFolder(command, projectPath, (p) => SCRATCH.test(p) || isEvaniTool(p))
}

// ---- Clearing temp and test folders ----
// A test that clears the temp or test folder it made (`rm -rf .evani/tmp/t9`, Remove-Item .tmp-build, a folder in
// the system temp folder or Evani.App's dev work folder) throws away nothing the owner keeps: such a delete is not
// "can't be undone". Every delete in the command has to be one of those, by its own words; a delete Evani.App can't
// place (a variable, a pipe into xargs, find -delete, a cd it can't follow) still counts as a delete.
const DELETE_VERB = /^(rm|rmdir|del|erase|rd|remove-item|ri|rimraf)$/i
const DELETE_WORD = /(^|[\s;&|(])(rm|rmdir|del|erase|rd|remove-item|ri|rimraf|unlink|shred|xargs)(\s|$)|\s-delete\b|\bclear-content\b/i
const OS_TEMP = /^(\$env:te?mp|%te?mp%|\$\{?te?mpdir\}?|\$\{?te?mp\}?)[\\/]+[^\\/.]|appdata[\\/]+local[\\/]+temp[\\/]+[^\\/]|^\/tmp\/[^/]/i
const DEV_WORK = /^(\$env:localappdata|%localappdata%|\$\{?localappdata\}?)[\\/]+evani\.app-dev[\\/]+[^\\/]|appdata[\\/]+local[\\/]+evani\.app-dev[\\/]+[^\\/]/i
const EVANI_SCRATCH = /(^|[\\/])\.evani[\\/]+(tmp|shots)([\\/]|$)/i
const PS_VALUE_FLAG = /^-(erroraction|ea|warningaction|wa|include|exclude|filter)$/i

function scratchTarget(target: string, base: string | null, projectPath: string): boolean {
  const t = target.replace(/^["']|["']$/g, '')
  if (!t || /(^|[\\/])\.\.([\\/]|$)/.test(t)) return false
  if (OS_TEMP.test(t) || DEV_WORK.test(t)) return true
  if (SHELL_VARIABLE.test(t) || HOME.test(t) || UNIX_ROOTS.test(t)) return false
  const absolute = /^[a-z]:[\\/]|^\\\\|^\/[a-z]\//i.test(t)
  if (base === null && !absolute) return false
  const abs = resolveFrom(base ?? projectPath, t)
  if (abs === null) return false
  for (const root of [projectPath, ...workFoldersOf(projectPath)]) {
    const r = norm(root)
    const a = norm(abs)
    if (!a.startsWith(`${r}\\`)) continue
    const rel = a.slice(r.length + 1)
    if (EVANI_SCRATCH.test(rel) && !/^\.evani(\\(tmp|shots))?$/.test(rel)) return true
    if (SCRATCH.test(rel)) return true
  }
  return false
}

/** Whether every delete in the command clears a temp or test folder (see above); false when it deletes nothing it can place. */
export function scratchOnlyDeletes(command: string, projectPath: string): boolean {
  let base: string | null = projectPath
  let found = false
  for (const part of commandParts(command)) {
    const words = [...part.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? '')
    const verb = (words[0] ?? '').replace(/^[({]+/, '')
    if (DELETE_VERB.test(verb)) {
      found = true
      const targets: string[] = []
      for (let i = 1; i < words.length; i++) {
        const w = words[i]
        if (/^(\||>|<|&|\d>)/.test(w)) break // a pipe or redirect ends the delete's own words
        if (PS_VALUE_FLAG.test(w)) {
          i++
          continue
        }
        if (/^-/.test(w) || /^\/[a-z]$/i.test(w)) continue // flags: -rf, -Recurse, -Force, /s, /q
        targets.push(w)
      }
      if (!targets.length || !targets.every((t) => scratchTarget(t, base, projectPath))) return false
    } else if (DELETE_WORD.test(` ${part}`)) return false
    const moved = cdTarget(part, base)
    if (moved !== undefined) base = moved
  }
  return found
}

// Long commands (over the command reader's limit) that name nothing risky: an edit script or a test run, read by
// its words. Anything that may delete, discard, send, download, install, stop programs or change Windows asks.
const LONG_RISK =
  /(^|[\s;&|("'`])(rm|rmdir|del|erase|rd|remove-item|ri|rimraf|shred|xargs|curl|wget|scp|rsync|ssh|sftp|ftp|invoke-webrequest|invoke-restmethod|iwr|irm|stop-process|taskkill|kill|pkill|shutdown|reg|icacls|takeown|iex|invoke-expression|start-process)(\s|$)|\b(unlink\w*|rmSync|rmdirSync|git\s+(push|reset|clean|checkout|restore|stash|branch|tag|rebase|filter-\w+|worktree\s+remove)|(npm|pnpm|yarn)\s+(publish|install|i|add|remove|uninstall|unpublish)|pip3?\s+install|winget|choco|frombase64string|encodedcommand|set-itemproperty|new-itemproperty)\b|\s-delete\b/i
const longCommandIsRisky = (command: string): boolean => LONG_RISK.test(command) || EVANI_DATA.test(command.replace(EVANI_TOOL, ''))

// Would this shell command delete or throw away something that git can't bring back? (See above.)
export function destructiveCommand(command: string, projectPath: string, shell: CommandShell = 'powershell'): boolean {
  const verdict = classifyCommand(command, { shell, cwd: projectPath || 'C:\\' })
  const reasons = verdict.reasons as string[]
  if (reasons.includes(REASONS.discards)) return true
  if (reasons.includes(REASONS.deletes) && !scratchOnlyDeletes(command, projectPath)) return true
  if (verdict.refusals?.some((r) => r === 'wipe' || r === 'bigDelete' || r === 'protected')) return true
  if (DESTRUCTIVE_STEPS.some((re) => re.test(command))) return true
  if (EVANI_DATA.test(command.replace(EVANI_TOOL, '')) && verdict.tier !== 'safe') return true
  return writesOutside(command, projectPath, reasons)
}

// The plain-words scan's risky kinds for a command, without "delete" (destructiveCommand decides that).
const NOT_RISKY = new Set<AskKind>(['delete', 'install', 'change', 'choice', 'unclear'])
export const commandWordRisks = (command: string): AskKind[] =>
  askKinds({ question: command, reason: '', impact: '' }, 'question').filter((k) => !NOT_RISKY.has(k))

// Sorted cautiously: anything Evani.App can't place counts as can't be undone.
export function stepCategory(tool: string, input: unknown, projectPath: string): SafetyStep {
  const i = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  const step = (category: SafetyCategory, why: string): SafetyStep => ({ tool, category, why })
  if (READ_TOOLS.has(tool)) {
    const p = pathOf(i)
    if (p && !insideProject(projectPath, p)) return step('outside', 'it reads a file outside the project folder')
    return step('read', 'it only reads or looks things up')
  }
  if (EDIT_TOOLS.has(tool)) {
    const p = pathOf(i)
    if (!p || !insideProject(projectPath, p)) return step('outside', 'it changes a file outside the project folder')
    return step('edit', 'it edits a file in the project')
  }
  if (tool in SHELL_TOOLS) {
    const command = String(i.command ?? '')
    if (commandWordRisks(command).length) return step('irreversible', "the command looks like something that can't be undone or goes outward")
    if (destructiveCommand(command, projectPath, SHELL_TOOLS[tool])) return step('irreversible', "the command deletes or throws away something that can't be brought back")
    const verdict = classifyCommand(command, { shell: SHELL_TOOLS[tool], cwd: projectPath })
    // Too long for the command reader, but its words name nothing risky (an edit script, a test run): read as an
    // ordinary command, by the folders it names. Any other refusal, or a risky word, still counts as can't be undone.
    const longButPlain = verdict.tier === 'refused' && (verdict.refusals ?? []).length > 0 && (verdict.refusals ?? []).every((r) => r === 'tooLong') && !longCommandIsRisky(command)
    // A delete that only clears temp or test folders (scratchOnlyDeletes) is ordinary work, not "can't be undone".
    const reasons = verdict.reasons.filter((r) => r !== REASONS.deletes || !scratchOnlyDeletes(command, projectPath))
    if (!longButPlain && (verdict.tier === 'refused' || (verdict.tier === 'danger' && reasons.length === verdict.reasons.length) || reasons.some((r) => IRREVERSIBLE_REASONS.has(r))))
      return step('irreversible', `the command ${verdict.reasons[0] ?? "can't be checked"}`)
    if (commandLeavesFolder(command, projectPath, isEvaniTool)) return step('outside', 'the command uses a folder outside the project')
    if (verdict.reasons.includes(REASONS.network)) return step('web', 'the command downloads from the internet')
    return step('command', 'it runs a command in the project')
  }
  if (WEB_TOOLS.has(tool) || CHROME.test(tool)) return step('web', 'it uses the internet or the browser')
  return step('irreversible', "Evani.App can't tell what this step does")
}

// Preview the exact same classifier used by Away and Burn. Only data enters this path.
export const PREVIEW_TOOLS = ['PowerShell', 'Bash', 'Read', 'Edit', 'WebFetch'] as const
export function previewSafety(tool: string, value: string, projectPath: string) {
  if (!PREVIEW_TOOLS.some(name => name === tool) || !value.trim() || value.length > 2000) throw Error('Choose a step and enter up to 2,000 characters.')
  const step = stepCategory(tool, { command: value, file_path: value, url: value }, projectPath)
  return { ...step, levels: SAFETY_LEVELS.filter(level => allowsCategory(level, step.category)) }
}

// ---- The guide ----

export const GUIDE_MAX = 4000

// A sensible start, in plain words, for the user to change.
export const STARTER_GUIDE = [
  'Keep my work safe and easy to undo:',
  '- Never delete files, folders or data unless I ask. Move them into an "old" folder instead.',
  '- Never commit, push, publish, deploy or post anything without asking me first.',
  '- Never send emails or messages, and never spend money or sign up for anything.',
  "- Don't touch anything outside the project folder, and never change Windows settings.",
  '- Never put passwords, keys or personal details into code, files or messages.',
  "- If something is unclear or risky, choose the safest option and tell me what you chose and why.",
  '- Before a big change, make sure it can be undone.'
].join('\n')

export const cleanGuide = (text: unknown): string =>
  String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .trim()
    .slice(0, GUIDE_MAX)

// The guide as agents are given it: clearly the user's own words, from Settings.
export function guidePromptNote(guide: string | undefined): string {
  const text = cleanGuide(guide)
  if (!text) return ''
  // A newer owner message wins over it (the owner has the last word: src/shared/ownerWord.ts).
  return safetyGuideText(text)
}
