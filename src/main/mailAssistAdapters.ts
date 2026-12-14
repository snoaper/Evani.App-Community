// The mail assistant's adapters (see src/shared/mailAgent.ts), wired to the other mail pieces.
// No Electron here (mailAssist.ts hands in the store, the service and the archive API), so the
// tests drive these against the stand-in mail server.
//   - archive, trash and delete forever: mailCore's own actions (delete forever only after the
//     user's click on its card: mailAssistCore toolDelete always raises one); flag: setFlagged.
//   - sentTo: the addresses in the account's Sent mail (the Focus / Other store reads them).
//   - scam: the deterministic scam scorer (shared/mailScamCore.ts), no model calls.
//   - archive: the imported-mail archive's search (mailImport.ts); its emails read as "archive:<folder>".

import { mailHtmlToText } from './mailHtmlCore'
import { scoreMail } from '../shared/mailScamCore'
import { textLinks } from './mailScamInput'
import type { MailService, MailStore } from './mailCore'
import type { MailAccount, MailDraft } from '../shared/mail'
import type { MailArchiveApi } from '../shared/mailArchive'
import type { ArchiveSearch, MailActions, MailMessageSummary, ScamScorer } from '../shared/mailAgent'

export interface AdapterHost {
  store: () => MailStore
  service: () => MailService
}

export function createMailAssistAdapters(host: AdapterHost, mailArchiveApi: Pick<MailArchiveApi, 'getMessage' | 'search'>): { actions: MailActions; scam: ScamScorer; archive: ArchiveSearch } {
  // ---- The core mail actions over the Mail tab's service ----

  const acct = (scope: string, accountId: string): MailAccount => host.store().account(scope, accountId)
  const header = (headers: { name: string; value: string }[], name: string) => headers.find((h) => h.name === name)?.value
  const ARCHIVED = 'archive:' // an imported email's folder, as the tools see it
  // Imported emails are read-only here: changing them on the server needs the live folder.
  const liveFolder = (folder: string): string => {
    if (folder.startsWith(ARCHIVED)) throw new Error('That email is in the imported archive (a copy on this computer); only live mail can be moved, flagged or deleted.')
    return folder
  }

  const actions: MailActions = {
    accounts: (scope) =>
      host
        .store()
        .accounts(scope)
        .map((a) => ({
          id: a.id,
          address: a.address,
          name: a.name,
          connected: !a.setup && (!!a.cloudflare || host.store().hasSecret(a.id)) && !host.service().problem(a.id) && !host.service().blockedReason(a)
        })),
    async list(scope, accountId, folder, opts) {
      const page = await host.service().list(acct(scope, accountId), liveFolder(folder), String(opts?.query ?? ''), Number(opts?.offset) || 0)
      return page.items.map((i): MailMessageSummary => ({
        accountId,
        folder,
        uid: i.uid,
        from: i.from,
        to: i.to,
        subject: i.subject,
        date: i.date,
        seen: i.seen,
        flagged: i.flagged,
        ...(i.focus ? { focusBox: i.focus.box } : {}) // Focus / Other
      }))
    },
    async read(scope, accountId, folder, uid) {
      if (folder.startsWith(ARCHIVED)) {
        // An imported email (Import old mail): read from the local archive, plain text only.
        const m = mailArchiveApi.getMessage(scope, accountId, uid)
        if (!m) throw new Error('That email isn’t in the archive.')
        return {
          accountId,
          folder,
          uid,
          messageKey: m.messageId || `${accountId}/archive/${uid}`,
          from: m.from,
          to: m.to,
          cc: m.cc,
          subject: m.subject,
          date: m.date,
          seen: m.seen,
          flagged: m.flagged,
          listMail: false,
          text: m.text,
          attachments: m.attachments.map((x) => ({ name: x.name, size: x.size }))
        }
      }
      const a = acct(scope, accountId)
      const p = await host.service().peek(a, folder, uid) // BODY.PEEK: stays unread
      return {
        accountId,
        folder,
        uid,
        messageKey: p.messageId || `${accountId}/${folder}/${uid}`,
        from: p.from,
        to: p.to,
        cc: p.cc,
        ...(p.replyTo[0]?.address ? { replyTo: p.replyTo[0].address } : {}),
        subject: p.subject,
        date: p.date,
        seen: false,
        flagged: false,
        listMail: !!(header(p.headers, 'list-id') || header(p.headers, 'list-unsubscribe')),
        text: p.text || (p.html ? mailHtmlToText(p.html) : ''),
        attachments: p.attachments.filter((x) => !x.inline).map((x) => ({ name: x.name, size: x.size }))
      }
    },
    move: (scope, accountId, folder, uids, dest) => host.service().move(acct(scope, accountId), liveFolder(folder), uids, liveFolder(dest)),
    // The Mail tab's own Archive (made on the server when it's missing).
    async archive(scope, accountId, folder, uids) {
      await host.service().archive(acct(scope, accountId), liveFolder(folder), uids)
    },
    // To Trash; mail already in Trash is never deleted for good from here (that's mail_delete_permanently, with its card).
    async trash(scope, accountId, folder, uids) {
      const r = await host.service().trash(acct(scope, accountId), liveFolder(folder), uids, false)
      if ('confirm' in r) throw new Error('These emails are already in Trash. Deleting them for good needs mail_delete_permanently, which asks the user first.')
    },
    flag: (scope, accountId, folder, uids, on) => host.service().setFlagged(acct(scope, accountId), liveFolder(folder), uids, on),
    async send(scope, accountId, mail) {
      const a = acct(scope, accountId)
      const draft: MailDraft = {
        from: mail.from || a.address,
        to: mail.to.join(', '),
        cc: mail.cc.join(', '),
        subject: mail.subject,
        text: mail.text,
        mode: mail.inReplyTo ? 'reply' : 'new',
        ...(mail.inReplyTo ? { original: mail.inReplyTo } : {})
      }
      // confirmed: the user's own click on the card (or the Settings permission) is the OK.
      const r = await host.service().send(a, draft, true)
      return { messageId: r.messageId }
    },
    // Deleting for good on the server. Only reached after the user's click on the card that
    // mail_delete_permanently always raises (mailAssistCore toolDelete), so it runs confirmed.
    async deletePermanently(scope, accountId, folder, uids) {
      await host.service().deleteForever(acct(scope, accountId), liveFolder(folder), uids, true)
    },
    // The addresses in the account's Sent mail (read for Focus / Other), so known recipients need no card.
    async sentTo(scope, accountId) {
      const a = acct(scope, accountId)
      return a.cloudflare ? [] : (host.service().focus?.sentTo(a) ?? [])
    }
  }

  // The deterministic scam scorer (no model calls): its three levels as the assistant's.
  const scam: ScamScorer = {
    score(m) {
      const h = m.headers ?? {}
      const r = scoreMail({
        from: m.from,
        ...(m.replyTo ? { replyTo: [{ address: m.replyTo }] } : {}),
        ...(h['return-path'] ? { returnPath: h['return-path'] } : {}),
        ...(h['authentication-results'] ? { authResults: [h['authentication-results']] } : {}),
        subject: m.subject,
        text: m.text,
        links: textLinks(m.text)
      })
      return { level: r.level === 'likely scam' ? 'high' : r.level === 'caution' ? 'medium' : 'none', reasons: r.reasons }
    }
  }

  // The imported-mail archive's search, over the scope's accounts (each email's folder as "archive:<folder>").
  const archive: ArchiveSearch = {
    async search(scope, query, opts) {
      const limit = Math.min(200, Math.max(1, Number(opts?.limit) || 40))
      const out: MailMessageSummary[] = []
      for (const a of host.store().accounts(scope)) {
        if (a.cloudflare || (opts?.accountId && a.id !== opts.accountId)) continue
        const page = mailArchiveApi.search(scope, a.id, query, { limit })
        for (const i of page.items)
          out.push({ accountId: a.id, folder: `${ARCHIVED}${i.folders[0] ?? ''}`, uid: i.id, from: i.from, to: i.to, subject: i.subject, date: i.date, seen: i.seen, flagged: i.flagged })
        if (out.length >= limit) break
      }
      return out.sort((x, y) => y.date - x.date).slice(0, limit)
    }
  }

  return { actions, scam, archive }
}
