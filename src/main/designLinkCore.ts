// The file side of design-system inheritance (src/shared/designLink.ts): what a
// push writes into a subscriber's folder and what Break Design link removes.
// Plain Node (no Electron), so the tests run it on temp folders.
//
// A push writes only two files in the subscriber, both design-system files:
//   .design-sync/config.json   projectId set to the master's claude.ai/design project;
//                              every other field kept as it was (created if missing)
//   .design-sync/evani-link.json  the note about the link (who the master is, when)
// Nothing else in that folder is read or changed. Break Design link removes only
// the note; the config and any design files stay where they are.

import fs from 'node:fs'
import path from 'node:path'
import { configPathFor, linkNote, mergeConfig, notePathFor } from '../shared/designLink'
import { writeFileAtomicSync } from './atomicWriteCore'

// A relative path inside `root`, or an error (never anything outside it).
function inside(root: string, rel: string): string {
  const base = path.resolve(root)
  const full = path.resolve(base, ...rel.split('/'))
  if (full !== base && !full.startsWith(base + path.sep)) throw new Error('That path is outside the project.')
  return full
}

function readOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
}

export interface PushWrite {
  config: string // relative path written
  note: string
  created: boolean // the config didn't exist before
}

export function writePush(
  subscriberRoot: string,
  foundConfig: string | undefined,
  master: { id: string; name: string },
  source: { projectId: string; name?: string },
  at = Date.now()
): PushWrite {
  if (!fs.existsSync(subscriberRoot) || !fs.statSync(subscriberRoot).isDirectory()) throw new Error("Its folder isn't there any more.")
  const configRel = configPathFor(foundConfig)
  const noteRel = notePathFor(configRel)
  const configFile = inside(subscriberRoot, configRel)
  const noteFile = inside(subscriberRoot, noteRel)
  const before = readOrNull(configFile)
  // Worked out before anything is written: an unreadable config stops here.
  const next = mergeConfig(before, source.projectId)
  fs.mkdirSync(path.dirname(configFile), { recursive: true })
  if (before !== next) writeFileAtomicSync(configFile, next)
  writeFileAtomicSync(noteFile, `${JSON.stringify(linkNote(master, source, at), null, 2)}\n`)
  return { config: configRel, note: noteRel, created: before === null }
}

// Break Design link: only the link note goes. Returns whether there was one.
export function removeLinkNote(subscriberRoot: string, foundConfig: string | undefined): boolean {
  const noteRel = notePathFor(configPathFor(foundConfig))
  const file = inside(subscriberRoot, noteRel)
  try {
    fs.rmSync(file)
    return true
  } catch {
    return false
  }
}
