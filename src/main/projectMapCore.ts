// Writing a project's map (src/shared/projectMap.ts) and its reference in
// CLAUDE.md. Plain Node (no Electron), so tests run it against temp folders
// (tests/projectMap.test.mjs). projectMap.ts runs the Claude call that writes the text.

import fs from 'node:fs'
import path from 'node:path'
import { MAP_DIR, MAP_FILE, cleanMap, withMapReference } from '../shared/projectMap'

export const mapPathOf = (root: string): string => path.join(root, MAP_DIR, MAP_FILE)

export function hasProjectMap(root: string): boolean {
  try {
    return fs.statSync(mapPathOf(root)).isFile()
  } catch {
    return false
  }
}

export function readProjectMap(root: string): string | null {
  try {
    return fs.readFileSync(mapPathOf(root), 'utf8')
  } catch {
    return null
  }
}

// Save the map from the run's reply and make sure CLAUDE.md refers to it.
// Throws if the reply isn't a map (nothing is written then).
export function saveProjectMap(root: string, reply: string): { mapPath: string; words: number; claudeMdUpdated: boolean } {
  const map = cleanMap(reply)
  if (!map) throw new Error('The reply wasn’t a project map, so nothing was written.')
  const mapPath = mapPathOf(root)
  fs.mkdirSync(path.dirname(mapPath), { recursive: true })
  fs.writeFileSync(mapPath, map)
  const claudeMd = path.join(root, 'CLAUDE.md')
  let current: string | null = null
  try {
    current = fs.readFileSync(claudeMd, 'utf8')
  } catch {
    // No CLAUDE.md yet: it's made with just the reference.
  }
  const next = withMapReference(current)
  if (next !== null) fs.writeFileSync(claudeMd, next)
  return { mapPath, words: map.split(/\s+/).filter(Boolean).length, claudeMdUpdated: next !== null }
}
