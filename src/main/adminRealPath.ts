// Where a script path really is on this PC (R4 of the admin-prompts security review): the deny list's "script file from
// a writable folder" rule reads a path's text whole (src/shared/adminPrompts.ts canonicalScriptPath), and this adds what
// text can't show: a junction or symbolic link inside a system folder that leads out of it, and 8.3 short names. The
// helper does the same on its side (rust-shell/admin/src/deny.rs real_path).
import fs from 'node:fs'
import path from 'node:path'

/**
 * The real, lower-cased path of a canonical drive path (links followed). A file that doesn't exist yet is resolved
 * through its nearest folder that does. null: not a drive path. '' (never "safe"): it can't be told, for example the
 * disk refused to say.
 */
export function realPathOf(canon: string): string | null {
  if (!/^[a-z]:\\/i.test(canon)) return null
  const rest: string[] = []
  let cur = canon
  for (let i = 0; i < 64; i++) {
    try {
      const real = fs.realpathSync.native(cur).replace(/^\\\\\?\\(?=[a-z]:\\)/i, '')
      return [real, ...rest.reverse()].join('\\').toLowerCase()
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return ''
      const up = path.win32.dirname(cur)
      if (up === cur) return ''
      rest.push(path.win32.basename(cur))
      cur = up
    }
  }
  return ''
}
