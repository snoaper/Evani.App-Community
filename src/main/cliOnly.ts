// The real-computer side of cliOnlyCore.ts: is this file a desktop app's? (Electron-free.)

import fs from 'node:fs'
import path from 'node:path'
import { cliPathSetting, isDesktopAppCopy, type DesktopAppDeps } from './cliOnlyCore'

function deps(): DesktopAppDeps {
  return { env: process.env, platform: process.platform, realpath: (f) => fs.realpathSync(f) }
}

// The Claude desktop app, Claude Code desktop app and Codex desktop app are never used: only the CLIs.
export function isDesktopApp(file: string): boolean {
  return isDesktopAppCopy(file, deps())
}

// The program a bare name ("claude.exe") starts: the first match on PATH, as the system would find it.
function firstOnPath(name: string): string | null {
  const win = process.platform === 'win32'
  const names = win && !/\.[a-z]{2,4}$/i.test(name) ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name]
  for (const dir of (process.env.PATH ?? '').split(win ? ';' : ':')) {
    for (const n of names) {
      const f = path.join(dir.replace(/^"|"$/g, ''), n)
      try {
        if (dir && fs.statSync(f).isFile()) return f
      } catch {
        // Not here.
      }
    }
  }
  return null
}

// A program path saved in Settings; '' (use the CLI) when it points into a desktop app, or is a bare
// name ("claude.exe") whose first match on PATH is one.
export function cliSetting(saved: string | undefined): string {
  const p = String(saved ?? '').trim()
  if (p && !/[\\/]/.test(p)) {
    const first = firstOnPath(p)
    return first && isDesktopApp(first) ? '' : p
  }
  return cliPathSetting(p, deps())
}
