// Path and identity checks shared by the hold and cache manifest readers.
// These functions inspect existing paths and never change them.
import fs from 'node:fs'
import path from 'node:path'
import { extended, plain } from './fastRemoveCore'

const WIN = process.platform === 'win32'
export const normalizedPath = (p: string): string => {
  const r = path.resolve(p).replace(/[\\/]+$/, '') || path.resolve(p)
  return WIN ? r.toLowerCase() : r
}

/** No link or junction anywhere on the way to `p`: each part of it that exists is a real folder or file, never a link.
 *  A hold place reached through one would move held things to, and purge them at, wherever it points (REVIEW-2 of
 *  10 Dec 2026, finding 6). */
export function linkFree(p: string): boolean {
  let q = path.resolve(plain(p))
  for (;;) {
    const up = path.dirname(q)
    if (up === q) return true // (a drive's or the file system's root: never a link)
    let there = true
    try {
      if (fs.lstatSync(extended(q)).isSymbolicLink()) return false
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return false // (can't be told: not used)
      there = false
    }
    // lstat calls a junction written with a volume name (\\?\Volume{…}\…) a folder; its parent's listing calls every
    // reparse point a link (REVIEW of 11 Dec 2026, p2).
    if (there && !reparseFreeIn(up, path.basename(q))) return false
    q = up
  }
}

// Is `name` in folder `dir` no reparse point (a junction or link of any kind)? Read from the folder's own listing; a
// folder that can't be listed: its real path must be the path itself.
function reparseFreeIn(dir: string, name: string): boolean {
  try {
    const want = WIN ? name.toLowerCase() : name
    const list = fs.readdirSync(extended(dir), { withFileTypes: true })
    const e = list.find((d) => (WIN ? d.name.toLowerCase() : d.name) === want)
    if (e) return !e.isSymbolicLink()
    // Not listed under this name (an 8.3 short name, JUNCTI~1): the listed entry that is the very same item (the same
    // file id, read without following it) must be no link; none found, or no file id: not used (short review of 11 Dec
    // 2026, finding 2). (Its real path alone can't tell: a junction may point at a folder beside it.)
    try {
      const me = fs.lstatSync(extended(path.join(dir, name)), { bigint: true })
      if (!me.ino) return false
      // An unreadable entry or a second match leaves the short name ambiguous.
      let found = false
      for (const d of list) {
        const s = fs.lstatSync(extended(path.join(dir, d.name)), { bigint: true })
        if (s.ino !== me.ino || s.dev !== me.dev) continue
        if (found || d.isSymbolicLink()) return false
        found = true
      }
      return found
    } catch {
      return false
    }
  } catch {
    try {
      return normalizedPath(fs.realpathSync.native(path.join(dir, name))) === normalizedPath(path.join(dir, name))
    } catch {
      return false
    }
  }
}

// A pathname alone can be reused after a hold is renamed. Never adopt a replacement
// (or infer an identity for old holds that predate this check).
export function recoveryIdentity(dir: string, file = false): string | null {
  try {
    const st = fs.lstatSync(extended(dir), { bigint: true })
    if (!(file ? st.isFile() : st.isDirectory()) || st.isSymbolicLink() || !st.ino) return null
    return `${st.dev}:${st.ino}:${st.birthtimeNs}`
  } catch {
    return null
  }
}
