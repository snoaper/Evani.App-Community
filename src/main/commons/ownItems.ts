// Evani.commons: an own item's lock in the Workshop (docs/evani-commons.md 5.77, tab 1.5.207; the owner's card answer,
// 9 Dec 2026, "Yes, as a new job"; Bible REPO-22).
//
// The owner's Create draft locks an own item (My items) for one style: its reference picture and its reference prompt,
// version 1, under its own block id `own-<id>-<6 hex>@<style>` (commonsMineCore.ts draft). The Workshop reads a first
// version's lock from its home's `.evani/commons/own/<block>` (notice.ts readOwnLock). So on the online check, when that
// folder has no lock yet and the block is an own item's, the lock is written there from the item: once, never over a
// picture already there (makeReference.ts lockOwnReference), with the picture's maker as the item's record names it.
// From then on it is any first version's own lock: the same build, review, trust record and hand-in.
//
// No Electron here.

import { BLOCK_RE } from '../../shared/commonsRecords.ts'
import { isOwnBlock } from '../../shared/commonsMine.ts'
import { readOwnLock } from './notice.ts'
import { lockOwnReference } from './makeReference.ts'
import type { OwnLock } from './sync.ts'

export const OWN_ITEM_LOCKED_BY = 'Evani.App (My items: Create draft)'

// What the store gives for a locked own item's block (commonsMineCore.ts lockFor), or null when no item has it.
export type OwnItemLock = { id: string; name: string; style: string; picture: Buffer; prompt: string; generator: string; made: string } | null

// The block's own lock in `homeDir`: the one already there, else (an own item's block) the item's, written there once.
export function ownItemLockFor(homeDir: string | null, block: string, lockFor: (block: string) => OwnItemLock, log?: (line: string) => void): OwnLock | null {
  const there = readOwnLock(homeDir, block)
  if (there !== null || typeof homeDir !== 'string' || homeDir === '' || !BLOCK_RE.test(block) || !isOwnBlock(block)) return there
  const l = lockFor(block)
  if (l === null) return null
  const r = lockOwnReference(homeDir, block, l.picture, l.prompt, { generator: l.generator, source_model: l.generator, made_by: OWN_ITEM_LOCKED_BY }, `my-items/${l.id}/${l.style}`, l.made)
  if (!r.ok) {
    log?.(`[commons] own item ${block}: its lock was not written (${r.why})`)
    return null
  }
  log?.(`[commons] own item “${l.name}” (${block}): its locked picture ${r.record.reference_sha256.slice(0, 12)} and prompt put in the Workshop's home`)
  return readOwnLock(homeDir, block)
}
