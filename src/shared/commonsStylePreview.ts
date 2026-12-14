// Evani.commons: a style's preview picture changed, so the references made from the earlier one need renewing (tab
// 1.5.208, 10 Dec 2026; the owner, 9 Dec 2026, 21:05 UTC in Satoshi's Deep's chat: "I guess we need to reset the voxel
// catalogue and update to the style we are creating here in satoshis deep right").
//
// Every Evani art style has one official preview picture (evani.app/styles, TOOL-38): the picture authors match against and
// the first image input of every reference picture made in that style. When it is replaced (the Voxel style, WK08, reset to
// the Satoshi's Deep look), every column of that style whose LOCKED reference was made from the earlier preview is marked
// "needs new reference". The mark is a fact shown on the column and read by agents, nothing more:
//   - it never stops, starts, restarts or reruns a column;
//   - it never unlocks, replaces or re-locks a reference: a lock on Evani.app is replaced only by the owner there (his
//     reference replacement, REPO-29), and a first version's own lock only through the existing renewal path;
//   - it marks only the columns of the style whose preview changed: a style with one known preview marks nothing.
//
// Which preview a lock was made from, in this order:
//   1. its own record says so (`style_ref.sha256`, written since tab 1.5.117 when the picture was made with the style picture);
//   2. Evani.App saw the lock appear while a preview was current (a lock on Evani.app that changed after the change: the
//      owner's own replacement), recorded as `under`;
//   3. otherwise it is older than anything recorded: the style's earliest known preview. Every lock made before the voxel
//      reset is one of these (the Evani.app locks and the own locks made before 1.5.117 say nothing).
// Compared with the style's preview now, whichever arrived first: this code or the new picture (the orchestrator, 10 Dec:
// "compare each column's reference against the current preview's hash, not only against a change event").
//
// Pure: no Electron, no files. The main side reads the files (src/main/commons/stylePreview.ts). Tests:
// tests/commonsFlow/stylePreviewRenew.test.mjs.

// The earlier previews of each style this build knows, oldest first (their SHA-256, 64 hex digits). A style's preview now
// that is not one of these makes these earlier. WK08 (Voxel): the preview before the reset to the Satoshi's Deep look,
// as shipped in resources/asset-studio/style-refs/WK08.webp and on evani.app/styles until the reset.
export const STYLE_PREVIEW_HISTORY: Readonly<Record<string, readonly string[]>> = Object.freeze({
  WK08: Object.freeze(['f19468b584193acabb2a609ca56a9fdb65525fdd456bc2e14e1ddee09b27de01'])
})

const SHA = /^[0-9a-f]{64}$/
const hex = (s: unknown): string | null => (typeof s === 'string' && SHA.test(s.toLowerCase()) ? s.toLowerCase() : null)

// What Evani.App keeps between reads (<ledger>/style-previews.json): each style's previews it has seen, oldest first, and
// the preview that was current when it first saw each Evani.app lock of a block.
export interface StylePreviewRecord {
  v: 1
  styles: Record<string, { seen: { sha256: string; at: string }[] }>
  locks: Record<string, { sha256: string; under: string | null; at: string }>
}
export const emptyStylePreviewRecord = (): StylePreviewRecord => ({ v: 1, styles: {}, locks: {} })

// A record read back, or an empty one when it can't be read.
export function readStylePreviewRecord(raw: unknown): StylePreviewRecord {
  const out = emptyStylePreviewRecord()
  if (typeof raw !== 'object' || raw === null || (raw as { v?: unknown }).v !== 1) return out
  const r = raw as { styles?: unknown; locks?: unknown }
  if (typeof r.styles === 'object' && r.styles !== null) {
    for (const [id, s] of Object.entries(r.styles as Record<string, unknown>)) {
      if (!/^WK\d\d$/.test(id) || typeof s !== 'object' || s === null || !Array.isArray((s as { seen?: unknown }).seen)) continue
      const seen = ((s as { seen: unknown[] }).seen).flatMap((x) => {
        const h = hex((x as { sha256?: unknown })?.sha256)
        const at = (x as { at?: unknown })?.at
        return h !== null && typeof at === 'string' ? [{ sha256: h, at }] : []
      })
      if (seen.length > 0) out.styles[id] = { seen }
    }
  }
  if (typeof r.locks === 'object' && r.locks !== null) {
    for (const [block, l] of Object.entries(r.locks as Record<string, unknown>)) {
      const o = (l ?? {}) as { sha256?: unknown; under?: unknown; at?: unknown }
      const h = hex(o.sha256)
      if (h === null || typeof o.at !== 'string') continue
      out.locks[block] = { sha256: h, under: hex(o.under), at: o.at }
    }
  }
  return out
}

// Every preview of a style known before `current`, oldest first: this build's history, then what Evani.App has seen.
export function earlierPreviews(rec: StylePreviewRecord, style: string, current: string | null): string[] {
  const all = [...(STYLE_PREVIEW_HISTORY[style] ?? []), ...(rec.styles[style]?.seen ?? []).map((s) => s.sha256)]
  return [...new Set(all)].filter((h) => h !== current)
}

// The record after a read that found `current` as the style's preview now (and, for a block locked on Evani.app, its lock):
// `changed` says whether anything new must be written. Pure: the caller writes it.
export function observe(rec: StylePreviewRecord, o: { style: string; current: string | null; block?: string; website_lock?: string | null; at: string }): { rec: StylePreviewRecord; changed: boolean } {
  const next: StylePreviewRecord = { v: 1, styles: { ...rec.styles }, locks: { ...rec.locks } }
  let changed = false
  const cur = hex(o.current)
  if (cur !== null && /^WK\d\d$/.test(o.style)) {
    const seen = next.styles[o.style]?.seen ?? []
    if (!seen.some((s) => s.sha256 === cur)) {
      next.styles[o.style] = { seen: [...seen, { sha256: cur, at: o.at }] }
      changed = true
    }
  }
  const lock = hex(o.website_lock)
  if (o.block && lock !== null) {
    const was = next.locks[o.block]
    if (was === undefined) {
      // The first time Evani.App sees it: when it was made is not known, so it counts as made before (rule 3).
      next.locks[o.block] = { sha256: lock, under: null, at: o.at }
      changed = true
    } else if (was.sha256 !== lock) {
      // Evani.app's lock changed (only the owner replaces it there): made under the preview current now.
      next.locks[o.block] = { sha256: lock, under: cur, at: o.at }
      changed = true
    }
  }
  return { rec: next, changed }
}

// What the column shows and agents read: null when its reference needs nothing.
export interface RenewView {
  style: string // WK08
  style_name: string // Voxel
  where: 'website' | 'own'
  made_from: string // the first 12 hex digits of the preview the lock was made from
  preview_now: string // the first 12 hex digits of the style's preview now
  words: string
  // An own lock's Make new reference (tab 1.5.211, src/main/commons/renewReference.ts): whether the owner's click can start
  // it now, the last one's state, and the words to show (why it can't, or how the last one went). Absent: no button.
  act?: { can: boolean; state?: 'making' | 'failed' | 'done'; words: string }
}

// The one rule. `lock`: the column's locked reference: on Evani.app (`website`) or its own first-version lock (`own`,
// with its record's style_ref when it has one). `current`: the style's preview now, or null when it can't be read (then
// nothing is said: a mark is never a guess).
export function renewOf(o: {
  rec: StylePreviewRecord
  style: string | null
  style_name?: string
  current: string | null
  block: string
  lock: { where: 'website' | 'own'; sha256: string; style_ref?: string | null } | null
  own_renew?: boolean // the column offers the owner's Make new reference for an own lock
}): RenewView | null {
  const cur = hex(o.current)
  if (o.style === null || cur === null || o.lock === null || hex(o.lock.sha256) === null) return null
  const earlier = earlierPreviews(o.rec, o.style, cur)
  if (earlier.length === 0) return null // one known preview: nothing changed for this style
  let under: string | null = hex(o.lock.style_ref)
  if (under === null && o.lock.where === 'website') {
    const seen = o.rec.locks[o.block]
    if (seen !== undefined && seen.sha256 === hex(o.lock.sha256) && seen.under !== null) under = seen.under
  }
  if (under === null) under = earlier[0]
  if (under === cur) return null
  const name = o.style_name && o.style_name.trim() !== '' ? o.style_name.trim() : o.style
  const words =
    o.lock.where === 'website'
      ? `Needs new reference: its locked reference on Evani.app was made from ${name}’s earlier style picture. Renewing it waits on the owner’s approval on Evani.app (his reference replacement there); nothing here changes or restarts until then`
      : o.own_renew === true
        ? `Needs new reference: its own locked reference was made from ${name}’s earlier style picture. The owner’s Make new reference on this column renews it (the old one is kept); nothing changes or restarts by itself`
        : `Needs new reference: its own locked reference was made from ${name}’s earlier style picture. Renewing it is the owner’s own step; nothing changes or restarts by itself`
  return { style: o.style, style_name: name, where: o.lock.where, made_from: under.slice(0, 12), preview_now: cur.slice(0, 12), words }
}
