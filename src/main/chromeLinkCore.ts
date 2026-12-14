// Why Claude in Chrome isn't connected, in plain words.
//
// Claude Code (2.1.x) reaches the browser through Anthropic's bridge: the
// session connects as its own claude.ai account, and the Claude extension in
// Chrome or Edge connects as whichever account it is signed in to. A browser
// only shows up for a session when the two accounts match, the browser is
// open, the extension is on and its sign-in is still valid. Evani.App runs
// several Claude accounts (one config folder each), so "installed" is not the
// same as "connected to this project".
//
// When Claude Code reports no browser, chromeLink.ts gathers what this
// computer says about each browser (open or not, the extension installed and
// on, and the account it is signed in to, from the extension's own storage)
// and diagnoseChrome() turns it into one reason and one step to fix it.
//
// No Electron or Node imports: tests load it directly.

export const CLAUDE_EXTENSION_ID = 'fcoeoabgfenejglbffodgkkbkcdhcgfn' // "Claude" on the Chrome Web Store (Edge installs the same one)

export type BrowserName = 'Chrome' | 'Edge'

// What the extension's storage says about its sign-in.
export interface ExtensionSignIn {
  accountUuid?: string // the claude.ai account it is signed in as
  orgUuid?: string // that account's organization
  authFailure?: string // e.g. "session_expired": signed out until signed in again
  connected?: boolean // its own "connected to the bridge" flag
}

export interface ExtensionProfile extends ExtensionSignIn {
  browser: BrowserName
  profile: string // the profile folder: "Default", "Profile 1"
  profileName?: string // the name the browser shows for it
  enabled: boolean
}

export interface BrowserFacts {
  browser: BrowserName
  running: boolean // your browser (its own profile folder) is open
  testOnly?: boolean // its program runs, but only as a test browser a project started (Playwright, Puppeteer)
  profiles: ExtensionProfile[] // profiles with the extension installed
}

// Is your browser open? On Windows the program running isn't enough: a test
// browser a project started (Playwright's Chrome) is chrome.exe too. Chrome and
// Edge keep a "lockfile" in their profile folder while open and remove it when
// they close, so both must be true. lockfile null: couldn't look (the program decides).
export function browserOpen(o: { platform: string; programRunning: boolean; lockfile: boolean | null }): boolean {
  if (!o.programRunning) return false
  return o.platform !== 'win32' || o.lockfile !== false
}

export interface AccountFacts {
  id: string
  label: string // "Account 2"
  email?: string
  accountUuid?: string
  orgUuid?: string
}

export type ChromeProblem = 'not-installed' | 'turned-off' | 'browser-closed' | 'signed-out' | 'expired' | 'other-account' | 'not-connected' | 'unknown'

export interface ChromeDiagnosis {
  problem: ChromeProblem
  reason: string // one plain sentence: why it isn't connected
  fix: string // one plain sentence: what to do
  details?: string[] // one line per browser profile, when there are several
}

// ---- Reading the extension's storage ----

function parse(raw: string | undefined): unknown {
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const uuid = (v: unknown) => (typeof v === 'string' && UUID.test(v) ? v.toLowerCase() : undefined)

// The extension's chrome.storage.local (newest value of each key, as JSON
// text) -> who it is signed in as. Keys seen in version 1.0.x: accountUuid,
// permissionConsentOwner, tokenOrg {uuid}, lastActiveOrgHint,
// lastAuthFailureReason (set when its sign-in fails, removed on sign-in) and
// mcpConnected. Anything missing is left out.
export function extensionSignIn(values: Map<string, { value: string }> | Record<string, string>): ExtensionSignIn {
  const get = (k: string): string | undefined => (values instanceof Map ? values.get(k)?.value : values[k])
  const tokenOrg = parse(get('tokenOrg')) as { uuid?: unknown } | undefined
  const failure = parse(get('lastAuthFailureReason'))
  const connected = parse(get('mcpConnected'))
  const out: ExtensionSignIn = {}
  const account = uuid(parse(get('accountUuid'))) ?? uuid(parse(get('permissionConsentOwner')))
  const org = uuid(tokenOrg && typeof tokenOrg === 'object' ? tokenOrg.uuid : undefined) ?? uuid(parse(get('lastActiveOrgHint')))
  if (account) out.accountUuid = account
  if (org) out.orgUuid = org
  if (typeof failure === 'string' && failure.trim()) out.authFailure = failure.trim()
  if (typeof connected === 'boolean') out.connected = connected
  return out
}

// Whether a browser's preferences say the extension is turned off.
// `settings` is extensions.settings[<id>] from Preferences or Secure Preferences.
export function extensionDisabled(settings: unknown): boolean {
  if (!settings || typeof settings !== 'object') return false
  const s = settings as { state?: unknown; disable_reasons?: unknown }
  const reasons = s.disable_reasons
  if (Array.isArray(reasons) ? reasons.length > 0 : typeof reasons === 'number' && reasons > 0) return true
  return s.state === 0
}

// ---- Accounts ----

type Match = 'same' | 'other' | 'unknown'

function accountMatch(p: ExtensionSignIn, account: AccountFacts): Match {
  if (p.accountUuid && account.accountUuid) return p.accountUuid === account.accountUuid.toLowerCase() ? 'same' : 'other'
  if (p.orgUuid && account.orgUuid) return p.orgUuid === account.orgUuid.toLowerCase() ? 'same' : 'other'
  return 'unknown'
}

const accountText = (a: AccountFacts) => (a.email ? `${a.label} (${a.email})` : a.label)

// The account an extension is signed in to, by name if Evani.App knows it.
function whoText(p: ExtensionSignIn, accounts: AccountFacts[]): string {
  const known = accounts.find(
    (a) => (p.accountUuid && a.accountUuid?.toLowerCase() === p.accountUuid) || (!p.accountUuid && p.orgUuid && a.orgUuid?.toLowerCase() === p.orgUuid)
  )
  return known ? accountText(known) : OTHER
}

const OTHER = 'another Claude account'

// ---- The diagnosis ----

interface Finding {
  rank: number // lower is the better thing to tell the user first
  problem: ChromeProblem
  line: string
  fix: string
}

function findingFor(p: ExtensionProfile, running: boolean, where: string, account: AccountFacts, accounts: AccountFacts[], testOnly = false): Finding {
  const f = findingCore(p, running, where, account, accounts)
  // "But Chrome is running": say whose it is.
  return !running && testOnly ? { ...f, line: `${f.line} The ${p.browser} that's running is a test browser a project started, not yours.` } : f
}

function findingCore(p: ExtensionProfile, running: boolean, where: string, account: AccountFacts, accounts: AccountFacts[]): Finding {
  const me = accountText(account)
  const signInAs = account.email ?? `the Claude account ${account.label} uses`
  const match = accountMatch(p, account)
  const other = whoText(p, accounts)
  if (!p.enabled) return { rank: match === 'other' ? 7 : 4, problem: 'turned-off', line: `The Claude extension is turned off in ${where}.`, fix: `Turn the Claude extension on in ${where}'s Extensions page.` }
  if (!running) {
    if (match === 'other') {
      return { rank: 8, problem: 'browser-closed', line: `${where} isn't open, and its Claude extension is signed in to ${other}, not ${me}.`, fix: `Open ${where} and sign its Claude extension in as ${signInAs}.` }
    }
    return {
      rank: match === 'same' ? 1 : 5,
      problem: 'browser-closed',
      line: match === 'same' ? `${where} isn't open. Its Claude extension is signed in to ${me}, so it connects as soon as ${where} opens.` : `${where} isn't open.`,
      fix: `Open ${where}.`
    }
  }
  if (!p.accountUuid && !p.orgUuid && !p.authFailure) {
    return { rank: 6, problem: 'signed-out', line: `The Claude extension in ${where} isn't signed in.`, fix: `In ${where}, click the Claude extension and sign in as ${signInAs}.` }
  }
  if (match === 'other') {
    return {
      rank: 6,
      problem: 'other-account',
      line: other === OTHER ? `The Claude extension in ${where} is signed in to a different Claude account than ${me}.` : `The Claude extension in ${where} is signed in to a different Claude account than this one: ${other}.`,
      fix: `In ${where}, click the Claude extension, sign out, and sign in as ${signInAs}.`
    }
  }
  if (p.authFailure) {
    return {
      rank: 2,
      problem: 'expired',
      line: `The Claude extension in ${where} is signed out: its sign-in expired.`,
      fix: `In ${where}, click the Claude extension and sign in again as ${signInAs}.`
    }
  }
  if (p.connected === false) {
    return {
      rank: 3,
      problem: 'not-connected',
      line: `The Claude extension in ${where} is signed in to the right account but isn't connected right now.`,
      fix: `In ${where}, click the Claude extension's icon to wake it, or turn it off and on again in ${where}'s Extensions page.`
    }
  }
  return {
    rank: 9,
    problem: 'unknown',
    line: `The Claude extension in ${where} looks signed in but isn't answering.`,
    fix: `In ${where}, click the Claude extension's icon, or turn it off and on again in ${where}'s Extensions page.`
  }
}

// Why no browser answered this project's session, and what to do. Call it only
// when Claude Code lists no browser.
export function diagnoseChrome(input: { browsers: BrowserFacts[]; account: AccountFacts; accounts?: AccountFacts[] }): ChromeDiagnosis {
  const { browsers, account } = input
  const accounts = input.accounts?.length ? input.accounts : [account]
  const signInAs = account.email ?? `the Claude account ${account.label} uses`
  const all = browsers.flatMap((b) => b.profiles.map((p) => ({ p, running: b.running, testOnly: !!b.testOnly })))
  if (!all.length) {
    return {
      problem: 'not-installed',
      reason: "The Claude extension isn't installed in Chrome or Edge on this computer.",
      fix: `Install the Claude extension from claude.ai/chrome, sign in as ${signInAs}, then restart the browser.`
    }
  }
  const several = (b: BrowserName) => all.filter((x) => x.p.browser === b).length > 1
  const findings = all
    .map(({ p, running, testOnly }) => findingFor(p, running, several(p.browser) ? `${p.browser} (${p.profileName || p.profile})` : p.browser, account, accounts, testOnly))
    .sort((a, b) => a.rank - b.rank)
  const [first, second] = findings
  // Name the next-best way too when it is a different kind of step ("Open
  // Chrome, or sign the extension in Edge in again").
  const fix = second && second.problem !== first.problem && second.rank < 9 ?`${first.fix.replace(/\.$/, '')}, or: ${lower(second.fix)}` : first.fix
  return {
    problem: first.problem,
    reason: first.line,
    fix,
    ...(findings.length > 1 ? { details: findings.map((f) => f.line) } : {})
  }
}

const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1)

// ---- One look for every project ----

// "What is running and installed on this computer" is the same for every
// project, so one look serves them all: a look younger than `freshMs` is reused,
// and projects asking while a look is under way wait for that same look.
// A failed look isn't kept. `force` (the user pressing "Check again") always
// looks anew. `looks` counts the real looks (for tests and measuring).
export function createSharedLook<T>(load: () => Promise<T>, freshMs: number, now: () => number = Date.now) {
  let current: { at: number; value: Promise<T> } | null = null
  const shared = {
    looks: 0,
    get(force = false): Promise<T> {
      if (!force && current && now() - current.at < freshMs) return current.value
      shared.looks++
      const entry = { at: now(), value: load() }
      current = entry
      entry.value.catch(() => {
        if (current === entry) current = null
      })
      return entry.value
    }
  }
  return shared
}
