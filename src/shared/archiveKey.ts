// A request row's archive, whatever account it was saved under (the owner's rule, 2026-10-28: "once I've
// archived them, they shouldn't be looked at again").
//
// The Threads tab files a request's archive (Project.promptArchives) and its Restore (promptRestores) under
// the row key promptKey(request) = [projectId, owner, submissionId], and the owner part names the account
// ([projectId, folder, 'claude', account]). When Evani.App moves a project to another account (by itself near
// 95% use: promptEngineer.ts prepareClaudeAccountMove) or the chat provider changes, every request of the
// project gets a new owner, so a new key, and the saved archive no longer matched it: archived rows (a
// request-only row like "Fishbone 5 Whys", whose archive lives only there) came back, the orchestrator saw
// those requests as open again (startBinding.ts, promptEngineer.ts launchRecovery), and a fresh helper for
// one no longer joined it in Archived (ownerArchive.ts inheritedOwnerArchive).
//
// So every reader looks a request's archive up by what names the request itself, the project and the
// request id, never the account. topic:/thread: keys have no account in them and are matched exactly.
// No imports: promptGroups.ts and ownerArchive.ts both use it.

type Keyed<T> = Readonly<Record<string, T>> | undefined

// The request a row key names, account-free ("<projectId>\u0000<submissionId>"); undefined for any other key.
// Remembered per key (a key is read again with every look at its row: one JSON.parse each time added up).
const idOfKey = new Map<string, string | undefined>()
const ID_CACHE_MAX = 50_000
export function requestIdOfKey(key: string): string | undefined {
  if (!key.startsWith('[')) return undefined
  if (idOfKey.has(key)) return idOfKey.get(key)
  let out: string | undefined
  try {
    const v = JSON.parse(key)
    if (Array.isArray(v) && v.length === 3 && typeof v[0] === 'string' && typeof v[2] === 'string' && v[2]) out = `${v[0]}\u0000${v[2]}`
  } catch { /* not a request key */ }
  if (idOfKey.size >= ID_CACHE_MAX) idOfKey.clear()
  idOfKey.set(key, out)
  return out
}
export const requestId = (projectId: string, submissionId: string): string => `${projectId}\u0000${submissionId}`

// Each map's keys by request, cached per map object (the store replaces the map on every change); rebuilt when
// its keys changed in place since (a key added or removed), so a stale index never hides an archive.
//
// The check that its keys are unchanged lists and compares every key, so it runs once per map per turn of work (until
// the current synchronous run ends), not on every look-up: one look at a project's threads looks up every row's archive,
// and with the check on each one that cost rows × archived rows (21 Nov 2026, the owner's main thread stopped 2-4.4 s
// at a time, a third of the time, in this check: scripts/load-stall-check.mjs, tests/archiveKeyCost.test.mjs). Within
// one run nothing changes the map unseen: a writer copies it first and changes only its copy (threadTidy.ts), and the
// own key and every alias are still checked against the map itself (Object.hasOwn below) on each look-up.
const indexes = new WeakMap<object, { keys: string[]; ix: Map<string, string[]> }>()
let checkedThisTurn = new WeakSet<object>()
let clearing = false
function checked(map: object): void {
  checkedThisTurn.add(map)
  if (clearing) return
  clearing = true
  queueMicrotask(() => {
    checkedThisTurn = new WeakSet<object>()
    clearing = false
  })
}
function indexOf(map: Readonly<Record<string, unknown>>): Map<string, string[]> {
  const cached = indexes.get(map)
  if (cached && checkedThisTurn.has(map)) return cached.ix
  const keys = Object.keys(map)
  if (cached && cached.keys.length === keys.length && cached.keys.every((k, i) => k === keys[i])) {
    checked(map)
    return cached.ix
  }
  const ix = new Map<string, string[]>()
  for (const k of keys) {
    const id = requestIdOfKey(k)
    if (!id) continue
    const list = ix.get(id)
    if (list) list.push(k)
    else ix.set(id, [k])
  }
  indexes.set(map, { keys, ix })
  checked(map)
  return ix
}

// Every key in `map` that files the same row as `key` (itself first when present).
export function aliasKeys(map: Keyed<unknown>, key: string): string[] {
  if (!map) return []
  const id = requestIdOfKey(key)
  const same = id ? indexOf(map).get(id) ?? [] : []
  const own = Object.hasOwn(map, key) ? [key] : []
  return [...own, ...same.filter((k) => k !== key && Object.hasOwn(map, k))]
}

// The entry filed for this row: under its own key, else under the same request's key from another account.
// Of several, the owner's own archive wins (byUser), so an earlier automatic one never hides it.
export function archiveFor<T>(map: Keyed<T>, key: string): T | undefined {
  if (!map) return undefined
  // The usual case, at no cost: filed under this very key and nothing to compare it with.
  if (!requestIdOfKey(key)) return Object.hasOwn(map, key) ? map[key] : undefined
  const keys = aliasKeys(map, key)
  if (!keys.length) return undefined
  const all = keys.map((k) => map![k])
  return all.find((a) => !!(a as { byUser?: boolean } | undefined)?.byUser) ?? all[0]
}

// The archive of a request by its ids alone (the job record knows the request id, not its owner).
export function archiveForRequest<T>(map: Keyed<T>, projectId: string, submissionId: string): T | undefined {
  if (!map) return undefined
  const keys = indexOf(map).get(requestId(projectId, submissionId)) ?? []
  const all = keys.map((k) => map[k])
  return all.find((a) => !!(a as { byUser?: boolean } | undefined)?.byUser) ?? all[0]
}

// A key set that also answers for the same request under another account (requestResortCore.ts).
export function archivedKeySet(map: Keyed<unknown>): ReadonlySet<string> {
  const out = new Set<string>()
  for (const k of Object.keys(map ?? {})) {
    out.add(k)
    const id = requestIdOfKey(k)
    if (id) out.add(id)
  }
  return out
}
export const inKeySet = (set: ReadonlySet<string>, key: string): boolean => set.has(key) || (() => { const id = requestIdOfKey(key); return !!id && set.has(id) })()
