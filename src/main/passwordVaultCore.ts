// The password vault's logic (Settings > Passwords; the shared types and
// origin rules are in src/shared/passwords.ts, the Electron side in
// passwordVault.ts):
//
//   The vault      userData/password-vault/vault.bin: every saved login (site,
//                  username, password, note), the sites you said "Never" to and
//                  whether the Browser tab offers to save logins, as one JSON
//                  document encrypted with Electron safeStorage (Windows DPAPI).
//                  Nothing of it is written in plain text, usernames included.
//                  No encryption on this computer: nothing is stored. A vault
//                  that can't be decrypted is never overwritten.
//   Agents         agentList gives site and username only; addFromAgent adds a
//                  new login and never overwrites one. Nothing here hands a
//                  password to an agent: reveal is for your window only.
//   Redaction      Every saved password is masked wherever Evani.App shows or
//                  records text (secretRedact.ts).
//
// No Electron imports: tests drive it with a stand-in for safeStorage.

import fs from 'node:fs'
import path from 'node:path'
import {
  PASSWORD_LIMITS,
  originOf,
  type PasswordAddedBy,
  type PasswordEntryView,
  type PasswordInput,
  type PasswordVaultView
} from '../shared/passwords'
import { patternsFor, type SecretPattern } from './secretRedact'

export interface StoredLogin {
  id: string
  origin: string
  username: string
  password: string
  note: string
  addedBy: PasswordAddedBy
  projectName?: string
  createdAt: number
  updatedAt: number
}

interface VaultData {
  v: 1
  entries: StoredLogin[]
  never: string[]
  offerToSave: boolean
}

export interface PasswordVaultDeps {
  file: string
  canEncrypt(): boolean
  encrypt(text: string): Buffer
  decrypt(data: Buffer): string
  now(): number
  newId(): string
}

export const PASSWORD_MASK = '••••••••'

const NO_ENCRYPTION = 'This computer can’t encrypt secrets for Evani.App, so passwords can’t be saved.'
const LOCKED =
  'The saved passwords couldn’t be opened on this computer (they may have been saved under another Windows user or on another computer). Nothing was changed.'

const empty = (): VaultData => ({ v: 1, entries: [], never: [], offerToSave: true })

function cleanStored(raw: any): StoredLogin | null {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || typeof raw.password !== 'string') return null
  const origin = originOf(raw.origin)
  if (!origin) return null
  return {
    id: raw.id,
    origin,
    username: String(raw.username ?? '').slice(0, PASSWORD_LIMITS.usernameChars),
    password: raw.password,
    note: String(raw.note ?? '').slice(0, PASSWORD_LIMITS.noteChars),
    addedBy: raw.addedBy === 'agent' ? 'agent' : 'you',
    ...(typeof raw.projectName === 'string' && raw.projectName ? { projectName: raw.projectName.slice(0, 200) } : {}),
    createdAt: Number(raw.createdAt) || 0,
    updatedAt: Number(raw.updatedAt) || 0
  }
}

function parseVault(text: string): VaultData {
  const raw = JSON.parse(text)
  if (!raw || raw.v !== 1 || !Array.isArray(raw.entries)) throw new Error('not a vault')
  return {
    v: 1,
    entries: raw.entries.map(cleanStored).filter((x: StoredLogin | null): x is StoredLogin => !!x),
    never: Array.isArray(raw.never) ? raw.never.map(originOf).filter((x: string | null): x is string => !!x) : [],
    offerToSave: raw.offerToSave !== false
  }
}

// ---- Checking what was typed ----

function cleanSite(site: unknown): string {
  const origin = originOf(site)
  if (!origin) throw new Error('Give the website’s address, like “https://example.com”.')
  return origin
}

function cleanUsername(username: unknown): string {
  const u = typeof username === 'string' ? username.trim() : ''
  if (u.length > PASSWORD_LIMITS.usernameChars) throw new Error(`Keep the username to ${PASSWORD_LIMITS.usernameChars} characters.`)
  return u
}

function cleanPassword(password: unknown): string {
  // Kept exactly as typed (spaces can be part of a password).
  const p = typeof password === 'string' ? password : ''
  if (!p) throw new Error('Type the password.')
  if (p.length > PASSWORD_LIMITS.passwordChars) throw new Error('That password is too long.')
  return p
}

function cleanNote(note: unknown): string {
  const n = typeof note === 'string' ? note.trim() : ''
  if (n.length > PASSWORD_LIMITS.noteChars) throw new Error(`Keep the note to ${PASSWORD_LIMITS.noteChars} characters.`)
  return n
}

export type OfferDecision =
  | { kind: 'offer'; origin: string; username: string; update: boolean }
  | { kind: 'skip'; reason: 'off' | 'never' | 'same' | 'invalid' | 'unavailable' }

// ---- The vault ----

export function createPasswordVault(d: PasswordVaultDeps) {
  let data: VaultData | null = null
  let problem: string | undefined

  function load(): VaultData {
    if (data) return data
    let raw: Buffer
    try {
      raw = fs.readFileSync(d.file)
    } catch {
      problem = undefined
      return (data = empty()) // nothing saved yet
    }
    if (!d.canEncrypt()) {
      problem = NO_ENCRYPTION
      throw new Error(problem)
    }
    try {
      data = parseVault(d.decrypt(raw))
      problem = undefined
      return data
    } catch {
      problem = LOCKED
      throw new Error(problem)
    }
  }

  function save(next: VaultData): void {
    if (!d.canEncrypt()) throw new Error(NO_ENCRYPTION)
    const sealed = d.encrypt(JSON.stringify(next))
    fs.mkdirSync(path.dirname(d.file), { recursive: true })
    const tmp = `${d.file}.tmp`
    fs.writeFileSync(tmp, sealed)
    if (fs.existsSync(d.file)) fs.copyFileSync(d.file, `${d.file}.bak`) // the previous version, still encrypted
    fs.renameSync(tmp, d.file)
    data = next
  }

  // Change the vault and save it (all or nothing: a failed save keeps the old one in memory).
  function change<T>(fn: (v: VaultData) => T): T {
    const before = load()
    const next: VaultData = JSON.parse(JSON.stringify(before))
    const result = fn(next)
    save(next)
    return result
  }

  const find = (v: VaultData, id: string): StoredLogin => {
    const e = v.entries.find((x) => x.id === id)
    if (!e) throw new Error('That login isn’t saved any more.')
    return e
  }

  const match = (v: VaultData, origin: string, username: string): StoredLogin | undefined =>
    v.entries.find((e) => e.origin === origin && e.username === username)

  function insert(v: VaultData, input: PasswordInput, by: PasswordAddedBy, projectName?: string): StoredLogin {
    if (v.entries.length >= PASSWORD_LIMITS.entries) throw new Error('There are too many saved logins. Delete some first.')
    const t = d.now()
    const entry: StoredLogin = {
      id: d.newId(),
      origin: cleanSite(input.site),
      username: cleanUsername(input.username),
      password: cleanPassword(input.password),
      note: cleanNote(input.note),
      addedBy: by,
      ...(projectName ? { projectName: projectName.slice(0, 200) } : {}),
      createdAt: t,
      updatedAt: t
    }
    if (match(v, entry.origin, entry.username)) throw new Error('A login for that site and username is saved already.')
    v.entries.push(entry)
    return entry
  }

  const viewOf = (e: StoredLogin): PasswordEntryView => ({
    id: e.id,
    origin: e.origin,
    username: e.username,
    note: e.note,
    addedBy: e.addedBy,
    ...(e.projectName ? { projectName: e.projectName } : {}),
    createdAt: e.createdAt,
    updatedAt: e.updatedAt
  })

  return {
    // What the window shows: never a password.
    view(): PasswordVaultView {
      try {
        const v = load()
        return {
          available: d.canEncrypt(),
          ...(d.canEncrypt() ? {} : { problem: NO_ENCRYPTION }),
          entries: [...v.entries].sort((a, b) => a.origin.localeCompare(b.origin) || a.username.localeCompare(b.username)).map(viewOf),
          neverSites: [...v.never].sort(),
          offerToSave: v.offerToSave
        }
      } catch {
        return { available: false, problem: problem ?? LOCKED, entries: [], neverSites: [], offerToSave: false }
      }
    },

    add(input: PasswordInput): PasswordEntryView {
      return viewOf(change((v) => insert(v, input ?? ({} as PasswordInput), 'you')))
    },

    edit(id: string, changes: Partial<PasswordInput>): PasswordEntryView {
      return viewOf(
        change((v) => {
          const e = find(v, id)
          const origin = changes.site === undefined ? e.origin : cleanSite(changes.site)
          const username = changes.username === undefined ? e.username : cleanUsername(changes.username)
          const other = match(v, origin, username)
          if (other && other.id !== e.id) throw new Error('A login for that site and username is saved already.')
          e.origin = origin
          e.username = username
          if (changes.password !== undefined && changes.password !== '') e.password = cleanPassword(changes.password)
          if (changes.note !== undefined) e.note = cleanNote(changes.note)
          e.updatedAt = d.now()
          return e
        })
      )
    },

    remove(id: string): void {
      change((v) => {
        find(v, id)
        v.entries = v.entries.filter((e) => e.id !== id)
      })
    },

    // For your window's Reveal only. Never called for an agent.
    reveal(id: string): string {
      return find(load(), id).password
    },

    // ---- For agents: site and username, never a password ----

    agentList(filter?: string): { site: string; username: string; addedBy: PasswordAddedBy }[] {
      const v = load()
      const want = typeof filter === 'string' && filter.trim() ? filter.trim().toLowerCase() : ''
      const wantOrigin = want ? originOf(want) : null
      return v.entries
        .filter((e) => !want || e.origin === wantOrigin || e.origin.includes(want))
        .sort((a, b) => a.origin.localeCompare(b.origin) || a.username.localeCompare(b.username))
        .map((e) => ({ site: e.origin, username: e.username, addedBy: e.addedBy }))
    },

    // A new login from an agent. It can't overwrite or change one that's saved.
    addFromAgent(input: PasswordInput, projectName: string): { site: string; username: string } {
      const e = change((v) => insert(v, input ?? ({} as PasswordInput), 'agent', projectName))
      return { site: e.origin, username: e.username }
    },

    // ---- The Browser tab's save offer ----

    offerDecision(input: { origin: string; username: string; password: string }): OfferDecision {
      const origin = originOf(input?.origin)
      const password = typeof input?.password === 'string' ? input.password : ''
      const username = typeof input?.username === 'string' ? input.username.trim() : ''
      if (!origin || !password || password.length > PASSWORD_LIMITS.passwordChars || username.length > PASSWORD_LIMITS.usernameChars)
        return { kind: 'skip', reason: 'invalid' }
      let v: VaultData
      try {
        v = load()
      } catch {
        return { kind: 'skip', reason: 'unavailable' }
      }
      if (!d.canEncrypt()) return { kind: 'skip', reason: 'unavailable' }
      if (!v.offerToSave) return { kind: 'skip', reason: 'off' }
      if (v.never.includes(origin)) return { kind: 'skip', reason: 'never' }
      const existing = match(v, origin, username)
      if (existing && existing.password === password) return { kind: 'skip', reason: 'same' }
      return { kind: 'offer', origin, username, update: !!existing }
    },

    // You clicked Save on the offer: a new login, or the new password for one that's saved.
    saveFromBrowser(input: { origin: string; username: string; password: string }): PasswordEntryView {
      return viewOf(
        change((v) => {
          const origin = cleanSite(input.origin)
          const username = cleanUsername(input.username)
          const existing = match(v, origin, username)
          if (existing) {
            existing.password = cleanPassword(input.password)
            existing.updatedAt = d.now()
            return existing
          }
          return insert(v, { site: origin, username, password: input.password }, 'you')
        })
      )
    },

    never(site: string): void {
      change((v) => {
        const origin = cleanSite(site)
        if (!v.never.includes(origin)) v.never.push(origin)
      })
    },

    allowSite(site: string): void {
      change((v) => {
        const origin = cleanSite(site)
        v.never = v.never.filter((o) => o !== origin)
      })
    },

    setOfferToSave(on: boolean): void {
      change((v) => {
        v.offerToSave = !!on
      })
    },

    // What to mask everywhere (secretRedact.ts). Passwords under 8 characters
    // are too short to mask safely (they'd hide ordinary words).
    patterns(): SecretPattern[] {
      return load().entries.flatMap((e) => patternsFor(e.password).map((p) => ({ ...p, mask: PASSWORD_MASK })))
    },

    count(): number {
      return load().entries.length
    }
  }
}

export type PasswordVault = ReturnType<typeof createPasswordVault>
