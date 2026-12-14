// What this computer says about Claude in Chrome, for chromeLinkCore.ts's
// diagnosis: which browsers are open, which of their profiles have the
// Claude extension (and whether it is on), the claude.ai account each one is
// signed in to (from the extension's own storage, read-only), and the account
// each Evani.App account's Claude Code is logged in as.
//
// Everything here only reads files and the process list; it never changes the
// browser, the extension or the logins.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_ACCOUNT, configDirFor, defaultGlobalConfigFile, knownAccounts } from './accountDirs'
import { CLAUDE_EXTENSION_ID, browserOpen, createSharedLook, diagnoseChrome, extensionDisabled, extensionSignIn, type AccountFacts, type BrowserFacts, type BrowserName, type ChromeDiagnosis, type ExtensionProfile } from './chromeLinkCore'
import { latestValues, readLogFile, readTableFile, type LevelEntry } from './levelDbCore'

interface BrowserPlace {
  browser: BrowserName
  userData: string
  processes: string[] // its process names, lower case
}

function browserPlaces(): BrowserPlace[] {
  const home = os.homedir()
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    return [
      { browser: 'Chrome', userData: path.join(local, 'Google', 'Chrome', 'User Data'), processes: ['chrome.exe'] },
      { browser: 'Edge', userData: path.join(local, 'Microsoft', 'Edge', 'User Data'), processes: ['msedge.exe'] }
    ]
  }
  if (process.platform === 'darwin') {
    const sup = path.join(home, 'Library', 'Application Support')
    return [
      { browser: 'Chrome', userData: path.join(sup, 'Google', 'Chrome'), processes: ['google chrome'] },
      { browser: 'Edge', userData: path.join(sup, 'Microsoft Edge'), processes: ['microsoft edge'] }
    ]
  }
  const config = path.join(home, '.config')
  return [
    { browser: 'Chrome', userData: path.join(config, 'google-chrome'), processes: ['chrome'] },
    { browser: 'Edge', userData: path.join(config, 'microsoft-edge'), processes: ['msedge'] }
  ]
}

// The names of the programs running now, lower case.
function runningPrograms(): Promise<Set<string>> {
  return new Promise((resolve) => {
    const done = (err: Error | null, out: string) => {
      const names = new Set<string>()
      if (!err) {
        for (const line of out.split(/\r?\n/)) {
          const name = process.platform === 'win32' ? /^"([^"]+)"/.exec(line)?.[1] : line.trim().split('/').pop()
          if (name) names.add(name.toLowerCase())
        }
      }
      resolve(names)
    }
    if (process.platform === 'win32') execFile('tasklist', ['/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 10_000, maxBuffer: 8 * 1024 * 1024 }, (e, out) => done(e, String(out)))
    else execFile('ps', ['-A', '-o', 'comm='], { windowsHide: true, timeout: 10_000, maxBuffer: 8 * 1024 * 1024 }, (e, out) => done(e, String(out)))
  })
}

// The browser's "lockfile" in its profile folder (Windows: there only while it's open). null: couldn't look.
function lockfileThere(userData: string): boolean | null {
  try {
    fs.statSync(path.join(userData, 'lockfile'))
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? false : null
  }
}

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

// The extension's storage folder -> its newest values. The browser keeps a
// lock on the folder's LOCK file only; the data files read fine while it runs.
function readExtensionStorage(dir: string): Map<string, { value: string; seq: number }> {
  const entries: LevelEntry[] = []
  let files: string[] = []
  try {
    files = fs.readdirSync(dir)
  } catch {
    return new Map()
  }
  for (const f of files) {
    if (!/\.(log|ldb|sst)$/i.test(f)) continue
    try {
      const buf = fs.readFileSync(path.join(dir, f))
      entries.push(...(/\.log$/i.test(f) ? readLogFile(buf) : readTableFile(buf)))
    } catch {
      // Busy or damaged: skip this file.
    }
  }
  return latestValues(entries)
}

function profilesOf(place: BrowserPlace): ExtensionProfile[] {
  let dirs: string[] = []
  try {
    dirs = fs.readdirSync(place.userData).filter((d) => d === 'Default' || /^Profile \d+$/.test(d))
  } catch {
    return []
  }
  const names = readJson(path.join(place.userData, 'Local State'))?.profile?.info_cache ?? {}
  const out: ExtensionProfile[] = []
  for (const dir of dirs) {
    const root = path.join(place.userData, dir)
    let versions: string[] = []
    try {
      versions = fs.readdirSync(path.join(root, 'Extensions', CLAUDE_EXTENSION_ID))
    } catch {
      continue
    }
    if (!versions.length) continue
    const settings = [readJson(path.join(root, 'Secure Preferences')), readJson(path.join(root, 'Preferences'))]
      .map((p) => p?.extensions?.settings?.[CLAUDE_EXTENSION_ID])
      .filter(Boolean)
    const name = names?.[dir]?.name
    out.push({
      browser: place.browser,
      profile: dir,
      ...(typeof name === 'string' && name ? { profileName: name } : {}),
      enabled: !settings.some(extensionDisabled),
      ...extensionSignIn(readExtensionStorage(path.join(root, 'Local Extension Settings', CLAUDE_EXTENSION_ID)))
    })
  }
  return out
}

// Every project asks the same question ("which browsers are open, and what is
// installed"), so one look serves them all (createSharedLook): a full process
// list and a read of each browser's files once per FACTS_FRESH_MS, not once per
// project. A bit under the 30 s recheck so projects whose checks land at
// different moments within one round still share it.
export const FACTS_FRESH_MS = 28_000
const sharedFacts = createSharedLook(
  () =>
    runningPrograms().then((running) =>
      browserPlaces().map((place) => {
        const programRunning = place.processes.some((p) => running.has(p))
        // A test browser a project started is chrome.exe too: yours is open only while its profile folder is locked.
        const open = browserOpen({ platform: process.platform, programRunning, lockfile: programRunning ? lockfileThere(place.userData) : null })
        return { browser: place.browser, running: open, ...(programRunning && !open ? { testOnly: true } : {}), profiles: profilesOf(place) }
      })
    ),
  FACTS_FRESH_MS
)

export const browserFacts = (force = false): Promise<BrowserFacts[]> => sharedFacts.get(force)

// Who each Evani.App account's Claude Code is logged in as (from its config;
// never the login itself).
export function accountFacts(labelOf: (id: string) => string): AccountFacts[] {
  return knownAccounts().map((id) => {
    const file = id === DEFAULT_ACCOUNT ? defaultGlobalConfigFile() : path.join(configDirFor(id), '.claude.json')
    const o = readJson(file)?.oauthAccount ?? {}
    const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined)
    const facts: AccountFacts = { id, label: labelOf(id) }
    if (str(o.emailAddress)) facts.email = o.emailAddress
    if (str(o.accountUuid)) facts.accountUuid = o.accountUuid
    if (str(o.organizationUuid)) facts.orgUuid = o.organizationUuid
    return facts
  })
}

// Why a project on `accountId` sees no browser, and what to do about it.
export async function diagnoseChromeLink(accountId: string, labelOf: (id: string) => string, force = false): Promise<ChromeDiagnosis> {
  const accounts = accountFacts(labelOf)
  const account = accounts.find((a) => a.id === accountId) ?? { id: accountId, label: labelOf(accountId) }
  return diagnoseChrome({ browsers: await browserFacts(force), account, accounts })
}
