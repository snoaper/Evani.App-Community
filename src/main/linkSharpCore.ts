// "Sharper picture (up to 1440p)": one setting for the whole Evani.Link on this PC (the owner, 18 Nov 2026: "it should not
// be project specific it is for the entire link"). No Electron (tests/linkSharp.test.mjs).
//
//   - Kept in <data>\evani-link\picture.json ({ on, at, from }), beside Evani.Link's settings.json and the jobs gate.
//   - Before this it was each project's Live setting (LiveSettings.linkSharp, in <data>\live-studio\<project>.json). The
//     first read with no picture.json moves it over once: on if any project had it on, off otherwise. The projects'
//     old values are left as they are and no longer read.
//   - Every place that asks the other PC for pictures (the Live tab's capture and Layout preview, the "Look at it" view)
//     reads linkSharpOn(); the full-screen view keeps Evani.Link's own picture wish (remote_view.stream).

import fs from 'node:fs'
import path from 'node:path'

export interface LinkSharpRecord {
  on: boolean
  at: string // when it was last set (ISO)
  from: 'owner' | 'projects' // the owner's switch, or the one-time move from the projects' Live settings
}

let file: string | null = null
let rec: LinkSharpRecord = { on: false, at: '', from: 'projects' }

// picture.json as read: null when missing or not ours (then it is moved over from the projects).
export function parseLinkSharp(text: string | null): LinkSharpRecord | null {
  if (!text) return null
  try {
    const j = JSON.parse(text)
    if (typeof j?.on !== 'boolean') return null
    return { on: j.on, at: typeof j.at === 'string' ? j.at.slice(0, 40) : '', from: j.from === 'owner' ? 'owner' : 'projects' }
  } catch {
    return null
  }
}

// The one-time move: on if any project's saved Live settings had the sharper picture on.
export function sharpFromProjects(texts: Iterable<string>): boolean {
  for (const t of texts) {
    try {
      if (JSON.parse(t)?.settings?.linkSharp === true) return true
    } catch {
      // a file that isn't a project's Live settings
    }
  }
  return false
}

function write(where: string, r: LinkSharpRecord): void {
  fs.mkdirSync(path.dirname(where), { recursive: true })
  const tmp = `${where}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(r, null, 2))
  fs.renameSync(tmp, where)
}

// Reads picture.json once, or moves the projects' value over (and saves it, so it happens once). liveDir: the Live
// tab's per-project settings folder (<data>\live-studio).
export function initLinkSharp(where: string, liveDir: string): LinkSharpRecord {
  file = where
  let text: string | null = null
  try {
    text = fs.readFileSync(where, 'utf8')
  } catch {}
  const had = parseLinkSharp(text)
  if (had) {
    rec = had
    return { ...rec }
  }
  const texts: string[] = []
  try {
    for (const name of fs.readdirSync(liveDir)) {
      if (!/\.json$/i.test(name)) continue
      try {
        texts.push(fs.readFileSync(path.join(liveDir, name), 'utf8'))
      } catch {}
    }
  } catch {}
  rec = { on: sharpFromProjects(texts), at: new Date().toISOString(), from: 'projects' }
  try {
    write(where, rec)
  } catch {
    // kept in memory; the move runs again next start (same answer)
  }
  return { ...rec }
}

export const linkSharpOn = (): boolean => rec.on === true

// The owner's switch: saved first; an unsaved change still holds until the next start.
export function setLinkSharp(on: boolean): LinkSharpRecord {
  rec = { on: on === true, at: new Date().toISOString(), from: 'owner' }
  if (file) write(file, rec)
  return { ...rec }
}

// Tests only.
export function resetLinkSharpForTests(): void {
  file = null
  rec = { on: false, at: '', from: 'projects' }
}
