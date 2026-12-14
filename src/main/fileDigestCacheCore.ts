// A file's sha256, remembered while the file is unchanged (same size, modified
// and changed times, and file id). The prompt stage views digest every file a
// worker touched, and they are rebuilt after every hook event: reading and
// hashing them each time held up the main process for hundreds of milliseconds
// per tool call (lag fix, 2026-10-22). A changed file is read again.
// No Electron here: tests run it in Node (tests/fileDigestCache.test.mjs).
//
// Room for every project's files (lag fix, 2026-10-26): at 5,000 the owner's 13 projects'
// evidence files pushed each other out, so each project's next view rebuild read and hashed
// thousands of files again on the main process (5-7 s freezes, health.log). `digestAsync`
// fills the memory without blocking: the file is read off the main thread
// (promptStageFiles.ts warmPromptArtifacts, before a list build).

import fs from 'node:fs'
import { createHash } from 'node:crypto'

export interface DigestCacheOptions {
  max?: number
  stat?: (file: string) => fs.Stats
  read?: (file: string) => Buffer
  statAsync?: (file: string) => Promise<fs.Stats>
  readAsync?: (file: string) => Promise<Buffer>
}

export const DIGEST_CACHE_MAX = 50_000

const statKey = (info: fs.Stats) => `${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.ino}`

export function createFileDigestCache(o: DigestCacheOptions = {}) {
  const max = o.max ?? DIGEST_CACHE_MAX
  const stat = o.stat ?? ((file: string) => fs.statSync(file))
  const read = o.read ?? ((file: string) => fs.readFileSync(file))
  const statAsync = o.statAsync ?? ((file: string) => fs.promises.stat(file))
  const readAsync = o.readAsync ?? ((file: string) => fs.promises.readFile(file))
  const known = new Map<string, { key: string; digest: string }>()
  let changes = 0
  const remember = (file: string, key: string, digest: string) => {
    known.delete(file)
    known.set(file, { key, digest })
    changes++
    if (known.size > max) known.delete(known.keys().next().value!)
  }
  return {
    // `info`: the file's stat if the caller already has it (one stat per call).
    digest(file: string, info: fs.Stats = stat(file)): string {
      const key = statKey(info)
      const hit = known.get(file)
      if (hit && hit.key === key) return hit.digest
      const digest = createHash('sha256').update(read(file)).digest('hex')
      remember(file, key, digest)
      return digest
    },
    // Whether a fingerprint of this file is remembered at all (current or not): a file seen
    // before that has changed since is read by digest() itself, one file at a time.
    has: (file: string): boolean => known.has(file),
    // The last fingerprint taken of this file, without looking at the file (a list of views uses it while the file is
    // verified off the main thread: promptStageFiles.ts promptArtifactForView). Undefined: never taken.
    peek: (file: string): string | undefined => known.get(file)?.digest,
    // Forgotten (gone, too big, or changed while it was read): the next fingerprint is taken in full.
    forget: (file: string): void => { known.delete(file) },
    // The same fingerprint, read without blocking. Kept only when the file didn't change while it
    // was read (same stat before and after); undefined when it can't be read or isn't a file
    // within `limit` bytes (digest() then decides, as before).
    async digestAsync(file: string, limit = Infinity): Promise<string | undefined> {
      try {
        const before = await statAsync(file)
        if (!before.isFile() || before.size > limit) return undefined
        const key = statKey(before)
        const hit = known.get(file)
        if (hit && hit.key === key) return hit.digest
        const bytes = await readAsync(file)
        const after = await statAsync(file)
        if (statKey(after) !== key) return undefined
        const digest = createHash('sha256').update(bytes).digest('hex')
        remember(file, key, digest)
        return digest
      } catch {
        return undefined
      }
    },
    size: () => known.size,
    clear: () => known.clear(),
    // Kept between starts (promptStageFiles.ts, userData/file-digests.json): the same rule as in memory,
    // a fingerprint counts only while the file's size, times and id are the very ones it was taken with.
    // `changes` moves on with every fingerprint remembered (whether there's anything new to save).
    changes: () => changes,
    entries: (): [string, string, string][] => [...known].map(([file, v]) => [file, v.key, v.digest]),
    restore(list: unknown): number {
      if (!Array.isArray(list)) return 0
      let n = 0
      for (const e of list.slice(-max)) {
        if (!Array.isArray(e) || e.length !== 3 || !e.every((x) => typeof x === 'string')) continue
        const [file, key, digest] = e as [string, string, string]
        // Never over a fingerprint taken in this run (it is newer).
        if (known.has(file) || !/^[a-f0-9]{64}$/.test(digest) || !/^\d+:[\d.]+:[\d.]+:\d+$/.test(key)) continue
        known.set(file, { key, digest })
        n++
      }
      while (known.size > max) known.delete(known.keys().next().value!)
      return n
    }
  }
}
