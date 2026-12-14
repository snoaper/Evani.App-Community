// "Install finds the AI command tools" (owner's brief, 2026-11-14; docs/cli-path-setup.md): while
// Evani.App is being installed, find Claude Code and Codex in their usual folders and, when a new
// terminal couldn't find one, add its folder to the person's own PATH and say so in a short note.
// The finding and the PATH edit: cliPathCore.ts (pure) with cliPathLive.ts (this computer).
//
// When it runs (his answer: "Only while Evani is being installed"; never on an ordinary start):
//   - the first start after a fresh install: no settings.json before this start, or first-time setup
//     (firstRun.ts) still under way, and it hasn't run on this computer before (<userData>/cli-path-setup.json);
//   - during first-time setup, right after the tools step found or installed a tool.
// Off for the side-by-side copy and for headless test copies, unless EVANI_CLI_PATH_FAKE (JSON, below)
// gives a test copy a made-up computer: nothing real is read or changed then.
//
// The note: the first-time setup's tools step shows it in place; otherwise a small OK card once the
// app is in view (components/CliPathNotice.tsx). A failure is a note too, never an error: nothing
// here can stop or slow the install.

import { app, BrowserWindow } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { headless } from './health'
import { isSideBySide } from './sideBySide'
import { allCopies, setUpCliPaths, CLI_PATH_CHOICES, type RegKind, type SetupDeps, type SetupResult, type ToolOutcome, type WinRegistry } from './cliPathCore'
import type { CliPathNoticeView } from '../shared/cliPath'
import { cliVersionOf, cliVersionsSettled, forgetCli, liveLocateDeps, macStartup, winRegistry } from './cliPathLive'

export const CLI_PATH_FILE = 'cli-path-setup.json'

export type { CliPathNoticeView }

interface Mark {
  v: 1
  runs: { at: number; why: string; tools: ToolOutcome[]; wrote: string[] }[]
  note: string | null
  seen: boolean
}

// ---- The made-up computer for headless checks ----

interface FakeComputer {
  platform?: 'win32' | 'darwin'
  home?: string
  env?: Record<string, string>
  files?: string[] // the programs that exist
  userPath?: string | null // HKCU\Environment\Path (null: none)
  kind?: RegKind
  machinePath?: string
}
const fake: FakeComputer | null = (() => {
  if (!headless || !process.env.EVANI_CLI_PATH_FAKE) return null
  try {
    return JSON.parse(process.env.EVANI_CLI_PATH_FAKE) as FakeComputer
  } catch {
    return {}
  }
})()

export const cliPathSetupOn = fake ? true : !headless && !isSideBySide() && (process.platform === 'win32' || process.platform === 'darwin')

const markFile = () => path.join(app.getPath('userData'), CLI_PATH_FILE)
const fakeRegistryFile = () => path.join(app.getPath('userData'), 'cli-path-fake-registry.json')

function readMark(): Mark | null {
  try {
    const m = JSON.parse(fs.readFileSync(markFile(), 'utf8')) as Mark
    return m && m.v === 1 && Array.isArray(m.runs) ? m : null
  } catch {
    return null
  }
}

function saveMark(m: Mark): void {
  try {
    const f = markFile()
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.writeFileSync(`${f}.tmp`, JSON.stringify(m, null, 2))
    fs.renameSync(`${f}.tmp`, f)
  } catch (e) {
    console.error(`[cli-path] couldn't save: ${(e as Error).message}`)
  }
}

function fakeDeps(f: FakeComputer): SetupDeps {
  const platform = f.platform ?? 'win32'
  const home = f.home ?? (platform === 'win32' ? 'C:\\Users\\test' : '/Users/test')
  const env: Record<string, string> = platform === 'win32' ? { USERPROFILE: home, LOCALAPPDATA: `${home}\\AppData\\Local`, APPDATA: `${home}\\AppData\\Roaming`, PATH: '', ...f.env } : { HOME: home, SHELL: '/bin/zsh', PATH: '/usr/bin:/bin', ...f.env }
  const files = new Set(f.files ?? [])
  const reg = (): { value: string | null; kind: RegKind } => {
    try {
      return JSON.parse(fs.readFileSync(fakeRegistryFile(), 'utf8'))
    } catch {
      return { value: f.userPath === undefined ? '' : f.userPath, kind: f.kind ?? 'REG_EXPAND_SZ' }
    }
  }
  const win: WinRegistry = {
    readUserPath: async () => {
      const r = reg()
      return r.value === null ? null : { value: r.value, kind: r.kind }
    },
    readMachinePath: async () => f.machinePath ?? 'C:\\Windows\\system32;C:\\Windows',
    writeUserPath: async (value, kind) => fs.writeFileSync(fakeRegistryFile(), JSON.stringify({ value, kind })),
    broadcast: async () => {}
  }
  return { platform, env, home, exists: (x) => files.has(x), choice: CLI_PATH_CHOICES.copy, win, log: (l) => console.log(`[cli-path] ${l}`) }
}

function realDeps(): SetupDeps {
  return {
    ...liveLocateDeps(cliVersionOf),
    macProfiles: CLI_PATH_CHOICES.macProfiles,
    ...(process.platform === 'win32' ? { win: winRegistry() } : {}),
    ...(process.platform === 'darwin' ? { mac: macStartup() } : {}),
    log: (l) => console.log(`[cli-path] ${l}`)
  }
}

// At install time each copy's version is worth a short wait, so the newest is really the newest.
async function warmVersions(d: SetupDeps): Promise<void> {
  const files = [...allCopies('claude', d), ...allCopies('codex', d)].map((c) => c.file)
  if (files.length > 1) await cliVersionsSettled(files, 15_000)
}

let running: Promise<SetupResult | null> | null = null

// Run the step now and remember what it did. Never throws.
export function runCliPathSetup(why: string): Promise<SetupResult | null> {
  if (!cliPathSetupOn) return Promise.resolve(null)
  if (running) return running.then(() => runCliPathSetup(why))
  running = (async () => {
    try {
      const d = fake ? fakeDeps(fake) : realDeps()
      if (!fake) await warmVersions(d).catch(() => {})
      const r = await setUpCliPaths(d)
      const had = readMark()
      // A later run that has nothing new to say keeps the earlier note (and whether it was seen).
      const note = r.note ?? had?.note ?? null
      const seen = r.note ? false : (had?.seen ?? false)
      saveMark({ v: 1, runs: [...(had?.runs ?? []), { at: Date.now(), why, tools: r.tools, wrote: r.wrote }].slice(-10), note, seen })
      forgetCli()
      console.log(`[cli-path] ${why}: ${r.tools.map((t) => `${t.tool} ${t.state}`).join(', ')}${r.changed ? ' (PATH changed)' : ''}`)
      tell()
      return r
    } catch (e) {
      console.error(`[cli-path] ${why}: ${(e as Error).message}`)
      return null
    }
  })().finally(() => {
    running = null
  })
  return running
}

// The first start after a fresh install (index.ts calls it once the window is up).
export function cliPathSetupAtInstall(o: { settingsExisted: boolean; firstRunUnderWay: boolean }): void {
  if (!cliPathSetupOn) return
  if (readMark()) return // it already ran on this computer
  if (o.settingsExisted && !o.firstRunUnderWay) return // an ordinary start of a copy already in use
  void runCliPathSetup('install')
}

// ---- Telling the window ----

let firstRunCovers: () => boolean = () => false

function tell(): void {
  const v = noticeView()
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send('cliPath:changed', v)
}

export function noticeView(): CliPathNoticeView {
  const m = readMark()
  const note = m?.note ?? null
  return { note, show: !!note && !m?.seen && !firstRunCovers() }
}

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerCliPathHandlers(handle: Handle, o: { firstRunCovers: () => boolean }): void {
  firstRunCovers = o.firstRunCovers
  handle('cliPath:notice', () => noticeView())
  handle('cliPath:noticeSeen', () => {
    const m = readMark()
    if (m && !m.seen) saveMark({ ...m, seen: true })
  })
}

// First-time setup moved on (it may have stopped covering the app): the card may show now.
export function cliPathFirstRunChanged(): void {
  if (readMark()?.note) tell()
}
