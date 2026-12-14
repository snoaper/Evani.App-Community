// Which PC this phone page talks to, and that PC's own storage space (src/shared/phonePcs.ts, docs/remote.md
// "Several PCs on one phone"). Imported first by remoteApi.ts, before anything reads the page's storage:
// - the PC list is read (a phone paired before this change: its PC becomes PC 1, on its plain keys, no re-pairing);
// - a QR code in the address (#pair=…) picks its PC: paired again if known, else added as the next PC;
// - for a PC on a space of its own, the page's `localStorage` becomes that space (keys under evani.pc.<space>/), so
//   every view's saved state is that PC's, and pcStore (below) keeps the pairing keys there whatever happens.
// Switching PCs (switchPc) saves the choice and reloads the page: the old connection, its calls, streams and listeners
// all end with the page, and the new page dials only the PC now in use.

import { PC_SPACE_PREFIX, PC_SWITCHED_KEY, PHONE_PCS_KEY, PHONE_WIDE_KEYS, deviceDesktopPk, heardPc, readPcs, spaceKey, spaceKeys, startPcs, switchNote, writePcs, keyInSpace, LEGACY_DEVICE_KEY, type PhonePcList } from '../../../shared/phonePcs'
import { decodeOffer } from '../../../shared/remoteProtocol'

type RawStore = { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void; key?(i: number): string | null; length?: number }

function rawLocal(): RawStore | null {
  try {
    return (globalThis as { localStorage?: RawStore }).localStorage ?? null
  } catch {
    return null
  }
}
const raw = rawLocal()
const rget = (k: string): string | null => {
  try {
    return raw?.getItem(k) ?? null
  } catch {
    return null
  }
}
const rset = (k: string, v: string | null): void => {
  try {
    if (v === null) raw?.removeItem(k)
    else raw?.setItem(k, v)
  } catch {
    /* private mode: it pairs again next time */
  }
}
const rkeys = (): string[] => {
  const out: string[] = []
  try {
    const n = typeof raw?.length === 'number' ? raw.length : 0
    for (let i = 0; i < n; i++) {
      const k = raw?.key?.(i)
      if (typeof k === 'string') out.push(k)
    }
  } catch {
    /* no listing: nothing to clear */
  }
  return out
}

// The QR code's PC, peeked at only (remoteApi.ts takes the code out of the address and pairs with it).
function offerPk(): string | null {
  try {
    const m = /[#&]pair=([A-Za-z0-9_-]+)/.exec(globalThis.location?.hash ?? '')
    return m ? (decodeOffer(m[1])?.pk ?? null) : null
  } catch {
    return null
  }
}

const deviceKeyOf = (ns: string) => spaceKey(ns, LEGACY_DEVICE_KEY)
const start = startPcs(rget(PHONE_PCS_KEY), (ns) => deviceDesktopPk(rget(deviceKeyOf(ns))), offerPk())
let list: PhonePcList = start.list
for (const ns of start.clear) for (const k of spaceKeys(ns, rkeys())) rset(k, null)
if (start.changed) rset(PHONE_PCS_KEY, writePcs(list))

const ns = list.pcs[list.active]?.ns ?? ''

// The pairing's own storage (remoteApi.ts): always the space of the PC in use.
export const pcStore = {
  get: (key: string): string | null => rget(spaceKey(ns, key)),
  set: (key: string, value: string | null): void => rset(spaceKey(ns, key), value)
}

// The page's localStorage for every other view, as this PC's space (the first PC's plain keys stay as they are).
function spaceStorage(): Storage {
  const own = () => rkeys().map((k) => keyInSpace(ns, k)).filter((k): k is string => k !== null)
  const s = {
    getItem: (k: string) => rget(spaceKey(ns, String(k))),
    setItem: (k: string, v: string) => {
      const key = spaceKey(ns, String(k))
      if (raw) raw.setItem(key, String(v)) // a full store throws, as the real one does
    },
    removeItem: (k: string) => rset(spaceKey(ns, String(k)), null),
    key: (i: number) => own()[i] ?? null,
    clear: () => {
      for (const k of own()) if (!PHONE_WIDE_KEYS.includes(k)) rset(spaceKey(ns, k), null)
    },
    get length() {
      return own().length
    }
  }
  return s as unknown as Storage
}
// A phone with one PC keeps the page's storage exactly as it was; with several, even PC 1's views list only its keys.
let spaced = !ns && list.pcs.length < 2
if (!spaced && raw) {
  try {
    const wrapped = spaceStorage()
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, enumerable: true, get: () => wrapped })
    spaced = (globalThis as { localStorage?: unknown }).localStorage === wrapped
  } catch {
    spaced = false
  }
}
// Whether the views' own saved state is this PC's (false only if the browser refused the space: the pairing keys are
// still kept apart by pcStore, only drafts and similar could be shared then).
export const viewsSpaced = (): boolean => spaced

// ---- The list, for the top-left PC button (PcSwitch.tsx) ----

const subs = new Set<() => void>()
export const subscribePcs = (cb: () => void): (() => void) => {
  subs.add(cb)
  return () => subs.delete(cb)
}
export const pcsNow = (): PhonePcList => list

function save(next: PhonePcList): void {
  list = next
  rset(PHONE_PCS_KEY, writePcs(list))
  for (const cb of subs) cb()
}

// The PC in use answered: remember its name (pc.name; an older PC has none) and when.
export function heardFromPc(name: string | undefined, at = Date.now()): void {
  const fresh = readPcs(rget(PHONE_PCS_KEY)) ?? list // another tab may have changed it
  if (fresh.pcs[fresh.active]?.ns !== ns) return // that tab moved to another PC: this page is about to be left
  save(heardPc(fresh, name, at))
}

// Switch to PC `index`: saved, then the page reloads onto that PC's space (a short "Connecting…" while it dials).
// reload: the page's own reload (tests pass a stand-in).
export function switchPc(index: number, reload: () => void = reloadPage): boolean {
  const fresh = readPcs(rget(PHONE_PCS_KEY)) ?? list
  if (index < 0 || index >= fresh.pcs.length) return false
  if (index === fresh.active && fresh.pcs[index]?.ns === ns) return false
  save({ ...fresh, active: index })
  try {
    globalThis.sessionStorage?.setItem(PC_SWITCHED_KEY, switchNote(list, index, Date.now()))
  } catch {
    /* no note: the name just isn't shown */
  }
  reload()
  return true
}

function reloadPage(): void {
  try {
    // No #pair=… is carried over: a pairing code works once.
    location.replace(location.pathname + location.search)
  } catch {
    location.reload()
  }
}

// For tests and the check script: which space this page is on.
export const activeSpace = (): string => ns
export const SPACE_PREFIX = PC_SPACE_PREFIX
