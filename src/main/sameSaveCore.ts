// Skip rewriting a file whose contents haven't changed since this process last saved it. Every rewrite of a big
// state file is read again by Windows Defender (Defender load, 2026-11-09: the 2.9 MB thread activity file was
// rewritten every few seconds). Only a digest is kept per file, never a copy. What was saved is remembered only
// after the write succeeded, so a failed write is retried by the next save. No Electron: tests/sameSave.test.mjs.

import crypto from 'node:crypto'

/** What a text was, without keeping it (a save on its way holds this, not a second copy of a big file). */
export interface SaveMark { length: number; digest: string }

export interface SameSave {
  /** True when `text` is exactly what was last saved under `key` (nothing to write). */
  same(key: string, text: string): boolean
  /** `text` is now on disk under `key`. */
  saved(key: string, text: string): void
  /** The mark of `text`, to say later that it was saved (savedMark). */
  mark(text: string): SaveMark
  /** The text with this mark is now on disk under `key`. */
  savedMark(key: string, mark: SaveMark): void
  /** Forget `key` (the file was removed, or written by someone else): the next save writes. */
  forget(key: string): void
}

const digest = (text: string): string => crypto.createHash('sha1').update(text).digest('base64')

export function createSameSave(): SameSave {
  const last = new Map<string, { length: number; digest: string }>()
  return {
    same(key, text) {
      const was = last.get(key)
      return !!was && was.length === text.length && was.digest === digest(text)
    },
    saved(key, text) {
      last.set(key, { length: text.length, digest: digest(text) })
    },
    mark(text) {
      return { length: text.length, digest: digest(text) }
    },
    savedMark(key, mark) {
      last.set(key, { ...mark })
    },
    forget(key) {
      last.delete(key)
    }
  }
}
