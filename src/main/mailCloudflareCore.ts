// A project's Cloudflare domain in the Mail tab. Cloudflare doesn't keep
// mailboxes: Email Routing only forwards a domain's mail (to a verified
// address, a catch-all, or a Worker). So you read and reply through the Gmail
// or Outlook account the mail is forwarded to, and this screen lets you see
// and change the forwarding rules. Our own fetch against Cloudflare's API
// (api.cloudflare.com/client/v4), with a token you paste (Email Routing Rules
// edit + Zone read). Changes are only made on your click.
//
// No Electron here, so tests run it in Node against a stand-in API
// (scripts/fakeMail.mjs).

import type { CloudflareCatchAll, CloudflareRouting, CloudflareRoutingRule, CloudflareRuleInput } from '../shared/mail'
import { isEmail } from '../shared/mail'

export const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4'

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json: () => Promise<any> }>

export interface CloudflareContext {
  base: string
  token: string
  fetch: FetchLike
}

export class CloudflareError extends Error {
  kind: 'auth' | 'not-found' | 'invalid' | 'network' | 'server'
  constructor(kind: CloudflareError['kind'], message: string) {
    super(message)
    this.kind = kind
  }
}

// The token never goes into a message: if Cloudflare (or the network) ever echoes it, it is blanked.
export const scrubToken = (text: string, token: string): string => (token && token.length >= 8 ? String(text).split(token).join('[token]') : String(text))

async function call(ctx: CloudflareContext, method: string, path: string, body?: unknown): Promise<any> {
  let res
  try {
    res = await ctx.fetch(`${ctx.base.replace(/\/+$/, '')}${path}`, {
      method,
      headers: { Authorization: `Bearer ${ctx.token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000)
    })
  } catch (e) {
    throw new CloudflareError('network', scrubToken(`Couldn’t reach Cloudflare (${(e as Error).message}).`, ctx.token))
  }
  let data: any = null
  try {
    data = await res.json()
  } catch {
    // not JSON
  }
  if (res.ok && data?.success !== false) return data?.result
  const first = Array.isArray(data?.errors) ? data.errors[0] : undefined
  const said = scrubToken(first?.message ? String(first.message) : `error ${res.status}`, ctx.token)
  if (res.status === 401 || res.status === 403 || first?.code === 10000 || first?.code === 9109) throw new CloudflareError('auth', `Cloudflare didn’t accept the token, or it can’t do this (${said}). It needs “Email Routing Rules: Edit” and “Zone: Read” for this domain.`)
  if (res.status === 404) throw new CloudflareError('not-found', `Cloudflare couldn’t find that (${said}).`)
  throw new CloudflareError(res.status >= 500 ? 'server' : 'invalid', `Cloudflare said no: ${said}.`)
}

export const cleanDomain = (d: string): string =>
  String(d ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/^www\./, '')

export async function findZone(ctx: CloudflareContext, domain: string): Promise<{ id: string; name: string }> {
  const name = cleanDomain(domain)
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(name)) throw new CloudflareError('invalid', 'That doesn’t look like a domain name (like example.com).')
  const result = await call(ctx, 'GET', `/zones?name=${encodeURIComponent(name)}`)
  const zone = Array.isArray(result) ? result.find((z: any) => String(z?.name).toLowerCase() === name) : undefined
  if (!zone?.id) throw new CloudflareError('not-found', `That token can’t see ${name} in Cloudflare. Check the domain is on this Cloudflare account and the token includes it.`)
  return { id: String(zone.id), name }
}

const actionOf = (actions: any): { action: CloudflareRoutingRule['action']; forwardTo: string[] } => {
  const a = Array.isArray(actions) ? actions[0] : undefined
  const type = String(a?.type ?? '')
  const action = type === 'forward' || type === 'drop' || type === 'worker' ? type : 'other'
  return { action, forwardTo: action === 'forward' && Array.isArray(a?.value) ? a.value.map(String) : [] }
}

export function ruleFromApi(r: any): CloudflareRoutingRule | null {
  const id = String(r?.id ?? r?.tag ?? '')
  if (!id) return null
  const literal = Array.isArray(r?.matchers) ? r.matchers.find((m: any) => m?.type === 'literal' && m?.field === 'to') : undefined
  if (!literal) return null // the catch-all, or something this screen doesn't show
  return { id, name: String(r?.name ?? ''), enabled: r?.enabled !== false, address: String(literal.value ?? ''), ...actionOf(r?.actions), priority: Number(r?.priority ?? 0) }
}

export async function getRouting(ctx: CloudflareContext, zoneId: string, domain: string): Promise<CloudflareRouting> {
  const result = await call(ctx, 'GET', `/zones/${encodeURIComponent(zoneId)}/email/routing/rules?per_page=50`)
  const rules = (Array.isArray(result) ? result : []).map(ruleFromApi).filter((r): r is CloudflareRoutingRule => !!r)
  let catchAll: CloudflareCatchAll | null = null
  try {
    const c = await call(ctx, 'GET', `/zones/${encodeURIComponent(zoneId)}/email/routing/rules/catch_all`)
    if (c) catchAll = { enabled: c.enabled !== false, ...actionOf(c.actions) }
  } catch (e) {
    if (!(e instanceof CloudflareError && e.kind === 'not-found')) throw e
  }
  return { domain, rules: rules.sort((a, b) => a.address.localeCompare(b.address)), catchAll }
}

export function checkRuleInput(input: CloudflareRuleInput, domain: string): { address: string; forwardTo: string } {
  const address = String(input.address ?? '').trim().toLowerCase()
  const forwardTo = String(input.forwardTo ?? '').trim()
  if (!isEmail(address) || !address.endsWith(`@${domain}`)) throw new CloudflareError('invalid', `The address to catch must end in @${domain}.`)
  if (!isEmail(forwardTo)) throw new CloudflareError('invalid', 'Type the email address to forward to (it must be verified in Cloudflare first).')
  return { address, forwardTo }
}

// Add a "forward X to Y" rule, or change one.
export async function saveRule(ctx: CloudflareContext, zoneId: string, domain: string, input: CloudflareRuleInput): Promise<void> {
  const { address, forwardTo } = checkRuleInput(input, domain)
  const body = {
    name: `Forward ${address}`,
    enabled: input.enabled !== false,
    matchers: [{ type: 'literal', field: 'to', value: address }],
    actions: [{ type: 'forward', value: [forwardTo] }]
  }
  const z = encodeURIComponent(zoneId)
  if (input.id) await call(ctx, 'PUT', `/zones/${z}/email/routing/rules/${encodeURIComponent(input.id)}`, body)
  else await call(ctx, 'POST', `/zones/${z}/email/routing/rules`, body)
}

// Turn a rule on or off, keeping the rest of it as it is.
export async function setRuleEnabled(ctx: CloudflareContext, zoneId: string, ruleId: string, enabled: boolean): Promise<void> {
  const z = encodeURIComponent(zoneId)
  const r = encodeURIComponent(ruleId)
  const current = await call(ctx, 'GET', `/zones/${z}/email/routing/rules/${r}`)
  if (!current) throw new CloudflareError('not-found', 'That rule is gone from Cloudflare.')
  await call(ctx, 'PUT', `/zones/${z}/email/routing/rules/${r}`, {
    name: current.name ?? '',
    enabled: !!enabled,
    matchers: current.matchers ?? [],
    actions: current.actions ?? [],
    ...(current.priority !== undefined ? { priority: current.priority } : {})
  })
}

export async function setCatchAll(ctx: CloudflareContext, zoneId: string, input: { enabled: boolean; forwardTo: string }): Promise<void> {
  const to = String(input.forwardTo ?? '').trim()
  if (input.enabled && !isEmail(to)) throw new CloudflareError('invalid', 'Type the email address to forward everything else to.')
  await call(ctx, 'PUT', `/zones/${encodeURIComponent(zoneId)}/email/routing/rules/catch_all`, {
    name: 'Catch-all',
    enabled: !!input.enabled,
    matchers: [{ type: 'all' }],
    actions: to ? [{ type: 'forward', value: [to] }] : [{ type: 'drop' }]
  })
}

// ---- A token already saved on this computer: read-only checks ----

// Is this token alive? (GET /user/tokens/verify; nothing is changed.)
export async function verifyToken(ctx: CloudflareContext): Promise<void> {
  const r = await call(ctx, 'GET', '/user/tokens/verify')
  if (String(r?.status ?? '') !== 'active') throw new CloudflareError('auth', 'That Cloudflare token isn’t active.')
}

// The three read-only checks for a key found on this computer: it is alive, it can see the domain's
// zone, and it can read that zone's Email Routing rules. Editing rights can't be proved without
// writing, so they aren't tested here (the first real change finds out; see mail.ts).
export async function checkSavedKey(ctx: CloudflareContext, domain: string): Promise<{ id: string; name: string }> {
  await verifyToken(ctx)
  const zone = await findZone(ctx, domain)
  await call(ctx, 'GET', `/zones/${encodeURIComponent(zone.id)}/email/routing/rules?per_page=1`)
  return zone
}
