// Gets what the scam score (src/shared/mailScamCore.ts) needs out of a parsed
// email: its headers, the links with the words you'd see on them, and the
// attachment names. No Electron; tests run it in Node.

import { scoreMail, type ScamInput, type ScamLink, type ScamResult } from '../shared/mailScamCore'
import { decodeEntities, mailHtmlToText, tokenize } from './mailHtmlCore'
import type { ParsedMessage } from './mailMimeCore'

// Every link in the email's HTML with the words shown on it.
export function extractLinks(html: string | undefined, limit = 300): ScamLink[] {
  if (!html) return []
  const out: ScamLink[] = []
  let open: { href: string; text: string; depth: number } | null = null
  for (const t of tokenize(html)) {
    if (t.type === 'start' && t.name === 'a') {
      if (open && out.length < limit) out.push({ href: open.href, text: open.text })
      const href = (t.attrs.find((a) => a[0] === 'href')?.[1] ?? '').trim()
      open = href ? { href, text: '', depth: 1 } : null
    } else if (t.type === 'end' && t.name === 'a') {
      if (open && out.length < limit) out.push({ href: open.href, text: open.text.replace(/\s+/g, ' ').trim() })
      open = null
    } else if (open && t.type === 'text') {
      open.text += decodeEntities(t.text)
    }
    if (out.length >= limit) break
  }
  if (open && out.length < limit) out.push({ href: open.href, text: open.text.replace(/\s+/g, ' ').trim() })
  return out
}

const headerValues = (p: Pick<ParsedMessage, 'headers'>, name: string): string[] => p.headers.filter((h) => h.name === name).map((h) => h.value)

// Plain URLs in a text-only email count as links too (their words are the address itself).
export function textLinks(text: string): ScamLink[] {
  return [...String(text ?? '').matchAll(/https?:\/\/[^\s<>"')\]]+/gi)].slice(0, 100).map((m) => ({ href: m[0].replace(/[.,;:!?]+$/, ''), text: '' }))
}

export function scamInputFromParsed(p: ParsedMessage): ScamInput {
  const links = p.html ? extractLinks(p.html) : textLinks(p.text)
  return {
    from: p.from,
    replyTo: p.replyTo,
    returnPath: headerValues(p, 'return-path')[0],
    authResults: headerValues(p, 'authentication-results'),
    receivedSpf: headerValues(p, 'received-spf'),
    hasMessageId: p.headers.length > 0 ? !!p.messageId : undefined,
    subject: p.subject,
    text: p.text || (p.html ? mailHtmlToText(p.html) : ''),
    links,
    attachments: p.attachments.filter((a) => !a.inline).map((a) => ({ name: a.name, contentType: a.contentType }))
  }
}

export function scoreParsedMessage(p: ParsedMessage): ScamResult {
  return scoreMail(scamInputFromParsed(p))
}
