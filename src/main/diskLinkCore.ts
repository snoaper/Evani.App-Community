// Disk clean-up: linking what no note names to the jobs that wrote it (no Electron, no fs).
//
// The record of what gets made (scripts/fileRecord.mjs) only goes back to when it was added. Older things, and things
// a step made that nobody noted, have no note, so a check could only call them "unknown origin". But every job keeps
// its own list of the files it wrote and of its own copy of the project (the Threads tab's facts: AgentRun.files,
// AgentRun.copy). This turns those lists into an index a check can ask: which jobs wrote this file, or something in
// this folder, or own the copy it is in?
//
// What the answer is used for (diskScanCore.ts sortItems, the one place that asks): only where no note names the
// thing, and only to ADD jobs that must be settled before it may go. So something a job on hold wrote reads "still
// needed" instead of "unknown origin", and stays. A link never lets anything go by itself: its origin ('jobs') is not
// one the timer or the owner's press accept, and outside Evani.App's folders it still waits for the owner's tick.
// Tests: tests/diskLink.test.mjs.

export interface LinkRun {
  id: string
  startedAt?: number
  files?: readonly string[] // the files it wrote (full paths)
  copy?: { folder?: string } | null // its own copy of the project
}

export interface JobLinks {
  keys: string[] // every file a job wrote, folded, sorted
  ids: Map<string, string[]> // file -> the jobs that wrote it, the oldest first
  copies: { key: string; id: string }[] // each job's own copy
  rank: Map<string, number> // job -> its place in time (the oldest first)
  fold: (p: string) => string
  sep: string
}

const trim = (s: string): string => s.replace(/[\\/]+$/, '')

// `fold`: how two paths compare on this system (lower case and one kind of slash on Windows: diskFastScanCore.ts
// sizeKey). `sep`: the separator in a folded path.
export function jobLinks(runs: readonly LinkRun[], o: { fold?: (p: string) => string; sep?: string } = {}): JobLinks {
  const fold = o.fold ?? ((p: string) => p)
  const sep = o.sep ?? '/'
  const ids = new Map<string, string[]>()
  const copies: JobLinks['copies'] = []
  const ordered = [...runs].filter((r) => !!r?.id).sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
  for (const r of ordered) {
    if (r.copy?.folder) copies.push({ key: trim(fold(r.copy.folder)), id: r.id })
    for (const f of r.files ?? []) {
      if (typeof f !== 'string' || !f) continue
      const k = trim(fold(f))
      const list = ids.get(k)
      if (!list) ids.set(k, [r.id])
      else if (!list.includes(r.id)) list.push(r.id)
    }
  }
  return { keys: [...ids.keys()].sort(), ids, copies, rank: new Map(ordered.map((r, i) => [r.id, i])), fold, sep }
}

// The jobs whose own lists name this path: they wrote this file, or a file somewhere in this folder, or it is (or is
// in) their own copy of the project. The oldest first; none: [].
export function jobsOfIn(links: JobLinks | null | undefined, abs: string): string[] {
  if (!links) return []
  const key = trim(links.fold(abs))
  if (!key) return []
  const out: string[] = []
  const add = (id: string): void => {
    if (!out.includes(id)) out.push(id)
  }
  for (const c of links.copies) if (key === c.key || key.startsWith(c.key + links.sep)) add(c.id)
  for (const id of links.ids.get(key) ?? []) add(id)
  // Everything inside it: the keys that start with it and a separator sit together in the sorted list.
  const prefix = key + links.sep
  let lo = 0
  let hi = links.keys.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (links.keys[mid] < prefix) lo = mid + 1
    else hi = mid
  }
  for (let i = lo; i < links.keys.length && links.keys[i].startsWith(prefix); i++) for (const id of links.ids.get(links.keys[i]) ?? []) add(id)
  return out.sort((a, b) => (links.rank.get(a) ?? 0) - (links.rank.get(b) ?? 0))
}
