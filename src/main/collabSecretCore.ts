// Evani.Collaborate: a password, key or token that someone put in the shared folder is checked with the owner the
// FIRST time only (TOOL-25; the owner, 2026-11-04: "first time check only"). Reading an ordinary shared file stays
// promptless (TOOL-22); this only looks at what collab_read_file is about to hand an agent.
//
//   findSecret     is this file a secret? By its name (.env, credentials.json, *.pem, id_rsa ...: the same list as
//                  collabReadCore.ts secretLooking) or by what is in it (a private key block, a well-known key shape, or
//                  "password: value" / "token = value" with a real-looking value). Says what kind, never the value.
//   secretKey      who a secret is: a salted hash of the file's name and its content. A changed value is a new secret.
//   createSecretGate  check(): an allowed secret goes through; a new one raises ONE card (the key_get card's pattern,
//                  keyVaultAgentCore.ts: Allow / Not now, only the owner's own click counts), and an allow is remembered
//                  for this project, so later uses by any agent don't ask. Not now, a timeout or an answer not made by the
//                  owner's own click: nothing is returned. Two reads of the same new secret at once share one card.
//   createSecretStore  the remembered allows, one small file (hashes and names, never a value).
//
// Pure of Electron; the disk only through the store's path. A value is never logged, kept, shown or put on a card.
// Tests: tests/collabSecretFirstUse.test.mjs.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { secretLooking } from './collabReadCore'
import { oneLine } from '../shared/keyFolderKeys'

// ---- What counts as a secret ----

export interface SecretFinding {
  by: 'name' | 'value'
  what: string // plain words after "a" / "an": "private key", "password", ...
}

const MAX_SCAN = 1024 * 1024 // only the first megabyte of a file is looked at
const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|cs|cpp|c|h|swift|php|lua|sh|ps1)$/i
const NEVER_A_VALUE = /^(string|number|boolean|object|any|null|nil|none|true|false|undefined|required|optional|hidden|secret|password|token|changeme|todo|tbd)$/i
const PLACEHOLDER = /^(<.*>|\$\{?[\w.]+\}?|%[\w.]+%|\{\{.*\}\}|your[-_ ]?.*|example.*|sample.*|xxx+|\*+|•+|\.{3,}|-+|_+)$/i

// Shapes of well-known secrets: matched anywhere in the text.
const SHAPES: readonly { re: RegExp; what: string }[] = [
  { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/, what: 'private key' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{30,}/, what: 'token' },
  { re: /\bgh[pousr]_[A-Za-z0-9]{30,}/, what: 'token' },
  { re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/, what: 'token' },
  { re: /\b(?:sk|rk)-(?:ant-|live-|proj-|test-)?[A-Za-z0-9_-]{20,}/, what: 'key' },
  { re: /\bAKIA[0-9A-Z]{16}\b/, what: 'key' },
  { re: /\bAIza[0-9A-Za-z_-]{35}\b/, what: 'key' },
  { re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, what: 'token' }
]

// "password: hunter2", "API_KEY=abc123...", '"client_secret": "..."'. The value is judged here and never kept.
const ASSIGNMENT =
  /(?:^|[^A-Za-z0-9])[A-Za-z0-9_.-]*(pass(?:word|wd|phrase)|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key|bearer)[A-Za-z0-9_.-]*["']?[ \t]*[:=][ \t]*["']?([^\s"',;]{6,})/gi

function assignedSecret(text: string, code: boolean): string | null {
  for (const m of text.matchAll(ASSIGNMENT)) {
    const value = m[2]
    if (NEVER_A_VALUE.test(value) || PLACEHOLDER.test(value)) continue
    if (/[(){}[\]<>]/.test(value)) continue // code, not a value
    if (code && !/\d/.test(value)) continue // in code a bare word is usually a name
    if (/^(?:[A-Za-z_]+\.)+[A-Za-z_]+$/.test(value)) continue // req.body.token
    const key = m[1].toLowerCase()
    return /^pass|^pwd/.test(key) ? 'password' : /token|bearer/.test(key) ? 'token' : 'key'
  }
  return null
}

/** Is this shared file a secret? `text` is its content when it is text. Says what kind; never the value. */
export function findSecret(rel: string, text?: string): SecretFinding | null {
  if (secretLooking(rel)) return { by: 'name', what: /(^|[\\/])(credentials|secrets?)\./i.test(rel) || /\.env/i.test(rel) ? 'password or key file' : 'key file' }
  if (typeof text !== 'string' || !text) return null
  const body = text.length > MAX_SCAN ? text.slice(0, MAX_SCAN) : text
  for (const s of SHAPES) if (s.re.test(body)) return { by: 'value', what: s.what }
  const what = assignedSecret(body, CODE_EXT.test(rel))
  return what ? { by: 'value', what } : null
}

// ---- Who a secret is, and what the owner already allowed ----

export interface SecretStore {
  /** The key for a file's secret in this store (salted, so a stored key tells nothing about the content). */
  keyOf(rel: string, content: string | Uint8Array): string
  has(projectId: string, key: string): boolean
  add(projectId: string, key: string, rel: string): void
}

const safeId = (id: string) => String(id).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'project'

/** The remembered allows in <dir>/<project>.json, with the install's salt in <dir>/salt.txt. Hashes and file names only. */
export function createSecretStore(dir: string, now: () => number = Date.now): SecretStore {
  let salt = ''
  const saltOf = (): string => {
    if (salt) return salt
    const f = path.join(dir, 'salt.txt')
    try {
      salt = fs.readFileSync(f, 'utf8').trim()
    } catch {
      /* first use */
    }
    if (!salt) {
      salt = crypto.randomBytes(24).toString('hex')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(f, salt, { mode: 0o600 })
    }
    return salt
  }
  const fileOf = (projectId: string) => path.join(dir, `${safeId(projectId)}.json`)
  const read = (projectId: string): Record<string, { path: string; at: number }> => {
    try {
      const v = JSON.parse(fs.readFileSync(fileOf(projectId), 'utf8'))
      return v && typeof v === 'object' && v.allowed && typeof v.allowed === 'object' ? v.allowed : {}
    } catch {
      return {}
    }
  }
  return {
    keyOf(rel, content) {
      const h = crypto.createHmac('sha256', saltOf())
      h.update(rel.toLowerCase()).update('\0').update(content)
      return h.digest('hex')
    },
    has: (projectId, key) => Object.prototype.hasOwnProperty.call(read(projectId), key),
    add(projectId, key, rel) {
      const allowed = read(projectId)
      allowed[key] = { path: rel.slice(0, 240), at: now() }
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(fileOf(projectId), JSON.stringify({ v: 1, allowed }, null, 1), { mode: 0o600 })
    }
  }
}

// ---- The card, in plain words (ASK-03): names only, never a value ----

export const SECRET_ALLOW = 'Allow for this project'
export const SECRET_NOT_NOW = 'Not now'
export const SECRET_DECLINED = 'The user declined: they chose “Not now”, so the password, key or token in that shared file was not handed over. Carry on without it, or tell them in one line what you need it for.'
export const SECRET_NOT_BY_USER = 'Only the user’s own click can allow a password, key or token from a shared folder, and this answer was made for them, so it was not handed over. Carry on without it.'
export const SECRET_TIMED_OUT = 'The user didn’t answer the card in time, so the password, key or token in that shared file was not handed over. Carry on without it; ask again later if you still need it.'
export const SECRET_NO_CARD = 'Evani.App can’t show the user a card right now, so the password, key or token in that shared file was not handed over. Try again later.'
export const SECRET_CARD_TIMEOUT_MS = 10 * 60_000

export interface SecretCard {
  label: string
  detail: string
  raw: string // the card's closed Details
  allowLabel: string
  declineLabel: string
}

export function secretCardOf(f: SecretFinding, rel: string, projectName: string, askerName: string, mask: (t: string) => string = (t) => t): SecretCard {
  const who = projectName || 'this project'
  const asker = askerName || 'An agent'
  const file = mask(oneLine(rel)) || 'a file'
  const kind = `a ${f.what}`
  return {
    label: `Let ${who} use ${kind} from the shared folder?`,
    detail:
      `${asker} opened “${file}” in the shared Collaborate folder. It holds ${kind} that someone put there. ` +
      `“${SECRET_ALLOW}” lets agents in ${who} use it from now on without asking again. “${SECRET_NOT_NOW}” changes nothing and the agent doesn’t get it.`,
    raw: [`File: ${file}`, `Holds: ${kind}`, 'Where: shared Collaborate folder', `Project: ${who}`, `Asked by: ${asker}`].join('\n'),
    allowLabel: SECRET_ALLOW,
    declineLabel: SECRET_NOT_NOW
  }
}

// ---- The gate ----

export interface SecretGateDeps {
  store: SecretStore
  projectName(projectId: string): string
  // The owner's card. Resolves with whether it was allowed and who answered.
  ask(projectId: string, caller: string, card: SecretCard, signal: AbortSignal): Promise<{ allowed: boolean; by: 'user' | 'app' }>
  mask?(text: string): string
  timeoutMs?: number
}

export type SecretVerdict = { ok: true } | { ok: false; why: string }

export function createSecretGate(d: SecretGateDeps) {
  const pending = new Map<string, Promise<SecretVerdict>>()

  async function ask(projectId: string, key: string, f: SecretFinding, rel: string, asker: string, caller: string): Promise<SecretVerdict> {
    const card = secretCardOf(f, rel, d.projectName(projectId), asker, d.mask)
    const stop = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      stop.abort()
    }, d.timeoutMs ?? SECRET_CARD_TIMEOUT_MS)
    let answer: { allowed: boolean; by: 'user' | 'app' }
    try {
      // The deadline ends the wait even if the card ignores the signal.
      const deadline = new Promise<never>((_, no) => stop.signal.addEventListener('abort', () => no(new Error('timed out')), { once: true }))
      deadline.catch(() => {})
      answer = await Promise.race([d.ask(projectId, caller, card, stop.signal), deadline])
    } catch {
      return { ok: false, why: timedOut ? SECRET_TIMED_OUT : SECRET_NO_CARD }
    } finally {
      clearTimeout(timer)
    }
    if (timedOut) return { ok: false, why: SECRET_TIMED_OUT }
    if (!answer.allowed) return { ok: false, why: answer.by === 'user' ? SECRET_DECLINED : SECRET_NOT_BY_USER }
    if (answer.by !== 'user') return { ok: false, why: SECRET_NOT_BY_USER }
    try {
      d.store.add(projectId, key, rel)
    } catch {
      return { ok: false, why: 'The answer couldn’t be saved, so the password, key or token was not handed over. Try again later.' }
    }
    return { ok: true }
  }

  return {
    /**
     * May an agent have this shared file? `content`: its text or bytes (for the secret's identity). Not a secret: yes at
     * once, no card (TOOL-22). An allowed secret: yes. A new one: one card to the owner, and an allow is remembered.
     */
    async check(projectId: string, rel: string, content: string | Uint8Array, text: string | undefined, asker: string, caller: string): Promise<SecretVerdict> {
      const found = findSecret(rel, text)
      if (!found) return { ok: true }
      const key = d.store.keyOf(rel, content)
      if (d.store.has(projectId, key)) return { ok: true }
      const id = `${projectId}\0${key}`
      let p = pending.get(id)
      if (!p) {
        p = ask(projectId, key, found, rel, asker, caller).finally(() => pending.delete(id))
        pending.set(id, p)
      }
      return p
    }
  }
}

export type SecretGate = ReturnType<typeof createSecretGate>
