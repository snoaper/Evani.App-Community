// Putting the Evani.App icon on every shortcut of this app (Windows). No Electron
// in here: the app (shortcut.ts, at start) and scripts/refresh-shortcut-icons.mjs
// (by hand) both run it. It reads every shortcut in the places Windows looks for
// start icons, decides with classifyShortcut (launcherCore.ts) which are this
// Evani.App's, and changes only those: the icon and the taskbar ID, in place. A
// shortcut named VibeDeck.lnk (before the rebrand) that is ours is remade as
// Evani.App.lnk. Then Windows is told the pictures changed.

import fs from 'node:fs'
import path from 'node:path'
import { classifyShortcut, isLegacyName, shortcutScriptArgs, SHORTCUT_NAME, type ShortcutKind, type ShortcutReadBack, type ShortcutSpec } from './launcherCore'

export interface FoundShortcut extends ShortcutReadBack {
  file: string
}

export type ShortcutAction = 'set-icon' | 'remake' | 'clear-id'

export interface PlannedChange {
  file: string
  kind: ShortcutKind
  action: ShortcutAction
  why: string
}

// The folders that hold start icons: the Start Menu (this user and everyone), the
// desktops, and the taskbar's pinned and remembered shortcuts.
export function shortcutFolders(env: { appData: string; programData?: string; desktop: string; publicDesktop?: string }): string[] {
  const win = path.win32
  const pinned = win.join(env.appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned')
  return [
    win.join(env.appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    ...(env.programData ? [win.join(env.programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs')] : []),
    env.desktop,
    ...(env.publicDesktop ? [env.publicDesktop] : []),
    win.join(pinned, 'TaskBar'),
    win.join(pinned, 'ImplicitAppShortcuts')
  ]
}

const inPinnedFolder = (file: string) => /[\\/]User Pinned[\\/]/i.test(file)

// What to change, from the shortcuts read back. Pure: no file is touched.
export function planChanges(found: FoundShortcut[], spec: ShortcutSpec): PlannedChange[] {
  const plan: PlannedChange[] = []
  const have = new Set(found.map((f) => f.file.toLowerCase()))
  for (const f of found) {
    const kind = classifyShortcut(f, spec)
    if (kind === 'current' || kind === 'fix-icon') {
      const remakeTo = path.win32.join(path.win32.dirname(f.file), `${SHORTCUT_NAME}.lnk`)
      if (isLegacyName(f.file) && !inPinnedFolder(f.file) && !have.has(remakeTo.toLowerCase())) {
        plan.push({ file: f.file, kind, action: 'remake', why: `ours, still named ${path.win32.basename(f.file)}: remade as ${SHORTCUT_NAME}.lnk with the new icon` })
      } else if (kind === 'fix-icon') {
        plan.push({ file: f.file, kind, action: 'set-icon', why: `ours; icon is ${f.icon || 'none'}, taskbar ID ${f.appId || 'none'}` })
      }
    } else if (kind === 'stray-id') {
      plan.push({ file: f.file, kind, action: 'clear-id', why: 'starts Electron with no app and carries the app taskbar ID, so Windows shows the Electron atom for Evani.App' })
    }
  }
  return plan
}

export interface RefreshOptions {
  spec: ShortcutSpec
  folders: string[]
  // Runs scripts/create-shortcut.ps1 with these arguments; resolves its output.
  runScript: (args: string[]) => Promise<string>
  dryRun?: boolean
  backupDir?: string
  // Ask Windows to redraw even when nothing needed a fix (the icon file itself changed).
  forceRefresh?: boolean
  log?: (line: string) => void
}

export interface RefreshResult {
  found: number
  plan: PlannedChange[]
  changed: string[] // paths written (or created, for a remake)
  removed: string[] // the old-name shortcut that a remake replaced
  refreshed: boolean
}

const lastJson = (text: string) => JSON.parse(text.split('\n').filter((l) => /^\s*[[{]/.test(l)).pop() ?? 'null')

export async function readShortcuts(runScript: RefreshOptions['runScript'], folders: string[]): Promise<FoundShortcut[]> {
  const all = lastJson(await runScript(['-ReadAll', folders.join('|')]))
  return Array.isArray(all) ? (all as FoundShortcut[]) : []
}

export async function refreshShortcutIcons(opts: RefreshOptions): Promise<RefreshResult> {
  const { spec, runScript } = opts
  const log = opts.log ?? (() => {})
  const found = await readShortcuts(runScript, opts.folders)
  const plan = planChanges(found, spec)
  const result: RefreshResult = { found: found.length, plan, changed: [], removed: [], refreshed: false }
  for (const p of plan) log(`${opts.dryRun ? 'would ' : ''}${p.action}  ${p.file}  (${p.why})`)
  if (opts.dryRun) return result
  for (const p of plan) {
    try {
      const backup = opts.backupDir ? ['-BackupDir', opts.backupDir] : []
      if (p.action === 'set-icon') {
        await runScript(['-SetIcon', p.file, '-Icon', spec.icon, '-AppId', spec.appId, ...backup])
        result.changed.push(p.file)
      } else if (p.action === 'clear-id') {
        await runScript(['-SetIcon', p.file, '-ClearAppId', ...backup])
        result.changed.push(p.file)
      } else {
        // Remake as Evani.App.lnk in the same folder, then drop the old-name one.
        const dir = path.win32.dirname(p.file)
        await runScript(shortcutScriptArgs(spec, dir))
        const made = path.win32.join(dir, `${SHORTCUT_NAME}.lnk`)
        if (!fs.existsSync(made)) throw new Error(`${made} was not made, the old one stays`)
        if (opts.backupDir) {
          fs.mkdirSync(opts.backupDir, { recursive: true })
          fs.copyFileSync(p.file, path.join(opts.backupDir, `${Date.now()}-legacy-${path.win32.basename(p.file)}`))
        }
        fs.rmSync(p.file, { force: true })
        result.changed.push(made)
        result.removed.push(p.file)
      }
    } catch (e) {
      log(`could not change ${p.file}: ${(e as Error).message}`)
    }
  }
  if (result.changed.length > 0 || opts.forceRefresh) {
    try {
      await runScript(['-Refresh'])
      result.refreshed = true
    } catch (e) {
      log(`could not ask Windows to refresh: ${(e as Error).message}`)
    }
  }
  return result
}
