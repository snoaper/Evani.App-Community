// Work habits: how workers lose time, spotted from a step's own words, and the rules they get.
// A review of three days of worker transcripts (2026-10-16, scripts/worker-waste-report.mjs) found
// three big losses: sleep/poll loops tailing a log for up to 10 minutes (~22 h), full test suites
// re-run after every small change (~22 h), and ~12,000 shell grep/cat/sed/ls/find calls at 3-5 s
// each where Grep, Glob and Read would do (~13 h). Plain logic, no Node or Electron: the hooks
// (src/main/workHabitsHook.ts), the Codex guard (codexGuard.ts) and the report script share it.
//
//   pollLoopOf      a command that waits in a loop with sleeps, a time deadline, a foreground sleep
//                   of 10 s or more, or a followed log: refused (Claude: run_in_background or Monitor;
//                   Codex: the long command once in the foreground). Never: a command run in the
//                   background, a loop that doesn't wait (for f in *.png; ...; while read line), a
//                   short bounded retry (at most 30 s of sleeping in all), or code inside a script.
//   shellReadOnly   a command that only reads or searches files (grep/rg/cat/sed -n/head/tail/find/ls,
//                   Get-Content/Select-String/Get-ChildItem): a gentle nudge now and then, never a refusal.
//   fullSuiteKind   a run of a whole suite (npm test, cargo test with no filter, clippy on the whole
//                   workspace, xtask check, geocheck, a project-wide typecheck).
//   createHabitBook per-run timing kept in memory: the clock line, the third-slow-repeat warning,
//                   each round's slowest steps for the next round's brief and the QQloop reviewer.

import { FAST_DELIVERY_RULE } from './fastDelivery'

export type HabitAgent = 'claude' | 'codex'

// ---- Preparing a command for the scan ----

// Heredoc bodies (<<'EOF' ... EOF) and PowerShell here-strings (@' ... '@) are data or code for
// another program (node, python), never shell loops: dropped, the command line itself kept.
function dropHeredocs(cmd: string): string {
  const lines = cmd.split(/\r?\n/)
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    out.push(line)
    const doc = /<<-?\s*(['"]?)([A-Za-z_][\w.-]*)\1/.exec(line)
    const here = /@(['"])\s*$/.exec(line)
    if (doc) {
      const end = doc[2]
      while (i + 1 < lines.length && lines[i + 1].trim() !== end) i++
      i++ // the terminator line
    } else if (here) {
      const end = `${here[1]}@`
      while (i + 1 < lines.length && !lines[i + 1].trimStart().startsWith(end)) i++
      if (i + 1 < lines.length) {
        i++
        out.push(lines[i].trimStart().slice(end.length)) // what follows '@ on its line (| Set-Content ...)
      }
    }
  }
  return out.join('\n')
}

const DQ = /"(?:[^"\\]|\\.)*"/g
const SQ = /'[^']*'/g
const unquote = (q: string) => (q.startsWith('"') ? q.slice(1, -1).replace(/\\(["$`\\])/g, '$1') : q.slice(1, -1))

// A shell started inside the command (powershell -Command "...", bash -c '...', cmd /c "..."):
// its quoted script is part of what runs, so it's unwrapped and scanned like the rest.
function unwrapNested(cmd: string): string {
  const quoted = `("(?:[^"\\\\]|\\\\.)*"|'[^']*')`
  return cmd
    .replace(new RegExp(`\\b(?:powershell|pwsh)(?:\\.exe)?\\b[^\\n"';|&]*?\\s-(?:c|command)\\s+${quoted}`, 'gi'), (_m, q: string) => `; ${unquote(q)} ;`)
    .replace(new RegExp(`\\b(?:bash|sh)(?:\\.exe)?\\s+(?:-\\w+\\s+)*-c\\s+${quoted}`, 'g'), (_m, q: string) => `; ${unquote(q)} ;`)
    .replace(new RegExp(`\\bcmd(?:\\.exe)?\\s+[\\/-]{1,2}[ck]\\s+${quoted}`, 'gi'), (_m, q: string) => `; ${unquote(q)} ;`)
}

// The command as the scan sees it: heredocs gone, nested shells unwrapped, quoted text blanked
// (node -e "while (...) sleep()" is JavaScript, and "a > b" in a grep pattern isn't a redirect),
// comments gone.
// `keepStrings`: quoted words are kept as one word each (spaces and separators inside them turned
// into _), for reading which program and which files a command names ("C:/My Tools/run-low.mjs").
export function scanText(command: string, o: { keepStrings?: boolean } = {}): string {
  const s = unwrapNested(dropHeredocs(String(command ?? '')))
  const keep = (q: string) => unquote(q).replace(/[\s;&|<>]/g, '_') || '_'
  return s
    .replace(DQ, (q) => (o.keepStrings ? keep(q) : '""'))
    .replace(SQ, (q) => (o.keepStrings ? keep(q) : "''"))
    .replace(/<#[\s\S]*?#>/g, ' ')
    .replace(/(^|[\s;])#[^\n]*/g, '$1')
}

// ---- Waiting: sleeps and other delays, with their length when it's written out ----

interface Wait {
  at: number
  end: number
  seconds: number // Infinity: not written as a number ($delay)
}

const WAITS: { re: RegExp; seconds: (m: RegExpExecArray) => number }[] = [
  { re: /(?:^|[\s;&|({])sleep\s+(\$\S+|\d+(?:\.\d+)?)([smhd]?)\b/g, seconds: (m) => (m[1].startsWith('$') ? Infinity : Number(m[1]) * ({ '': 1, s: 1, m: 60, h: 3600, d: 86400 } as Record<string, number>)[m[2]]) },
  {
    re: /\bStart-Sleep\b((?:\s+-(?:Seconds|s|Milliseconds|m|ms|Duration)\b)?\s*(\$\S+|\d+(?:\.\d+)?)?)/gi,
    seconds: (m) => {
      if (!m[2]) return Infinity
      if (m[2].startsWith('$')) return Infinity
      return /-(?:Milliseconds|ms|m)\b/i.test(m[1]) ? Number(m[2]) / 1000 : Number(m[2])
    }
  },
  { re: /\[(?:System\.)?Threading\.Thread\]::Sleep\(\s*(\d+)?/gi, seconds: (m) => (m[1] ? Number(m[1]) / 1000 : Infinity) },
  { re: /\btimeout(?:\.exe)?\s+[\/-]{1,2}t\s+(\d+)/gi, seconds: (m) => Number(m[1]) },
  { re: /\bping(?:\.exe)?\s+(?:[^;\n|&]*?\s)?[-\/]n\s+(\d+)[^;\n|&]*?(?:127\.0\.0\.1|localhost|::1)/gi, seconds: (m) => Math.max(0, Number(m[1]) - 1) },
  { re: /\bping(?:\.exe)?\s+(?:127\.0\.0\.1|localhost|::1)\b[^;\n|&]*?[-\/]n\s+(\d+)/gi, seconds: (m) => Math.max(0, Number(m[1]) - 1) },
  { re: /\b(?:Wait-Process|Wait-Job|Wait-Event)\b/gi, seconds: () => Infinity },
  { re: /(?:^|[\s;&|({])read\s+-t\s+(\d+)/g, seconds: (m) => Number(m[1]) }
]

function waitsIn(text: string): Wait[] {
  const out: Wait[] = []
  for (const w of WAITS) {
    w.re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = w.re.exec(text))) {
      out.push({ at: m.index, end: m.index + m[0].length, seconds: w.seconds(m) })
      if (m[0].length === 0) w.re.lastIndex++
    }
  }
  return out.sort((a, b) => a.at - b.at)
}

// ---- Loops ----

interface Loop {
  kind: 'until' | 'while' | 'for' | 'foreach' | 'do' | 'pipeline'
  header: string // the condition or the list it walks
  start: number
  end: number // end of the body (the whole loop is [start, end))
  body: string
}

// The matching close for an open bracket at `open` (braces or parentheses), or the text's end.
function matchClose(text: string, open: number, a: string, b: string): number {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === a) depth++
    else if (text[i] === b && --depth === 0) return i
  }
  return text.length
}

// A word at a command's start: after the text's start, ; & | ( { or a new line (or then/do/else).
const CMD_START = String.raw`(?:^|[;&|(){}\n]|\bthen\b|\bdo\b|\belse\b)\s*`

function bashLoops(text: string): Loop[] {
  const loops: Loop[] = []
  const head = new RegExp(`${CMD_START}(until|while|for|select)\\b`, 'g')
  let m: RegExpExecArray | null
  while ((m = head.exec(text))) {
    const kw = m[1] as 'until' | 'while' | 'for' | 'select'
    const start = m.index + m[0].length - kw.length
    const afterKw = start + kw.length
    // PowerShell's while (...) { } is read by psLoops.
    if (/^\s*\(/.test(text.slice(afterKw)) && !/^\s*\(\(/.test(text.slice(afterKw))) continue
    const rest = text.slice(afterKw)
    // cmd's for /L %i in (1,1,30) do ...: the body is the rest of the line.
    if (kw === 'for' && /^\s*\/[a-z]\b/i.test(rest)) {
      const c = /\)\s*do\b/i.exec(rest)
      if (!c) continue
      const from = afterKw + c.index + c[0].length
      const nl = text.indexOf('\n', from)
      const end = nl < 0 ? text.length : nl
      loops.push({ kind: 'for', header: rest.slice(0, c.index + 1), start, end, body: text.slice(from, end) })
      continue
    }
    const d = /(?:[;\n]\s*|\)\)\s*|^\s*)do\b/.exec(rest)
    if (!d) continue
    const header = rest.slice(0, d.index)
    const i = afterKw + d.index + d[0].length
    // The matching done: do/done at a command's start nest.
    const tok = new RegExp(`${CMD_START}(do|done)\\b`, 'g')
    tok.lastIndex = i
    let depth = 1
    let end = text.length
    let t: RegExpExecArray | null
    while ((t = tok.exec(text))) {
      if (t[1] === 'do') depth++
      else if (--depth === 0) {
        end = t.index + t[0].length
        break
      }
      if (t[0].length === 0) tok.lastIndex++
    }
    loops.push({ kind: kw === 'select' ? 'for' : kw, header, start, end, body: text.slice(i, end) })
  }
  return loops
}

function psLoops(text: string): Loop[] {
  const loops: Loop[] = []
  // while (...) { }, for (...) { }, foreach (...) { }
  const head = /(?:^|[;\n{}(|]|\s)(while|for|foreach|until)\s*\(/gi
  let m: RegExpExecArray | null
  while ((m = head.exec(text))) {
    const kw = m[1].toLowerCase() as 'while' | 'for' | 'foreach' | 'until'
    const open = m.index + m[0].length - 1
    const close = matchClose(text, open, '(', ')')
    const brace = /^\s*\{/.exec(text.slice(close + 1))
    if (!brace) continue
    const bOpen = close + 1 + brace[0].length - 1
    const bClose = matchClose(text, bOpen, '{', '}')
    // A bash (( )) header is bashLoops' (for ((i=0; ...)); do).
    if (text[open + 1] === '(' && /^\s*;?\s*do\b/.test(text.slice(close + 1))) continue
    loops.push({ kind: kw, header: text.slice(open + 1, close), start: m.index, end: bClose + 1, body: text.slice(bOpen + 1, bClose) })
  }
  // do { } while (...) / until (...)
  const doRe = /(?:^|[;\n{}(|]|\s)do\s*\{/gi
  while ((m = doRe.exec(text))) {
    const bOpen = m.index + m[0].length - 1
    const bClose = matchClose(text, bOpen, '{', '}')
    const tail = /^\s*(while|until)\s*\(/i.exec(text.slice(bClose + 1))
    if (!tail) continue
    const cOpen = bClose + 1 + tail[0].length - 1
    const cClose = matchClose(text, cOpen, '(', ')')
    loops.push({ kind: 'do', header: text.slice(cOpen + 1, cClose), start: m.index, end: cClose + 1, body: text.slice(bOpen + 1, bClose) })
  }
  // 1..30 | ForEach-Object { }
  const pipe = /\b(\d+)\s*\.\.\s*(\d+)\s*\|\s*(?:ForEach-Object|foreach|%)\s*\{/gi
  while ((m = pipe.exec(text))) {
    const bOpen = m.index + m[0].length - 1
    const bClose = matchClose(text, bOpen, '{', '}')
    loops.push({ kind: 'pipeline', header: `${m[1]}..${m[2]}`, start: m.index, end: bClose + 1, body: text.slice(bOpen + 1, bClose) })
  }
  return loops
}

const DEADLINE = /SECONDS\b|Get-Date|\[DateTime\]::(?:Utc)?Now|Stopwatch|\.Elapsed|deadline|\$\(\s*date\s+\+%s\s*\)/i
const BREAKS = /(?:^|[\s;&|{(])(?:break|exit|return)\b/

// How many times a counted loop runs, when the header says (for i in 1 2 3; seq 1 N; {1..N}; 1..N;
// $i -lt N; i<N), else null (an until/while on a condition: open-ended).
function iterationsOf(loop: Loop): number | null {
  const h = loop.header
  if (loop.kind === 'pipeline') {
    const [a, b] = h.split('..').map(Number)
    return Math.abs(b - a) + 1
  }
  let m = /\bseq\s+(?:(-?\d+)\s+)?(?:(-?\d+)\s+)?(-?\d+)\b/.exec(h)
  if (m) {
    const nums = [m[1], m[2], m[3]].filter((x) => x !== undefined).map(Number)
    if (nums.length === 1) return nums[0]
    if (nums.length === 2) return Math.abs(nums[1] - nums[0]) + 1
    return Math.floor(Math.abs(nums[2] - nums[0]) / Math.max(1, Math.abs(nums[1]))) + 1
  }
  if ((m = /\{(-?\d+)\.\.(-?\d+)\}/.exec(h))) return Math.abs(Number(m[2]) - Number(m[1])) + 1
  if ((m = /\bin\s+((?:-?\d+\s*)+)$/.exec(h.trim()))) return m[1].trim().split(/\s+/).length
  if ((m = /\b(\d+)\s*\.\.\s*(\d+)\b/.exec(h))) return Math.abs(Number(m[2]) - Number(m[1])) + 1
  const bounds = [...h.matchAll(/(?:-l[te]|-g[te]|-ne|<=?|>=?)\s*(\d+)/gi)].map((x) => Number(x[1]))
  if (bounds.length) return Math.max(...bounds) + 1
  return null
}

// A for/foreach over things (files, names, hosts) rather than a count: walking a list, not waiting.
function walksAList(loop: Loop): boolean {
  if (loop.kind !== 'for' && loop.kind !== 'foreach') return false
  const h = loop.header.trim()
  if (/^\(\(/.test(h) || /;/.test(h)) return false // for ((i=0;...)) / for ($i=0; ...): a counter
  if (/\bseq\b|\{\d+\.\.\d+\}|\b\d+\s*\.\.\s*\d+\b/.test(h)) return false
  if (/\bin\s+(?:-?\d+\s*)+$/.test(h)) return false
  return true
}

export interface PollLoop {
  kind: 'loop' | 'deadline' | 'sleep' | 'follow'
  seconds: number | null // its sleeping, when written out (a loop: per round)
}

export const SHORT_PAUSE_S = 10 // a foreground sleep shorter than this, outside any loop, is fine
export const TINY_WAIT_S = 30 // a counted retry that sleeps at most this long in all is fine

// What makes this command a poll or a wait, or null. `background`: it runs with run_in_background
// (it waits without keeping the worker idle; never refused).
export function pollLoopOf(command: string, o: { background?: boolean } = {}): PollLoop | null {
  if (o.background) return null
  const text = scanText(command)
  if (!text.trim()) return null
  const loops = [...bashLoops(text), ...psLoops(text)]
  const waits = waitsIn(text)
  for (const loop of loops) {
    const inside = waits.filter((w) => w.at >= loop.start && w.end <= loop.end)
    const timed = (loop.kind === 'until' || loop.kind === 'while' || loop.kind === 'do') && DEADLINE.test(loop.header)
    if (!inside.length) {
      if (timed) return { kind: 'deadline', seconds: null }
      continue
    }
    // Pacing a walk over files or names (for f in *.png; do ...; sleep 1; done) isn't waiting.
    if (walksAList(loop) && !BREAKS.test(loop.body)) continue
    const per = inside.reduce((s, w) => s + w.seconds, 0)
    const n = iterationsOf(loop)
    if (n !== null && Number.isFinite(per) && n * per <= TINY_WAIT_S) continue
    return { kind: timed ? 'deadline' : 'loop', seconds: Number.isFinite(per) ? per : null }
  }
  // Outside every loop: a long foreground sleep, or following a log until the step times out.
  const outside = waits.filter((w) => !loops.some((l) => w.at >= l.start && w.end <= l.end) && Number.isFinite(w.seconds))
  const slept = outside.reduce((s, w) => s + w.seconds, 0)
  if (slept >= SHORT_PAUSE_S) return { kind: 'sleep', seconds: slept }
  return followsALog(text) ? { kind: 'follow', seconds: null } : null
}

const FOLLOW = new RegExp(`(?:^|[|(){}]|\\bthen\\b|\\bdo\\b|\\belse\\b)\\s*(?:timeout(?:\\.exe)?\\s+\\d+[smh]?\\s+)?(?:\\S*[\\\\/])?(?:tail(?:\\.exe)?\\b[^\\n|]*\\s-(?:[a-zA-Z]*[fF][a-zA-Z]*|-follow\\S*)(?=\\s|$)|watch\\s)`)
const FOLLOW_PS = /\b(?:Get-Content|gc|cat|type)\b[^\n|]*\s-Wait\b/i

// A followed log (tail -f, watch, Get-Content -Wait) that can run until the step times out. Ends by
// itself, so fine: under `timeout N` of at most TINY_WAIT_S seconds, or piped into head / Select-Object -First.
function followsALog(text: string): boolean {
  for (const chain of text.split(/\|\||&&|[;\n]|&(?!>)/)) {
    if (!FOLLOW.test(chain) && !FOLLOW_PS.test(chain)) continue
    const t = /^\s*timeout(?:\.exe)?\s+(\d+)(s?)\s/.exec(chain)
    if (t && Number(t[1]) <= TINY_WAIT_S) continue
    if (/\|\s*(?:\S*[\\/])?(?:head\b|Select-Object\s+-First\b|select\s+-First\b)/i.test(chain)) continue
    return true
  }
  return false
}

const WHAT: Record<PollLoop['kind'], (p: PollLoop) => string> = {
  loop: (p) => `it waits in a loop that sleeps${p.seconds ? ` ${p.seconds} s a round` : ''} and checks again (polling)`,
  deadline: () => 'it waits in a loop until a time limit runs out (polling)',
  sleep: (p) => `it sleeps for ${p.seconds} s in the foreground`,
  follow: () => 'it follows a log in the foreground (tail -f, watch or Get-Content -Wait), which keeps you idle until the step times out'
}

// The refusal, in plain words, with the right way for this kind of agent.
export function pollLoopReason(p: PollLoop, agent: HabitAgent = 'claude'): string {
  const why = `Evani.App refused this step: ${WHAT[p.kind](p)}, which keeps you idle for minutes. `
  if (agent === 'codex')
    return (
      why +
      "Instead: you can't run commands in the background, so run the long command itself once, in the foreground, with a generous timeout, and read its output. " +
      "Don't sleep and check again. Do other useful work before or after it."
    )
  return (
    why +
    'Instead: run the long command itself with run_in_background: true and carry on with other work; you get a notification when it ends. ' +
    'To wait for a line in a log or a file, use the Monitor tool with an until-condition, or run the wait loop itself with run_in_background: true. ' +
    `A short pause (under ${SHORT_PAUSE_S} s) outside a loop is fine.`
  )
}

// The refusal for a Bash or PowerShell step's input, or null.
export function pollLoopDenial(tool: string, input: unknown, agent: HabitAgent = 'claude'): string | null {
  if (!isShellTool(tool)) return null
  const i = (input ?? {}) as { command?: unknown; run_in_background?: unknown }
  const p = pollLoopOf(String(i.command ?? ''), { background: i.run_in_background === true })
  return p ? pollLoopReason(p, agent) : null
}

export const isShellTool = (tool: string): boolean => tool === 'Bash' || tool === 'PowerShell'

// ---- Splitting a command into its simple commands ----

// The simple commands of a line: split at ; && || | and new lines (strings already blanked).
function segmentsOf(text: string): string[] {
  return text
    .split(/\|\||&&|[;|\n]|&(?!>)/)
    .map((s) => s.trim())
    .filter(Boolean)
}

// A segment's command word, without leading VAR=x assignments, a path or .exe.
// Redirections (> out.txt, 2>&1, <in) are left out too.
function wordsOf(segment: string): string[] {
  const all = segment.split(/\s+/).filter(Boolean)
  const words: string[] = []
  for (let i = 0; i < all.length; i++) {
    const w = all[i]
    if (/^(?:\d*>>?|<|&>>?)$/.test(w)) {
      i++ // the bare redirect's target
      continue
    }
    if (/^(?:\d*>>?|<|&>)/.test(w)) continue
    words.push(w)
  }
  while (words.length && /^[A-Za-z_][\w]*=/.test(words[0])) words.shift()
  if (words[0]) words[0] = words[0].replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|bat)$/i, '')
  return words
}

// ---- Read-only shell steps ----

const READS = new Set([
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'cat', 'head', 'tail', 'less', 'more', 'sed', 'awk', 'find', 'ls', 'dir', 'tree', 'wc',
  'get-content', 'gc', 'type', 'select-string', 'sls', 'get-childitem', 'gci', 'get-item', 'gi'
])
const NEUTRAL = new Set([
  'cd', 'pushd', 'popd', 'set-location', 'sl', 'echo', 'printf', 'sort', 'uniq', 'cut', 'tr', 'nl', 'column', 'true', 'test-path', 'resolve-path',
  'select-object', 'select', 'where-object', 'where', '?', 'sort-object', 'format-table', 'ft', 'format-list', 'fl', 'out-string', 'measure-object',
  'measure', 'group-object', 'write-output', 'write-host'
])

// The read or search word when the command only reads or searches files (no writes, no edits, no
// other program), else null. git, node and the like never count: Grep and Read don't replace them.
export function shellReadOnly(command: string): string | null {
  const raw = String(command ?? '')
  if (/<<|@['"]\s*$/m.test(raw)) return null // feeding a heredoc to something
  let text = scanText(raw)
  if (/\$\(|`/.test(text)) return null // command substitution: could run anything
  // Redirects that write nothing: 2>/dev/null, 2>&1, >$null, > nul.
  text = text.replace(/\d?>>?\s*(?:\/dev\/null|\$null|nul\b|&\d)/gi, ' ')
  if (/>|\b(?:tee|Out-File|Set-Content|Add-Content|Tee-Object)\b/i.test(text)) return null
  let first: string | null = null
  for (const seg of segmentsOf(text)) {
    const words = wordsOf(seg)
    const w = (words[0] ?? '').toLowerCase()
    if (!w) continue
    if (NEUTRAL.has(w)) continue
    if (w === 'xargs') {
      const next = (words.slice(1).find((x) => !x.startsWith('-')) ?? '').toLowerCase()
      if (READS.has(next)) {
        first ??= next
        continue
      }
      return null
    }
    if (!READS.has(w)) return null
    if (w === 'sed' && words.some((x) => /^-[a-zA-Z]*i/.test(x) || x === '--in-place')) return null
    if (w === 'find' && words.some((x) => /^-(?:exec|execdir|ok|okdir|delete|fprint\w*)$/.test(x))) return null
    if (w === 'awk' && /\bsystem\s*\(|\|\s*getline|print[^;}]*>/.test(raw)) return null
    first ??= w
  }
  return first
}

import { READ_NUDGE } from './bible/work' // words: the Evani Bible
export { READ_NUDGE }

// ---- Whole suites ----

const RUNNERS = new Set(['run-low.mjs', 'nice', 'time', 'npx', 'pnpx', 'bunx', 'env', 'call', '&'])

// The command of a segment without its wrappers (node scripts/run-low.mjs ..., timeout 600 ..., npx ...).
function unwrapRunner(words: string[]): string[] {
  let w = words
  for (let guard = 0; guard < 6 && w.length; guard++) {
    const head = w[0].toLowerCase()
    if (head === 'node' && w[1] && /run-low\.mjs$/i.test(w[1])) w = w.slice(2)
    else if (head === 'timeout' && w[1] && /^\d+[smh]?$/.test(w[1])) w = w.slice(2)
    else if (RUNNERS.has(head)) w = w.slice(1)
    else break
    if (w[0]) w = [w[0].replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|bat)$/i, ''), ...w.slice(1)]
  }
  return w
}

// Cargo options that take a value (so the value isn't read as a test-name filter).
const CARGO_VALUED = new Set(['-j', '--jobs', '-F', '--features', '--target', '--manifest-path', '--profile', '--color', '--message-format', '-Z', '--config', '--target-dir', '--exclude'])
const CARGO_NARROW = new Set(['-p', '--package', '--test', '--bin', '--example', '--bench', '--doc', '--lib', '--bins', '--tests'])

// Positional words (not options or their values) in a command's arguments.
function positional(args: string[], valued: Set<string> = CARGO_VALUED): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') continue
    if (a.startsWith('-')) {
      if (valued.has(a) && !a.includes('=')) i++
      continue
    }
    out.push(a)
  }
  return out
}

function cargoFull(sub: string, args: string[]): string | null {
  const whole = args.includes('--workspace') || args.includes('--all')
  if (sub === 'clippy') return whole || !args.some((a) => a === '-p' || a === '--package' || a.startsWith('--package=')) ? 'cargo clippy' : null
  if (sub === 'test' || sub === 'nextest') {
    const rest = sub === 'nextest' ? args.slice(args[0] === 'run' ? 1 : 0) : args
    if (whole) return 'cargo test'
    if (rest.some((a) => CARGO_NARROW.has(a) || /^--(?:package|test|bin|example)=/.test(a))) return null
    // A test-name filter, before or after `--` (but not the test binary's own --options).
    return positional(rest).length ? null : 'cargo test'
  }
  return null
}

// Which whole suite this command runs ("npm test", "cargo test", "cargo clippy", "cargo xtask check",
// "geocheck", "typecheck", "node --test", ...), or null (a targeted check, or no check).
export function fullSuiteKind(command: string): string | null {
  const text = scanText(command, { keepStrings: true })
  for (const seg of segmentsOf(text)) {
    const w = unwrapRunner(wordsOf(seg))
    const head = (w[0] ?? '').toLowerCase()
    if (!head) continue
    const args = w.slice(1)
    if (/^(?:npm|pnpm|yarn|bun)$/.test(head)) {
      const i = args[0] === 'run' || args[0] === 'run-script' ? 1 : 0
      const script = args[i] ?? ''
      if (script === 'test' || script === 't' || (i === 0 && head === 'yarn' && script === 'test')) {
        const extra = positional(args.slice(i + 1), new Set())
        if (!extra.length) return `${head} test`
      }
      if (/^(?:typecheck|type-check|tsc|check-types)$/.test(script)) return 'typecheck'
      continue
    }
    if (head === 'tsc' || head === 'vue-tsc') {
      if (!args.some((a) => /\.[cm]?tsx?$/.test(a))) return 'typecheck'
      continue
    }
    if (head === 'node' && args.includes('--test')) {
      const files = args.filter((a) => !a.startsWith('-'))
      if (!files.length || files.some((f) => f.includes('*'))) return 'node --test'
      continue
    }
    if (head === 'cargo' || head === 'cargo-slot.mjs' || (head === 'node' && args[0] && /cargo-slot\.mjs$/i.test(args[0]))) {
      const a = head === 'node' ? args.slice(1) : args
      const sub = (a[0] ?? '').toLowerCase()
      if (sub === 'xtask') {
        const task = (a[1] ?? '').toLowerCase()
        if (task === 'geocheck') return 'geocheck'
        if (/^(?:check|ship|review|doctor|ci|test)$/.test(task)) return `cargo xtask ${task}`
        continue
      }
      const kind = cargoFull(sub, a.slice(1))
      if (kind) return kind
      continue
    }
    if (/geocheck/i.test(head)) return 'geocheck'
    if (head === 'vitest' || head === 'jest' || head === 'pytest' || head === 'playwright') {
      const rest = head === 'playwright' ? (args[0] === 'test' ? args.slice(1) : null) : args[0] === 'run' ? args.slice(1) : args
      if (rest && !positional(rest, new Set()).length) return head
      continue
    }
    if (head === 'go' && args[0] === 'test' && args.includes('./...')) return 'go test'
  }
  return null
}

// ---- Step labels (no file contents, no secrets: the program and what it runs, at most a few words) ----

const SUBCOMMANDS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'cargo', 'cargo-slot.mjs', 'git', 'go', 'dotnet', 'docker', 'make', 'pip', 'uv', 'deno', 'aws', 'adb', 'gradle', 'gradlew', 'mvn', 'flutter', 'rustup', 'winget', 'choco'])
const SCRIPT_FILE = /\.(?:mjs|cjs|js|ts|ps1|sh|py|rb|bat|cmd)$/i

// A step's short label: "npm test", "cargo build", "wait loop", "node check.mjs", "Grep",
// "mcp:request_review". Never more than the command's first words with paths cut to file names.
export function stepLabel(tool: string, input: unknown): string {
  if (!isShellTool(tool)) return tool.startsWith('mcp__') ? tool.replace(/^mcp__[^_]+__/, 'mcp:') : tool
  const cmd = String((input as { command?: unknown } | null)?.command ?? '')
  const background = (input as { run_in_background?: unknown } | null)?.run_in_background === true
  const suite = fullSuiteKind(cmd)
  if (suite) return suite
  if (pollLoopOf(cmd, { background })) return 'wait loop'
  if (shellReadOnly(cmd)) return 'shell read/search'
  const text = scanText(cmd)
  for (const seg of segmentsOf(text)) {
    const w = unwrapRunner(wordsOf(seg))
    const head = (w[0] ?? '').toLowerCase()
    if (!head || NEUTRAL.has(head)) continue
    const plain = w.slice(1).filter((x) => !x.startsWith('-'))
    const safe = (x: string | undefined) => {
      const name = (x ?? '').replace(/^.*[\\/]/, '')
      return /^[\w.@:+-]{1,40}$/.test(name) && !/[A-Za-z0-9_-]{24,}/.test(name) ? ` ${name}` : ''
    }
    // npm run build, cargo-slot.mjs test, node check.mjs: a known program's sub-command, or a script file's
    // name. Any other word is left out (it could be a password: mysql -p hunter2).
    const sub = SUBCOMMANDS.has(head) || SCRIPT_FILE.test(plain[0] ?? '') ? safe(plain[0]) : ''
    const more = sub && SUBCOMMANDS.has(head) && /^ (?:run|run-script|exec|x|xtask)$/.test(sub) ? safe(plain[1]) : ''
    return `${head}${sub}${more}`.slice(0, 60)
  }
  return tool
}

// ---- The per-run book: timing, the clock line, the third slow repeat, the read nudge ----

export const SLOW_STEP_MS = 2 * 60_000 // a step slower than this is slow
export const CLOCK_EVERY_MS = 10 * 60_000 // the clock line at most this often (and after a slow step)
export const READ_NUDGE_FIRST = 2 // the first nudge on this read-only shell step of a run
export const READ_NUDGE_EVERY = 10 // then on every this-many-th more
export const READ_NUDGE_MAX = 4 // and never more than this many in a run

export interface StepTime {
  tool: string
  label: string
  ms: number
  at: number // when it ended
  background?: boolean // sent to the background: its own time isn't known here
}

interface RunBook {
  startedAt: number
  pending: Map<string, { tool: string; label: string; at: number; suite: string | null }>
  done: StepTime[] // newest last (the last MAX_STEPS)
  roundFrom: number // index in `done` where this round began (request_review starts a new one)
  toolMs: number
  coveredUntil: number
  clockAt: number
  reads: number
  nudges: number
  slowByLabel: Map<string, number[]>
  suites: Map<string, { runs: number; ms: (number | null)[] }>
  warned: Set<string>
}

const MAX_STEPS = 400
const MAX_PENDING = 64

const minutes = (ms: number): string => {
  const m = ms / 60_000
  return m >= 10 ? `${Math.round(m)} min` : m >= 1 ? `${m.toFixed(1)} min` : `${Math.max(1, Math.round(ms / 1000))} s`
}

// The slowest steps, slowest first (steps sent to the background don't count: their time is unknown).
export function slowestOf(steps: readonly StepTime[], n = 3): StepTime[] {
  return steps.filter((s) => !s.background).slice().sort((a, b) => b.ms - a.ms).slice(0, n)
}

// "npm test 4.2 min; wait loop 3.0 min; cargo build 2.1 min" (or '' when nothing took a second).
export function slowestLine(steps: readonly StepTime[], n = 3): string {
  return slowestOf(steps, n)
    .filter((s) => s.ms >= 1000)
    .map((s) => `${s.tool === 'Bash' || s.tool === 'PowerShell' ? `${s.tool} ` : ''}${s.label} ${minutes(s.ms)}`)
    .join('; ')
}

export interface HabitBook {
  // Before a step: a warning to add (the third slow repeat), or null.
  pre(runId: string, toolUseId: string, tool: string, input: unknown): string | null
  // After a step (background: it was sent to the background): the clock line to add, or null.
  post(runId: string, toolUseId: string, o?: { background?: boolean }): string | null
  // A read-only shell step: true when this one should carry the nudge.
  readNudge(runId: string): boolean
  // This round's slowest steps, and a new round begins (request_review).
  takeRound(runId: string, n?: number): StepTime[]
  // The whole run's slowest steps so far (handovers).
  slowest(runId: string, n?: number): StepTime[]
  stats(runId: string): { elapsedMs: number; toolMs: number; steps: number; reads: number } | null
  forget(runId: string): void
}

export function createHabitBook(o: { now: () => number; maxRuns?: number }): HabitBook {
  const runs = new Map<string, RunBook>()
  const maxRuns = o.maxRuns ?? 300
  const bookOf = (runId: string): RunBook => {
    let b = runs.get(runId)
    if (!b) {
      const t = o.now()
      b = { startedAt: t, pending: new Map(), done: [], roundFrom: 0, toolMs: 0, coveredUntil: 0, clockAt: t, reads: 0, nudges: 0, slowByLabel: new Map(), suites: new Map(), warned: new Set() }
      runs.set(runId, b)
      if (runs.size > maxRuns) runs.delete(runs.keys().next().value!)
    }
    return b
  }

  return {
    pre(runId, toolUseId, tool, input) {
      const b = bookOf(runId)
      const label = stepLabel(tool, input)
      const suite = isShellTool(tool) ? fullSuiteKind(String((input as { command?: unknown } | null)?.command ?? '')) : null
      if (toolUseId) b.pending.set(toolUseId, { tool, label, at: o.now(), suite })
      // A step another hook refused never ends here: the oldest such leftovers are dropped.
      if (b.pending.size > MAX_PENDING) b.pending.delete(b.pending.keys().next().value!)
      // The same slow step a third time: twice already over 2 minutes, or a whole suite run twice
      // already where a run was slow or ran in the background (its time unknown here).
      const slow = b.slowByLabel.get(label) ?? []
      const s = suite ? b.suites.get(suite) : undefined
      const suiteSlow = !!s && s.runs >= 2 && s.ms.some((ms) => ms === null || ms >= SLOW_STEP_MS)
      if (suite && s) s.runs++
      else if (suite) b.suites.set(suite, { runs: 1, ms: [] })
      if (b.warned.has(label) || (slow.length < 2 && !suiteSlow)) return null
      b.warned.add(label)
      const took = slow.length ? `it took ${slow.slice(-2).map(minutes).join(' and ')} the last times` : 'it already ran twice'
      return (
        `Evani.App: this is the third run of "${label}" in your work (${took}). Before you run it again, make it faster ` +
        '(a narrower check for what changed, a cache, one test file or one crate), or say in your report why it has to run whole. ' +
        'Use `npm run test:quick` (bounded, with a time budget) while working and before you merge; the full suite runs at release time.'
      )
    },
    post(runId, toolUseId, p = {}) {
      const b = runs.get(runId)
      const start = b?.pending.get(toolUseId)
      if (!b || !start) return null
      b.pending.delete(toolUseId)
      const now = o.now()
      const ms = Math.max(0, now - start.at)
      const step: StepTime = { tool: start.tool, label: start.label, ms, at: now, ...(p.background ? { background: true } : {}) }
      b.done.push(step)
      if (b.done.length > MAX_STEPS) {
        b.done.shift()
        b.roundFrom = Math.max(0, b.roundFrom - 1)
      }
      // Time in tools, with steps that ran side by side counted once.
      b.toolMs += Math.max(0, now - Math.max(start.at, b.coveredUntil))
      b.coveredUntil = Math.max(b.coveredUntil, now)
      if (!p.background && ms >= SLOW_STEP_MS) b.slowByLabel.set(start.label, [...(b.slowByLabel.get(start.label) ?? []), ms].slice(-5))
      if (start.suite) b.suites.get(start.suite)?.ms.push(p.background ? null : ms)
      const slowStep = !p.background && ms >= SLOW_STEP_MS
      if (!slowStep && now - b.clockAt < CLOCK_EVERY_MS) return null
      b.clockAt = now
      const slowest = slowestLine(b.done, 2)
      return (
        `Evani.App clock: ${minutes(now - b.startedAt)} since this run started, ${minutes(b.toolMs)} of it in tools` +
        `${slowStep ? `; that step took ${minutes(ms)}` : ''}${slowest ? `. Slowest steps so far: ${slowest}` : ''}. ` +
        'Keep slow steps in the background and keep working; run only the checks for what changed (`npm run test:quick`).'
      )
    },
    readNudge(runId) {
      const b = bookOf(runId)
      b.reads++
      if (b.nudges >= READ_NUDGE_MAX) return false
      if (b.reads < READ_NUDGE_FIRST || (b.reads - READ_NUDGE_FIRST) % READ_NUDGE_EVERY !== 0) return false
      b.nudges++
      return true
    },
    takeRound(runId, n = 3) {
      const b = runs.get(runId)
      if (!b) return []
      const round = b.done.slice(b.roundFrom)
      b.roundFrom = b.done.length
      return slowestOf(round, n)
    },
    slowest(runId, n = 3) {
      const b = runs.get(runId)
      return b ? slowestOf(b.done, n) : []
    },
    stats(runId) {
      const b = runs.get(runId)
      return b ? { elapsedMs: o.now() - b.startedAt, toolMs: b.toolMs, steps: b.done.length, reads: b.reads } : null
    },
    forget(runId) {
      runs.delete(runId)
    }
  }
}

// ---- What the next round and the reviewer are told ----

// For the QQloop reviewer's input (a note, data only): this round's slowest steps.
export function reviewerTimingNote(steps: readonly StepTime[]): string | null {
  const line = slowestLine(steps)
  return line
    ? `How the builder spent its time this round (its 3 slowest steps, data): ${line}. If one is a poll loop, a full suite re-run after a small change or a slow step repeated, add it as a minor issue with a faster way.`
    : null
}

// For the builder's next round (added to the review's result): its last round's slowest steps.
export function builderTimingNote(steps: readonly StepTime[]): string | null {
  const line = slowestLine(steps)
  return line
    ? `Timing of your last round (3 slowest steps): ${line}. This round, run only the checks for what you change (npm run test:quick), keep slow steps in the background; the full suite runs at release time.`
    : null
}

// For a fresh worker carrying on a run (handover, switch): the previous worker's slowest steps.
export function handoverTimingNote(steps: readonly StepTime[]): string | null {
  const line = slowestLine(steps)
  return line ? `Timing of the previous worker's run (its 3 slowest steps): ${line}. Avoid repeating them: narrower checks while working, slow steps in the background.` : null
}

// ---- The rules workers get ----

// Checks stay bounded and nobody waits for a quiet PC (2026-10-31): helpers ran the whole suite per change, and a
// "quick" check on a shared file became the whole suite too, 30-60+ minutes each on a PC other projects kept at
// 80-100%, while resource_check told them to wait or ask the owner. test:quick is now bounded with a time budget
// (scripts/affectedTests.mjs, scripts/testBudget.mjs), the full suite runs at release, and the computer queue decides
// when a heavy command runs.
// The merge gate in one phrase, used by every text that names it (owner's rule 2026-10-31: "the minimal amount of
// tests to prove the system's robust"). The smoke set's files: SMOKE_TESTS in scripts/affectedTests.mjs.
import { MERGE_GATE_WORDS, WORK_HABITS_RULE, CODEX_WORK_HABITS_RULE } from './bible/work' // words: the Evani Bible
export { MERGE_GATE_WORDS, WORK_HABITS_RULE, CODEX_WORK_HABITS_RULE }
import { CHECKS_RULE, MONITOR_RULE } from './bible/work' // words: the Evani Bible
export { CHECKS_RULE, MONITOR_RULE }
// Claude workers only (Codex workers have no Monitor or background commands).


