// Evani.Map's notes beside Disk Clean Up's list (docs/evani-map.md, "Disk Clean Up: advice only"). The project's own
// Disk tab asks for them after it has its list; they travel on a line of their own (evaniMap:diskNotes) and are laid
// over the rows by the window. They are never written into a check's list: a `DiskItem` has no field for one, so no
// rule, tick, hold or removal of Disk Clean Up can read a note, in either removal route (the owner's tick and confirm;
// "Remove what can go by itself"). tests/evaniMapDisk.test.mjs holds that, and runs both routes with and without the map.
//
// Only what is inside the project folder gets a note: the map knows nothing of a working copy elsewhere, Evani.App's
// work folder or External Project Files, and says nothing about them. Electron-free.

import path from 'node:path'
import type { MapCleanupNote, MapDiskNotes } from '../shared/evaniMap'
import type { DiskItem, DiskScan } from '../shared/diskRetention'
import type { CleanupItem } from './evaniMapCleanupCore'

/** At most this many rows of one list are asked about (the map process takes no more in one request). */
export const MAP_DISK_MAX_ITEMS = 2000

/** The rows of a list the map can speak about, with each one's place in the project. Reads the list, changes nothing. */
export function mapItemsOf(scan: Pick<DiskScan, 'root' | 'items'>): { id: string; item: CleanupItem }[] {
  const out: { id: string; item: CleanupItem }[] = []
  for (const i of scan.items as readonly DiskItem[]) {
    if (out.length >= MAP_DISK_MAX_ITEMS) break
    if (i.outside || i.external || i.source === 'copy' || i.source === 'work' || i.source === 'external') continue
    const rel = path.relative(scan.root, i.path).replace(/\\/g, '/')
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
    out.push({ id: i.id, item: { rel, isDir: i.kind === 'dir', ...(i.newest ? { mtime: i.newest } : {}) } })
  }
  return out
}

export interface MapDiskNotesDeps {
  /** The project's list as Disk Clean Up holds it now (read only); null: no check yet. */
  scanOf: (projectId: string) => DiskScan | null
  /** The map's note per item, in order (evaniMapDeskCore.ts notes); null: the map cannot be asked. */
  notes: (projectId: string, items: CleanupItem[]) => Promise<MapCleanupNote[] | null>
}
export interface MapDiskNotesDesk {
  /** The notes for the list on show, by item id. Null: no list, nothing in it the map can speak about, or no map. */
  get(projectId: string): Promise<MapDiskNotes | null>
  /** The map read the project again: its notes are asked for anew next time. */
  forget(projectId: string): void
}

export function createMapDiskNotes(d: MapDiskNotesDeps): MapDiskNotesDesk {
  const kept = new Map<string, MapDiskNotes>()
  const asking = new Map<string, { scanId: string; run: Promise<MapDiskNotes | null> }>()
  return {
    get(projectId) {
      const scan = d.scanOf(projectId)
      if (!scan) return Promise.resolve(null)
      const had = kept.get(projectId)
      if (had?.scanId === scan.id) return Promise.resolve(had)
      const going = asking.get(projectId)
      if (going?.scanId === scan.id) return going.run
      const rows = mapItemsOf(scan)
      if (!rows.length) return Promise.resolve(null)
      const run = d
        .notes(projectId, rows.map((r) => r.item))
        .then((notes): MapDiskNotes | null => {
          if (!notes) return null
          const byId: Record<string, MapCleanupNote> = {}
          rows.forEach((r, n) => {
            if (notes[n]) byId[r.id] = notes[n]
          })
          const out: MapDiskNotes = { scanId: scan.id, notes: byId }
          kept.set(projectId, out)
          return out
        })
        .catch(() => null)
        .finally(() => {
          if (asking.get(projectId)?.run === run) asking.delete(projectId)
        })
      asking.set(projectId, { scanId: scan.id, run })
      return run
    },
    forget(projectId) {
      kept.delete(projectId)
    }
  }
}
