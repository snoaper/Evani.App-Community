// The project's Evani.commons register, wired into Evani.App (see TOOL-43; the logic: commonsRegisterCore.ts and
// src/shared/commonsLock.ts): one desk for the Evani.commons tab's view and Not now (commonsCore.ts), the app's own bring-in
// routes recording what they bring in, and the reconcile step a little after a helper's run ends (as fileRegister.ts does).

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { onRunEnded } from './activity'
import { createRegisterDesk, recordUse, type OwnItemRecord, type RegisterDesk } from './commonsRegisterCore'
import type { MyItems } from './commonsMineCore'
import { findProject } from './store'
import type { LockEntry } from '../shared/commonsLock'

let desk: RegisterDesk | null = null
let mineOf: (() => MyItems | null) | null = null

const catalogueFile = () => path.join(app.getPath('userData'), 'commons-global', 'live', 'catalogue.json')
let copy: { mtimeMs: number; size: number; body: unknown; at: number | null } | null = null
function catalogue(): { body: unknown; at: number | null } {
  try {
    const st = fs.statSync(catalogueFile())
    if (!copy || copy.mtimeMs !== st.mtimeMs || copy.size !== st.size) {
      const o = JSON.parse(fs.readFileSync(catalogueFile(), 'utf8'))
      copy = { mtimeMs: st.mtimeMs, size: st.size, body: o?.body, at: typeof o?.checkedAt === 'number' ? o.checkedAt : null }
    }
    return { body: copy.body, at: copy.at }
  } catch {
    return { body: undefined, at: null }
  }
}

export function commonsRegister(mine?: () => MyItems | null): RegisterDesk {
  if (mine) mineOf = mine
  if (desk) return desk
  desk = createRegisterDesk({
    projectDir: (projectId) => findProject(projectId).path,
    catalogueBody: () => catalogue().body,
    catalogueAt: () => catalogue().at,
    myItems: (): OwnItemRecord[] | undefined => {
      const m = mineOf?.()
      if (!m) return undefined
      return m.list(null).items.map((it) => ({ id: it.id, name: it.name, refs: Object.fromEntries(Object.entries(it.refs).map(([s, r]) => [s, { sha256: r.sha256, at: r.at }])) }))
    },
    stateFile: path.join(app.getPath('userData'), 'commons-global', 'register-state.json'),
    now: () => Date.now(),
    log: (line) => console.log(line)
  })
  // A helper may have brought an item in with the engine's own commands: the cheap check, a little after its run ends.
  onRunEnded((projectId) => setTimeout(() => {
    try {
      desk?.reconcile(projectId)
    } catch {
      /* the project is gone */
    }
  }, 30_000).unref?.())
  return desk
}

// A route the app controls brought an item into a project: its entry, now.
export function recordCommonsUse(projectId: string, entry: Partial<LockEntry> & { id: string }): void {
  try {
    recordUse(findProject(projectId).path, entry, new Date().toISOString(), (l) => console.log(l))
  } catch (e) {
    console.log(`[commons-register] couldn't record ${entry.id}: ${(e as Error)?.message ?? e}`)
  }
}
