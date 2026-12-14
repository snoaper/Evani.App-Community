// An AI account's sign-in, inside that account's own window (main/accountWebWindow.ts), never the normal browser.
// No Electron here (tests/accountSignIn.test.mjs).
//
// The owner (2026-11-21): "Every now and again, the accounts log out, we have to reauthorize. I would like to
// reauthorize the accounts Through the account open browser button which keeps the browsers associated to the
// accounts themselves, so that it opens the authentication in those browser areas ... Because if you did it
// outside, it could cross over into those other accounts that were already logged in." Confirmed: both Claude and
// OpenAI accounts; each account's existing window storage; pop-ups only inside that account's window; links that
// try to leave for the normal browser are blocked, never opened outside; started from the account card's sign-in
// prompt and from the ↗ window, the same flow either way.
//
// How each sign-in program is kept off the normal browser:
//   - Claude Code (`claude auth login`) opens the program named in BROWSER, else `rundll32 url,OpenURL`. It is
//     given a BROWSER that doesn't exist (claudeNoBrowser; in its environment and as a `--settings` file, and a
//     BROWSER in any settings it reads refuses the sign-in: see "A browser named in Claude Code's settings" below),
//     so nothing opens; it then prints its sign-in page,
//     which ends on Anthropic's code page (MANUAL_REDIRECT_URL, …/oauth/code/callback?code=…&state=…). That page
//     is loaded in the account's window; when the window reaches the code page, the code goes straight back to
//     Claude Code (`code#state` on its input, as the paste box does), checked against the state it printed.
//   - Codex (`codex login`) opens the system's browser itself (Windows' own opener; no setting turns it off), so
//     it runs only in device mode (`--device-auth`): it opens nothing, prints OpenAI's device page and a one-time
//     code, and the page opens in the account's window with the code shown above it.
// Nothing here logs or keeps a code, a token or a callback address: the code is handed over in memory only.

import path from 'node:path'
import type { WebProvider } from './accountWebWindowCore'

/** A BROWSER for Claude Code that is never there: starting it fails, so nothing is opened, and Claude Code prints its link. */
export function claudeNoBrowser(dir: string): string {
  return path.join(dir, '.evani-no-system-browser', 'never-opens-a-browser.exe')
}

// ---- A browser named in Claude Code's settings (security review M1, 2026-11-21) ----
// Claude Code applies the `env` block of its settings files to its own environment as it starts, after Evani.App
// set BROWSER, so an `env.BROWSER` there replaces the browser that never opens. An empty one is worse: Claude Code
// then falls through to `rundll32 url,OpenURL`, the system's default browser. Two guards, both on every sign-in:
//   1. The sign-in is started with `--settings <file>` naming the browser that never opens (claudeNoBrowserSettings):
//      a command-line setting wins over the user's, project's and local settings files (checked with the real
//      claude.exe, .evani/tmp/account-signin-fix1/probe.mjs).
//   2. Policy settings (managed files, their drop-in folder, the registry's policy keys, remote-managed settings)
//      win even over that, and any settings file we can read may carry one: if any names a browser (BROWSER in its
//      env, any value, even empty; or a `browser` key), the sign-in is refused before anything starts, with a plain
//      message (browserSettingFound). Account 1's settings are never copied on with BROWSER (accountDirs.ts sharedSettings).

/** Is this settings key Claude Code's browser? Windows' environment ignores case, so `browser` counts too. */
export const isBrowserKey = (key: string) => /^browser$/i.test(String(key ?? ''))

/**
 * Does this settings text name a browser for Claude Code? Its `env` names BROWSER (any value, even empty: an empty
 * one opens the system's browser), or it has a non-empty `browser` key. Text that can't be read as JSON but
 * mentions a browser counts too (fail closed: Claude Code may read what we can't).
 */
export function settingsNameABrowser(settingsJson: string | null): boolean {
  if (settingsJson == null) return false
  const text = String(settingsJson).replace(/^\uFEFF/, '')
  if (!text.trim()) return false
  let s: unknown
  try {
    s = JSON.parse(text)
  } catch {
    // Only where a key could be: a big config file caught mid-write mustn't refuse over a word in its history.
    return /browser\s*["']?\s*:/i.test(text)
  }
  if (!s || typeof s !== 'object') return false
  const o = s as Record<string, unknown>
  if (Object.keys(o).some((k) => isBrowserKey(k) && typeof o[k] === 'string' && (o[k] as string).trim() !== '')) return true
  const env = o.env
  return !!env && typeof env === 'object' && Object.keys(env as object).some(isBrowserKey)
}

/** One place Claude Code reads settings from: its plain name for the message, and its text (null: not there). */
export interface BrowserSettingSource {
  where: string
  text: string | null
}

/** The first settings source that names a browser for Claude Code, or null when none does. */
export function browserSettingFound(sources: readonly BrowserSettingSource[]): string | null {
  return sources.find((s) => settingsNameABrowser(s.text))?.where ?? null
}

/** What the user is told when a settings file names a browser: the sign-in would open outside the account's window. */
export const browserSettingRefusal = (where: string) =>
  `Sign-in stopped: ${where} chooses a browser for Claude Code (a BROWSER entry), which would open the sign-in outside this account’s own window, where another account may already be signed in. Remove that BROWSER entry, then try again.`

// Claude Code's global config file's names (`.claude${suffix}.json`; the suffix is for its test sign-in servers).
const CLAUDE_GLOBAL_CONFIG_NAMES = ['.claude.json', '.claude-custom-oauth.json', '.claude-local-oauth.json', '.claude-staging-oauth.json']

/**
 * Claude Code's global config files for a sign-in with this environment (review round 2, S1): it applies their `env`
 * too (checked with the real claude.exe 2.1.302, .evani/tmp/account-signin-review2 case global-json). As its bundle
 * reads them: `.claude.json` in CLAUDE_CONFIG_DIR, else in the home folder; and the older `.config.json` in its config
 * folder, which wins when it is there. The config folder's own `.claude.json` is checked too (it costs nothing).
 */
export function claudeGlobalConfigFiles(configDir: string, env: Record<string, string | undefined>, home: string | undefined): string[] {
  const bases = [configDir, env.CLAUDE_CONFIG_DIR || home].filter((b): b is string => !!b)
  const files = [path.join(configDir, '.config.json')]
  for (const base of bases) for (const name of CLAUDE_GLOBAL_CONFIG_NAMES) files.push(path.join(base, name))
  return [...new Set(files)]
}

/**
 * The settings files Claude Code reads on Windows for a sign-in with this config folder, started in this folder.
 * `env`: the sign-in's own environment (its CLAUDE_CONFIG_DIR, ProgramFiles, ProgramData); `home`: the home folder.
 */
export function claudeSettingsFiles(configDir: string, cwd: string, env: Record<string, string | undefined>, home?: string): { where: string; file?: string; dir?: string }[] {
  const out: { where: string; file?: string; dir?: string }[] = [
    { where: 'this account’s Claude settings', file: path.join(configDir, 'settings.json') },
    { where: 'this account’s Claude managed settings', file: path.join(configDir, 'remote-settings.json') },
    ...claudeGlobalConfigFiles(configDir, env, home).map((file) => ({ where: 'this account’s Claude config file (.claude.json)', file })),
    { where: 'the Claude settings in the sign-in’s folder', file: path.join(cwd, '.claude', 'settings.json') },
    { where: 'the Claude settings in the sign-in’s folder', file: path.join(cwd, '.claude', 'settings.local.json') }
  ]
  const bases = [env.ProgramFiles || 'C:\\Program Files', env.ProgramData || 'C:\\ProgramData']
  for (const base of [...new Set(bases)]) {
    out.push({ where: 'this computer’s Claude Code policy', file: path.join(base, 'ClaudeCode', 'managed-settings.json') })
    out.push({ where: 'this computer’s Claude Code policy', dir: path.join(base, 'ClaudeCode', 'managed-settings.d') })
  }
  return out
}

/** The registry keys holding Claude Code's policy settings on Windows (value "Settings", JSON). */
export const CLAUDE_POLICY_KEYS = ['HKLM\\SOFTWARE\\Policies\\ClaudeCode', 'HKCU\\SOFTWARE\\Policies\\ClaudeCode']

/** The "Settings" value in `reg query <key> /v Settings` output; the whole output when its form is unusual (still checked). */
export function policyRegistryText(output: string): string | null {
  const text = String(output ?? '')
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*Settings\s+REG_\w+\s+(.*?)\s*$/i.exec(line)
    if (m) return m[1] || null
  }
  return text.trim() ? text : null
}

// Variables that would move where Claude Code reads its policy settings from, which outrank the `--settings` override,
// or send its sign-in to another sign-in server (review round 2, S3). A sign-in never wants them: removed, any case.
const SIGN_IN_ENV_REMOVED = ['CLAUDE_CODE_MANAGED_SETTINGS_PATH', 'CLAUDE_CODE_REMOTE_SETTINGS_PATH', 'CLAUDE_CODE_MOCK_REMOTE_SETTINGS', 'CLAUDE_CODE_CUSTOM_OAUTH_URL']

/**
 * The sign-in's environment, from the one every `claude` process gets: without the variables that move Claude Code's
 * policy settings (SIGN_IN_ENV_REMOVED) and without any BROWSER of another case, and with BROWSER the one that never
 * opens (claudeNoBrowser). Windows' environment ignores case, so each is matched in any case.
 */
export function claudeSignInEnv(base: Record<string, string>, noBrowser: string): Record<string, string> {
  const removed = new Set(SIGN_IN_ENV_REMOVED.map((k) => k.toUpperCase()))
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (removed.has(key.toUpperCase()) || isBrowserKey(key)) continue
    env[key] = value
  }
  env.BROWSER = noBrowser
  return env
}

/** The `--settings` file for a sign-in: its only setting is the browser that never opens. */
export function claudeNoBrowserSettings(dir: string): { file: string; text: string } {
  return {
    file: path.join(dir, '.evani-no-system-browser', 'sign-in-settings.json'),
    text: JSON.stringify({ env: { BROWSER: claudeNoBrowser(dir) } }, null, 2)
  }
}

/** `claude <args>` for a sign-in: the never-opening browser's settings file first (a top-level option), then auth login. */
export const claudeSignInArgs = (settingsFile: string) => ['--settings', settingsFile, 'auth', 'login', '--claudeai']

const hostIn = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`)
const parse = (url: string): URL | null => {
  try {
    return new URL(String(url ?? ''))
  } catch {
    return null
  }
}

// Claude's sign-in page lives on these; its code page on these.
const CLAUDE_AUTHORIZE_SITES = ['claude.com', 'claude.ai', 'anthropic.com']
const CLAUDE_CODE_PAGES = ['platform.claude.com', 'console.anthropic.com']
const CLAUDE_CODE_PATH = '/oauth/code/callback'
// OpenAI's device page for Codex.
const CODEX_DEVICE_HOST = 'auth.openai.com'
const CODEX_DEVICE_PATH = /^\/codex\/device\/?$/

/** The sign-in page Claude Code printed (the whole link, which ends its line), only if it is Claude's own over https. */
export function claudeAuthorizeUrl(output: string): string | null {
  // Only a link whose line has ended: output can arrive split inside it (review N1), and a cut-off link would break the sign-in.
  for (const m of String(output ?? '').matchAll(/https:\/\/[^\s]+(?=\r?\n)/g)) {
    if (claudeSignInPage(m[0])) return m[0]
  }
  return null
}

function claudeSignInPage(url: string): boolean {
  const u = parse(url)
  if (!u || u.protocol !== 'https:' || u.username || u.password || u.port) return false
  const host = u.hostname.toLowerCase()
  return CLAUDE_AUTHORIZE_SITES.some((d) => hostIn(host, d)) && /\/oauth\/authorize\/?$/.test(u.pathname) && !!u.searchParams.get('state')
}

function codexDevicePage(url: string): boolean {
  const u = parse(url)
  return !!u && u.protocol === 'https:' && !u.username && !u.password && !u.port && u.hostname.toLowerCase() === CODEX_DEVICE_HOST && CODEX_DEVICE_PATH.test(u.pathname)
}

/** May this address be loaded in the account's window as its sign-in page? Its provider's own sign-in page only. */
export function signInPageAllowed(provider: WebProvider, url: string, testOrigin?: string): boolean {
  if (testOrigin && parse(url)?.origin === testOrigin) return true
  return provider === 'claude' ? claudeSignInPage(url) : provider === 'openai' ? codexDevicePage(url) : false
}

/** The state a sign-in page carries (Claude's code page must bring the same one back). */
export function oauthState(url: string): string | null {
  return parse(url)?.searchParams.get('state') || null
}

/**
 * Claude's code page (where the sign-in ends), reached in the account's window: what Claude Code is given
 * (`code#state`), only for the sign-in it started (the same state). Anything else: null.
 */
export function claudeCodeFrom(url: string, expectedState: string | null | undefined, testOrigin?: string): string | null {
  if (!expectedState) return null
  const u = parse(url)
  if (!u) return null
  const test = !!testOrigin && u.origin === testOrigin
  if (!test && (u.protocol !== 'https:' || u.username || u.password || u.port || !CLAUDE_CODE_PAGES.includes(u.hostname.toLowerCase()))) return null
  if (u.pathname.replace(/\/$/, '') !== CLAUDE_CODE_PATH) return null
  const code = u.searchParams.get('code') ?? ''
  const state = u.searchParams.get('state') ?? ''
  // A code or state with a "#" or a line break would change what Claude Code reads.
  if (!code || state !== expectedState || /[#\s]/.test(code) || /[#\s]/.test(state)) return null
  return `${code}#${state}`
}

/** Is this Claude's code page at all (whatever it carries)? It is never shown: its code is the sign-in's. */
export function isClaudeCodePage(url: string, testOrigin?: string): boolean {
  const u = parse(url)
  if (!u) return false
  const test = !!testOrigin && u.origin === testOrigin
  return (test || (u.protocol === 'https:' && CLAUDE_CODE_PAGES.includes(u.hostname.toLowerCase()))) && u.pathname.replace(/\/$/, '') === CLAUDE_CODE_PATH
}

// ---- The account window's strip while a sign-in runs ----

export interface SignInStripInput {
  provider: WebProvider
  who: string
  /** Evani.App's own sign-in for this account is gone (the card's warning): offer "Sign in again". */
  needed: boolean
  /** A sign-in is running in this window: what the user does now (Codex's one-time code, for one). */
  running?: { note: string } | null
}

/** The strip's words and links for Evani.App's sign-in of this account, or null when there is nothing to say. */
export function signInStrip(s: SignInStripInput): { text: string; links: { href: string; words: string; strong?: boolean }[] } | null {
  const app = s.provider === 'claude' ? 'Claude' : 'ChatGPT'
  if (s.running) return { text: s.running.note, links: [{ href: 'evani-acct:cancel-signin', words: 'Cancel sign-in' }] }
  if (s.needed) return { text: `Evani.App’s ${app} sign-in for ${s.who} has ended. Sign in again here: it stays in this window, so your other accounts aren’t touched.`, links: [{ href: 'evani-acct:signin', words: 'Sign in again', strong: true }] }
  return null
}

/** What the strip says while Claude's sign-in runs in the window. */
export const claudeSignInNote = (who: string) => `Signing in ${who} for Evani.App: finish below with the same Claude account. Evani.App picks up the sign-in by itself.`
/** What the strip says while Codex's device sign-in runs: the one-time code to enter on the page below. */
export const codexSignInNote = (who: string, code: string) => `Signing in ${who} for Evani.App: sign in below with the same ChatGPT account, then enter this one-time code: ${code}`
