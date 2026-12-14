// The + button's file picker and the check for dropped files (logic: attachPickCore.ts).
// The window asks over two channels; the answers never carry a linked file's contents.

import { dialog } from 'electron'
import fs from 'node:fs'
import { classifyPaths, pickAttachments, type AttachDeps } from './attachPickCore'

const deps: AttachDeps = {
  stat: (file) => fs.promises.stat(file),
  // Reads at most `limit` bytes, never the whole file.
  readUpTo: async (file, limit) => {
    const fd = await fs.promises.open(file, 'r')
    try {
      const buf = Buffer.alloc(limit)
      const { bytesRead } = await fd.read(buf, 0, limit, 0)
      return buf.subarray(0, bytesRead)
    } finally {
      await fd.close()
    }
  },
  showOpen: (options) => dialog.showOpenDialog(options as Electron.OpenDialogOptions)
}

export function registerAttachPick(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  // Windows' Open box (all files), then each pick sorted: small pictures come with their bytes, everything else by path.
  handle('attach:pick', () => pickAttachments(deps))
  // Files dropped on a box: sorted by fs.stat and name only, nothing is read.
  handle('attach:classify', (paths: unknown) => classifyPaths(paths, deps, false))
}
