// The permission register, wired to the app (ask once: the Evani Bible's REPO-23; the rules are permissionRegisterCore.ts).
//
// Saved in Evani.App's own data folder (<userData>/permissions/register.json), on this computer only: never sent to
// the relay, Evani.commons, the platform server or any report. Claude Code's and Codex's own permission settings are
// never written. Read once at start, saved (atomically) after each change, so a grant outlives a resume, a new helper,
// the helper host's hand-over and an app restart.
//
// Earlier approvals: the first time a project's register is used, the Allow cards still found in its saved chat
// history (chatEngineHistory.ts) and in its open chat are brought in once, marked "imported".

import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { writeFileAtomicSync } from './atomicWriteCore'
import { PermissionRegister, grantViews, importEarlier, siteDefaultAllows, type GrantFacts, type PermissionGrant } from './permissionRegisterCore'
import type { PermissionGrantView, ToolGrantScope } from '../shared/permissionRegister'
import type { CodexRead, VerifiedToolRead } from './permissionRegisterCore'

let fileOverride: string | null | undefined
/**
 * Tests: where the register is saved (null: kept in memory only; undefined: back to the app's own folder). Setting it
 * also switches the register on where there is no real app (below).
 */
export function setRegisterFile(file: string | null | undefined): void {
  fileOverride = file
  loaded = null
}
// The register works in the real app (Electron, or the Rust shell's app shim: both say whether they are packaged) and
// wherever a test sets its file. Node tests that load the chat with Electron's stand-in have no data folder of their
// own (it would be the shared temp folder), so there it keeps nothing unless the test sets a file: one test's Allow
// never answers another test's card, or another run's.
function registerOn(): boolean {
  if (fileOverride !== undefined) return true
  try {
    return typeof (app as { isPackaged?: unknown } | undefined)?.isPackaged === 'boolean'
  } catch {
    return false
  }
}
function theFile(): string | null {
  if (fileOverride !== undefined) return fileOverride
  if (!registerOn()) return null
  try {
    return path.join(app.getPath('userData'), 'permissions', 'register.json')
  } catch {
    return null
  }
}

interface Saved {
  version: 1
  grants: PermissionGrant[]
  imported: string[] // projects whose earlier approvals were brought in already
  given?: string[] // site defaults put in once (permissionRegisterCore.ts SITE_GRANT_DEFAULTS): never again after a revoke
}

let loaded: { register: PermissionRegister; imported: Set<string>; given: Set<string> } | null = null
function state(): { register: PermissionRegister; imported: Set<string>; given: Set<string> } {
  if (loaded) return loaded
  const f = theFile()
  let raw: Partial<Saved> = {}
  try {
    if (f) raw = JSON.parse(fs.readFileSync(f, 'utf8'))
  } catch {
    raw = {}
  }
  const strings = (v: unknown) => new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  loaded = { register: new PermissionRegister(raw.grants ?? []), imported: strings(raw.imported), given: strings(raw.given) }
  return loaded
}

const listeners = new Set<() => void>()
/** Called after every change (index.ts tells the window). */
export function onRegisterChanged(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function save(): boolean {
  const s = state()
  const f = theFile()
  let saved = fileOverride === null
  if (f) {
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true })
      const data: Saved = { version: 1, grants: s.register.entries(), imported: [...s.imported], ...(s.given.size ? { given: [...s.given] } : {}) }
      writeFileAtomicSync(f, JSON.stringify(data, null, 1))
      saved = true
    } catch (e) {
      console.warn(`The permission register couldn't be saved: ${(e as Error).message}`)
    }
  }
  for (const fn of listeners) {
    try {
      fn()
    } catch {
      // A listener's failure never blocks a save.
    }
  }
  return saved
}

/** Brings in a project's earlier Allow cards once (items: the chat's saved and open history). */
export function importEarlierOnce(project: string, projectPath: string, items: () => unknown[]): number {
  if (!registerOn()) return 0
  const s = state()
  if (!project || s.imported.has(project)) return 0
  let added = 0
  try {
    added = importEarlier(s.register, project, projectPath, items(), Date.now())
  } catch (e) {
    console.warn(`Earlier approvals couldn't be read for the register: ${(e as Error).message}`)
  }
  s.imported.add(project)
  save()
  return added
}

/** The grant that lets this step go ahead with no card in this project (marked used), or null: it asks. */
export function grantFor(project: string, f: GrantFacts): PermissionGrant | null {
  if (!registerOn()) return null
  const s = state()
  const g = s.register.find(project, f)
  if (!g) return null
  s.register.used(g.id, Date.now())
  save()
  return g
}

/** Whether a grant covers this step, without marking it used (cards already waiting when a grant is added). */
export function grantCovers(project: string, f: GrantFacts): boolean {
  return registerOn() && !!state().register.find(project, f)
}

/** The owner allowed this step on a card: keep it. Null when the step asks each time (permissionRegisterCore.ts perActionReason). */
export function grantAllowed(project: string, f: GrantFacts): PermissionGrant | null {
  if (!registerOn()) return null
  const s = state()
  const before = s.register.list(project).length
  const g = s.register.add(project, f, 'card', Date.now())
  if (g && s.register.list(project).length > before) save()
  return g
}

export function codexReadAllowed(read: CodexRead, remember = false): boolean {
  if (!registerOn()) return false
  const { register } = state()
  const existing = register.codexRead(read)
  if (existing) {
    if (!remember) {
      register.used(existing.id, Date.now())
      save()
    }
    return true
  }
  if (!remember) return false
  const grant = register.codexRead(read, Date.now())
  if (!grant) return false
  if (save()) return true
  register.revoke(grant.id)
  return false
}

export function toolReadAllowed(read: VerifiedToolRead, scope?: ToolGrantScope): boolean {
  if (!registerOn()) return false
  const { register } = state()
  if (!scope) {
    const existing = register.toolRead(read)
    if (!existing) return false
    register.used(existing.id, Date.now())
    save()
    return true
  }
  const before = register.entries().length
  const grant = register.toolRead(read, { scope, at: Date.now() })
  if (!grant) return false
  if (register.entries().length === before || save()) return true
  register.revoke(grant.id)
  return false
}

export function revokeGrant(id: string): boolean {
  const gone = state().register.revoke(id)
  if (gone && !save() && (gone.match.kind === 'codex-read' || gone.match.kind === 'tool-read')) {
    // Keep the entry visible so another click can retry the failed write.
    const s = state()
    s.register = new PermissionRegister([...s.register.entries(), gone])
    throw new Error('Could not save this change. Try again before restarting.')
  }
  return !!gone
}

export function forgetProjectGrants(project: string): void {
  const s = state()
  const n = s.register.forgetProject(project)
  s.imported.delete(project)
  if (n) save()
}

/** Puts in the site permissions the owner's own word allowed, once (the register view and site checks call it). */
export function ensureSiteDefaults(): void {
  if (!registerOn()) return
  const s = state()
  if (s.register.seedSiteDefaults(s.given, Date.now())) save()
}

/**
 * Is a web page's permission allowed in Evani.App's own web windows (`tool`: `site:microphone`; `site`: the
 * provider)? `use`: a real request (counted on the entry), not a check. Read on every request, so it holds after a
 * restart and stops as soon as it is revoked. With no register (no real app), the owner's defaults answer.
 */
export function siteAllowed(tool: string, site: string, use = true): boolean {
  if (!registerOn()) return siteDefaultAllows(tool, site)
  ensureSiteDefaults()
  const s = state()
  const g = s.register.siteGrant(tool, site)
  if (!g) return false
  if (use) {
    s.register.used(g.id, Date.now())
    save()
  }
  return true
}

export function registerViews(projectName: (id: string) => string | undefined, project?: string): PermissionGrantView[] {
  return grantViews(state().register.list(project), projectName)
}
