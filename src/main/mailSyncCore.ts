// A synced project's mail domains, and their sign-ins, kept the same on the PCs it is synced with (SAFE-45,
// docs/sync-with.md section 12). Electron-free: mailSync.ts wires it to the mail store and the sync engine.
//
// What travels, to whom and what never does: see SAFE-45. Here: `snapshot` reads this project's mail item by item,
// `fromWire` checks what arrived, whole, and `createMailSync` merges it in.
//
// The rules it keeps are SAFE-45's: only an owner's explicit removal ever removes, and two changes made apart are a
// clash the owner settles. How: each item's sync name (`syncId`) and version, a version vector (`VV`: how many changes
// each PC had made when this one was made; `tick` makes this PC's next, from its own counter, never a clock). A PC's
// changes are counted under a tag drawn afresh in each run of Evani.App (`self`), never read back from disk, so no
// restored backup and no records that couldn't be saved can ever make it repeat a version it already made; a version
// leaves this PC only once its records are saved (`unsaved`). Versions stay short (see SAFE-45): `foldAgreed` folds an
// agreed version's run tags into a baseline (`fold`, `Lin`) whose id hashes its parts. `merge` takes a
// copy only when it is newer than this PC's (`order`: provably newer, or it is not), marks two made apart (`'both'`,
// the same version with other content, or one whose baseline can't be placed) as a clash and changes neither
// (`Clash`, the owner's card `MAIL_BOTH`), and never removes; `Gone` records come only from mailCore.ts
// `byOwner` removals (`ownerRemovals`) or the owner's pick on a clash card; `partial` marks a take that failed part-way,
// never sent, until something changes it here (then it is a change made here); `missing` asks again for what this PC
// lost; `ask` is the only way anything arrives. `setIn`/`fromWire` refuse per item (`refused`, `MAIL_REFUSED`; SAFE-45).
//
// The seal (`seal`, `unseal`): the asking PC makes a fresh X25519 key pair and sends only its public half; the answering
// PC seals for it with a key pair of its own (X25519, HKDF-SHA256, AES-256-GCM, both PCs and the exchange id bound in).
// The private half stays in this process's memory for one answer, at most five minutes, and is used once. Log lines
// name domains and counts only.
//
// Older PCs: these are `mail` messages; an Evani.App from before them drops them unread, and the rest of project sync
// carries on as before (tests/mailSync.test.mjs).

import { createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from 'node:crypto'
import { isRetiredAccount, type DomainInbox, type DomainSender, type MailAccount, type MailServer, type CloudflareDomainView } from '../shared/mail'
import type { MailSecret, OwnerRemoval, SenderSecret } from './mailCore'

// ---- What the mail store gives (mailCore.ts createMailStore) ----

export interface MailSyncStore {
  canEncrypt(): boolean
  secretsReadable(): boolean
  registryReadable(): boolean
  accounts(projectId: string): MailAccount[]
  domains(projectId: string): CloudflareDomainView[]
  domainToken(id: string): string | undefined
  secret(accountId: string): MailSecret | undefined
  sender(id: string): { sender: DomainSender; secret: SenderSecret } | undefined
  addDomain(projectId: string, domain: string, zoneId: string, token: string): CloudflareDomainView
  finishDomain(projectId: string, id: string, zoneId: string, token: string): CloudflareDomainView
  // Project sync never passes `byOwner`: its removals are never the owner's (they never travel on).
  removeDomain(projectId: string, id: string, o?: { keepLocal?: boolean }): void
  setInbox(projectId: string, id: string, inbox: DomainInbox | undefined): void
  setSender(id: string, sender: DomainSender, secret: SenderSecret): void
  clearSender(id: string): void
  add(projectId: string, fields: Omit<MailAccount, 'id' | 'projectId' | 'addedAt' | 'sendConfirmed'>, secret: MailSecret): MailAccount
  addInboxAccount(projectId: string, fields: Omit<MailAccount, 'id' | 'projectId' | 'addedAt' | 'sendConfirmed'>): MailAccount
  update(projectId: string, accountId: string, patch: Partial<Pick<MailAccount, 'name' | 'sendAs' | 'saveSent' | 'imap' | 'smtp' | 'username'>>): MailAccount
  setSecret(accountId: string, s: MailSecret): void
  setupDone(projectId: string, accountId: string): MailAccount
  remove(projectId: string, accountId: string, o?: { keepLocal?: boolean }): void
  ensureSyncIds(projectId: string, make: () => string): void
  setSyncId(kind: Kind, id: string, syncId: string): void
  syncIdHome(syncId: string): { projectId: string; kind: Kind } | null
  ownerRemovals(projectId: string): OwnerRemoval[]
  listMark(): { id: string; gen: number; sid: string; sgen: number }
}

// ---- The synced form: names, never this PC's ids ----

export interface SyncedInbox {
  addresses: string[]
  state: DomainInbox['state']
  account?: string // the inbox account's address
  cfAccountId?: string
  namespaceId?: string
  script?: string
  workerVersion?: number
  forwards?: Record<string, string[]>
  skipped?: { address: string; why: string }[]
  mailHost?: DomainInbox['mailHost']
  needsSwitch?: boolean
  backup?: { at: number; records: NonNullable<DomainInbox['backup']>['records']; created?: string[] }
}

export interface SyncedDomain {
  domain: string
  zoneId: string
  inbox?: SyncedInbox
  sender?: DomainSender
}

export interface SyncedAccount {
  address: string
  name: string
  provider: MailAccount['provider']
  signIn: MailAccount['signIn']
  username: string
  imap: MailServer
  smtp: MailServer
  sendAs: string[]
  saveSent: boolean
  domain?: string // a Cloudflare inbox: its domain's name (it reads with that domain's token)
}

export interface MailSyncSet {
  domains: SyncedDomain[]
  accounts: SyncedAccount[]
}

// The sign-ins, by domain name and by address (lower case). Only ever inside a sealed payload, the store or memory.
export interface MailSyncSecrets {
  tokens: Record<string, string>
  senders: Record<string, SenderSecret>
  passwords: Record<string, string>
}

export type Kind = 'domain' | 'account'

// One domain or account as it travels: its sync name, its version, what it is and its sign-ins.
export interface Content {
  kind: Kind
  name: string // the domain or the address, lower case
  domain?: SyncedDomain
  account?: SyncedAccount
  token?: string
  sender?: SenderSecret
  password?: string
}
// A version: for each PC and run of Evani.App there (`self`: a tag of its own for each run), how many changes it had
// made by then, and at most one baseline (`b:<id>`: 1), the changes of a version every PC once held, folded into one
// name. One version is newer than another only when it provably holds every change the other holds and more
// (`order`); two that each hold one the other doesn't were made apart: neither is newer (a clash, SAFE-45).
export type VV = Record<string, number>
// A baseline's parts: the item it belongs to (its sync name) and the versions it was made of: one when it is a fold of
// a version every PC held, more when it joins versions made apart. Its id is a hash of exactly these.
export type Link = [string, VV[]]
export type Lin = Record<string, Link>
export interface Item extends Content {
  sid: string
  vv: VV
}
// The owner removed this exact item (its sync name): this version of it and every older one.
export interface Gone {
  sid: string
  vv: VV
  kind: Kind
  name: string
}

// One domain or account as this PC has it. `ok`: whole, it travels. `fill`: its sign-in isn't here (lost, or still
// waiting for it: `pending`), so another PC's copy may finish it. `held`: a change is under way (an inbox being set
// up) or it signs in some other way: sync leaves it alone.
export interface LocalItem {
  kind: Kind
  name: string
  id: string
  sid?: string
  state: 'ok' | 'fill' | 'held'
  pending?: boolean
  heldWhy?: 'busy' | 'other'
  item?: Content
}

export type Snapshot = { ready: true; items: LocalItem[] } | { ready: false; why: NotReady }
export type NotReady = 'locked'

// Inbox states that need nobody: anything else has a card or a change under way, and waits.
const SETTLED: readonly DomainInbox['state'][] = ['ready', 'problem', 'undone']

const low = (s: string): string => String(s).trim().toLowerCase()
const byKey = <T>(key: (x: T) => string) => (a: T, b: T) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0)

function inboxOf(i: DomainInbox, addressOf: (id: string) => string | undefined): SyncedInbox {
  const out: SyncedInbox = { addresses: [...i.addresses], state: i.state }
  const account = i.accountId ? addressOf(i.accountId) : undefined
  if (account) out.account = account
  for (const k of ['cfAccountId', 'namespaceId', 'script', 'mailHost'] as const) if (typeof i[k] === 'string' && i[k]) (out as any)[k] = i[k]
  if (typeof i.workerVersion === 'number') out.workerVersion = i.workerVersion
  if (i.forwards) out.forwards = JSON.parse(JSON.stringify(i.forwards))
  if (i.skipped?.length) out.skipped = i.skipped.map((s) => ({ address: s.address, why: s.why }))
  if (typeof i.needsSwitch === 'boolean') out.needsSwitch = i.needsSwitch
  if (i.backup) out.backup = { at: i.backup.at, records: JSON.parse(JSON.stringify(i.backup.records ?? [])), ...(i.backup.created ? { created: [...i.backup.created] } : {}) }
  return out
}

const accountOf = (a: MailAccount, domain?: string): SyncedAccount => ({
  address: a.address,
  name: a.name,
  provider: a.provider,
  signIn: a.signIn,
  username: a.username,
  imap: { host: a.imap.host, port: a.imap.port, security: a.imap.security },
  smtp: { host: a.smtp.host, port: a.smtp.port, security: a.smtp.security },
  sendAs: [...a.sendAs],
  saveSent: a.saveSent,
  ...(domain ? { domain } : {})
})

// This project's mail as it is now, item by item, with its sign-ins. Nothing at all while the saved secrets or the
// mail list can't be read, or the secrets couldn't be saved (`locked`): a list that wasn't read is never looked at.
export function snapshot(store: MailSyncStore, projectId: string): Snapshot {
  if (!store.canEncrypt() || !store.secretsReadable() || !store.registryReadable()) return { ready: false, why: 'locked' }
  const domains = store.domains(projectId)
  const accounts = store.accounts(projectId)
  const addressOf = (id: string) => accounts.find((a) => a.id === id)?.address
  const out: LocalItem[] = []
  const named = new Set<string>()
  const domainState = new Map<string, { state: LocalItem['state']; name: string }>()
  const put = (l: LocalItem): void => {
    const k = `${l.kind}:${l.name}`
    // Two of the same name in one project: the first is the one sync looks after; the other is left alone.
    if (named.has(k)) return void out.push({ ...l, state: 'held', heldWhy: 'other', item: undefined })
    named.add(k)
    out.push(l)
  }
  for (const x of domains) {
    const base = { kind: 'domain' as const, name: low(x.domain), id: x.id, ...(x.syncId ? { sid: x.syncId } : {}) }
    const at = (state: LocalItem['state']) => domainState.set(x.id, { state, name: base.name })
    if (x.inbox && (!SETTLED.includes(x.inbox.state) || x.inbox.cardKey)) {
      at('held')
      put({ ...base, state: 'held', heldWhy: 'busy' })
      continue
    }
    const token = x.setup ? undefined : store.domainToken(x.id)
    const s = x.sender ? store.sender(x.id) : undefined
    if (!token || (x.sender && !s)) {
      at('fill')
      put({ ...base, state: 'fill', ...(x.setup ? { pending: true } : {}) })
      continue
    }
    const domain: SyncedDomain = { domain: base.name, zoneId: x.zoneId }
    if (x.inbox) domain.inbox = inboxOf(x.inbox, addressOf)
    if (s) domain.sender = { ...s.sender }
    at('ok')
    put({ ...base, state: 'ok', item: { kind: 'domain', name: base.name, domain, token, ...(s ? { sender: { user: s.secret.user, password: s.secret.password } } : {}) } })
  }
  for (const a of accounts) {
    if (isRetiredAccount(a)) continue // never synced, never touched
    const base = { kind: 'account' as const, name: low(a.address), id: a.id, ...(a.syncId ? { sid: a.syncId } : {}) }
    if (!a.cloudflare && a.signIn !== 'password') {
      put({ ...base, state: 'held', heldWhy: 'other' }) // signed in another way: sync leaves it alone
      continue
    }
    if (a.cloudflare) {
      const dom = domainState.get(a.cloudflare.domainId)
      if (dom?.state === 'held') put({ ...base, state: 'held', heldWhy: 'busy' })
      else if (!dom || dom.state === 'fill' || a.setup) put({ ...base, state: 'fill', ...(a.setup ? { pending: true } : {}) })
      else put({ ...base, state: 'ok', item: { kind: 'account', name: base.name, account: accountOf(a, dom.name) } })
      continue
    }
    const password = a.setup ? undefined : store.secret(a.id)?.password
    if (!password) put({ ...base, state: 'fill', ...(a.setup ? { pending: true } : {}) })
    else put({ ...base, state: 'ok', item: { kind: 'account', name: base.name, account: accountOf(a), password } })
  }
  return { ready: true, items: out }
}

// JSON with its keys in order, so the same mail hashes the same on every PC.
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(v ?? null)
}

// This PC's own hashes, under a key of its own (`salt`), kept only here, encrypted (they cover the sign-ins); never sent.
const keyed = (salt: string, v: unknown): string => createHash('sha256').update(salt).update('\n').update(stable(v)).digest('hex')
const contentOf = (c: Content): Content => ({
  kind: c.kind,
  name: c.name,
  ...(c.domain ? { domain: c.domain } : {}),
  ...(c.account ? { account: c.account } : {}),
  ...(c.token ? { token: c.token } : {}),
  ...(c.sender ? { sender: { user: c.sender.user, password: c.sender.password } } : {}),
  ...(c.password ? { password: c.password } : {})
})
export const contentHash = (salt: string, c: Content): string => keyed(salt, contentOf(c))
// The sign-ins alone: what the owner's card checks before it removes a copied one (it must still be the copy).
const signInHash = (salt: string, c: Content): string => keyed(salt, { kind: c.kind, name: c.name, token: c.token, sender: c.sender, password: c.password })
// ---- Versions (no clock and no PC's id ever decides which is newer) ----

// A version's baseline is one key (`b:<id>`); its other keys are run tags, each standing for that run's first n changes.
const BASE = 'b:'
export const baseOf = (v: VV): string => {
  for (const k of Object.keys(v)) if (k.startsWith(BASE)) return k.slice(BASE.length)
  return ''
}
const runsOf = (v: VV): VV => {
  const out: VV = {}
  for (const [k, n] of Object.entries(v)) if (!k.startsWith(BASE)) out[k] = n
  return out
}
const withBase = (b: string, runs: VV): VV => (b ? { ...runs, [BASE + b]: 1 } : { ...runs })
const own = (o: VV, k: string): number => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : 0)
// Run tags alone: `a` holds no more of any run's changes than `b`; the two together.
const runsLeq = (a: VV, b: VV): boolean => Object.entries(a).every(([k, n]) => n <= own(b, k))
const runsJoin = (...list: VV[]): VV => {
  const out: VV = {}
  for (const v of list) for (const [k, n] of Object.entries(v)) if (n > own(out, k)) out[k] = n
  return out
}
const vvKey = (v: VV): string => stable(v)
// A baseline's id: a hash of the item's sync name and the versions it is made of, so the same parts make the same id on
// every PC, and no PC can say a baseline holds anything but what it does.
const sortParts = (parts: VV[]): VV[] => [...parts].sort(byKey(vvKey))
export const linkId = (sid: string, parts: VV[]): string =>
  createHash('sha256').update('evani.mail-sync/baseline\n').update(sid).update('\n').update(stable(sortParts(parts))).digest('hex').slice(0, 32)
const MAX_DEPTH = 64

// One item's versions, compared with what is known of its baselines (`lin`: this PC's, and what arrived with a copy).
// Every answer is one that can be shown from what is known: a version is "older" or "the same" only when that is
// certain; anything that can't be placed counts as made apart (a clash the owner settles), never as older or newer.
export interface Known {
  sid: string
  lin: Lin
}
const linkOf = (k: Known, id: string): Link | undefined => (id && Object.prototype.hasOwnProperty.call(k.lin, id) && k.lin[id][0] === k.sid ? k.lin[id] : undefined)
// Every change a baseline is known to hold (each run's first n). At most `4 * MAX_DEPTH` baselines are walked: past
// that it holds at least this (an under-count only ever makes it look less new, never newer).
function lowerOf(k: Known, b: string): VV {
  const out: VV = {}
  const seen = new Set<string>()
  const walk = (id: string, depth: number): void => {
    if (!id || seen.has(id) || depth > MAX_DEPTH || seen.size >= 4 * MAX_DEPTH) return
    seen.add(id)
    const l = linkOf(k, id)
    if (!l) return
    for (const p of l[1]) {
      for (const [t, n] of Object.entries(runsOf(p))) if (n > own(out, t)) out[t] = n
      walk(baseOf(p), depth + 1)
    }
  }
  walk(b, 0)
  return out
}
// The baselines a baseline is known to be made of (itself and '' included): each holds only changes it holds too.
function belowOf(k: Known, b: string): string[] {
  const out = new Set<string>([b, ''])
  const queue = [b]
  while (queue.length && out.size < 4 * MAX_DEPTH) {
    const l = linkOf(k, queue.shift()!)
    for (const p of l?.[1] ?? []) {
      const pb = baseOf(p)
      if (!out.has(pb)) {
        out.add(pb)
        queue.push(pb)
      }
    }
  }
  return [...out]
}
// The work one comparison may take, and one take of another PC's answer in all (`budget`): past it the answer is
// "not known to be older" (made apart: a clash the owner settles, or the same content joined), never older or newer.
// Honest histories (chains of folds, joins of two) take a few hundred steps; a tangled one a broken or hostile PC
// sends can't hold Evani.App up for long (SAFE-45).
const LEQ_STEPS = 40_000
const TAKE_STEPS = 400_000
let steps = 0
let takeLeft = Infinity
// A take's work, counted across its comparisons (`within` it); outside a take only each comparison's own cap holds.
export function budget<T>(work: () => T, total = TAKE_STEPS): T {
  const was = takeLeft
  takeLeft = total
  try {
    return work()
  } finally {
    takeLeft = was
  }
}
// What baseline `x` holds beyond baseline `t`, at most: every change of `x` is in `t` or in this (null: not known).
function aboveOf(k: Known, x: string, t: string, memo: Map<string, VV | null>, depth = 0): VV | null {
  if (x === t || !x) return {}
  if (memo.has(x)) return memo.get(x)!
  if (--steps < 0) return null
  const l = linkOf(k, x)
  if (!l || depth > MAX_DEPTH) return null
  memo.set(x, null)
  const out: VV = {}
  for (const p of l[1]) {
    const u = aboveOf(k, baseOf(p), t, memo, depth + 1)
    if (!u) return null
    for (const tag in u) if (u[tag] > own(out, tag)) out[tag] = u[tag]
    for (const tag in p) if (!tag.startsWith(BASE) && p[tag] > own(out, tag)) out[tag] = p[tag]
    let n = 1
    for (const _ in u) n++
    for (const _ in p) n++
    if ((steps -= n) < 0) return null
  }
  memo.set(x, out)
  return out
}
// `a` holds no change that `b` doesn't: `a` is `b` or older (only when that is certain, and shown within its work).
export function leq(k: Known, a: VV, b: VV): boolean {
  const A = baseOf(a)
  const B = baseOf(b)
  if (A !== B && takeLeft <= 0) return false // this take's work is spent: not shown
  const ra = runsOf(a)
  const hi = runsJoin(lowerOf(k, B), runsOf(b))
  if (A === B) return runsLeq(ra, hi)
  steps = Math.min(LEQ_STEPS, takeLeft)
  const start = steps
  try {
    const below = belowOf(k, B)
    // The usual case first: `a`'s own baseline is one `b` is made of.
    if (below.includes(A) && runsLeq(ra, hi)) return true
    for (const t of below) {
      if (t === A || steps < 0) continue
      const u = aboveOf(k, A, t, new Map())
      if (u && steps >= 0 && runsLeq(runsJoin(u, ra), hi)) return true
    }
    return false
  } finally {
    takeLeft -= start - Math.max(steps, 0)
  }
}
// Whether two versions can be placed against each other here at all: on the same baseline, or on baselines this PC
// knows share one. Two that can't are a clash because neither can be shown older, not because both were changed: one
// may simply be an older copy put back (the owner's card says so, MAIL_BOTH).
export function related(k: Known, a: VV, b: VV): boolean {
  const A = baseOf(a)
  const B = baseOf(b)
  if (A === B) return true
  const bb = new Set(belowOf(k, B))
  return belowOf(k, A).some((x) => !!x && bb.has(x))
}
// `a` against `b`: the same version, older, newer, or made apart from it ('both': each holds a change the other
// doesn't, or which is newer can't be shown).
export type Order = 'same' | 'before' | 'after' | 'both'
export const order = (k: Known, a: VV, b: VV): Order => {
  const x = leq(k, a, b)
  const y = leq(k, b, a)
  return x && y ? 'same' : x ? 'before' : y ? 'after' : 'both'
}
// Run tags a baseline already holds are left out (the same version, written shorter).
function short(k: Known, v: VV): VV {
  const b = baseOf(v)
  if (!b) return { ...v }
  const low = lowerOf(k, b)
  const runs: VV = {}
  for (const [t, n] of Object.entries(runsOf(v))) if (n > own(low, t)) runs[t] = n
  return withBase(b, runs)
}
// Two ways of writing the same version: the one both PCs keep (the more folded, then the shorter, then by its text).
function canon(k: Known, x: VV, y: VV): VV {
  const bx = baseOf(x)
  const by = baseOf(y)
  if (bx !== by) {
    if (belowOf(k, by).includes(bx)) return y
    if (belowOf(k, bx).includes(by)) return x
  }
  const nx = Object.keys(x).length
  const ny = Object.keys(y).length
  if (nx !== ny) return nx < ny ? x : y
  return vvKey(x) <= vvKey(y) ? x : y
}
// The two together: a version holding every change of both. Written on the baseline of one when the other's is below
// it; otherwise a new baseline joining both (the same id on any PC that joins the same two).
function join2(k: Known, x: VV, y: VV): VV {
  const xy = leq(k, x, y)
  const yx = leq(k, y, x)
  if (xy) return yx ? canon(k, x, y) : y
  if (yx) return x
  const bx = baseOf(x)
  const by = baseOf(y)
  if (belowOf(k, by).includes(bx)) return short(k, withBase(by, runsJoin(runsOf(x), runsOf(y))))
  if (belowOf(k, bx).includes(by)) return short(k, withBase(bx, runsJoin(runsOf(x), runsOf(y))))
  const parts = sortParts([x, y])
  const id = linkId(k.sid, parts)
  k.lin[id] = [k.sid, parts]
  return withBase(id, {})
}
export const join = (k: Known, ...list: VV[]): VV => list.reduce((x, y) => join2(k, x, y), {} as VV)
// A version every PC held, as one baseline (the same id on each PC that folds it).
function fold(k: Known, v: VV): VV {
  const parts = [v]
  const id = linkId(k.sid, parts)
  k.lin[id] = [k.sid, parts]
  return withBase(id, {})
}
// The most of one run's changes a version is known to hold (its own tags and its baseline's).
const mostOf = (k: Known, v: VV, tag: string): number => Math.max(own(runsOf(v), tag), own(lowerOf(k, baseOf(v)), tag))
// A removal covers this version: the owner removed this version or a newer one.
const covers = (k: Known, g: { vv: VV } | undefined, v: VV): boolean => !!g && leq(k, v, g.vv)
// The baselines a version needs to be placed: its own and what it is made of, nearest first.
function linksFor(lin: Lin, sid: string, starts: VV[], max: number): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const queue = starts
    .filter((v) => v && typeof v === 'object')
    .map(baseOf)
    .filter(Boolean)
  while (queue.length && out.length < max) {
    const id = queue.shift()!
    if (seen.has(id)) continue
    seen.add(id)
    const l = Object.prototype.hasOwnProperty.call(lin, id) ? lin[id] : undefined
    if (!l || l[0] !== sid) continue
    out.push(id)
    for (const p of l[1]) queue.push(baseOf(p))
  }
  return out.filter(Boolean)
}
const digestOf = (salt: string, items: [string, string, string][], gone: Record<string, { vv: VV }>): string =>
  keyed(salt, {
    i: [...items].sort(byKey((x) => x[0])),
    g: Object.entries(gone)
      .map(([sid, g]) => [sid, vvKey(g.vv)])
      .sort(byKey((x) => String(x[0])))
  })

export const countWords = (n: number, m: number): string => `${n} mail domain${n === 1 ? '' : 's'} and ${m} account${m === 1 ? '' : 's'}`

// ---- Checking what arrived (a synced PC's data is still checked like any other) ----

// sendAs: as many as a domain inbox routes (its inbox account sends as each of its addresses, mailInboxCore.ts).
const LIMIT = { domains: 50, accounts: 200, gone: 1000, text: 400, list: 500, secret: 4096, sendAs: 500 }
const str = (v: unknown, max = LIMIT.text): string | null => (typeof v === 'string' && v.length <= max ? v : null)
const DOMAIN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/
const ADDRESS = /^[^\s@]{1,128}@[a-z0-9.-]{1,253}$/i
const SECURITY = new Set(['tls', 'starttls'])
const HEX32 = /^[a-f0-9]{32}$/
const MAX_VER = 2 ** 52
// A version's PC and run: the start of Evani.Link's id of that PC and that run's own random tag (`self`).
const REPLICA = /^[0-9a-f]{16}-[0-9a-f]{16}$/
const PC = /^[0-9a-f]{64}$/
// A version names each PC and run that changed that item since its baseline: once every PC holds the same version
// they are folded away (`fold`), so a version this long is one no PC makes in use; it is refused alone (`fromWire`).
const VV_PCS = 256
const BASE_KEY = /^b:[0-9a-f]{32}$/
function vvIn(v: unknown): VV | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const keys = Object.keys(v)
  if (keys.length > VV_PCS) return null
  const out: VV = {}
  let bases = 0
  for (const k of keys) {
    const n = (v as Record<string, unknown>)[k]
    if (BASE_KEY.test(k)) {
      if (n !== 1 || ++bases > 1) return null
    } else if (!REPLICA.test(k) || !Number.isSafeInteger(n) || (n as number) < 1 || (n as number) > MAX_VER) return null
    out[k] = n as number
  }
  return out
}
// What a baseline is made of, as it arrived: each is checked against its id (a hash of exactly that); one that isn't
// right is left out (a copy on it can't then be placed: a clash, never older or newer). Honest baselines are made of
// one version (a fold), two (a join), or one and what the other PCs last had (a fold made here alone, `foldAlone`); a
// PC sends at most `LINKS_KEPT` of one item's. An answer with more than that (or more in all than one PC sends) isn't
// mail sync's: it is refused whole, before any of it is hashed (null), so a tangled history can't hold Evani.App up.
const LINK_PARTS = 3
const LINKS_KEPT = 24 // baselines kept per item, the nearest first (enough to place its last versions here)
const LINKS_IN = 3000
function linIn(v: unknown): Lin | null {
  const out: Lin = {}
  if (v === undefined) return out
  if (!Array.isArray(v) || v.length > LINKS_IN) return null
  const per = new Map<unknown, number>()
  for (const x of v) {
    if (!Array.isArray(x) || !Array.isArray(x[2]) || x[2].length > LINK_PARTS) return null
    const n = (per.get(x[1]) ?? 0) + 1
    if (n > LINKS_KEPT) return null
    per.set(x[1], n)
  }
  for (const x of v) {
    if (!Array.isArray(x) || x.length !== 3 || typeof x[0] !== 'string' || !HEX32.test(x[0]) || typeof x[1] !== 'string' || !HEX32.test(x[1])) continue
    if (!Array.isArray(x[2]) || x[2].length < 1 || x[2].length > LINK_PARTS || Object.prototype.hasOwnProperty.call(out, x[0])) continue
    const parts = x[2].map(vvIn)
    if (parts.some((p) => !p) || linkId(x[1], parts as VV[]) !== x[0]) continue
    out[x[0]] = [x[1], sortParts(parts as VV[])]
  }
  return out
}

function serverOf(v: any): MailServer | null {
  const host = str(v?.host, 253)
  if (!host || !/^[a-z0-9.-]+$/.test(host) || !Number.isInteger(v?.port) || v.port < 1 || v.port > 65535 || !SECURITY.has(v?.security)) return null
  return { host, port: v.port, security: v.security }
}

function strings(v: unknown, max = LIMIT.list): string[] | null {
  if (!Array.isArray(v) || v.length > max) return null
  const out = v.map((x) => str(x))
  return out.every((x) => x !== null) ? (out as string[]) : null
}

function inboxIn(v: any): SyncedInbox | null {
  if (!v || typeof v !== 'object') return null
  const addresses = strings(v.addresses)
  if (!addresses || !SETTLED.includes(v.state)) return null
  const out: SyncedInbox = { addresses, state: v.state }
  if (v.account !== undefined) {
    if (!str(v.account) || !ADDRESS.test(v.account)) return null
    out.account = v.account
  }
  for (const k of ['cfAccountId', 'namespaceId', 'script'] as const) {
    if (v[k] === undefined) continue
    const s = str(v[k], 200)
    if (!s) return null
    out[k] = s
  }
  if (v.mailHost !== undefined) {
    if (!['cloudflare', 'microsoft', 'google', 'other', 'none'].includes(v.mailHost)) return null
    out.mailHost = v.mailHost
  }
  if (v.workerVersion !== undefined) {
    if (!Number.isSafeInteger(v.workerVersion)) return null
    out.workerVersion = v.workerVersion
  }
  if (v.needsSwitch !== undefined) {
    if (typeof v.needsSwitch !== 'boolean') return null
    out.needsSwitch = v.needsSwitch
  }
  if (v.forwards !== undefined) {
    if (!v.forwards || typeof v.forwards !== 'object' || Array.isArray(v.forwards) || Object.keys(v.forwards).length > LIMIT.list) return null
    const f: Record<string, string[]> = {}
    for (const [k, list] of Object.entries(v.forwards)) {
      const l = strings(list, 50)
      if (!str(k) || !l) return null
      f[k] = l
    }
    out.forwards = f
  }
  if (v.skipped !== undefined) {
    if (!Array.isArray(v.skipped) || v.skipped.length > LIMIT.list) return null
    const s = v.skipped.map((x: any) => (str(x?.address) !== null && str(x?.why) !== null ? { address: x.address, why: x.why } : null))
    if (s.some((x: unknown) => !x)) return null
    out.skipped = s
  }
  if (v.backup !== undefined) {
    const b = v.backup
    if (!b || !Number.isSafeInteger(b.at) || !Array.isArray(b.records) || b.records.length > LIMIT.list) return null
    const records = b.records.map((r: any) => {
      if (!r || !str(r.id, 100) || !str(r.type, 20) || str(r.name, 300) === null || str(r.content, 2048) === null) return null
      const rec: any = { id: r.id, type: r.type, name: r.name, content: r.content }
      if (r.priority !== undefined) {
        if (!Number.isSafeInteger(r.priority)) return null
        rec.priority = r.priority
      }
      if (r.ttl !== undefined) {
        if (!Number.isSafeInteger(r.ttl)) return null
        rec.ttl = r.ttl
      }
      if (r.proxied !== undefined) {
        if (typeof r.proxied !== 'boolean') return null
        rec.proxied = r.proxied
      }
      return rec
    })
    if (records.some((r: unknown) => !r)) return null
    const created = b.created === undefined ? undefined : strings(b.created)
    if (b.created !== undefined && !created) return null
    out.backup = { at: b.at, records, ...(created ? { created } : {}) }
  }
  return out
}

function senderIn(v: any): DomainSender | null {
  const host = str(v?.host, 253)
  if (v?.route !== 'ses-smtp' || !host || !/^[a-z0-9.-]+$/.test(host) || !Number.isInteger(v.port) || v.port < 1 || v.port > 65535) return null
  if (!SECURITY.has(v.security) || typeof v.sandbox !== 'boolean' || !Number.isSafeInteger(v.at)) return null
  return { route: 'ses-smtp', host, port: v.port, security: v.security, sandbox: v.sandbox, at: v.at, ...(str(v.region, 40) ? { region: v.region } : {}) }
}

const PROVIDERS = new Set(['gmail', 'outlook', 'icloud', 'yahoo', 'fastmail', 'gmail-google', 'other', 'cloudflare'])

// An item that arrived and wasn't taken because it was out of shape (or too long): named to the owner, never quietly.
export interface Refused {
  kind: Kind
  name: string // '' when its name itself can't be shown
  long?: true // its version was too long to take (made by an older Evani.App, which didn't shorten it by itself)
}
// A name fit to show the owner: a domain's or an address's characters only (anything else: '').
const shown = (v: unknown): string => (typeof v === 'string' && /^[a-z0-9@._+-]{1,120}$/i.test(v.trim()) ? low(v) : '')

function domainIn(d: any, secrets: any, secret: (v: unknown) => string | null): { domain: SyncedDomain; token: string; sender?: SenderSecret } | null {
  const domain = str(d?.domain, 253)
  if (!domain || domain !== low(domain) || !DOMAIN.test(domain)) return null
  const zoneId = str(d.zoneId, 64)
  if (!zoneId || !/^[A-Za-z0-9_-]{1,64}$/.test(zoneId)) return null
  const token = secret(secrets?.tokens?.[domain])
  if (!token) return null
  const out: SyncedDomain = { domain, zoneId }
  if (d.inbox !== undefined) {
    const inbox = inboxIn(d.inbox)
    if (!inbox) return null
    out.inbox = inbox
  }
  if (d.sender === undefined) return { domain: out, token }
  const sender = senderIn(d.sender)
  const s = secrets?.senders?.[domain]
  if (!sender || !secret(s?.user) || !secret(s?.password)) return null
  out.sender = sender
  return { domain: out, token, sender: { user: s.user, password: s.password } }
}

function accountIn(a: any, secrets: any, secret: (v: unknown) => string | null): { account: SyncedAccount; password?: string } | null {
  const address = str(a?.address, 260)
  if (!address || !ADDRESS.test(address)) return null
  const imap = serverOf(a.imap)
  const smtp = serverOf(a.smtp)
  const sendAs = strings(a.sendAs, LIMIT.sendAs)
  if (!imap || !smtp || !sendAs || str(a.name, 80) === null || !str(a.username, 260) || typeof a.saveSent !== 'boolean' || !PROVIDERS.has(a.provider)) return null
  let password: string | undefined
  if (a.domain !== undefined) {
    if (a.provider !== 'cloudflare' || a.signIn !== 'cloudflare' || typeof a.domain !== 'string' || !DOMAIN.test(a.domain)) return null
  } else {
    if (a.provider === 'cloudflare' || a.signIn !== 'password') return null
    password = secret(secrets?.passwords?.[low(address)]) ?? undefined
    if (!password) return null
  }
  const acc: SyncedAccount = { address, name: a.name, provider: a.provider, signIn: a.signIn, username: a.username, imap, smtp, sendAs, saveSent: a.saveSent, ...(a.domain ? { domain: a.domain } : {}) }
  if (isRetiredAccount({ provider: acc.provider, signIn: acc.signIn, address: acc.address, ...(acc.domain ? { cloudflare: {} } : {}) })) return null
  return { account: acc, ...(password ? { password } : {}) }
}

// The set and sign-ins another PC sent, checked item by item: an item out of shape (a missing sign-in, a retired
// account, a bad name, one too many) is refused alone and named (`refused`); the rest is taken. Null only when what
// arrived isn't a set at all. A domain's inbox may name an account, and an inbox account its domain, that the set
// doesn't hold (the other PC kept it back, or it was refused): that part waits here until it comes.
export function setIn(raw: any): { set: MailSyncSet; secrets: MailSyncSecrets; refused: Refused[] } | null {
  const set: MailSyncSet = { domains: [], accounts: [] }
  const secrets: MailSyncSecrets = { tokens: {}, senders: {}, passwords: {} }
  const refused: Refused[] = []
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.set?.domains) || !Array.isArray(raw.set?.accounts) || !raw.secrets || typeof raw.secrets !== 'object') return null
  const secret = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 && v.length <= LIMIT.secret ? v : null)
  for (const [i, d] of raw.set.domains.entries()) {
    const got = i < LIMIT.domains ? domainIn(d, raw.secrets, secret) : null
    if (!got || set.domains.some((x) => x.domain === got.domain.domain)) {
      refused.push({ kind: 'domain', name: shown(d?.domain) })
      continue
    }
    secrets.tokens[got.domain.domain] = got.token
    if (got.sender) secrets.senders[got.domain.domain] = got.sender
    set.domains.push(got.domain)
  }
  for (const [i, a] of raw.set.accounts.entries()) {
    const got = i < LIMIT.accounts ? accountIn(a, raw.secrets, secret) : null
    if (!got || set.accounts.some((x) => low(x.address) === low(got.account.address))) {
      refused.push({ kind: 'account', name: shown(a?.address) })
      continue
    }
    if (got.password) secrets.passwords[low(got.account.address)] = got.password
    set.accounts.push(got.account)
  }
  set.domains.sort(byKey((x) => x.domain))
  set.accounts.sort(byKey((x) => low(x.address)))
  return { set, secrets, refused }
}

// What travels, sealed: the items (as a set with their sign-ins, and each one's sync name and version), the owner's
// removals, and what the baselines of those versions are made of (`lin`: [id, sync name, parts], the nearest first).
interface Wire {
  v: 5
  set: MailSyncSet
  secrets: MailSyncSecrets
  ids: { domains: Record<string, [string, VV]>; accounts: Record<string, [string, VV]> }
  gone: [string, VV, Kind, string][]
  lin: [string, string, VV[]][]
  // When each item (by sync name) was last changed or removed on the PC that sends it, by its own clock. Shown on the
  // owner's clash card as that PC's own record; never used to decide anything.
  at?: Record<string, number>
}

// Per item, as many as are kept (`LINKS_KEPT`): enough for a PC many folds behind, or put back from a backup that many
// changes ago, to place a copy itself. The nearest of every item go first; farther ones only while they fit.
const WIRE_LINKS_ALL = LINKS_IN
const WIRE_LINK_BYTES = 60_000

export function toWire(items: Item[], gone: Gone[], lin: Lin = {}, at: Record<string, number> = {}): Wire {
  const w: Wire = { v: 5, set: { domains: [], accounts: [] }, secrets: { tokens: {}, senders: {}, passwords: {} }, ids: { domains: {}, accounts: {} }, gone: [], lin: [] }
  const need = new Map<string, VV[]>()
  const wants = (sid: string, v: VV) => (need.get(sid) ?? need.set(sid, []).get(sid)!).push(v)
  for (const it of items) {
    if (it.kind === 'domain' && it.domain && it.token) {
      w.set.domains.push(it.domain)
      w.secrets.tokens[it.name] = it.token
      if (it.sender) w.secrets.senders[it.name] = { user: it.sender.user, password: it.sender.password }
      w.ids.domains[it.name] = [it.sid, it.vv]
    } else if (it.kind === 'account' && it.account) {
      w.set.accounts.push(it.account)
      if (it.password) w.secrets.passwords[it.name] = it.password
      w.ids.accounts[it.name] = [it.sid, it.vv]
    } else continue
    wants(it.sid, it.vv)
  }
  w.gone = gone.map((g) => [g.sid, g.vv, g.kind, g.name])
  for (const g of gone) wants(g.sid, g.vv)
  const sent = new Set<string>()
  const lists = [...need].map(([sid, list]) => linksFor(lin, sid, list, LINKS_KEPT))
  let bytes = 0
  for (let i = 0; i < LINKS_KEPT; i++)
    for (const list of lists) {
      const id = list[i]
      if (!id || sent.has(id) || sent.size >= WIRE_LINKS_ALL) continue
      const size = stable(lin[id]).length + 40
      if (i > 0 && bytes + size > WIRE_LINK_BYTES) continue
      bytes += size
      sent.add(id)
      w.lin.push([id, lin[id][0], lin[id][1]])
    }
  const times: Record<string, number> = {}
  for (const sid of need.keys()) if (Number.isSafeInteger(at[sid]) && at[sid] > 0) times[sid] = at[sid]
  if (Object.keys(times).length) w.at = times
  return w
}

// What another PC sent, checked item by item: an item whose sync name or version is out of shape (or too long) is
// refused alone and named; so is one out of shape in itself (`setIn`). Null only when it isn't mail sync's answer at
// all (another form, or not one): then none of it is taken.
export function fromWire(raw: any): { items: Item[]; gone: Gone[]; lin: Lin; refused: Refused[]; at: Record<string, number> } | null {
  if (!raw || raw.v !== 5 || !raw.ids || typeof raw.ids !== 'object' || !Array.isArray(raw.gone)) return null
  // Checked first: a history over the limits refuses the whole answer quickly (`linIn`).
  const lin = linIn(raw.lin)
  if (!lin) return null
  const got = setIn(raw)
  if (!got) return null
  const refused = [...got.refused]
  // A version with more run tags than any PC keeps (an older Evani.App there let it grow): refused alone, and said so.
  const tooLong = (x: unknown): boolean => Array.isArray(x) && x.length === 2 && !!x[1] && typeof x[1] === 'object' && !Array.isArray(x[1]) && Object.keys(x[1]).length > VV_PCS
  const idOf = (o: unknown, n: string): [string, VV] | null => {
    const x = o && typeof o === 'object' && !Array.isArray(o) && Object.prototype.hasOwnProperty.call(o, n) ? (o as Record<string, unknown>)[n] : undefined
    const vv = Array.isArray(x) && x.length === 2 ? vvIn(x[1]) : null
    return Array.isArray(x) && typeof x[0] === 'string' && HEX32.test(x[0]) && vv ? [x[0], vv] : null
  }
  const longOf = (o: unknown, n: string): boolean => !!o && typeof o === 'object' && !Array.isArray(o) && Object.prototype.hasOwnProperty.call(o, n) && tooLong((o as Record<string, unknown>)[n])
  const items: Item[] = []
  const sids = new Set<string>()
  for (const domain of got.set.domains) {
    const id = idOf(raw.ids.domains, domain.domain)
    if (!id || sids.has(id[0])) {
      refused.push({ kind: 'domain', name: domain.domain, ...(longOf(raw.ids.domains, domain.domain) ? { long: true as const } : {}) })
      continue
    }
    sids.add(id[0])
    items.push({ sid: id[0], vv: id[1], kind: 'domain', name: domain.domain, domain, token: got.secrets.tokens[domain.domain], ...(got.secrets.senders[domain.domain] ? { sender: got.secrets.senders[domain.domain] } : {}) })
  }
  for (const account of got.set.accounts) {
    const name = low(account.address)
    const id = idOf(raw.ids.accounts, name)
    if (!id || sids.has(id[0])) {
      refused.push({ kind: 'account', name, ...(longOf(raw.ids.accounts, name) ? { long: true as const } : {}) })
      continue
    }
    sids.add(id[0])
    items.push({ sid: id[0], vv: id[1], kind: 'account', name, account, ...(got.secrets.passwords[name] ? { password: got.secrets.passwords[name] } : {}) })
  }
  // A removal out of shape is left out (its item then simply stays here); the first for each sync name counts.
  const gone = new Map<string, Gone>()
  for (const g of raw.gone.slice(0, LIMIT.gone)) {
    const vv = Array.isArray(g) && g.length === 4 ? vvIn(g[1]) : null
    if (!vv || typeof g[0] !== 'string' || !HEX32.test(g[0]) || (g[2] !== 'domain' && g[2] !== 'account') || gone.has(g[0])) continue
    const name = str(g[3], 260)
    if (!name || name !== low(name) || !(g[2] === 'domain' ? DOMAIN : ADDRESS).test(name)) continue
    gone.set(g[0], { sid: g[0], vv, kind: g[2], name })
  }
  // When each was last changed there (shown only): a time out of shape is left out, never the item.
  const at: Record<string, number> = {}
  const rawAt = raw.at && typeof raw.at === 'object' && !Array.isArray(raw.at) ? raw.at : {}
  for (const sid of [...items.map((i) => i.sid), ...gone.keys()]) {
    const t = Object.prototype.hasOwnProperty.call(rawAt, sid) ? rawAt[sid] : undefined
    if (Number.isSafeInteger(t) && t > 0 && t < 2 ** 47) at[sid] = t
  }
  return { items, gone: [...gone.values()], lin, refused, at }
}

// Every sign-in in what arrived, for the masks (they are masked before any of them is saved here).
export function secretValues(items: Content[]): string[] {
  const out: string[] = []
  for (const it of items) for (const v of [it.token, it.password, it.sender?.user, it.sender?.password]) if (typeof v === 'string' && v.length > 0) out.push(v)
  return out
}

// ---- Sealing for one exchange ----

const b64 = (b: Buffer): string => b.toString('base64')
const B64 = /^[A-Za-z0-9+/]{1,}={0,2}$/

export interface AskKey {
  pub: string // base64 DER (SPKI) of a fresh X25519 public key
  priv: KeyObject
}

export function newAskKey(): AskKey {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  return { pub: b64(publicKey.export({ format: 'der', type: 'spki' }) as Buffer), priv: privateKey }
}

function publicKeyOf(v: unknown): KeyObject | null {
  if (typeof v !== 'string' || v.length > 200 || !B64.test(v)) return null
  try {
    const k = createPublicKey({ key: Buffer.from(v, 'base64'), format: 'der', type: 'spki' })
    return k.asymmetricKeyType === 'x25519' ? k : null
  } catch {
    return null
  }
}

// What both PCs bind into the key and the seal: the exchange, who seals, who opens, and both public keys.
const context = (ask: string, from: string, to: string, epk: string, pub: string): string => ['evani.mail-sync/5', ask, from, to, epk, pub].join('\n')

export interface Sealed {
  epk: string
  iv: string
  ct: string
  tag: string
}

export function seal(plain: string, o: { ask: string; from: string; to: string; pub: string }): Sealed | null {
  const theirs = publicKeyOf(o.pub)
  if (!theirs) return null
  const mine = generateKeyPairSync('x25519')
  const epk = b64(mine.publicKey.export({ format: 'der', type: 'spki' }) as Buffer)
  const ctx = context(o.ask, o.from, o.to, epk, o.pub)
  const key = Buffer.from(hkdfSync('sha256', diffieHellman({ privateKey: mine.privateKey, publicKey: theirs }), Buffer.from(o.ask, 'hex'), ctx, 32))
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  c.setAAD(Buffer.from(ctx))
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()])
  return { epk, iv: b64(iv), ct: b64(ct), tag: b64(c.getAuthTag()) }
}

export function unseal(s: Sealed, o: { ask: string; from: string; to: string; key: AskKey }): string | null {
  try {
    const theirs = publicKeyOf(s.epk)
    if (!theirs) return null
    const ctx = context(o.ask, o.from, o.to, s.epk, o.key.pub)
    const key = Buffer.from(hkdfSync('sha256', diffieHellman({ privateKey: o.key.priv, publicKey: theirs }), Buffer.from(o.ask, 'hex'), ctx, 32))
    const iv = Buffer.from(s.iv, 'base64')
    const tag = Buffer.from(s.tag, 'base64')
    if (iv.length !== 12 || tag.length !== 16) return null
    const d = createDecipheriv('aes-256-gcm', key, iv)
    d.setAAD(Buffer.from(ctx))
    d.setAuthTag(tag)
    return Buffer.concat([d.update(Buffer.from(s.ct, 'base64')), d.final()]).toString('utf8')
  } catch {
    return null
  }
}

// ---- The exchange between PCs ----

export type MailLineKind = 'same' | 'clash' | 'waiting' | 'failed'
export interface MailLine {
  kind: MailLineKind
  line: string
}

export interface MailSyncDeps {
  store: MailSyncStore
  me(): string // this PC's id ('' while Evani.Link hasn't said)
  // The PCs this project is synced with now, linked and signed in to the same Evani account (the engine decides).
  peers(projectId: string): { pc: string; name: string }[]
  projects(): string[] // the projects synced with at least one PC
  bound(projectId: string): string[] // the PCs a project is synced with now, linked or not
  send(pc: string, projectId: string, body: object): Promise<boolean> // over the sync channel, to that PC only
  load(): unknown // this PC's sync records, read from the encrypted file (throws while it can't be read yet)
  save(v: unknown): void
  now(): number
  newId(): string // 32 hex digits
  notify(projectId: string, key: string, text: string): void // one plain message in the project's chat
  // Sign-ins that arrived are masked in logs and agent transcripts at once, before any of them is saved here.
  mask(values: string[]): void
  applied(projectId: string, what: string): void // the Mail tab looks again, masks are refreshed from the store
  changed(projectId: string): void // the Sync with… window looks again
  // An account that goes here: its connection is closed and its unsent outbox dropped. This PC's own copy of its mail
  // (the cache, imported mail, Focus notes, rules, saved folder records) stays: that never came from the other PC.
  closeAccount?(accountId: string): void
  projectName(projectId: string): string | null // null: the project is gone
  // The owner's own card: "Remove them" / "Keep them". 'unseen': nobody answered it (no chat, Evani.App closing): asked
  // again at the next start. Nothing is removed without his click.
  offerRemove(projectId: string, words: { label: string; detail: string }): Promise<'yes' | 'no' | 'unseen'>
  // The owner's own card on a clash (MAIL_BOTH): "Use <the other PC>’s" ('theirs') / "Use this PC’s" ('mine').
  // 'unseen': nobody answered it (or it was taken away, `signal`: the clash was settled on the other PC); asked again
  // at the next start while the clash stands. Nothing changes on either PC until his click.
  // `recommend`: 'theirs': the other PC's is the safer pick (this PC's own evidence shows its copy is older, put back
  // from a backup); 'none': neither is suggested (which is newer can't be told for certain here).
  askWhich(projectId: string, words: { label: string; detail: string; theirs: string; recommend: 'theirs' | 'none' }, signal: AbortSignal): Promise<'mine' | 'theirs' | 'unseen'>
  log(line: string): void
}

// This PC's record of one item: its version and its content's hash when it was last looked at here. `is`:
//  'partial': a take of version `of` from another PC failed part-way through it: this copy is never sent and any copy
//    from elsewhere is newer; `vv` is the version it had before. Changed here since (its hash moved): a change made
//    here on top of `vv`, so the owner's own fix is never overwritten by the retry (it is newer, or a clash).
//  'old': the mail list was replaced underneath (an older copy put back) and this copy isn't one of the versions it
//    remembers (`was`): it is older than `vv` or made of changes never sent; it is sent as older than any copy, and a
//    copy from elsewhere at least as new as `vv` replaces it; any other different copy is a clash.
// `was`: this item's last versions here, with their contents' hashes, so a copy put back is known as the version it was.
interface ItemRec {
  vv: VV
  h: string
  is?: 'partial' | 'old'
  of?: VV
  was?: [VV, string][]
}
const WAS_KEPT = 8
// The versions an item had here, with the one it has now if it is whole (for the record that follows it).
const pastOf = (e: ItemRec | undefined): [VV, string][] => (e ? [...(e.was ?? []), ...(e.is ? [] : [[e.vv, e.h] as [VV, string]])].slice(-WAS_KEPT) : [])
// Two versions of one item made apart, this PC's and another PC's (or a removal and a change made apart from it):
// neither is changed until the owner picks one on his card. `mine`/`theirs` null: removed on that PC (`gone` is the
// removal's version). `pick`: he picked the other PC's: it is taken at the next take from it.
interface Clash {
  id: string
  kind: Kind
  name: string
  pc: string
  mine: VV | null
  theirs: VV | null
  gone?: VV
  pick?: 'theirs'
  // This PC's copy is older, from this PC's own evidence only: its mail list was put back underneath and this copy
  // wasn't changed here since (`is: 'old'`). Never from what another PC says (MAIL_BOTH).
  older?: true
  // Neither can be told newer: the two can't be placed against each other, or that PC heard of later saves of these
  // records (they may have been put back here): neither is suggested (MAIL_BOTH).
  unsure?: true
  // When each copy was last changed (or removed) on its own PC, by that PC's clock: shown only, never used to decide.
  mineAt?: number
  theirsAt?: number
}
interface ProjRec {
  list?: { id: string; gen: number; sid: string; sgen: number } // the mail list and saved sign-ins as last looked at
  items: Record<string, ItemRec>
  gone: Record<string, { vv: VV; kind: Kind; name: string }> // the owner's removals: made here, or taken from another PC
  // When each item last changed (or was removed) here, by this PC's clock, by sync name: shown on the clash card only.
  at?: Record<string, number>
  both?: Record<string, Clash> // the clashes waiting for the owner, by sync name
  // What the baselines of the versions above are made of, by id (folds made here or taken with a copy). Only the
  // nearest few of each item are kept (`LINKS_KEPT`): an older one forgotten only means a copy that old can't be
  // placed any more (a clash), never older or newer.
  lin?: Lin
}
// An item of the other PC's that wasn't taken here, and why (it isn't "missing" while that still holds).
interface Skip {
  why: 'clash' | 'same' | 'moved' | 'other' | 'reset' | 'needs-domain' | 'held'
  kind: Kind
  name: string
  h?: string // 'same': its content hash
  domain?: string // 'needs-domain': its domain's name and (when the other PC sent it) sync name
  domainSid?: string
}
// What was copied here from a PC (sign-ins written by sync): its sign-ins' fingerprint, so the card removes only a copy.
interface Copy {
  kind: Kind
  name: string
  f: string
}
interface PairRec {
  have?: Record<string, VV> // the other PC's items (sync name: version) at the last take
  seen?: string // the other PC's state at the last take, hashed here
  told?: string // this PC's state the other PC last took
  skip?: Record<string, Skip>
  clash?: string[] // names that are different on both PCs: neither was changed
  failed?: { at: number; why: string } // a take here that failed part-way (tried again shortly)
  unread?: { at: number } // its answer couldn't be opened or read here: none of it was taken (asked again hourly)
  refused?: string[] // its items that were refused here (out of shape or too long): the rest was taken
  // How this PC's own mail fared there, from its answer: it couldn't take all of it just then (tried again shortly),
  // or it refused some of it, or all (`whole`).
  there?: { at: number; why: 'failed' | 'refused' | 'unread' }
  waiting?: { at: number; why: Busy }
  retryAt?: number // a take that didn't take everything is tried again from then on
  name?: string // the other PC's name, for the card once the sync has ended
  copied?: Record<string, Copy>
  heard?: Mark // the other PC's records as last heard of (the highest save count of those records)
  forgot?: number // the count heard when its records were last found gone back (said, and asked again, once for it)
  // That PC heard of a later save of these records than they have (they were put back here, from a backup): its
  // next take's cards suggest neither copy (only for this project and this PC).
  back?: number
}
// A PC's sync records, as it tells them with each message: which records (a hash of their salt: started afresh is
// another) and how many times they were saved.
// `k`: a tag only the PC whose records they are can make (a hash of their salt and the count), so a count another PC
// says back is believed only if this PC really sent it once: none can make up a count it never heard.
interface Mark {
  r: string
  g: number
  k?: string
}
const markIn = (v: any): Mark | null =>
  v && typeof v === 'object' && typeof v.r === 'string' && HEX32.test(v.r) && Number.isSafeInteger(v.g) && v.g >= 0 && v.g <= MAX_VER ? { r: v.r, g: v.g, ...(typeof v.k === 'string' && HEX32.test(v.k) ? { k: v.k } : {}) } : null
// Sign-ins copied from a PC this project is no longer synced with: the owner's card offers to remove them here.
interface LeftRec {
  projectId: string
  pc: string
  name: string
  copied: Record<string, Copy>
  at: number
}
// This PC's sync records. No change counter is kept here: each run counts its own changes under a tag of its own
// (`self` in `createMailSync`), so records put back from a backup, or that couldn't be saved, never make it count again.
interface Saved {
  v: 5
  salt: string
  // How many times these records were saved: the other PC says back the highest it heard (`Mark`), so records put
  // back from a backup (this count went back) are noticed, and an older copy is said to look older on the card.
  gen?: number
  projects: Record<string, ProjRec>
  pairs: Record<string, PairRec>
  left?: Record<string, LeftRec>
}

// A version with more run tags than this is folded here alone (`foldAlone`), whatever the other PCs hold: a PC away
// for months never comes back to one too long to take.
const ALONE_RUNS = 16
const ASK_MS = 5 * 60_000 // an ask's private key is kept at most this long
const POKE_GAP_MS = 20_000 // a change is told at most this often to one PC
const RETRY_MS = 10 * 60_000 // the same thing is told or asked again at most this often
const FAILED_RETRY_MS = 60_000 // a take that failed part-way is tried again after this
const ASK_ANYWAY_MS = 60 * 60_000 // each synced PC is asked at least this often (and once in each run)
const PER_10_MIN = 30 // pokes, asks and answers taken from one PC in ten minutes
const MSGS_10_MIN = 600 // mail messages of any kind looked at from one PC in ten minutes (a flood past it is dropped)
const HEARD_SAVE_MS = 60_000 // what other PCs' messages say of their records is saved at most this often by itself
const MAX_PLAIN = 150_000 // a sealed payload's size before sealing (one message holds 240,000 bytes)
const ITEMS_KEPT = 2000 // item records per project (an old one forgotten: an old copy put back is no longer known)
const UNSAVED_NOTE_MS = 60 * 60_000 // records that can't be saved this long: one note in each synced project's chat
const RESULTS = new Set(['took', 'same', 'clash', 'busy', 'failed', 'refused', 'unread'])

export const MAIL_CLASH = (pc: string, names: string[] = []): string => {
  const one = names.length === 1
  const what = names.length ? `The mail settings for ${listWords(names)} are` : 'This project’s mail settings are'
  return `${what} different on ${pc} and on this PC, so neither was changed. To use one PC’s on both, remove ${one ? 'it' : 'them'} in the Mail tab on the other PC; ${one ? 'it then comes across by itself' : 'they then come across by themselves'}.`
}
const listWords = (names: string[]): string => (names.length <= 6 ? names.join(', ') : `${names.slice(0, 6).join(', ')} and ${names.length - 6} more`)
// Items from the other PC refused here (out of shape, or a version too long to take): named, once, in the chat.
const refusedWords = (names: string[]): string => {
  const shownNames = names.filter(Boolean)
  const unnamed = names.length - shownNames.length
  const list = [...shownNames, ...(unnamed ? [unnamed === 1 ? 'one item' : `${unnamed} items`] : [])]
  return listWords(list)
}
// `long`: each was refused only for a record of its changes too long to take (an older Evani.App there let it grow;
// this one shortens its own by itself, `foldAlone`), so updating that PC settles it.
export const MAIL_REFUSED = (pc: string, names: string[], long = false): string => {
  const one = names.length === 1
  const kept = `${one ? 'It wasn’t' : 'They weren’t'} changed here; the rest of this project’s mail is still kept the same on both PCs.`
  return long
    ? `The mail settings for ${refusedWords(names)} from ${pc} can’t be taken on this PC yet: ${pc} keeps too long a record of ${one ? 'its' : 'their'} changes. ${kept} Once ${pc} runs the latest Evani.App it shortens that record by itself, and ${one ? 'it then comes' : 'they then come'} across.`
    : `The mail settings for ${refusedWords(names)} from ${pc} can’t be taken on this PC: they came in a form it doesn’t take. ${kept} Updating Evani.App on both PCs usually settles it.`
}
// The whole answer from the other PC couldn't be read here: nothing was taken.
export const MAIL_UNREAD = (pc: string): string =>
  `The mail settings from ${pc} couldn’t be read on this PC, so nothing was changed here. They are asked for again every hour; updating Evani.App on both PCs usually settles it.`
// This PC's sync records couldn't be saved for an hour: mail sync is paused here, and nothing is lost.
export const MAIL_UNSAVED = (): string =>
  'Mail sync is paused on this PC: it can’t save its sync records, so this project’s mail domains and sign-ins don’t go to or come from your other PCs for now. Nothing is lost, and it carries on by itself once it can save again. A full disk, or a file another program is holding, is the usual cause.'
// When a copy was last changed, in plain words by this PC's clock ("today at 10:40", "on 19 Nov at 10:40").
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export const whenWords = (t: number, now: number): string => {
  const x = new Date(t)
  const day = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
  const hm = `${String(x.getHours()).padStart(2, '0')}:${String(x.getMinutes()).padStart(2, '0')}`
  const n = new Date(now)
  if (day(x) === day(n)) return `today at ${hm}`
  if (day(x) === day(new Date(now - 86_400_000))) return `yesterday at ${hm}`
  return `on ${x.getDate()} ${MONTHS[x.getMonth()]}${x.getFullYear() !== n.getFullYear() ? ` ${x.getFullYear()}` : ''} at ${hm}`
}
// The owner's card on a clash (SAFE-45): two versions of one item made apart, or a removal and a change made apart.
// One item; his one click picks the PC whose version both use. `theirs`: the other PC's button.
// Which card suggests a copy, and what the others show: see SAFE-45. `older` (set only from `is: 'old'`): the other
// PC's is suggested. Otherwise none is, and `mineAt`/`theirsAt` are shown, never weighed. `unsure`: neither can be
// told newer (the two can't be placed, or that PC heard of later saves of these records), so it isn't said both
// changed it.
export const MAIL_BOTH = (
  pc: string,
  c: { name: string; kind?: Kind; mine: unknown; theirs: unknown; older?: boolean; unsure?: boolean; mineAt?: number; theirsAt?: number },
  now: number = Date.now()
): { label: string; detail: string; theirs: string; recommend: 'theirs' | 'none' } => {
  const what = c.kind === 'domain' ? 'sign-ins' : 'password'
  const how =
    c.mine === null
      ? `You removed ${c.name} on this PC, and it was changed on ${pc}. “Use ${pc}’s” puts it back here as it is there; “Use this PC’s” removes it on ${pc} too.`
      : c.theirs === null
        ? `${c.name} was removed on ${pc}, and changed on this PC. “Use ${pc}’s” removes it here too; “Use this PC’s” puts it back on ${pc} as it is here.`
        : `Its mail settings were changed on ${pc} and on this PC. “Use ${pc}’s” puts ${pc}’s on both PCs; “Use this PC’s” puts this PC’s on both.`
  const picks =
    c.theirs === null
      ? `“Use ${pc}’s” removes it here too; “Use this PC’s” puts this PC’s copy back on ${pc}.`
      : `“Use ${pc}’s” puts ${pc}’s on both PCs; “Use this PC’s” puts this PC’s copy on both, ${pc}’s ${what} included.`
  // Each PC's own record of when its copy last changed: facts to help him pick, never what decides.
  const did = (removed: boolean): string => (removed ? 'was removed' : 'was last changed')
  const theirsWhen = c.theirsAt ? `${pc}’s copy ${did(c.theirs === null)} there ${whenWords(c.theirsAt, now)}, by ${pc}’s clock` : `${pc} didn’t say when its copy ${did(c.theirs === null)} there`
  const mineWhen = c.mineAt ? `this PC’s ${did(c.mine === null)} here ${whenWords(c.mineAt, now)}` : `when this PC’s ${did(c.mine === null)} here isn’t known`
  const timesLine = `${theirsWhen}; ${mineWhen}.`
  if (c.older && c.mine !== null)
    return {
      label: `This PC’s copy of ${c.name} looks older than ${pc}’s. Which one should both use?`,
      detail: `This PC’s copy looks older, restored from a backup; its ${what} may be out of date. ${picks} “Use ${pc}’s” is the safer pick: this copy wasn’t changed on this PC after it was put back. ${timesLine} Neither PC was changed, and nothing changes until you pick.`,
      theirs: pc,
      recommend: 'theirs'
    }
  if (c.unsure && c.mine !== null)
    return {
      label: `${c.name} is different on ${pc} and on this PC. Which one should both use?`,
      detail: `One of the two may be an older copy put back from a backup, and this PC can’t tell which is newer. ${picks} ${timesLine} Pick the PC where ${c.name} was last set up the way you want. Neither PC was changed, and nothing changes until you pick.`,
      theirs: pc,
      recommend: 'none'
    }
  return {
    label: `Your two PCs both changed ${c.name}. Which one should both use?`,
    detail: `${how} Both changes were made before the PCs next talked, so neither PC was changed. ${timesLine} Pick the PC where ${c.name} was last set up the way you want; nothing changes until you pick.`,
    theirs: pc,
    recommend: 'none'
  }
}
// The owner's card on a PC that keeps sign-ins copied from a PC the project is no longer synced with.
export const MAIL_LEFT = (project: string, pc: string, c: { domains: string[]; accounts: string[] }): { label: string; detail: string } => {
  const n = c.domains.length
  const m = c.accounts.length
  const what = [n ? `${n} mail domain${n === 1 ? '' : 's'}` : '', m ? `${m} email account${m === 1 ? '' : 's'}` : ''].filter(Boolean).join(' and ')
  return {
    label: `This PC still has the mail sign-ins for ${project} that were copied from ${pc}. Remove them here?`,
    detail: `${project} is no longer synced with ${pc}. Remove them takes away only the ${what} copied from it (${listWords([...c.domains, ...c.accounts])}), with their sign-ins, and only while they are still the copies: anything you set up again here yourself stays. This PC’s own mail settings, and the mail it already downloaded, stay. Nothing is removed unless you click Remove them.`
  }
}
// What the other PC is waiting for before it sends its mail ("… once <it>").
type Busy = NotReady | 'too-big' | 'unsaved'
const NOT_READY_WORDS: Record<Busy, string> = {
  'too-big': 'its mail settings fit in one message',
  locked: 'its saved mail sign-ins can be read',
  unsaved: 'it can save its mail sync records'
}

export function createMailSync(d: MailSyncDeps) {
  let saved: Saved | null = null
  // The save count as saved (what other PCs are told; never one that couldn't be saved).
  let savedGen = 0
  const asks = new Map<string, { pc: string; projectId: string; key: AskKey; at: number }>()
  const answered = new Map<string, { pc: string; projectId: string; digest: string; at: number }>()
  const lastPoke = new Map<string, { at: number; digest: string; again?: true }>()
  const lastAsk = new Map<string, number>()
  const counts = new Map<string, number[]>()
  const now = new Map<string, { digest: string; n: number }>() // each project's state as last looked at
  let soon: ReturnType<typeof setTimeout> | null = null
  const under = new Set<Promise<void>>() // messages being answered (idle waits for them)

  // This PC's sync records, read once. While they can't be read yet (encryption isn't ready this early) nothing is
  // remembered and nothing is saved over them (`store`), so the next look reads them properly.
  const state = (): Saved => {
    if (saved) return saved
    let v: any
    try {
      v = d.load()
    } catch {
      return { v: 5, salt: '', projects: {}, pairs: {} }
    }
    const good = v && v.v === 5 && typeof v.salt === 'string' && v.salt && v.projects && typeof v.projects === 'object' && v.pairs && typeof v.pairs === 'object'
    // Records that can't be used start afresh: the PCs simply agree again, and what this PC holds counts as changed
    // here (`observe`), so a copy elsewhere that differs is a clash, never quietly taken.
    saved = good ? v : { v: 5, salt: d.newId(), projects: {}, pairs: {} }
    savedGen = good && Number.isSafeInteger(v.gen) && v.gen > 0 ? v.gen : 0
    return saved!
  }
  // This run's own tag and change counter (SAFE-45: a version is never made twice). Drawn at random at this run's first
  // change and never saved or read back: whatever is put back on this PC's disk (its mail folder, these records, its
  // whole profile or a disk image) or couldn't be saved, a change made in this run counts under a tag no earlier run
  // used, so it is never the same version as one made before, nor older than one: of a copy made in a run this PC no
  // longer remembers it is neither older nor newer (a clash if different, agreed if the same). The tag starts with
  // this PC's id, so two PCs never share one either.
  let self = ''
  let count = 0
  // Changes recorded here whose records couldn't be saved yet: nothing is sent, answered or taken until they are.
  // `unsavedSince`: since when (after an hour, one note in each synced project's chat says mail sync is paused here).
  let unsaved = false
  let unsavedSince = 0
  const unsavedNoted = new Set<string>()
  const salt = (): string => state().salt
  const keyOf = (projectId: string, pc: string): string => `${projectId}|${pc}`
  const rec = (projectId: string, pc: string): PairRec => state().pairs[keyOf(projectId, pc)] ?? (state().pairs[keyOf(projectId, pc)] = {})
  const rid = (): string => keyed(salt(), 'evani.mail-sync/records').slice(0, 32)
  // The tag of a save count of these records (`Mark`): only a PC with their salt can make it.
  const tagOf = (g: number): string => keyed(salt(), `evani.mail-sync/mark|${g}`).slice(0, 32)
  // What other PCs' messages say of their records (and of these) is kept in memory and saved with the next save that
  // happens anyway, or by itself within a minute (`HEARD_SAVE_MS`): a message never forces a save of its own, so a
  // flood of them can't hold Evani.App up. Lost in a crash, it only means a backup put back isn't noticed then.
  let heardDirty = false
  let heardTimer: ReturnType<typeof setTimeout> | null = null
  const saveHeard = (): void => {
    heardDirty = true
    if (heardTimer) return
    heardTimer = setTimeout(() => {
      heardTimer = null
      if (heardDirty) store()
    }, HEARD_SAVE_MS)
    ;(heardTimer as { unref?: () => void }).unref?.()
  }
  const store = (): boolean => {
    if (!saved) return false // never read yet: nothing to save over it
    const g = (saved.gen ?? 0) + 1
    try {
      saved.gen = g
      d.save(saved)
      heardDirty = false
      savedGen = g
      unsaved = false
      unsavedSince = 0
      return true
    } catch (e) {
      if (!unsaved) {
        d.log(`mail sync: couldn’t save its records (${String((e as Error)?.message ?? e).slice(0, 120)}); this PC sends and takes no mail until it can`)
        unsavedSince = d.now()
      }
      unsaved = true
      return false
    }
  }
  // One item's baselines, as this PC knows them (writes, such as a join's new baseline, are kept with them).
  const known = (P: ProjRec, sid: string): Known => ({ sid, lin: (P.lin ??= {}) })
  // While a take is being judged, what arrived with it is kept even before anything here refers to it.
  let merging = false
  // Mail messages looked at from one PC: at most `MSGS_10_MIN` in ten minutes; a flood past that is dropped (said once).
  const flood = new Map<string, { at: number; n: number; said?: true }>()
  const notFlood = (pc: string): boolean => {
    const t = d.now()
    let f = flood.get(pc)
    if (!f || t - f.at >= 10 * 60_000) flood.set(pc, (f = { at: t, n: 0 }))
    if (++f.n <= MSGS_10_MIN) return true
    if (!f.said) {
      f.said = true
      d.log('mail sync: too many mail messages from one PC; the rest are dropped for a few minutes')
    }
    return false
  }
  const within = (pc: string, what: string): boolean => {
    const k = `${what}|${pc}`
    const t = d.now()
    const list = (counts.get(k) ?? []).filter((x) => t - x < 10 * 60_000)
    if (list.length >= PER_10_MIN) return false
    list.push(t)
    counts.set(k, list)
    return true
  }
  const nameOf = (projectId: string, pc: string): string => d.peers(projectId).find((p) => p.pc === pc)?.name ?? state().pairs[keyOf(projectId, pc)]?.name ?? 'the other PC'
  // Each message says which records this PC has and how often they were saved, and the other PC's as last heard here.
  const send = (pc: string, projectId: string, body: object): Promise<boolean> => {
    const heard = state().pairs[keyOf(projectId, pc)]?.heard
    const marks = salt() && savedGen > 0 ? { mark: { r: rid(), g: savedGen, k: tagOf(savedGen) }, ...(heard ? { seen: heard } : {}) } : {}
    return d.send(pc, projectId, { ...body, ...marks }).catch(() => false)
  }
  // The other PC's word on records. Its own went back (put back from a backup there): what it took is forgotten here,
  // so this PC never says the two are the same meanwhile, and it is asked at once (once for each count heard). This
  // PC's went back (that PC heard of a later save than these records have, with this PC's own tag for that count, so
  // no PC can make one up): put back from a backup here; its next take's cards with that PC, in that project only,
  // suggest neither copy (it never says this PC's copy is older: a change made here after it was put back can't be
  // told apart). Only an ask (a PC put back asks once in each run) says the other PC went back, and only the answer
  // to this PC's own live ask says this one did, so a message replayed later says neither. Nothing here saves by
  // itself (`saveHeard`).
  const heardAsks = new Set<string>() // asks from other PCs heard in this run (a replayed one says nothing)
  function marks(from: string, projectId: string, b: any): void {
    if (!salt()) return
    const freshAsk = b.t === 'ask' && typeof b.ask === 'string' && HEX32.test(b.ask) && !heardAsks.has(b.ask)
    if (freshAsk) {
      if (heardAsks.size >= 5000) heardAsks.clear()
      heardAsks.add(b.ask)
    }
    const r = rec(projectId, from)
    let dirty = false
    const m = markIn(b.mark)
    if (m) {
      if (!r.heard || r.heard.r !== m.r || m.g > r.heard.g) {
        r.heard = m
        dirty = true
      } else if (freshAsk && m.g < r.heard.g && (r.told || r.seen) && r.forgot !== r.heard.g) {
        delete r.told
        delete r.seen
        r.forgot = r.heard.g
        lastAsk.delete(keyOf(projectId, from))
        d.log(`mail sync: ${nameOf(projectId, from)}’s sync records went back (put back from a backup); asking it again`)
        dirty = true
      }
    }
    const seen = markIn(b.seen)
    const live = b.t === 'state' && typeof b.ask === 'string' && asks.get(b.ask)?.pc === from && asks.get(b.ask)?.projectId === projectId
    if (live && seen && seen.r === rid() && savedGen > 0 && seen.g > savedGen && seen.k === tagOf(seen.g)) {
      // Saved past that from now on, so this is noticed once (the count is one this PC really reached).
      state().gen = Math.max(state().gen ?? 0, seen.g)
      r.back = d.now()
      d.log(`mail sync: this PC’s sync records went back (put back from a backup); ${nameOf(projectId, from)} heard of later ones`)
      dirty = true
    }
    if (dirty) saveHeard()
  }
  const why = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 160)
  // A change made on this PC on top of `base`: this run's counter, one up (saved before the version is ever sent).
  const tick = (k: Known, base: VV): VV => {
    if (!self) self = `${d.me().slice(0, 16)}-${d.newId().slice(0, 16)}`
    const v = short(k, base)
    count = Math.max(count, own(v, self)) + 1
    return { ...v, [self]: count }
  }
  // A version that holds more of this run's changes than this run made (in its own tags or its baseline's): no PC can
  // have made it (a forged or broken copy). It is never taken: taking it would make this PC's own later changes look
  // older than it.
  const notMine = (k: Known, v: VV): boolean => !!self && mostOf(k, v, self) > count

  function sweep(): void {
    const t = d.now()
    for (const [k, a] of asks) if (t - a.at > ASK_MS) asks.delete(k)
    for (const [k, a] of answered) if (t - a.at > 2 * ASK_MS) answered.delete(k)
  }

  // ---- This PC's items, their versions, and what it sends ----

  // Reads the project's mail, gives each item its sync name, and brings this PC's records up to date: an item whose
  // content changed here is a change made here (this PC's next version on top of the one it had), unless the list was
  // replaced underneath (lost, damaged and started afresh, or an older copy put back): then a changed known item is
  // older than the version it had. An item never seen here before (or seen before records started afresh) is a change
  // made here too: of a copy elsewhere it is neither older nor newer, so a different one is a clash. The owner's own
  // removals here are recorded. Null while the mail can't be read (or a new version couldn't be saved).
  // Before this PC's id is known (just after a start) it only notes what was put back underneath (as older), so a
  // change made after the start is never taken for part of an older copy; the rest waits for the id.
  function observe(projectId: string): { locals: LocalItem[]; out: Item[]; gone: Gone[]; digest: string } | null {
    if (!d.store.canEncrypt() || !d.store.secretsReadable() || !d.store.registryReadable()) return null
    if (!state().salt) return null // the records can't be read yet
    const idKnown = PC.test(d.me())
    try {
      d.store.ensureSyncIds(projectId, d.newId)
    } catch (e) {
      d.log(`mail sync: couldn’t name this project’s mail for sync yet (${why(e)})`)
      return null
    }
    const s = snapshot(d.store, projectId)
    if (!s.ready) return null
    const first = !state().projects[projectId]
    const P: ProjRec = state().projects[projectId] ?? (state().projects[projectId] = { items: {}, gone: {} })
    const mark = d.store.listMark()
    // Replaced underneath: another list or saved sign-ins (lost and started afresh), or an older copy put back.
    const replaced = !!P.list && (P.list.id !== mark.id || mark.gen < P.list.gen || P.list.sid !== mark.sid || mark.sgen < P.list.sgen)
    let dirty = first
    for (const r of d.store.ownerRemovals(projectId)) {
      if (P.gone[r.syncId] || !idKnown) continue
      // What he removed: the version this PC had (and the copy it was half-way through taking), as a change made here.
      const e = P.items[r.syncId]
      const k = known(P, r.syncId)
      P.gone[r.syncId] = { vv: tick(k, join(k, e?.vv ?? {}, e?.of ?? {})), kind: r.kind, name: r.name }
      ;(P.at ??= {})[r.syncId] = d.now()
      dirty = true
    }
    for (const l of s.items) {
      if (l.state !== 'ok' || !l.sid || !l.item) continue
      const h = contentHash(salt(), l.item)
      const e = P.items[l.sid]
      if (e && e.h === h) continue
      // Changed under a replaced list: one of the versions it had here (then it is that version again), or else older
      // than the version it had. Otherwise a change made here: on top of the version it had (a half-copy's: the one
      // before the failed take), or of none (new here, or records started afresh). Each is this PC's own (`tick`), so
      // two different copies never share a version.
      const was = pastOf(e)
      const back = replaced ? was.find(([, ph]) => ph === h) : undefined
      if (e && back) P.items[l.sid] = { vv: back[0], h, was }
      else if (e && replaced) P.items[l.sid] = { vv: e.vv, h, is: 'old', was }
      else if (idKnown) P.items[l.sid] = { vv: tick(known(P, l.sid), e?.vv ?? {}), h, was }
      else continue
      // When it last changed here: now for a change made here; not known for an older copy put back underneath.
      if (e && replaced) delete P.at?.[l.sid]
      else (P.at ??= {})[l.sid] = d.now()
      dirty = true
    }
    // A version grown long while another PC is away (no fold can be agreed): folded here alone, losing nothing.
    for (const [sid, e] of Object.entries(P.items)) {
      if (e.is || Object.keys(runsOf(e.vv)).length <= ALONE_RUNS) continue
      P.items[sid] = { vv: foldAlone(projectId, P, sid, e.vv), h: e.h, ...(e.was ? { was: e.was } : {}) }
      dirty = true
    }
    if (!P.list || P.list.id !== mark.id || P.list.gen !== mark.gen || P.list.sid !== mark.sid || P.list.sgen !== mark.sgen) {
      P.list = mark
      dirty = true
    }
    if (prune(projectId, P, s.items)) dirty = true
    // A version that isn't saved never leaves this PC: while anything recorded here (now or earlier) isn't saved,
    // nothing is sent, answered or taken.
    if ((dirty || unsaved) && !store()) return null
    if (!idKnown) return null
    const out: Item[] = []
    for (const l of s.items) {
      if (l.state !== 'ok' || !l.sid || !l.item) continue
      const e = P.items[l.sid]
      if (!e || e.is === 'partial') continue
      const vv = e.is === 'old' ? {} : e.vv
      if (covers(known(P, l.sid), P.gone[l.sid], vv)) continue // its owner removed it: it goes here at the next look
      out.push({ ...l.item, sid: l.sid, vv })
    }
    const gone = Object.entries(P.gone).map(([sid, g]) => ({ sid, vv: g.vv, kind: g.kind, name: g.name }))
    const digest = digestOf(salt(), out.map((i) => [i.sid, vvKey(i.vv), P.items[i.sid].h]), P.gone)
    now.set(projectId, { digest, n: out.length })
    return { locals: s.items, out, gone, digest }
  }

  // Old records go once there are many: an item record nobody here has any more, the oldest first, and the oldest
  // removals. Either only lets an old copy come back from another PC; neither ever removes anything. Baselines go once
  // no version kept here needs them (or past the nearest `LINKS_KEPT` of an item): a copy that old can then only be
  // a clash, never older or newer.
  function prune(projectId: string, P: ProjRec, locals: LocalItem[]): boolean {
    let changed = false
    const ids = Object.keys(P.items)
    if (ids.length > ITEMS_KEPT) {
      const here = new Set(locals.map((l) => l.sid).filter(Boolean))
      // The oldest records first (they are kept in the order they were made).
      for (const sid of ids.filter((x) => !here.has(x)).slice(0, ids.length - ITEMS_KEPT)) {
        delete P.items[sid]
        changed = true
      }
    }
    const gone = Object.keys(P.gone)
    if (gone.length > LIMIT.gone) {
      for (const sid of gone.slice(0, gone.length - LIMIT.gone)) delete P.gone[sid]
      changed = true
    }
    for (const sid of Object.keys(P.at ?? {}))
      if (!P.items[sid] && !P.gone[sid]) {
        delete P.at![sid]
        changed = true
      }
    if (P.lin && !merging) {
      const live = new Map<string, VV[]>()
      const put = (sid: string, v: VV | null | undefined) => void (v && (live.get(sid) ?? live.set(sid, []).get(sid)!).push(v))
      for (const [sid, e] of Object.entries(P.items)) {
        put(sid, e.vv)
        put(sid, e.of)
        for (const [v] of e.was ?? []) put(sid, v)
      }
      for (const [sid, g] of Object.entries(P.gone)) put(sid, g.vv)
      for (const [sid, c] of Object.entries(P.both ?? {})) for (const v of [c.mine, c.theirs, c.gone]) put(sid, v)
      for (const [k, r] of Object.entries(state().pairs)) if (k.startsWith(`${projectId}|`)) for (const [sid, v] of Object.entries(r.have ?? {})) put(sid, v)
      const keep = new Set<string>()
      for (const [sid, list] of live) for (const id of linksFor(P.lin, sid, list, LINKS_KEPT)) keep.add(id)
      for (const id of Object.keys(P.lin))
        if (!keep.has(id)) {
          delete P.lin[id]
          changed = true
        }
    }
    return changed
  }

  // Versions every PC this project is synced with holds, the same, are folded into one baseline each (`fold`): the
  // same id on every PC, so the next change on either is written on it, and versions never grow with the runs.
  // Never one in a clash, half-copied or put back underneath: those keep their versions as they are.
  function foldAgreed(projectId: string): boolean {
    const P = state().projects[projectId]
    const pcs = d.bound(projectId)
    if (!P || !pcs.length) return false
    let n = 0
    for (const [sid, e] of Object.entries(P.items)) {
      if (e.is || P.both?.[sid] || !Object.keys(runsOf(e.vv)).length) continue
      const key = vvKey(e.vv)
      if (!pcs.every((pc) => { const v = state().pairs[keyOf(projectId, pc)]?.have?.[sid]; return !!v && vvKey(v) === key })) continue
      P.items[sid] = { vv: fold(known(P, sid), e.vv), h: e.h, ...(e.was ? { was: e.was } : {}) }
      n++
    }
    return n > 0
  }

  // One version folded here alone into one baseline (`fold`, a lossless renaming): only this PC needs to hold it. With
  // it go the versions the other PCs last had of it, when it holds them (at most two, the baseline then joins them
  // too, which changes nothing it holds): a PC away for long that still has one of those places the folded version
  // newer straight away, whatever baselines in between it never saw. One too long for one part is folded in steps.
  function foldAlone(projectId: string, P: ProjRec, sid: string, v: VV): VV {
    const k = known(P, sid)
    let x = short(k, v)
    for (;;) {
      const tags = Object.keys(runsOf(x)).sort()
      if (tags.length < VV_PCS) break
      const head = withBase(baseOf(x), Object.fromEntries(tags.slice(0, VV_PCS - 1).map((t) => [t, x[t]])))
      x = withBase(baseOf(fold(k, head)), Object.fromEntries(tags.slice(VV_PCS - 1).map((t) => [t, x[t]])))
    }
    const anchors: VV[] = []
    for (const pc of d.bound(projectId)) {
      const h = state().pairs[keyOf(projectId, pc)]?.have?.[sid]
      if (!h || anchors.length >= LINK_PARTS - 1 || [x, ...anchors].some((a) => vvKey(a) === vvKey(h))) continue
      if (leq(k, h, x)) anchors.push(h)
    }
    const parts = sortParts([x, ...anchors])
    const id = linkId(sid, parts)
    k.lin[id] = [sid, parts]
    return withBase(id, {})
  }

  // The version this PC's copy counts as. `weak`: it isn't whole here or was half-copied: any copy from elsewhere is
  // newer, and nothing is lost by taking it. `old`: put back underneath and not a version it remembers (`vv` is the
  // newest it had): a copy from elsewhere at least that new replaces it; of any other, which is newer isn't known.
  const mineOf = (P: ProjRec, l: LocalItem): { vv: VV; weak: boolean; old: boolean } => {
    const e = l.state === 'ok' && l.sid ? P.items[l.sid] : undefined
    return !e || e.is === 'partial' ? { vv: e?.vv ?? {}, weak: true, old: false } : { vv: e.vv, weak: false, old: e.is === 'old' }
  }
  // An owner's removal covers this PC's copy: it is weak, or it is the version he removed or older. A copy changed here
  // apart from the removal (neither covers the other) is a clash, and stays.
  const goneHere = (P: ProjRec, l: LocalItem): boolean => {
    const g = l.sid ? P.gone[l.sid] : undefined
    if (!g) return false
    const m = mineOf(P, l)
    return m.weak || covers(known(P, l.sid!), g, m.vv)
  }

  // The owner's removals (made here or taken from another PC) for exact items still here: they go here, with their
  // sign-ins; this PC's own copy of their mail stays. Items being set up are left until they settle.
  function enforceGone(projectId: string, locals: LocalItem[]): number {
    const P = state().projects[projectId]
    if (!P) return 0
    const keep = { keepLocal: true }
    let n = 0
    const goes = (l: LocalItem) => !!l.sid && l.state !== 'held' && goneHere(P, l)
    for (const l of locals.filter((x) => x.kind === 'account' && goes(x))) {
      if (!d.store.accounts(projectId).some((a) => a.id === l.id)) continue
      d.closeAccount?.(l.id)
      d.store.remove(projectId, l.id, keep)
      n++
    }
    for (const l of locals.filter((x) => x.kind === 'domain' && goes(x))) {
      if (!d.store.domains(projectId).some((x) => x.id === l.id)) continue
      for (const a of d.store.accounts(projectId)) if (a.cloudflare?.domainId === l.id) d.closeAccount?.(a.id)
      d.store.removeDomain(projectId, l.id, keep)
      n++
    }
    if (n) d.log(`mail sync: removed ${n} mail item(s) here that their owner removed`)
    return n
  }

  // ---- Asking, telling ----

  async function poke(projectId: string, pc: string, digest: string): Promise<void> {
    lastPoke.set(keyOf(projectId, pc), { at: d.now(), digest })
    await send(pc, projectId, { t: 'poke' })
  }

  async function ask(projectId: string, pc: string): Promise<void> {
    if (unsaved) return // nothing can be taken until this PC's records are saved; asked again once they are
    if ([...asks.values()].some((a) => a.pc === pc && a.projectId === projectId && d.now() - a.at < 60_000)) return
    lastAsk.set(keyOf(projectId, pc), d.now())
    const id = d.newId()
    const key = newAskKey()
    asks.set(id, { pc, projectId, key, at: d.now() })
    if (!(await send(pc, projectId, { t: 'ask', ask: id, pub: key.pub }))) asks.delete(id)
  }

  // Tell the other PC when this PC has something it hasn't taken yet (it then asks).
  // The same state is told again after RETRY_MS, or after FAILED_RETRY_MS when the other PC couldn't look just then.
  async function tell(projectId: string, pc: string, digest: string): Promise<void> {
    if (digest === rec(projectId, pc).told) return
    const lp = lastPoke.get(keyOf(projectId, pc))
    const t = d.now()
    if (lp && t - lp.at < (lp.digest !== digest ? POKE_GAP_MS : lp.again ? FAILED_RETRY_MS : RETRY_MS)) return
    await poke(projectId, pc, digest)
  }

  // Whether this PC lacks something the other PC had at the last take (an item it lost since, or one it couldn't take
  // then): it then asks for it again. Never taken at all yet: it asks now and then.
  function missing(projectId: string, pc: string, locals: LocalItem[]): boolean {
    const r = rec(projectId, pc)
    if (!r.have) return true
    const P = state().projects[projectId]
    if (!P) return true
    // The owner picked that PC's copy of a clash: it is fetched.
    if (Object.values(P.both ?? {}).some((c) => c.pc === pc && c.pick)) return true
    const bySid = new Map(locals.filter((l) => l.sid).map((l) => [l.sid!, l]))
    for (const [sid, v] of Object.entries(r.have)) {
      const k = known(P, sid)
      if (covers(k, P.gone[sid], v)) continue
      const s = r.skip?.[sid]
      if (s && stillSkipped(projectId, sid, s, locals)) continue
      const c = P.both?.[sid]
      if (c && c.pc === pc) continue // waiting for the owner's pick
      const l = bySid.get(sid)
      if (l) {
        const m = mineOf(P, l)
        if (!m.weak && !m.old && leq(k, v, m.vv)) continue
      }
      return true
    }
    return false
  }

  function stillSkipped(projectId: string, sid: string, s: Skip, locals: LocalItem[]): boolean {
    const at = locals.find((l) => l.kind === s.kind && l.name === s.name)
    switch (s.why) {
      case 'moved': {
        const home = d.store.syncIdHome(sid)
        return !!home && home.projectId !== projectId
      }
      case 'clash':
        return !!at && at.sid !== sid
      case 'same':
        return !!at && at.sid !== sid && at.state === 'ok' && !!at.item && contentHash(salt(), at.item) === s.h
      case 'other':
        return !!at && at.state === 'held' && at.heldWhy === 'other'
      case 'reset':
        return !!at && at.sid === sid && at.state === 'fill' && !!at.pending
      case 'needs-domain':
        return !s.domainSid || !locals.some((l) => l.kind === 'domain' && l.name === s.domain && l.state === 'ok' && l.sid === s.domainSid)
      default:
        return false
    }
  }

  // Each synced project and PC: received removals are done here, the other PC is told of anything new here, and this
  // PC asks for anything it lacks.
  async function check(): Promise<void> {
    sweep()
    if (!d.me()) {
      // Just started: what was put back underneath is noted before anything can be changed here (see `observe`).
      for (const projectId of d.projects()) observe(projectId)
      return
    }
    // Syncs that ended (stopped here or there, or the PCs unpaired): what this PC kept about that PC for that project
    // is forgotten (a new sync starts afresh). Sign-ins copied from it stay here until the owner's card says otherwise.
    let dropped = false
    for (const k of Object.keys(state().pairs)) {
      const [projectId, pc] = k.split('|')
      if (!d.bound(projectId).includes(pc)) {
        const r = state().pairs[k]
        const copied = r.copied ?? {}
        if (Object.keys(copied).length) (state().left ??= {})[k] = { projectId, pc, name: r.name || 'the other PC', copied, at: d.now() }
        delete state().pairs[k]
        dropped = true
      }
    }
    // Synced with that PC again: nothing to offer any more.
    for (const [k, l] of Object.entries(state().left ?? {}))
      if (d.bound(l.projectId).includes(l.pc)) {
        delete state().left![k]
        dropped = true
      }
    // A clash with a PC the project is no longer synced with: there is nothing to pick between any more (each keeps its own).
    for (const [projectId, P] of Object.entries(state().projects))
      for (const [sid, c] of Object.entries(P.both ?? {}))
        if (!d.bound(projectId).includes(c.pc)) {
          endClash(P, sid)
          dropped = true
        }
    if (dropped) store()
    offerLeft()
    offerClashes()
    noteUnsaved()
    for (const projectId of d.projects()) {
      // Looked at while no PC is linked too: a change is recorded as made here on top of what this PC had then.
      const seen = observe(projectId)
      const peers = d.peers(projectId)
      if (!seen || !peers.length) continue
      let removed = 0
      try {
        removed = enforceGone(projectId, seen.locals)
      } catch (e) {
        d.log(`mail sync: a removal its owner made couldn’t be done here yet (${why(e)})`)
      }
      if (removed) d.applied(projectId, '')
      const o = removed ? observe(projectId) : seen
      if (!o) continue
      for (const { pc, name } of peers) {
        const r = rec(projectId, pc)
        if (r.name !== name) {
          r.name = name
          store()
        }
        await tell(projectId, pc, o.digest)
        const t = d.now()
        const since = t - (lastAsk.get(keyOf(projectId, pc)) ?? -Infinity)
        // Also asked once in each run and then at least hourly, whatever its records say: records put back from a
        // backup say this PC has what it took then, and they may be wrong.
        if (!r.have) {
          if (since >= RETRY_MS) await ask(projectId, pc)
        } else if (t >= (r.retryAt ?? 0) && since >= POKE_GAP_MS && (since >= ASK_ANYWAY_MS || missing(projectId, pc, o.locals))) await ask(projectId, pc)
      }
    }
  }

  // Records that couldn't be saved for an hour: one plain note in each synced project's chat (once while it lasts),
  // besides the Sync with… window's line. Nothing is lost meanwhile: nothing is sent or taken until they save.
  function noteUnsaved(): void {
    if (!unsaved || !unsavedSince || d.now() - unsavedSince < UNSAVED_NOTE_MS) return
    for (const projectId of d.projects()) {
      const key = `mail-sync-unsaved-${unsavedSince}`
      if (unsavedNoted.has(`${projectId}|${key}`) || !d.projectName(projectId)) continue
      unsavedNoted.add(`${projectId}|${key}`)
      d.notify(projectId, key, MAIL_UNSAVED())
      d.log('mail sync: its records still can’t be saved after an hour; a note in the chat says mail sync is paused here')
    }
  }

  // ---- The owner's card after a sync ends ----

  // The owner's card for each project's sign-ins copied from a PC it is no longer synced with: once per run while
  // nobody has answered; "Keep them" forgets it, "Remove them" removes only those still the copies.
  const offering = new Set<string>()
  function offerLeft(): void {
    for (const [k, l] of Object.entries(state().left ?? {})) {
      if (offering.has(k)) continue
      const project = d.projectName(l.projectId)
      const here = present(l.projectId, l.copied)
      if (!project || !here.length) {
        delete state().left![k]
        store()
        continue
      }
      offering.add(k)
      const names = { domains: here.filter((x) => x.kind === 'domain').map((x) => x.name), accounts: here.filter((x) => x.kind === 'account').map((x) => x.name) }
      void d
        .offerRemove(l.projectId, MAIL_LEFT(project, l.name, names))
        .catch(() => 'unseen' as const)
        .then((answer) => {
          const left = state().left?.[k]
          if (!left || left.at !== l.at) return // synced again, or asked anew meanwhile
          if (answer === 'unseen') return // asked again at the next start (offering keeps it quiet till then)
          if (answer === 'yes' && !d.bound(l.projectId).includes(l.pc)) removeCopied(l.projectId, present(l.projectId, l.copied))
          delete state().left![k]
          store()
          d.changed(l.projectId)
        })
    }
  }
  // Of what was copied, what is here still as it was copied: the same sync name (so never one the owner set up again
  // here himself) and the same sign-ins (so never one he signed in to again).
  function present(projectId: string, copied: Record<string, Copy>): { sid: string; id: string; kind: Kind; name: string }[] {
    const s = snapshot(d.store, projectId)
    if (!s.ready) return []
    const out: { sid: string; id: string; kind: Kind; name: string }[] = []
    for (const [sid, c] of Object.entries(copied)) {
      const l = s.items.find((x) => x.sid === sid && x.kind === c.kind)
      if (l && l.state === 'ok' && l.item && signInHash(salt(), l.item) === c.f) out.push({ sid, id: l.id, kind: c.kind, name: l.name })
    }
    return out
  }
  // Only those copied domains (with their inboxes) and accounts, with their sign-ins; this PC's own mail data stays.
  // Removed here only: this is no removal for any other PC.
  function removeCopied(projectId: string, list: { id: string; kind: Kind }[]): void {
    const keep = { keepLocal: true }
    try {
      for (const x of list.filter((y) => y.kind === 'account')) {
        if (!d.store.accounts(projectId).some((a) => a.id === x.id)) continue
        d.closeAccount?.(x.id)
        d.store.remove(projectId, x.id, keep)
      }
      for (const x of list.filter((y) => y.kind === 'domain')) {
        if (!d.store.domains(projectId).some((y) => y.id === x.id)) continue
        for (const a of d.store.accounts(projectId)) if (a.cloudflare?.domainId === x.id) d.closeAccount?.(a.id)
        d.store.removeDomain(projectId, x.id, keep)
      }
      d.log(`mail sync: removed ${list.length} mail item(s) copied from a PC this project is no longer synced with`)
    } catch (e) {
      d.log(`mail sync: removing the copied mail sign-ins failed: ${why(e)}`)
    } finally {
      d.applied(projectId, '')
    }
  }

  // ---- The owner's card on a clash ----

  const clashCards = new Map<string, AbortController>() // a clash's card, by its id: asked once per run while unanswered
  // A clash is over (settled, or nothing to pick between any more): its card goes too.
  function endClash(P: ProjRec, sid: string): void {
    const c = P.both?.[sid]
    if (!c) return
    delete P.both![sid]
    clashCards.get(c.id)?.abort()
    clashCards.delete(c.id)
  }
  // One card per clash, on each PC that has it; only his own click answers it.
  function offerClashes(): void {
    for (const [projectId, P] of Object.entries(state().projects)) {
      for (const [sid, c] of Object.entries(P.both ?? {})) {
        if (c.pick || clashCards.has(c.id) || !d.projectName(projectId)) continue
        const ac = new AbortController()
        clashCards.set(c.id, ac)
        void d
          .askWhich(projectId, MAIL_BOTH(nameOf(projectId, c.pc), c, d.now()), ac.signal)
          .catch(() => 'unseen' as const)
          .then((answer) => {
            const still = state().projects[projectId]?.both?.[sid]
            if (!still || still.id !== c.id || answer === 'unseen') return // settled meanwhile, or asked again at the next start
            settle(projectId, sid, answer)
          })
      }
    }
  }
  // The owner's pick. This PC's: a change made here on top of both versions, so it is newer than the other PC's, which
  // takes it (a removal here: his removal, now of both). The other PC's: its removal is made here too; its copy is
  // fetched and taken (`merge`, `pick`), then made a change on top of both, so both PCs end the same.
  function settle(projectId: string, sid: string, answer: 'mine' | 'theirs'): void {
    const P = state().projects[projectId]
    const c = P?.both?.[sid]
    if (!P || !c) return
    const e = P.items[sid]
    const k = known(P, sid)
    const all = (): VV => join(k, P.gone[sid]?.vv ?? {}, c.gone ?? {}, c.theirs ?? {}, c.mine ?? {}, e?.vv ?? {})
    if (answer === 'theirs' && c.theirs !== null) c.pick = 'theirs'
    else if (c.mine === null || answer === 'theirs') {
      P.gone[sid] = { vv: tick(k, all()), kind: c.kind, name: c.name }
      ;(P.at ??= {})[sid] = d.now()
      endClash(P, sid)
    } else {
      if (!e || e.is === 'partial') return // a take failed part-way through it meanwhile: the next take judges it again
      P.items[sid] = { vv: tick(k, all()), h: e.h, was: pastOf(e) }
      endClash(P, sid)
    }
    store()
    d.log(`mail sync: a mail ${c.kind} that both PCs changed was settled by its owner`)
    d.changed(projectId)
    void check().catch(() => undefined)
  }

  // ---- Answering and taking ----

  async function onAsk(from: string, projectId: string, b: any): Promise<void> {
    if (!HEX32.test(b.ask) || typeof b.pub !== 'string' || !within(from, 'ask')) return
    const o = observe(projectId)
    if (!o) return void (await send(from, projectId, { t: 'state', ask: b.ask, busy: unsaved ? 'unsaved' : 'locked' }))
    const P = state().projects[projectId]
    const plain = JSON.stringify(toWire(o.out, o.gone, P?.lin ?? {}, P?.at ?? {}))
    if (Buffer.byteLength(plain) > MAX_PLAIN) {
      d.log('mail sync: this project’s mail settings are too big to send in one message')
      return void (await send(from, projectId, { t: 'state', ask: b.ask, busy: 'too-big' }))
    }
    const sealed = seal(plain, { ask: b.ask, from: d.me(), to: from, pub: b.pub })
    if (!sealed) return
    answered.set(b.ask, { pc: from, projectId, digest: o.digest, at: d.now() })
    await send(from, projectId, { t: 'state', ask: b.ask, ...sealed })
  }

  async function onState(from: string, projectId: string, b: any): Promise<void> {
    const a = asks.get(b.ask)
    if (!a || a.pc !== from || a.projectId !== projectId) return
    asks.delete(b.ask)
    const done = (result: string): Promise<boolean> => send(from, projectId, { t: 'done', ask: b.ask, result })
    if (typeof b.busy === 'string') {
      const r = rec(projectId, from)
      r.waiting = { at: d.now(), why: b.busy === 'too-big' || b.busy === 'unsaved' ? b.busy : 'locked' }
      r.retryAt = d.now() + FAILED_RETRY_MS
      store()
      d.changed(projectId)
      return
    }
    if (![b.epk, b.iv, b.ct, b.tag].every((x) => typeof x === 'string' && x.length <= 400_000)) return
    const plain = unseal({ epk: b.epk, iv: b.iv, ct: b.ct, tag: b.tag }, { ask: b.ask, from, to: d.me(), key: a.key })
    let got: ReturnType<typeof fromWire> = null
    if (plain) {
      try {
        got = fromWire(JSON.parse(plain))
      } catch {
        got = null
      }
    }
    if (!got) {
      // None of it could be taken: recorded, so this PC never says the two are the same meanwhile, and said once in
      // the chat (it may not heal by itself: a different Evani.App on the other PC). Asked again hourly.
      const name = nameOf(projectId, from)
      d.log(`mail sync: the mail settings from ${name} couldn’t be opened or were out of shape; nothing was changed here`)
      const r = rec(projectId, from)
      const fresh = !r.unread
      if (fresh) r.unread = { at: d.now() }
      store()
      if (fresh) d.notify(projectId, `mail-sync-unread-${from.slice(0, 16)}-${r.unread!.at}`, MAIL_UNREAD(name))
      d.changed(projectId)
      return void (await done('unread'))
    }
    const result = merge(projectId, from, got)
    await done(result)
    if (result === 'failed' || result === 'busy') return // a take that failed sends nothing back; it is tried again
    const o = observe(projectId)
    if (o) await tell(projectId, from, o.digest)
  }

  // Takes what the other PC sent into this PC's mail: the owner's removals for exact items, then each item this PC
  // lacks or has older (its version is older than theirs); never removes anything else. A copy there and a copy here
  // made apart (see `order`), or a removal and a change made apart from it, is a clash (SAFE-45):
  // neither is changed, and the owner's card asks which PC's both use (`Clash`, `offerClashes`). No clock and no PC's
  // id ever decides it.
  function merge(projectId: string, from: string, arrived: { items: Item[]; gone: Gone[]; lin?: Lin; refused?: Refused[]; at?: Record<string, number> }): string {
    const o = observe(projectId)
    if (!o) return 'busy'
    const P = state().projects[projectId]
    // What its baselines are made of (each checked against its id): kept while this take is judged, then only as long
    // as a version kept here needs it (`prune`).
    Object.assign((P.lin ??= {}), arrived.lin ?? {})
    merging = true
    try {
      // One take's comparisons share one work budget (a tangled history can't hold Evani.App up).
      return budget(() => mergeIn(projectId, from, arrived, o))
    } finally {
      merging = false
    }
  }

  function mergeIn(projectId: string, from: string, arrived: { items: Item[]; gone: Gone[]; refused?: Refused[]; at?: Record<string, number> }, o: NonNullable<ReturnType<typeof observe>>): string {
    const P = state().projects[projectId]
    const r = rec(projectId, from)
    const k = salt()
    // When each copy last changed on its own PC (that PC's word, and this PC's record): shown on the card only.
    const times = (sid: string): Pick<Clash, 'mineAt' | 'theirsAt'> => {
      const m = P.at?.[sid]
      const t = arrived.at?.[sid]
      return { ...(m ? { mineAt: m } : {}), ...(t ? { theirsAt: t } : {}) }
    }
    const kn = (sid: string): Known => known(P, sid)
    // A version this run never made, under this run's own tag: not taken, and not counted as what that PC has.
    const got = { items: arrived.items.filter((it) => !notMine(kn(it.sid), it.vv)), gone: arrived.gone.filter((g) => !notMine(kn(g.sid), g.vv)) }
    const forged = arrived.items.filter((it) => notMine(kn(it.sid), it.vv))
    const forgedGone = arrived.gone.length - got.gone.length
    if (forged.length || forgedGone) d.log(`mail sync: ${forged.length + forgedGone} mail item(s) from ${nameOf(projectId, from)} carry a version this PC never made; they weren’t taken`)
    // Out of shape or too long there: refused alone and named (the rest is taken as usual).
    const refused = [...(arrived.refused ?? [])]
    if (refused.length) d.log(`mail sync: ${refused.length} mail item(s) from ${nameOf(projectId, from)} were out of shape or too long; only they weren’t taken`)
    // Their removals: a newer one replaces this PC's; two made apart cover both.
    for (const g of got.gone) {
      const mine = P.gone[g.sid]
      const kg = kn(g.sid)
      if (!mine || leq(kg, mine.vv, g.vv)) P.gone[g.sid] = { vv: g.vv, kind: g.kind, name: g.name }
      else if (!leq(kg, g.vv, mine.vv)) mine.vv = join(kg, mine.vv, g.vv)
    }
    const incoming = got.items.filter((it) => !covers(kn(it.sid), P.gone[it.sid], it.vv))
    // Masked before the first of them is saved here; the masks are made again from the store whatever happens.
    d.mask(secretValues([...incoming, ...forged]))
    const skip: Record<string, Skip> = {}
    // Shown as different (the window's line and one message), never quietly left so.
    for (const it of forged) skip[it.sid] = { why: 'clash', kind: it.kind, name: it.name }
    const theirDomains = new Map(got.items.filter((it) => it.kind === 'domain').map((it) => [it.name, it.sid]))
    const touched = new Set<string>()
    const copiedNow: Record<string, Copy> = {}
    const found = new Map<string, Omit<Clash, 'id'>>() // the clashes with that PC, as this take finds them
    const settled = new Set<string>() // taken by the owner's pick of that PC's copy
    const agreed = new Map<string, VV>() // the same change made on both PCs apart: one version for it
    const written = new Map<string, VV>() // the same version written two ways: the way both PCs keep (`canon`)
    let judged = false
    let took = 0
    let failure = ''
    let locals = o.locals
    try {
      if (enforceGone(projectId, locals)) locals = observe(projectId)?.locals ?? locals
      const at = (kind: Kind, name: string) => locals.find((l) => l.kind === kind && l.name === name)
      // Removed elsewhere, and changed here apart from that removal: it stays here, a clash.
      const sent = new Map(incoming.map((it) => [it.sid, it]))
      for (const l of locals) {
        const g = l.sid ? P.gone[l.sid] : undefined
        if (!g || l.state === 'held' || goneHere(P, l)) continue
        const m = mineOf(P, l)
        const kl = kn(l.sid!)
        if (leq(kl, g.vv, m.vv)) continue // changed after the removal (the owner kept it): the removal is past
        const t = sent.get(l.sid!)
        if (t && leq(kl, g.vv, t.vv)) continue // kept there after the removal: their copy against this one decides (below)
        found.set(l.sid!, { kind: l.kind, name: l.name, pc: from, mine: m.vv, theirs: null, gone: g.vv, ...times(l.sid!) })
      }
      type Step = { it: Item; l?: LocalItem; rename?: true }
      const plan: Step[] = []
      for (const it of incoming) {
        const ki = kn(it.sid)
        const home = d.store.syncIdHome(it.sid)
        if (home && home.projectId !== projectId) {
          skip[it.sid] = { why: 'moved', kind: it.kind, name: it.name } // moved to another project here: not taken back
          continue
        }
        if (found.has(it.sid)) continue
        const l = at(it.kind, it.name)
        const c = P.both?.[it.sid]
        const picked = c?.pc === from && c.pick === 'theirs'
        const g = P.gone[it.sid]
        if (g && !leq(ki, g.vv, it.vv) && l?.sid !== it.sid) {
          // Removed here, and changed there apart from that removal: a clash (another item of its name here: as below).
          if (l) skip[it.sid] = { why: 'clash', kind: it.kind, name: it.name }
          else if (picked) {
            plan.push({ it })
            settled.add(it.sid)
          } else found.set(it.sid, { kind: it.kind, name: it.name, pc: from, mine: null, theirs: it.vv, gone: g.vv, ...times(it.sid) })
          continue
        }
        if (!l) {
          plan.push({ it })
          continue
        }
        if (l.state === 'held') {
          skip[it.sid] = { why: l.heldWhy === 'other' ? 'other' : 'held', kind: it.kind, name: it.name }
          continue
        }
        if (l.state === 'fill') {
          // Put back to waiting for its sign-in here, and theirs is no newer than what it had: left waiting.
          const had = P.items[it.sid]
          if (l.pending && l.sid === it.sid && had && !had.is && leq(ki, it.vv, had.vv)) skip[it.sid] = { why: 'reset', kind: it.kind, name: it.name }
          else plan.push({ it, l })
          continue
        }
        if (l.sid === it.sid) {
          const m = mineOf(P, l)
          const theirs = m.weak ? 'after' : m.old ? (leq(ki, m.vv, it.vv) ? 'after' : 'both') : order(ki, it.vv, m.vv)
          // This PC's copy looks older only on this PC's own evidence: its mail list was put back underneath and it
          // wasn't changed here since ('old'). Can't be placed at all, or that PC heard of later saves of these records
          // (they may have been put back here, and a change made here since can't be told apart): unsure, neither is
          // suggested.
          const looks = (): Pick<Clash, 'older' | 'unsure'> => ({
            ...(m.old ? { older: true as const } : {}),
            ...(!m.old && (r.back || !related(ki, m.vv, it.vv)) ? { unsure: true as const } : {})
          })
          const alike = !!l.item && contentHash(k, l.item) === contentHash(k, it)
          if (theirs === 'after') plan.push({ it, l })
          else if (theirs === 'same' && alike) {
            // The same version: written the way both PCs keep it (a fold the other PC made first is taken here too).
            const c2 = canon(ki, m.vv, it.vv)
            if (vvKey(c2) !== vvKey(m.vv)) written.set(it.sid, c2)
          } else if (theirs === 'both' || theirs === 'same') {
            // Made apart (or which is newer can't be shown): the same change on both is one; different ones are a clash
            // (SAFE-45). So is the same version with other content (no PC makes one version twice, so it is never
            // quietly left different).
            if (theirs === 'both' && alike) agreed.set(it.sid, join(ki, m.vv, it.vv))
            else if (picked) {
              plan.push({ it, l })
              settled.add(it.sid)
            } else found.set(it.sid, { kind: it.kind, name: it.name, pc: from, mine: m.vv, theirs: it.vv, ...looks(), ...times(it.sid) })
          }
          continue
        }
        // Another item of the same name: the same content takes one sync name (the smaller); different content is a
        // clash, and neither is changed.
        const h = contentHash(k, it)
        if (l.item && contentHash(k, l.item) === h) {
          if (it.sid < l.sid!) plan.push({ it, l, rename: true })
          else skip[it.sid] = { why: 'same', kind: it.kind, name: it.name, h }
          continue
        }
        skip[it.sid] = { why: 'clash', kind: it.kind, name: it.name }
      }
      judged = true
      const rank = (s: Step) => (s.it.kind === 'domain' ? 0 : 1)
      plan.sort((x, y) => rank(x) - rank(y) || (x.it.name < y.it.name ? -1 : 1))
      for (const s of plan) {
        touched.add(s.it.sid)
        let wrote: boolean | null = false
        if (s.rename) d.store.setSyncId(s.it.kind, s.l!.id, s.it.sid) // the same content: only its sync name
        else wrote = s.it.kind === 'domain' ? takeDomain(projectId, s) : takeAccount(projectId, s, skip, theirDomains)
        if (wrote === null) {
          touched.delete(s.it.sid) // not taken (its domain isn't here)
          continue
        }
        // Its sign-ins now came from that PC (a Cloudflare inbox has none of its own: it goes with its domain).
        const signIns = s.it.kind === 'domain' || !!s.it.password
        if (signIns && !s.rename && (wrote || !s.l || s.l.state === 'fill')) copiedNow[s.it.sid] = { kind: s.it.kind, name: s.it.name, f: signInHash(k, s.it) }
        took++
      }
      // Inboxes, now that their accounts are here.
      for (const s of plan) if (s.it.kind === 'domain' && !s.rename) takeInbox(projectId, s.it)
    } catch (e) {
      failure = why(e)
    } finally {
      d.applied(projectId, countWords(got.items.filter((x) => x.kind === 'domain').length, got.items.filter((x) => x.kind === 'account').length))
    }

    // What this PC now holds of each item it wrote: the other PC's version (or, taken by the owner's pick, a change made
    // here on top of both), or, after a failure, half-copied on top of the version it had before.
    const after = snapshot(d.store, projectId)
    const bySid = new Map(after.ready ? after.items.filter((l) => l.sid).map((l) => [l.sid!, l]) : [])
    let odd = 0
    for (const it of incoming) {
      if (!touched.has(it.sid)) continue
      const l = bySid.get(it.sid)
      const h = l?.state === 'ok' && l.item ? contentHash(k, l.item) : ''
      const was = P.items[it.sid]
      const ki = kn(it.sid)
      if (h !== was?.h) (P.at ??= {})[it.sid] = d.now() // written here now
      if (failure) P.items[it.sid] = { vv: was?.vv ?? {}, h, is: 'partial', of: it.vv, was: pastOf(was) }
      else {
        P.items[it.sid] = { vv: settled.has(it.sid) ? tick(ki, join(ki, was?.vv ?? {}, it.vv, P.gone[it.sid]?.vv ?? {})) : it.vv, h, was: pastOf(was) }
        if (h !== contentHash(k, it)) odd++
      }
    }
    for (const [sid, vv] of agreed) {
      const e = P.items[sid]
      if (e && e.is !== 'partial') P.items[sid] = { vv, h: e.h, was: pastOf(e) }
    }
    for (const [sid, vv] of written) {
      const e = P.items[sid]
      if (e && !e.is) P.items[sid] = { vv, h: e.h, ...(e.was ? { was: e.was } : {}) }
    }
    // The clashes with that PC: as this take found them (a known one keeps its card); one it settled is over.
    let fresh = 0
    if (judged) {
      const both = (P.both ??= {})
      for (const [sid, c] of Object.entries(both)) if (c.pc === from && !found.has(sid) && !(failure && settled.has(sid))) endClash(P, sid)
      for (const [sid, c] of found) {
        const was = both[sid]
        if (was && was.pc !== from) continue // one clash per item at a time
        if (!was) fresh++
        // A known clash keeps its card's words (what was said of it), so it isn't asked anew, while this PC's copy is
        // still the version it was then (changed here since: judged as it is now).
        const same = !!was && (was.mine === null ? c.mine === null : c.mine !== null && vvKey(was.mine) === vvKey(c.mine))
        const kept = same && was?.older ? { older: true as const } : same && was?.unsure && !c.older ? { unsure: true as const } : {}
        both[sid] = { id: was?.id ?? d.newId(), ...c, ...kept, ...(was?.pick && c.theirs !== null ? { pick: was.pick } : {}) }
      }
      if (!Object.keys(both).length) delete P.both
    }
    r.copied = { ...(r.copied ?? {}), ...copiedNow }
    r.have = Object.fromEntries(got.items.map((it) => [it.sid, it.vv]))
    r.seen = digestOf(k, got.items.map((it) => [it.sid, vvKey(it.vv), contentHash(k, it)]), Object.fromEntries(got.gone.map((g) => [g.sid, { vv: g.vv }])))
    r.skip = skip
    delete r.waiting
    delete r.unread
    if (judged && !failure) delete r.back // said on this take's cards; later clashes are judged as usual
    const clash = [...new Set(Object.values(skip).filter((s) => s.why === 'clash').map((s) => s.name))].sort()
    const freshName = clash.some((n) => !(r.clash ?? []).includes(n))
    if (clash.length) r.clash = clash
    else delete r.clash
    const refusedNames = [...new Set(refused.map((x) => x.name))].sort()
    const freshRefused = refusedNames.some((n) => !(r.refused ?? []).includes(n)) || (refused.length > 0 && !r.refused)
    if (refused.length) r.refused = refusedNames
    else delete r.refused
    const name = nameOf(projectId, from)
    if (failure) {
      r.failed = { at: d.now(), why: failure }
      r.retryAt = d.now() + FAILED_RETRY_MS
      d.log(`mail sync: taking the mail settings from ${name} failed: ${failure}`)
    } else {
      delete r.failed
      if (Object.values(skip).some((s) => s.why === 'held')) r.retryAt = d.now() + RETRY_MS
      else delete r.retryAt
      if (took) d.log(`mail sync: took ${took} mail item(s) from ${name}${odd ? ` (${odd} came out different here)` : ''}`)
      // What every PC now holds the same is folded into one baseline (versions stay short however long it runs).
      foldAgreed(projectId)
    }
    store()
    if (freshName) {
      d.notify(projectId, `mail-sync-clash-${from.slice(0, 16)}-${clash.join(',').slice(0, 80)}`, MAIL_CLASH(name, clash))
      d.log(`mail sync: ${clash.length} mail item(s) differ from ${name}’s; neither was changed`)
    }
    if (freshRefused) d.notify(projectId, `mail-sync-refused-${from.slice(0, 16)}-${refusedNames.join(',').slice(0, 80)}`, MAIL_REFUSED(name, refused.map((x) => x.name), refused.every((x) => x.long)))
    if (fresh) d.log(`mail sync: ${fresh} mail item(s) were changed both here and on ${name}; neither was changed, the owner picks`)
    offerClashes()
    d.changed(projectId)
    return failure ? 'failed' : refused.length ? 'refused' : clash.length || found.size ? 'clash' : took ? 'took' : 'same'
  }

  // A domain added, finished or brought up to date: true when its sign-ins were written here.
  function takeDomain(projectId: string, s: { it: Item; l?: LocalItem }): boolean {
    const it = s.it
    const dom = it.domain!
    const token = it.token!
    let wrote = false
    let x = s.l ? d.store.domains(projectId).find((y) => y.id === s.l!.id) : undefined
    if (!x) {
      x = d.store.addDomain(projectId, it.name, dom.zoneId, token)
      wrote = true
    } else if (x.setup || x.zoneId !== dom.zoneId || d.store.domainToken(x.id) !== token) {
      x = d.store.finishDomain(projectId, x.id, dom.zoneId, token)
      wrote = true
    }
    d.store.setSyncId('domain', x.id, it.sid)
    const has = d.store.sender(x.id)
    if (dom.sender && it.sender) {
      if (!has || stable(has.sender) !== stable(dom.sender) || has.secret.user !== it.sender.user || has.secret.password !== it.sender.password) {
        d.store.setSender(x.id, dom.sender, it.sender)
        wrote = true
      }
    } else if (has || x.sender) d.store.clearSender(x.id)
    return wrote
  }

  // An account added, finished or brought up to date: true when its password was written here; null when it can't be
  // taken yet (a Cloudflare inbox whose domain isn't here whole).
  function takeAccount(projectId: string, s: { it: Item; l?: LocalItem }, skip: Record<string, Skip>, theirDomains: Map<string, string>): boolean | null {
    const it = s.it
    const w = it.account!
    const fields = { name: w.name, address: w.address, provider: w.provider, signIn: w.signIn, username: w.username, imap: w.imap, smtp: w.smtp, sendAs: [...w.sendAs], saveSent: w.saveSent }
    let a = s.l ? d.store.accounts(projectId).find((y) => y.id === s.l!.id) : undefined
    const keep = { keepLocal: true }
    const replace = (): void => {
      // The same account, older or not whole here, signing in another way now: the other PC's takes its place.
      d.closeAccount?.(a!.id)
      d.store.remove(projectId, a!.id, keep)
      a = undefined
    }
    if (w.domain) {
      // Only with its own domain: the other PC's copy of it is here whole (never another domain of the same name).
      const sid = theirDomains.get(w.domain)
      const dom = d.store.domains(projectId).find((x) => low(x.domain) === w.domain && !x.setup && d.store.domainToken(x.id) && !!sid && x.syncId === sid)
      if (!dom) {
        skip[it.sid] = { why: 'needs-domain', kind: it.kind, name: it.name, domain: w.domain, ...(sid ? { domainSid: sid } : {}) }
        return null
      }
      if (a && (!a.cloudflare || a.cloudflare.domainId !== dom.id)) replace()
      if (!a) a = d.store.addInboxAccount(projectId, { ...fields, cloudflare: { domainId: dom.id }, syncId: it.sid })
      else {
        update(projectId, a, fields)
        if (a.setup) d.store.setupDone(projectId, a.id)
      }
      d.store.setSyncId('account', a.id, it.sid)
      return false // it reads with its domain's sign-in
    }
    const password = it.password!
    if (a && (a.provider !== w.provider || a.signIn !== w.signIn || a.cloudflare)) replace()
    let wrote = false
    if (!a) {
      a = d.store.add(projectId, { ...fields, syncId: it.sid }, { password })
      wrote = true
    } else {
      update(projectId, a, fields)
      if (d.store.secret(a.id)?.password !== password) {
        d.store.setSecret(a.id, { password })
        wrote = true
      }
      if (a.setup) d.store.setupDone(projectId, a.id)
    }
    d.store.setSyncId('account', a.id, it.sid)
    return wrote
  }

  function update(projectId: string, a: MailAccount, f: Pick<MailAccount, 'name' | 'username' | 'imap' | 'smtp' | 'sendAs' | 'saveSent'>): void {
    const patch: Partial<Pick<MailAccount, 'name' | 'sendAs' | 'saveSent' | 'imap' | 'smtp' | 'username'>> = {}
    if (a.name !== f.name) patch.name = f.name
    if (a.username !== f.username) patch.username = f.username
    if (stable(a.imap) !== stable(f.imap)) patch.imap = f.imap
    if (stable(a.smtp) !== stable(f.smtp)) patch.smtp = f.smtp
    if (stable(a.sendAs) !== stable(f.sendAs)) patch.sendAs = f.sendAs
    if (a.saveSent !== f.saveSent) patch.saveSent = f.saveSent
    if (Object.keys(patch).length) d.store.update(projectId, a.id, patch)
  }

  // A domain's inbox made the same as the other PC's (its account is this PC's own copy of it).
  function takeInbox(projectId: string, it: Item): void {
    const x = d.store.domains(projectId).find((y) => low(y.domain) === it.name)
    if (!x) return
    const want = it.domain!.inbox
    const accounts = d.store.accounts(projectId)
    const mine = x.inbox ? inboxOf(x.inbox, (aid) => accounts.find((a) => a.id === aid)?.address) : undefined
    if (stable(mine) === stable(want)) return
    if (!want) return void d.store.setInbox(projectId, x.id, undefined)
    const { account, ...rest } = want
    const accountId = account ? accounts.find((a) => low(a.address) === low(account) && a.cloudflare?.domainId === x.id)?.id : undefined
    d.store.setInbox(projectId, x.id, { ...rest, agentId: x.inbox?.agentId ?? 'user', at: x.inbox?.at ?? d.now(), ...(accountId ? { accountId } : {}) } as DomainInbox)
  }

  function onDone(from: string, projectId: string, b: any): void {
    const s = answered.get(b.ask)
    if (!s || s.pc !== from || s.projectId !== projectId || !RESULTS.has(b.result)) return
    answered.delete(b.ask)
    const r = rec(projectId, from)
    if (b.result === 'busy') {
      // It couldn't look at its own mail just then: it is told again soon (it can't know it lacks anything).
      const lp = lastPoke.get(keyOf(projectId, from))
      if (lp) lp.again = true
      return
    }
    r.told = s.digest // what it now has of this PC's (a failed take there is tried again from there)
    // How this PC's mail fared there: shown in the window here (never "the same" while it couldn't all be taken).
    if (b.result === 'failed' || b.result === 'refused' || b.result === 'unread') r.there = { at: d.now(), why: b.result }
    else delete r.there
    store()
    d.changed(projectId)
  }

  return {
    // A `mail` message from a PC this project is synced with (the engine checked who sent it).
    receive(from: string, projectId: string, body: unknown): void {
      const b = body as any
      if (!b || typeof b !== 'object' || typeof b.t !== 'string') return
      if (!d.peers(projectId).some((p) => p.pc === from)) return
      if (!notFlood(from)) return
      const work = (async () => {
        marks(from, projectId, b)
        if (b.t === 'poke') {
          if (within(from, 'poke')) await ask(projectId, from)
        } else if (b.t === 'ask') await onAsk(from, projectId, b)
        else if (b.t === 'state' && HEX32.test(b.ask)) await onState(from, projectId, b)
        else if (b.t === 'done' && HEX32.test(b.ask)) onDone(from, projectId, b)
        // anything else: a newer Evani.App's word, ignored
      })()
        .catch((e) => d.log(`mail sync: ${why(e)}`))
        .finally(() => under.delete(work))
      under.add(work)
    },
    // Everything under way has run to its end (tests).
    idle: async (): Promise<void> => {
      while (under.size) await Promise.all([...under])
    },
    check,
    // Something in the mail store was saved: look again shortly (many saves in a row are one look).
    storeSaved(): void {
      if (soon) return
      soon = setTimeout(() => {
        soon = null
        void check().catch(() => undefined)
      }, 1500)
      ;(soon as { unref?: () => void }).unref?.()
    },
    // The Sync with… window's mail line for one PC (left out when there is nothing to say).
    view(projectId: string, pc: string): MailLine | undefined {
      const r = state().pairs[keyOf(projectId, pc)]
      const name = nameOf(projectId, pc)
      if (!r) return undefined
      const both = Object.values(state().projects[projectId]?.both ?? {})
        .filter((c) => c.pc === pc)
        .map((c) => c.name)
        .sort()
      if (both.length) return { kind: 'clash', line: `Your two PCs both changed ${listWords(both)}: pick which one both use on the card in this project’s chat. Until then neither was changed.` }
      if (unsaved) return { kind: 'failed', line: `Mail domains don’t go to or come from ${name} until this PC can save its mail sync records again. It keeps trying by itself, and nothing is lost meanwhile.` }
      if (r.unread) return { kind: 'failed', line: `The mail settings from ${name} couldn’t be read here, so nothing was changed here; they are asked for again every hour.` }
      if (r.refused?.length) return { kind: 'failed', line: `The mail settings for ${refusedWords(r.refused)} from ${name} can’t be taken on this PC (they came in a form it doesn’t take); the rest is kept the same.` }
      if (r.clash?.length) return { kind: 'clash', line: MAIL_CLASH(name, r.clash) }
      if (r.failed) return { kind: 'failed', line: `Mail domains from ${name} couldn’t all be taken here (${r.failed.why}); they are tried again shortly.` }
      if (r.there?.why === 'failed') return { kind: 'failed', line: `This PC’s mail settings couldn’t all be taken on ${name} just now; ${name} tries again shortly.` }
      if (r.there) return { kind: 'failed', line: `Some of this PC’s mail settings can’t be taken on ${name}; the note in this project’s chat there says which.` }
      if (r.waiting && d.now() - r.waiting.at < RETRY_MS * 2) return { kind: 'waiting', line: `Mail domains come across from ${name} once ${NOT_READY_WORDS[r.waiting.why]}.` }
      const n = now.get(projectId)
      if (n && r.seen && n.digest === r.seen && n.n > 0) return { kind: 'same', line: `Mail domains and sign-ins are the same as on ${name}.` }
      return undefined
    },
    stop(): void {
      if (soon) clearTimeout(soon)
      soon = null
      if (heardTimer) clearTimeout(heardTimer)
      heardTimer = null
      if (heardDirty) store()
      asks.clear()
      answered.clear()
      clashCards.clear() // their cards stay up for his click; asked again at the next start
    },
    // For tests: copies only.
    peek: () => ({
      pairs: structuredClone(state().pairs),
      projects: structuredClone(state().projects),
      digest: Object.fromEntries([...now].map(([k, v]) => [k, v.digest])),
      asks: asks.size,
      answered: answered.size,
      self, // this run's own tag ('' before its first change here)
      unsaved
    })
  }
}

export type MailSync = ReturnType<typeof createMailSync>
