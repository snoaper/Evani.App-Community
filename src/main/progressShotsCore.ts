// Reading a project's progress screenshots for the Viewer's Progress section
// (`.evani/shots/progress/<task>/`, see src/shared/progressShots.ts). Read-only: it never moves,
// prunes or deletes a file (the helper agents run keeps the newest few; the disk clean-up ages them out).
// Never follows a link or junction. No Electron here, so tests/progressShots.test.mjs runs it in Node.

import fs from 'node:fs'
import path from 'node:path'
import {
  groupProgress,
  parseCaptions,
  PROGRESS_CAPTIONS,
  PROGRESS_DIR,
  PROGRESS_PICTURE,
  type ProgressCaptions,
  type ProgressFile,
  type ProgressGroup
} from '../shared/progressShots'

const MAX_CAPTIONS_BYTES = 256 * 1024
const MAX_FILES_PER_TASK = 200 // a folder an agent filled by mistake is read only so far

async function realDir(abs: string): Promise<boolean> {
  try {
    const st = await fs.promises.lstat(abs)
    return st.isDirectory() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

export async function readProgress(root: string): Promise<ProgressGroup[]> {
  const parts = PROGRESS_DIR.split('/')
  // Every step of the way a real folder (no link out of the project).
  for (let i = 1; i <= parts.length; i++) if (!(await realDir(path.join(root, ...parts.slice(0, i))))) return []
  const dir = path.join(root, ...parts)
  let tasks: fs.Dirent[]
  try {
    tasks = await fs.promises.readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const files: ProgressFile[] = []
  const captions = new Map<string, ProgressCaptions>()
  await Promise.all(
    tasks
      .filter((t) => t.isDirectory() && !t.isSymbolicLink())
      .map(async (t) => {
        const taskDir = path.join(dir, t.name)
        let entries: fs.Dirent[]
        try {
          entries = await fs.promises.readdir(taskDir, { withFileTypes: true })
        } catch {
          return
        }
        const pictures = entries.filter((e) => e.isFile() && PROGRESS_PICTURE.test(e.name)).slice(0, MAX_FILES_PER_TASK)
        await Promise.all(
          pictures.map(async (e) => {
            try {
              const st = await fs.promises.stat(path.join(taskDir, e.name))
              if (st.size > 0) files.push({ folder: t.name, file: e.name, mtimeMs: st.mtimeMs, size: st.size })
            } catch {
              // gone meanwhile
            }
          })
        )
        if (entries.some((e) => e.isFile() && e.name === PROGRESS_CAPTIONS)) {
          try {
            const file = path.join(taskDir, PROGRESS_CAPTIONS)
            if ((await fs.promises.stat(file)).size <= MAX_CAPTIONS_BYTES) captions.set(t.name, parseCaptions(await fs.promises.readFile(file, 'utf8')))
          } catch {
            // unreadable: captions from the file names
          }
        }
      })
  )
  return groupProgress(files, captions)
}
