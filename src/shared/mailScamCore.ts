// A scam score for one email, worked out by plain rules (no AI, no tokens, no
// internet): { score 0-100, level safe | caution | likely scam, reasons in plain
// words }. Pure and Electron-free, so the Mail tab, its list and the
// orchestrator's mail tools can all call scoreMail() with the same result.
//
// What it looks at (ideas only from SpamAssassin and Rspamd, rules and lists are
// our own):
//   - what the receiving mail server already checked (Authentication-Results:
//     spf, dkim, dmarc),
//   - Reply-To or Return-Path pointing somewhere other than From,
//   - a display name that shows another address or a well-known brand,
//   - look-alike domains: punycode, mixed alphabets, a copy of one of ~200 brand
//     domains (same look, or one or two letters off),
//   - links whose words show one site and go to another, links to a bare
//     number address, a name@ trick, short links,
//   - pushy and payment-change wording,
//   - risky attachment types and double endings.
//
// Registered-domain helper: our own small public-suffix list (mailScamData.ts);
// no extra package.

import type { MailAddress } from './mail'
import {
  AMBIGUOUS_BRANDS,
  ARCHIVE_EXTENSIONS,
  BRANDS,
  DOCUMENT_EXTENSIONS,
  FREE_MAIL,
  HOSTING_SUFFIXES,
  LEGIT_DOMAINS,
  MACRO_EXTENSIONS,
  PAGE_EXTENSIONS,
  PHRASE_GROUPS,
  RISKY_EXTENSIONS,
  SHORTENERS,
  TWO_PART_SUFFIXES,
  type Brand
} from './mailScamData'

export type ScamLevel = 'safe' | 'caution' | 'likely scam'

export interface ScamSignal {
  id: string
  points: number // negative = a reason to trust
  reason: string // plain words
}

export interface ScamResult {
  score: number // 0 to 100
  level: ScamLevel
  reasons: string[] // most worrying first, plain words
  signals: ScamSignal[]
}

export interface ScamLink {
  href: string
  text: string // what the reader sees
}

export interface ScamInput {
  from?: MailAddress[]
  replyTo?: MailAddress[]
  returnPath?: string // the Return-Path header
  authResults?: string[] // every Authentication-Results header, topmost first
  receivedSpf?: string[]
  hasMessageId?: boolean // leave out when headers weren't read
  subject?: string
  text?: string
  links?: ScamLink[]
  attachments?: { name: string; contentType?: string }[]
}

export const CAUTION_FROM = 25
export const SCAM_FROM = 55

export const levelFor = (score: number): ScamLevel => (score >= SCAM_FROM ? 'likely scam' : score >= CAUTION_FROM ? 'caution' : 'safe')

// ---- Domains ----

// Punycode ("xn--...") back to letters (RFC 3492), so look-alikes can be read.
export function punycodeDecode(input: string): string {
  const base = 36
  const out: number[] = []
  let n = 128
  let i = 0
  let bias = 72
  let b = input.lastIndexOf('-')
  if (b < 0) b = 0
  for (let j = 0; j < b; j++) out.push(input.charCodeAt(j))
  const adapt = (delta: number, numPoints: number, first: boolean): number => {
    delta = first ? Math.floor(delta / 700) : delta >> 1
    delta += Math.floor(delta / numPoints)
    let k = 0
    while (delta > ((base - 1) * 26) >> 1) {
      delta = Math.floor(delta / (base - 1))
      k += base
    }
    return k + Math.floor(((base - 1 + 1) * delta) / (delta + 38))
  }
  for (let idx = b > 0 ? b + 1 : 0; idx < input.length; ) {
    const oldi = i
    let w = 1
    for (let k = base; ; k += base) {
      if (idx >= input.length) return input
      const c = input.charCodeAt(idx++)
      const digit = c - 48 < 10 ? c - 22 : c - 65 < 26 ? c - 65 : c - 97 < 26 ? c - 97 : base
      if (digit >= base) return input
      i += digit * w
      const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias
      if (digit < t) break
      w *= base - t
    }
    bias = adapt(i - oldi, out.length + 1, oldi === 0)
    n += Math.floor(i / (out.length + 1))
    i %= out.length + 1
    out.splice(i++, 0, n)
  }
  try {
    return String.fromCodePoint(...out)
  } catch {
    return input
  }
}

// A host as people would read it: xn-- labels turned back into letters.
export function readableHost(host: string): string {
  return host
    .toLowerCase()
    .split('.')
    .map((l) => (l.startsWith('xn--') ? punycodeDecode(l.slice(4)) : l))
    .join('.')
}

// The host in plain ASCII (xn-- form), from an address or a URL's host part.
export function asciiHost(host: string): string {
  const h = host.trim().toLowerCase().replace(/\.$/, '')
  if (!h) return ''
  try {
    return new URL(`http://${h}`).hostname.replace(/^\[|\]$/g, '')
  } catch {
    return h
  }
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/
export const isIpHost = (host: string): boolean => IPV4.test(host) || host.includes(':') || /^0x[0-9a-f]+$/i.test(host) || /^\d{6,}$/.test(host)

// "mail.news.example.co.uk" -> "example.co.uk". Null for a bare IP or nothing.
export function registrableDomain(host: string): string | null {
  const h = asciiHost(host)
  if (!h || isIpHost(h)) return null
  const labels = h.split('.')
  if (labels.length < 2) return h
  const last2 = labels.slice(-2).join('.')
  const last3 = labels.slice(-3).join('.')
  if (labels.length >= 3 && HOSTING_SUFFIXES.has(last3)) return labels.slice(-4).join('.')
  if (HOSTING_SUFFIXES.has(last2)) return labels.length >= 3 ? last3 : last2
  if (TWO_PART_SUFFIXES.has(last2)) return labels.length >= 3 ? last3 : last2
  return last2
}

// The registered name without its ending ("example.co.uk" -> "example").
export function registeredLabel(domain: string): string {
  const labels = domain.split('.')
  const last2 = labels.slice(-2).join('.')
  const suffixLen = TWO_PART_SUFFIXES.has(last2) || HOSTING_SUFFIXES.has(last2) ? 2 : 1
  return labels[Math.max(0, labels.length - suffixLen - 1)] ?? domain
}

const addressDomain = (address: string): string => asciiHost(address.slice(address.lastIndexOf('@') + 1))

// ---- Look-alikes ----

// Letters from other alphabets that look like Latin ones, and digits used as letters.
const CONFUSABLE: Record<string, string> = {
  а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', у: 'y', х: 'x', і: 'i', ї: 'i', ј: 'j', ѕ: 's', һ: 'h', ԁ: 'd', ӏ: 'l', ԛ: 'q', ԝ: 'w', к: 'k', м: 'm', н: 'h', т: 't', в: 'b',
  ɡ: 'g', ɑ: 'a', ο: 'o', α: 'a', ρ: 'p', ν: 'v', ι: 'i', τ: 't', υ: 'u', κ: 'k', β: 'b', χ: 'x', ε: 'e', η: 'n', μ: 'u', ω: 'w', ı: 'i', ł: 'l', ø: 'o', đ: 'd', ħ: 'h',
  ǀ: 'l', '０': 'o', '１': 'l', '0': 'o', '1': 'l', '5': 's', '3': 'e', '8': 'b', '9': 'g', '4': 'a', '|': 'l', '¡': 'i'
}

// What a label looks like at a glance: copies of look-alike letters, "rn" for "m", i and l alike.
export function skeleton(label: string): string {
  let s = label.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
  s = [...s].map((c) => CONFUSABLE[c] ?? c).join('')
  s = s.replace(/rn/g, 'm').replace(/vv/g, 'w').replace(/cl/g, 'd').replace(/[il]/g, 'l')
  return s.replace(/[^a-z]/g, '')
}

function scriptsIn(s: string): Set<string> {
  const out = new Set<string>()
  for (const c of s) {
    if (/[a-z]/i.test(c)) out.add('latin')
    else if (/[Ѐ-ԯ]/.test(c)) out.add('cyrillic')
    else if (/[Ͱ-Ͽ]/.test(c)) out.add('greek')
    else if (/[֐-׿]/.test(c)) out.add('hebrew')
    else if (/[؀-ۿ]/.test(c)) out.add('arabic')
    else if (/[぀-ヿ㐀-鿿가-힯]/.test(c)) out.add('cjk')
    else if (/[À-ɏ]/.test(c)) out.add('latin')
  }
  return out
}

export function editDistance(a: string, b: string): number {
  if (a === b) return 0
  if (Math.abs(a.length - b.length) > 3) return 9
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  const cur = new Array<number>(b.length + 1)
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    for (let j = 0; j <= b.length; j++) prev[j] = cur[j]
  }
  return prev[b.length]
}

interface BrandHit {
  brand: Brand
  kind: 'homoglyph' | 'close' | 'embedded' | 'name' | 'subdomain'
}

const isAmbiguous = (b: Brand, label: string): boolean => AMBIGUOUS_BRANDS.has(b.keyword) || AMBIGUOUS_BRANDS.has(label) || label.length < 4

// Does this registered domain pass itself off as a brand it isn't?
export function brandLookalike(host: string): BrandHit | undefined {
  const ascii = asciiHost(host)
  const domain = registrableDomain(ascii)
  if (!domain || isIpHost(ascii)) return undefined
  if (LEGIT_DOMAINS.has(domain)) return undefined
  const readable = readableHost(domain)
  const label = registeredLabel(readable)
  const sk = skeleton(label)
  // brand.com.evil.net: the real name sits in front of an unrelated ending.
  const front = ascii.slice(0, Math.max(0, ascii.length - domain.length - 1))
  for (const b of BRANDS) {
    if (front) {
      for (const d of b.domains) {
        if (d.length >= 7 && (front === d || front.endsWith('.' + d) || front.includes(d + '.'))) return { brand: b, kind: 'subdomain' }
      }
    }
  }
  let best: BrandHit | undefined
  for (const b of BRANDS) {
    for (const bl of b.labels) {
      const bsk = skeleton(bl)
      if (!bsk || bsk.length < 3) continue
      if (label === bl) {
        // Same name, a different ending (paypal.net): only for names that are not everyday words.
        if (!isAmbiguous(b, bl)) best = best ?? { brand: b, kind: 'close' }
        continue
      }
      if (sk === bsk && bl.length >= 3) return { brand: b, kind: 'homoglyph' }
    }
  }
  if (best) return best
  for (const b of BRANDS) {
    for (const bl of b.labels) {
      if (isAmbiguous(b, bl)) continue
      const bsk = skeleton(bl)
      const d1 = editDistance(label, bl)
      if (bl.length >= 5 && d1 <= 1) return { brand: b, kind: 'close' }
      if (bl.length >= 8 && d1 <= 2) return { brand: b, kind: 'close' }
      if (bsk.length >= 5 && editDistance(sk, bsk) <= 1 && sk.length >= 5) return { brand: b, kind: 'close' }
      const tokens = label.split(/[-_.]/).filter(Boolean)
      if (tokens.length > 1 && bl.length >= 5 && tokens.some((t) => t === bl || skeleton(t) === bsk)) return { brand: b, kind: 'embedded' }
    }
  }
  return undefined
}

// Mixed alphabets or a name written in look-alike letters.
export function oddWriting(host: string): 'mixed' | 'lookalike-letters' | 'punycode' | undefined {
  const ascii = asciiHost(host)
  if (!ascii.includes('xn--')) return undefined
  const readable = readableHost(ascii)
  for (const label of readable.split('.')) {
    const sc = scriptsIn(label)
    if (sc.size > 1 && sc.has('latin')) return 'mixed'
  }
  return 'punycode'
}

// ---- Sender checks ----

type Verdict = 'pass' | 'fail' | 'softfail' | 'none' | 'other'

function verdictOf(word: string | undefined): Verdict {
  if (!word) return 'none'
  const w = word.toLowerCase()
  if (w === 'pass') return 'pass'
  if (w === 'fail' || w === 'hardfail') return 'fail'
  if (w === 'softfail') return 'softfail'
  if (w === 'none' || w === 'neutral') return 'none'
  return 'other' // temperror, permerror, policy ...
}

// What the receiving server wrote down: the topmost Authentication-Results that mentions the check.
export function readAuth(authResults: string[] | undefined, receivedSpf: string[] | undefined): { spf: Verdict; dkim: Verdict; dmarc: Verdict; seen: boolean } {
  const out = { spf: 'none' as Verdict, dkim: 'none' as Verdict, dmarc: 'none' as Verdict, seen: false }
  const headers = (authResults ?? []).filter((h) => /\b(spf|dkim|dmarc)\s*=/i.test(h))
  const top = headers[0]
  if (top) {
    out.seen = true
    for (const k of ['spf', 'dmarc'] as const) out[k] = verdictOf(new RegExp(`\\b${k}\\s*=\\s*([a-z]+)`, 'i').exec(top)?.[1])
    const dk = [...top.matchAll(/\bdkim\s*=\s*([a-z]+)/gi)].map((m) => verdictOf(m[1]))
    out.dkim = dk.includes('pass') ? 'pass' : (dk.find((v) => v !== 'none') ?? 'none')
  }
  if (out.spf === 'none' && receivedSpf?.[0]) {
    const m = /^\s*([a-z]+)/i.exec(receivedSpf[0])
    if (m) {
      out.spf = verdictOf(m[1])
      out.seen = true
    }
  }
  return out
}

// ---- Links ----

const TEXT_LOOKS_LIKE_ADDRESS = /^(?:https?:\/\/)?((?:[a-z0-9¡-￿-]+\.)+[a-z¡-￿]{2,})(?::\d+)?(?:[/?#]\S*)?$/i

// The domain a link's words claim, when the words are an address ("www.paypal.com/login").
export function claimedHost(text: string): string | undefined {
  const t = text.replace(/\s+/g, ' ').trim().replace(/^[<(\[]|[>)\].,;:]+$/g, '')
  if (!t || t.length > 120 || t.includes(' ')) return undefined
  const m = TEXT_LOOKS_LIKE_ADDRESS.exec(t)
  return m ? asciiHost(m[1]) : undefined
}

// ---- Files ----

export function fileEndings(name: string): string[] {
  const clean = name.replace(/[\s ]+$/g, '')
  const parts = clean.split('.')
  return parts.length < 2 ? [] : parts.slice(1).map((p) => p.trim().toLowerCase())
}

// ---- The score ----

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n))
const lc = (s: string) => s.toLowerCase()

export function scoreMail(input: ScamInput): ScamResult {
  const signals: ScamSignal[] = []
  const add = (id: string, points: number, reason: string) => {
    if (!signals.some((s) => s.id === id)) signals.push({ id, points, reason })
  }
  const from = input.from?.[0]
  const fromDomain = from?.address.includes('@') ? addressDomain(from.address) : ''
  const fromReg = fromDomain ? registrableDomain(fromDomain) : null

  // 1. What the receiving server checked.
  const auth = readAuth(input.authResults, input.receivedSpf)
  if (auth.dmarc === 'fail') add('dmarc-fail', 30, 'The mail server found this email doesn’t really come from the domain it claims (it failed the sender check).')
  if (auth.spf === 'fail') add('spf-fail', 20, 'The sending computer isn’t one the sender’s domain allows (it failed the SPF check).')
  else if (auth.spf === 'softfail') add('spf-softfail', 10, 'The sending computer is not one the sender’s domain clearly allows.')
  if (auth.dkim === 'fail') add('dkim-fail', 15, 'The email’s digital signature didn’t check out, so it may have been changed or forged.')
  if (auth.seen && auth.spf === 'pass' && auth.dkim === 'pass' && auth.dmarc !== 'fail') add('auth-pass', -10, 'The mail server confirmed the sender’s identity.')
  else if (auth.seen && auth.dmarc === 'pass') add('auth-pass', -8, 'The mail server confirmed the sender’s identity.')
  if (input.hasMessageId === false) add('no-message-id', 3, 'The email has no message ID, which real mail programs always add.')

  // 2. Replies and bounces going somewhere else.
  const replyTo = input.replyTo?.find((a) => a.address.includes('@'))
  if (replyTo && fromReg) {
    const rd = registrableDomain(addressDomain(replyTo.address))
    if (rd && rd !== fromReg) add('reply-to', 15, `Replies would go to a different address (${replyTo.address}) than the one it came from (${from!.address}).`)
  }
  const rpMatch = input.returnPath ? /<?([^<>\s]+@[^<>\s]+)>?/.exec(input.returnPath) : undefined
  if (rpMatch && fromReg) {
    const rd = registrableDomain(addressDomain(rpMatch[1]))
    if (rd && rd !== fromReg) add('return-path', 5, 'Delivery errors would go to a different domain than the sender’s.')
  }

  // 3. Who the sender says they are.
  if (from) {
    const name = (from.name ?? '').trim()
    const emailInName = /[A-Z0-9._%+-]+@([A-Z0-9.-]+\.[A-Z]{2,})/i.exec(name)
    if (emailInName) {
      const nd = registrableDomain(emailInName[1])
      if (nd && fromReg && nd !== fromReg) add('name-address', 25, `The sender’s name shows ${emailInName[0]}, but the email really comes from ${from.address}.`)
    }
    if (name && fromReg) {
      const lowName = lc(name)
      for (const b of BRANDS) {
        if (AMBIGUOUS_BRANDS.has(b.keyword) || b.keyword.length < 4) continue
        const re = new RegExp(`(^|[^a-z0-9])${b.keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`, 'i')
        if (re.test(lowName) && !b.domains.some((d) => registrableDomain(d) === fromReg)) {
          add('name-brand', FREE_MAIL.has(fromReg) ? 30 : 18, `The sender’s name says ${b.name}, but the address is ${FREE_MAIL.has(fromReg) ? 'an ordinary ' + fromReg : fromReg}, not ${b.name}’s own.`)
          break
        }
      }
    }
    if (fromDomain) {
      const odd = oddWriting(fromDomain)
      if (odd === 'mixed') add('from-mixed', 30, `The sender’s address mixes alphabets to look like another name (${readableHost(fromDomain)}).`)
      else if (odd === 'punycode') add('from-punycode', 15, `The sender’s address uses unusual letters (${readableHost(fromDomain)}).`)
      const hit = brandLookalike(fromDomain)
      if (hit) {
        const pts = hit.kind === 'homoglyph' || hit.kind === 'subdomain' ? 40 : hit.kind === 'embedded' ? 30 : 25
        add('from-lookalike', pts, `The sender’s address (${readableHost(fromDomain)}) looks like ${hit.brand.name}’s but isn’t.`)
      }
    }
  }

  // 4. Links.
  const hosts = new Set<string>()
  for (const l of input.links ?? []) {
    let u: URL
    try {
      u = new URL(l.href.trim())
    } catch {
      continue
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') continue
    const host = u.hostname.replace(/^\[|\]$/g, '')
    const reg = registrableDomain(host)
    if (u.username || u.password) add('link-at', 25, 'A link hides its real destination with a name@ trick in the address.')
    if (isIpHost(host)) add('link-ip', 20, 'A link goes to a number address instead of a website name.')
    else if (reg && SHORTENERS.has(reg)) add('link-short', 8, 'A link is shortened, so you can’t see where it goes.')
    const claimed = claimedHost(l.text)
    if (claimed && reg) {
      const cr = registrableDomain(claimed)
      if (cr && cr !== reg) add('link-mismatch', 35, `A link says ${claimed.replace(/^www\./, '')} but really goes to ${host}.`)
    }
    if (reg) hosts.add(host)
  }
  for (const host of hosts) {
    const odd = oddWriting(host)
    if (odd === 'mixed') add('link-mixed', 25, `A link goes to an address that mixes alphabets (${readableHost(host)}).`)
    else if (odd === 'punycode') add('link-punycode', 12, `A link goes to an address with unusual letters (${readableHost(host)}).`)
    const hit = brandLookalike(host)
    if (hit && hit.kind !== 'close') add('link-lookalike', 30, `A link goes to ${readableHost(host)}, which looks like ${hit.brand.name}’s address but isn’t.`)
    else if (hit) add('link-lookalike-close', 18, `A link goes to ${readableHost(host)}, which is spelled almost like ${hit.brand.name}’s address.`)
  }

  // 5. Wording.
  const words = `${input.subject ?? ''}\n${(input.text ?? '').slice(0, 20_000)}`
  let wordPoints = 0
  const matched: string[] = []
  for (const g of PHRASE_GROUPS) {
    if (g.re.test(words)) {
      wordPoints += g.points
      matched.push(g.label)
    }
  }
  if (matched.length) add('wording', Math.min(wordPoints, 35), `${matched[0]}${matched.length > 1 ? `, and ${matched.length - 1} more pushy ${matched.length === 2 ? 'phrase' : 'phrases'}` : ''}.`)

  // 6. Attachments.
  for (const a of input.attachments ?? []) {
    const ends = fileEndings(a.name)
    const last = ends[ends.length - 1] ?? ''
    const before = ends[ends.length - 2] ?? ''
    if (/[‮‭]/.test(a.name)) add('att-rtl', 40, `The file name “${a.name.replace(/[‪-‮]/g, '')}” uses a hidden trick to disguise its real type.`)
    if (RISKY_EXTENSIONS.has(last)) {
      if (before && DOCUMENT_EXTENSIONS.has(before)) add('att-double', 40, `“${a.name}” looks like a ${before.toUpperCase()} file but is really a program (.${last}).`)
      else add('att-risky', 35, `“${a.name}” is a type of file that can run a program (.${last}).`)
    } else if (before && DOCUMENT_EXTENSIONS.has(before) && (PAGE_EXTENSIONS.has(last) || ARCHIVE_EXTENSIONS.has(last))) {
      add('att-double', 30, `“${a.name}” has two endings (.${before}.${last}), a trick to hide what it is.`)
    } else if (PAGE_EXTENSIONS.has(last)) add('att-page', 20, `“${a.name}” is a web page sent as a file, a common way to fake a sign-in form.`)
    else if (['docm', 'xlsm', 'pptm', 'dotm', 'xlam'].includes(last)) add('att-macro', 15, `“${a.name}” is an Office file that can run macros.`)
    else if (MACRO_EXTENSIONS.has(last)) add('att-old-office', 4, `“${a.name}” is an old Office format that can hide macros.`)
    else if (ARCHIVE_EXTENSIONS.has(last) && /pass(word|code)\s*(is|:)/i.test(words)) add('att-archive', 12, `“${a.name}” is a compressed file with a password in the email, a way to slip past virus checks.`)
  }

  // A look-alike sender can pass its own checks, so those don't count in its favour.
  if (signals.some((s) => /^(from-|name-)/.test(s.id))) for (let i = signals.length - 1; i >= 0; i--) if (signals[i].id === 'auth-pass') signals.splice(i, 1)

  // Add up: groups of the same kind can't add more than a ceiling each.
  const sum = (ids: (s: ScamSignal) => boolean, cap: number): number => clamp(signals.filter(ids).reduce((n, s) => n + Math.max(0, s.points), 0), 0, cap)
  const total =
    sum((s) => /^(dmarc|spf|dkim|no-message)/.test(s.id), 45) +
    sum((s) => /^(reply-to|return-path|name-|from-)/.test(s.id), 70) +
    sum((s) => /^link-/.test(s.id), 60) +
    sum((s) => s.id === 'wording', 35) +
    sum((s) => /^att-/.test(s.id), 50) +
    signals.filter((s) => s.points < 0).reduce((n, s) => n + s.points, 0)
  // Pushy wording on its own is common in honest mail; with a link or sender problem it is a stronger sign.
  const hasWording = signals.some((s) => s.id === 'wording')
  const hasOther = signals.some((s) => s.points >= 15 && s.id !== 'wording')
  const bonus = hasWording && hasOther ? 8 : 0
  const score = clamp(Math.round(total + bonus), 0, 100)
  const reasons = signals
    .filter((s) => s.points > 0)
    .sort((a, b) => b.points - a.points)
    .map((s) => s.reason)
  return { score, level: levelFor(score), reasons, signals }
}

// The short version for the message list: only what the list already knows (sender and subject).
export function scoreEnvelope(from: MailAddress[] | undefined, subject: string | undefined, attachmentNames: string[] = []): ScamResult {
  return scoreMail({ from, subject, attachments: attachmentNames.map((name) => ({ name })) })
}

export const levelWords: Record<ScamLevel, string> = {
  safe: 'Looks fine',
  caution: 'Be careful with this email',
  'likely scam': 'This looks like a scam'
}

// What travels to the window: the score, its level and the plain reasons.
export interface ScamSummary {
  score: number
  level: ScamLevel
  reasons: string[]
}

export const summarize = (r: ScamResult): ScamSummary => ({ score: r.score, level: r.level, reasons: r.reasons })
