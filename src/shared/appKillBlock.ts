// Kills by name, stopped at the source. On 2026-10-15 a worker cleaning up after its own test ran
//   Get-Process | Where-Object { $_.Name -match "node|chrome" } | Stop-Process -Force
// which ended every node.exe on the PC, Evani.App's own main process (the Rust shell's Node
// sidecar) among them: the app closed, and every project's sessions with it. This is the check
// Evani.App runs before a Bash or PowerShell step starts (src/main/appKillGuard.ts): a step that
// stops processes by a shared name (node, python, claude, chrome, msedgewebview2, evani-*, ... or
// everything) is refused, and so is one that stops Evani.App's own processes by PID. Stopping
// processes by PID, by their command line or by their path stays allowed: that is how a worker
// ends only what it started. Plain data and helpers, no imports (tests/appKillBlock.test.mjs).

// Names that many things share on this PC: Evani.App itself (node.exe, evani-*.exe, its
// WebView2 window), every project's AI sessions and their tools, and the user's own browser.
export const SHARED_PROCESS_NAMES = [
  'node',
  'python',
  'pythonw',
  'uv',
  'uvx',
  'powershell',
  'pwsh',
  'bash',
  'cmd',
  'conhost',
  'claude',
  'codex',
  'msedgewebview2',
  'msedge',
  'chrome',
  'electron',
  // Evani.App's own helpers (rust-shell/): the app, its process owner and launchers.
  'evani-shell',
  // The engine: the Rust shell runs Evani.App's main process under this name (shell/src/config.rs).
  'evani-node',
  'evani-owner',
  'evani-launch',
  'evani-ptree',
  'evani-inference',
  'evani-live-bridge'
] as const

export type AppKillDenial = { kind: 'by-name'; names: string[] } | { kind: 'own-pid'; pid: number }

const QUOTE_MARK = '\u0001'
const TOK = `${QUOTE_MARK}\\d+${QUOTE_MARK}|[^\\s|;&(){},]+`
const LIST = `(?:${TOK})(?:\\s*,\\s*(?:${TOK}))*`

interface Masked {
  text: string // lower case, each quoted string replaced by \u0001<n>\u0001
  values: string[] // the quoted strings' contents, lower case
}

// Quoted strings out of the way, so a `|` or `;` inside one doesn't split anything and a search
// for "taskkill /IM node.exe" in the code isn't mistaken for running it.
function mask(command: string): Masked {
  const values: string[] = []
  let text = ''
  let i = 0
  const s = command.toLowerCase()
  while (i < s.length) {
    const c = s[i]
    if (c === '"' || c === "'") {
      let j = i + 1
      let inner = ''
      while (j < s.length && s[j] !== c) {
        if (c === '"' && s[j] === '\\' && s[j + 1] === '"') {
          inner += '"'
          j += 2
          continue
        }
        inner += s[j]
        j++
      }
      values.push(inner)
      text += `${QUOTE_MARK}${values.length - 1}${QUOTE_MARK}`
      i = j + 1
      continue
    }
    text += c
    i++
  }
  return { text, values }
}

const unmaskToken = (tok: string, m: Masked): string => {
  const q = new RegExp(`^${QUOTE_MARK}(\\d+)${QUOTE_MARK}$`).exec(tok.trim())
  return q ? (m.values[Number(q[1])] ?? '') : tok.trim()
}
const unmask = (text: string, m: Masked): string => text.replace(new RegExp(`${QUOTE_MARK}(\\d+)${QUOTE_MARK}`, 'g'), (_, n) => `'${m.values[Number(n)] ?? ''}'`)
const listOf = (list: string, m: Masked): string[] => (list.match(new RegExp(TOK, 'g')) ?? []).map((t) => unmaskToken(t, m))

// One alternative of a name or pattern, as a plain process name: "node.exe", "^node$", "node*",
// "node.*" all become "node"; "*" or ".*" alone means every process.
export function plainName(raw: string): string {
  const t = raw.trim().replace(/^[([]+|[)\]]+$/g, '')
  if (/^[.*%?]+$/.test(t)) return '*'
  return t
    .replace(/^\^|\$$/g, '')
    .replace(/^\\b|\\b$/g, '')
    .replace(/^(?:\.\*|\*|%)+/, '')
    .replace(/(?:\.\*|\*|%)+$/, '')
    .replace(/(?:\\?\.exe)$/, '')
    .trim()
}

// Which shared names a name, list or pattern ("node|chrome", "node.exe", "evani-*") takes in.
export function sharedNamesIn(pattern: string): string[] {
  const out: string[] = []
  for (const alt of pattern.toLowerCase().split(/[|,]/)) {
    const name = plainName(alt)
    if (!name) continue
    // "evani*" / "evani-*": every Evani.App helper at once.
    const evaniAll = name.replace(/[-_.]+$/, '') === 'evani'
    if (name === '*' || evaniAll || (SHARED_PROCESS_NAMES as readonly string[]).includes(name)) out.push(name === '*' ? 'every process' : evaniAll ? 'evani-*' : name)
  }
  return [...new Set(out)]
}

// Segment of a statement after a command word, up to the next ; | & newline or }.
const ARGS = '([^;|&\\n}]*)'

const MARKS = new RegExp(`${QUOTE_MARK}(\\d+)${QUOTE_MARK}`, 'g')

// A command word in quotes ("taskkill.exe" after Start-Process or &) as a plain word.
function bareCommandWords(m: Masked): Masked {
  const text = m.text.replace(MARKS, (all, n) => {
    const v = (m.values[Number(n)] ?? '').trim()
    return /^(?:taskkill(?:\.exe)?|pkill|killall|wmic(?:\.exe)?|stop-process)$/.test(v) ? v : all
  })
  return { text, values: m.values }
}

// Arguments as the program sees them: quotes gone, PowerShell's commas and @( ) as spaces
// (Start-Process taskkill -ArgumentList '/F','/IM','node.exe').
const bareArgs = (args: string, m: Masked): string => args.replace(MARKS, (_, n) => ` ${m.values[Number(n)] ?? ''} `).replace(/[,@()]/g, ' ')

// Kills that name their target directly: taskkill /IM, Stop-Process -Name, kill -Name, pkill, killall, wmic ... delete.
// The raw names (any program, not only the shared ones).
function rawDirectNames(m: Masked): string[] {
  const t = m.text
  const names: string[] = []
  for (const x of t.matchAll(new RegExp(`\\btaskkill(?:\\.exe)?\\b${ARGS}`, 'g'))) {
    const args = x[1]
    for (const v of args.matchAll(new RegExp(`(?:^|\\s)[/-]{1,2}im\\s+(${TOK})`, 'g'))) names.push(unmaskToken(v[1], m))
    // The same with the arguments in quotes (-ArgumentList '/F /IM node.exe').
    for (const v of bareArgs(args, m).matchAll(/(?:^|\s)[/-]{1,2}im\s+(\S+)/g)) names.push(v[1])
    for (const v of args.matchAll(new RegExp(`(?:^|\\s)[/-]{1,2}fi\\s+(${TOK})`, 'g'))) {
      const f = /imagename\s+(eq|ne)\s+(\S+)/.exec(unmaskToken(v[1], m))
      if (f) names.push(f[1] === 'ne' ? '*' : f[2])
    }
  }
  for (const x of t.matchAll(new RegExp(`\\b(?:stop-process|spps|kill)\\b${ARGS}`, 'g'))) {
    for (const v of x[1].matchAll(new RegExp(`(?:^|\\s)-(?:name|processname|n)\\b\\s*:?\\s*(${LIST})`, 'g'))) names.push(...listOf(v[1], m))
  }
  for (const x of t.matchAll(new RegExp(`\\b(?:pkill|killall)\\b((?:\\s+-\\S+)*)\\s+(${TOK})`, 'g'))) names.push(unmaskToken(x[2], m))
  for (const x of t.matchAll(new RegExp(`\\bwmic\\b${ARGS}`, 'g'))) {
    const args = unmask(x[1], m)
    if (!/\b(?:delete|terminate)\b/.test(args)) continue
    for (const v of args.matchAll(/\bname\s*(?:=|\s+like\s+)\s*['"]?([^'"\s)]+)/g)) names.push(v[1])
  }
  return names
}
const directNames = (m: Masked): string[] => rawDirectNames(m).flatMap(sharedNamesIn)

// Is there a kill that takes its targets from somewhere else (a pipe, a variable, xargs)?
// Literal PIDs ("Stop-Process -Id 4242", "taskkill /PID 4242", "kill 4242") are not that.
function dynamicKill(m: Masked): boolean {
  const t = m.text
  if (/\.kill\s*\(|\.terminate\s*\(|\binvoke-cimmethod\b[^;\n]*\bterminate\b|\bxargs\b[^;|\n]*\bkill\b/.test(t)) return true
  for (const x of t.matchAll(new RegExp(`\\b(stop-process|spps|taskkill(?:\\.exe)?|kill)\\b${ARGS}`, 'g'))) {
    const args = x[2]
    if (/-(?:name|processname)\b|[/-]{1,2}im\b/.test(args)) continue // named: directNames' job
    const literal = x[1] === 'kill' ? /^(?:\s+(?:-\S+|\d+|%\d+))*\s*$/.test(args) && /\d/.test(args) : /\d/.test(args) && !/[$%`]|\u0001/.test(args)
    if (!literal) return true
  }
  return false
}

// Literal PIDs a step would stop.
function literalPids(m: Masked): number[] {
  const t = m.text
  const out: number[] = []
  for (const x of t.matchAll(new RegExp(`\\b(stop-process|spps|taskkill(?:\\.exe)?|kill)\\b${ARGS}`, 'g'))) {
    const args = x[2]
    if (x[1].startsWith('taskkill')) for (const v of args.matchAll(/[/-]{1,2}pid\s+(\d+)/g)) out.push(Number(v[1]))
    else for (const v of args.matchAll(/(?:^|[\s,:])(\d+)\b/g)) out.push(Number(v[1]))
  }
  return out
}

// How a step picks processes: the names it selects by (broad when shared), and whether
// something narrows that down to the worker's own (its command line, its path, its parent).
function selections(m: Masked): { broad: string[]; narrowed: boolean } {
  const t = m.text
  const broad: string[] = []
  let narrowed = /commandline|executablepath|\.path\b|-path\b|parentprocessid|\.parent\b|mainwindowtitle|starttime/.test(t)
  const pick = (pattern: string) => {
    const shared = sharedNamesIn(pattern)
    if (shared.length) broad.push(...shared)
    else narrowed = true
  }
  // Get-Process node / gps -Name node,chrome / Get-Process (everything, when nothing filters it).
  for (const x of t.matchAll(new RegExp(`\\b(?:get-process|gps)\\b${ARGS}`, 'g'))) {
    const args = x[1]
    if (/(?:^|\s)-(?:id|inputobject)\b/.test(args)) continue
    const named = new RegExp(`(?:^|\\s)-(?:name|processname|n)\\b\\s*:?\\s*(${LIST})`).exec(args)
    const positional = new RegExp(`^\\s+(${LIST})`).exec(args)
    const list = named?.[1] ?? (positional && !positional[1].startsWith('-') ? positional[1] : null)
    if (list) broad.push(...listOf(list, m).flatMap(sharedNamesIn))
    else if (!/\bwhere(?:-object)?\b|\?\s*\{|\.where\s*\(|\bselect-string\b|\bfindstr\b/.test(t)) broad.push('every process')
  }
  // $_.Name -match "node|chrome", where ProcessName -eq node, .Name -in 'node','chrome'
  for (const x of t.matchAll(new RegExp(`(?:\\.|\\b)(?:name|processname|imagename)\\s+-[ic]?(?:match|like|eq|in|contains)\\s+(${LIST})`, 'g'))) {
    for (const v of listOf(x[1], m)) pick(v)
  }
  // ps aux | grep -E "node|chrome", pgrep node, pidof node, findstr node, Select-String node (not grep -v).
  for (const x of t.matchAll(new RegExp(`\\b(grep|egrep|fgrep|pgrep|pidof|findstr|select-string|sls)\\b((?:\\s+(?:-{1,2}[\\w-]+(?:=\\S+)?|/\\w))*)\\s+(${TOK})`, 'g'))) {
    if (/(?:^|\s)(?:-[a-z]*v[a-z]*|--invert-match|\/v|-notmatch)\b/.test(x[2])) continue
    pick(unmaskToken(x[3], m))
  }
  // [Diagnostics.Process]::GetProcessesByName('node')
  for (const x of t.matchAll(new RegExp(`getprocessesbyname\\s*\\(\\s*(${TOK})`, 'g'))) broad.push(...sharedNamesIn(unmaskToken(x[1], m)))
  // Win32_Process filtered by name; tasklist /FI "IMAGENAME eq node.exe".
  const plain = unmask(t, m)
  for (const x of plain.matchAll(/win32_process[\s\S]*?\bname\s*(?:=|\s+like\s+)\s*['"]?([^'"\s)]+)/g)) broad.push(...sharedNamesIn(x[1]))
  for (const x of plain.matchAll(/imagename\s+eq\s+([^\s"')]+)/g)) broad.push(...sharedNamesIn(x[1]))
  return { broad: [...new Set(broad)], narrowed }
}

// The quoted command a `powershell -Command "..."`, `cmd /c "..."` or `bash -c "..."` runs.
function innerCommands(m: Masked): string[] {
  const out: string[] = []
  for (const x of m.text.matchAll(new RegExp(`\\b(?:powershell|pwsh|cmd|bash|sh)(?:\\.exe)?\\b[^;|&\\n]*?(?:\\s-(?:c|command)|\\s/{1,2}[ck])\\s+${QUOTE_MARK}(\\d+)${QUOTE_MARK}`, 'g'))) {
    out.push(m.values[Number(x[1])] ?? '')
  }
  // iex "...", Invoke-Expression '...'
  for (const x of m.text.matchAll(new RegExp(`\\b(?:iex|invoke-expression)\\s+(?:-command\\s+)?${QUOTE_MARK}(\\d+)${QUOTE_MARK}`, 'g'))) {
    out.push(m.values[Number(x[1])] ?? '')
  }
  return out
}

// The code a `node -e "..."` or `python -c "..."` runs.
function innerCode(m: Masked): string[] {
  const out: string[] = []
  const re = new RegExp(`\\b(?:node|bun|deno|python[\\d.]*|py|pythonw)(?:\\.exe)?\\s+(?:-\\S+\\s+)*?(?:-e|--eval|-p|--print|-c|eval)\\s+${QUOTE_MARK}(\\d+)${QUOTE_MARK}`, 'g')
  for (const x of m.text.matchAll(re)) out.push(m.values[Number(x[1])] ?? '')
  return out
}

// The span of a call's arguments: from just after `(` at `start` to its matching `)` (quotes are masked).
function callSpan(text: string, start: number): string {
  let depth = 1
  let i = start
  for (; i < text.length && depth > 0; i++) {
    if (text[i] === '(') depth++
    else if (text[i] === ')') depth--
  }
  return text.slice(start, i - 1)
}

const EXEC_CALL = /\b(?:exec|execsync|execfile|execfilesync|spawn|spawnsync|fork|system|popen|run|call|check_call|check_output|getoutput|getstatusoutput|startfile|execa|execacommand|execasync)\s*\(/g

// Program code (JavaScript, TypeScript, Python) that a step runs: a kill by name passed to an exec
// call (execSync('taskkill /IM node.exe'), spawn('taskkill', ['/IM', 'node.exe']),
// subprocess.run(['pkill', 'node']), os.system(...)), or processes picked by a shared name and
// ended in the code itself (psutil's p.name() == 'node.exe' with p.kill(), GetProcessesByName).
export function codeKillReason(code: string, ownPids: readonly number[] = [], depth = 0): AppKillDenial | null {
  if (!code || depth > 3) return null
  // Whole-line comments out of the way (an apostrophe in one would upset the quotes).
  const lines = code.split(/\r?\n/).filter((l) => !/^\s*(?:\/\/|#|\/\*|\*)/.test(l))
  const m = mask(lines.join('\n'))
  const t = m.text
  for (const x of t.matchAll(EXEC_CALL)) {
    const span = callSpan(t, (x.index ?? 0) + x[0].length)
    const parts = [...span.matchAll(MARKS)].map((v) => m.values[Number(v[1])] ?? '')
    if (!parts.length) continue
    for (const cmd of [parts.join(' '), ...parts]) {
      const r = appKillReason(cmd, ownPids, depth + 1)
      if (r) return r
    }
  }
  if (/\.(?:kill|terminate)\s*\(/.test(t)) {
    const names: string[] = []
    for (const x of t.matchAll(MARKS)) {
      const v = m.values[Number(x[1])] ?? ''
      const shared = v.length <= 40 ? sharedNamesIn(v) : []
      if (!shared.length) continue
      // A process's name compared with it: p.name() == 'node.exe', ['node'].includes(p.name),
      // p.info['name'] in ('node.exe',), GetProcessesByName('node').
      const at = x.index ?? 0
      const near = unmask(t.slice(Math.max(0, at - 60), at), m) + t.slice(at, at + x[0].length + 60)
      if (/getprocessesbyname\s*\(\s*$/.test(t.slice(Math.max(0, at - 40), at)) || (/name/.test(near) && /===?|!==?|\bin\b|includes\s*\(|startswith\s*\(|match\s*\(|test\s*\(|-eq\b|-like\b|-match\b/.test(near))) {
        names.push(...shared)
      }
    }
    if (names.length) return { kind: 'by-name', names: [...new Set(names)] }
  }
  return null
}

// The literal PIDs a step's command would stop ("taskkill /PID 4242 /T /F", "Stop-Process -Id 4242", "kill -9 4242"), for
// telling the helper that owns them (src/main/runStopNotices.ts). Empty when it stops nothing by PID.
export function pidsStoppedBy(command: string): number[] {
  if (!command || !/kill|stop-process|spps/i.test(command)) return []
  return [...new Set(literalPids(bareCommandWords(mask(command))).filter((p) => Number.isInteger(p) && p > 4))]
}

// The program names a step would stop by name, any program (not only the shared ones appKillReason refuses): "vitest",
// "vite*" (a trailing * is a prefix), lower case, no ".exe". For finding whose programs those are (src/main/runStopNotices.ts).
// Selecting by pipe (`Get-Process vitest | Stop-Process`) is not read here: only the direct forms (taskkill /IM,
// Stop-Process -Name, pkill, killall, wmic).
export function namesStoppedBy(command: string): string[] {
  if (!command || !/kill|stop-process|spps|wmic/i.test(command)) return []
  const out = new Set<string>()
  for (const raw of rawDirectNames(bareCommandWords(mask(command)))) {
    for (const alt of raw.toLowerCase().split(/[|,]/)) {
      const prefix = /(?:\.\*|\*|%)$/.test(alt.trim())
      const name = plainName(alt)
      if (name && name !== '*' && /^[\w.@+-]+$/.test(name)) out.add(prefix ? `${name}*` : name)
    }
  }
  return [...out]
}

// Why a command must not run (null when it's fine). `ownPids`: Evani.App's own processes.
export function appKillReason(command: string, ownPids: readonly number[] = [], depth = 0): AppKillDenial | null {
  if (!command || depth > 3) return null
  const m = bareCommandWords(mask(command))
  for (const code of innerCode(m)) {
    const r = codeKillReason(code, ownPids, depth + 1)
    if (r) return r
  }
  if (!/kill|stop-process|spps|terminate|wmic/.test(m.text) && !innerCommands(m).length) return null
  const own = literalPids(m).find((p) => ownPids.includes(p))
  if (own) return { kind: 'own-pid', pid: own }
  const direct = directNames(m)
  if (direct.length) return { kind: 'by-name', names: [...new Set(direct)] }
  if (dynamicKill(m)) {
    const sel = selections(m)
    if (sel.broad.length && !sel.narrowed) return { kind: 'by-name', names: sel.broad }
  }
  for (const inner of innerCommands(m)) {
    const r = appKillReason(inner, ownPids, depth + 1)
    if (r) return r
  }
  return null
}

// ---- Scripts a step runs (a light look inside, appKillGuard.ts reads them) ----

export type ScriptKind = 'shell' | 'code'
export const SCRIPT_SCAN_MAX_BYTES = 512 * 1024
const SHELL_EXT = /\.(?:ps1|psm1|sh|bash|bat|cmd)$/i
const CODE_EXT = /\.(?:js|mjs|cjs|ts|mts|cts|py|pyw)$/i
// Programs that run the script file named after them.
const RUNNERS = /^(?:bash|sh|zsh|dash|powershell|pwsh|cmd|call|start|source|\.|&|node|bun|deno|tsx|ts-node|npx|python[\d.]*|py|pythonw|uv|uvx)(?:\.exe)?$/i

function words(segment: string): string[] {
  const out: string[] = []
  for (const x of segment.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(x[1] ?? x[2] ?? x[3] ?? '')
  return out
}

// The script files a command runs: `bash x.sh`, `./x.sh`, `.\x.ps1`, `powershell -File x.ps1`,
// `cmd /c x.bat`, `node x.mjs`, `python x.py`, `npx tsx x.ts`. Not files it only reads (cat, grep).
export function scriptRuns(command: string): { file: string; kind: ScriptKind }[] {
  const out: { file: string; kind: ScriptKind }[] = []
  for (const segment of command.split(/\r?\n|&&|\|\||[;|]/)) {
    const w = words(segment.trim())
    let i = 0
    while (i < w.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[i]) || /^(?:&|call|start|exec|time|nohup|sudo)$/i.test(w[i]))) i++
    if (i >= w.length) continue
    const first = w[i]
    const kindOf = (f: string): ScriptKind | null => (SHELL_EXT.test(f) ? 'shell' : CODE_EXT.test(f) ? 'code' : null)
    if (kindOf(first)) {
      out.push({ file: first, kind: kindOf(first)! })
      continue
    }
    if (!RUNNERS.test(first.replace(/^.*[\\/]/, ''))) continue
    for (const a of w.slice(i + 1)) {
      const k = !a.startsWith('-') || /^-{1,2}[\w-]+=/.test(a) ? kindOf(a.replace(/^-{1,2}[\w-]+=/, '')) : null
      if (k) out.push({ file: a.replace(/^-{1,2}[\w-]+=/, ''), kind: k })
    }
  }
  return out.slice(0, 8)
}

// A script's text, checked as its kind: a shell script line by line (comments dropped), program
// code with codeKillReason.
export function scriptKillReason(text: string, kind: ScriptKind, ownPids: readonly number[] = []): AppKillDenial | null {
  if (kind === 'code') return codeKillReason(text, ownPids)
  const lines = text.split(/\r?\n/).filter((l) => !/^\s*(?:#|rem\b|::)/i.test(l))
  return appKillReason(lines.join('\n'), ownPids)
}

export const STOP_HOW =
  'Stop only what you started: by its PID (keep `$!` in Bash, or `Start-Process -PassThru` and its `.Id` in PowerShell, then ' +
  '`taskkill /PID <pid> /T /F`), or pick it by its command line, e.g. ' +
  "`Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*my-test-script*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`."

export function appKillMessage(d: AppKillDenial): string {
  const how = STOP_HOW
  if (d.kind === 'own-pid') return `This step was not run: process ${d.pid} is Evani.App itself, and stopping it would close the app and every project's work. ${how}`
  return (
    `This step was not run: it stops processes by name (${d.names.join(', ')}), which on this PC can take down Evani.App itself, ` +
    `every other project's AI sessions and their tools, and the user's own browser. Stop only processes you started, by PID; never by program name. ${how}`
  )
}

// The Bash or PowerShell step's refusal text, or null when the step is fine. `readScript`: the text
// of a script file the step runs (null when it can't be read), for a light look inside.
export function appKillDenial(toolName: string, toolInput: unknown, ownPids: readonly number[] = [], readScript?: (file: string) => string | null): string | null {
  if (toolName !== 'Bash' && toolName !== 'PowerShell' && toolName !== 'Monitor') return null
  const command = (toolInput as { command?: unknown } | null | undefined)?.command
  if (typeof command !== 'string') return null
  const d = appKillReason(command, ownPids)
  if (d) return appKillMessage(d)
  if (!readScript) return null
  for (const s of scriptRuns(command)) {
    const text = readScript(s.file)
    const r = text ? scriptKillReason(text, s.kind, ownPids) : null
    if (r) return `This step was not run: the script it runs (${s.file}) has a step that would be refused on its own. ${appKillMessage(r).replace(/^This step was not run: /, 'That step: ')}`
  }
  return null
}
