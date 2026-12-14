// Test and preview browsers stay out of sight. On 2026-10-24 a worker previewing the website ran
//   P=.evani/tmp/sitepreview/prof; "$C" --headless=new --mute-audio ... --user-data-dir=$P ...
// and the owner got a blocking Windows box: "Failed To Create Data Directory: Google Chrome cannot
// read and write to its data directory: .evani/tmp/sitepreview/prof". Chrome on Windows moves its
// working folder into its own install folder (C:\Program Files\Google\Chrome\Application\<version>)
// as it starts, so a relative profile path points into Program Files, which it may not write; it
// then shows that box with a plain Windows MessageBox, which --headless does not stop, and waits
// for a click. This is the check Evani.App runs before a Bash, PowerShell or Monitor step starts
// (src/main/browserLaunchGuard.ts): a step that starts Chrome, Edge, Chromium or Brave must run
// it headless and muted, with an absolute profile folder that isn't the user's own, and a step
// may not open a web address in the user's own browser. Scripts the step runs get a light look too.
// Plain data and helpers, no imports beyond appKillBlock's script finder.
import { scriptRuns, type ScriptKind } from './appKillBlock'

export type BrowserLaunchProblem = 'not-headless' | 'not-muted' | 'relative-profile' | 'own-profile' | 'opens-url'

export interface BrowserLaunchDenial {
  problem: BrowserLaunchProblem
  detail: string
}

const BROWSER_NAMES = 'chrome|msedge|chromium|chromium-browser|google-chrome|brave'
// A browser program name as a word of its own (a path ending in it, or quoted).
const BROWSER_TOKEN = new RegExp(`(?:^|[\\s"'&(=/\\\\])(?:${BROWSER_NAMES})(?:\\.exe)?["']?(?=$|[\\s;|&)])`, 'i')
// ...followed by what only a launch has: a -- switch, a web address or Start-Process's argument list.
const BROWSER_LAUNCH = new RegExp(
  `(?:^|[\\s"'&(=/\\\\])(?:${BROWSER_NAMES})(?:\\.exe)?["']?\\s+(?:["']?--[A-Za-z]|["']?(?:https?|file|about|data|chrome):|-(?:ArgumentList|Args)\\b)`,
  'i'
)
// Commands that start what they're given (so the browser named after them is started).
const STARTERS = /^(?:start|start-process|saps|explorer|explorer\.exe|rundll32|rundll32\.exe)$/i
// First words of commands that only mention a browser (look it up, stop it, search for it, print it).
const ONLY_MENTIONS = new RegExp(
  '^(?:get-process|stop-process|get-ciminstance|get-wmiobject|taskkill|tasklist|wmic|kill|pkill|killall|where|where\\.exe|which|' +
    'get-command|gcm|test-path|get-item|get-childitem|gci|ls|dir|resolve-path|split-path|join-path|grep|egrep|rg|findstr|' +
    'select-string|sls|sed|awk|cat|type|head|tail|less|more|echo|printf|write-output|write-host|git|reg|get-itemproperty)$',
  'i'
)
const WEB_ADDRESS = /["']?https?:\/\/[^\s"']+/i

// The user's own profile folders (never to be used by a test browser).
const OWN_PROFILE = /(?:Google[\\/]Chrome(?: Beta| Dev| SxS)?|Microsoft[\\/]Edge(?: Beta| Dev| SxS)?|Chromium|BraveSoftware[\\/]Brave-Browser)[\\/]User Data/i

// Heredoc and here-string bodies are file text being written, not commands.
export function withoutHereText(command: string): string {
  return command
    .replace(/<<-?\s*(["']?)([A-Za-z_]\w*)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, (m) => m.slice(0, m.indexOf('\n')))
    .replace(/@'\r?\n[\s\S]*?\r?\n'@/g, "''")
    .replace(/@"\r?\n[\s\S]*?\r?\n"@/g, '""')
}

// Simple variables set in the same step (Bash `P=x`, `export P=x`; PowerShell `$P = 'x'`), put in where they're used.
export function expandSimpleVars(command: string): string {
  const vars = new Map<string, string>()
  for (const m of command.matchAll(/(?:^|[\s;&|(])(?:export\s+)?([A-Za-z_]\w*)=(?:"([^"]*)"|'([^']*)'|([^\s;&|)]*))/g)) vars.set(m[1], m[2] ?? m[3] ?? m[4] ?? '')
  // PowerShell: quoted values only (`$P = Join-Path ...` is a command, not a path).
  for (const m of command.matchAll(/\$([A-Za-z_]\w*)\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?=$|[;\r\n|}])/g)) {
    if (m[1].toLowerCase() === 'env') continue
    vars.set(m[1], m[2] ?? m[3] ?? '')
  }
  if (!vars.size) return command
  let out = command
  for (let pass = 0; pass < 2; pass++) {
    out = out.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)(?![\w:])/g, (whole, a, b) => {
      const v = vars.get(a ?? b)
      return v === undefined ? whole : v
    })
  }
  return out
}

export function words(segment: string): string[] {
  const out: string[] = []
  for (const x of segment.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(x[1] ?? x[2] ?? x[3] ?? '')
  return out
}

// The first real word of a segment (past `&`, `(`, `{`, `do`, `then`, `cmd /c` and env assignments) and its place.
export function leadWord(w: string[]): { lead: string; at: number } {
  let i = 0
  for (;;) {
    if (i >= w.length) return { lead: '', at: i }
    const x = w[i].replace(/^[({]+/, '')
    if (!x || /^(?:&|do|then|else|exec|time|nohup|call|\.)$/i.test(x) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(x)) i++
    else if (/^cmd(?:\.exe)?$/i.test(x) && /^\/{1,2}[ck]$/i.test(w[i + 1] ?? '')) i += 2
    else return { lead: x.replace(/^.*[\\/]/, ''), at: i }
  }
}

// PowerShell Start-Process switches that take a value (skipped to find what it starts).
const VALUE_SWITCHES = /^-(?:WindowStyle|WorkingDirectory|Verb|RedirectStandard\w+|Credential)$/i

// What a start command starts: its first word that isn't a switch, a window title or a switch's value.
function startTarget(w: string[], at: number): string {
  for (let i = at + 1; i < w.length; i++) {
    const x = w[i]
    if (!x) continue
    if (VALUE_SWITCHES.test(x)) { i++; continue }
    if (/^-FilePath$/i.test(x)) return w[i + 1] ?? ''
    if (/^-/.test(x) || /^\/{1,2}[A-Za-z]+$/.test(x)) continue
    return x
  }
  return ''
}

// Whether a profile folder value is a full path (a drive, a share, a Git Bash /c/ path or any rooted path).
// Values that still hold a variable ($X, %X%) can't be judged here and pass.
export function profilePathIsAbsolute(value: string): boolean | null {
  const v = value.trim().replace(/^["']|["']$/g, '')
  if (!v || /[$%`]/.test(v)) return null
  return /^[A-Za-z]:[\\/]/.test(v) || /^\\\\/.test(v) || /^\//.test(v)
}

function profileValues(text: string): string[] {
  const out: string[] = []
  // The whole switch quoted ("--user-data-dir=C:\...\User Data"), then the value alone quoted or bare.
  for (const m of text.matchAll(/"--user-data-dir=([^"]*)"|'--user-data-dir=([^']*)'/gi)) out.push(m[1] ?? m[2] ?? '')
  if (out.length) return out
  for (const m of text.matchAll(/--user-data-dir(?:=|\s+)(?:"([^"]*)"|'([^']*)'|([^\s"'`,\])]+))/gi)) out.push(m[1] ?? m[2] ?? m[3] ?? '')
  return out
}

// What is wrong with one browser launch (its text from the program name to the end of its command), or null.
function launchProblem(launch: string): BrowserLaunchDenial | null {
  for (const p of profileValues(launch)) {
    if (OWN_PROFILE.test(p)) return { problem: 'own-profile', detail: p }
    if (profilePathIsAbsolute(p) === false) return { problem: 'relative-profile', detail: p }
  }
  if (!/--headless\b/i.test(launch)) return { problem: 'not-headless', detail: /--version\b/i.test(launch) ? 'version' : '' }
  if (!/--mute-audio\b/i.test(launch)) return { problem: 'not-muted', detail: '' }
  return null
}

// The problem with a command's browser launches, or null when it starts none (or only safe ones).
export function browserLaunchReason(command: string): BrowserLaunchDenial | null {
  if (!command) return null
  const text = expandSimpleVars(withoutHereText(command))
  for (const segment of text.split(/\r?\n|&&|\|\||[;|]/)) {
    const s = segment.trim()
    if (!s) continue
    const w = words(s)
    const { lead, at } = leadWord(w)
    if (ONLY_MENTIONS.test(lead)) continue
    const target = STARTERS.test(lead) ? startTarget(w, at) : ''
    const startsBrowser = !!target && BROWSER_TOKEN.test(` ${target}`)
    const launch = BROWSER_LAUNCH.exec(s)
    if (launch || startsBrowser) {
      const r = launchProblem(startsBrowser ? s : s.slice(launch!.index))
      if (r) return r
      continue
    }
    if (target && WEB_ADDRESS.test(target)) return { problem: 'opens-url', detail: target }
  }
  return null
}

// A browser started from program code: a spawn-type call whose first argument is the browser program
// (`spawn('chrome', ...)`, `spawn("C:/.../chrome.exe", [...])`), or a quoted path ending in the browser's program
// name (a launch through a variable). A bare quoted word like 'chromium' (a folder name) or 'no-chrome' (a CSS id)
// is not one.
const BROWSER_PROGRAM_NAME = '(?:chrome|msedge|chromium|brave|chromium-browser|google-chrome)(?:\\.exe)?'
const SCRIPT_BROWSER_CALL = new RegExp(
  `\\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|Popen|subprocess\\.run|subprocess\\.call)\\s*\\(\\s*\\[?\\s*["'\`](?:[^"'\`\\n]*[/\\\\])?${BROWSER_PROGRAM_NAME}["'\`\\s]`,
  'i'
)
const SCRIPT_BROWSER_PATH = new RegExp(`["'\`][^"'\`\\n]*[/\\\\]${BROWSER_PROGRAM_NAME}["'\`]`, 'i')
// Words that mean a browser is driven by program (Playwright, Puppeteer, Selenium).
const BROWSER_DRIVER = /\b(?:puppeteer|playwright|selenium|webdriver|chromedriver)\b|\b(?:chromium|firefox|webkit|chrome)\s*\.\s*launch/i

// A script's text, checked as its kind: a shell script as commands; program code by a light look
// (a headless:false browser, a literal relative profile folder, or a browser program started with no headless switch at all).
export function scriptBrowserReason(text: string, kind: ScriptKind): BrowserLaunchDenial | null {
  if (kind === 'shell') {
    const lines = text.split(/\r?\n/).filter((l) => !/^\s*(?:#|rem\b|::)/i.test(l))
    return browserLaunchReason(lines.join('\n'))
  }
  const code = text.replace(/^\s*(?:\/\/|#).*$/gm, '')
  // A node:test unit test holds sample launch commands as fixture text (tests/browserLaunchBlock.test.mjs
  // itself); it can't be told from a real launch by a light look, and by repo rule unit tests start no
  // browser (browser-driving checks are scripts/*-check.mjs, which are looked at).
  if (/(?:\bfrom\s*|\brequire\s*\(\s*)["']node:test["']/.test(code)) return null
  // `headless: false` only counts next to a browser driver (an app's own `headless` option is not a window).
  if (/\bheadless\s*[:=]\s*(?:false|False)\b/.test(code) && BROWSER_DRIVER.test(code)) return { problem: 'not-headless', detail: 'headless: false' }
  for (const m of code.matchAll(/--user-data-dir=([^"'`$\s{,\])]+)/gi)) {
    if (OWN_PROFILE.test(m[1])) return { problem: 'own-profile', detail: m[1] }
    if (profilePathIsAbsolute(m[1]) === false) return { problem: 'relative-profile', detail: m[1] }
  }
  for (const m of code.matchAll(/\buser_?data_?dir\s*[:=]\s*["']([^"']+)["']/gi)) {
    if (OWN_PROFILE.test(m[1])) return { problem: 'own-profile', detail: m[1] }
    if (profilePathIsAbsolute(m[1]) === false) return { problem: 'relative-profile', detail: m[1] }
  }
  // The browser's name must be the program itself (a quoted word or the end of a path), not part of another
  // word: `'no-chrome'`, `chrome120` or `.chrome-frame` in page text or a CSS id are not a launch.
  const startsBrowser =
    SCRIPT_BROWSER_CALL.test(code) ||
    (SCRIPT_BROWSER_PATH.test(code) && /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|Popen|subprocess\.run|subprocess\.call)\s*\(/.test(code))
  if (startsBrowser && !/--headless\b|\bheadless\s*[:=]/.test(code)) return { problem: 'not-headless', detail: '' }
  if (startsBrowser && /--headless\b/.test(code) && !/--mute-audio\b/.test(code)) return { problem: 'not-muted', detail: '' }
  return null
}

export const SAFE_BROWSER_HOW =
  'To look at a page, the html_preview tool or the Browser tab tools are simplest. To run Chrome or Edge yourself, start it hidden and silent ' +
  'with a full profile path you have made first, inside the project\'s .evani/tmp folder: in Bash ' +
  '`P="$(pwd -W)/.evani/tmp/<name>/profile"; mkdir -p "$P"; "/c/Program Files/Google/Chrome/Application/chrome.exe" --headless=new --mute-audio --no-first-run --no-default-browser-check --user-data-dir="$P" ...`; ' +
  'in PowerShell `$P = Join-Path (Get-Location) \'.evani\\tmp\\<name>\\profile\'; New-Item -ItemType Directory -Force $P | Out-Null; ' +
  '& \'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe\' --headless=new --mute-audio --no-first-run --no-default-browser-check "--user-data-dir=$P" ...`; ' +
  'in a Node script, path.resolve the profile, fs.mkdirSync(it, { recursive: true }), then spawn with windowsHide: true. Stop it afterwards by its PID.'

export function browserLaunchMessage(d: BrowserLaunchDenial): string {
  const why: Record<BrowserLaunchProblem, string> = {
    'not-headless':
      d.detail === 'version'
        ? 'on Windows `chrome.exe --version` (and msedge.exe) opens a real browser window instead of printing the version. Read it with ' +
          '`(Get-Item \'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe\').VersionInfo.ProductVersion` in PowerShell.'
        : 'it would start Chrome or Edge without --headless (or with headless: false), so a browser window would appear on the user\'s screen.',
    'not-muted': 'it would start Chrome or Edge without --mute-audio, so the page could play sound on the user\'s speakers.',
    'relative-profile':
      `its browser profile folder (--user-data-dir ${d.detail}) is not a full path. Chrome moves into its own install folder as it starts, so a short path ` +
      'points into Program Files; Chrome then shows a "Failed To Create Data Directory" box on the user\'s screen and waits for a click, even with --headless.',
    'own-profile': `it would use the user's own browser profile (${d.detail}). Test browsers never touch the user's real profile, sign-ins or tabs.`,
    'opens-url':
      `it would open ${d.detail} in the user's own browser, on their screen. If the user should see a page, put its address in your reply (it gets a Browser tab button).`
  }
  return `This step was not run: ${why[d.problem]} Test and preview browsers never show a window or box to the user. ${SAFE_BROWSER_HOW}`
}

// The Bash, PowerShell or Monitor step's refusal text, or null when the step is fine. `readScript`: the
// text of a script file the step runs (null when it can't be read), for a light look inside.
export function browserLaunchDenial(toolName: string, toolInput: unknown, readScript?: (file: string) => string | null): string | null {
  if (toolName !== 'Bash' && toolName !== 'PowerShell' && toolName !== 'Monitor') return null
  const command = (toolInput as { command?: unknown } | null | undefined)?.command
  if (typeof command !== 'string') return null
  const d = browserLaunchReason(command)
  if (d) return browserLaunchMessage(d)
  if (!readScript) return null
  for (const s of scriptRuns(command)) {
    const text = readScript(s.file)
    const r = text ? scriptBrowserReason(text, s.kind) : null
    if (r) return browserLaunchMessage(r).replace(/^This step was not run: /, `This step was not run: the script it runs (${s.file}) has a browser start where `)
  }
  return null
}
