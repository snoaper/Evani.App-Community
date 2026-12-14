// Evani.commons: each block's two pictures for the tab (tab 1.5.144; the owner's rule, see REPO-44).
//
// Every place the tab shows a block (the Tree's cards, its item list and Details, the Scenes list) draws two small
// pictures side by side: its reference and its latest result. This file only READS the ledger's records into one small
// map, block key -> the two pictures' hashes; the pictures themselves come through the tab's `file` read, by hash, from
// the artefact store (which hands out only bytes that still hash to their name).
//
// - reference: the reference the block is scored against: its newest online check (a column's run locked it), else the
//   newest review's, else the live version's on Evani.app, else an old-flow round's (when the old store named a hash).
// - latest: the newest round's picture (a new-flow build's, or an old-flow round's kept picture). A code item's build
//   draws nothing (its "picture" hash is its run's report), so `latest` stays null and `code` says how its run went.
//
// Nothing here writes, starts or decides anything. No Electron, no clock.

import type { BlockRecord, ColumnRecord, RoundRecord } from '../../shared/commonsRecords.ts'

const SHA_RE = /^[0-9a-f]{64}$/
const sha = (v: unknown): string | null => (typeof v === 'string' && SHA_RE.test(v) ? v : null)

export interface BlockPictures {
  reference: string | null
  latest: string | null
  // The round the latest picture is from (its number in the block's rounds); 0: none.
  n: number
  // A code item's newest run, when its newest round is one: it has no picture of its own.
  code?: { pass: boolean; why: string }
}

const when = (r: RoundRecord): string => r.review?.at ?? r.legacy?.at ?? ''

// `checks`: each column's newest online check (history.ts checksOf); `columns`: every column (a column whose run checked
// online but has no round yet still names its block's reference). The order is the Workshop card's (history.ts targetOf).
export function picturesOf(blocks: Record<string, BlockRecord>, rounds: Record<string, RoundRecord>, checks: ReadonlyMap<string, { reference: string }> = new Map(), columns: Record<string, ColumnRecord> = {}): Record<string, BlockPictures> {
  const byBlock = new Map<string, RoundRecord[]>()
  for (const r of Object.values(rounds)) {
    if (!r || typeof r.block !== 'string') continue
    let l = byBlock.get(r.block)
    if (!l) byBlock.set(r.block, (l = []))
    l.push(r)
  }
  // Newest first: the higher round number, then the later review.
  for (const l of byBlock.values()) l.sort((a, b) => b.n - a.n || (when(b) < when(a) ? -1 : when(b) > when(a) ? 1 : 0))
  const out: Record<string, BlockPictures> = {}
  for (const key of new Set([...Object.keys(blocks), ...byBlock.keys()])) {
    const list = byBlock.get(key) ?? []
    const b = blocks[key] ?? null
    let latest: string | null = null, n = 0, code: BlockPictures['code']
    for (const r of list) {
      if (r.build && r.build.code) {
        if (latest === null && code === undefined && n === 0) code = { pass: r.build.code.run.pass === true, why: String(r.build.code.run.why ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) }
        continue
      }
      const p = r.build ? sha(r.build.picture_sha256) : sha(r.legacy?.picture)
      if (p) {
        latest = p
        n = r.n
        break
      }
    }
    if (latest !== null) code = undefined
    // The reference: the newest online check of any of the block's columns (by its newest round's column first).
    let reference: string | null = null
    for (const r of list) {
      const c = checks.get(r.column)
      if (c && sha(c.reference)) {
        reference = c.reference
        break
      }
    }
    if (reference === null) for (const [col, ref] of checks) if (columns[col]?.block === key && sha(ref.reference)) reference = ref.reference
    if (reference === null) for (const r of list) if ((reference = sha(r.review?.against?.reference_sha256))) break
    if (reference === null && b && b.live) reference = sha(b.live.reference_sha256)
    if (reference === null) for (const r of list) if ((reference = sha(r.legacy?.reference))) break
    out[key] = { reference, latest, n, ...(code ? { code } : {}) }
  }
  return out
}

