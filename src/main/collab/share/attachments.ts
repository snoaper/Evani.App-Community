// Files on group chat messages, on this PC: <app data>/collab/share/<project>/attachments/<sha-256>, with no name and
// no ending of their own, so nothing there can run by accident and no peer's name ever reaches the disk. They sit with
// the group chat in the sharing data: not in the shared folder (no leases, no publishing, agents don't get them as
// shared files), not on the private side. Files are written through the confined folder handle (sharedArea.ts) only.
// A piece at a time, because 40 MB in one frame would hold up the link and start over if it broke.
// tests/collabAttachments.test.mjs.

import { sha256Hex } from '../core/identity'
import { magicName } from '../core/attachments'
import type { DefenderResult } from '../core/scan'
import type { ConfinedDir } from './sharedArea'

interface Held {
  size: number
  at: number
  magic?: string | null
  defender?: DefenderResult
}

const DAY_MS = 86_400_000

export function createAttachmentStore(state: ConfinedDir, now: () => number) {
  const blob = (hash: string) => `attachments/${hash}`
  const part = (hash: string) => `attachments/part-${hash}`
  const index: Record<string, Held> = state.readJson('attachments.json', {})
  const save = () => state.writeJson('attachments.json', index)

  const has = (hash: string) => state.exists(blob(hash))
  const magicOfBlob = (hash: string): string | null => {
    const first = state.readRange(blob(hash), 0, 64)
    return first ? magicName(first) : null
  }
  function adopt(hash: string, size: number): void {
    index[hash] = { ...index[hash], size, at: now(), magic: magicOfBlob(hash) }
    save()
  }

  return {
    has,
    size: (hash: string) => state.size(blob(hash)),
    partSize: (hash: string) => state.size(part(hash)) ?? 0,
    info: (hash: string): Held | undefined => index[hash],
    // This PC's own file, whole.
    put(data: Uint8Array): string {
      const hash = sha256Hex(data)
      if (!has(hash)) state.write(blob(hash), data)
      adopt(hash, data.length)
      return hash
    },
    range: (hash: string, position: number, length: number) => state.readRange(blob(hash), position, length),
    append: (hash: string, data: Uint8Array) => state.appendBytes(part(hash), data),
    // All the pieces are here: keep them only if they are exactly what was named.
    finish(hash: string, size: number): boolean {
      const data = state.read(part(hash)) ?? (size === 0 ? Buffer.alloc(0) : null)
      if (!data || data.length !== size || sha256Hex(data) !== hash) {
        state.remove(part(hash))
        return false
      }
      if (size === 0) state.write(blob(hash), data)
      else state.rename(part(hash), blob(hash))
      adopt(hash, size)
      return true
    },
    dropPart: (hash: string) => state.remove(part(hash)),
    // The file, only if it still is what it was: every open, save and preview comes through here.
    read(hash: string): Buffer | null {
      const data = state.read(blob(hash))
      if (!data) return null
      if (sha256Hex(data) === hash) return data
      state.remove(blob(hash))
      return null
    },
    mark(hash: string, patch: Partial<Held>): void {
      index[hash] = { ...(index[hash] ?? { size: 0, at: now() }), ...patch }
      save()
    },
    remove(hash: string): void {
      state.remove(blob(hash))
      state.remove(part(hash))
    },
    // What the chat's files take here, half-sent ones too.
    usedBytes: () => Object.keys(index).reduce((n, h) => n + (state.size(blob(h)) ?? state.size(part(h)) ?? 0), 0),
    // At each start: what never reached a message (a send that failed, an upload left half way) goes after a day.
    sweep(referenced: ReadonlySet<string>): void {
      let dirty = false
      for (const [hash, held] of Object.entries(index)) {
        if (referenced.has(hash) || now() - held.at < DAY_MS) continue
        state.remove(blob(hash))
        state.remove(part(hash))
        delete index[hash]
        dirty = true
      }
      if (dirty) save()
    }
  }
}
export type AttachmentStore = ReturnType<typeof createAttachmentStore>
