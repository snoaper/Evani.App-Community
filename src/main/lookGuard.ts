// The look guard in the running app (Evani.Dev's docs/LIVE_API.md section 15; the logic is in
// lookGuardCore.ts). The Evani.dev tab (evaniDev.ts) calls lookGuardStart when it starts the live
// server (the stdin key line, the pinned public key, the seq endpoint) and hands it the relay's
// look_guard events; this raises the approval cards and, on the user's own Approve click, approves.
//
// Who can approve: only an answer the user gave on the card (decidedBy 'user', never decided while
// away), or a CEO mode decision (OWN-13, src/shared/ceoMode.ts byOwnerOrCeo). The card source 'lookguard' isn't one EVANI AI, the phone or "I'm away" can answer, and
// nothing here is an IPC channel or an agent tool.
//
// Secrets: the private key lives encrypted (safeStorage) in <userData>/look-guard/signing.bin and
// in this process's memory; each live server's approve secret only in memory. Neither is logged.

import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type http from 'node:http'
import { app, safeStorage } from 'electron'
import type { AskRequest } from '../shared/askUser'
import { byOwnerOrCeo } from '../shared/ceoMode'
import { onAttentionAnswer, raiseAttention, settleAttention } from './askUserControl'
import {
  approvalsHome,
  approveRequest,
  cardOf,
  fileLedger,
  loadOrCreateKey,
  parseLookEvent,
  projectIdFor,
  refusalText,
  startSeqServer,
  stdinLine,
  writeAtomic,
  writePubkey,
  type LookRequest,
  type Outcome,
  type SeqLedger,
  type SigningKey
} from './lookGuardCore'

const privateDir = () => path.join(app.getPath('userData'), 'look-guard')
const home = () => approvalsHome({ appData: app.getPath('appData'), userData: app.getPath('userData') })

let key: SigningKey | null = null
let ledger: SeqLedger | null = null
let seqServer: http.Server | null = null
let seqPort: number | null = null

// The live server Evani.App started last: its secret (memory only), whose records it signs, and
// which Evani.App project its cards belong to.
interface Session {
  secret: string
  projectId: string // the records' project id (a folder name under look-approvals)
  projectPath: string // the engine root the live server serves
  cardProject: string // the Evani.App project the cards show in
  statusUrl: string // the live server's /live/status
}
let session: Session | null = null

const requests = new Map<string, LookRequest>() // card key -> the engine's request
const timers = new Map<string, NodeJS.Timeout>()
const keyOf = (approvalId: string) => `lookguard:${approvalId}`

function signingKey(): SigningKey {
  if (key) return key
  key = loadOrCreateKey({
    file: path.join(privateDir(), 'signing.bin'),
    canEncrypt: () => safeStorage.isEncryptionAvailable(),
    encrypt: (text) => safeStorage.encryptString(text),
    decrypt: (data) => safeStorage.decryptString(data),
    warn: (m) => console.warn(`Look guard: ${m}`)
  })
  return key
}

const seqLedger = (): SeqLedger => (ledger ??= fileLedger(path.join(privateDir(), 'seqs.json')))

async function ensureSeqServer(dir: string): Promise<number | null> {
  if (!seqServer) {
    try {
      seqServer = await startSeqServer(seqLedger())
      seqServer.unref()
      seqPort = (seqServer.address() as { port: number }).port
    } catch (e) {
      console.warn(`Look guard: the seq endpoint didn't start: ${(e as Error).message}`)
      seqServer = null
      seqPort = null
    }
  }
  if (seqPort) {
    try {
      writeAtomic(path.join(dir, 'endpoint.json'), `${JSON.stringify({ port: seqPort })}\n`)
    } catch {
      // The engine then checks without it (15.6: optional).
    }
  }
  return seqPort
}

// The live server is about to start: the stdin key line to write, and the environment it needs
// (a test copy points APPDATA at its own folder). Null when Evani.App can't keep a key here
// (no encryption): the server then starts with approvals off, and says why in /live/status.
export async function lookGuardStart(o: { projectId: string | null; root: string; cardProject: string | null; statusUrl: string }): Promise<{ line: string; env: Record<string, string> } | null> {
  lookGuardEnded('The engine restarted, so this request is gone. Ask the AI to propose it again.')
  try {
    const k = signingKey()
    const h = home()
    writePubkey(h.dir, k.pubHex)
    const port = await ensureSeqServer(h.dir)
    const projectId = projectIdFor(o.projectId, o.root)
    const secret = randomBytes(32).toString('hex')
    session = { secret, projectId, projectPath: o.root, cardProject: o.cardProject ?? o.projectId ?? '', statusUrl: o.statusUrl }
    return { line: stdinLine({ secret, pubHex: k.pubHex, projectId, seqPort: port }), env: h.appData ? { APPDATA: h.appData } : {} }
  } catch (e) {
    console.warn(`Look guard: approvals stay off: ${(e as Error).message}`)
    session = null
    return null
  }
}

// The live server Evani.App started stopped: its secret goes, and so do its open cards.
export function lookGuardEnded(why = 'The engine stopped, so this request is gone.'): void {
  session = null
  for (const t of timers.values()) clearTimeout(t)
  timers.clear()
  requests.clear()
  settleAttention((r) => r.source === 'lookguard', why)
}

// Evani.App quits: the seq endpoint closes and its endpoint.json goes.
export function stopLookGuard(): void {
  lookGuardEnded()
  if (seqServer) {
    seqServer.close()
    seqServer = null
    try {
      fs.rmSync(path.join(home().dir, 'endpoint.json'), { force: true })
    } catch {
      // Gone already.
    }
  }
  seqPort = null
}

function forget(cardKey: string, why: string): void {
  const t = timers.get(cardKey)
  if (t) clearTimeout(t)
  timers.delete(cardKey)
  requests.delete(cardKey)
  settleAttention((r) => r.key === cardKey, why)
}

// A relay message: true when it was the look guard's (the tab ignores it then).
export function lookGuardRelay(text: string): boolean {
  if (!text.includes('look_guard.')) return false
  const ev = parseLookEvent(text)
  if (!ev) return text.includes('"event":"look_guard.')
  if (ev.event === 'approved') {
    forget(keyOf(ev.approvalId), 'Approved.')
    return true
  }
  const req = ev.request
  // Only for the live server Evani.App started (it alone has the secret to approve with).
  if (!session || !session.cardProject) return true
  // One open request per look and kind: a new one replaces the old (15.2).
  for (const [k, old] of requests) if (old.look === req.look && old.kind === req.kind && old.approvalId !== req.approvalId) forget(k, 'A newer request replaced this one.')
  const cardKey = keyOf(req.approvalId)
  if (requests.has(cardKey)) return true
  const left = req.expiry - Date.now()
  if (left <= 0) return true
  const card = cardOf(req)
  const raised = raiseAttention({
    source: 'lookguard',
    key: cardKey,
    projectId: session.cardProject,
    agentId: 'orchestrator',
    thread: 'Evani.dev look check',
    original: { question: card.question, reason: card.reason, impact: card.impact, options: card.options },
    choicesOnly: true,
    lookGuard: card.lookGuard
  })
  if (!raised) return true
  requests.set(cardKey, req)
  timers.set(
    cardKey,
    setTimeout(() => forget(cardKey, 'It ran out of time, so nothing was approved.'), left)
  )
  return true
}

// Is the request's approve port the one this live server listens on (its /live/status)?
async function portCheck(statusUrl: string, port: number): Promise<'ok' | 'port' | 'network'> {
  try {
    const r = await fetch(statusUrl, { signal: AbortSignal.timeout(3000), cache: 'no-store' })
    const s = (await r.json()) as any
    const p = s?.look_guard?.approve_port
    return typeof p === 'number' && p !== port ? 'port' : 'ok'
  } catch {
    return 'network'
  }
}

async function decide(r: AskRequest): Promise<Outcome> {
  const req = r.key ? requests.get(r.key) : undefined
  if (r.answer !== 'Approve') return { ok: false, text: 'Not approved. Nothing changed.' }
  if (!req || !session) return { ok: false, code: 'unknown_approval', text: refusalText('unknown_approval') }
  const check = await portCheck(session.statusUrl, req.approvePort)
  if (check !== 'ok') return { ok: false, code: check, text: refusalText(check) }
  let k: SigningKey
  try {
    k = signingKey()
  } catch {
    return { ok: false, code: 'no_key', text: refusalText('no_key') }
  }
  return approveRequest(req, { key: k, secret: session.secret, projectId: session.projectId, projectPath: session.projectPath, dir: home().dir, ledger: seqLedger() })
}

onAttentionAnswer('lookguard', async (r) => {
  // Only your own click on the card approves (or a CEO mode decision, OWN-13): never "I'm away" or EVANI AI.
  if (r.state !== 'answered' || !byOwnerOrCeo(r) || (!r.auto && r.decidedBy !== 'user')) return 'app' as const
  let out: Outcome
  try {
    out = await decide(r)
  } catch (e) {
    out = { ok: false, text: `Evani.App couldn’t approve it: ${(e as Error).message}` }
  }
  if (r.lookGuard) r.lookGuard.outcome = { ok: out.ok, text: out.text }
  if (r.key) {
    const t = timers.get(r.key)
    if (t) clearTimeout(t)
    timers.delete(r.key)
    requests.delete(r.key)
  }
  return 'app' as const
})
