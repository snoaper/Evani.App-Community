// Evani.commons: the main side of "a style's preview changed, its references need renewing" (src/shared/commonsStylePreview.ts
// has the rule and why). Reads only: the style's preview now (the catalogue's in an engine checkout, else Evani.App's shipped
// copy; the same two places styleRefsCore.ts resolves, without copying anything), a first version's own lock record, and
// Evani.App's small record of the previews and Evani.app locks it has seen (<ledger>/style-previews.json, written whole).
// Nothing here stops, starts or changes a column or a lock.
//
// No Electron here.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { evaniStyleOf } from '../../../platform/protocol/evaniStyles.ts'
import { STYLE_PREVIEW_HISTORY, emptyStylePreviewRecord, observe, readStylePreviewRecord, renewOf, type RenewView, type StylePreviewRecord } from '../../shared/commonsStylePreview.ts'
import { STYLE_REF_CATALOGUE_DIR, STYLE_REF_CATALOGUE_JSON, shippedDir } from '../styleRefsCore.ts'
import { OWN_FOLDER, OWN_PICTURES, OWN_RECORD, ownLockFolder, ownLockFolderAsync } from './notice.ts'
import { readBlockForms, type BlockForms } from './blockId.ts'

export const STYLE_PREVIEWS_FILE = 'style-previews.json'
const SHA = /^[0-9a-f]{64}$/
const sha256 = (b: Buffer): string => crypto.createHash('sha256').update(b).digest('hex')
const fileSha = (file: string): string | null => {
  try {
    return sha256(fs.readFileSync(file))
  } catch {
    return null
  }
}

// The style id and name of a block's style key ("voxel" -> WK08, Voxel), or null for a code item or an unknown key.
export function styleOfBlock(block: string): { id: string; name: string } | null {
  const key = block.slice(block.lastIndexOf('@') + 1)
  const s = evaniStyleOf(key)
  return s ? { id: s.id, name: s.name } : null
}

// The style's preview picture now, by its SHA-256, read only: an engine checkout's catalogue copy when its bytes are the
// ones its styles.json records, else Evani.App's shipped copy when its bytes are its manifest's. null when neither is sure.
export function previewNowOf(styleId: string, projectRoot: string | null, roots: readonly string[]): string | null {
  if (projectRoot) {
    try {
      const cat = JSON.parse(fs.readFileSync(path.join(projectRoot, ...STYLE_REF_CATALOGUE_JSON.split('/')), 'utf8')) as { styles?: { id?: string; style_ref?: { sha256?: string } }[] }
      const rec = (cat.styles ?? []).find((s) => s.id === styleId)
      if (rec) {
        const want = String(rec.style_ref?.sha256 ?? '').toLowerCase()
        const got = fileSha(path.join(projectRoot, ...STYLE_REF_CATALOGUE_DIR.split('/'), `${styleId}.webp`))
        // A copy older than the style's reset (1.5.211: Evani.App's own engine copy) is not the preview now: the shipped one is.
        if (!(STYLE_PREVIEW_HISTORY[styleId] ?? []).includes(want)) return SHA.test(want) && got === want ? want : null
      }
    } catch {
      // No catalogue here: the shipped copy.
    }
  }
  const dir = shippedDir([...roots])
  if (dir === null) return null
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'style-refs.json'), 'utf8')) as { styles?: Record<string, { sha256?: string }> }
    const want = String(m.styles?.[styleId]?.sha256 ?? '').toLowerCase()
    return SHA.test(want) && fileSha(path.join(dir, `${styleId}.webp`)) === want ? want : null
  } catch {
    return null
  }
}

// A first version's own lock in the block's home: its picture's SHA-256 and, when its record is of this very picture, the
// style picture it was made from. null when the block has no own lock.
export function ownLockOf(homeDir: string | null, block: string): { sha256: string; style_ref: string | null } | null {
  const dir = ownLockFolder(homeDir, block)
  if (dir === null) return null
  for (const name of OWN_PICTURES) {
    const sha = fileSha(path.join(dir, name))
    if (sha === null) continue
    let style: string | null = null
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, OWN_RECORD), 'utf8')) as { reference_sha256?: unknown; style_ref?: { sha256?: unknown } }
      const s = String(r.style_ref?.sha256 ?? '').toLowerCase()
      if (String(r.reference_sha256 ?? '').toLowerCase() === sha && SHA.test(s)) style = s
    } catch {
      style = null
    }
    return { sha256: sha, style_ref: style }
  }
  return null
}

// ---- Own locks read off the main thread (10 Dec 2026) ----
// The board read (index.ts state) asked ownLockOf of every column: a whole-picture read and a SHA-256 each, about 1,200
// blocking file calls a read on the owner's Workshop, read after read (the 30-second freeze of 10 Dec). Now the board's
// blocks are read before it is drawn, with non-blocking calls a few at a time, and a picture's SHA-256 is kept by its
// path, size and times, so a picture that did not change is not read again. The answer is ownLockOf's, block for block.
type ShaSeen = { size: number; mtimeMs: number; ctimeMs: number; sha: string }
const shaSeen = new Map<string, ShaSeen>()
const SHA_SEEN_MAX = 4000
const OWN_LOCKS_AT_ONCE = 8
async function fileShaAsync(file: string): Promise<string | null> {
  let st: fs.Stats
  try {
    st = await fs.promises.stat(file)
  } catch {
    return null
  }
  if (!st.isFile()) return null
  const was = shaSeen.get(file)
  if (was && was.size === st.size && was.mtimeMs === st.mtimeMs && was.ctimeMs === st.ctimeMs) return was.sha
  let b: Buffer
  try {
    b = await fs.promises.readFile(file)
  } catch {
    return null
  }
  const sha = sha256(b)
  if (shaSeen.size >= SHA_SEEN_MAX) shaSeen.delete(shaSeen.keys().next().value as string)
  shaSeen.set(file, { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, sha })
  return sha
}
export async function ownLockOfAsync(homeDir: string | null, block: string, forms: BlockForms): Promise<{ sha256: string; style_ref: string | null } | null> {
  const dir = await ownLockFolderAsync(homeDir, block, forms)
  if (dir === null) return null
  for (const name of OWN_PICTURES) {
    const sha = await fileShaAsync(path.join(dir, name))
    if (sha === null) continue
    let style: string | null = null
    try {
      const r = JSON.parse(await fs.promises.readFile(path.join(dir, OWN_RECORD), 'utf8')) as { reference_sha256?: unknown; style_ref?: { sha256?: unknown } }
      const s = String(r.style_ref?.sha256 ?? '').toLowerCase()
      if (String(r.reference_sha256 ?? '').toLowerCase() === sha && SHA.test(s)) style = s
    } catch {
      style = null
    }
    return { sha256: sha, style_ref: style }
  }
  return null
}
// Every styled block's own lock in one home, for one board read: a few at a time, never a blocking read.
export type OwnLocks = ReadonlyMap<string, { sha256: string; style_ref: string | null } | null>
export async function ownLocksOf(homeDir: string | null, blocks: readonly string[]): Promise<OwnLocks> {
  const out = new Map<string, { sha256: string; style_ref: string | null } | null>()
  if (typeof homeDir !== 'string' || homeDir === '') return out
  const todo = [...new Set(blocks)].filter((b) => styleOfBlock(b) !== null)
  if (todo.length === 0) return out
  // No own-lock folder in this home at all (most projects): no block has one, answered at once.
  if (!fs.existsSync(path.join(homeDir, ...OWN_FOLDER))) {
    for (const b of todo) out.set(b, null)
    return out
  }
  let forms: BlockForms
  try {
    forms = readBlockForms(homeDir)
  } catch {
    return out
  }
  let next = 0
  const lane = async (): Promise<void> => {
    while (next < todo.length) {
      const block = todo[next++]
      try {
        out.set(block, await ownLockOfAsync(homeDir, block, forms))
      } catch {
        // Not set: renew() reads it itself, as before.
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(OWN_LOCKS_AT_ONCE, todo.length) }, lane))
  return out
}

export interface StylePreviews {
  // The column's mark, or null. `lock`: what its online check last locked (the reference's SHA-256), and the block's live
  // record's Evani.app lock; the own lock is read from the block's home.
  renew(o: { block: string; checked: string | null; website: string | null; home: string | null; own_renew?: boolean }): RenewView | null
  // Writes what this read saw, when anything is new (once per state read).
  flush(): void
}

// One per state read: the preview of each style is read once, and the record written once at the end.
// `own`: the own locks ownLocksOf read for this home before the board is drawn (a block it has is not read again here).
export function openStylePreviews(o: { ledgerDir: string; projectRoot: string | null; roots: readonly string[]; now: () => number; own?: { home: string; locks: OwnLocks } }): StylePreviews {
  const file = path.join(o.ledgerDir, STYLE_PREVIEWS_FILE)
  let rec: StylePreviewRecord
  try {
    rec = readStylePreviewRecord(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch {
    rec = emptyStylePreviewRecord()
  }
  let dirty = false
  const now: Record<string, string | null> = {}
  const previewOf = (id: string): string | null => (id in now ? now[id] : (now[id] = previewNowOf(id, o.projectRoot, o.roots)))
  return {
    renew({ block, checked, website, home, own_renew }) {
      const style = styleOfBlock(block)
      if (style === null) return null
      const current = previewOf(style.id)
      const read = o.own !== undefined && o.own.home === home && o.own.locks.has(block)
      const own = read ? (o.own!.locks.get(block) ?? null) : ownLockOf(home, block)
      const at = new Date(o.now()).toISOString()
      // Which lock the column scores against: its own first-version lock when the check locked that picture (or there was
      // no check yet and the block has only that), else Evani.app's.
      const isOwn = own !== null && (checked === null ? website === null : checked === own.sha256)
      const webLock = !isOwn ? (checked ?? website) : null
      const seen = observe(rec, { style: style.id, current, ...(webLock ? { block, website_lock: webLock } : {}), at })
      if (seen.changed) {
        rec = seen.rec
        dirty = true
      }
      const lock = isOwn ? { where: 'own' as const, sha256: own.sha256, style_ref: own.style_ref } : webLock ? { where: 'website' as const, sha256: webLock } : null
      return renewOf({ rec, style: style.id, style_name: style.name, current, block, lock, ...(own_renew === true ? { own_renew: true } : {}) })
    },
    flush() {
      if (!dirty) return
      dirty = false
      try {
        fs.mkdirSync(o.ledgerDir, { recursive: true })
        const tmp = `${file}.${process.pid}.tmp`
        fs.writeFileSync(tmp, `${JSON.stringify(rec, null, 2)}\n`)
        fs.renameSync(tmp, file)
      } catch {
        // Written at the next read that sees something new.
        dirty = true
      }
    }
  }
}
