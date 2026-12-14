// Disk clean-up's drives (no Electron): which drive each registered folder is on, counted once however many names
// the drive has, and which registered folders are really the same folder.
//
// A drive is known by its identity, not its letter: the volume the file system reports for a folder on it (`dev`:
// the volume serial number on Windows, the device on macOS and Linux). So a second letter for the same drive
// (`subst R: C:\`, a mapped letter) is the same drive ("C: (also R:)"), and on macOS a drive is its mount point (the
// topmost folder that is still on the same device: `/`, `/Volumes/Work`). A folder is known by the drive plus its
// own number on it (`dev:ino`), so one project registered under two spellings, or through a link, is one folder and
// is checked and counted once.
//
// The file system is passed in (VolumeDeps), so the same code is tested with Windows-style and macOS-style paths on
// any machine (tests/diskVolumes.test.mjs). Read-only: a stat of each registered folder and of its drive's top.

import fs from 'node:fs'
import nodePath from 'node:path'
import type { DiskVolume } from '../shared/diskAll'
import type { PathApi } from './diskContainCore'

export interface VolumeDeps {
  path?: PathApi
  // The drive (`dev`) and the folder's own number on it (`ino`); throws when the folder isn't there.
  stat?: (p: string) => { dev: bigint | number | string; ino: bigint | number | string }
  realpath?: (p: string) => string
  // The drive's size and free space, or null when it can't be read.
  space?: (p: string) => { total: number; free: number } | null
}

const realStat = (p: string) => fs.statSync(p, { bigint: true })
// A drive's size and free space (statfs: on Windows it reads the drive the path is on), or null. Also measured before
// and after a clean-up (diskCleanCore.ts, diskToolsCore.ts).
export const realSpace = (p: string): { total: number; free: number } | null => {
  try {
    const s = fs.statfsSync(p)
    return { total: s.bsize * s.blocks, free: s.bsize * s.bavail }
  } catch {
    return null
  }
}

function api(d: VolumeDeps) {
  const P = d.path ?? nodePath
  return {
    P,
    win: P.sep === '\\',
    stat: d.stat ?? realStat,
    realpath: d.realpath ?? ((p: string) => fs.realpathSync.native(p)),
    space: d.space ?? realSpace
  }
}

// A folder's identity: its drive and its number on that drive. Null when it isn't there.
export function folderId(abs: string, d: VolumeDeps = {}): { volume: string; folder: string } | null {
  try {
    const st = api(d).stat(abs)
    return { volume: String(st.dev), folder: `${st.dev}:${st.ino}` }
  } catch {
    return null
  }
}

// The name a drive goes by in a path: its letter or share on Windows ("C:", "\\server\share"); elsewhere its mount
// point, the topmost folder still on the same drive.
export function volumeNameOf(abs: string, d: VolumeDeps = {}): string {
  const { P, win, stat } = api(d)
  const p = P.resolve(abs)
  if (win) {
    const letter = /^([A-Za-z]):/.exec(p)
    if (letter) return `${letter[1].toUpperCase()}:`
    const unc = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)/.exec(p)
    return unc ? `\\\\${unc[1]}\\${unc[2]}` : P.parse(p).root
  }
  let mount = p
  try {
    const dev = String(stat(p).dev)
    for (let i = 0; i < 256; i++) {
      const up = P.dirname(mount)
      if (up === mount || String(stat(up).dev) !== dev) break
      mount = up
    }
  } catch {
    return P.parse(p).root
  }
  return mount
}

export interface FolderOnVolume {
  path: string
  volume: string | null // its drive's identity (null: the folder isn't there)
  sameAs?: string // an earlier folder in the list that is this very folder
}

export interface VolumesLook {
  volumes: DiskVolume[] // each drive once, with every name it was seen under
  folders: FolderOnVolume[] // the folders given, in order
}

// Each drive the folders are on, once, and which folders are the same folder. The first name a drive is known by
// is the one its real path uses (so `C:` for a folder reached as `R:\…`); the others follow as "also".
export function volumesOf(folders: readonly string[], d: VolumeDeps = {}): VolumesLook {
  const { P, win, realpath, space } = api(d)
  const fold = (s: string): string => (win ? s.toUpperCase() : s)
  const byVolume = new Map<string, { names: string[]; tops: string[]; folders: number }>()
  const seen = new Map<string, string>() // folder identity -> the first path with it
  const out: FolderOnVolume[] = []
  for (const raw of folders) {
    const id = folderId(raw, d)
    if (!id) {
      out.push({ path: raw, volume: null })
      continue
    }
    const first = seen.get(id.folder)
    if (first === undefined) seen.set(id.folder, raw)
    out.push({ path: raw, volume: id.volume, ...(first !== undefined ? { sameAs: first } : {}) })
    const v = byVolume.get(id.volume) ?? { names: [], tops: [], folders: 0 }
    byVolume.set(id.volume, v)
    if (first === undefined) v.folders++
    // The name its real location uses first, then the name it was given under.
    const spellings: string[] = []
    try {
      spellings.push(realpath(raw))
    } catch {
      // Unreadable: the name as given.
    }
    spellings.push(raw)
    for (const s of spellings) {
      const name = volumeNameOf(s, d)
      if (name && !v.names.some((n) => fold(n) === fold(name))) {
        v.names.push(name)
        v.tops.push(win ? `${name}${P.sep}` : name)
      }
    }
  }
  const volumes: DiskVolume[] = []
  for (const [id, v] of byVolume) {
    const sp = v.tops.length ? space(v.tops[0]) : null
    const [main, ...also] = v.names
    volumes.push({ id, names: v.names, label: also.length ? `${main} (also ${also.join(', ')})` : (main ?? ''), folders: v.folders, ...(sp ? { total: sp.total, free: sp.free } : {}) })
  }
  volumes.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0))
  return { volumes, folders: out }
}
