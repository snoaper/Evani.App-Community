// The checks both "Open" systems share (the Open buttons under an agent's steps,
// src/main/artifactsCore.ts, and the ready card's file list, src/main/cardFiles.ts):
// where a path really leads, and whether that is still inside the project folder.
// What an agent writes down, or the window sends, is never trusted: links and
// junctions are followed to where they end up, and that must be inside.
// No Electron here; the tests run it against real folders.

import fs from 'node:fs'
import path from 'node:path'

const caseless = process.platform === 'win32' || process.platform === 'darwin'
export const pathKey = (p: string): string => (caseless ? p.toLowerCase() : p)

// Is `full` under `base`? The folder itself counts only with `orSame`.
export function inside(base: string, full: string, orSame = false): boolean {
  const b = pathKey(base)
  const f = pathKey(full)
  return (orSame && f === b) || f.startsWith(b.endsWith(path.sep) ? b : b + path.sep)
}

// Git Bash style /c/foo -> C:/foo (only where that means a drive).
export function fromGitBash(p: string): string {
  if (process.platform !== 'win32') return p
  const m = p.match(/^\/([a-zA-Z])(\/.*)?$/)
  return m ? `${m[1].toUpperCase()}:${m[2] ?? '/'}` : p
}

export type RealPath = { ok: true; real: string; realBase: string } | { ok: false; why: 'missing' | 'outside' }

// Where `full` (already known to be under `base` by its name) really is, links followed,
// and that this is still inside the project.
export async function realInside(base: string, full: string, orSame = false): Promise<RealPath> {
  let real: string
  let realBase: string
  try {
    ;[real, realBase] = await Promise.all([fs.promises.realpath(full), fs.promises.realpath(base)])
  } catch {
    return { ok: false, why: 'missing' }
  }
  if (!inside(realBase, real, orSame)) return { ok: false, why: 'outside' }
  return { ok: true, real, realBase }
}
