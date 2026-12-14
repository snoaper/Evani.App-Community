// A real inbox on your own domain, kept by Cloudflare and read by Evani.App (the "Cloudflare
// inbox"). Cloudflare Email Routing hands each chosen address (support@, hello@...) to one small
// Email Worker per domain that Evani.App deploys; the Worker stores every message in Workers KV
// (free, no billing setup) and, if the address used to forward somewhere, still forwards it
// there. The Mail tab then lists and reads those stored messages through Cloudflare's API.
//
// Also here: telling where a domain's mail goes today (its MX records, read-only), and the
// guarded move of a domain's mail to Cloudflare (only after your yes on a card): a backup of
// every DNS record it touches first, Email Routing on, the old provider's MX removed, SPF
// merged (Cloudflare's include added, everything else kept), DKIM and DMARC left as they are,
// a read-only check afterwards, and an undo that puts the backed-up records back.
//
// No Electron: mailInboxCore.ts runs the steps, mail.ts wires them up, and tests run all of it
// against a stand-in Cloudflare (scripts/fakeMail.mjs). The token is never in a message: every
// error goes through scrubToken.

import { CloudflareError, cleanDomain, scrubToken } from './mailCloudflareCore'
import { parseAddresses } from './mailMimeCore'
import type { DnsBackupRecord, MailDnsCheck, MailFolder, MailHost, MailListItem, MailListPage } from '../shared/mail'
import { MAIL_GONE_LINE } from '../shared/mailOpen'

export const CF_ROUTE_MX = '.mx.cloudflare.net'
export const CF_SPF_INCLUDE = '_spf.mx.cloudflare.net'
export const INBOX_PREFIX = 'inbox/'
export const TRASH_PREFIX = 'trash/'
export const ARCHIVE_PREFIX = 'archive/'
export const SENT_PREFIX = 'sent/'
export const BOX_PREFIX = 'box/' // your own folders: box/<folder id>/
export const FOLDERS_KEY = 'meta/folders' // your own folders' names and places (JSON), so every device sees them
export const LAST_KEY = 'meta/last' // the newest arrival, written by the Worker: one cheap read tells the Mail tab something came
// What Evani.App itself just moved, deleted or filed (on any computer, from the Mail tab or an agent's
// tool): one cheap read tells every other Mail tab on this inbox that something changed, and which emails
// left which folder (Workers KV's own list can go on showing them for up to a minute).
export const CHANGED_KEY = 'meta/changed'
// Bumped whenever the Worker's code changes; the Mail tab updates an older Worker once (mail.ts).
export const INBOX_WORKER_VERSION = 2
// Whether this Evani.App should put its own Worker in place on a ready inbox: only over an older one (or one of no
// known version), never over the same or a newer one. The inbox's record travels with project sync (SAFE-45), so
// two PCs on different Evani.App builds would otherwise take turns putting their own Worker back on every run; now
// the newer build puts its Worker in place once and the older one leaves it.
export function workerUpgradeDue(inbox: { state?: string; workerVersion?: number; cfAccountId?: string; namespaceId?: string; script?: string } | undefined, version: number = INBOX_WORKER_VERSION): boolean {
  if (!inbox || inbox.state !== 'ready' || !inbox.cfAccountId || !inbox.namespaceId || !inbox.script) return false
  const live = typeof inbox.workerVersion === 'number' && Number.isFinite(inbox.workerVersion) ? inbox.workerVersion : 0
  return live < version
}
const MAX_TS = 9999999999999 // keys sort newest first: (MAX_TS - arrival time), zero-padded
const PAGE = 50
// How long a key known to have left its folder is kept off that folder's list, whatever KV's list says.
// KV's list can trail a write or a delete (about a minute at most); after this, the list is the authority again.
const LEFT_MS = 10 * 60_000

export interface CfResponse {
  ok: boolean
  status: number
  json: () => Promise<any>
  arrayBuffer: () => Promise<ArrayBuffer>
}
export type CfFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string | Uint8Array; signal?: AbortSignal }) => Promise<CfResponse>

export interface CfCtx {
  base: string // https://api.cloudflare.com/client/v4 (a stand-in in tests)
  token: string
  fetch: CfFetch
  doh?: string // DNS over HTTPS, for the public view of MX (https://cloudflare-dns.com/dns-query)
}

// The steps that need more than reading, and the token permission each one needs.
export type InboxStep = 'kv' | 'worker' | 'rules' | 'dns' | 'routing'
export const STEP_PERMISSION: Record<InboxStep, string> = {
  kv: 'Account → Workers KV Storage → Edit',
  worker: 'Account → Workers Scripts → Edit',
  rules: 'Zone → Email Routing Rules → Edit',
  dns: 'Zone → DNS → Edit',
  routing: 'Zone → Zone Settings → Edit'
}

// The whole list a token needs, so one card names everything at once.
export function permissionsNeeded(needsSwitch: boolean): string[] {
  const list = [STEP_PERMISSION.worker, STEP_PERMISSION.kv, STEP_PERMISSION.rules]
  if (needsSwitch) list.push(STEP_PERMISSION.dns, STEP_PERMISSION.routing)
  list.push('Zone → Zone → Read')
  return list
}

// Cloudflare said no to a change: the token lacks a permission.
export class InboxAccessError extends Error {
  step: InboxStep
  constructor(step: InboxStep, message: string) {
    super(message)
    this.step = step
  }
}

// ---- Talking to Cloudflare ----

interface CallOpts {
  json?: unknown
  body?: string | Uint8Array
  contentType?: string
  raw?: boolean
  step?: InboxStep // a write: a refusal becomes an InboxAccessError for this step
}

async function request(ctx: CfCtx, method: string, path: string, o: CallOpts = {}): Promise<{ result: any; info: any; raw?: Buffer }> {
  let res: CfResponse
  const headers: Record<string, string> = { Authorization: `Bearer ${ctx.token}`, Accept: o.raw ? '*/*' : 'application/json' }
  let body: string | Uint8Array | undefined
  if (o.json !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(o.json)
  } else if (o.body !== undefined) {
    headers['Content-Type'] = o.contentType ?? 'application/octet-stream'
    body = o.body
  }
  try {
    res = await ctx.fetch(`${ctx.base.replace(/\/+$/, '')}${path}`, { method, headers, ...(body !== undefined ? { body } : {}), signal: AbortSignal.timeout(60_000) })
  } catch (e) {
    throw new CloudflareError('network', scrubToken(`Couldn’t reach Cloudflare (${(e as Error).message}).`, ctx.token))
  }
  if (o.raw && res.ok) return { result: null, info: null, raw: Buffer.from(await res.arrayBuffer()) }
  let data: any = null
  try {
    data = await res.json()
  } catch {
    // not JSON
  }
  if (res.ok && data?.success !== false) return { result: data?.result, info: data?.result_info }
  const first = Array.isArray(data?.errors) ? data.errors[0] : undefined
  const said = scrubToken(first?.message ? String(first.message) : `error ${res.status}`, ctx.token)
  const refused = res.status === 401 || res.status === 403 || first?.code === 10000 || first?.code === 9109
  if (refused && o.step) throw new InboxAccessError(o.step, `Cloudflare refused this step (${said}). The token needs ${STEP_PERMISSION[o.step]}.`)
  if (refused) throw new CloudflareError('auth', `Cloudflare didn’t let the token read this (${said}).`)
  if (res.status === 404) throw new CloudflareError('not-found', `Cloudflare couldn’t find that (${said}).`)
  throw new CloudflareError(res.status >= 500 ? 'server' : 'invalid', `Cloudflare said no: ${said}.`)
}

const enc = encodeURIComponent

// ---- Where a domain's mail goes today (read-only) ----

export interface ZoneInfo {
  id: string
  name: string
  accountId: string
}

export interface DnsRecord extends DnsBackupRecord {}

export interface DomainLook {
  zone: ZoneInfo
  routing: { enabled: boolean; status: string } | null // null: the token can't read it
  mx: DnsRecord[] // the domain's own MX records (not subdomains like cf-bounce.)
  mxFrom: 'api' | 'public'
  mailHost: MailHost
  needsSwitch: boolean // its mail isn't on Cloudflare Email Routing yet
  sendingKept: boolean // Cloudflare's sending (cf-bounce.) is set up, and the move leaves it alone
}

export function classifyMx(hosts: string[]): MailHost {
  const h = hosts.map((x) => x.toLowerCase().replace(/\.$/, '')).filter(Boolean)
  if (!h.length) return 'none'
  if (h.every((x) => x.endsWith(CF_ROUTE_MX))) return 'cloudflare'
  if (h.some((x) => x.endsWith('.mail.protection.outlook.com') || x.endsWith('.outlook.com'))) return 'microsoft'
  if (h.some((x) => x.endsWith('google.com') || x.endsWith('googlemail.com'))) return 'google'
  return 'other'
}

export const MAIL_HOST_NAME: Record<MailHost, string> = {
  cloudflare: 'Cloudflare Email Routing',
  microsoft: 'Microsoft 365',
  google: 'Google Workspace',
  other: 'another email provider',
  none: 'nowhere (no mail servers are set)'
}

export async function findZoneWithAccount(ctx: CfCtx, domain: string): Promise<ZoneInfo> {
  const name = cleanDomain(domain)
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(name)) throw new CloudflareError('invalid', 'That doesn’t look like a domain name (like example.com).')
  const { result } = await request(ctx, 'GET', `/zones?name=${enc(name)}`)
  const zone = Array.isArray(result) ? result.find((z: any) => String(z?.name).toLowerCase() === name) : undefined
  if (!zone?.id) throw new CloudflareError('not-found', `The Cloudflare key can’t see ${name}. Check the domain is on this Cloudflare account.`)
  const accountId = String(zone.account?.id ?? '')
  if (!accountId) throw new CloudflareError('invalid', `Cloudflare didn’t say which account ${name} is in.`)
  return { id: String(zone.id), name, accountId }
}

const recordOf = (r: any): DnsRecord => ({
  id: String(r.id),
  type: String(r.type),
  name: String(r.name).toLowerCase(),
  content: String(r.content ?? ''),
  ...(r.priority !== undefined && r.priority !== null ? { priority: Number(r.priority) } : {}),
  ...(r.ttl !== undefined ? { ttl: Number(r.ttl) } : {}),
  ...(typeof r.proxied === 'boolean' ? { proxied: r.proxied } : {})
})

export async function listDns(ctx: CfCtx, zoneId: string, type: string): Promise<DnsRecord[]> {
  const out: DnsRecord[] = []
  for (let page = 1; page <= 20; page++) {
    const { result, info } = await request(ctx, 'GET', `/zones/${enc(zoneId)}/dns_records?type=${enc(type)}&per_page=500&page=${page}`)
    for (const r of Array.isArray(result) ? result : []) out.push(recordOf(r))
    if (!info || !info.total_pages || page >= Number(info.total_pages)) break
  }
  return out
}

// The public answer (DNS over HTTPS), when the token can't read DNS records.
export async function publicMx(ctx: CfCtx, domain: string): Promise<string[]> {
  if (!ctx.doh) return []
  try {
    const res = await ctx.fetch(`${ctx.doh}?name=${enc(domain)}&type=MX`, { method: 'GET', headers: { Accept: 'application/dns-json' }, signal: AbortSignal.timeout(15_000) })
    const data = await res.json()
    return (Array.isArray(data?.Answer) ? data.Answer : []).filter((a: any) => Number(a?.type) === 15).map((a: any) => String(a.data).trim().split(/\s+/).pop() ?? '')
  } catch {
    return []
  }
}

export async function lookAtDomain(ctx: CfCtx, domain: string): Promise<DomainLook> {
  const zone = await findZoneWithAccount(ctx, domain)
  let routing: DomainLook['routing'] = null
  try {
    const { result } = await request(ctx, 'GET', `/zones/${enc(zone.id)}/email/routing`)
    routing = { enabled: result?.enabled === true, status: String(result?.status ?? '') }
  } catch (e) {
    if (!(e instanceof CloudflareError && (e.kind === 'auth' || e.kind === 'not-found'))) throw e
  }
  let mx: DnsRecord[] = []
  let mxFrom: DomainLook['mxFrom'] = 'api'
  let sendingKept = false
  try {
    const all = await listDns(ctx, zone.id, 'MX')
    mx = all.filter((r) => r.name === zone.name)
    sendingKept = all.some((r) => r.name === `cf-bounce.${zone.name}`)
  } catch (e) {
    if (!(e instanceof CloudflareError && e.kind === 'auth')) throw e
    mxFrom = 'public'
    mx = (await publicMx(ctx, zone.name)).map((content, i) => ({ id: `public-${i}`, type: 'MX', name: zone.name, content }))
  }
  const mailHost = classifyMx(mx.map((r) => r.content))
  return { zone, routing, mx, mxFrom, mailHost, needsSwitch: mailHost !== 'cloudflare' || routing?.enabled !== true, sendingKept }
}

// ---- SPF ----

const unquote = (s: string): string => {
  const t = String(s ?? '').trim()
  // "part one" "part two" → joined, as DNS does
  if (/^".*"$/s.test(t)) return t.replace(/"\s*"/g, '').replace(/^"|"$/g, '')
  return t
}
export const isSpf = (content: string): boolean => /^v=spf1(\s|$)/i.test(unquote(content))
// Whether an SPF record has Cloudflare's include as one of its terms (not just as text in it).
export const hasCfInclude = (content: string, include = CF_SPF_INCLUDE): boolean =>
  unquote(content)
    .split(/\s+/)
    .some((t) => t.toLowerCase().replace(/^\+/, '') === `include:${include}`)

// Adds Cloudflare's include to an SPF record, keeping every other mechanism and its "all"
// (and anything from extra SPF records merged in). Already there: unchanged.
export function mergeSpf(spf: string, extra: string[] = [], include = CF_SPF_INCLUDE): string {
  const terms = (s: string) => unquote(s).split(/\s+/).filter((t) => t && !/^v=spf1$/i.test(t))
  const main = terms(spf)
  const isAll = (t: string) => /^[-~+?]?all$/i.test(t) || /^redirect=/i.test(t)
  const tail = main.filter(isAll)
  const out: string[] = main.filter((t) => !isAll(t))
  for (const s of extra) for (const t of terms(s)) if (!isAll(t) && !out.some((o) => o.toLowerCase() === t.toLowerCase())) out.push(t)
  if (!out.some((t) => hasCfInclude(t, include))) out.push(`include:${include}`)
  return ['v=spf1', ...out, ...(tail.length ? tail : ['~all'])].join(' ')
}
const quoteLike = (original: string, value: string) => (String(original).trim().startsWith('"') ? `"${value}"` : value)

// ---- Moving a domain's mail to Cloudflare (only after your yes) ----

const touched = (r: DnsRecord, domain: string) =>
  (r.type === 'MX' && r.name === domain) || (r.type === 'TXT' && ((r.name === domain && isSpf(r.content)) || r.name === `cf2024-1._domainkey.${domain}`))

// Every record the move may change or remove: the domain's MX, its SPF, Email Routing's DKIM.
export async function snapshotMailDns(ctx: CfCtx, zone: ZoneInfo): Promise<DnsRecord[]> {
  const mx = await listDns(ctx, zone.id, 'MX')
  const txt = await listDns(ctx, zone.id, 'TXT')
  return [...mx, ...txt].filter((r) => touched(r, zone.name))
}

export interface SwitchResult {
  removed: DnsRecord[] // the old provider's MX
  created: string[] // records the move added (undo removes them)
  // `after` is read back from Cloudflare after the write, not what was asked for; `ok` is
  // one SPF record at the domain with Cloudflare's include in it.
  spf: { before: string; after: string; ok: boolean }
}

async function needed(ctx: CfCtx, zoneId: string): Promise<DnsRecord[]> {
  try {
    const { result } = await request(ctx, 'GET', `/zones/${enc(zoneId)}/email/routing/dns`)
    const list = Array.isArray(result) ? result : Array.isArray(result?.records) ? result.records : []
    return list.map((r: any, i: number) => recordOf({ id: `needed-${i}`, ...r }))
  } catch {
    return []
  }
}

const sameHost = (a: string, b: string) => a.toLowerCase().replace(/\.$/, '') === b.toLowerCase().replace(/\.$/, '')

// The move itself. The caller has saved `before` (snapshotMailDns) first.
export async function switchMailToCloudflare(ctx: CfCtx, zone: ZoneInfo, before: DnsRecord[]): Promise<SwitchResult> {
  const z = enc(zone.id)
  const removed: DnsRecord[] = []
  const removeForeignMx = async () => {
    for (const r of (await listDns(ctx, zone.id, 'MX')).filter((x) => x.name === zone.name && !x.content.toLowerCase().replace(/\.$/, '').endsWith(CF_ROUTE_MX))) {
      await request(ctx, 'DELETE', `/zones/${z}/dns_records/${enc(r.id)}`, { step: 'dns' })
      removed.push(r)
    }
  }
  // 1. Email Routing on (Cloudflare adds its MX, SPF and DKIM). If it won't while another
  //    provider's MX is there, those go first and it's asked again.
  try {
    await request(ctx, 'POST', `/zones/${z}/email/routing/dns`, { json: {}, step: 'routing' })
  } catch (e) {
    if (e instanceof InboxAccessError) throw e
    await removeForeignMx()
    await request(ctx, 'POST', `/zones/${z}/email/routing/dns`, { json: {}, step: 'routing' })
  }
  // 2. The old provider's MX out.
  await removeForeignMx()
  // 3. Anything Email Routing needs that still isn't there (its MX and DKIM), added.
  const now = [...(await listDns(ctx, zone.id, 'MX')), ...(await listDns(ctx, zone.id, 'TXT'))]
  for (const want of await needed(ctx, zone.id)) {
    if (want.type === 'MX' && !now.some((r) => r.type === 'MX' && r.name === want.name && sameHost(r.content, want.content))) {
      await request(ctx, 'POST', `/zones/${z}/dns_records`, { json: { type: 'MX', name: want.name, content: want.content.replace(/\.$/, ''), priority: want.priority ?? 10, ttl: 1 }, step: 'dns' })
    }
    if (want.type === 'TXT' && !isSpf(want.content) && !now.some((r) => r.type === 'TXT' && r.name === want.name)) {
      await request(ctx, 'POST', `/zones/${z}/dns_records`, { json: { type: 'TXT', name: want.name, content: want.content, ttl: 1 }, step: 'dns' })
    }
  }
  // 4. One SPF record at the domain: the one it had, with Cloudflare's include merged in.
  const spfs = (await listDns(ctx, zone.id, 'TXT')).filter((r) => r.name === zone.name && isSpf(r.content))
  const original = spfs.find((r) => before.some((b) => b.id === r.id)) ?? spfs[0]
  const beforeSpf = original ? unquote(original.content) : ''
  let afterSpf: string
  if (!original) {
    afterSpf = mergeSpf('v=spf1 ~all')
    await request(ctx, 'POST', `/zones/${z}/dns_records`, { json: { type: 'TXT', name: zone.name, content: afterSpf, ttl: 1 }, step: 'dns' })
  } else {
    const others = spfs.filter((r) => r.id !== original.id)
    afterSpf = mergeSpf(original.content, others.map((r) => r.content))
    if (afterSpf !== beforeSpf) await request(ctx, 'PATCH', `/zones/${z}/dns_records/${enc(original.id)}`, { json: { content: quoteLike(original.content, afterSpf) }, step: 'dns' })
    for (const r of others) await request(ctx, 'DELETE', `/zones/${z}/dns_records/${enc(r.id)}`, { step: 'dns' })
  }
  const after = await snapshotMailDns(ctx, zone)
  // What Cloudflare now holds, so a write that didn't take is reported, not assumed.
  const nowSpf = after.filter((r) => r.type === 'TXT' && r.name === zone.name && isSpf(r.content))
  const spfAfter = nowSpf.length === 1 ? unquote(nowSpf[0].content) : nowSpf.length ? nowSpf.map((r) => unquote(r.content)).join(' | ') : ''
  const spfOk = nowSpf.length === 1 && hasCfInclude(nowSpf[0].content)
  return { removed, created: after.filter((r) => !before.some((b) => b.id === r.id)).map((r) => r.id), spf: { before: beforeSpf, after: spfAfter, ok: spfOk } }
}

// Undo: the records the move added go, and every backed-up record is put back as it was.
export async function undoMailSwitch(ctx: CfCtx, zone: ZoneInfo, backup: DnsRecord[], created: string[]): Promise<void> {
  const z = enc(zone.id)
  // Turning Email Routing off may also take Cloudflare MX records off other names (like
  // cf-bounce., which sending uses): those are put back as they were.
  const otherMx = (await listDns(ctx, zone.id, 'MX')).filter((r) => r.name !== zone.name)
  try {
    await request(ctx, 'DELETE', `/zones/${z}/email/routing/dns`, { step: 'routing' })
  } catch (e) {
    if (e instanceof InboxAccessError) throw e
    // already off
  }
  const stillMx = await listDns(ctx, zone.id, 'MX')
  for (const r of otherMx) {
    if (stillMx.some((s) => s.name === r.name && sameHost(s.content, r.content))) continue
    await request(ctx, 'POST', `/zones/${z}/dns_records`, { json: { type: 'MX', name: r.name, content: r.content, priority: r.priority ?? 10, ttl: r.ttl ?? 1 }, step: 'dns' })
  }
  const now = await snapshotMailDns(ctx, zone)
  for (const id of created) {
    if (!now.some((r) => r.id === id)) continue
    await request(ctx, 'DELETE', `/zones/${z}/dns_records/${enc(id)}`, { step: 'dns' })
  }
  for (const b of backup) {
    const body = { type: b.type, name: b.name, content: b.content, ttl: b.ttl ?? 1, ...(b.priority !== undefined ? { priority: b.priority } : {}), ...(b.proxied !== undefined ? { proxied: b.proxied } : {}) }
    if (now.some((r) => r.id === b.id)) await request(ctx, 'PUT', `/zones/${z}/dns_records/${enc(b.id)}`, { json: body, step: 'dns' })
    else await request(ctx, 'POST', `/zones/${z}/dns_records`, { json: body, step: 'dns' })
  }
}

// ---- Afterwards: a read-only check of MX, SPF, DKIM and DMARC ----

export async function checkMailDns(ctx: CfCtx, zone: ZoneInfo, at: number): Promise<MailDnsCheck> {
  const d = zone.name
  const mx = (await listDns(ctx, zone.id, 'MX')).filter((r) => r.name === d)
  const txt = await listDns(ctx, zone.id, 'TXT')
  const spfs = txt.filter((r) => r.name === d && isSpf(r.content))
  const dkim = txt.filter((r) => r.name === `cf2024-1._domainkey.${d}`)
  const sendDkim = txt.filter((r) => r.name === `cf-bounce._domainkey.${d}`)
  const dmarc = txt.filter((r) => r.name === `_dmarc.${d}`)
  let routing = ''
  try {
    const { result } = await request(ctx, 'GET', `/zones/${enc(zone.id)}/email/routing`)
    routing = result?.enabled ? String(result?.status ?? 'on') : 'off'
  } catch {
    routing = 'unknown'
  }
  const mxOk = mx.length > 0 && classifyMx(mx.map((r) => r.content)) === 'cloudflare'
  const spfOk = spfs.length === 1 && hasCfInclude(spfs[0].content)
  return {
    at,
    routing,
    mx: { ok: mxOk, line: mx.length ? mx.map((r) => `${r.priority ?? ''} ${r.content}`.trim()).join(', ') : 'none' },
    spf: { ok: spfOk, line: spfs.length === 1 ? unquote(spfs[0].content) : spfs.length ? `${spfs.length} SPF records (there must be one)` : 'none' },
    dkim: { ok: dkim.length > 0, line: `${dkim.length ? 'Email Routing key present' : 'Email Routing key missing'}; sending key (cf-bounce) ${sendDkim.length ? 'present' : 'missing'}` },
    dmarc: { ok: dmarc.length > 0, line: dmarc.length ? unquote(dmarc[0].content) : 'none' },
    ok: mxOk && spfOk && dkim.length > 0
  }
}

// ---- The Worker ----

export const inboxScriptName = (domain: string): string => `vibedeck-inbox-${cleanDomain(domain).replace(/[^a-z0-9]+/g, '-')}`.slice(0, 63).replace(/-+$/, '')
export const inboxNamespaceTitle = (domain: string): string => `vibedeck-inbox-${cleanDomain(domain)}`

// Stores each message in KV (key: inbox/<newest first>.<uid>, small metadata for the list) and
// forwards it on to wherever the address used to forward. If it can't be stored and there is
// nowhere to forward, the sender gets a bounce rather than the mail vanishing.
export function inboxWorkerSource(): string {
  return `// Evani.App inbox (version ${INBOX_WORKER_VERSION}): stores mail for the Mail tab. Deployed by Evani.App; safe to delete.
const MAX_TS = ${MAX_TS}
const enc = new TextEncoder()
export default {
  async email(message, env, ctx) {
    const to = String(message.to || '').toLowerCase()
    let forwards = []
    try { forwards = JSON.parse(env.FORWARDS || '{}')[to] || [] } catch (e) { forwards = [] }
    let stored = false
    try {
      const raw = await new Response(message.raw).arrayBuffer()
      const now = Date.now()
      const uid = now * 1000 + Math.floor(Math.random() * 1000)
      const key = '${INBOX_PREFIX}' + String(MAX_TS - now).padStart(13, '0') + '.' + uid
      const h = (n, max) => String(message.headers.get(n) || '').replace(/\\s+/g, ' ').slice(0, max)
      const meta = { u: uid, d: now, z: raw.byteLength, t: to.slice(0, 120), f: h('from', 200), s: h('subject', 300), a: /multipart\\/mixed/i.test(h('content-type', 100)) ? 1 : 0 }
      while (enc.encode(JSON.stringify(meta)).length > 1000 && meta.s.length) meta.s = meta.s.slice(0, Math.max(0, meta.s.length - 40))
      if (raw.byteLength <= 25 * 1024 * 1024 - 1024) {
        await env.MAIL.put(key, raw, { metadata: meta })
        stored = true
        // The newest arrival, so the Mail tab sees new mail with one read instead of a list.
        try { await env.MAIL.put('${LAST_KEY}', JSON.stringify({ k: key, m: meta })) } catch (e) {}
      }
    } catch (e) {
      console.log('Evani.App inbox: could not store a message: ' + (e && e.message))
    }
    for (const dest of forwards) {
      try { await message.forward(dest) } catch (e) { console.log('Evani.App inbox: could not forward: ' + (e && e.message)) }
    }
    if (!stored && !forwards.length) message.setReject('Mailbox temporarily unavailable')
  }
}
`
}

// The upload: multipart/form-data built by hand (metadata + the module).
export function workerUpload(source: string, bindings: object[], boundary = `----vibedeck${Math.random().toString(16).slice(2)}`): { body: string; contentType: string } {
  const metadata = { main_module: 'worker.js', compatibility_date: '2026-09-01', bindings }
  const body =
    `--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="worker.js"; filename="worker.js"\r\nContent-Type: application/javascript+module\r\n\r\n${source}\r\n` +
    `--${boundary}--\r\n`
  return { body, contentType: `multipart/form-data; boundary=${boundary}` }
}

// ---- Setting up the inbox: storage, Worker, routes ----

export interface InboxSetup {
  namespaceId: string
  script: string
  forwards: Record<string, string[]>
  routed: string[] // addresses that now arrive in the inbox
  skipped: { address: string; why: string }[]
}

// The Worker's code with its storage and forwards: at setup, and once when a newer version
// ships (the routes and stored mail are untouched; Cloudflare swaps the code in one step).
export async function deployInboxWorker(ctx: CfCtx, accountId: string, script: string, namespaceId: string, forwards: Record<string, string[]>): Promise<void> {
  const upload = workerUpload(inboxWorkerSource(), [
    { type: 'kv_namespace', name: 'MAIL', namespace_id: namespaceId },
    { type: 'plain_text', name: 'FORWARDS', text: JSON.stringify(forwards) }
  ])
  await request(ctx, 'PUT', `/accounts/${enc(accountId)}/workers/scripts/${enc(script)}`, { body: upload.body, contentType: upload.contentType, step: 'worker' })
}

async function findOrMakeNamespace(ctx: CfCtx, accountId: string, title: string): Promise<string> {
  for (let page = 1; page <= 10; page++) {
    const { result, info } = await request(ctx, 'GET', `/accounts/${enc(accountId)}/storage/kv/namespaces?per_page=100&page=${page}`)
    const hit = (Array.isArray(result) ? result : []).find((n: any) => n?.title === title)
    if (hit?.id) return String(hit.id)
    if (!info || !info.total_pages || page >= Number(info.total_pages)) break
  }
  const { result } = await request(ctx, 'POST', `/accounts/${enc(accountId)}/storage/kv/namespaces`, { json: { title }, step: 'kv' })
  if (!result?.id) throw new CloudflareError('invalid', 'Cloudflare didn’t make the storage for the inbox.')
  return String(result.id)
}

const literalTo = (r: any): string => {
  const m = Array.isArray(r?.matchers) ? r.matchers.find((x: any) => x?.type === 'literal' && x?.field === 'to') : undefined
  return m ? String(m.value ?? '').toLowerCase() : ''
}

export async function setupInbox(ctx: CfCtx, zone: ZoneInfo, addresses: string[], keep: { namespaceId?: string; forwards?: Record<string, string[]> } = {}): Promise<InboxSetup> {
  const script = inboxScriptName(zone.name)
  const z = enc(zone.id)
  // Storage first (a refused write here changes nothing else).
  const namespaceId = keep.namespaceId || (await findOrMakeNamespace(ctx, zone.accountId, inboxNamespaceTitle(zone.name)))
  // What each address does today.
  const { result } = await request(ctx, 'GET', `/zones/${z}/email/routing/rules?per_page=50`)
  const rules = (Array.isArray(result) ? result : []).filter((r: any) => literalTo(r))
  const forwards: Record<string, string[]> = { ...(keep.forwards ?? {}) }
  const skipped: InboxSetup['skipped'] = []
  const plan: { address: string; rule?: any }[] = []
  for (const address of addresses) {
    const rule = rules.find((r: any) => literalTo(r) === address)
    const action = Array.isArray(rule?.actions) ? rule.actions[0] : undefined
    if (action?.type === 'worker' && !(Array.isArray(action.value) ? action.value : []).includes(script)) {
      skipped.push({ address, why: `it already goes to your own email Worker (${(action.value ?? []).join(', ') || 'another Worker'}), which Evani.App leaves alone` })
      continue
    }
    if (action?.type === 'forward' && Array.isArray(action.value) && action.value.length) forwards[address] = [...new Set([...(forwards[address] ?? []), ...action.value.map(String)])]
    plan.push({ address, rule })
  }
  // The Worker (before any route points at it), with the forwards it keeps.
  await deployInboxWorker(ctx, zone.accountId, script, namespaceId, forwards)
  // Routes: only the addresses asked for; the catch-all is never touched.
  const routed: string[] = []
  for (const { address, rule } of plan) {
    const body = { name: `Evani.App inbox: ${address}`, enabled: true, matchers: [{ type: 'literal', field: 'to', value: address }], actions: [{ type: 'worker', value: [script] }], ...(rule?.priority !== undefined ? { priority: rule.priority } : {}) }
    const id = rule ? String(rule.id ?? rule.tag ?? '') : ''
    if (id) await request(ctx, 'PUT', `/zones/${z}/email/routing/rules/${enc(id)}`, { json: body, step: 'rules' })
    else await request(ctx, 'POST', `/zones/${z}/email/routing/rules`, { json: body, step: 'rules' })
    routed.push(address)
  }
  return { namespaceId, script, forwards, routed, skipped }
}

// ---- Reading the inbox (the Mail tab) ----

export interface InboxWhere {
  ctx: CfCtx
  accountId: string // the Cloudflare account
  namespaceId: string
}

interface KvKey {
  name: string
  metadata?: any
}

// Your own folders, kept in the inbox's own storage (FOLDERS_KEY) so they survive a restart and
// show on every device. A folder's mail lives under box/<id>/; its path in the Mail tab is f:<id>.
// parent: another folder's id, or 'Archive' (an archived folder).
export interface CfFolderEntry {
  id: string
  name: string
  parent?: string
}
export interface CfFolderBook {
  v: 1
  folders: CfFolderEntry[]
}

const FIXED_PREFIX: Record<string, string> = { INBOX: INBOX_PREFIX, Sent: SENT_PREFIX, Archive: ARCHIVE_PREFIX, Trash: TRASH_PREFIX }
const FIXED_NAME: Record<string, string> = { INBOX: 'Inbox', Sent: 'Sent', Archive: 'Archive', Trash: 'Trash' }
export const uidOfKey = (name: string): number => Number(name.slice(name.lastIndexOf('.') + 1))
export const keyFor = (prefix: string, uid: number): string => `${prefix}${String(MAX_TS - Math.floor(uid / 1000)).padStart(13, '0')}.${uid}`
export const isOwnFolderPath = (path: string): boolean => /^f:[a-z0-9]{4,24}$/.test(String(path))
export const ownFolderPath = (id: string): string => `f:${id}`
const idOfPath = (path: string): string => String(path).slice(2)

// The registry as read from storage: anything odd in it is dropped, never trusted.
export function parseFolderBook(text: string | undefined | null): CfFolderBook {
  let raw: any = null
  try {
    raw = text ? JSON.parse(text) : null
  } catch {
    raw = null
  }
  const folders: CfFolderEntry[] = []
  for (const f of Array.isArray(raw?.folders) ? raw.folders : []) {
    const id = String(f?.id ?? '')
    const name = String(f?.name ?? '').slice(0, 100)
    if (!/^[a-z0-9]{4,24}$/.test(id) || !name || folders.some((x) => x.id === id)) continue
    const parent = f?.parent === 'Archive' || /^[a-z0-9]{4,24}$/.test(String(f?.parent ?? '')) ? String(f.parent) : undefined
    folders.push({ id, name, ...(parent && parent !== id ? { parent } : {}) })
  }
  return { v: 1, folders }
}

// The tree in the order the Mail tab shows it: depth-first, by name, with each folder's depth.
// A folder whose parent is gone (or a loop) shows at the top.
export function folderTree(book: CfFolderBook): { entry: CfFolderEntry; depth: number; under: 'Archive' | null }[] {
  const ids = new Set(book.folders.map((f) => f.id))
  const parentOf = (f: CfFolderEntry): string | undefined => (f.parent === 'Archive' || (f.parent && ids.has(f.parent)) ? f.parent : undefined)
  const byName = (x: CfFolderEntry, y: CfFolderEntry) => x.name.localeCompare(y.name, undefined, { sensitivity: 'base' })
  const out: { entry: CfFolderEntry; depth: number; under: 'Archive' | null }[] = []
  const seen = new Set<string>()
  const walk = (parent: string | undefined, depth: number, under: 'Archive' | null) => {
    for (const f of book.folders.filter((x) => parentOf(x) === parent).sort(byName)) {
      if (seen.has(f.id)) continue
      seen.add(f.id)
      out.push({ entry: f, depth, under })
      walk(f.id, depth + 1, under)
    }
  }
  walk('Archive', 1, 'Archive')
  walk(undefined, 0, null)
  // Loops (a inside b inside a): shown at the top so nothing is lost.
  for (const f of book.folders) if (!seen.has(f.id)) (seen.add(f.id), out.push({ entry: f, depth: 0, under: null }), walk(f.id, 1, null))
  return out
}

// A folder and every folder inside it (ids), deepest first.
export function folderAndInside(book: CfFolderBook, id: string): string[] {
  const out: string[] = []
  const walk = (x: string) => {
    for (const f of book.folders.filter((y) => y.parent === x)) if (!out.includes(f.id)) walk(f.id)
    out.push(x)
  }
  walk(id)
  return out
}

async function listKeys(w: InboxWhere, prefix: string): Promise<KvKey[]> {
  const out: KvKey[] = []
  let cursor = ''
  for (let i = 0; i < 20; i++) {
    const { result, info } = await request(w.ctx, 'GET', `/accounts/${enc(w.accountId)}/storage/kv/namespaces/${enc(w.namespaceId)}/keys?prefix=${enc(prefix)}&limit=1000${cursor ? `&cursor=${enc(cursor)}` : ''}`)
    for (const k of Array.isArray(result) ? result : []) if (k?.name) out.push({ name: String(k.name), metadata: k.metadata })
    cursor = String(info?.cursor ?? '')
    if (!cursor) break
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

export interface SeenBook {
  get: (accountId: string) => Set<number>
  set: (accountId: string, seen: Set<number>) => void
}

export interface InboxAccount {
  id: string
  projectId?: string
  cloudflare?: { domainId: string }
}

// What a sent copy's list line shows (the same small metadata the Worker writes).
export interface SentMeta {
  from: string
  to: string
  subject: string
  attachments: boolean
}

const newFolderId = (): string => {
  let s = ''
  while (s.length < 10) s += Math.random().toString(36).slice(2)
  return s.slice(0, 10)
}

// What the reader keeps between runs of Evani.App, as a small saved note per inbox: the keys it took out
// of a folder a moment ago (left: key -> until when the list must not show them) and the noted arrival
// the storage said has left the Inbox. Without a store they are remembered for this run only, and an
// email archived just before a restart could be listed again while the storage's list catches up.
export interface InboxMemory {
  left?: Record<string, number>
  staleNote?: string
}
export interface InboxMemoryStore {
  load: (accountId: string) => InboxMemory | undefined
  save: (accountId: string, m: InboxMemory) => void
}

// One change noted under CHANGED_KEY: a key, when, and whether the email left it (1) or arrived under it (0).
type ChangeEvent = [key: string, at: number, left: 0 | 1]
const MAX_EVENTS = 200

// touchGapMs: the "something changed" note is written at most this often (Workers KV's free plan allows
// 1,000 writes a day); changes made closer together share one write.
export function createInboxReader(d: { where: (a: InboxAccount) => InboxWhere; seen: SeenBook; flagged?: SeenBook; now?: () => number; cacheMs?: number; memory?: InboxMemoryStore; touchGapMs?: number }) {
  const now = d.now ?? Date.now
  const cacheMs = d.cacheMs ?? 15_000 // KV's free plan allows 1,000 lists a day
  const touchGapMs = d.touchGapMs ?? 3000
  const listings = new Map<string, { at: number; keys: KvKey[] }>()
  const reading = new Map<string, Promise<KvKey[]>>() // lists being read right now: one read answers everyone who asks meanwhile
  const books = new Map<string, { at: number; book: CfFolderBook }>()
  const lastSeen = new Map<string, KvKey>() // the newest arrival the Worker noted (merged in while KV's list catches up, once the storage confirms it)
  // Keys that have left their folder: moved or deleted by this app, or found missing by a read (moved or
  // deleted somewhere else). Not listed and not merged back in until the time kept here (LEFT_MS).
  // Filed per inbox (account id + key), and saved with the inbox's notes (d.memory) so they survive a restart.
  const gone = new Map<string, number>()
  const gk = (a: InboxAccount, key: string): string => `${a.id}\0${key}`
  const isGone = (a: InboxAccount, key: string): boolean => (gone.get(gk(a, key)) ?? 0) > now()
  // Per inbox: the noted arrival's key once the storage said it is no longer under it (not asked again).
  const staleNote = new Map<string, string>()
  // What an earlier run saved for this inbox: read once, the first time the inbox is used.
  const recalled = new Set<string>()
  const recall = (a: InboxAccount): void => {
    if (recalled.has(a.id)) return
    recalled.add(a.id)
    let m: InboxMemory | undefined
    try {
      m = d.memory?.load(a.id)
    } catch {
      m = undefined // nothing saved that can be read: this run starts without it
    }
    if (!m) return
    for (const [key, until] of Object.entries(m.left ?? {})) if (Number(until) > now()) gone.set(gk(a, key), Number(until))
    if (m.staleNote && !staleNote.has(a.id)) staleNote.set(a.id, String(m.staleNote))
  }
  const keep = (a: InboxAccount): void => {
    if (!d.memory) return
    const mine = `${a.id}\0`
    const left: Record<string, number> = {}
    for (const [k, until] of gone) if (k.startsWith(mine) && until > now()) left[k.slice(mine.length)] = until
    const note = staleNote.get(a.id)
    try {
      d.memory.save(a.id, { left, ...(note ? { staleNote: note } : {}) })
    } catch {
      // only a note for after a restart: this run still has it
    }
  }
  const noFlags: SeenBook = { get: () => new Set(), set: () => undefined }
  const flags = d.flagged ?? noFlags

  const base = (w: InboxWhere) => `/accounts/${enc(w.accountId)}/storage/kv/namespaces/${enc(w.namespaceId)}`

  const prefixOf = (folder: string): string => {
    const p = FIXED_PREFIX[folder]
    if (p) return p
    if (isOwnFolderPath(folder)) return `${BOX_PREFIX}${idOfPath(folder)}/`
    throw new CloudflareError('not-found', 'That folder isn’t there.')
  }
  async function keys(a: InboxAccount, folder: string, fresh = false): Promise<KvKey[]> {
    const k = `${a.id}\0${folder}`
    const hit = listings.get(k)
    if (hit && !fresh && now() - hit.at < cacheMs) return hit.keys
    // The folders and the list are often asked for at the same moment: one list of the storage answers both.
    const going = reading.get(k)
    if (going) return going
    const p = readKeys(a, folder, k).finally(() => reading.delete(k))
    reading.set(k, p)
    return p
  }
  async function readKeys(a: InboxAccount, folder: string, k: string): Promise<KvKey[]> {
    const prefix = prefixOf(folder)
    recall(a)
    const list = (await listKeys(d.where(a), prefix)).filter((x) => !isGone(a, x.name))
    // KV's list can lag a few seconds behind a write: the newest arrival the Worker noted is shown anyway,
    // but only while the storage still holds it under that key. The note only changes when new mail
    // arrives, so it can name an email that has since been moved or deleted (by this app before a
    // restart, on another device, by an agent's mail tool): that one must never come back as a row.
    const last = lastSeen.get(a.id)
    if (last && last.name.startsWith(prefix) && !isGone(a, last.name) && !list.some((x) => x.name === last.name)) {
      const there = await stored(a, last.name)
      if (there) {
        list.push(last)
        list.sort((x, y) => x.name.localeCompare(y.name))
      } else if (there === false) {
        staleNote.set(a.id, last.name)
        lastSeen.delete(a.id)
        keep(a)
      }
    }
    listings.set(k, { at: now(), keys: list })
    return list
  }
  // Is this key still stored, so that opening it would work?
  // true: yes. false: the storage says it isn't. null: couldn't ask (so not shown, and asked again next time).
  async function stored(a: InboxAccount, key: string): Promise<boolean | null> {
    const w = d.where(a)
    // One small read of its metadata, not the email: every stored email carries its number (u) there.
    try {
      const { result } = await request(w.ctx, 'GET', `${base(w)}/metadata/${enc(key)}`)
      let m = result
      if (typeof m === 'string') {
        try {
          m = JSON.parse(m)
        } catch {
          m = null
        }
      }
      if (m && typeof m === 'object' && Number(m.u) > 0) return true
    } catch (e) {
      if (!(e instanceof CloudflareError && e.kind === 'not-found')) return null
    }
    // Not found that way: settled by the very read that opening it makes (found: it opens; not found: it has gone).
    try {
      await request(w.ctx, 'GET', `${base(w)}/values/${enc(key)}`, { raw: true })
      return true
    } catch (e) {
      return e instanceof CloudflareError && e.kind === 'not-found' ? false : null
    }
  }
  // A read found this key missing, or this app just moved or deleted it: off its folder's list at once
  // (the kept listings too), and kept off while KV's list catches up.
  // save: false when several keys leave in one go (the caller saves the notes once, with keep()).
  const left = (a: InboxAccount, key: string, save = true) => {
    recall(a)
    for (const [k, until] of gone) if (until <= now()) gone.delete(k)
    gone.set(gk(a, key), now() + LEFT_MS)
    if (lastSeen.get(a.id)?.name === key) {
      staleNote.set(a.id, key)
      lastSeen.delete(a.id)
    }
    if (save) keep(a)
    for (const [k, hit] of listings) if (k.startsWith(`${a.id}\0`) && hit.keys.some((x) => x.name === key)) listings.set(k, { at: hit.at, keys: hit.keys.filter((x) => x.name !== key) })
  }
  const forget = (a: InboxAccount) => {
    for (const k of [...listings.keys()]) if (k.startsWith(`${a.id}\0`)) listings.delete(k)
    books.delete(a.id)
  }

  // ---- The "something changed" note (CHANGED_KEY) ----
  // Every move, delete and filed copy Evani.App makes is noted there: a version, and the last few
  // changes (which key an email left, which it arrived under). Another computer's Mail tab reads it
  // with its live check: a new version means "read the list again", and the emails it names stay off
  // (or come back onto) that computer's list at once, whatever Workers KV's lagging list still says.
  // Best effort: a note that can't be written fails nothing (the tab's full re-read is the net).
  const events = new Map<string, ChangeEvent[]>() // per inbox: the recent changes this reader knows of (its own and other computers'), oldest first
  const mine = new Set<string>() // the note versions this reader wrote itself
  const foreign = new Map<string, string>() // per inbox: the newest version written by someone else
  interface Touching {
    a: InboxAccount
    busy?: Promise<void> // a note being written now
    again?: boolean // more changed meanwhile: write once more afterwards
    timer?: NodeJS.Timeout // a write waiting for touchGapMs to pass
    last: number // when the last write ended
  }
  const touching = new Map<string, Touching>()
  const eventsOf = (a: InboxAccount): ChangeEvent[] => {
    const list = (events.get(a.id) ?? []).filter((e) => e[1] > now() - LEFT_MS).slice(-MAX_EVENTS)
    events.set(a.id, list)
    return list
  }
  // This reader's own change: remembered for the next note.
  const noted = (a: InboxAccount, key: string, leftIt: boolean): void => {
    eventsOf(a).push([key, now(), leftIt ? 1 : 0])
  }
  // A note read from the storage: what it says that this reader didn't know yet is taken over.
  const adopt = (a: InboxAccount, text: string): void => {
    let j: any
    try {
      j = JSON.parse(text)
    } catch {
      return // not a note this version understands
    }
    const v = String(j?.v ?? '')
    if (!v) return
    if (!mine.has(v)) foreign.set(a.id, v)
    recall(a)
    const known = eventsOf(a)
    let changed = false
    const incoming: ChangeEvent[] = (Array.isArray(j.e) ? j.e : [])
      .filter((e: unknown): e is ChangeEvent => Array.isArray(e) && typeof e[0] === 'string' && Number.isFinite(e[1]) && (e[2] === 0 || e[2] === 1))
      .slice(-MAX_EVENTS)
      .sort((x: ChangeEvent, y: ChangeEvent) => x[1] - y[1])
    for (const [key, at, leftIt] of incoming) {
      // Only news: nothing this reader already knows of, and nothing older than what it knows about that key.
      const last = known.filter((e) => e[0] === key).reduce<ChangeEvent | undefined>((m, e) => (!m || e[1] >= m[1] ? e : m), undefined)
      if (last && (last[1] > at || (last[1] === at && last[2] === leftIt))) continue
      known.push([key, at, leftIt])
      changed = true
      const until = Math.min(at, now()) + LEFT_MS
      if (leftIt && until > now()) {
        gone.set(gk(a, key), until)
        if (lastSeen.get(a.id)?.name === key) {
          staleNote.set(a.id, key)
          lastSeen.delete(a.id)
        }
        for (const [k, hit] of listings) if (k.startsWith(`${a.id}\0`) && hit.keys.some((x) => x.name === key)) listings.set(k, { at: hit.at, keys: hit.keys.filter((x) => x.name !== key) })
      } else if (!leftIt) gone.delete(gk(a, key)) // it is there again: this computer's own earlier move must not hold it off the list
    }
    if (changed) {
      known.sort((x, y) => x[1] - y[1])
      keep(a)
    }
  }
  const readNote = async (a: InboxAccount): Promise<void> => {
    const w = d.where(a)
    try {
      adopt(a, ((await request(w.ctx, 'GET', `${base(w)}/values/${enc(CHANGED_KEY)}`, { raw: true })).raw ?? Buffer.alloc(0)).toString('utf8'))
    } catch (e) {
      if (!(e instanceof CloudflareError && e.kind === 'not-found')) throw e // not found: nothing was ever noted
    }
  }
  // The note as it stands is read first (another computer may have written since), then written with this
  // reader's changes added, so nobody's news is lost.
  const writeNote = async (a: InboxAccount): Promise<void> => {
    await readNote(a)
    const w = d.where(a)
    const v = `${now()}.${Math.random().toString(36).slice(2, 8)}`
    mine.add(v)
    await request(w.ctx, 'PUT', `${base(w)}/values/${enc(CHANGED_KEY)}`, { body: JSON.stringify({ v, e: eventsOf(a) }), contentType: 'text/plain' })
  }
  // Something changed through this reader: the note is written, in the background (the action never waits
  // for it or fails with it), and at most once every touchGapMs.
  const touch = (a: InboxAccount): void => {
    const t: Touching = touching.get(a.id) ?? { a, last: 0 }
    touching.set(a.id, t)
    t.a = a
    if (t.busy) {
      t.again = true
      return
    }
    const wait = t.last + touchGapMs - now()
    if (wait > 0) {
      if (!t.timer) {
        t.timer = setTimeout(() => {
          t.timer = undefined
          writeNow(t)
        }, wait)
        t.timer.unref?.()
      }
      return
    }
    writeNow(t)
  }
  const writeNow = (t: Touching): void => {
    t.busy = writeNote(t.a)
      .catch(() => undefined) // best effort
      .finally(() => {
        t.busy = undefined
        t.last = now()
        if (t.again) {
          t.again = false
          touch(t.a)
        }
      })
  }
  // Every note still to be written is written now (tests; nothing in the app waits for this).
  async function settled(): Promise<void> {
    for (let round = 0; round < 6; round++) {
      let any = false
      for (const t of touching.values()) {
        if (t.timer) {
          clearTimeout(t.timer)
          t.timer = undefined
          if (!t.busy) writeNow(t)
          else t.again = true
          any = true
        }
        if (t.busy) {
          await t.busy
          any = true
        }
      }
      if (!any) return
    }
  }
  // The live check's part of this: the newest version of the note written by anyone but this reader
  // ('' when there is none). This reader's own changes are counted by the mail service itself.
  async function changeStamp(a: InboxAccount): Promise<string> {
    await readNote(a)
    return foreign.get(a.id) ?? ''
  }

  // ---- Your own folders ----

  async function book(a: InboxAccount, fresh = false): Promise<CfFolderBook> {
    const hit = books.get(a.id)
    if (hit && !fresh && now() - hit.at < cacheMs) return hit.book
    const w = d.where(a)
    let text: string | null = null
    try {
      const r = await request(w.ctx, 'GET', `${base(w)}/values/${enc(FOLDERS_KEY)}`, { raw: true })
      text = (r.raw ?? Buffer.alloc(0)).toString('utf8')
    } catch (e) {
      if (!(e instanceof CloudflareError && e.kind === 'not-found')) throw e
    }
    const b = parseFolderBook(text)
    books.set(a.id, { at: now(), book: b })
    return b
  }
  async function saveBook(a: InboxAccount, b: CfFolderBook): Promise<void> {
    const w = d.where(a)
    await request(w.ctx, 'PUT', `${base(w)}/values/${enc(FOLDERS_KEY)}`, { body: JSON.stringify({ v: 1, folders: b.folders }), contentType: 'text/plain' })
    books.set(a.id, { at: now(), book: b })
    touch(a) // a folder made, renamed, moved or deleted: other computers read the folders again
  }
  const entryOf = (b: CfFolderBook, path: string): CfFolderEntry => {
    const f = isOwnFolderPath(path) ? b.folders.find((x) => x.id === idOfPath(path)) : undefined
    if (!f) throw new CloudflareError('not-found', 'That folder isn’t there any more.')
    return f
  }
  const sameName = (b: CfFolderBook, parent: string | undefined, name: string, except?: string) =>
    b.folders.some((x) => x.id !== except && (x.parent ?? undefined) === parent && x.name.toLowerCase() === name.toLowerCase())

  // parent: undefined (the top), 'Archive', or one of your folders' paths.
  async function createFolder(a: InboxAccount, name: string, parent?: string): Promise<string> {
    const b = await book(a, true)
    let p: string | undefined
    if (parent === 'Archive') p = 'Archive'
    else if (parent) p = entryOf(b, parent).id
    if (sameName(b, p, name)) throw new CloudflareError('invalid', `There’s already a folder called “${name}” there.`)
    if (b.folders.length >= 500) throw new CloudflareError('invalid', 'This inbox has 500 folders already.')
    const id = newFolderId()
    await saveBook(a, { v: 1, folders: [...b.folders, { id, name, ...(p ? { parent: p } : {}) }] })
    return ownFolderPath(id)
  }

  async function renameFolder(a: InboxAccount, path: string, name: string): Promise<{ from: string }> {
    const b = await book(a, true)
    const f = entryOf(b, path)
    if (f.name === name) return { from: f.name }
    if (sameName(b, f.parent, name, f.id)) throw new CloudflareError('invalid', `There’s already a folder called “${name}” there.`)
    await saveBook(a, { v: 1, folders: b.folders.map((x) => (x.id === f.id ? { ...x, name } : x)) })
    return { from: f.name }
  }

  // Into Archive with the folders inside it (they keep their places inside it).
  async function archiveFolder(a: InboxAccount, path: string): Promise<{ name: string; as: string }> {
    const b = await book(a, true)
    const f = entryOf(b, path)
    // Already inside Archive (directly or further down)?
    for (let x: CfFolderEntry | undefined = f, i = 0; x && i < 50; x = b.folders.find((y) => y.id === x!.parent), i++) {
      if (x.parent === 'Archive') throw new CloudflareError('invalid', `“${f.name}” is already in Archive.`)
    }
    let as = f.name
    for (let i = 2; sameName(b, 'Archive', as, f.id); i++) as = `${f.name} ${i}`
    await saveBook(a, { v: 1, folders: b.folders.map((x) => (x.id === f.id ? { ...x, name: as, parent: 'Archive' } : x)) })
    return { name: f.name, as }
  }

  // What deleting a folder touches: it and the folders inside it, and how many emails each holds.
  async function folderContents(a: InboxAccount, path: string): Promise<{ name: string; paths: string[]; inside: number; total: number }> {
    const b = await book(a, true)
    const f = entryOf(b, path)
    const ids = folderAndInside(b, f.id)
    let total = 0
    for (const id of ids) total += (await keys(a, ownFolderPath(id), true)).length
    return { name: f.name, paths: ids.map(ownFolderPath), inside: ids.length - 1, total }
  }

  // Its mail (and the mail in folders inside it) goes to Trash first, then the folders go.
  async function deleteFolder(a: InboxAccount, path: string): Promise<{ moved: number }> {
    const b = await book(a, true)
    const f = entryOf(b, path)
    const ids = folderAndInside(b, f.id)
    let moved = 0
    for (const id of ids) {
      const p = ownFolderPath(id)
      const uids = (await keys(a, p, true)).map((k) => Number(k.metadata?.u) || uidOfKey(k.name))
      if (uids.length) await move(a, p, uids, 'Trash')
      moved += uids.length
    }
    await saveBook(a, { v: 1, folders: b.folders.filter((x) => !ids.includes(x.id)) })
    forget(a)
    return { moved }
  }

  // ---- The list ----

  const item = (k: KvKey, seen: Set<number>, flagged: Set<number>): MailListItem => {
    const m = k.metadata ?? {}
    const uid = Number(m.u) || uidOfKey(k.name)
    return {
      uid,
      from: parseAddresses(String(m.f ?? '')),
      to: m.t ? parseAddresses(String(m.t)) : [],
      subject: String(m.s ?? ''),
      date: Number(m.d) || Math.floor(uid / 1000),
      seen: seen.has(uid),
      flagged: flagged.has(uid),
      hasAttachments: m.a === 1,
      size: Number(m.z) || 0
    }
  }

  async function folders(a: InboxAccount): Promise<MailFolder[]> {
    const inbox = await keys(a, 'INBOX', true)
    const seen = d.seen.get(a.id)
    const tree = folderTree(await book(a, true))
    const own = (under: 'Archive' | null): MailFolder[] =>
      tree.filter((t) => t.under === under).map((t) => ({ path: ownFolderPath(t.entry.id), name: t.entry.name, depth: t.depth, selectable: true }))
    return [
      { path: 'INBOX', name: 'Inbox', depth: 0, special: 'inbox', selectable: true, unread: inbox.filter((k) => !seen.has(Number(k.metadata?.u) || uidOfKey(k.name))).length },
      { path: 'Sent', name: 'Sent', depth: 0, special: 'sent', selectable: true },
      { path: 'Archive', name: 'Archive', depth: 0, special: 'archive', selectable: true },
      ...own('Archive'),
      { path: 'Trash', name: 'Trash', depth: 0, special: 'trash', selectable: true },
      ...own(null)
    ]
  }

  // Every email in a folder, newest first (the list pages through it; Focus / Other sorts it).
  async function items(a: InboxAccount, folder: string, fresh = false): Promise<MailListItem[]> {
    const seen = d.seen.get(a.id)
    const flagged = flags.get(a.id)
    return (await keys(a, folder, fresh)).map((k) => item(k, seen, flagged))
  }

  const matches = (q: string) => {
    const words = q.split(/\s+/).filter(Boolean)
    return (m: MailListItem) => {
      const hay = `${m.from.map((x) => `${x.name ?? ''} ${x.address}`).join(' ')} ${m.to.map((x) => `${x.name ?? ''} ${x.address}`).join(' ')} ${m.subject}`.toLowerCase()
      return words.every((w) => hay.includes(w))
    }
  }

  async function list(a: InboxAccount, folder: string, query: string, offset: number): Promise<MailListPage> {
    const q = String(query ?? '').trim().toLowerCase()
    const off = Math.max(0, Math.floor(Number(offset) || 0))
    let all = await items(a, folder, off === 0)
    if (q) all = all.filter(matches(q))
    return page(folder, q, off, all)
  }
  const page = (folder: string, q: string, off: number, all: MailListItem[]): MailListPage => ({ folder, query: q, offset: off, total: all.length, items: all.slice(off, off + PAGE), hasMore: off + PAGE < all.length })

  // One email, whole. "Not found" here is the storage's own answer (the email was moved or deleted, here
  // or anywhere else), so its row comes off the list; any other failure is thrown as it is, and never
  // means the email has gone.
  async function raw(a: InboxAccount, folder: string, uid: number): Promise<{ raw: Buffer; seen: boolean }> {
    const w = d.where(a)
    let key = ''
    try {
      key = keyFor(prefixOf(folder), uid)
      const r = await request(w.ctx, 'GET', `${base(w)}/values/${enc(key)}`, { raw: true })
      return { raw: r.raw ?? Buffer.alloc(0), seen: d.seen.get(a.id).has(uid) }
    } catch (e) {
      if (e instanceof CloudflareError && e.kind === 'not-found') {
        if (key) left(a, key)
        throw new CloudflareError('not-found', MAIL_GONE_LINE)
      }
      throw e
    }
  }

  function setSeen(a: InboxAccount, uids: number[], seen: boolean): void {
    const s = d.seen.get(a.id)
    for (const u of uids) seen ? s.add(u) : s.delete(u)
    d.seen.set(a.id, s)
  }

  // The flag (star): kept on this computer, like what you've read.
  function setFlagged(a: InboxAccount, uids: number[], flagged: boolean): void {
    const s = flags.get(a.id)
    for (const u of uids) flagged ? s.add(u) : s.delete(u)
    flags.set(a.id, s)
  }

  // Between any two folders: copied under the other prefix, then removed from the first.
  async function move(a: InboxAccount, folder: string, uids: number[], dest: string): Promise<void> {
    if (dest === folder) return
    const w = d.where(a)
    const from = prefixOf(folder)
    const to = prefixOf(dest)
    recall(a)
    if (isOwnFolderPath(dest)) entryOf(await book(a), dest) // the folder must still be there
    const known = await keys(a, folder)
    const batch: object[] = []
    for (const uid of uids) {
      const key = keyFor(from, uid)
      let r: { raw?: Buffer }
      try {
        r = await request(w.ctx, 'GET', `${base(w)}/values/${enc(key)}`, { raw: true })
      } catch (e) {
        // Already moved or deleted somewhere else (nothing has been changed yet): its row comes off the list.
        if (e instanceof CloudflareError && e.kind === 'not-found') {
          left(a, key)
          throw new CloudflareError('not-found', MAIL_GONE_LINE)
        }
        throw e
      }
      const meta = known.find((k) => k.name === key)?.metadata
      batch.push({ key: keyFor(to, uid), value: (r.raw ?? Buffer.alloc(0)).toString('base64'), base64: true, ...(meta ? { metadata: meta } : {}) })
    }
    if (batch.length) await request(w.ctx, 'PUT', `${base(w)}/bulk`, { json: batch })
    let moved = 0
    try {
      for (const uid of uids) {
        gone.delete(gk(a, keyFor(to, uid))) // it is there again (moved back to a folder it once left)
        await request(w.ctx, 'DELETE', `${base(w)}/values/${enc(keyFor(from, uid))}`)
        left(a, keyFor(from, uid), false)
        keep(a) // after each one: a move cut short by a dropped connection still remembers what it finished
        noted(a, keyFor(from, uid), true)
        noted(a, keyFor(to, uid), false)
        moved++
      }
    } finally {
      // What was moved (all of it, or the part done before a dropped connection) is noted for other computers.
      if (moved) touch(a)
    }
    forget(a)
  }

  // For good: the stored copies are deleted from Workers KV (only after your yes in the Mail tab).
  async function remove(a: InboxAccount, folder: string, uids: number[]): Promise<void> {
    const w = d.where(a)
    const from = prefixOf(folder)
    let removed = 0
    try {
      for (const uid of uids) {
        await request(w.ctx, 'DELETE', `${base(w)}/values/${enc(keyFor(from, uid))}`)
        left(a, keyFor(from, uid))
        noted(a, keyFor(from, uid), true)
        removed++
      }
    } finally {
      if (removed) touch(a)
    }
    forget(a)
  }

  // A copy of what you sent, in Sent (with the same small list metadata the Worker writes).
  async function saveSent(a: InboxAccount, rawMessage: Buffer, m: SentMeta): Promise<number> {
    const w = d.where(a)
    const at = now()
    const uid = at * 1000 + Math.floor(Math.random() * 1000)
    const meta = { u: uid, d: at, z: rawMessage.length, t: m.to.slice(0, 120), f: m.from.slice(0, 200), s: m.subject.replace(/\s+/g, ' ').slice(0, 300), a: m.attachments ? 1 : 0 }
    while (Buffer.byteLength(JSON.stringify(meta)) > 1000 && meta.s.length) meta.s = meta.s.slice(0, Math.max(0, meta.s.length - 40))
    await request(w.ctx, 'PUT', `${base(w)}/bulk`, { json: [{ key: keyFor(SENT_PREFIX, uid), value: rawMessage.toString('base64'), base64: true, metadata: meta }] })
    setSeen(a, [uid], true)
    forget(a)
    noted(a, keyFor(SENT_PREFIX, uid), false)
    touch(a) // another computer showing Sent reads it again
    return uid
  }

  // Every message in a folder now (for Empty Trash).
  async function uidsIn(a: InboxAccount, folder: string): Promise<number[]> {
    return (await keys(a, folder, true)).map((k) => Number(k.metadata?.u) || uidOfKey(k.name))
  }

  // The newest arrival the Worker noted (one read, no list): changes when new mail comes.
  // null: an older Worker that doesn't note it yet (the caller lists instead, now and then).
  async function stamp(a: InboxAccount): Promise<string | null> {
    const w = d.where(a)
    let text: string
    try {
      text = ((await request(w.ctx, 'GET', `${base(w)}/values/${enc(LAST_KEY)}`, { raw: true })).raw ?? Buffer.alloc(0)).toString('utf8')
    } catch (e) {
      if (e instanceof CloudflareError && e.kind === 'not-found') return null
      throw e
    }
    let k = ''
    try {
      const j = JSON.parse(text)
      k = String(j?.k ?? '')
      // Kept for the list (keys() above), unless the storage already said that email has left the Inbox.
      if (k.startsWith(INBOX_PREFIX) && j?.m && typeof j.m === 'object') {
        recall(a)
        if (staleNote.get(a.id) === k) lastSeen.delete(a.id)
        else {
          if (staleNote.delete(a.id)) keep(a) // a newer arrival: the old note is no longer of interest
          lastSeen.set(a.id, { name: k, metadata: j.m })
        }
      }
    } catch {
      k = text.trim()
    }
    return k || null
  }

  // An older Worker: the Inbox's newest key and count, from a list (kept for five minutes: KV's free
  // plan allows 1,000 lists a day, so a Mail tab left open all day uses under 300).
  const fallbacks = new Map<string, { at: number; token: string }>()
  async function listStamp(a: InboxAccount, everyMs = 300_000): Promise<string> {
    const hit = fallbacks.get(a.id)
    if (hit && now() - hit.at < everyMs) return hit.token
    const list = await keys(a, 'INBOX', true)
    const token = `${list.length}:${list[0]?.name ?? ''}`
    fallbacks.set(a.id, { at: now(), token })
    return token
  }

  async function check(a: InboxAccount): Promise<void> {
    await keys(a, 'INBOX', true)
  }

  return { folders, items, list, page, matches, raw, setSeen, setFlagged, move, remove, saveSent, uidsIn, stamp, listStamp, changeStamp, settled, check, forget, createFolder, renameFolder, archiveFolder, folderContents, deleteFolder }
}

export type InboxReader = ReturnType<typeof createInboxReader>
