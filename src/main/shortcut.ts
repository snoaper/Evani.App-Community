// Settings > General > "Create Evani.App shortcut": a Start Menu shortcut (and
// optionally a desktop one) that you pin to the taskbar once (right-click it
// in Start > Pin to taskbar; Windows doesn't let apps pin themselves). It runs
// scripts/create-shortcut.ps1, which also reads shortcuts back so the status
// can say whether the one on disk still launches this Evani.App.
//
// The shortcut starts this Electron (node_modules\electron\dist\electron.exe,
// a windowed program: no console) with Evani.App's folder, carries
// resources/icon.ico, and the AppUserModelID index.ts sets
// (APP_USER_MODEL_ID), so the pinned icon and the window share a taskbar button.

import { app, type BrowserWindow } from 'electron'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { ShortcutState, ShortcutStatus } from '../shared/types'
import { APP_USER_MODEL_ID, iconStamp, LEGACY_SHORTCUT_NAME, SHORTCUT_NAME, shortcutCommand, shortcutProblem, shortcutScriptArgs, windowDetails, type ShortcutReadBack, type ShortcutSpec } from './launcherCore'
import { refreshShortcutIcons as refreshIcons, shortcutFolders } from './shortcutIconsCore'
import { appExe } from './appExe'

const appDir = () => app.getAppPath()
const script = () => path.join(appDir(), 'scripts', 'create-shortcut.ps1')
export const appIcon = () => path.join(appDir(), 'resources', 'icon.ico')
const startMenuDir = () => path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs')
const desktopDir = () => app.getPath('desktop')

export function shortcutSpec(): ShortcutSpec {
  return {
    name: SHORTCUT_NAME,
    target: appExe(), // Evani.App runs on node_modules\electron\dist\electron.exe
    appDir: appDir(),
    icon: appIcon(),
    appId: APP_USER_MODEL_ID,
    description: 'Evani.App: your Claude Code projects, ready to go'
  }
}

function runScript(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script(), ...args],
      { windowsHide: true, timeout: 60_000 },
      (error, stdout, stderr) => {
        if (error) reject(new Error(String(stderr || error.message).split('\n').find((l) => l.trim())?.trim() || error.message))
        else resolve(String(stdout).trim())
      }
    )
  })
}

const lastJson = (text: string) => JSON.parse(text.split('\n').filter((l) => l.trim().startsWith('{')).pop() ?? '{}')

async function stateOf(dir: string): Promise<ShortcutState> {
  const file = path.join(dir, `${SHORTCUT_NAME}.lnk`)
  if (!fs.existsSync(file)) return { file, exists: false }
  try {
    const found = lastJson(await runScript(['-Read', file])) as ShortcutReadBack
    return { file, exists: true, problem: shortcutProblem(found, shortcutSpec()) ?? undefined }
  } catch (e) {
    return { file, exists: true, problem: `couldn't read it: ${(e as Error).message}` }
  }
}

function unsupported(): string | undefined {
  if (process.platform !== 'win32') return 'Shortcuts for the taskbar are for Windows.'
  if (app.isPackaged) return 'This is a packaged copy of Evani.App; its installer makes the shortcut.'
  if (!fs.existsSync(script())) return `The shortcut script is missing (${script()}).`
  if (!fs.existsSync(appIcon())) return `The icon is missing (${appIcon()}); run node scripts/make-icons.mjs.`
  return undefined
}

export async function getShortcutStatus(): Promise<ShortcutStatus> {
  const why = unsupported()
  const command = shortcutCommand(script(), shortcutSpec(), startMenuDir())
  if (why) return { unavailable: why, command, startMenu: { file: path.join(startMenuDir(), `${SHORTCUT_NAME}.lnk`), exists: false }, desktop: null }
  const [startMenu, desktop] = await Promise.all([stateOf(startMenuDir()), stateOf(desktopDir())])
  return { command, startMenu, desktop: desktop.exists ? desktop : null }
}

// The shortcut from before the rebrand ("VibeDeck.lnk") in `dir`, removed only
// when it launches exactly this app (same target, folder, taskbar ID and icon).
// Anything else, or one it can't read, stays.
async function removeLegacyShortcut(dir: string, spec: ShortcutSpec): Promise<void> {
  const file = path.join(dir, `${LEGACY_SHORTCUT_NAME}.lnk`)
  if (!fs.existsSync(file)) return
  try {
    const found = lastJson(await runScript(['-Read', file])) as ShortcutReadBack
    if (shortcutProblem(found, spec) === null) fs.rmSync(file, { force: true })
  } catch {
    // Left alone.
  }
}

// Create (or fix) the Start Menu shortcut, and with `desktop` one on the desktop too.
export async function createShortcut(desktop = false): Promise<ShortcutStatus> {
  const why = unsupported()
  if (why) throw new Error(why)
  const spec = shortcutSpec()
  await runScript(shortcutScriptArgs(spec, startMenuDir()))
  await removeLegacyShortcut(startMenuDir(), spec)
  if (desktop) {
    await runScript(shortcutScriptArgs(spec, desktopDir()))
    await removeLegacyShortcut(desktopDir(), spec)
  }
  return getShortcutStatus()
}

// At start (in the background): put the Evani.App icon on every shortcut that
// starts this app (Start Menu, desktops, the taskbar pin, a VibeDeck.lnk from
// before the rebrand), and ask Windows to redraw when the icon file itself
// changed. Only shortcuts that start this folder's Electron with this folder are
// changed (shortcutIconsCore.ts); it only writes when something is wrong, so it
// is safe to run every start. The icon's fingerprint is kept in the data folder.
export async function refreshShortcutIcons(): Promise<void> {
  if (unsupported()) return
  const stampFile = path.join(app.getPath('userData'), 'shortcut-icon-stamp.txt')
  const stat = fs.statSync(appIcon())
  const stamp = iconStamp(stat.size, stat.mtimeMs)
  let saved: string | null = null
  try {
    saved = fs.readFileSync(stampFile, 'utf8').trim()
  } catch {
    // none yet
  }
  const result = await refreshIcons({
    spec: shortcutSpec(),
    folders: shortcutFolders({ appData: app.getPath('appData'), programData: process.env.ProgramData, desktop: desktopDir(), publicDesktop: process.env.PUBLIC ? path.join(process.env.PUBLIC, 'Desktop') : undefined }),
    runScript,
    backupDir: path.join(app.getPath('userData'), 'shortcut-backups'),
    forceRefresh: saved !== stamp,
    log: (line) => console.log(`[shortcut] ${line}`)
  })
  if (result.changed.length > 0 || saved !== stamp) fs.writeFileSync(stampFile, stamp)
}

// The taskbar button of a window: the app's ID, icon and how to start it again, so
// it shows the Evani.App icon even when no shortcut is pinned (and never Electron's
// atom). Every window of the app calls this once it is made.
export function applyTaskbarIdentity(win: BrowserWindow): void {
  if (process.platform !== 'win32' || !fs.existsSync(appIcon())) return
  try {
    win.setAppDetails(windowDetails(shortcutSpec(), app.isPackaged))
  } catch (e) {
    console.error(`[shortcut] couldn't set the taskbar details: ${(e as Error).message}`)
  }
}
