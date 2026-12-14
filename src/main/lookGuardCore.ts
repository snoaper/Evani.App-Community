// The look guard, Evani.App's side (Evani.Dev's docs/LIVE_API.md section 15).
//
// Evani.Dev's engine refuses a real bake until Chris has approved the look's limits, and refuses
// a bake the look check flags until Chris approves that bake. Only Evani.App can approve: it holds
// a per-install Ed25519 key (its public half pinned in %APPDATA%\Evani.App\look-approvals\pubkey)
// and, for each live server it starts, a fresh secret it hands over on the server's stdin (15.6).
// An approval is the user's own click on an Evani.App card (src/main/lookGuard.ts): it signs the
// look's record (15.5) for limits, then posts the signed approval with the secret's HMAC to the
// engine's approve listener (15.7). No agent tool, auto-decision or bypass mode reaches this.
//
// Electron-free: the main process wires it to safeStorage, the cards and the Evani.dev tab, and
// tests/lookGuard.test.mjs runs it directly.

import { createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

// TEST ONLY key of the spec (15.10): its seed is public, so it proves nothing. Never pinned or used here.
export const TEST_PUBKEY = '5f5dc4101d95c54733f938ebc02f8e0cdfac2510075d72d33ca98a8861d00c69'
export const RECORD_FORMAT = 'evani-look-approval/1'
export const APPROVE_FORMAT = 'evani-look-approve/1'
export const APPROVE_PATH = '/look-guard/v1/approve'
export const SEQ_PATH = '/look-approvals/v1/seq'
export const APPROVE_TIMEOUT_MS = 30_000
export const OPTIONS = ['Approve', 'Not now'] as const

const HEX64 = /^[0-9a-f]{64}$/
const LOOK_ID = /^evani-look-[a-z0-9-]+$/
const APPROVAL_ID = /^[\w.:-]{1,128}$/
const MAX_ROWS = 40
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

// ---- The key ----

export interface SigningKey {
  privateKey: KeyObject
  pubHex: string // 64 lowercase hex: the raw Ed25519 public key
}

// The raw 32-byte public key: the end of its SPKI DER.
export const pubHexOf = (key: KeyObject): string => createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex')

export const isTestKey = (pubHex: string): boolean => pubHex.toLowerCase() === TEST_PUBKEY

export function keyFromPkcs8(der: Buffer): SigningKey {
  const privateKey = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('The look approval key is not an Ed25519 key.')
  const pubHex = pubHexOf(privateKey)
  if (isTestKey(pubHex)) throw new Error('The look approval key is the public TEST key; it is never used.')
  return { privateKey, pubHex }
}

export function newKey(): { pkcs8: Buffer; key: SigningKey } {
  for (;;) {
    const { privateKey } = generateKeyPairSync('ed25519')
    const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer
    try {
      return { pkcs8, key: keyFromPkcs8(pkcs8) }
    } catch {
      // The TEST key by chance (never in practice): make another.
    }
  }
}

// Where the private key lives: encrypted (safeStorage, i.e. Windows DPAPI) in Evani.App's private
// data folder. Only ciphertext is ever written; the plain key stays in this process's memory.
export interface KeyStore {
  file: string
  canEncrypt: () => boolean
  encrypt: (text: string) => Buffer
  decrypt: (data: Buffer) => string
  warn?: (message: string) => void
}

const KEY_FILE_VERSION = 1

export function loadOrCreateKey(store: KeyStore): SigningKey {
  if (!store.canEncrypt()) throw new Error('Evani.App can’t encrypt on this computer, so it can’t keep a look approval key.')
  if (fs.existsSync(store.file)) {
    try {
      const saved = JSON.parse(store.decrypt(fs.readFileSync(store.file)))
      if (saved?.v !== KEY_FILE_VERSION || typeof saved.pkcs8 !== 'string') throw new Error('unknown format')
      return keyFromPkcs8(Buffer.from(saved.pkcs8, 'base64'))
    } catch (e) {
      // Unreadable (another Windows user's file, or damaged): keep it aside and make a new key.
      // Looks approved with the old key then need approving again.
      const aside = `${store.file}.unreadable-${Date.now()}`
      try {
        fs.renameSync(store.file, aside)
      } catch {
        // Leave it; the new key replaces it below.
      }
      store.warn?.(`The look approval key couldn't be read (${(e as Error).message}); a new one was made.`)
    }
  }
  const made = newKey()
  fs.mkdirSync(path.dirname(store.file), { recursive: true })
  writeAtomic(store.file, store.encrypt(JSON.stringify({ v: KEY_FILE_VERSION, pkcs8: made.pkcs8.toString('base64') })))
  made.pkcs8.fill(0)
  return made.key
}

export function writeAtomic(file: string, data: string | Buffer): void {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, data, { mode: 0o600 })
  fs.renameSync(tmp, file)
}

// %APPDATA%\Evani.App\look-approvals\pubkey: 64 hex and a newline (15.6). Rewritten only when it differs.
export function writePubkey(dir: string, pubHex: string): void {
  if (!HEX64.test(pubHex) || isTestKey(pubHex)) throw new Error('Not a usable look approval public key.')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'pubkey')
  let now = ''
  try {
    now = fs.readFileSync(file, 'utf8')
  } catch {
    // Not there yet.
  }
  if (now !== `${pubHex}\n`) writeAtomic(file, `${pubHex}\n`)
}

// The public folder the engine reads. The installed app (its data folder is %APPDATA%\Evani.App)
// uses the real one; a test copy (its own --user-data-dir) gets a private one inside its data
// folder, and starts the live server with APPDATA pointing there, so tests never touch the real one.
export function approvalsHome(o: { appData: string; userData: string }): { dir: string; appData: string | null } {
  const real = path.join(o.appData, 'Evani.App')
  if (path.resolve(o.userData).toLowerCase() === path.resolve(real).toLowerCase()) return { dir: path.join(real, 'look-approvals'), appData: null }
  const home = path.join(o.userData, 'look-home')
  return { dir: path.join(home, 'Evani.App', 'look-approvals'), appData: home }
}

// ---- The stdin key line (15.6) ----

export const PROJECT_ID = /^[\w.-]{1,128}$/
export const validProjectId = (id: string): boolean => PROJECT_ID.test(id) && !id.includes('..')

// The project id for the records: the Evani.App project's id when it's usable as a folder name, else
// a slug of the engine folder's name.
export function projectIdFor(id: string | null | undefined, root: string): string {
  if (id && validProjectId(id)) return id
  const slug = path
    .basename(root)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return slug || 'evani-dev'
}

export function stdinLine(o: { secret: string; pubHex: string; projectId: string; seqPort?: number | null }): string {
  if (!/^[0-9a-f]{64,}$/.test(o.secret)) throw new Error('The approve secret must be at least 32 random bytes in hex.')
  if (!HEX64.test(o.pubHex) || isTestKey(o.pubHex)) throw new Error('Not a usable look approval public key.')
  if (!validProjectId(o.projectId)) throw new Error('Not a usable project id.')
  const line: Record<string, string> = { approve_secret: o.secret, approvals_pubkey: o.pubHex, project_id: o.projectId }
  if (o.seqPort) line.approvals_endpoint = `http://127.0.0.1:${o.seqPort}/`
  return `${JSON.stringify(line)}\n`
}

// ---- The record (15.5) and the approval (15.7) ----

export interface LookRecord {
  projectId: string
  projectPath: string
  look: string
  seq: number
  approvedAt: string // ISO 8601 UTC to the second ("2026-10-14T15:00:00Z")
  hash: string
}

export const isoSeconds = (ms: number): string => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z')

export const recordText = (r: LookRecord): string =>
  `${RECORD_FORMAT}\nprojectId=${r.projectId}\nprojectPath=${r.projectPath}\nlook=${r.look}\nseq=${r.seq}\napprovedAt=${r.approvedAt}\nhash=${r.hash}\n`

export function signRecord(key: SigningKey, r: LookRecord): LookRecord & { format: string; sig: string } {
  return { format: RECORD_FORMAT, ...r, sig: sign(null, Buffer.from(recordText(r), 'utf8'), key.privateKey).toString('hex') }
}

// Checks a record's signature with a raw public key (tests, and reading back what was written).
export function verifyRecord(pubHex: string, rec: LookRecord & { sig: string }): boolean {
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(pubHex, 'hex')])
  try {
    return verify(null, Buffer.from(recordText(rec), 'utf8'), createPublicKey({ key: spki, format: 'der', type: 'spki' }), Buffer.from(rec.sig, 'hex'))
  } catch {
    return false
  }
}

type ApproveFields = Pick<LookRequest, 'approvalId' | 'kind' | 'look' | 'hash' | 'expiry' | 'session'>

export const approvalText = (d: ApproveFields): string =>
  `${APPROVE_FORMAT}\napprovalId=${d.approvalId}\nkind=${d.kind}\nlook=${d.look}\nhash=${d.hash}\nexpiry=${d.expiry}\nsession=${d.session}\n`

export const approvalMac = (secret: string, d: Pick<LookRequest, 'approvalId' | 'hash' | 'expiry'>): string =>
  createHmac('sha256', Buffer.from(secret, 'hex')).update(`${d.approvalId}|${d.hash}|${d.expiry}`).digest('hex')

export function approvalBody(key: SigningKey, d: ApproveFields): ApproveFields & { sig: string } {
  return { approvalId: d.approvalId, kind: d.kind, look: d.look, hash: d.hash, expiry: d.expiry, session: d.session, sig: sign(null, Buffer.from(approvalText(d), 'utf8'), key.privateKey).toString('hex') }
}

// ---- Events on /evani-dev (15.7) ----

export interface LookRow {
  text: string
  looser?: boolean
}

export interface LookRequest {
  approvalId: string
  kind: 'limits' | 'bake'
  look: string
  hash: string
  oldHash: string | null
  expiry: number // unix ms
  session: string
  note: string
  rows: LookRow[]
  looser: boolean
  approvePort: number
  approvals: 'enabled' | 'disabled' | null
}

export type LookEvent = { event: 'approval_requested'; request: LookRequest } | { event: 'approved'; approvalId: string; kind: string | null; look: string | null }

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

function rowOf(v: unknown): LookRow | null {
  if (typeof v === 'string') return v.trim() ? { text: clip(v.trim(), 300) } : null
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const text = str(o.text) ?? str(o.sentence)
  if (!text?.trim()) return null
  return { text: clip(text.trim(), 300), ...(o.looser === true ? { looser: true } : {}) }
}

// A look guard event from the relay (`{type:"event", event:"look_guard.…", data}`), checked field by
// field. Null for anything else (the tab's other relay messages), or a request that doesn't parse.
export function parseLookEvent(text: string): LookEvent | null {
  let m: any
  try {
    m = JSON.parse(text)
  } catch {
    return null
  }
  if (!m || m.type !== 'event' || typeof m.event !== 'string' || !m.event.startsWith('look_guard.')) return null
  const d = m.data && typeof m.data === 'object' ? m.data : {}
  if (m.event === 'look_guard.approved') {
    const approvalId = str(d.approvalId)
    if (!approvalId || !APPROVAL_ID.test(approvalId)) return null
    return { event: 'approved', approvalId, kind: str(d.kind), look: str(d.look) }
  }
  if (m.event !== 'look_guard.approval_requested') return null
  const approvalId = str(d.approvalId)
  const kind = d.kind === 'limits' || d.kind === 'bake' ? (d.kind as 'limits' | 'bake') : null
  const look = str(d.look)
  const hash = str(d.hash)
  const session = str(d.session)
  const expiry = typeof d.expiry === 'number' && Number.isSafeInteger(d.expiry) && d.expiry > 0 ? d.expiry : null
  const approvePort = typeof d.approvePort === 'number' && Number.isInteger(d.approvePort) && d.approvePort > 0 && d.approvePort < 65536 ? d.approvePort : null
  if (!approvalId || !APPROVAL_ID.test(approvalId) || !kind || !look || !LOOK_ID.test(look) || !hash || !HEX64.test(hash)) return null
  if (!session || session.length > 200 || /[\r\n]/.test(session) || expiry === null || approvePort === null) return null
  const rows = (Array.isArray(d.rows) ? d.rows : []).map(rowOf).filter((r: LookRow | null): r is LookRow => !!r)
  const old = str(d.oldHash)
  return {
    event: 'approval_requested',
    request: {
      approvalId,
      kind,
      look,
      hash,
      oldHash: old && HEX64.test(old) ? old : null,
      expiry,
      session,
      note: clip((str(d.note) ?? '').trim(), 500),
      rows: rows.slice(0, MAX_ROWS),
      looser: d.looser === true || rows.some((r: LookRow) => r.looser),
      approvePort,
      approvals: d.approvals === 'enabled' || d.approvals === 'disabled' ? d.approvals : null
    }
  }
}

// ---- The card (plain words) ----

export const lookName = (look: string): string => look.replace(/^evani-look-/, '')

export const clockOf = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

export interface LookCard {
  question: string
  reason: string
  impact: string
  options: string[]
  lookGuard: { kind: 'limits' | 'bake'; look: string; note: string; rows: LookRow[]; expiry: number; extra?: number }
}

export function cardOf(req: LookRequest, clock: (ms: number) => string = clockOf): LookCard {
  const name = lookName(req.look)
  const loose = req.rows.filter((r) => r.looser).length
  const reason =
    req.kind === 'limits'
      ? `${req.note ? `The AI says: “${req.note}”. ` : ''}These limits decide which bakes of the ${name} look pass the look check.${loose ? ` ${loose === 1 ? 'One limit gets' : `${loose} limits get`} looser.` : ''}`
      : `A bake of the ${name} look came out different from its approved look${req.rows.length ? ` in ${req.rows.length === 1 ? 'one way' : `${req.rows.length} ways`}` : ''}. Approve it only if it looks right to you; the AI then runs the same bake again.`
  return {
    question: req.kind === 'limits' ? 'The AI wants to set this look’s limits' : 'The look check flagged this bake',
    reason,
    impact: `Nothing is approved unless you click Approve. It expires at ${clock(req.expiry)}.`,
    options: [...OPTIONS],
    lookGuard: { kind: req.kind, look: req.look, note: req.note, rows: req.rows.slice(0, 12), expiry: req.expiry, ...(req.rows.length > 12 ? { extra: req.rows.length - 12 } : {}) }
  }
}

// ---- The engine's answers in plain words ----

export interface Outcome {
  ok: boolean
  text: string
  code?: string
  status?: number
  seq?: number
}

const REFUSALS: Record<string, string> = {
  bad_auth: 'The engine didn’t accept Evani.App’s approval. Restart the engine from the Evani.dev tab, then ask the AI to propose it again.',
  bad_signature: 'The engine didn’t recognise Evani.App’s signature. Restart the engine from the Evani.dev tab so it picks up Evani.App’s key.',
  wrong_session: 'The engine restarted since this was asked. Ask the AI to propose it again.',
  already_used: 'This was already approved.',
  expired: 'This request ran out of time before you approved it. Ask the AI to propose it again.',
  unknown_approval: 'The engine no longer has this request: a newer one replaced it, or the engine restarted. Ask the AI to propose it again.',
  mismatch: 'The engine’s request doesn’t match this card, so nothing was approved.',
  stale: 'The look changed since this was asked. Ask the AI to check it and propose again.',
  approvals_disabled: 'Look approvals are off in this engine session. Restart the engine from the Evani.dev tab to switch them on.',
  forbidden_origin: 'The engine turned the approval away because of where it came from. Nothing was approved.',
  io_error: 'The engine couldn’t save the new limits, so nothing was approved. Try again.',
  bad_request: 'The engine couldn’t read the approval, so nothing was approved.',
  network: 'Evani.App couldn’t reach the engine. Is it still running? Nothing was approved.',
  port: 'The engine’s approval address doesn’t match this request, so nothing was sent. Restart the engine from the Evani.dev tab.',
  not_ours: 'This engine wasn’t started by Evani.App, so Evani.App can’t approve for it. Restart the engine from the Evani.dev tab.',
  no_key: 'Evani.App has no look approval key on this computer, so it can’t approve.'
}

export function refusalText(code: string | null | undefined, status?: number): string {
  if (code && REFUSALS[code]) return REFUSALS[code]
  if (status === 403 || status === 421) return REFUSALS.forbidden_origin
  return `The engine refused the approval${code ? ` (${code})` : status ? ` (error ${status})` : ''}. Nothing was approved.`
}

// The answer to a 200: approved; for limits, also whether the engine could check the new limits.
export function approvedText(kind: 'limits' | 'bake', body: any): string {
  if (kind === 'bake') return 'Approved. The same bake, run again within 5 minutes, goes ahead once.'
  const v = body?.verify
  if (v && v.ok === false) {
    const why = v.code === 'unguarded' ? 'the look has no limits on disk' : typeof v.message === 'string' && v.message ? clip(v.message, 200) : String(v.code ?? 'unknown')
    return `Approved, but the engine couldn’t confirm the new limits yet (${why}). Ask the AI to check the look.`
  }
  return 'Approved. The look’s new limits are in place.'
}

// ---- The seq ledger (no rollback, 15.5) ----

export interface SeqLedger {
  get(projectId: string, look: string): number | null
  set(projectId: string, look: string, seq: number | null): void
}

export function fileLedger(file: string): SeqLedger {
  const read = (): Record<string, Record<string, number>> => {
    try {
      const v = JSON.parse(fs.readFileSync(file, 'utf8'))
      return v && typeof v === 'object' ? v : {}
    } catch {
      return {}
    }
  }
  return {
    get(projectId, look) {
      const n = read()[projectId]?.[look]
      return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null
    },
    set(projectId, look, seq) {
      const all = read()
      const mine = { ...(all[projectId] ?? {}) }
      if (seq === null) delete mine[look]
      else mine[look] = seq
      all[projectId] = mine
      fs.mkdirSync(path.dirname(file), { recursive: true })
      writeAtomic(file, JSON.stringify(all, null, 2))
    }
  }
}

// GET /look-approvals/v1/seq?project=&look= → {project, look, seq}. Anything else: 404. A browser
// page (an Origin) or a foreign Host is turned away.
export function seqAnswer(req: { method?: string; url?: string; headers: Record<string, string | string[] | undefined> }, ledger: SeqLedger, port: number): { status: number; body: unknown } {
  const host = String(req.headers.host ?? '').toLowerCase()
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return { status: 421, body: { error: 'forbidden_host' } }
  if (req.headers.origin !== undefined) return { status: 403, body: { error: 'forbidden_origin' } }
  const u = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (req.method !== 'GET' || u.pathname !== SEQ_PATH) return { status: 404, body: { error: 'not_found' } }
  const project = u.searchParams.get('project') ?? ''
  const look = u.searchParams.get('look') ?? ''
  if (!validProjectId(project) || !LOOK_ID.test(look)) return { status: 400, body: { error: 'bad_request' } }
  return { status: 200, body: { project, look, seq: ledger.get(project, look) } }
}

export function startSeqServer(ledger: SeqLedger): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const port = (server.address() as { port: number } | null)?.port ?? 0
    const a = seqAnswer(req, ledger, port)
    res.writeHead(a.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(a.body))
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

// ---- Approve (the user's click) ----

export type Post = (port: number, mac: string, body: unknown) => Promise<{ status: number; body: any }>

// A plain POST from this process: no Origin header (a browser page could never approve), the MAC in
// Authorization, to 127.0.0.1 only.
export const postApproval: Post = (port, mac, body) =>
  new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body), 'utf8')
    const req = http.request(
      { host: '127.0.0.1', port, path: APPROVE_PATH, method: 'POST', timeout: APPROVE_TIMEOUT_MS, headers: { 'content-type': 'application/json', 'content-length': data.length, authorization: `Evani-Approve ${mac}` } },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          let parsed: unknown = null
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          } catch {
            // Not JSON.
          }
          resolve({ status: res.statusCode ?? 0, body: parsed })
        })
        res.on('error', reject)
      }
    )
    req.on('timeout', () => req.destroy(new Error('The engine didn’t answer in time.')))
    req.on('error', reject)
    req.end(data)
  })

export interface ApproveContext {
  key: SigningKey
  secret: string
  projectId: string
  projectPath: string
  dir: string // the look-approvals folder
  ledger: SeqLedger
  now?: () => number
  post?: Post
}

const recordFile = (ctx: Pick<ApproveContext, 'dir' | 'projectId'>, look: string) => path.join(ctx.dir, ctx.projectId, `${look}.json`)

function seqOnDisk(file: string): number {
  try {
    const n = JSON.parse(fs.readFileSync(file, 'utf8'))?.seq
    return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : 0
  } catch {
    return 0
  }
}

// Approve `req`: limits first get their signed record (with the next seq), then the signed approval
// goes to the engine. Any refusal puts the record and the seq back as they were.
export async function approveRequest(req: LookRequest, ctx: ApproveContext): Promise<Outcome> {
  const now = ctx.now ?? Date.now
  if (now() >= req.expiry) return { ok: false, code: 'expired', text: REFUSALS.expired }
  if (!validProjectId(ctx.projectId) || !LOOK_ID.test(req.look)) return { ok: false, code: 'bad_request', text: REFUSALS.bad_request }
  let undo: (() => void) | null = null
  let seq: number | undefined
  if (req.kind === 'limits') {
    const file = recordFile(ctx, req.look)
    const before = fs.existsSync(file) ? fs.readFileSync(file) : null
    const prevLedger = ctx.ledger.get(ctx.projectId, req.look)
    seq = Math.max(prevLedger ?? 0, seqOnDisk(file)) + 1
    const record = signRecord(ctx.key, { projectId: ctx.projectId, projectPath: ctx.projectPath, look: req.look, seq, approvedAt: isoSeconds(now()), hash: req.hash })
    fs.mkdirSync(path.dirname(file), { recursive: true })
    writeAtomic(file, `${JSON.stringify(record, null, 2)}\n`)
    ctx.ledger.set(ctx.projectId, req.look, seq)
    undo = () => {
      try {
        if (before) writeAtomic(file, before)
        else fs.rmSync(file, { force: true })
      } finally {
        ctx.ledger.set(ctx.projectId, req.look, prevLedger)
      }
    }
  }
  let answer: { status: number; body: any }
  try {
    answer = await (ctx.post ?? postApproval)(req.approvePort, approvalMac(ctx.secret, req), approvalBody(ctx.key, req))
  } catch {
    undo?.()
    return { ok: false, code: 'network', text: REFUSALS.network }
  }
  if (answer.status === 200 && answer.body?.ok === true) return { ok: true, status: 200, text: approvedText(req.kind, answer.body), ...(seq ? { seq } : {}) }
  undo?.()
  const code = typeof answer.body?.error?.code === 'string' ? answer.body.error.code : null
  return { ok: false, status: answer.status, ...(code ? { code } : {}), text: refusalText(code, answer.status) }
}
