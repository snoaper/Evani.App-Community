// Setting up a Cloudflare inbox on the user's own domain for an agent (mail_add_domain_inbox)
// and undoing a move of the domain's mail (mail_undo_domain_switch). No Electron: mail.ts wires
// it up; tests/mail-inbox.test.mjs runs it against the stand-in Cloudflare in scripts/fakeMail.mjs.
//
//   1. A token for the domain: the domain's own, else the Cloudflare key saved on this computer
//      (read-only checks). None: one card asks for a token, naming exactly the permissions.
//   2. A read-only look at where the domain's mail goes today (its MX records).
//   3. Mail already on Cloudflare (or nowhere): it is set up at once, it's the user's own request.
//      Mail with another provider (e.g. Microsoft 365): a card asks first, in plain words, because
//      those mailboxes stop getting mail. Only the user's own "Yes, move it" moves it.
//   4. Setup: a backup of every DNS record the move touches (kept in the store and as a file),
//      the storage, the Worker and the routes (mailCfInboxCore.ts setupInbox), then the move, a
//      read-only check, and the inbox in the project's Mail tab. A heads-up card says it's done.
//   5. Cloudflare refuses a step: one card asking for a token with the permissions named. Once
//      it's pasted (mail:finishDomain), setup carries on by itself (resume).
//
// Tool results are plain lines and never contain the token (every message is scrubbed).

import { CloudflareError, cleanDomain, scrubToken } from './mailCloudflareCore'
import {
  checkMailDns,
  CF_SPF_INCLUDE,
  InboxAccessError,
  lookAtDomain,
  MAIL_HOST_NAME,
  permissionsNeeded,
  publicMx,
  classifyMx,
  setupInbox,
  INBOX_WORKER_VERSION,
  snapshotMailDns,
  switchMailToCloudflare,
  undoMailSwitch,
  type CfCtx,
  type DomainLook
} from './mailCfInboxCore'
import type { MailStore } from './mailCore'
import type { RaiseInput } from './askUserCore'
import { faceName, setupCardKey, type SavedKeyDeps, type ToolResult } from './mailAgentCore'
import { isVisibleText } from '../shared/cardContract'
import { INBOX_SEND_LINE, isEmail, SAVED_KEY_FROM, type CloudflareDomainView, type DomainInbox, type DomainNote, type MailHost } from '../shared/mail'

export interface InboxDeskDeps {
  store: MailStore
  raise: (item: RaiseInput) => unknown
  settle: (key: string, why: string) => void
  changed: (projectId: string) => void
  refreshMasks?: () => void
  savedKey?: SavedKeyDeps
  ctx: (token: string) => CfCtx
  now: () => number
  saveBackup?: (name: string, text: string) => string | undefined // the backup as a file; returns where
  forget?: (accountId: string) => void // the inbox's cached list is out of date
  log?: (line: string) => void
}

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })
const SECRETISH = /pass|secret|token|cred|auth|key|pin/i
const who = (agentId: string) => (agentId === 'orchestrator' ? 'Your orchestrator' : agentId === 'user' ? 'You' : 'A worker')
const listWords = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`)
// Addresses on a card's face: listed when each reads as plain words (cardContract.ts), else `plain`.
const faceList = (xs: string[], plain: string) => (xs.length && xs.every((x) => isVisibleText(x)) ? listWords(xs) : plain)
// A provider whose mailboxes stop getting mail if the domain's mail moves: only with your yes.
const foreign = (h: MailHost | undefined) => h === 'microsoft' || h === 'google' || h === 'other'

export const inboxCardKey = (projectId: string, domainId: string, kind: 'switch' | 'access' | 'undo', at: number) => `mailinbox:${projectId}:${domainId}:${kind}:${at}`
export const INBOX_YES = 'Yes, move it'
export const INBOX_NO = 'No, leave it as it is'
export const UNDO_YES = 'Yes, put it back'
export const UNDO_NO = 'No, keep it as it is'

// The domain and addresses an agent asked for, or a plain error.
export function cleanInboxArgs(args: unknown): { domain: string; addresses: string[]; note?: string } {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
  if (Object.keys(a).some((k) => k !== 'domain' && k !== 'addresses' && k !== 'note' && SECRETISH.test(k)))
    throw new Error('Don’t send tokens: Evani.App uses the Cloudflare key it already has, or asks the user for one on a card.')
  const domain = cleanDomain(String(a.domain ?? ''))
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain) || domain.length > 253) throw new Error(`"${String(a.domain ?? '')}" isn't a domain name (like example.com).`)
  const raw = Array.isArray(a.addresses) ? a.addresses : typeof a.addresses === 'string' ? String(a.addresses).split(/[\s,;]+/) : []
  const addresses: string[] = []
  for (const r of raw) {
    let s = String(r ?? '').trim().toLowerCase()
    if (!s) continue
    if (!s.includes('@')) s = `${s}@${domain}`
    if (!isEmail(s) || s.length > 254) throw new Error(`"${String(r)}" isn't an email address (like support@${domain}).`)
    if (s.split('@')[1] !== domain) throw new Error(`${s} isn't on ${domain}: give addresses on that domain only.`)
    if (!addresses.includes(s)) addresses.push(s)
  }
  if (!addresses.length) throw new Error(`Say which addresses, e.g. ["support@${domain}", "hello@${domain}"].`)
  if (addresses.length > 10) throw new Error('Ten addresses at most at a time.')
  const note = String(a.note ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
  return { domain, addresses, ...(note ? { note } : {}) }
}

export function createInboxDesk(d: InboxDeskDeps) {
  const busy = new Set<string>() // domains being set up right now
  const log = (line: string) => d.log?.(`[mail inbox] ${line}`)

  const view = (pid: string, id: string): CloudflareDomainView => {
    const x = d.store.domains(pid).find((y) => y.id === id)
    if (!x) throw new Error('That domain isn’t in this project any more.')
    return x
  }
  const inboxOf = (pid: string, id: string): DomainInbox | undefined => view(pid, id).inbox
  function save(pid: string, id: string, patch: Partial<DomainInbox>): DomainInbox {
    const cur = inboxOf(pid, id)
    const next = { ...(cur ?? { addresses: [], state: 'working', agentId: 'orchestrator', at: d.now() }), ...patch } as DomainInbox
    for (const k of Object.keys(patch) as (keyof DomainInbox)[]) if (patch[k] === undefined) delete next[k]
    d.store.setInbox(pid, id, next)
    return next
  }
  const settleCard = (pid: string, id: string, why: string) => {
    const key = inboxOf(pid, id)?.cardKey
    if (key) d.settle(key, why)
  }

  // ---- A token for the domain ----

  type Found = { x: CloudflareDomainView; token: string } | { x: CloudflareDomainView; token: null; needsSwitch: boolean }

  async function findToken(pid: string, domain: string, agentId: string): Promise<Found> {
    let x = d.store.domains(pid).find((y) => y.domain === domain)
    if (x?.hasToken) return { x, token: d.store.domainToken(x.id)! }
    let note: DomainNote = 'none'
    let keys: string[] = []
    try {
      keys = (await d.savedKey?.candidates()) ?? []
    } catch {
      keys = []
    }
    for (const token of keys) {
      try {
        const zone = await d.savedKey!.check(token, domain)
        const v = x ? d.store.finishDomain(pid, x.id, zone.id, token, true) : d.store.addDomain(pid, zone.name, zone.id, token, true)
        if (x) for (const n of ['none', 'cannot-manage', 'read-only', undefined] as const) d.settle(setupCardKey(pid, x.id, n), `Connected using ${SAVED_KEY_FROM}.`)
        d.refreshMasks?.()
        return { x: v, token }
      } catch {
        note = 'cannot-manage'
      }
    }
    if (!x) x = d.store.addPendingDomain(pid, domain, { agentId, at: d.now() })
    d.store.noteDomain(pid, x.id, note)
    // Which permissions to name: the public view of its mail servers says whether it must move.
    const hosts = await publicMx({ ...d.ctx(''), token: '' }, domain).catch(() => [] as string[])
    return { x: view(pid, x.id), token: null, needsSwitch: classifyMx(hosts) !== 'cloudflare' }
  }

  // ---- Cards ----

  function accessCard(pid: string, id: string, needsSwitch: boolean, why?: string): ToolResult {
    const x = view(pid, id)
    const cur = inboxOf(pid, id)!
    settleCard(pid, id, 'Asked again for a token that can do it.')
    const at = d.now()
    const key = inboxCardKey(pid, id, 'access', at)
    const perms = permissionsNeeded(needsSwitch)
    save(pid, id, { state: 'needs-access', needsSwitch, cardKey: key, problem: why })
    d.raise({
      source: 'mail',
      key,
      projectId: pid,
      agentId: cur.agentId,
      thread: 'Evani.Mail',
      mail: { kind: 'domain', id: x.id, label: x.domain, signIn: 'cloudflare', provider: 'Cloudflare' },
      original: {
        question: `${who(cur.agentId)} is setting up ${faceList(cur.addresses, 'new addresses')} as an inbox in Evani.Mail. Paste a Cloudflare token that can do it.`,
        reason: `Make one in your Cloudflare account for ${faceName(x.domain, 'your domain')}; the steps and the permissions it needs are under Details.`,
        impact: 'It goes straight into Evani.App’s encrypted store; agents never see it. Setup carries on by itself once it’s in.',
        context: `Addresses: ${cur.addresses.join(', ')}\nCreate a Cloudflare token with: ${perms.join(', ')}. (Cloudflare: My Profile → API Tokens → Create Custom Token, for ${x.domain} and its account.)${why ? `\nWhy: ${why}` : ''}`
      }
    })
    d.changed(pid)
    return text(
      `Evani.App has shown the user one card asking for a Cloudflare token with: ${perms.join(', ')}. ` +
        `Setup of ${listWords(cur.addresses)} carries on by itself once they paste it; don't ask for it in the chat. ` +
        (why ? `(${why}) ` : '') +
        'Check later with mail_list_accounts.'
    )
  }

  function switchCard(pid: string, id: string, look: Pick<DomainLook, 'mailHost' | 'sendingKept'>): ToolResult {
    const x = view(pid, id)
    const cur = inboxOf(pid, id)!
    settleCard(pid, id, 'Asked again.')
    const at = d.now()
    const key = inboxCardKey(pid, id, 'switch', at)
    save(pid, id, { state: 'confirm-switch', needsSwitch: true, mailHost: look.mailHost, cardKey: key, problem: undefined })
    const host = MAIL_HOST_NAME[look.mailHost]
    d.raise({
      source: 'mail',
      key,
      projectId: pid,
      agentId: cur.agentId,
      thread: 'Evani.Mail',
      choicesOnly: true,
      recommended: 0,
      recommendedWhy: 'It’s what you asked for, and it can be undone.',
      original: {
        question: `Move ${faceName(x.domain, 'your domain')}’s email to Cloudflare so mail to ${faceList(cur.addresses, 'the new addresses')} arrives in the Evani.Mail tab?`,
        reason:
          `Mail to ${faceList(cur.addresses, 'the new addresses')} will arrive in the Evani.Mail tab. ${faceName(x.domain, 'Your domain')}’s ${host} mailboxes and any other addresses on it stop getting mail (they can still send). ` +
          (look.sendingKept ? 'Sending from your no-reply address keeps working. ' : '') +
          'Evani.App saves the current settings first, so it can be undone. I recommend yes: it’s what you asked for.' +
          (cur.note && isVisibleText(cur.note) ? ` Note: ${cur.note}` : ''),
        impact: 'Nothing changes until you say yes.',
        options: [INBOX_YES, INBOX_NO],
        context: `Domain: ${x.domain}\nAddresses: ${cur.addresses.join(', ')}${look.sendingKept ? `\nSending kept: no-reply@${x.domain}` : ''}${cur.note ? `\nNote: ${cur.note}` : ''}`
      }
    })
    d.changed(pid)
    return text(
      `${x.domain}'s mail is with ${host} today, so Evani.App has asked the user on a card to confirm moving it to Cloudflare (their ${host} mailboxes would stop getting mail). ` +
        `Once they say yes, it is set up by itself and mail to ${listWords(cur.addresses)} arrives in this project's Evani.Mail tab. Don't ask them to set up forwarding.`
    )
  }

  // ---- The tool ----

  async function toolAddDomainInbox(pid: string, args: unknown, agentId = 'orchestrator'): Promise<ToolResult> {
    let want: ReturnType<typeof cleanInboxArgs>
    try {
      want = cleanInboxArgs(args)
    } catch (e) {
      return text((e as Error).message, true)
    }
    let token = ''
    try {
      const found = await findToken(pid, want.domain, agentId)
      const before = found.x.inbox
      if (busy.has(found.x.id)) return text(`${want.domain}'s inbox is being set up right now. Check with mail_list_accounts in a minute.`)
      const addresses = [...new Set([...(before && before.state !== 'undone' ? before.addresses : []), ...want.addresses])]
      save(pid, found.x.id, {
        addresses,
        agentId,
        at: d.now(),
        ...(want.note ? { note: want.note } : {}),
        ...(before ? {} : { state: 'working' as const })
      })
      if (found.token === null) return accessCard(pid, found.x.id, found.needsSwitch, 'The Cloudflare key on this computer can’t manage this domain.')
      token = found.token
      return await carryOn(pid, found.x.id)
    } catch (e) {
      return text(scrubToken(plainError(e), token), true)
    }
  }

  // After the token is known: look at the domain, then ask first or set it up.
  async function carryOn(pid: string, id: string): Promise<ToolResult> {
    const token = d.store.domainToken(id)
    const cur = inboxOf(pid, id)!
    if (!token) return accessCard(pid, id, cur.needsSwitch ?? true)
    let look: DomainLook
    try {
      look = await lookAtDomain(d.ctx(token), view(pid, id).domain)
    } catch (e) {
      if (e instanceof CloudflareError && (e.kind === 'auth' || e.kind === 'not-found')) return accessCard(pid, id, true, scrubToken(e.message, token))
      throw e
    }
    save(pid, id, { cfAccountId: look.zone.accountId, mailHost: look.mailHost, needsSwitch: look.needsSwitch })
    if (look.needsSwitch && foreign(look.mailHost) && !cur.switchApproved) return switchCard(pid, id, look)
    return runSetup(pid, id)
  }

  // ---- Setting it up ----

  async function runSetup(pid: string, id: string): Promise<ToolResult> {
    if (busy.has(id)) return text('It is being set up right now.')
    busy.add(id)
    const token = d.store.domainToken(id) ?? ''
    const scrub = (s: string) => scrubToken(s, token)
    let moving = false
    let switched = false
    let spfLine = ''
    try {
      if (!token) return accessCard(pid, id, inboxOf(pid, id)?.needsSwitch ?? true)
      const ctx = d.ctx(token)
      const x = view(pid, id)
      save(pid, id, { state: 'working', problem: undefined, cardKey: undefined })
      d.changed(pid)
      const look = await lookAtDomain(ctx, x.domain)
      moving = look.needsSwitch
      const cur = inboxOf(pid, id)!
      if (moving && foreign(look.mailHost) && !cur.switchApproved) return switchCard(pid, id, look)
      // 1. A backup of every record the move may change, before anything changes.
      let backup = cur.backup
      if (moving) {
        const records = await snapshotMailDns(ctx, look.zone)
        const at = d.now()
        const json = JSON.stringify({ domain: x.domain, zoneId: look.zone.id, at, mailHost: look.mailHost, records }, null, 2)
        let file: string | undefined
        try {
          file = d.saveBackup?.(`${x.domain}-${at}.json`, json)
        } catch (e) {
          log(`couldn't write the backup file: ${scrub((e as Error).message)}`)
        }
        backup = { at, records, ...(file ? { file } : {}) }
        save(pid, id, { backup, mailHost: look.mailHost })
      }
      // 2. Storage, Worker, routes (a refused write here changes no DNS).
      const set = await setupInbox(ctx, look.zone, cur.addresses, { namespaceId: cur.namespaceId, forwards: cur.forwards })
      save(pid, id, { cfAccountId: look.zone.accountId, namespaceId: set.namespaceId, script: set.script, workerVersion: INBOX_WORKER_VERSION, forwards: set.forwards, skipped: set.skipped })
      // 3. The move, only now.
      if (moving) {
        switched = true
        const sw = await switchMailToCloudflare(ctx, look.zone, backup!.records)
        spfLine = sw.spf.ok
          ? sw.spf.before && sw.spf.before !== sw.spf.after
            ? ` SPF changed from "${sw.spf.before}" to "${sw.spf.after}" at Cloudflare; public DNS lookups can still show the old one for about 5 minutes while caches expire.`
            : ` SPF at Cloudflare: "${sw.spf.after}".`
          : ` SPF NOT merged: Cloudflare has "${sw.spf.after || 'no SPF record'}"; it needs include:${CF_SPF_INCLUDE} in one SPF record at ${x.domain}.`
        if (!sw.spf.ok) log(`SPF merge for ${x.domain} didn't take: Cloudflare has "${sw.spf.after || 'none'}"`)
        backup = { ...backup!, created: sw.created }
        save(pid, id, { backup, mailHost: 'cloudflare', needsSwitch: false })
      }
      // 4. A read-only check (skipped if the token can't read DNS).
      let check
      try {
        check = await checkMailDns(ctx, look.zone, d.now())
      } catch (e) {
        log(`couldn't check the DNS records: ${scrub((e as Error).message)}`)
      }
      // 5. The inbox in the Mail tab.
      const routed = set.routed
      const shown = routed.length ? routed : cur.addresses
      const existing = d.store.accounts(pid).find((a) => a.cloudflare?.domainId === id)
      let accountId: string
      if (existing) {
        const own = existing.address.toLowerCase()
        d.store.update(pid, existing.id, { sendAs: [...new Set([...existing.sendAs, ...shown])].filter((s) => s.toLowerCase() !== own) })
        accountId = existing.id
        d.forget?.(existing.id)
      } else {
        const server = { host: 'api.cloudflare.com', port: 443, security: 'tls' as const }
        const a = d.store.addInboxAccount(pid, {
          name: `${x.domain} inbox`,
          address: shown[0],
          provider: 'cloudflare',
          signIn: 'cloudflare',
          username: shown[0],
          imap: server,
          smtp: server,
          sendAs: shown.slice(1),
          saveSent: false,
          cloudflare: { domainId: id }
        })
        accountId = a.id
      }
      save(pid, id, { state: 'ready', accountId, ...(check ? { check } : {}), switchApproved: undefined })
      const fwd = Object.entries(set.forwards).filter(([k]) => routed.includes(k))
      const lines = [
        ...(fwd.length ? [`${fwd.map(([k, v]) => `${k} still forwards to ${v.join(', ')}`).join('; ')} as well.`] : []),
        ...(set.skipped.length ? [`Left alone: ${set.skipped.map((s) => `${s.address} (${s.why})`).join('; ')}.`] : []),
        INBOX_SEND_LINE
      ]
      if (routed.length) {
        // The face keeps the lines that read as plain words; every line is under Details too.
        const plainLines = lines.filter((l) => isVisibleText(l))
        d.raise({
          source: 'mail',
          key: `mailinbox:${pid}:${id}:ready:${d.now()}`,
          projectId: pid,
          agentId: inboxOf(pid, id)!.agentId,
          thread: 'Evani.Mail',
          fyi: true,
          original: {
            question: `Set up ${faceList(routed, 'your new addresses')}: mail now arrives in the Evani.Mail tab.`,
            reason: (plainLines.length < lines.length ? [...plainLines, 'More is under Details.'] : plainLines).join(' '),
            impact: 'Nothing is waiting on you.',
            context: `Addresses: ${routed.join(', ')}\n${lines.join('\n')}`
          }
        })
      }
      d.changed(pid)
      const checkLine = check ? ` Check: mail servers ${check.mx.ok ? 'OK' : 'not right yet'} (${check.mx.line}); SPF ${check.spf.ok ? 'OK' : 'not right yet'} (${check.spf.line}); DKIM ${check.dkim.line}; DMARC ${check.dmarc.line}.` : ''
      return text(
        scrub(
          (routed.length
            ? `Done: mail to ${listWords(routed)} now arrives in this project's Evani.Mail tab (inbox "${x.domain} inbox", id ${accountId}). The user got a heads-up card.`
            : `Nothing was routed: every address already goes somewhere Evani.App leaves alone.`) +
            (moving ? ` ${x.domain}'s mail was moved to Cloudflare; the old settings are backed up (mail_undo_domain_switch puts them back).${spfLine}` : '') +
            ` ${lines.join(' ')}${checkLine}`
        ),
        !routed.length
      )
    } catch (e) {
      if (e instanceof InboxAccessError || (e instanceof CloudflareError && e.kind === 'auth')) {
        busy.delete(id)
        return accessCard(pid, id, moving || (inboxOf(pid, id)?.needsSwitch ?? false), scrub(e.message))
      }
      const msg = scrub(plainError(e))
      save(pid, id, { state: 'problem', problem: msg })
      d.changed(pid)
      log(`setup failed: ${msg}`)
      return text(`Setting up the inbox didn’t finish: ${msg}${switched ? ' The domain’s mail settings were being changed; mail_undo_domain_switch puts the backed-up ones back.' : ''}`, true)
    } finally {
      busy.delete(id)
    }
  }

  // ---- Undo ----

  function toolUndoSwitch(pid: string, args: unknown, agentId = 'orchestrator'): ToolResult {
    const domain = cleanDomain(String((args as { domain?: unknown })?.domain ?? ''))
    const x = d.store.domains(pid).find((y) => y.domain === domain)
    const inbox = x?.inbox
    if (!x || !inbox?.backup?.records.length) return text(`Evani.App hasn't moved ${domain || 'that domain'}'s mail, so there's nothing to put back.`, true)
    if (inbox.state === 'undone') return text(`${domain}'s mail was already put back as it was.`)
    if (inbox.state === 'confirm-undo') return text('The user already has a card asking about this.')
    settleCard(pid, x.id, 'Asked about putting it back instead.')
    const key = inboxCardKey(pid, x.id, 'undo', d.now())
    save(pid, x.id, { state: 'confirm-undo', cardKey: key, agentId })
    const host = MAIL_HOST_NAME[backupHost(inbox)]
    d.raise({
      source: 'mail',
      key,
      projectId: pid,
      agentId,
      thread: 'Evani.Mail',
      choicesOnly: true,
      recommended: 0,
      recommendedWhy: 'It was asked for.',
      original: {
        question: `Put ${faceName(domain, 'your domain')}’s email back the way it was?`,
        reason: `New mail to ${faceName(domain, 'it')} goes back to ${host}, using the settings Evani.App saved before the move. Mail already in the Evani.Mail tab stays there; new mail to ${faceList(inbox.addresses, 'its inbox addresses')} stops arriving there.`,
        impact: 'Nothing changes until you say yes.',
        options: [UNDO_YES, UNDO_NO],
        context: `Domain: ${domain}\nAddresses: ${inbox.addresses.join(', ')}`
      }
    })
    d.changed(pid)
    return text(`Evani.App has asked the user on a card to confirm putting ${domain}'s mail back as it was (to ${host}).`)
  }
  const backupHost = (inbox: DomainInbox): MailHost => {
    const hosts = (inbox.backup?.records ?? []).filter((r) => r.type === 'MX').map((r) => r.content)
    return classifyMx(hosts)
  }

  async function runUndo(pid: string, id: string): Promise<ToolResult> {
    const x = view(pid, id)
    const inbox = x.inbox!
    const token = d.store.domainToken(id) ?? ''
    try {
      if (!token) throw new Error('The domain has no Cloudflare token right now.')
      const ctx = d.ctx(token)
      const look = await lookAtDomain(ctx, x.domain)
      await undoMailSwitch(ctx, look.zone, inbox.backup!.records, inbox.backup!.created ?? [])
      save(pid, id, { state: 'undone', cardKey: undefined, problem: undefined, mailHost: backupHost(inbox), needsSwitch: true, switchApproved: undefined })
      d.raise({
        source: 'mail',
        key: `mailinbox:${pid}:${id}:undone:${d.now()}`,
        projectId: pid,
        agentId: inbox.agentId,
        thread: 'Evani.Mail',
        fyi: true,
        original: { question: `Put ${faceName(x.domain, 'your domain')}’s email back the way it was.`, reason: `New mail goes to ${MAIL_HOST_NAME[backupHost(inbox)]} again. Mail already in the Evani.Mail tab stays there.`, impact: 'Nothing is waiting on you.', context: `Domain: ${x.domain}` }
      })
      d.changed(pid)
      return text(`Put ${x.domain}'s mail back as it was.`)
    } catch (e) {
      const msg = scrubToken(plainError(e), token)
      save(pid, id, { state: 'problem', problem: `Putting it back didn’t finish: ${msg}`, cardKey: undefined })
      d.changed(pid)
      return text(`Putting ${x.domain}'s mail back didn’t finish: ${msg}`, true)
    }
  }

  // ---- Answers on the cards, and a token pasted on one ----

  // The card's key → its domain, if that card is still the one waiting.
  function waitingFor(key: string): { pid: string; id: string; kind: string } | null {
    const m = /^mailinbox:(.+):([^:]+):(switch|access|undo):\d+$/.exec(key)
    if (!m) return null
    try {
      return inboxOf(m[1], m[2])?.cardKey === key ? { pid: m[1], id: m[2], kind: m[3] } : null
    } catch {
      return null
    }
  }
  const isWaiting = (key: string): boolean => !!waitingFor(key)

  // yes: the first option, picked by you (never an automatic answer). Returns the work, if any.
  function answer(key: string, picked: number, byYou: boolean): Promise<ToolResult> | null {
    const w = waitingFor(key)
    if (!w || w.kind === 'access') throw new Error('It is no longer waiting for this.')
    const yes = byYou && picked === 0
    if (w.kind === 'switch') {
      if (yes) {
        save(w.pid, w.id, { switchApproved: true, cardKey: undefined })
        return runSetup(w.pid, w.id)
      }
      const cur = inboxOf(w.pid, w.id)!
      if (cur.accountId) save(w.pid, w.id, { state: 'ready', cardKey: undefined })
      else d.store.setInbox(w.pid, w.id, undefined)
      d.changed(w.pid)
      return null
    }
    if (yes) {
      save(w.pid, w.id, { cardKey: undefined })
      return runUndo(w.pid, w.id)
    }
    save(w.pid, w.id, { state: 'ready', cardKey: undefined })
    d.changed(w.pid)
    return null
  }

  // The token card was finished (mail:finishDomain): setup carries on by itself.
  function resume(pid: string, id: string): Promise<ToolResult> | null {
    let cur: DomainInbox | undefined
    try {
      cur = inboxOf(pid, id)
    } catch {
      return null
    }
    if (cur?.state !== 'needs-access') return null
    settleCard(pid, id, 'The token is in: setup carries on.')
    save(pid, id, { cardKey: undefined })
    return carryOn(pid, id).catch((e) => {
      const msg = scrubToken(plainError(e), d.store.domainToken(id) ?? '')
      save(pid, id, { state: 'problem', problem: msg })
      d.changed(pid)
      return text(msg, true)
    })
  }

  return { toolAddDomainInbox, toolUndoSwitch, answer, resume, isWaiting, runSetup }
}

function plainError(e: unknown): string {
  if (e instanceof CloudflareError || e instanceof Error) return e.message
  return String(e)
}

export type InboxDesk = ReturnType<typeof createInboxDesk>
