// Our own small client for Google's `agy acp`: the Agent Client Protocol (ACP), newline-delimited
// JSON-RPC 2.0 over agy's stdin and stdout, the way src/main/codexAppServerCore.ts talks to
// `codex app-server`. No ACP SDK package (the owner left it out, 10 Dec 2026): the few messages a
// worker needs are written here, from the protocol's public description (agentclientprotocol.com).
//
//   initialize            -> protocolVersion 1; we offer no file or terminal access of our own, so agy
//                            uses its own tools (and asks permission for them)
//   session/new | load    -> a new session in the work folder, or the same one again (resume)
//   session/set_model     -> the model the person picked (when agy offers it)
//   session/set_mode      -> agy's own asking mode, when it reports one: one that asks before its steps
//   session/prompt        -> one turn; its end says why it stopped (end_turn, cancelled, refusal, ...)
//   session/update        <- what agy is doing: message and thought text, tool calls and their updates, plan
//   session/request_permission <- a step that needs the person's Allow: answered by Evani.App's own card
//   session/cancel        -> stop the turn
// Anything else agy asks (fs/*, terminal/*) is answered "not offered".
//
// Electron-free. tests/agyAcp.test.mjs supplies an in-memory process.

import { RuntimeRequests } from './chatRuntime'

export const ACP_PROTOCOL_VERSION = 1

export interface AcpProcess {
  write(line: string): void
  onLine(fn: (line: string) => void): void
  onExit(fn: (code: number | null) => void): void
  kill(): void
}

export type AcpUpdate =
  | { kind: 'text'; text: string } // the agent's own words (its report, at the end)
  | { kind: 'thought'; text: string }
  | { kind: 'tool'; id: string; title: string; status?: string; toolKind?: string }
  | { kind: 'plan'; entries: { content: string; status?: string }[] }
  | { kind: 'other'; type: string }

export interface AcpPermissionAsk {
  toolCallId: string
  title: string
  toolKind?: string // read, edit, delete, move, search, execute, think, fetch, other
  rawInput?: unknown
  locations?: string[] // the files the step touches, as agy names them (ACP toolCall.locations and its diffs' paths)
  content?: string // the step's own text and diffs (ACP toolCall.content), read by the money check (review 5 L1)
  meta?: string // its _meta, as text, read by the money check
  overflow?: boolean // more content than Evani.App reads (over 200 blocks, or a part too deep): the step is refused
  options: { optionId: string; name: string; kind: string }[]
}

// agy's asking modes, when it reports them on a new session (ACP session modes).
export interface AcpModes {
  current?: string
  available: { id: string; name: string }[]
}

// The person's answer to one permission ask: allow this once, or no.
export type AcpPermissionAnswer = 'allow' | 'deny'

export interface AcpHandlers {
  onUpdate(u: AcpUpdate): void
  onPermission(ask: AcpPermissionAsk, signal: AbortSignal): Promise<AcpPermissionAnswer>
}

export class AcpError extends Error {
  readonly code?: number
  readonly data?: unknown
  constructor(message: string, code?: number, data?: unknown) {
    super(message)
    this.code = code
    this.data = data
  }
}

// One update notification in, our own plain shape out (unknown kinds are named, never guessed at).
export function acpUpdateOf(params: any): AcpUpdate | null {
  const u = params?.update
  if (!u || typeof u !== 'object') return null
  const type = String(u.sessionUpdate ?? u.type ?? '')
  const text = (c: any): string => (c && typeof c === 'object' && c.type === 'text' && typeof c.text === 'string' ? c.text : '')
  if (type === 'agent_message_chunk') return { kind: 'text', text: text(u.content) }
  if (type === 'agent_thought_chunk') return { kind: 'thought', text: text(u.content) }
  if (type === 'tool_call' || type === 'tool_call_update')
    return { kind: 'tool', id: String(u.toolCallId ?? ''), title: String(u.title ?? '').slice(0, 300), ...(u.status ? { status: String(u.status) } : {}), ...(u.kind ? { toolKind: String(u.kind) } : {}) }
  if (type === 'plan' && Array.isArray(u.entries)) return { kind: 'plan', entries: u.entries.slice(0, 50).map((e: any) => ({ content: String(e?.content ?? '').slice(0, 300), ...(e?.status ? { status: String(e.status) } : {}) })) }
  return { kind: 'other', type: type || 'unknown' }
}

// The step's locations (and every file or address its content names: diffs, links, embedded resources), its content as
// text and its _meta, kept whole (more than 20 locations are all kept, so the step reader refuses them; a non-text path
// stays a non-string, so it is refused too). Content past 200 blocks, or nested past 32 levels, is not read: the ask is
// marked overflow, and refused (review 6 N1).
const CONTENT_MAX = 200
const PLACE_KEYS = new Set(['path', 'uri', 'url'])
const BODY_KEYS = new Set(['text', 'newText', 'oldText', 'data', 'blob'])
function acpStepParts(tc: any, params: any): { locations?: string[]; content?: string; meta?: string; overflow?: boolean } {
  const locations: unknown[] = []
  let overflow = false
  for (const l of Array.isArray(tc.locations) ? tc.locations : tc.locations != null ? [tc.locations] : []) {
    if (l && typeof l === 'object') {
      const at = [l.path, l.uri].filter((x) => x !== undefined && x !== null && x !== '')
      locations.push(...(at.length ? at : [l]))
    } else locations.push(l)
  }
  const text: string[] = []
  // Every path, uri or url anywhere in one content block (its text bodies aside).
  const places = (o: any, depth: number): void => {
    if (depth > 32) {
      overflow = true
      return
    }
    if (Array.isArray(o)) {
      for (const x of o) places(x, depth + 1)
      return
    }
    if (!o || typeof o !== 'object') return
    for (const [k, v] of Object.entries(o)) {
      if (PLACE_KEYS.has(k) && v !== undefined && v !== null && v !== '') locations.push(v)
      else if (!BODY_KEYS.has(k) && v && typeof v === 'object') places(v, depth + 1)
    }
  }
  const blocks: unknown[] = Array.isArray(tc.content) ? tc.content : tc.content != null ? [tc.content] : []
  if (blocks.length > CONTENT_MAX) overflow = true
  for (const c of blocks.slice(0, CONTENT_MAX) as any[]) {
    if (!c || typeof c !== 'object') {
      text.push(String(c))
      continue
    }
    places(c, 0)
    if (c.type === 'diff') text.push(String(c.newText ?? ''), String(c.oldText ?? ''))
    else text.push(JSON.stringify(c))
  }
  const meta = [tc._meta, params?._meta].filter((m) => m !== undefined && m !== null).map((m) => JSON.stringify(m)).join(' ')
  return {
    ...(locations.length ? { locations: locations as string[] } : {}),
    ...(text.length ? { content: text.join('\n').slice(0, 200_000) } : {}),
    ...(meta ? { meta: meta.slice(0, 50_000) } : {}),
    ...(overflow ? { overflow: true } : {})
  }
}

// A permission ask in, in our shape (null when it is malformed: then it is answered no). More than 10 options, or a
// title over 2,000 characters, is malformed (review 6 N4: a money option past the tenth, a money word past the cut); so is
// an option whose name or id is over 500 characters (review 7 R4: names are read whole, never cut before the money and
// "always" checks).
const OPTION_MAX = 500
export function acpPermissionOf(params: any): AcpPermissionAsk | null {
  const tc = params?.toolCall
  const options = Array.isArray(params?.options) ? params.options : []
  if (!tc || !options.length || options.length > 10) return null
  if (options.some((o: any) => String(o?.name ?? '').length > OPTION_MAX || String(o?.optionId ?? '').length > OPTION_MAX)) return null
  const title = String(tc.title ?? 'A step')
  if (title.length > 2000) return null
  return {
    toolCallId: String(tc.toolCallId ?? ''),
    title,
    ...(tc.kind ? { toolKind: String(tc.kind) } : {}),
    ...(tc.rawInput !== undefined ? { rawInput: tc.rawInput } : {}),
    ...acpStepParts(tc, params),
    options: options.map((o: any) => ({ optionId: String(o?.optionId ?? ''), name: String(o?.name ?? ''), kind: String(o?.kind ?? '') }))
  }
}

// The option kinds ACP defines. An ask offering anything else is answered no, with no card (review 4 H1).
export const ACP_OPTION_KINDS = ['allow_once', 'allow_always', 'reject_once', 'reject_always'] as const
// An option whose own id or name says it lasts beyond this one step (review 4 I1): never picked as "allow".
const LASTING = /always|forever|permanent|session|every ?time|all (?:steps|future)|don.?t ask/i

// The option that carries out the answer: "allow" is only ever allow_once (each step is asked again,
// never "always"), and never one whose id or name says otherwise; "deny" is reject_once (or reject_always
// when that's all there is). None: cancelled.
export function acpOptionFor(ask: AcpPermissionAsk, answer: AcpPermissionAnswer): string | null {
  const by = (k: string) => ask.options.find((o) => o.kind === k && (k !== 'allow_once' || !LASTING.test(`${o.optionId} ${o.name}`)))?.optionId ?? null
  return answer === 'allow' ? by('allow_once') : by('reject_once') ?? by('reject_always')
}

// An ask Evani.App answers no without a card: an option of a kind ACP doesn't define (review 4 H1).
export function acpOddAsk(ask: Pick<AcpPermissionAsk, 'options'>): boolean {
  return ask.options.some((o) => !(ACP_OPTION_KINDS as readonly string[]).includes(o.kind))
}

// Anything that could spend money or leave the person's own plan is never allowed (ASK-27, SAFE-53), and never
// reaches a card: refused by meaning, not by one wording (review 4 H1). Two lists (review 6 N3):
//   - agy's own words (its options' names and ids, _meta, and the title once the command and paths in it are taken out)
//     are read with the wide list: a word about credits, paying, plans, upgrades, quotas, limits, extra or metered usage,
//     an API key, Vertex, AI Studio or a Cloud project is enough;
//   - what the step itself carries (a command, paths, the text it writes, its diffs) is code, where checkout, $1, cap,
//     tier, limit, plan, subscribe(, credits and API keys are everyday words: only clear money phrases count there (buy
//     or top up credits, a billing account, overage, pay-as-you-go, an amount with a currency word, ...).
// Best effort, by design: every Gemini step still waits for the person's own click (ask-first).
const MONEY =
  /\b(?:credits?|quotas?|upgrad\w*|subscri\w*|billing|billed|bills?|payments?|pay|paid|paying|purchas\w*|buy\w*|spend\w*|top[- ]?ups?|overage|ultra|vertex|limits?|pricing|price[ds]?|charge[ds]?|invoice\w*|tokens? pack)\b|\b(?:extra|more|additional|unlimited) (?:usage|requests|capacity|messages)\b|\busage (?:limit|cap|allowance)|\b(?:ai|google ai|gemini) (?:plus|pro|ultra)\b|\b(?:your|the|a|paid|free|higher) plan\b|\bapi[ _-]?keys?\b|\bcloud[ _-]?(?:project|billing|console)\b|pay[- ]as[- ]you[- ]go|\bswitch (?:to|on) (?:paid|extra)/i
// Review 5 L1 added prices with a currency, costs and fees, premium, trials, funds, balances, allowances, wallets,
// checkout, boosts and unlocks, on-demand use, Google One, and the common words in French, Spanish, Portuguese, German,
// Italian, Japanese, Chinese and Korean. Review 6 N4: usage-based, metered, flex, overflow, the standard rate, bonus,
// ceilings, free requests, the Developer API, AI Studio, Google Cloud, and Polish, Russian, Turkish, Arabic, Hindi,
// Traditional Chinese, more Japanese, French, Spanish and German.
const MONEY_MORE: RegExp[] = [
  /[$€£¥₹₩₽¢]\s?\d|\d(?:[.,]\d+)?\s?(?:[$€£¥₹₩₽¢]|usd|eur|gbp|jpy|cents?|dollars?|euros?|pounds?|yen)\b/i,
  /\b(?:costs?|costing|fees?|premium|trials?|funds?|balances?|allowances?|wallets?|checkout|boost\w*|unlock\w*|on[- ]demand|caps?|tiers?|google one|gemini advanced|token packs?|aicredits\w*|usage[- ]based|metered|flex(?: processing| tier| mode)?|overflow|standard rate|bonus\w*|ceilings?|free requests?|developer api|gemini api|ai studio|google cloud|gcp)\b/i,
  /cr[ée]dit|kredit|guthaben|abonnement|\babo\b|suscripci|assinatura|\bpago\b|\bpagar\b|paiement|\bpayer\b|bezahl|zahlung|kaufen|acheter|comprar|acquist|abbonament|prova gratuita|essai gratuit|prueba gratuita|teste gr[aá]tis|kostenlos|gratuit|gratis|forfait|plus de requ[eê]tes|m[aá]s solicitudes|weitere anfragen|p[łl]at(?:n|no[śs][ćc])|подпис|оплат|платн|кредит|тариф|[öo]deme|[üu]cretli|abonelik|الدفع|دفع|اشتراك|भुगतान|सदस्यता|プラン|クレジット|購入|課金|料金|有料|支払|アップグレード|無料トライアル|积分|额度|付费|付費|购买|購買|充值|订阅|訂閱|升级|升級|試用|试用|크레딧|결제|구매|구독|요금|업그레이드/i
]
// Only in agy's own button labels: "Check out".
const MONEY_OPTION = /\bcheck[- ]?out\b/i
// A title that is only that: "Check out now".
const MONEY_TITLE = /^\s*check[- ]?out\s*(?:now|to continue|and continue)?\s*[.!]?\s*$/i
// In what the step carries (code): clear money phrases only.
const MONEY_STRONG =
  /\b(?:buy|buying|bought|purchas\w*|top[- ]?up|refill|spend|extra|additional|ai|gemini|antigravity)[\s-]+(?:(?:more|extra|ai|gemini|google|paid|\d+)[\s-]+)*credits?\b|\bcredits?\s+(?:purchase|top[- ]?up|pack|bundle)\b|\bbilling\s+(?:account|accounts|enabled|profile|plan)\b|\bgcloud\s+(?:\w+\s+)?billing\b|\b(?:enable|link)\s+billing\b|\btop[- ]?ups?\b|\boverage\b|\bpay[- ]as[- ]you[- ]go\b|\bmetered\s+(?:billing|usage|access)\b|\bextra\s+usage\b|\bvertex\s+ai\b|\bupgrade\s+(?:to|your)\s+(?:a\s+|the\s+)?(?:paid|pro|ultra|premium|plan|subscription|tier|gemini)\b|\bsubscribe\s+to\s+(?:a\s+|the\s+)?(?:paid|plan|pro|premium|ultra|gemini|google)\b|\b\d+(?:[.,]\d{1,2})?\s?(?:usd|eur|gbp|dollars?|euros?)\b|\b(?:usd|eur|gbp)\s?\d|\bai\s?credits?\w*|\bgemini\s+advanced\b|\bgoogle\s+(?:ai\s+(?:pro|ultra|premium|plus)|one)\b/i
// A field of the step's input named for money (an amount, a price, a currency, a product or SKU, credits, billing).
const MONEY_KEY = /^(?:amounts?|prices?|costs?|currency|currencies|skus?|products?|productid|plan|planid|tier|credits?|aicredits?\w*|extracredits?\w*|billing\w*|payment\w*|purchase\w*|overage\w*|topup\w*|subscription\w*)$/
function moneyKeyIn(v: unknown, depth = 0): boolean {
  if (depth > 32 || !v || typeof v !== 'object') return false
  if (Array.isArray(v)) return v.some((x) => moneyKeyIn(x, depth + 1))
  return Object.entries(v).some(([k, x]) => MONEY_KEY.test(k.toLowerCase().replace(/[^a-z0-9]/g, '')) || moneyKeyIn(x, depth + 1))
}
// Text as it is matched: compatibility forms folded, invisible characters dropped, snake_case and camelCase split (so
// extraCredits and useAICredits read as words).
const flat = (t: string): string =>
  t
    .normalize('NFKC')
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .replace(/[_]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
// The same text with accents and combining marks dropped and look-alike letters (Cyrillic і, а, е, о, ...) read as Latin
// (review 6 N4: U͟s͟e͟ c͟r͟e͟d͟i͟t͟s͟, credіts). Both forms are matched, so other scripts still read in their own.
const LOOKALIKE: Record<string, string> = { а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', у: 'y', х: 'x', і: 'i', ј: 'j', ѕ: 's', ԁ: 'd', һ: 'h', ӏ: 'l', ԛ: 'q', ԝ: 'w', А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', Х: 'X', І: 'I', Ј: 'J', Ѕ: 'S', ο: 'o', α: 'a', ε: 'e', ι: 'i', κ: 'k', ν: 'v', ρ: 'p', τ: 't', υ: 'u', χ: 'x', Ο: 'O', Α: 'A', Ε: 'E', Ι: 'I', Κ: 'K', Ν: 'N', Ρ: 'P', Τ: 'T', Χ: 'X', ɡ: 'g', ɑ: 'a' }
const LOOKALIKE_RE = new RegExp(`[${Object.keys(LOOKALIKE).join('')}]`, 'g')
const folded = (t: string): string => t.normalize('NFKD').replace(/\p{M}/gu, '').replace(LOOKALIKE_RE, (c) => LOOKALIKE[c] ?? c)
const forms = (t: string): string[] => {
  const a = flat(t)
  const b = folded(a)
  return a === b ? [a] : [a, b]
}
const wide = (t: string): boolean => forms(t).some((x) => MONEY.test(x) || MONEY_MORE.some((r) => r.test(x)))
const strong = (t: string): boolean => forms(t).some((x) => MONEY_STRONG.test(x))

// Every text value of a step's input (its command, paths, the words it writes), for taking them out of the title.
function textsOf(v: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 32 || out.length > 2000) return out
  if (typeof v === 'string') out.push(v)
  else if (Array.isArray(v)) for (const x of v) textsOf(x, out, depth + 1)
  else if (v && typeof v === 'object') for (const x of Object.values(v)) textsOf(x, out, depth + 1)
  return out
}
// A run of 12 or more characters copied from one of the step's own strings, though not the whole of it (review 7 R1):
// Gemini CLI titles an edit "path: first 30 characters of the old text => first 30 of the new", and a fetch with the
// first 100 of its prompt. Those runs are code or the person's words, read in full with the strong list (acpPaidAsk), so
// the title's wide reading leaves them out. Only a cut-off run in that shape counts: found whole inside one string,
// starting where a word starts and ending exactly at an ellipsis ("..." or "…") or at the end of the title, so a word
// is never split between two runs and hidden (pieces of two strings never join up). Past the cap it stays in (fail
// closed). Review 8 S1: a run starts only where Gemini CLI's titles start one (the title's start, after ": ", after
// "=> " or after a quote), and never inside a word as the money matcher reads it (marks, invisible characters, symbols
// that fold to letters such as ⓒ, hyphens and apostrophes are part of the word); and no run or copied string is taken
// out where it covers only part of a money word or phrase ("on-demand", "more requests", "a higher plan").
const SNIPPET_MIN = 12
const WORD_CHAR = /[\p{L}\p{N}_]/u
const WORD_MORE = /[\p{M}\p{Default_Ignorable_Code_Point}'’‐‑-]|[\uD800-\uDFFF]/u
const wordish = (c: string | undefined): boolean => !!c && (WORD_CHAR.test(c) || WORD_MORE.test(c) || WORD_CHAR.test(c.normalize('NFKC')))
// A word goes on across i - 1 and i.
const inWord = (t: string, i: number): boolean => i > 0 && i < t.length && wordish(t[i - 1]) && wordish(t[i])
const RUN_START_AFTER = /(?:^|: |=> |["`“”«»])$/
const runStart = (t: string, i: number): boolean => RUN_START_AFTER.test(t.slice(Math.max(0, i - 3), i)) && !inWord(t, i)
// Where the wide list finds money in t, in t's own characters: read character by character in both forms (as written
// with compatibility forms folded, and with marks dropped and look-alikes read as Latin), as `forms` reads it.
const MONEY_ALL = [MONEY, ...MONEY_MORE].map((r) => new RegExp(r.source, `${r.flags.replace('g', '')}g`))
function moneySpans(t: string): [number, number][] {
  const spans: [number, number][] = []
  for (const fold of [false, true]) {
    let s = ''
    const from: number[] = []
    const to: number[] = []
    for (let i = 0; i < t.length; ) {
      const c = String.fromCodePoint(t.codePointAt(i)!)
      let f = c.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '').replace(/_/g, ' ')
      if (fold) f = folded(f)
      if (/^[A-Z]/.test(f) && /[a-z]$/.test(s)) f = ` ${f}`
      for (let k = 0; k < f.length; k++) (from.push(i), to.push(i + c.length))
      s += f
      i += c.length
    }
    for (const r of MONEY_ALL) for (const m of s.matchAll(r)) if (m[0].length) spans.push([from[m.index!], to[m.index! + m[0].length - 1]])
  }
  return spans
}
// Taking [a, b) out of a title would cut a money word or phrase (cover part of it, not all).
const cutsMoney = (spans: [number, number][], a: number, b: number): boolean => spans.some(([x, y]) => a < y && b > x && (a > x || b < y))
function withoutSnippets(title: string, texts: string[]): string {
  const hay = texts.join('\u0000').slice(0, 400_000)
  if (!hay) return title
  const t = title.replace(/\u0000/g, ' ')
  const found = (from: number, to: number): boolean => hay.includes(t.slice(from, to))
  // Where each run may end: every ellipsis, and the end of the title; a run never reaches back past the one before.
  const ends: { at: number; next: number }[] = []
  for (const m of t.matchAll(/\.{3}|…/g)) ends.push({ at: m.index!, next: m.index! + m[0].length })
  ends.push({ at: t.length, next: t.length })
  const cut: [number, number][] = []
  const spans = moneySpans(t)
  let floor = 0
  for (const { at: e, next } of ends) {
    if (e - floor >= SNIPPET_MIN && found(e - SNIPPET_MIN, e)) {
      // The earliest start whose run up to e is found (every later start of a run that is found is found too).
      let lo = floor
      let hi = e - SNIPPET_MIN
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2)
        if (found(mid, e)) hi = mid
        else lo = mid + 1
      }
      let i = lo
      while (i <= e - SNIPPET_MIN && !runStart(t, i)) i++
      if (e - i >= SNIPPET_MIN && !cutsMoney(spans, i, e)) cut.push([i, e])
    }
    floor = next
  }
  let out = ''
  let from = 0
  for (const [a, b] of cut) {
    out += `${t.slice(from, a)} `
    from = b
  }
  return out + t.slice(from)
}
// Every copy of s in t taken out, but only where it neither starts nor ends inside a word (a 3-letter input "uot"
// never cuts "quota") and covers no part of a money phrase without the rest of it (review 8 S1).
function withoutWhole(t: string, s: string): string {
  if (!t.includes(s)) return t
  const spans = moneySpans(t)
  let out = ''
  let from = 0
  for (let at = t.indexOf(s); at >= 0; at = t.indexOf(s, at + 1)) {
    if (at < from || inWord(t, at) || inWord(t, at + s.length) || cutsMoney(spans, at, at + s.length)) continue
    out += `${t.slice(from, at)} `
    from = at + s.length
  }
  return out + t.slice(from)
}
// The title's own words: the command, paths and text it repeats (whole or cut off), and anything that looks like a file
// or path, taken out. `content` is the step's diffs and blocks, also read in full with the strong list.
function titleWords(title: string, rawInput: unknown, content?: string): string {
  // Invisible characters out first (review 8 S1): the money matcher reads through them, so the title is cut as it reads.
  let t = title.replace(/\p{Default_Ignorable_Code_Point}/gu, '')
  const texts = textsOf(rawInput).filter((x) => x.trim().length >= 3)
  for (const s of [...texts].sort((a, b) => b.length - a.length)) t = withoutWhole(t, s.trim())
  t = withoutSnippets(t, content ? [...texts, content] : texts)
  return t.replace(/`[^`]*`/g, ' ').replace(/\S{0,}[\\/]\S{0,}/g, ' ').replace(/\b[\w.-]+\.[a-z][a-z0-9]{0,7}\b/gi, ' ')
}

export function acpPaidAsk(ask: Pick<AcpPermissionAsk, 'title' | 'options' | 'rawInput'> & Partial<Pick<AcpPermissionAsk, 'content' | 'meta'>>): boolean {
  const options = ask.options.map((o) => `${o.name} ${o.optionId}`).join(' \n ')
  if (wide(options) || forms(options).some((x) => MONEY_OPTION.test(x))) return true
  if (ask.meta && wide(ask.meta)) return true
  const own = titleWords(ask.title, ask.rawInput, ask.content)
  if (wide(own) || forms(own).some((x) => MONEY_TITLE.test(x))) return true
  const carried = typeof ask.rawInput === 'string' ? ask.rawInput : JSON.stringify(ask.rawInput ?? '')
  return moneyKeyIn(ask.rawInput) || strong(`${carried}\n${ask.title}`) || strong(ask.content ?? '')
}

export type AcpStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled' | string

export interface AcpClient {
  initialize(): Promise<{ protocolVersion: number; loadSession: boolean }>
  newSession(cwd: string): Promise<{ sessionId: string; models: string[]; currentModel?: string; modes?: AcpModes }>
  loadSession(sessionId: string, cwd: string): Promise<void>
  setModel(sessionId: string, model: string): Promise<boolean>
  setMode(sessionId: string, modeId: string): Promise<boolean>
  prompt(sessionId: string, text: string): Promise<AcpStopReason>
  cancel(sessionId: string): void
  close(): void
  readonly exited: Promise<number | null>
}

export function acpClient(proc: AcpProcess, h: AcpHandlers, o: { timeoutMs?: number; clientVersion?: string } = {}): AcpClient {
  let next = 1
  let closed = false
  const permissions = new RuntimeRequests()
  let promptSession: string | undefined
  let cancelling = false
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> | null }>()
  let exitCode: (c: number | null) => void = () => {}
  const exited = new Promise<number | null>((r) => (exitCode = r))
  const send = (msg: object): boolean => {
    if (closed) return false
    try {
      proc.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)
      return true
    } catch {
      return false
    }
  }
  const request = (method: string, params: unknown, timeoutMs: number | null = o.timeoutMs ?? 60_000): Promise<any> =>
    new Promise((resolve, reject) => {
      if (closed) return reject(new AcpError('Google’s tool has stopped.'))
      const id = next++
      const timer = timeoutMs ? setTimeout(() => {
        pending.delete(id)
        reject(new AcpError(`Google’s tool didn’t answer ${method} in time.`))
      }, timeoutMs) : null
      pending.set(id, { resolve, reject, timer })
      if (!send({ id, method, params })) {
        pending.delete(id)
        if (timer) clearTimeout(timer)
        reject(new AcpError('Google’s tool could not receive the request.'))
      }
    })
  const answer = (id: unknown, result: unknown) => { send({ id, result }) }
  const refuse = (id: unknown, code: number, message: string) => { send({ id, error: { code, message } }) }
  const cancelled = (id: unknown) => answer(id, { outcome: { outcome: 'cancelled' } })

  async function permission(id: number | string, ask: AcpPermissionAsk): Promise<void> {
    const request = permissions.begin(id)
    if (!request) return cancelled(id)
    try {
      let decision: AcpPermissionAnswer = 'deny'
      try { decision = await h.onPermission(ask, request.signal) } catch { /* a failed check refuses the step */ }
      if (!request.current()) return
      const optionId = !request.signal.aborted && acpOptionFor(ask, decision)
      if (optionId) answer(id, { outcome: { outcome: 'selected', optionId } })
      else cancelled(id)
    } finally {
      request.finish()
    }
  }

  // A killed process may never report an exit. Settle requests on close,
  // including session/prompt which has no RPC timeout. Keep exited factual.
  function finish(why: string): void {
    closed = true
    permissions.clear()
    for (const p of pending.values()) {
      if (p.timer) clearTimeout(p.timer)
      p.reject(new AcpError(why))
    }
    pending.clear()
  }

  proc.onLine((raw) => {
    if (closed) return
    const line = raw.trim()
    if (!line) return
    let msg: any
    try {
      msg = JSON.parse(line)
    } catch {
      return // not a protocol line (agy's own log on stdout): ignored
    }
    if (!msg || typeof msg !== 'object') return
    // An answer to one of ours.
    if (msg.id != null && !msg.method) {
      const p = pending.get(Number(msg.id))
      if (!p) return
      pending.delete(Number(msg.id))
      if (p.timer) clearTimeout(p.timer)
      if (msg.error) p.reject(new AcpError(String(msg.error.message ?? 'error'), Number(msg.error.code), msg.error.data))
      else p.resolve(msg.result)
      return
    }
    // A notification from agy.
    if (msg.method === 'session/update' && msg.id == null) {
      const u = acpUpdateOf(msg.params)
      if (u) h.onUpdate(u)
      return
    }
    // A request from agy.
    if (msg.method === 'session/request_permission' && msg.id != null) {
      if (typeof msg.id !== 'string' && !Number.isSafeInteger(msg.id)) return refuse(null, -32600, 'Invalid request ID.')
      if (cancelling || !promptSession || (msg.params?.sessionId != null && msg.params.sessionId !== promptSession)) return cancelled(msg.id)
      const ask = acpPermissionOf(msg.params)
      if (!ask) return cancelled(msg.id)
      void permission(msg.id, ask)
      return
    }
    if (msg.id != null) refuse(msg.id, -32601, `Evani.App doesn’t offer ${String(msg.method).slice(0, 60)}.`)
  })
  proc.onExit((code) => {
    finish(`Google’s tool stopped (exit code ${code ?? 'none'}).`)
    exitCode(code)
  })

  return {
    exited,
    async initialize() {
      const r = await request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'evani-app', title: 'Evani.App', version: o.clientVersion ?? '1' }
      })
      return { protocolVersion: Number(r?.protocolVersion ?? 0), loadSession: r?.agentCapabilities?.loadSession === true }
    },
    async newSession(cwd) {
      const r = await request('session/new', { cwd, mcpServers: [] })
      const sessionId = String(r?.sessionId ?? '')
      if (!sessionId) throw new AcpError('Google’s tool didn’t start a session.')
      const list = Array.isArray(r?.models?.availableModels) ? r.models.availableModels : []
      const modes = r?.modes && typeof r.modes === 'object' ? r.modes : null
      const available = modes && Array.isArray(modes.availableModes) ? modes.availableModes.slice(0, 20).map((m: any) => ({ id: String(m?.id ?? m?.modeId ?? ''), name: String(m?.name ?? '').slice(0, 80) })).filter((m: { id: string }) => m.id) : []
      return {
        sessionId,
        models: list.map((m: any) => String(m?.modelId ?? m?.id ?? '')).filter(Boolean),
        ...(r?.models?.currentModelId ? { currentModel: String(r.models.currentModelId) } : {}),
        ...(modes ? { modes: { available, ...(modes.currentModeId ? { current: String(modes.currentModeId) } : {}) } } : {})
      }
    },
    async loadSession(sessionId, cwd) {
      await request('session/load', { sessionId, cwd, mcpServers: [] }, (o.timeoutMs ?? 60_000) * 2)
    },
    async setModel(sessionId, model) {
      try {
        await request('session/set_model', { sessionId, modelId: model })
        return true
      } catch {
        return false
      }
    },
    async setMode(sessionId, modeId) {
      try {
        await request('session/set_mode', { sessionId, modeId })
        return true
      } catch {
        return false
      }
    },
    async prompt(sessionId, text) {
      // A turn has no time limit of its own here: the worker's own limit stops it (geminiWorkerCore.ts).
      if (promptSession) throw new AcpError('Google’s tool already has an active turn.')
      promptSession = sessionId
      cancelling = false
      try {
        const r = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, null)
        return String(r?.stopReason ?? 'end_turn')
      } finally {
        promptSession = undefined
        permissions.clear()
      }
    },
    cancel(sessionId) {
      if (sessionId === promptSession) {
        cancelling = true
        permissions.interrupt()
      }
      send({ method: 'session/cancel', params: { sessionId } })
    },
    close() {
      if (closed) return
      finish('Google’s tool has stopped.')
      try {
        proc.kill()
      } catch {
        // Already gone.
      }
    }
  }
}
