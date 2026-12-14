// Evani.commons: a block's home (the rule and the owner's words: Bible REPO-43). Copying a block into a game needs no
// column; upgrading one does, and the work runs where the block's code lives. Every block's code (models, materials,
// skies, mixes, scenes and the code mechanics) is in the Evani.Dev engine's catalogue (`catalog/procedural`, DESIGN 2.1).
//
// The Tree is the same from every project and the Workshop is each project's own (the owner, 24 Nov 2026; his words
// are in REPO-43). So a project's Workshop holds only its own columns,
// worked on in its own folder, and a project whose folder does not hold the blocks' code has none; a tree run asked from
// any project runs in the home, so its columns, helpers, engine commands and commits are the home's (the reviewer reads
// the round's commit there).
//
// On 23 Nov 2026 (22:03 UTC) columns 5 to 8 (code) were started by the old tab open in Evani.App's project: their
// helpers worked in Evani.App's folder and column 6's reviewer could not find the round's commit. That stays fixed: block
// work never runs in a folder without the blocks' code.
//
// engineHome(projects) picks the home among this PC's projects: an engine checkout (it has `catalog/procedural`, the same
// test the flow's desk makes), preferring a main checkout (`.git` is a folder) over a linked worktree; of several, the
// project the old shared board's record names (board-owner.json), else the one whose folder or name is "Evani.Dev".
// Several that cannot be told apart, or none: null (a tree run then runs only from a project that holds the code
// itself). Read only; no Electron.

import fs from 'node:fs'
import path from 'node:path'

export interface HomeProject {
  id: string
  name?: string
  dir: string | null
}
export interface HomeFs {
  isDir(p: string): boolean
}
export const HOME_NAME = 'Evani.Dev'

const nodeFs: HomeFs = {
  isDir: (p) => {
    try {
      return fs.statSync(p).isDirectory()
    } catch {
      return false
    }
  }
}

// Is this folder an Evani.Dev engine checkout (the flow's own test, index.ts deskOf)?
export const isEngineCheckout = (dir: string | null, f: HomeFs = nodeFs): boolean => typeof dir === 'string' && dir !== '' && f.isDir(path.join(dir, 'catalog', 'procedural'))

export function engineHome(projects: readonly HomeProject[], o: { owner?: string | null; fs?: HomeFs } = {}): string | null {
  const f = o.fs ?? nodeFs
  const engines = projects.filter((p) => p && typeof p.id === 'string' && p.id !== '' && isEngineCheckout(p.dir, f))
  if (engines.length === 0) return null
  const main = engines.filter((p) => f.isDir(path.join(p.dir as string, '.git')))
  const pool = main.length > 0 ? main : engines
  if (pool.length === 1) return pool[0].id
  const owner = typeof o.owner === 'string' ? pool.find((p) => p.id === o.owner) : undefined
  if (owner) return owner.id
  const named = pool.filter((p) => [path.basename(p.dir as string), p.name ?? ''].some((n) => n.trim().toLowerCase() === HOME_NAME.toLowerCase()))
  return named.length === 1 ? named[0].id : null
}
