// The disk side of src/shared/linkedDepsBlock.ts (SAFE-48): a Bash or PowerShell step that deletes a folder recursively
// through a link (a working copy's node_modules junction) or deletes a dependency folder in use is refused before it
// runs. Called from appKillHook (appKillGuard.ts), so every chat, worker, helper, web chat and OpenAI helper gets it.
import fs from 'node:fs'
import os from 'node:os'
import { linkedDepsDenial, type LinkEntry, type LinkFs } from '../shared/linkedDepsBlock'

// Windows reads / as \ except after a device prefix (\\?\Volume{...}\...): every path goes to the disk with \.
const win = (p: string): string => (process.platform === 'win32' ? p.replace(/\//g, '\\') : p)

export const realLinkFs: LinkFs = {
  lstat(p) {
    p = win(p)
    try {
      const st = fs.lstatSync(p)
      if (st.isSymbolicLink()) {
        let dir = false
        try {
          dir = fs.statSync(p).isDirectory()
        } catch {}
        return { dir, link: true }
      }
      return { dir: st.isDirectory(), link: false }
    } catch {
      return null
    }
  },
  readdir(p) {
    p = win(p)
    try {
      return fs.readdirSync(p, { withFileTypes: true }).map((e): LinkEntry => ({ name: e.name, link: e.isSymbolicLink(), dir: e.isDirectory() }))
    } catch {
      return null
    }
  },
  realpath(p) {
    p = win(p)
    try {
      return fs.realpathSync.native(p)
    } catch {
      return null
    }
  }
}

export function linkedDepsReason(input: any): string | null {
  const tool = String(input?.tool_name ?? '')
  if (tool !== 'Bash' && tool !== 'PowerShell') return null
  const cwd = typeof input?.cwd === 'string' && input.cwd ? input.cwd : process.cwd()
  return linkedDepsDenial(tool, input?.tool_input, realLinkFs, { cwd, env: process.env, home: os.homedir() })
}
