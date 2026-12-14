// Evani.App works only through the command-line programs: Claude Code (`claude`, the copy that
// ships with the Agent SDK, or the installed CLI) and Codex (`codex`, OpenAI's standalone CLI or one
// on PATH). It never uses files that belong to a desktop app (the Claude desktop app, the Claude Code
// desktop app, the Codex desktop app): those apps update, move and sign in on their own, and aren't
// Evani.App's to run. First-time setup installs the CLI when only a desktop app is on the machine.
//
// This says which files are a desktop app's: found on PATH, saved in Settings, or reached through a
// link into those folders. Electron-free (tests/cliOnly.test.mjs).

import path from 'node:path'

export interface DesktopAppDeps {
  env: Record<string, string | undefined>
  platform: NodeJS.Platform
  // Where a link or shortcut really points (fs.realpathSync); left out: the path as given only.
  realpath?: (file: string) => string
}

function clean(p: string, win: boolean): string {
  let s = String(p ?? '').trim().replace(/^"+|"+$/g, '')
  if (win) s = s.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  return s
}

function under(file: string, dir: string | undefined, win: boolean): boolean {
  if (!dir) return false
  const d = clean(dir, win)
  return !!d && (file === d || file.startsWith(d + (win ? '\\' : '/')))
}

// Folders that belong to a desktop app, on Windows (all lower case, joined to a base folder).
const WIN_LOCAL = ['openai', 'anthropicclaude', 'claude', 'programs\\claude', 'programs\\codex', 'programs\\anthropicclaude']
const WIN_ROAMING = ['claude', 'anthropicclaude', 'openai\\codex']
const WIN_PROGRAM_FILES = ['claude', 'anthropic', 'codex', 'openai\\codex']

// Is this file (or where it really is) inside a desktop app's folders?
export function isDesktopAppCopy(file: string, d: DesktopAppDeps): boolean {
  if (!file) return false
  const win = d.platform === 'win32'
  const names = [file]
  if (d.realpath) {
    try {
      const real = d.realpath(file)
      if (real && real !== file) names.push(real)
    } catch {
      // Not there: the path as given is all there is.
    }
  }
  return names.some((n) => one(clean(n, win), d, win))
}

function one(f: string, d: DesktopAppDeps, win: boolean): boolean {
  if (win) {
    // A Store app and its start-menu alias (codex.exe / claude.exe in the WindowsApps folders).
    if (f.includes('\\windowsapps\\')) return true
    const home = d.env.USERPROFILE || d.env.HOME || ''
    const local = d.env.LOCALAPPDATA || (home ? path.win32.join(home, 'AppData', 'Local') : '')
    const roaming = d.env.APPDATA || (home ? path.win32.join(home, 'AppData', 'Roaming') : '')
    const pf = [d.env.ProgramFiles, d.env['ProgramFiles(x86)'], d.env.ProgramW6432]
    // OpenAI's own standalone CLI sits in Programs\OpenAI\Codex, which none of these folders cover.
    if (local && WIN_LOCAL.some((x) => under(f, path.win32.join(local, x), true))) return true
    if (roaming && WIN_ROAMING.some((x) => under(f, path.win32.join(roaming, x), true))) return true
    return pf.some((base) => !!base && WIN_PROGRAM_FILES.some((x) => under(f, path.win32.join(base, x), true)))
  }
  // macOS: anything inside an app bundle, or the apps' own support folders.
  if (/\.app\/contents\//i.test(f)) return true
  const home = d.env.HOME || ''
  return !!home && ['claude', 'codex', 'openai'].some((x) => under(f.toLowerCase(), path.posix.join(home, 'Library', 'Application Support', x).toLowerCase(), false))
}

// A program path saved in Settings: itself, or '' when it is a desktop app's (the CLI is used instead).
export function cliPathSetting(saved: string | undefined, d: DesktopAppDeps): string {
  const p = String(saved ?? '').trim()
  return p && isDesktopAppCopy(p, d) ? '' : p
}
