// Only evidence requested by main can extend a hold. A UI note (including
// "unlinked") cannot authorize deletion or lift any other protection.
import path from 'node:path'
import type { DiskItem } from '../shared/diskRetention'

export type ReferenceItem = { rel: string; isDir: boolean; mtime?: number }
type ReadReferences = (project: string, root: string, items: ReferenceItem[]) => Promise<readonly { verdict: string }[] | null>
export type ReferenceCheck = (project: string, root: string, items: readonly DiskItem[]) => Promise<Set<string>>
export const LINKED_REASON = 'Evani.Map found a reference from outside this item'

// Bound each query and return ids from the actual list only. A reference is
// conservative evidence even from an older index. Missing evidence is never
// proof of disposal, which still requires the separate ownership and job rules.
export function referenceCheck(read: ReadReferences): ReferenceCheck {
  return async (project, root, items) => {
    const holds = new Set<string>()
    const batch: { id: string; item: ReferenceItem }[] = []
    const flush = async () => {
      if (!batch.length) return
      const results = await read(project, root, batch.map(row => row.item)).catch(() => null)
      if (results?.length === batch.length) {
        for (let i = 0; i < batch.length; i++) if (results[i]?.verdict === 'referenced') holds.add(batch[i].id)
      }
      batch.length = 0
    }
    for (const i of items) {
      if (i.outside || i.listOnly || i.external || i.source === 'work' || i.source === 'copy' || i.source === 'external') continue
      const rel = path.relative(root, i.path).replace(/\\/g, '/')
      if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) continue
      batch.push({ id: i.id, item: { rel, isDir: i.kind === 'dir', ...(i.newest ? { mtime: i.newest } : {}) } })
      if (batch.length === 400) await flush()
    }
    await flush()
    return holds
  }
}

let check: ReferenceCheck | undefined
export function installReferenceCheck(read: ReadReferences): void {
  check = referenceCheck(read)
}
export const projectReferences: ReferenceCheck = async (id, root, items) => check ? check(id, root, items) : new Set()
