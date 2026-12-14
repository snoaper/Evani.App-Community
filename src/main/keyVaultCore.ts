// The key vault's logic (Settings > Keys; the shared types and name helpers are
// in src/shared/keyVault.ts, the Electron side in keyVault.ts):
//
//   The vault      userData/key-vault/vault.bin: every key (text values and
//                  files) and which projects get which, as one JSON document
//                  encrypted with Electron safeStorage (Windows DPAPI). Nothing
//                  of it is ever written in plain text. No encryption on this
//                  computer: nothing is stored. A vault that can't be decrypted
//                  (another Windows user, another computer) is never overwritten.
//                  Each save is written whole and flushed twice (vault.bin.bak
//                  first, then vault.bin); a load takes the newest whole copy, so
//                  a crash or power cut mid-save never loses a grant (see load).
//   Grants         Per project, which keys it gets. A money/admin key needs an
//                  explicit OK per project; a key marked money/admin after it
//                  was given needs that OK before the project gets it again.
//   Environment    projectEnv: each granted key as an environment variable
//                  (file keys: a copy in a per-project folder outside the
//                  project, and the variable holds its path).
//   Import         Reading a folder of key files: one proposed key per file (or
//                  per NAME=value line), with a name, variable and money/admin
//                  guess; the values stay here, the window only sees the proposals.
//   .env           Writing a project's .env with its text keys, merged into
//                  what's there, after making sure .gitignore keeps it out of git.
//   Redaction      The text forms each key can show up in (secretRedact.ts).
//
// No Electron imports: tests drive it with a stand-in for safeStorage.

import fs from 'node:fs'
import path from 'node:path'
import { keepUnreadableCopy, writeFileAtomicSync } from './atomicWriteCore'
import ignore from 'ignore'
import {
  KEY_LIMITS,
  envVarProblem,
  inferSensitivity,
  maskOf,
  nameFromFile,
  sizeLabel,
  suggestEnvVar,
  uniqueEnvVar,
  type KeyEntryView,
  type KeyImportRow,
  type KeyInput,
  type KeyKind,
  type KeySensitivity,
  type KeyVaultView,
  type SensitivityHints
} from '../shared/keyVault'
import { patternsFor, type SecretPattern } from './secretRedact'

// ---- The stored document ----

export interface StoredKey {
  id: string
  name: string
  kind: KeyKind
  envVar: string
  notes: string
  sensitivity: KeySensitivity
  value?: string // text keys
  data?: string // file keys: the bytes, base64
  fileName?: string
  size: number
  createdAt: number
  updatedAt: number
}

interface Grant {
  at: number
  confirmed?: boolean // you said OK to giving a money/admin key to this project
}

interface VaultData {
  v: 1
  // Which save this is (counts up by one per save; none before 18 Nov 2026). The vault is written twice per save (its
  // copy first, then the file: see save), and a load takes the newest whole copy of the two.
  rev?: number
  entries: StoredKey[]
  grants: Record<string, Record<string, Grant>> // project id -> key id -> grant
}

export interface KeyVaultDeps {
  file: string // the encrypted vault
  canEncrypt(): boolean
  encrypt(text: string): Buffer
  decrypt(data: Buffer): string
  now(): number
  newId(): string
}

const NO_ENCRYPTION = 'This computer can’t encrypt secrets for Evani.App, so the key vault can’t store anything.'
const LOCKED =
  'The key vault couldn’t be opened on this computer (it may have been made under another Windows user or on another computer). Nothing in it was changed.'

const empty = (): VaultData => ({ v: 1, entries: [], grants: {} })

const isKind = (k: unknown): k is KeyKind => k === 'text' || k === 'file'
const isSensitivity = (s: unknown): s is KeySensitivity => s === 'normal' || s === 'money'

function cleanStored(raw: any): StoredKey | null {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !isKind(raw.kind)) return null
  if (raw.kind === 'text' && typeof raw.value !== 'string') return null
  if (raw.kind === 'file' && typeof raw.data !== 'string') return null
  return {
    id: raw.id,
    name: String(raw.name ?? 'Key').slice(0, KEY_LIMITS.nameChars),
    kind: raw.kind,
    envVar: String(raw.envVar ?? ''),
    notes: String(raw.notes ?? '').slice(0, KEY_LIMITS.notesChars),
    sensitivity: isSensitivity(raw.sensitivity) ? raw.sensitivity : 'money',
    ...(raw.kind === 'text' ? { value: raw.value } : { data: raw.data, fileName: String(raw.fileName ?? 'key') }),
    size: Number(raw.size) || 0,
    createdAt: Number(raw.createdAt) || 0,
    updatedAt: Number(raw.updatedAt) || 0
  }
}

function parseVault(text: string): VaultData {
  const raw = JSON.parse(text)
  if (!raw || raw.v !== 1 || !Array.isArray(raw.entries)) throw new Error('not a vault')
  const entries = raw.entries.map(cleanStored).filter((x: StoredKey | null): x is StoredKey => !!x)
  const grants: VaultData['grants'] = {}
  if (raw.grants && typeof raw.grants === 'object') {
    for (const [projectId, g] of Object.entries<any>(raw.grants)) {
      if (!g || typeof g !== 'object') continue
      const clean: Record<string, Grant> = {}
      for (const [keyId, grant] of Object.entries<any>(g)) {
        if (entries.some((e: StoredKey) => e.id === keyId)) clean[keyId] = { at: Number(grant?.at) || 0, ...(grant?.confirmed ? { confirmed: true } : {}) }
      }
      if (Object.keys(clean).length) grants[projectId] = clean
    }
  }
  const rev = Number.isSafeInteger(raw.rev) && raw.rev > 0 ? { rev: raw.rev as number } : {}
  return { v: 1, ...rev, entries, grants }
}

// The vault's second whole copy (written first on every save, the same contents as the file; see save).
export const VAULT_COPY_SUFFIX = '.bak'

// ---- Checking what you typed ----

function cleanName(name: unknown): string {
  const n = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : ''
  if (!n) throw new Error('Give the key a name, like “OpenAI”.')
  if (n.length > KEY_LIMITS.nameChars) throw new Error(`Keep the name to ${KEY_LIMITS.nameChars} characters.`)
  return n
}

function cleanEnvVar(envVar: unknown): string {
  const v = typeof envVar === 'string' ? envVar.trim() : ''
  const problem = envVarProblem(v)
  if (problem) throw new Error(problem)
  return v
}

function cleanNotes(notes: unknown): string {
  const n = typeof notes === 'string' ? notes.trim() : ''
  if (n.length > KEY_LIMITS.notesChars) throw new Error(`Keep the notes to ${KEY_LIMITS.notesChars} characters.`)
  return n
}

function cleanValue(value: unknown): string {
  const v = typeof value === 'string' ? value.trim() : ''
  if (!v) throw new Error('Paste the key’s value.')
  if (v.length > KEY_LIMITS.textValueChars) throw new Error('That value is too long for a key. Add it as a file instead.')
  return v
}

// ---- Text inside key files ----

export function isBinary(buf: Buffer): boolean {
  if (buf.subarray(0, 8000).includes(0)) return true
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf)
    return false
  } catch {
    return true
  }
}

const decode = (buf: Buffer) => buf.toString('utf8').replace(/^﻿/, '')

const unquote = (v: string) => {
  const t = v.trim()
  return t.length >= 2 && ((t[0] === '"' && t.endsWith('"')) || (t[0] === "'" && t.endsWith("'"))) ? t.slice(1, -1) : t
}

const SECRET_FIELD = /(key|secret|token|pass|pwd|private|credential|auth|signature)/i
const isUrl = (v: string) => /^https?:\/\//i.test(v)

function walkJson(v: unknown, visit: (key: string, value: string) => void, key = '', level = 0): void {
  if (level > 20) return
  if (typeof v === 'string') visit(key, v)
  else if (Array.isArray(v)) for (const x of v) walkJson(x, visit, key, level + 1)
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walkJson(x, visit, k, level + 1)
}

// The secret parts of a text key file: the whole of a one-line file, secret-looking
// JSON fields and NAME=value lines, and the lines of any private key in it.
export function textFileSecrets(text: string): string[] {
  const out = new Set<string>()
  const trimmed = text.trim()
  if (trimmed && !/[\r\n]/.test(trimmed)) out.add(trimmed)
  try {
    walkJson(JSON.parse(trimmed), (key, value) => {
      if (SECRET_FIELD.test(key) && !isUrl(value)) out.add(value)
    })
  } catch {
    // Not JSON.
  }
  for (const line of trimmed.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*[=:]\s*(.*?)\s*$/.exec(line)
    if (m && SECRET_FIELD.test(m[1])) {
      const v = unquote(m[2])
      if (!isUrl(v)) out.add(v)
    }
  }
  for (const block of text.matchAll(/-----BEGIN [^-\r\n]+-----([\s\S]*?)-----END [^-\r\n]+-----/g)) {
    for (const line of block[1].split(/\\n|\r?\n/)) {
      const l = line.trim()
      if (l.length >= 16) out.add(l)
    }
  }
  return [...out].filter((v) => v.length >= 8)
}

// Everything to mask for one key (secretRedact.ts).
export function secretPatternsOf(k: StoredKey): SecretPattern[] {
  if (k.kind === 'text') return patternsFor(k.value ?? '')
  const buf = Buffer.from(k.data ?? '', 'base64')
  if (isBinary(buf)) return []
  return textFileSecrets(decode(buf)).flatMap(patternsFor)
}

// What a file's contents say about how sensitive it is (nothing of the value leaves here).
export function fileHints(file: string, buf: Buffer): SensitivityHints {
  const ext = path.extname(file).toLowerCase()
  const hints: SensitivityHints = {}
  if (['.jks', '.keystore', '.p12', '.pfx', '.bks'].includes(ext)) hints.keystore = true
  if (buf.length >= 4 && ((buf[0] === 0xfe && buf[1] === 0xed && buf[2] === 0xfe && buf[3] === 0xed) || (buf[0] === 0xce && buf[1] === 0xce && buf[2] === 0xce && buf[3] === 0xce)))
    hints.keystore = true
  if (isBinary(buf)) return hints
  const text = decode(buf)
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) hints.privateKey = true
  if (/\b(sk|rk)_live_[A-Za-z0-9]/.test(text)) hints.liveKey = true
  try {
    const json = JSON.parse(text)
    if (json && typeof json === 'object' && (json.type === 'service_account' || typeof json.private_key === 'string')) hints.serviceAccount = true
  } catch {
    // Not JSON.
  }
  return hints
}

// ---- The vault ----

export function createKeyVault(d: KeyVaultDeps) {
  let data: VaultData | null = null
  let problem: string | undefined

  // One copy on disk, read and opened: its contents, or that it isn't there or can't be opened.
  type Copy = { data: VaultData } | { missing: true } | { locked: true }
  function readCopy(file: string): Copy {
    let raw: Buffer
    try {
      raw = fs.readFileSync(file)
    } catch {
      return { missing: true }
    }
    try {
      return { data: parseVault(d.decrypt(raw)) }
    } catch {
      return { locked: true }
    }
  }

  // Keys saved on the owner's own click must outlast a crash, a kill or a power cut (key approvals remembered per
  // project, 18 Nov 2026: "I don't want to be having to re-approve these every time"). Every save writes the vault
  // twice, whole and flushed to the disk (atomicWriteCore.ts): its copy first, then the file. A crash at any moment
  // leaves at least one whole copy of the newest save or the one before, never a mix, and a load takes the newest
  // whole one. A copy from before 18 Nov (no `rev`: it held the version before the last save) is never taken over the
  // file: it could bring back a key taken back in that last save.
  function load(): VaultData {
    if (data) return data
    const copyFile = `${d.file}${VAULT_COPY_SUFFIX}`
    const main = readCopyIfThere(d.file)
    const copy = readCopyIfThere(copyFile)
    if ('missing' in main && 'missing' in copy) {
      problem = undefined
      return (data = empty()) // nothing saved yet
    }
    if (!d.canEncrypt()) {
      problem = NO_ENCRYPTION
      throw new Error(problem)
    }
    const fromMain = 'data' in main ? main.data : null
    const fromCopy = 'data' in copy && copy.data.rev ? copy.data : null
    const pick = fromCopy && (!fromMain || (fromCopy.rev ?? 0) > (fromMain.rev ?? 0)) ? fromCopy : fromMain
    if (!pick) {
      // The file is there but can't be opened (another Windows user or computer) and has no newer whole copy: never
      // overwritten, as before.
      if ('locked' in main) {
        problem = LOCKED
        throw new Error(problem)
      }
      // No file, only a copy that can't be used (an older-style copy, or one that can't be opened): it is set aside
      // (never saved over) and the vault starts empty, as it did with no file.
      if (!('missing' in copy)) keepUnreadableCopy(copyFile, d.now())
      problem = undefined
      return (data = empty())
    }
    // The file couldn't be opened but its copy could: the file is set aside (never lost), the copy is used and the
    // next save writes both again.
    if ('locked' in main) keepUnreadableCopy(d.file, d.now())
    problem = undefined
    return (data = pick)
  }

  function readCopyIfThere(file: string): Copy {
    return fs.existsSync(file) ? readCopy(file) : { missing: true }
  }

  function save(next: VaultData): void {
    if (!d.canEncrypt()) throw new Error(NO_ENCRYPTION)
    next.rev = (data?.rev ?? 0) + 1
    const sealed = d.encrypt(JSON.stringify(next))
    // The copy first, then the file, each through a temporary file flushed to the disk and a rename (Windows may hold
    // a file for a moment: the rename is tried again before giving up).
    writeFileAtomicSync(`${d.file}${VAULT_COPY_SUFFIX}`, sealed)
    writeFileAtomicSync(d.file, sealed)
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

  const find = (v: VaultData, id: string): StoredKey => {
    const k = v.entries.find((e) => e.id === id)
    if (!k) throw new Error('That key isn’t in the vault any more.')
    return k
  }

  // The keys a project really gets, in vault order (the first key with a variable name wins).
  function active(v: VaultData, projectId: string): StoredKey[] {
    const g = v.grants[projectId] ?? {}
    const names = new Set<string>()
    const out: StoredKey[] = []
    for (const k of v.entries) {
      const grant = g[k.id]
      if (!grant || (k.sensitivity === 'money' && !grant.confirmed)) continue
      if (envVarProblem(k.envVar) || names.has(k.envVar.toUpperCase())) continue
      names.add(k.envVar.toUpperCase())
      out.push(k)
    }
    return out
  }

  // A project may get only one key per variable name.
  function checkClash(v: VaultData, projectId: string, k: StoredKey, envVar: string): void {
    const g = v.grants[projectId] ?? {}
    const other = v.entries.find((e) => e.id !== k.id && g[e.id] && e.envVar.toUpperCase() === envVar.toUpperCase())
    if (other) throw new Error(`${envVar} is already given to that project by “${other.name}”. Use another variable name for one of them.`)
  }

  function viewOf(v: VaultData, k: StoredKey): KeyEntryView {
    const projects: string[] = []
    const unconfirmed: string[] = []
    for (const [projectId, g] of Object.entries(v.grants)) {
      const grant = g[k.id]
      if (!grant) continue
      if (k.sensitivity === 'money' && !grant.confirmed) unconfirmed.push(projectId)
      else projects.push(projectId)
    }
    return {
      id: k.id,
      name: k.name,
      kind: k.kind,
      envVar: k.envVar,
      notes: k.notes,
      sensitivity: k.sensitivity,
      hint: k.kind === 'text' ? maskOf(k.value ?? '') : `${k.fileName} · ${sizeLabel(k.size)}`,
      ...(k.fileName ? { fileName: k.fileName } : {}),
      size: k.size,
      createdAt: k.createdAt,
      updatedAt: k.updatedAt,
      projects,
      unconfirmed
    }
  }

  function view(): KeyVaultView {
    const available = d.canEncrypt()
    try {
      const v = load()
      return { available, ...(available ? {} : { problem: NO_ENCRYPTION }), entries: v.entries.map((k) => viewOf(v, k)) }
    } catch (e) {
      return { available, problem: problem ?? (e as Error).message, entries: [] }
    }
  }

  function newKey(v: VaultData, fields: Omit<StoredKey, 'id' | 'createdAt' | 'updatedAt'>): StoredKey {
    if (v.entries.length >= KEY_LIMITS.entries) throw new Error(`The vault holds up to ${KEY_LIMITS.entries} keys.`)
    const now = d.now()
    const k: StoredKey = { id: d.newId(), ...fields, createdAt: now, updatedAt: now }
    v.entries.push(k)
    return k
  }

  return {
    view,

    // The forms of every key to mask in what Evani.App shows (empty while locked).
    patterns(): SecretPattern[] {
      try {
        return load().entries.flatMap(secretPatternsOf)
      } catch {
        return []
      }
    },

    addText(input: KeyInput): KeyEntryView {
      return change((v) => {
        const value = cleanValue(input.value)
        const k = newKey(v, {
          name: cleanName(input.name),
          kind: 'text',
          envVar: cleanEnvVar(input.envVar),
          notes: cleanNotes(input.notes),
          sensitivity: isSensitivity(input.sensitivity) ? input.sensitivity : 'normal',
          value,
          size: value.length
        })
        return viewOf(v, k)
      })
    },

    addFile(input: Omit<KeyInput, 'value'> & { fileName: string; bytes: Buffer }): KeyEntryView {
      return change((v) => {
        if (!input.bytes.length) throw new Error(`${input.fileName} is empty.`)
        if (input.bytes.length > KEY_LIMITS.fileBytes) throw new Error(`${input.fileName} is too big for a key (over 1 MB).`)
        const k = newKey(v, {
          name: cleanName(input.name),
          kind: 'file',
          envVar: cleanEnvVar(input.envVar),
          notes: cleanNotes(input.notes),
          sensitivity: isSensitivity(input.sensitivity) ? input.sensitivity : 'normal',
          data: input.bytes.toString('base64'),
          fileName: safeFileName(input.fileName),
          size: input.bytes.length
        })
        return viewOf(v, k)
      })
    },

    edit(id: string, changes: Partial<KeyInput>): KeyEntryView {
      return change((v) => {
        const k = find(v, id)
        if (changes.name !== undefined) k.name = cleanName(changes.name)
        if (changes.envVar !== undefined) {
          const envVar = cleanEnvVar(changes.envVar)
          for (const [projectId, g] of Object.entries(v.grants)) if (g[k.id]) checkClash(v, projectId, k, envVar)
          k.envVar = envVar
        }
        if (changes.notes !== undefined) k.notes = cleanNotes(changes.notes)
        if (changes.sensitivity !== undefined) {
          if (!isSensitivity(changes.sensitivity)) throw new Error('Unknown sensitivity.')
          k.sensitivity = changes.sensitivity
        }
        if (changes.value !== undefined && changes.value !== '') {
          if (k.kind !== 'text') throw new Error('A file key’s contents can’t be typed in. Delete it and add the new file.')
          k.value = cleanValue(changes.value)
          k.size = k.value.length
        }
        k.updatedAt = d.now()
        return viewOf(v, k)
      })
    },

    // Removes the key and every project's grant of it; returns the projects that had it.
    remove(id: string): string[] {
      return change((v) => {
        find(v, id)
        v.entries = v.entries.filter((e) => e.id !== id)
        const had: string[] = []
        for (const [projectId, g] of Object.entries(v.grants)) {
          if (!g[id]) continue
          had.push(projectId)
          delete g[id]
          if (!Object.keys(g).length) delete v.grants[projectId]
        }
        return had
      })
    },

    // The value, only when you click Reveal or Copy. A file key: its text, if it is text.
    reveal(id: string): string {
      const k = find(load(), id)
      if (k.kind === 'text') return k.value ?? ''
      const buf = Buffer.from(k.data ?? '', 'base64')
      if (isBinary(buf)) throw new Error(`${k.fileName} isn’t a text file, so it can’t be shown.`)
      if (buf.length > 100 * 1024) throw new Error(`${k.fileName} is too long to show here.`)
      return decode(buf)
    },

    fileBytes(id: string): { key: StoredKey; bytes: Buffer } {
      const k = find(load(), id)
      return { key: k, bytes: Buffer.from(k.data ?? '', 'base64') }
    },

    // Whether a value is already in the vault (an import skips it).
    holds(value: string | Buffer): string | null {
      const v = load()
      if (typeof value === 'string') return v.entries.find((e) => e.kind === 'text' && e.value === value)?.name ?? null
      const b64 = value.toString('base64')
      return v.entries.find((e) => e.kind === 'file' && e.data === b64)?.name ?? null
    },

    envVarsInUse(): Set<string> {
      try {
        return new Set(load().entries.map((e) => e.envVar.toUpperCase()))
      } catch {
        return new Set()
      }
    },

    // Give a key to a project, or take it away. A money/admin key needs `confirmMoney`.
    grant(projectId: string, id: string, on: boolean, confirmMoney = false): KeyEntryView {
      if (typeof projectId !== 'string' || !projectId) throw new Error('Unknown project.')
      return change((v) => {
        const k = find(v, id)
        if (on) {
          if (k.sensitivity === 'money' && !confirmMoney) throw new Error(`“${k.name}” can spend money or change admin settings, so it needs your OK for each project.`)
          checkClash(v, projectId, k, k.envVar)
          const g = (v.grants[projectId] ??= {})
          g[id] = { at: g[id]?.at ?? d.now(), ...(k.sensitivity === 'money' || g[id]?.confirmed ? { confirmed: true } : {}) }
        } else if (v.grants[projectId]) {
          delete v.grants[projectId][id]
          if (!Object.keys(v.grants[projectId]).length) delete v.grants[projectId]
        }
        return viewOf(v, k)
      })
    },

    // A project left Evani.App: it gets nothing any more.
    forgetProject(projectId: string): void {
      try {
        if (!load().grants[projectId]) return
      } catch {
        return
      }
      change((v) => {
        delete v.grants[projectId]
      })
    },

    // The keys a project gets (names and kinds only), e.g. for the agents' prompt line.
    projectKeys(projectId: string): { name: string; kind: KeyKind; money: boolean }[] {
      try {
        return active(load(), projectId).map((k) => ({ name: k.envVar, kind: k.kind, money: k.sensitivity === 'money' }))
      } catch {
        return []
      }
    },

    // The environment variables a project's sessions and dev servers get. File keys
    // are written with `writeFile` (outside the project) and the variable holds the path.
    projectEnv(projectId: string, writeFile: (key: StoredKey, bytes: Buffer) => string): Record<string, string> {
      let keys: StoredKey[]
      try {
        keys = active(load(), projectId)
      } catch {
        return {}
      }
      const env: Record<string, string> = {}
      for (const k of keys) {
        if (k.kind === 'text') env[k.envVar] = k.value ?? ''
        else {
          try {
            env[k.envVar] = writeFile(k, Buffer.from(k.data ?? '', 'base64'))
          } catch {
            // Couldn't write the copy: that variable is left out.
          }
        }
      }
      return env
    },

    // The text keys a project gets, for its .env file, and the file keys left out of it.
    projectTextKeys(projectId: string): { vars: [string, string][]; skippedFiles: string[] } {
      const keys = active(load(), projectId)
      return {
        vars: keys.filter((k) => k.kind === 'text').map((k) => [k.envVar, k.value ?? ''] as [string, string]),
        skippedFiles: keys.filter((k) => k.kind === 'file').map((k) => k.envVar)
      }
    }
  }
}

export type KeyVault = ReturnType<typeof createKeyVault>

// ---- File keys on disk while sessions run ----

export function safeFileName(name: string): string {
  const base = (String(name).split(/[\\/]/).pop() ?? '').replace(/[<>:"|?*\x00-\x1f]+/g, '_').replace(/^[. ]+|[. ]+$/g, '')
  return (base || 'key').slice(0, 120)
}

// A file key's copy for a project: <root>/<project id>/<key id>/<its file name>.
// Rewritten only when it differs. Returns its path.
export function writeKeyFile(root: string, projectId: string, key: StoredKey, bytes: Buffer): string {
  if (!/^[\w-]{1,100}$/.test(projectId) || !/^[\w-]{1,100}$/.test(key.id)) throw new Error('Bad id.')
  const dir = path.join(root, projectId, key.id)
  const file = path.join(dir, safeFileName(key.fileName ?? 'key'))
  try {
    if (fs.readFileSync(file).equals(bytes)) return file
  } catch {
    // Not written yet.
  }
  fs.mkdirSync(dir, { recursive: true })
  for (const old of fs.readdirSync(dir)) if (old !== path.basename(file)) fs.rmSync(path.join(dir, old), { force: true, recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, bytes)
  fs.renameSync(tmp, file)
  return file
}

// ---- Import ----

const IMPORT_MAX_FILES = 200
const IMPORT_SKIP = /^(desktop\.ini|thumbs\.db|\.ds_store)$/i

export interface ImportSource {
  file: string // absolute path
  rel: string
  part?: string
}

const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/
const LABEL_LINE = /^\s*([A-Za-z][A-Za-z0-9 _.-]{0,40}?)\s*:\s*(\S.*?)\s*$/

// A NAME=value (or "API key: value") line whose value is long enough to be a key.
function envLine(line: string): { name: string; value: string } | null {
  if (/^\s*[A-Za-z][\w+.-]*:\/\//.test(line)) return null // a web address
  const m = ENV_LINE.exec(line) ?? LABEL_LINE.exec(line)
  if (!m || m[1].length > 64) return null
  const value = unquote(m[2])
  return value.length >= 8 && !/\s/.test(value) ? { name: m[1].trim(), value } : null
}

const meaningful = (text: string) =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('//'))

// The keys one file proposes (without variable names made unique yet).
export function classifyImportFile(rel: string, buf: Buffer): Omit<KeyImportRow, 'rowId'>[] {
  const base = { file: rel, size: buf.length }
  const ext = path.extname(rel).toLowerCase()
  if (!buf.length) return [{ ...base, kind: 'file', switchable: false, name: nameFromFile(rel), envVar: '', sensitivity: 'normal', skip: 'The file is empty.' }]
  if (buf.length > KEY_LIMITS.fileBytes)
    return [{ ...base, kind: 'file', switchable: false, name: nameFromFile(rel), envVar: '', sensitivity: 'normal', skip: 'Too big for a key (over 1 MB).' }]
  const hints = fileHints(rel, buf)
  // The file's name without its extension (a .properties file keeps the word: "keystore properties").
  const label = (rel.split('/').pop() ?? rel).replace(/\.([A-Za-z0-9]{1,10})$/, (_m, e: string) => (e.toLowerCase() === 'properties' ? ' properties' : ''))
  const row = (kind: KeyKind, switchable: boolean, part?: string): Omit<KeyImportRow, 'rowId'> => {
    const name = nameFromFile(rel, part)
    const s = inferSensitivity(`${rel} ${part ?? ''}`, hints)
    const envVar = suggestEnvVar(`${label} ${part ?? ''}`, { kind, part, hints })
    return { ...base, ...(part ? { part } : {}), kind, switchable, name, envVar, sensitivity: s.sensitivity, ...(s.why ? { why: s.why } : {}) }
  }
  if (isBinary(buf)) return [row('file', false)]
  const text = decode(buf)
  const lines = meaningful(text)
  let json = false
  try {
    JSON.parse(text)
    json = true
  } catch {
    // Not JSON.
  }
  if (json || ['.json', '.properties', '.jks', '.keystore', '.pem', '.p12', '.pfx', '.xml', '.plist'].includes(ext)) return [row('file', true)]
  if (lines.length === 1) {
    const single = envLine(lines[0])
    return [single ? row('text', true, single.name) : row('text', true)]
  }
  if (lines.length > 1 && lines.length <= 30 && lines.every((l) => envLine(l))) return lines.map((l) => row('text', false, envLine(l)!.name))
  return [row('file', true)]
}

// Read a folder (and one level of folders inside it) for key files.
export function scanImportFolder(folder: string, newId: () => string, taken: Set<string>): { rows: KeyImportRow[]; sources: Map<string, ImportSource> } {
  const rows: KeyImportRow[] = []
  const sources = new Map<string, ImportSource>()
  const files: { file: string; rel: string }[] = []
  const visit = (dir: string, level: number) => {
    let names: fs.Dirent[]
    try {
      names = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of names.sort((a, b) => a.name.localeCompare(b.name))) {
      if (files.length >= IMPORT_MAX_FILES) return
      const full = path.join(dir, e.name)
      if (e.isDirectory() && level < 1 && !e.name.startsWith('.')) visit(full, level + 1)
      else if (e.isFile() && !IMPORT_SKIP.test(e.name)) files.push({ file: full, rel: path.relative(folder, full).split(path.sep).join('/') })
    }
  }
  visit(folder, 0)
  const used = new Set(taken)
  for (const f of files) {
    const skipRow = (size: number, skip: string) =>
      rows.push({ rowId: newId(), file: f.rel, size, kind: 'file', switchable: false, name: nameFromFile(f.rel), envVar: '', sensitivity: 'normal', skip })
    let buf: Buffer
    try {
      const size = fs.statSync(f.file).size
      if (size > KEY_LIMITS.fileBytes) {
        skipRow(size, 'Too big for a key (over 1 MB).')
        continue
      }
      buf = fs.readFileSync(f.file)
    } catch {
      skipRow(0, 'Couldn’t read it.')
      continue
    }
    for (const r of classifyImportFile(f.rel, buf)) {
      const rowId = newId()
      const envVar = r.skip ? '' : uniqueEnvVar(r.envVar, used)
      if (envVar) used.add(envVar.toUpperCase())
      rows.push({ ...r, rowId, envVar })
      if (!r.skip) sources.set(rowId, { file: f.file, rel: f.rel, ...(r.part ? { part: r.part } : {}) })
    }
  }
  return { rows, sources }
}

// The value an import row stands for, read again from its file.
export function importValue(source: ImportSource, kind: KeyKind): { text: string } | { bytes: Buffer } {
  const buf = fs.readFileSync(source.file)
  if (buf.length > KEY_LIMITS.fileBytes) throw new Error('Too big for a key (over 1 MB).')
  if (kind === 'file') return { bytes: buf }
  if (isBinary(buf)) throw new Error('It isn’t text, so it can only go in as a file.')
  const text = decode(buf)
  if (source.part) {
    for (const line of meaningful(text)) {
      const e = envLine(line)
      if (e && e.name === source.part) return { text: e.value }
    }
    throw new Error(`${source.part} isn’t in the file any more.`)
  }
  const lines = meaningful(text)
  if (lines.length === 1) {
    const single = envLine(lines[0])
    return { text: single ? single.value : unquote(lines[0]) }
  }
  return { text: text.trim() }
}

// ---- Moving the originals out of VibeArea ----

const norm = (p: string) => (process.platform === 'linux' ? path.resolve(p) : path.resolve(p).toLowerCase())

export function isInsideFolder(parent: string, child: string): boolean {
  const a = norm(parent)
  const b = norm(child)
  return b === a || b.startsWith(a.endsWith(path.sep) ? a : a + path.sep)
}

function tally(dir: string): { files: number; bytes: number } {
  let files = 0
  let bytes = 0
  for (const name of fs.readdirSync(dir, { recursive: true })) {
    const st = fs.statSync(path.join(dir, String(name)))
    if (st.isFile()) {
      files++
      bytes += st.size
    }
  }
  return { files, bytes }
}

// Move a folder into `destParent` (never overwriting anything). Across drives it's
// copied, checked file for file, and only then removed from where it was.
export function moveFolder(src: string, destParent: string): string {
  if (!fs.statSync(src).isDirectory()) throw new Error('That folder isn’t there any more.')
  if (isInsideFolder(src, destParent)) throw new Error('Pick a place outside the folder itself.')
  const target = path.join(destParent, path.basename(src))
  if (fs.existsSync(target)) throw new Error(`${target} already exists. Pick another place (nothing was moved).`)
  try {
    fs.renameSync(src, target)
    return target
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e
  }
  const before = tally(src)
  fs.cpSync(src, target, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true })
  const after = tally(target)
  if (after.files !== before.files || after.bytes !== before.bytes) throw new Error(`The copy in ${target} doesn’t match, so the original was left where it was.`)
  fs.rmSync(src, { recursive: true })
  return target
}

// ---- .gitignore and .env ----

// Whether a project's .gitignore keeps .env out of git.
export function gitignoreCoversEnv(text: string | null): boolean {
  if (!text) return false
  try {
    return ignore().add(text).ignores('.env')
  } catch {
    return false
  }
}

// The .gitignore with a .env line added.
export function withEnvInGitignore(text: string | null): string {
  const before = text ?? ''
  return `${before}${before && !before.endsWith('\n') ? '\n' : ''}.env\n`
}

// A value as dotenv reads it back exactly.
export function formatEnvValue(value: string): string {
  if (/^[A-Za-z0-9_\-.\/:+=@,~%]*$/.test(value)) return value
  if (!value.includes("'") && !/[\r\n]/.test(value)) return `'${value}'`
  if (!value.includes('"') && !value.includes('\\')) return `"${value.replace(/\r/g, '\\r').replace(/\n/g, '\\n')}"`
  if (!value.includes('`') && !/[\r\n]/.test(value)) return `\`${value}\``
  throw new Error('This value has quotes and line breaks, so it can’t be written to a .env file safely.')
}

// The new .env: each variable's line replaced where it already is, the rest added
// at the end; everything else in the file kept as it was.
export function mergeEnvFile(existing: string | null, vars: [string, string][]): string {
  const wanted = new Map(vars.map(([k, v]) => [k, `${k}=${formatEnvValue(v)}`]))
  const done = new Set<string>()
  const eol = existing?.includes('\r\n') ? '\r\n' : '\n'
  const lines = existing ? existing.split(/\r?\n/) : []
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const out = lines.map((line) => {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=/.exec(line)
    if (!m || !wanted.has(m[1])) return line
    done.add(m[1])
    return wanted.get(m[1])!
  })
  const added = [...wanted].filter(([k]) => !done.has(k)).map(([, line]) => line)
  if (added.length) out.push(...(out.length ? [''] : []), '# Keys from Evani.App’s key vault (Settings > Keys)', ...added)
  return out.join(eol) + eol
}
