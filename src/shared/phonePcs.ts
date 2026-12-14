// Several PCs on one phone (docs/remote.md "Several PCs on one phone"; the owner, 2026-11-18: "my phone needs to
// connect to each PC, and I need to know which PC I'm on each time... a little monitor, which says like number one
// in it for PC1 or number two for PC2, and I click it to change which PC I'm on").
//
// The phone page keeps one list of the PCs it is paired with, in pairing order (PC 1, PC 2, ...), and which one is
// in use. It talks to that one only: switching reloads the page onto the other PC's own storage space, so every
// screen, call and stream starts afresh there and nothing of the old PC's connection is left.
// - Each PC has its own space in the page's storage: its pairing keys, relay sign-in, home-network addresses,
//   waiting answers, drafts and choices. PC 1 of a phone paired before this change uses the page's plain keys (as
//   before, so it needs no re-pairing and an older page still finds it); every later PC uses keys under
//   `evani.pc.<space>/`. One PC's keys are never read or sent for another.
// - The list itself and the phone's own look are the phone's, shared by every space.
// - A QR code from a PC already on the list pairs that PC again (its own space); a new PC joins the end.
// - A PC that isn't paired any more (its pairing never finished, or it was revoked) leaves the list the next time
//   the phone opens on another PC; its space is cleared.
// Pure: no DOM (tests/phoneMultiPc.test.mjs).

import { REMOTE_THEME_KEY } from './remoteTheme'

export const PHONE_PCS_KEY = 'evani.remote.pcs'
// The device record a page kept before this change (remoteApi.ts DEVICE_KEY): the first PC, migrated as PC 1.
export const LEGACY_DEVICE_KEY = 'evani.remote.device'
export const PC_SPACE_PREFIX = 'evani.pc.'
// sessionStorage: the PC just switched to, so the page can name it for a moment after the reload.
export const PC_SWITCHED_KEY = 'evani.remote.pcSwitched'
// How long the PC's name shows after a switch, and how old a switch note may be to still show it.
export const PC_NAME_SHOW_MS = 2600
export const PC_SWITCH_NOTE_MS = 60_000

// The phone's own keys: one copy for every PC.
export const PHONE_WIDE_KEYS: readonly string[] = [PHONE_PCS_KEY, REMOTE_THEME_KEY]

export interface PhonePc {
  ns: string // '' = the page's plain keys (the first PC); else its own space
  pk: string // the PC's long-term public key (from its QR code), which tells PCs apart
  name?: string // the PC's own name (pc.name), once heard
  seen?: number // last connected (ms)
}

export interface PhonePcList {
  v: 1
  active: number // index into pcs
  next: number // the number of the next new space
  pcs: PhonePc[]
}

const NS = /^p[0-9]{1,6}$/
const PK = /^[A-Za-z0-9_-]{20,128}$/

export const emptyPcs = (): PhonePcList => ({ v: 1, active: 0, next: 2, pcs: [] })

export function cleanPcName(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  const s = v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64)
  return s || undefined
}

export function readPcs(text: string | null | undefined): PhonePcList | null {
  if (!text) return null
  try {
    const o = JSON.parse(text) as Partial<PhonePcList>
    if (!o || o.v !== 1 || !Array.isArray(o.pcs)) return null
    const pcs: PhonePc[] = []
    for (const p of o.pcs) {
      if (!p || typeof p !== 'object') continue
      const ns = (p as PhonePc).ns
      const pk = (p as PhonePc).pk
      if ((ns !== '' && !(typeof ns === 'string' && NS.test(ns))) || typeof pk !== 'string' || !PK.test(pk)) continue
      if (pcs.some((q) => q.ns === ns || q.pk === pk)) continue
      const name = cleanPcName((p as PhonePc).name)
      const seen = (p as PhonePc).seen
      pcs.push({ ns, pk, ...(name ? { name } : {}), ...(typeof seen === 'number' && Number.isFinite(seen) && seen > 0 ? { seen } : {}) })
    }
    const next = Number.isInteger(o.next) && (o.next as number) >= 2 ? (o.next as number) : 2
    const top = Math.max(next, ...pcs.map((p) => (p.ns ? Number(p.ns.slice(1)) + 1 : 2)))
    const active = Number.isInteger(o.active) ? Math.min(Math.max(0, o.active as number), Math.max(0, pcs.length - 1)) : 0
    return { v: 1, active, next: top, pcs }
  } catch {
    return null
  }
}

export const writePcs = (list: PhonePcList): string => JSON.stringify(list)

// The PC's public key in a stored device record (remoteClient.ts StoredDevice), or null.
export function deviceDesktopPk(text: string | null | undefined): string | null {
  if (!text) return null
  try {
    const d = JSON.parse(text) as { v?: unknown; desktopPk?: unknown }
    return d?.v === 1 && typeof d.desktopPk === 'string' && PK.test(d.desktopPk) ? d.desktopPk : null
  } catch {
    return null
  }
}

// A key as it is kept in the page's storage for a PC's space.
export function spaceKey(ns: string, key: string): string {
  if (!ns || PHONE_WIDE_KEYS.includes(key)) return key
  return `${PC_SPACE_PREFIX}${ns}/${key}`
}

// A stored key as the space sees it (its own name), or null when it belongs to another space.
export function keyInSpace(ns: string, raw: string): string | null {
  if (PHONE_WIDE_KEYS.includes(raw)) return raw
  if (!ns) return raw.startsWith(PC_SPACE_PREFIX) ? null : raw
  const head = `${PC_SPACE_PREFIX}${ns}/`
  return raw.startsWith(head) ? raw.slice(head.length) : null
}

// The stored keys that are a space's own (never the phone's shared ones), to clear when its PC leaves.
export function spaceKeys(ns: string, raws: readonly string[]): string[] {
  if (!ns) return []
  return raws.filter((k) => !PHONE_WIDE_KEYS.includes(k) && keyInSpace(ns, k) !== null)
}

export interface PcStart {
  list: PhonePcList
  clear: string[] // spaces to empty: PCs that left the list, and a new PC's (fresh) space
  changed: boolean
}

// The list as the page opens: the stored one (or a phone paired before this change: its PC as PC 1), each PC's key
// taken from its own space's device record, a QR code's PC chosen (paired again, or added at the end), and PCs no
// longer paired dropped (never the one in use, which shows why it isn't connected).
// deviceOf(ns): the PC's public key in that space's device record, or null when the space has none.
export function startPcs(raw: string | null, deviceOf: (ns: string) => string | null, offerPk: string | null): PcStart {
  const stored = readPcs(raw)
  const list: PhonePcList = stored ?? emptyPcs()
  const before = stored ? writePcs(stored) : ''
  if (!stored) {
    const legacy = deviceOf('')
    if (legacy) list.pcs.push({ ns: '', pk: legacy })
  }
  const clear: string[] = []
  // The device record is the truth for each space (a page reloaded mid-pairing, or an older page that paired again).
  for (const p of list.pcs) {
    const pk = deviceOf(p.ns)
    if (pk && pk !== p.pk && !list.pcs.some((q) => q !== p && q.pk === pk)) p.pk = pk
  }
  if (offerPk && PK.test(offerPk)) {
    const at = list.pcs.findIndex((p) => p.pk === offerPk)
    if (at >= 0) list.active = at
    else {
      // The very first PC of a phone with no list yet keeps the plain keys (an older page finds it); later ones get a space.
      const ns = !stored && !list.pcs.length ? '' : `p${list.next++}`
      if (ns) clear.push(ns)
      list.pcs.push({ ns, pk: offerPk })
      list.active = list.pcs.length - 1
    }
  }
  const keep = list.pcs[list.active]
  const dropped = list.pcs.filter((p) => p !== keep && !deviceOf(p.ns))
  if (dropped.length) {
    for (const p of dropped) if (p.ns) clear.push(p.ns)
    list.pcs = list.pcs.filter((p) => !dropped.includes(p))
    list.active = keep ? list.pcs.indexOf(keep) : 0
  }
  list.active = Math.min(Math.max(0, list.active), Math.max(0, list.pcs.length - 1))
  return { list, clear, changed: writePcs(list) !== before }
}

// The PC a tap moves to: the next in turn (1, 2, 3, then back to 1).
export const nextPc = (list: PhonePcList): number => (list.pcs.length ? (list.active + 1) % list.pcs.length : 0)

// "PC 2" and, once heard, its name.
export const pcNumber = (index: number): string => `PC ${index + 1}`
export const pcLabel = (list: PhonePcList, index: number): string => {
  const p = list.pcs[index]
  return p?.name ? `${pcNumber(index)} · ${p.name}` : pcNumber(index)
}

// The PC in use was heard from: its name and when.
export function heardPc(list: PhonePcList, name: string | undefined, at: number): PhonePcList {
  const p = list.pcs[list.active]
  if (!p) return list
  const clean = cleanPcName(name)
  const pcs = list.pcs.map((q) => (q === p ? { ...q, ...(clean ? { name: clean } : {}), seen: at } : q))
  return { ...list, pcs }
}

// The note a switch leaves for the page it reloads into (sessionStorage), and reading it back (once, if fresh).
export const switchNote = (list: PhonePcList, index: number, at: number): string => JSON.stringify({ n: index + 1, pk: list.pcs[index]?.pk ?? '', at })
export function readSwitchNote(text: string | null | undefined, list: PhonePcList, now: number): number | null {
  if (!text) return null
  try {
    const o = JSON.parse(text) as { n?: unknown; pk?: unknown; at?: unknown }
    if (typeof o.at !== 'number' || now - o.at > PC_SWITCH_NOTE_MS || now < o.at - 5000) return null
    const i = list.pcs.findIndex((p) => p.pk === o.pk)
    return i >= 0 && i === list.active ? i : null
  } catch {
    return null
  }
}
