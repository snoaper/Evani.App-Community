// Agents adding email accounts (and Cloudflare domains) to their own project's Mail
// tab, without ever seeing a password or token. No Electron: src/main/mail.ts wires it
// up, src/main/mailTool.ts gives the tools to each project's `vibedeck` server.
//
//   mail_add_account            the non-secret details (name, address, provider; servers
//                               for "other"). The account is saved as "needs sign-in" and
//                               a "needs you" card asks the user for the password (or opens
//                               the Microsoft / Google sign-in). The card's field goes
//                               straight to the main process (mail:finishSetup); the
//                               secret never reaches the chat, the card's record or a log.
//   mail_list_accounts          name, address, provider and status (connected / needs
//                               sign-in / error), and the domains. Never a secret.
//   mail_remove_pending_account only what is still waiting for sign-in; removing a
//                               connected account stays the user's click in the Mail tab.
//   mail_add_domain             a Cloudflare domain. If a Cloudflare key is already saved on this
//                               computer and passes read-only checks (mailSavedKeyCore.ts,
//                               mailCloudflareCore.ts checkSavedKey) it connects at once and no card
//                               appears; otherwise it waits for its token on a card (with a plain
//                               line saying why the saved key wasn't used).
//   mail_add_domain_inbox       a real inbox on the user's own domain (Cloudflare Email Worker +
//   mail_undo_domain_switch     storage), set up end to end: mailInboxCore.ts.
//   mail_move_account           moves a connected account to another Mail tab (a project's or EVANI AI's own);
//                               the only tool that looks past its own project; it changes the owner only.
//
// Every tool but mail_move_account is bound to one project (the server's): another project's accounts are
// never listed, found or removed. Agents still can't read or send mail.
// Tests: tests/mail-agent.test.mjs, tests/mail-saved-key.test.mjs (against scripts/fakeMail.mjs).

import { z } from 'zod'
import { cleanAccountInput, MailProblem, type MailStore } from './mailCore'
import { CloudflareError, cleanDomain } from './mailCloudflareCore'
import type { RaiseInput } from './askUserCore'
import {
  accountStatus,
  CF_INBOX_SIGNIN,
  isEmail,
  pickMailScope,
  domainNoteLine,
  providerPreset,
  domainAccountProblem,
  isRetiredAccount,
  RETIRED_LINE,
  SAVED_KEY_FROM,
  secretWord,
  type CloudflareDomainView,
  type DomainNote,
  type MailAccount,
  type MailAccountInput,
  type MailProviderId,
  type MailSecurity,
  type MailServer,
  type MailSetupCard
} from '../shared/mail'
import { premiumRefusal } from '../shared/entitlement'
import { isVisibleText } from '../shared/cardContract'

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

export const MAIL_TOOL_NAMES = {
  add: 'mail_add_account',
  list: 'mail_list_accounts',
  remove: 'mail_remove_pending_account',
  domain: 'mail_add_domain',
  inbox: 'mail_add_domain_inbox',
  undo: 'mail_undo_domain_switch',
  move: 'mail_move_account'
} as const
export const MAIL_TOOL_FULL_NAMES = Object.values(MAIL_TOOL_NAMES).map((n) => `mcp__vibedeck__${n}`)

const NO_SECRETS =
  "Never ask the user to paste a password, app password or token into the chat, and never pass one to this tool: Evani.App shows the user a card with a secure field that collects it."

export const ADD_ACCOUNT_DESCRIPTION =
  "Add an email account to this project's Evani.Mail tab. Give only the non-secret details: address, a display name, the provider (other, with its imap and smtp servers). Only addresses on the user's own domain can be added: Gmail, Outlook / Microsoft and other free webmail are not supported. For a domain on Cloudflare prefer mail_add_domain_inbox. Part of Premium. " +
  `It is added as "needs sign-in" and the user finishes it on a card. ${NO_SECRETS} You can't read or send mail with it.`
export const LIST_ACCOUNTS_DESCRIPTION =
  "List this project's Evani.Mail tab accounts and Cloudflare domains: name, address, provider and status (connected, needs-sign-in or error). No passwords or mail."
export const REMOVE_PENDING_DESCRIPTION =
  'Remove an account (or Cloudflare domain) that an agent added and that is still waiting for the user to sign in, e.g. a typo in the address. Connected accounts can only be removed by the user in the Evani.Mail tab.'
export const ADD_DOMAIN_DESCRIPTION =
  `Add the user's own domain on Cloudflare (Email Routing forwarding) to this project's Evani.Mail tab. Give only the domain name. If a Cloudflare key is already saved on this computer and can manage the domain, Evani.App uses it and the domain connects at once; otherwise the user pastes its Cloudflare API token on a card. ${NO_SECRETS}`

export const ADD_DOMAIN_INBOX_DESCRIPTION =
  "Give the user a real inbox on their own domain (e.g. support@ and hello@example.com) in this project's Evani.Mail tab. Use this whenever the user asks to add an email address on their own domain; don't ask them to set up forwarding or pick a Gmail. " +
  'Evani.App does it all with the Cloudflare key: a small Cloudflare Email Worker stores the mail, the addresses are routed to it (an address that already forwards keeps forwarding), and the inbox appears in the Evani.Mail tab. ' +
  "If the domain's mail is with another provider (e.g. Microsoft 365), the user confirms moving it on a card first (it can be undone with mail_undo_domain_switch); if the key lacks a permission, the user gets one card naming them. " +
  `The inbox can be read, not answered yet. ${NO_SECRETS}`
export const UNDO_DOMAIN_SWITCH_DESCRIPTION =
  "Put a domain's mail back the way it was before mail_add_domain_inbox moved it to Cloudflare (the backed-up mail server and SPF records). The user confirms on a card first."

export const MOVE_ACCOUNT_DESCRIPTION =
  "Move a connected email account from the Evani.Mail tab it is in now to another one: a project's, or EVANI AI's own (to: \"EVANI AI\"). Give the address and where to; it finds the address in any Evani.Mail tab. " +
  "Only the owner changes: the saved sign-in, stored mail and rules go with it, and nothing changes on the mail server. A Cloudflare inbox moves with its domain. Accounts still waiting for sign-in can't be moved. No passwords or tokens are involved."

const server = z
  .object({
    host: z.string().max(253).describe('e.g. imap.example.com'),
    port: z.number().int().describe('e.g. 993 (IMAP) or 465 / 587 (SMTP)'),
    security: z.enum(['tls', 'starttls']).optional().describe('tls (993, 465) or starttls (587); default from the port')
  })
  .optional()

export const addAccountShape = {
  address: z.string().max(254).describe('The email address, e.g. support@example.com'),
  name: z.string().max(80).optional().describe('What the user calls it, e.g. "Shop support"'),
  provider: z.string().max(40).describe("other: an address on the user's own domain, with its imap and smtp servers"),
  username: z.string().max(254).optional().describe('Only if the sign-in name differs from the address'),
  imap: server.describe('provider "other" only: the incoming (IMAP) server'),
  smtp: server.describe('provider "other" only: the outgoing (SMTP) server')
}
export const listAccountsShape = {}
export const removePendingShape = {
  account: z.string().min(1).max(254).describe("The account's address or id (or a pending domain's name), as mail_list_accounts shows it")
}
export const addDomainShape = {
  domain: z.string().min(1).max(253).describe('e.g. example.com')
}
export const addDomainInboxShape = {
  domain: z.string().min(1).max(253).describe('e.g. example.com'),
  addresses: z.array(z.string().min(1).max(254)).min(1).max(10).describe('The addresses to receive, e.g. ["support@example.com", "hello@example.com"]'),
  note: z.string().max(300).optional().describe("Optional: one plain line for the user's confirm card, e.g. that they already said yes to moving the domain's mail")
}
export const moveAccountShape = {
  address: z.string().min(1).max(254).describe('The address (or id) of the account to move, e.g. user@example.com'),
  to: z.string().min(1).max(200).describe('Where to: "EVANI AI" for its own Evani.Mail tab, or a project\'s name')
}
export const undoDomainSwitchShape = {
  domain: z.string().min(1).max(253).describe('e.g. example.com')
}

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })

// ---- Checking what the agent sent ----

const ALIASES: Record<string, MailProviderId> = {
  gmail: 'gmail',
  googlemail: 'gmail',
  outlook: 'outlook',
  microsoft: 'outlook',
  hotmail: 'outlook',
  live: 'outlook',
  office365: 'outlook',
  microsoft365: 'outlook',
  icloud: 'icloud',
  yahoo: 'yahoo',
  fastmail: 'fastmail',
  other: 'other',
  'gmail-google': 'gmail-google',
  google: 'gmail-google'
}
const KNOWN_KEYS = new Set(['address', 'name', 'provider', 'username', 'imap', 'smtp'])
const SECRETISH = /pass|secret|token|cred|auth|key|pin/i

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const isPrivateName = (h: string): boolean =>
  h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan') || /^\d+(\.\d+){3}$/.test(h)

// A server an agent named: a real public host name, a port, and encryption (unencrypted
// mail is only for a test copy of Evani.App talking to scripts/fakeMail.mjs).
export function cleanAgentServer(s: unknown, what: 'imap' | 'smtp', allowPlain: boolean): MailServer {
  const o = (s && typeof s === 'object' ? s : {}) as Record<string, unknown>
  const host = String(o.host ?? '').trim().toLowerCase().replace(/\.$/, '')
  const labels = host.split('.')
  if (!host || host.length > 253 || labels.length < 2 || !labels.every((l) => LABEL.test(l)))
    throw new Error(`${what}.host "${String(o.host ?? '')}" isn't a server name (like ${what}.example.com).`)
  if (isPrivateName(host) && !allowPlain) throw new Error(`${what}.host must be the provider's public server name, not ${host}.`)
  const port = Number(o.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${what}.port must be a whole number from 1 to 65535 (usually ${what === 'imap' ? '993' : '465 or 587'}).`)
  const raw = o.security === undefined ? undefined : String(o.security)
  let security: MailSecurity
  if (raw === undefined) security = port === 587 || port === 143 || port === 25 ? 'starttls' : 'tls'
  else if (raw === 'tls' || raw === 'starttls') security = raw
  else if (raw === 'plain-test' && allowPlain) security = 'plain-test'
  else throw new Error(`${what}.security must be "tls" or "starttls": mail connections must be encrypted.`)
  return { host, port, security }
}

// The account's fields from a mail_add_account call, or a plain error for the agent.
export function cleanAgentAccount(args: unknown, allowPlain: boolean): Omit<MailAccount, 'id' | 'projectId' | 'addedAt' | 'sendConfirmed' | 'setup'> {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
  const secretKeys = Object.keys(a).filter((k) => !KNOWN_KEYS.has(k) && SECRETISH.test(k))
  if (secretKeys.length)
    throw new Error('Don’t send passwords or tokens: add the account without them. Evani.App asks the user for the secret on a card, and agents never see it.')
  const wanted = String(a.provider ?? '').trim().toLowerCase().replace(/[\s_]+/g, '')
  const provider = ALIASES[wanted]
  if (!provider || !providerPreset(provider)) throw new Error(`Unknown provider "${String(a.provider ?? '')}". Use other (an address on your own domain, with its servers).`)
  const address = String(a.address ?? '').trim()
  if (!isEmail(address) || address.length > 254) throw new Error(`"${address}" isn't an email address (like you@example.com).`)
  const input: MailAccountInput = {
    name: String(a.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
    address,
    provider,
    ...(a.username !== undefined && String(a.username).trim() ? { username: String(a.username).trim().slice(0, 254) } : {})
  }
  if (provider === 'other') {
    if (!a.imap || !a.smtp) throw new Error('For provider "other", give both servers: imap { host, port, security } and smtp { host, port, security }.')
    input.imap = cleanAgentServer(a.imap, 'imap', allowPlain)
    input.smtp = cleanAgentServer(a.smtp, 'smtp', allowPlain)
  } else if (allowPlain) {
    // A test copy may point a known provider at the stand-in server too.
    if (a.imap) input.imap = cleanAgentServer(a.imap, 'imap', true)
    if (a.smtp) input.smtp = cleanAgentServer(a.smtp, 'smtp', true)
  }
  // The preset's own servers win for a known provider (cleanAccountInput).
  return cleanAccountInput(input, allowPlain)
}

// ---- The "needs you" card ----

export const setupCardKey = (projectId: string, id: string, note?: DomainNote) => `mailsetup:${projectId}:${id}${note ? `:${note}` : ''}`
const CARD_NOTES: (DomainNote | undefined)[] = ['none', 'cannot-manage', 'read-only', undefined] // the plain card last

const who = (agentId: string) => (agentId === 'orchestrator' ? 'Your orchestrator' : agentId === 'user' ? 'You' : 'A worker')

// A card's face names an address or domain only when it reads as plain words (cardContract.ts);
// otherwise it says it plainly (`plain`), and the exact value goes under the card's Details.
export const faceName = (value: string, plain: string): string => (isVisibleText(value) ? value : plain)

// What the card shows. Never a secret (there is none yet).
export function accountSetupItem(a: MailAccount, agentId: string): RaiseInput {
  const preset = providerPreset(a.provider)
  const label = preset?.label ?? a.provider
  const mail: MailSetupCard = { kind: 'account', id: a.id, label: a.address, signIn: a.signIn, provider: label }
  const oauth = a.signIn !== 'password'
  const company = a.signIn === 'microsoft' ? 'Microsoft' : 'Google'
  return {
    source: 'mail',
    key: setupCardKey(a.projectId, a.id),
    projectId: a.projectId,
    agentId,
    thread: 'Evani.Mail',
    mail,
    original: oauth
      ? {
          question: `${who(agentId)} added ${faceName(a.address, 'an email address')} to Evani.Mail. Sign in with ${company} to finish.`,
          reason: `The sign-in opens in your web browser. Evani.App never sees your ${company} password.`,
          impact: 'It shows as “needs sign-in” in the Evani.Mail tab until you do.',
          context: `Address: ${a.address}`
        }
      : {
          question: `${who(agentId)} added ${faceName(a.address, 'an email address')} to Evani.Mail. Enter its ${secretWord(a.provider)} to finish.`,
          reason:
            a.provider === 'other'
              ? 'Type the password for this address, or an app password if your provider uses them.'
              : (preset?.note ?? 'Use an app password from your provider.'),
          impact: 'It goes straight into Evani.App’s encrypted store. Agents never see it.',
          context: `Address: ${a.address}`
        }
  }
}

// An account whose saved password or sign-in is gone (lostAccounts): the same card, in its own
// words, under its own key (raised once; it settles when the account connects again).
export const lostCardKey = (projectId: string, id: string) => `maillost:${projectId}:${id}`

export function lostAccountItem(a: MailAccount): RaiseInput {
  const base = accountSetupItem(a, 'user')
  const oauth = a.signIn !== 'password'
  const company = a.signIn === 'microsoft' ? 'Microsoft' : 'Google'
  return {
    ...base,
    key: lostCardKey(a.projectId, a.id),
    original: {
      question: oauth
        ? `${faceName(a.address, 'One of your email addresses')} needs you to sign in with ${company} again.`
        : `${faceName(a.address, 'One of your email addresses')} needs its ${secretWord(a.provider)} again.`,
      reason: 'Evani.App no longer has its saved sign-in (for example after moving to the new Evani.App). Your mail and settings are still here.',
      impact: 'It shows as “needs sign-in” in the Evani.Mail tab until you do. Agents never see what you type.',
      context: `Address: ${a.address}`
    }
  }
}

// The permissions a domain's token needs: forwarding rules only, or (with an inbox) the inbox's Worker and storage too.
const domainPermissions = (x: CloudflareDomainView): string =>
  x.inbox
    ? 'Account → Workers Scripts → Edit, Account → Workers KV Storage → Edit, Zone → Email Routing Rules → Edit and Zone → Zone → Read, for this domain and its account'
    : 'Zone → Email Routing Rules → Edit and Zone → Zone → Read, for this domain only'

// reconnect: a domain that was connected but whose saved token is missing or no longer accepted.
// The note as the card's face says it: the exact permission name goes under Details.
const noteFace = (n: DomainNote): string =>
  n === 'read-only' ? 'The saved Cloudflare key can read this domain but not change its email settings, so paste one that can.' : domainNoteLine(n)

export function domainSetupItem(x: CloudflareDomainView, agentId: string, note?: DomainNote, reconnect = false): RaiseInput {
  const mail: MailSetupCard = { kind: 'domain', id: x.id, label: x.domain, signIn: 'cloudflare', provider: 'Cloudflare' }
  return {
    source: 'mail',
    key: setupCardKey(x.projectId, x.id, note),
    projectId: x.projectId,
    agentId,
    thread: 'Evani.Mail',
    mail,
    original: {
      question: reconnect
        ? `${faceName(x.domain, 'Your domain')} needs reconnecting in Evani.Mail${x.inbox ? ' (its inbox can’t be read)' : ''}. Paste its Cloudflare token to reconnect.`
        : `${who(agentId)} added ${faceName(x.domain, 'your domain')} to Evani.Mail. Paste its Cloudflare token to finish.`,
      reason: `${note ? `${noteFace(note)} ` : ''}Make one in your Cloudflare account; the steps and the permissions it needs are under Details.${reconnect && x.inbox ? ' Mail that arrived meanwhile is kept and shows once it’s back.' : ''}`,
      impact: 'It goes straight into Evani.App’s encrypted store. Agents never see it.',
      context: `Domain: ${x.domain}\nIn Cloudflare: My Profile → API Tokens → Create Custom Token, with ${domainPermissions(x)}.${note === 'read-only' ? '\nThe saved key lacks Email Routing Rules: Edit.' : ''}`
    }
  }
}

// ---- The desk: the tools, and finishing from the card or the Mail tab ----

export interface MailAgentDeps {
  store: MailStore
  allowPlain: boolean
  problem?: (accountId: string) => string | undefined // the last connection problem
  canSend?: (a: MailAccount) => boolean // false for a Cloudflare inbox whose domain has no sending service yet
  raise: (item: RaiseInput) => unknown
  settle: (key: string, why: string) => void
  changed: (projectId: string) => void // the Mail tab should show the new list
  refreshMasks?: () => void // saved secrets are masked wherever Evani.App shows text
  now: () => number
  savedKey?: SavedKeyDeps // a Cloudflare key already saved on this computer (mail.ts)
  scopes?: () => { id: string; name: string }[] // every Mail tab an account can be in: each project, and EVANI AI
  closeAccount?: (accountId: string) => void // drop its open server connection (it reconnects under its new owner)
  premium?: () => boolean // Premium (src/main/entitlement.ts): adding accounts and domains is part of it; missing = on (tests)
}

export interface SavedKeyDeps {
  candidates: () => Promise<string[]> // the keys found, best first
  check: (token: string, domain: string) => Promise<{ id: string; name: string }> // the read-only checks; throws if any fails
}

export interface FinishHelpers {
  check: (a: MailAccount) => Promise<void> // signs in to the server once
  signIn: (kind: 'microsoft' | 'google', address: string) => Promise<{ refreshToken: string; accessToken: string; expiresAt: number }>
}

const plainProblem = (e: unknown): string => (e instanceof MailProblem ? e.message : `Couldn’t connect: ${(e as Error)?.message ?? String(e)}`)

export function createMailAgentDesk(d: MailAgentDeps) {
  const statusOf = (a: MailAccount) => accountStatus({ hasSecret: d.store.hasSecret(a.id), problem: d.problem?.(a.id) })

  function listView(projectId: string) {
    return {
      accounts: d.store.accounts(projectId).map((a) => ({
        id: a.id,
        name: a.name,
        address: a.address,
        provider: a.provider,
        status: statusOf(a),
        ...(d.canSend ? { canSend: d.canSend(a) } : {}),
        ...(a.setup ? { addedByAgent: true } : {}),
        ...(isRetiredAccount(a) ? { notSynced: RETIRED_LINE } : {}) // domain-only: kept, not synced
      })),
      domains: d.store.domains(projectId).map((x) => ({
        id: x.id,
        domain: x.domain,
        status: x.hasToken ? 'connected' : 'needs-sign-in',
        ...(x.setup ? { addedByAgent: true } : {}),
        ...(x.inbox ? { inbox: { addresses: x.inbox.addresses, state: x.inbox.state, ...(x.inbox.problem ? { problem: x.inbox.problem } : {}) } } : {})
      }))
    }
  }

  const notPremium = (): ToolResult | null => (d.premium && !d.premium() ? text(premiumRefusal('mail'), true) : null)

  function toolAdd(projectId: string, args: unknown, agentId = 'orchestrator'): ToolResult {
    const refused = notPremium()
    if (refused) return refused
    try {
      const fields = cleanAgentAccount(args, d.allowPlain)
      const domainOnly = domainAccountProblem(fields)
      if (domainOnly) return text(`${domainOnly} Nothing was added. For an address on a domain on Cloudflare, use mail_add_domain_inbox.`, true)
      if (d.store.accounts(projectId).some((a) => a.address.toLowerCase() === fields.address.toLowerCase()))
        return text(`${fields.address} is already in this project's Evani.Mail tab. Nothing was added (mail_list_accounts shows its status).`, true)
      const a = d.store.addPending(projectId, fields, { agentId, at: d.now() })
      d.raise(accountSetupItem(a, agentId))
      d.changed(projectId)
      const how = a.signIn === 'password' ? `enter its ${secretWord(a.provider)}` : `sign in with ${a.signIn === 'microsoft' ? 'Microsoft' : 'Google'}`
      return text(
        `Added ${a.address} (${providerPreset(a.provider)?.label ?? a.provider}) to this project's Evani.Mail tab, id ${a.id}. Status: needs-sign-in. ` +
          `Evani.App has shown the user a card to ${how}; it connects once they do. Don't ask for the password in the chat. ` +
          'Check later with mail_list_accounts. If the address was wrong, remove it with mail_remove_pending_account.'
      )
    } catch (e) {
      return text((e as Error).message, true)
    }
  }

  function toolList(projectId: string): ToolResult {
    const v = listView(projectId)
    if (!v.accounts.length && !v.domains.length) return text("This project's Evani.Mail tab has no accounts or domains yet.")
    return text(JSON.stringify(v, null, 2))
  }

  // Across every Mail tab on purpose (the user says "move user@example.com to EVANI AI" without knowing where it is now).
  // It only changes whose tab lists the account; no secret is read or returned.
  function toolMove(args: unknown): ToolResult {
    const a = args as { address?: unknown; to?: unknown }
    const want = String(a?.address ?? '').trim().toLowerCase()
    const where = String(a?.to ?? '').trim()
    if (!want) return text('Say which account: its address. Nothing was moved.', true)
    if (!where) return text('Say where to: "EVANI AI" or a project\'s name. Nothing was moved.', true)
    const scopes = d.scopes?.() ?? []
    const nameOf = (id: string) => scopes.find((s) => s.id === id)?.name ?? 'another project'
    const found = d.store.allAccounts().filter((x) => x.address.toLowerCase() === want || x.id.toLowerCase() === want)
    if (!found.length) return text(`No email account "${want}" is in any Evani.Mail tab (nothing was moved). Add it first, or check the address.`, true)
    if (found.length > 1) return text(`"${want}" is in more than one Evani.Mail tab (${found.map((x) => nameOf(x.projectId)).join(', ')}), so I can't tell which to move. Nothing was moved.`, true)
    const target = pickMailScope(where, scopes)
    if (!target) return text(`No project or EVANI AI called "${where}" (nothing was moved). Use "EVANI AI" or a project's name.`, true)
    const acc = found[0]
    try {
      const r = d.store.moveAccount(acc.id, target.id)
      d.closeAccount?.(acc.id)
      for (const y of d.store.allAccounts().filter((z) => r.alsoMoved.includes(z.address))) d.closeAccount?.(y.id)
      d.changed(r.fromScope)
      d.changed(target.id)
      const extra = r.domain ? ` Its domain ${r.domain}${r.alsoMoved.length ? ` and the other inbox${r.alsoMoved.length > 1 ? 'es' : ''} on it (${r.alsoMoved.join(', ')})` : ''} came along.` : ''
      return text(`Moved ${r.account.address} from ${nameOf(r.fromScope)} to ${target.name}'s Evani.Mail tab. Its sign-in and stored mail came with it; nothing changed on the mail server.${extra}`)
    } catch (e) {
      return text(`${(e as Error).message} Nothing was moved.`, true)
    }
  }

  function toolRemovePending(projectId: string, args: unknown): ToolResult {
    const want = String((args as { account?: unknown })?.account ?? '').trim().toLowerCase()
    if (!want) return text('Say which account: its address or id.', true)
    const a = d.store.accounts(projectId).find((x) => x.id.toLowerCase() === want || x.address.toLowerCase() === want)
    if (a) {
      if (!a.setup || d.store.hasSecret(a.id))
        return text(`${a.address} is signed in, so only the user can remove it (in the Evani.Mail tab, its ⋯ settings). Nothing was removed.`, true)
      d.store.remove(projectId, a.id)
      d.settle(setupCardKey(projectId, a.id), 'It was removed before you signed in.')
      d.changed(projectId)
      return text(`Removed ${a.address} from this project's Evani.Mail tab (it was still waiting for sign-in).`)
    }
    const x = d.store.domains(projectId).find((y) => y.id.toLowerCase() === want || y.domain.toLowerCase() === want)
    if (x) {
      if (!x.setup || x.hasToken) return text(`${x.domain} is set up, so only the user can remove it (in the Evani.Mail tab, Domains). Nothing was removed.`, true)
      d.store.removeDomain(projectId, x.id)
      settleDomainCards(projectId, x.id, 'It was removed before you added its token.')
      d.changed(projectId)
      return text(`Removed ${x.domain} from this project's Evani.Mail tab (it was still waiting for its token).`)
    }
    return text(`No account or domain "${want}" in this project's Evani.Mail tab (mail_list_accounts lists them).`, true)
  }

  // Checks an agent's mail_add_domain call and saves the domain as waiting. A failure is the tool's reply.
  function addDomainRecord(projectId: string, args: unknown, agentId: string): { reply: ToolResult } | { x: CloudflareDomainView } | { existing: CloudflareDomainView } {
    try {
      const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      if (Object.keys(a).some((k) => k !== 'domain' && SECRETISH.test(k)))
        return { reply: text('Don’t send tokens: add the domain without one. Evani.App asks the user for it on a card, and agents never see it.', true) }
      const domain = cleanDomain(String(a.domain ?? ''))
      const labels = domain.split('.')
      if (domain.length > 253 || labels.length < 2 || !labels.every((l) => LABEL.test(l)) || isPrivateName(domain))
        return { reply: text(`"${String(a.domain ?? '')}" isn't a domain name (like example.com).`, true) }
      const existing = d.store.domains(projectId).find((x) => x.domain === domain)
      if (existing) return { existing }
      return { x: d.store.addPendingDomain(projectId, domain, { agentId, at: d.now() }) }
    } catch (e) {
      return { reply: text((e as Error).message, true) }
    }
  }

  const waitingReply = (x: CloudflareDomainView, note?: DomainNote): ToolResult =>
    text(
      `Added ${x.domain} to this project's Evani.Mail tab, id ${x.id}. Status: needs-sign-in. Evani.App has shown the user a card to paste its Cloudflare token; don't ask for it in the chat.` +
        (note ? ` (${domainNoteLine(note)})` : '')
    )

  // Without a saved key: the domain waits and the user pastes its token on a card.
  function toolAddDomain(projectId: string, args: unknown, agentId = 'orchestrator'): ToolResult {
    const refused = notPremium()
    if (refused) return refused
    const made = addDomainRecord(projectId, args, agentId)
    if ('reply' in made) return made.reply
    if ('existing' in made) {
      const x = made.existing
      if (x.hasToken) return text(`${x.domain} is already in this project's Evani.Mail tab and connected. Nothing was added.`, true)
      settleDomainCards(projectId, x.id, 'Asked again.')
      d.raise(domainSetupItem(x, agentId, x.note, !x.setup))
      d.changed(projectId)
      return text(`${x.domain} is already in this project's Evani.Mail tab but its Cloudflare token is missing. Evani.App has shown the user a card to paste it; don't ask for it in the chat.`)
    }
    d.raise(domainSetupItem(made.x, agentId))
    d.changed(projectId)
    return waitingReply(made.x)
  }

  // mail_add_domain for a domain already in the tab: fine if its token works; if the token is
  // missing or Cloudflare refuses it, the saved key reconnects it or the user gets the card again.
  async function reconnectReply(projectId: string, x: CloudflareDomainView, agentId: string): Promise<ToolResult> {
    let refused = false
    const token = d.store.domainToken(x.id)
    if (token && d.savedKey) {
      try {
        await d.savedKey.check(token, x.domain)
      } catch (e) {
        refused = e instanceof CloudflareError && (e.kind === 'auth' || e.kind === 'not-found')
      }
    }
    if (token && !refused) return text(`${x.domain} is already in this project's Evani.Mail tab and connected. Nothing was added.`, true)
    try {
      const r = await reconnectDomain(projectId, x.id, { refused, agentId, force: true })
      if (r.state === 'reconnected') return text(`${x.domain} was already in this project's Evani.Mail tab; its Cloudflare connection was lost and is now reconnected using the saved Cloudflare key. Nothing is needed from the user.`)
      if (r.state === 'unreachable') return text(`${x.domain} is in this project's Evani.Mail tab but needs reconnecting, and Cloudflare couldn't be reached to check the saved key. Try again in a minute.`, true)
      return text(
        `${x.domain} is already in this project's Evani.Mail tab but needs reconnecting (its Cloudflare token is ${refused ? 'no longer accepted' : 'missing'}). ` +
          `Evani.App has shown the user a card to paste a token; don't ask for it in the chat. Check later with mail_list_accounts.`
      )
    } catch (e) {
      return text((e as Error).message, true)
    }
  }

  // What mail.ts gives agents: a Cloudflare key already saved on this computer is tried first
  // (read-only checks); only if it can't do it does the user get the card, with a plain line why.
  async function toolAddDomainSaved(projectId: string, args: unknown, agentId = 'orchestrator'): Promise<ToolResult> {
    const refused = notPremium()
    if (refused) return refused
    const made = addDomainRecord(projectId, args, agentId)
    if ('reply' in made) return made.reply
    if ('existing' in made) return reconnectReply(projectId, made.existing, agentId)
    {
      // Anything unexpected (e.g. this computer can't encrypt) just falls back to the card.
      const r = await connectWithSavedKey(projectId, made.x.id).catch((): { connected: false; note: null } => ({ connected: false, note: null }))
      if (r.connected) return text(`Added ${made.x.domain} to this project's Evani.Mail tab, id ${made.x.id}. Status: connected (connected using the saved Cloudflare key). Nothing is needed from the user.`)
      if (r.note) d.store.noteDomain(projectId, made.x.id, r.note)
      d.raise(domainSetupItem(d.store.domains(projectId).find((y) => y.id === made.x.id) ?? made.x, agentId, r.note ?? undefined))
      d.changed(projectId)
      return waitingReply(made.x, r.note ?? undefined)
    }
  }

  // ---- A Cloudflare key already saved on this computer ----

  type Tried = { token: string; zone: { id: string; name: string } } | { note: DomainNote | null }
  // Finds a saved key and runs the read-only checks. No key: 'none'. None can manage the domain:
  // 'cannot-manage'. Cloudflare unreachable: null (nothing is said, nothing is remembered).
  async function trySavedKey(domain: string, except?: string): Promise<Tried> {
    if (!d.savedKey) return { note: null }
    let keys: string[] = []
    try {
      keys = (await d.savedKey.candidates()).filter((k) => k !== except)
    } catch {
      keys = []
    }
    if (!keys.length) return { note: 'none' }
    let unreachable = false
    for (const token of keys) {
      try {
        return { token, zone: await d.savedKey.check(token, domain) }
      } catch (e) {
        if (e instanceof CloudflareError && (e.kind === 'network' || e.kind === 'server')) unreachable = true
      }
    }
    return { note: unreachable ? null : 'cannot-manage' }
  }

  // The card for a domain, in whichever wording it was raised.
  function settleDomainCards(projectId: string, id: string, why: string): void {
    for (const note of CARD_NOTES) d.settle(setupCardKey(projectId, id, note), why)
  }

  async function connectWithSavedKey(projectId: string, domainId: string): Promise<{ connected: true } | { connected: false; note: DomainNote | null }> {
    const x = d.store.domain(projectId, domainId)
    if (d.store.domainToken(x.id)) return { connected: true }
    const r = await trySavedKey(x.domain)
    if (!('token' in r)) return { connected: false, note: r.note }
    d.store.finishDomain(projectId, x.id, r.zone.id, r.token, true)
    d.refreshMasks?.()
    settleDomainCards(projectId, x.id, `Connected using ${SAVED_KEY_FROM}.`)
    d.changed(projectId)
    return { connected: true }
  }

  // The user's own "Add domain" with no token typed: the saved key does it, or a plain reason why not.
  async function addDomainWithSavedKey(projectId: string, domainName: string): Promise<CloudflareDomainView> {
    const domain = cleanDomain(domainName)
    const waiting = d.store.domains(projectId).find((x) => x.setup && !x.hasToken && x.domain === domain)
    const r = await trySavedKey(domain)
    if (!('token' in r)) throw new Error(r.note ? domainNoteLine(r.note) : 'Couldn’t reach Cloudflare to check the saved key. Try again, or paste a token.')
    let v: CloudflareDomainView
    if (waiting) {
      v = d.store.finishDomain(projectId, waiting.id, r.zone.id, r.token, true)
      settleDomainCards(projectId, waiting.id, `Connected using ${SAVED_KEY_FROM}.`)
    } else v = d.store.addDomain(projectId, r.zone.name, r.zone.id, r.token, true)
    d.refreshMasks?.()
    d.changed(projectId)
    return v
  }

  // At start: domains still waiting for a token get the saved key tried again, so a card that
  // has been waiting clears by itself. A change of reason replaces the card once; the same
  // reason as before does nothing (no loop). One that was read-only isn't tried again.
  async function retryPendingDomains(): Promise<number> {
    let connected = 0
    for (const x of d.store.pendingDomains()) {
      if (x.note === 'read-only' || x.inbox) continue // an inbox's domain waits on its own card (mailInboxCore.ts)
      try {
        const r = await connectWithSavedKey(x.projectId, x.id)
        if (r.connected) connected++
        else if (r.note && r.note !== x.note) {
          d.store.noteDomain(x.projectId, x.id, r.note)
          settleDomainCards(x.projectId, x.id, 'Checked the Cloudflare key saved on this computer.')
          d.raise(domainSetupItem({ ...x, note: r.note }, x.setup?.agentId ?? 'orchestrator', r.note))
          d.changed(x.projectId)
        }
      } catch {
        // that domain was removed meanwhile, or the store couldn't save: leave it waiting
      }
    }
    return connected
  }

  // A connected domain whose saved token is missing (lost) or refused by Cloudflare: the key saved
  // on this computer is tried (read-only checks; a refused token isn't tried again). If none can,
  // the user gets the token card (raised again only when the reason changes, or `force`).
  // Cloudflare unreachable: nothing is said and nothing changes.
  type Reconnect = { state: 'connected' | 'reconnected' | 'asked' | 'unreachable'; note?: DomainNote }
  async function reconnectDomain(projectId: string, domainId: string, o: { refused?: boolean; agentId?: string; force?: boolean } = {}): Promise<Reconnect> {
    const x = d.store.domain(projectId, domainId)
    const current = d.store.domainToken(x.id)
    if (current && !o.refused) return { state: 'connected' }
    const r = await trySavedKey(x.domain, o.refused ? current : undefined)
    if ('token' in r) {
      d.store.finishDomain(projectId, x.id, r.zone.id, r.token, true)
      d.refreshMasks?.()
      settleDomainCards(projectId, x.id, `Reconnected using ${SAVED_KEY_FROM}.`)
      d.changed(projectId)
      return { state: 'reconnected' }
    }
    if (!r.note) return { state: 'unreachable' }
    const before = d.store.domains(projectId).find((y) => y.id === x.id)
    if (before?.note === r.note && !o.force) return { state: 'asked', note: r.note }
    d.store.noteDomain(projectId, x.id, r.note)
    const v = d.store.domains(projectId).find((y) => y.id === x.id) ?? { ...x, hasToken: !!current }
    settleDomainCards(projectId, x.id, 'Asked again to reconnect it.')
    d.raise(domainSetupItem(v, o.agentId ?? 'user', r.note, true))
    d.changed(projectId)
    return { state: 'asked', note: r.note }
  }

  // At start: every connected domain whose token went missing is reconnected with the saved key, or asks once.
  async function healLostDomains(): Promise<number> {
    let healed = 0
    for (const x of d.store.lostDomains()) {
      try {
        if ((await reconnectDomain(x.projectId, x.id)).state === 'reconnected') healed++
      } catch {
        // removed meanwhile, or the store couldn't save: it still shows "needs reconnecting"
      }
    }
    return healed
  }

  // At start: every account whose saved sign-in is gone gets a card (once per account; the Mail
  // tab shows it as "Needs sign-in" with the same entry either way). Returns how many.
  function healLostAccounts(): number {
    // A Gmail / Microsoft account from before domain-only doesn't sync, so it never asks to sign in again.
    const lost = d.store.lostAccounts().filter((a) => !isRetiredAccount(a))
    for (const a of lost) d.raise(lostAccountItem(a))
    for (const pid of new Set(lost.map((a) => a.projectId))) d.changed(pid)
    return lost.length
  }

  // Runs one real change to a domain's rules. If the domain's key is the saved one and Cloudflare
  // refuses (permission), the domain asks for a token instead (savedKeyReadOnly) and the error is
  // the plain line. Nothing is retried.
  async function guardWrite<T>(projectId: string, domainId: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (e) {
      if (e instanceof CloudflareError && e.kind === 'auth' && savedKeyReadOnly(projectId, domainId)) throw new Error(domainNoteLine('read-only'))
      throw e
    }
  }

  // The first real change with a saved key was refused: it can read the domain but not edit it.
  // The domain goes back to "needs a token", with a plain card, once (never retried by itself).
  function savedKeyReadOnly(projectId: string, domainId: string): boolean {
    const x = d.store.domain(projectId, domainId)
    if (x.keyFrom !== 'saved') return false
    const v = d.store.rependDomain(projectId, x.id, { agentId: 'user', at: d.now() }, 'read-only')
    d.refreshMasks?.()
    settleDomainCards(projectId, x.id, 'The saved key could not make changes.')
    d.raise(domainSetupItem(v, 'user', 'read-only'))
    d.changed(projectId)
    return true
  }

  // The card's (or the Mail tab's) "Finish": the password goes in, the server is asked once,
  // and only then is the account connected. A wrong password is taken out again.
  async function finishAccount(projectId: string, accountId: string, secret: unknown, h: FinishHelpers): Promise<MailAccount> {
    const a = d.store.account(projectId, accountId)
    if (!a.setup && d.store.hasSecret(a.id)) throw new Error(`${a.address} is already signed in.`)
    if (a.signIn === 'password') {
      const p = typeof secret === 'string' ? secret : ''
      if (!p.trim()) throw new Error(`Type the ${secretWord(a.provider)}.`)
      if (p.length > 1000) throw new Error('That is too long for a password.')
      d.store.setSecret(a.id, { password: p })
    } else {
      if (a.signIn === 'cloudflare') throw new Error(CF_INBOX_SIGNIN)
      const t = await h.signIn(a.signIn, a.address)
      d.store.setSecret(a.id, { refreshToken: t.refreshToken, accessToken: t.accessToken, expiresAt: t.expiresAt })
    }
    d.refreshMasks?.()
    try {
      await h.check(a)
    } catch (e) {
      d.store.clearSecret(a.id)
      d.refreshMasks?.()
      throw new Error(plainProblem(e))
    }
    const done = a.setup ? d.store.setupDone(projectId, a.id) : a
    d.settle(setupCardKey(projectId, a.id), `Signed in: ${a.address} is connected.`)
    if (!a.setup) d.settle(lostCardKey(projectId, a.id), `Signed in: ${a.address} is connected.`) // its saved sign-in had been lost
    d.changed(projectId)
    return done
  }

  async function finishDomain(projectId: string, domainId: string, token: unknown, findZone: (token: string, domain: string) => Promise<{ id: string; name: string }>): Promise<CloudflareDomainView> {
    const x = d.store.domain(projectId, domainId)
    const t = typeof token === 'string' ? token.trim() : ''
    if (!/^[A-Za-z0-9_-]{20,200}$/.test(t)) throw new Error('That doesn’t look like a Cloudflare API token (a long run of letters and numbers).')
    const zone = await findZone(t, x.domain)
    const v = d.store.finishDomain(projectId, x.id, zone.id, t)
    d.refreshMasks?.()
    settleDomainCards(projectId, x.id, `Added: ${x.domain} is connected.`)
    d.changed(projectId)
    return v
  }

  // Cards whose account or domain no longer waits (removed, or finished while Evani.App was closed).
  function stillWaiting(projectId: string, id: string): boolean {
    const a = d.store.accounts(projectId).find((y) => y.id === id)
    // An agent's account still waiting, or one whose saved sign-in was lost (healLostAccounts).
    if (a) return !isRetiredAccount(a) && (!!a.setup || !a.cloudflare) && !d.store.hasSecret(a.id)
    const x = d.store.domains(projectId).find((y) => y.id === id)
    return !!x && (!x.hasToken || x.inbox?.state === 'needs-access')
  }

  return { toolAdd, toolList, toolMove, toolRemovePending, toolAddDomain, toolAddDomainSaved, addDomainWithSavedKey, retryPendingDomains, reconnectDomain, healLostDomains, healLostAccounts, savedKeyReadOnly, guardWrite, settleDomainCards, finishAccount, finishDomain, stillWaiting, listView }
}

export type MailAgentDesk = ReturnType<typeof createMailAgentDesk>
