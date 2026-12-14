// A usage policy for every local model or tool added to Evani.App: what it can really do, what it
// is not for (and what to use instead), its limits and its licence. Chris (2026-10-16): "a usage
// policy attached to every local model or tool … each local model used only for what it can really
// do." Docs: docs/local-tools.md. Research: .vibedeck/research/2026-10-16-a-usage-policy-…md.
//
// The shape borrows standard names: MCP ToolAnnotations (title, readOnlyHint, destructiveHint,
// idempotentHint, openWorldHint) and Hugging Face model cards (pipeline_tag, license, license_name,
// license_link). canDo, cannotDo (with useInstead), limits and source are Evani.App's own. The whole
// object goes into each offered tool's _meta under POLICY_META_KEY, the MCP spec's rule for custom
// fields. MCP says annotations are only hints, so Evani.App enforces the policy itself (decideUse).
//
// Enforcement is plain code with no model call: a keyword and phrase match.
//   allow  the job matches something under canDo
//   deny   the job (or, for rules marked `content`, what the output shows) matches cannotDo:
//          the plain reason and useInstead go back to the helper
//   ask    nothing matches, or there is no policy: Evani.App asks the user on its own card
// Each rule can carry Codex-style examples (match / not_match) that policyExampleProblems checks.
//
// Where it is kept: inside the model's entry in model-providers.json (src/shared/modelProviders.ts,
// src/shared/localGenerators.ts). A linked file (e.g. LTX's CAPABILITIES.md) is read once and
// copied in (policyFromMarkdown); "Refresh from file" in Settings reads it again. The file itself
// is never written.
//
// Pure: no Node, no Electron. The window, the main process and tests use it.

export const POLICY_META_KEY = 'app.evani/usagePolicy'

export interface PolicyExamples {
  match?: string[] // requests this rule must catch
  not_match?: string[] // requests it must leave alone
}

export interface PolicyCanDo {
  job: string // "Text to video, with matching sound"
  note?: string // "the main path; tested"
  match?: string[] // words or phrases that mean this job (default: from the job's text)
  examples?: PolicyExamples
  own?: boolean // written in Settings, not read from the linked file (kept on Refresh)
}

export interface PolicyCannotDo {
  reason: string // "Still images, logos, icons, textures, sprites"
  useInstead: string // "An image model or tool"
  match: string[] // words or phrases that mean this (default: from the reason's text)
  content?: boolean // also check what the output would show (the prompt), not only the job
  examples?: PolicyExamples
  own?: boolean
}

export interface PolicyLimits {
  concurrency?: number // jobs at once (1: one at a time)
  gpuHeavy?: boolean // uses the whole graphics card
  typicalRun?: string // "minutes to hours per clip"
  sizeRules?: string // "width and height divisible by 64; frames = 8 x K + 1"
  maxSeconds?: number // the longest output it can make in one go
  notes?: string[]
}

export interface UsagePolicy {
  title: string
  pipeline_tag?: string // Hugging Face task, e.g. "text-to-video"
  canDo: PolicyCanDo[]
  cannotDo: PolicyCannotDo[]
  limits: PolicyLimits
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
  license?: string // "other" for a custom licence (Hugging Face's convention)
  license_name?: string
  license_link?: string
  licenseNote?: string
  source?: string // the linked file it was read from
  sourceReadAt?: number
  updatedAt?: number
}

// ---- Cleaning (a hand-edited or damaged entry never brings in anything odd) ----

const MAX_TEXT = 400
const MAX_RULES = 40
const MAX_WORDS = 40
const MAX_EXAMPLES = 12

export const cleanText = (v: unknown, max = MAX_TEXT): string =>
  String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)

const cleanList = (v: unknown, max: number, len = 80): string[] => {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,\n]/) : []
  const out: string[] = []
  for (const x of raw) {
    const s = cleanText(x, len)
    if (s && !out.some((o) => o.toLowerCase() === s.toLowerCase())) out.push(s)
    if (out.length >= max) break
  }
  return out
}

const cleanExamples = (v: any): PolicyExamples | undefined => {
  if (!v || typeof v !== 'object') return undefined
  const match = cleanList(v.match, MAX_EXAMPLES, 200)
  const not = cleanList(v.not_match, MAX_EXAMPLES, 200)
  if (!match.length && !not.length) return undefined
  return {
    ...(match.length ? { match } : {}),
    ...(not.length ? { not_match: not } : {})
  }
}

const optBool = (v: unknown): boolean | undefined => (v === true ? true : v === false ? false : undefined)

// A link only when it is a web address.
const cleanLink = (v: unknown): string | undefined => {
  const s = cleanText(v, 300)
  return /^https?:\/\/\S+$/i.test(s) ? s : undefined
}

export function normalisePolicy(raw: any): UsagePolicy | null {
  if (!raw || typeof raw !== 'object') return null
  const canDo: PolicyCanDo[] = []
  for (const r of Array.isArray(raw.canDo) ? raw.canDo : []) {
    const job = cleanText(typeof r === 'string' ? r : r?.job)
    if (!job) continue
    const note = cleanText(r?.note)
    const match = cleanList(r?.match, MAX_WORDS)
    const examples = cleanExamples(r?.examples)
    canDo.push({
      job,
      ...(note ? { note } : {}),
      ...(match.length ? { match } : {}),
      ...(examples ? { examples } : {}),
      ...(r?.own === true ? { own: true } : {})
    })
    if (canDo.length >= MAX_RULES) break
  }
  const cannotDo: PolicyCannotDo[] = []
  for (const r of Array.isArray(raw.cannotDo) ? raw.cannotDo : []) {
    const reason = cleanText(r?.reason ?? r?.what)
    if (!reason) continue
    const useInstead = cleanText(r?.useInstead)
    const given = cleanList(r?.match, MAX_WORDS)
    const examples = cleanExamples(r?.examples)
    cannotDo.push({
      reason,
      useInstead,
      match: given.length ? given : deriveMatch(reason),
      ...(r?.content === true ? { content: true } : {}),
      ...(examples ? { examples } : {}),
      ...(r?.own === true ? { own: true } : {})
    })
    if (cannotDo.length >= MAX_RULES) break
  }
  const l = raw.limits && typeof raw.limits === 'object' ? raw.limits : {}
  const conc = Number(l.concurrency)
  const secs = Number(l.maxSeconds)
  const notes = cleanList(l.notes, 12, MAX_TEXT)
  const limits: PolicyLimits = {
    ...(Number.isInteger(conc) && conc >= 1 && conc <= 64 ? { concurrency: conc } : {}),
    ...(l.gpuHeavy === true ? { gpuHeavy: true } : {}),
    ...(cleanText(l.typicalRun, 120) ? { typicalRun: cleanText(l.typicalRun, 120) } : {}),
    ...(cleanText(l.sizeRules) ? { sizeRules: cleanText(l.sizeRules) } : {}),
    ...(Number.isFinite(secs) && secs > 0 && secs <= 36_000 ? { maxSeconds: Math.round(secs * 10) / 10 } : {}),
    ...(notes.length ? { notes } : {})
  }
  const title = cleanText(raw.title, 80) || 'Local tool'
  const out: UsagePolicy = { title, canDo, cannotDo, limits }
  const tag = cleanText(raw.pipeline_tag, 60)
  if (tag && /^[a-z0-9-]+$/.test(tag)) out.pipeline_tag = tag
  for (const k of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
    const b = optBool(raw[k])
    if (b !== undefined) out[k] = b
  }
  const lic = cleanText(raw.license, 60)
  if (lic) out.license = lic
  const licName = cleanText(raw.license_name, 120)
  if (licName) out.license_name = licName
  const link = cleanLink(raw.license_link)
  if (link) out.license_link = link
  const licNote = cleanText(raw.licenseNote)
  if (licNote) out.licenseNote = licNote
  const src = cleanText(raw.source, 500)
  if (src) out.source = src
  if (Number.isFinite(raw.sourceReadAt)) out.sourceReadAt = Number(raw.sourceReadAt)
  if (Number.isFinite(raw.updatedAt)) out.updatedAt = Number(raw.updatedAt)
  return out
}

// Why a policy can't be saved as it is (Settings' form and model_provider_add), or null.
export function policyProblem(p: UsagePolicy): string | null {
  if (!p.canDo.length) return 'Say at least one job it can do.'
  for (const r of p.cannotDo) {
    if (!r.useInstead) return `Say what to use instead of it for “${r.reason.slice(0, 60)}”.`
    if (!r.match.length) return `Give at least one word that means “${r.reason.slice(0, 60)}”.`
  }
  return null
}

// ---- Matching (plain code, no model call) ----

// A rough stem, so "logos" meets "logo" and "writing" meets "write".
export function stem(word: string): string {
  let w = word.toLowerCase().replace(/'s$/, '')
  if (w.length > 4 && w.endsWith('ies')) w = `${w.slice(0, -3)}y`
  else if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3)
  else if (w.length > 4 && /(ss|x|ch|sh)es$/.test(w)) w = w.slice(0, -2)
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1)
  else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2)
  if (w.length > 3 && w.endsWith('e')) w = w.slice(0, -1)
  // "planning" -> "plann" -> "plan", "rigging" -> "rigg" -> "rig"
  if (w.length > 3 && /([b-df-hj-np-tv-z])\1$/.test(w) && !/(ss|ll|ff|zz)$/.test(w)) w = w.slice(0, -1)
  return w
}

export const tokens = (text: string): string[] =>
  String(text ?? '')
    .toLowerCase()
    .replace(/[’‘`]/g, "'")
    .replace(/'s\b/g, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map(stem)

// The first of `phrases` found in `text` (whole words, in order), or null.
export function phraseHit(text: string, phrases: readonly string[]): string | null {
  const t = tokens(text)
  if (!t.length) return null
  for (const ph of phrases) {
    const p = tokens(ph)
    if (!p.length) continue
    for (let i = 0; i + p.length <= t.length; i++) {
      let all = true
      for (let j = 0; j < p.length; j++) if (t[i + j] !== p[j]) all = false
      if (all) return ph
    }
  }
  return null
}

const STOP = new Set(['a', 'an', 'the', 'it', 'its', 'this', 'that', 'any', 'some', 'one', 'with', 'of', 'in', 'on', 'for', 'to'])

// Words or phrases that mean a rule, taken from its text: "Still images, logos, icons" ->
// ["still images", "logos", "icons"]. Whatever is in brackets is left out.
export function deriveMatch(text: string): string[] {
  const head = String(text ?? '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[*`_]/g, '')
  const out: string[] = []
  for (const part of head.split(/,|;|\/|\bor\b|\band\b|:/i)) {
    const words = part.trim().toLowerCase().split(/\s+/).filter(Boolean)
    while (words.length && STOP.has(words[0])) words.shift()
    if (!words.length || words.length > 4) continue
    const ph = words
      .join(' ')
      .replace(/[^a-z0-9' -]/g, '')
      .trim()
    if (ph.length >= 2 && !out.includes(ph)) out.push(ph)
  }
  return out
}

export const canDoMatch = (r: PolicyCanDo): string[] => (r.match?.length ? r.match : deriveMatch(r.job))

export interface UseRequest {
  job: string // what the helper wants done ("a trailer shot of the castle")
  content?: string // what the output would show (a video's prompt): checked by `content` rules only
  seconds?: number // how long an output it asks for, when that applies
}

export type UseDecision =
  | { decision: 'allow'; reason: string; rule: number; hit: string }
  | {
      decision: 'deny'
      reason: string
      useInstead: string
      rule: number
      hit: string
    }
  | { decision: 'ask'; reason: string }

// allow, deny or ask. No model call: the same request always gets the same answer.
export function decideUse(policy: UsagePolicy | null | undefined, req: UseRequest): UseDecision {
  if (!policy)
    return {
      decision: 'ask',
      reason: 'It has no usage policy yet, so the user decides each use.'
    }
  const job = String(req.job ?? '')
  const content = String(req.content ?? '')
  for (let i = 0; i < policy.cannotDo.length; i++) {
    const r = policy.cannotDo[i]
    const hit = phraseHit(job, r.match) ?? (r.content ? phraseHit(content, r.match) : null)
    if (hit)
      return {
        decision: 'deny',
        reason: r.reason,
        useInstead: r.useInstead,
        rule: i,
        hit
      }
  }
  const max = policy.limits.maxSeconds
  if (max && Number.isFinite(req.seconds) && (req.seconds as number) > max) {
    const i = policy.cannotDo.findIndex((r) => phraseHit(r.reason, ['long', 'length', 'duration']))
    const r = i >= 0 ? policy.cannotDo[i] : null
    return {
      decision: 'deny',
      reason: `${r ? `${r.reason}. ` : ''}It makes at most about ${max} s in one go; this asks for ${Math.round(req.seconds as number)} s.`,
      useInstead: r?.useInstead || 'Several shorter pieces joined afterwards',
      rule: i,
      hit: `${Math.round(req.seconds as number)} s`
    }
  }
  for (let i = 0; i < policy.canDo.length; i++) {
    const hit = phraseHit(job, canDoMatch(policy.canDo[i]))
    if (hit) return { decision: 'allow', reason: policy.canDo[i].job, rule: i, hit }
  }
  return {
    decision: 'ask',
    reason: 'This job isn’t clearly one it can do, so the user decides.'
  }
}

// The rule's own examples, Codex-style: each `match` example must be caught by that rule, each
// `not_match` one must not be. Returns what failed, in plain words (empty: all good).
export function policyExampleProblems(p: UsagePolicy): string[] {
  const out: string[] = []
  p.canDo.forEach((r, i) => {
    for (const ex of r.examples?.match ?? []) {
      const d = decideUse(p, { job: ex, content: ex })
      if (d.decision !== 'allow' || d.rule !== i) out.push(`“${ex}” should count as “${r.job}”, but it got ${d.decision}${d.decision === 'deny' ? ` (${d.reason})` : ''}.`)
    }
    for (const ex of r.examples?.not_match ?? []) if (phraseHit(ex, canDoMatch(r))) out.push(`“${ex}” shouldn’t count as “${r.job}”, but it does.`)
  })
  p.cannotDo.forEach((r, i) => {
    for (const ex of r.examples?.match ?? []) {
      const d = decideUse(p, { job: ex, content: ex })
      if (d.decision !== 'deny' || d.rule !== i) out.push(`“${ex}” should be refused as “${r.reason}”, but it got ${d.decision}.`)
    }
    for (const ex of r.examples?.not_match ?? []) {
      const hit = phraseHit(ex, r.match)
      if (hit) out.push(`“${ex}” shouldn’t be refused as “${r.reason}”, but “${hit}” matches it.`)
    }
  })
  return out
}

// ---- Plain words ----

const sentence = (s: string): string => s.replace(/[.\s]+$/, '')
// A "use instead" that isn't a real replacement ("No: one clip takes minutes to hours", "Not installed: …",
// "Not allowed (…)") is shown as a plain note, not as "Use instead: No: …".
export function insteadParts(useInstead: string | undefined): { label: 'Use instead' | 'Note'; text: string } {
  const t = sentence(String(useInstead ?? '').trim())
  const no = /^no:\s*(.+)$/i.exec(t)
  if (no) return { label: 'Note', text: no[1][0].toUpperCase() + no[1].slice(1) }
  if (/^not (installed|allowed|possible|supported|available)\b/i.test(t)) return { label: 'Note', text: t }
  return { label: 'Use instead', text: t }
}

export function insteadLine(useInstead: string | undefined, fallback: string): string {
  const { label, text } = insteadParts(useInstead || fallback)
  return `${label}: ${text}.`
}

const lowerFirst = (s: string): string => (/^[A-Z][a-z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s)

export function limitsWords(l: PolicyLimits): string[] {
  return [
    l.concurrency === 1 ? 'one job at a time' : l.concurrency ? `up to ${l.concurrency} jobs at once` : '',
    l.gpuHeavy ? 'uses the whole graphics card' : '',
    l.typicalRun ? sentence(l.typicalRun) : '',
    l.maxSeconds ? `at most about ${l.maxSeconds} s per output` : '',
    l.sizeRules ? `size rules: ${sentence(l.sizeRules)}` : '',
    ...(l.notes ?? []).map(sentence)
  ].filter(Boolean)
}

export function licenceWords(p: UsagePolicy): string {
  const name = p.license_name || (p.license && p.license !== 'other' ? p.license : '')
  return [name, p.licenseNote ? sentence(p.licenseNote) : ''].filter(Boolean).join(': ')
}

// The whole policy in plain words: for tool descriptions, model_provider_list and Settings' copy.
export function renderPolicy(p: UsagePolicy | null | undefined): string {
  if (!p) return 'No usage policy yet: ask the user before each use.'
  const lines = [
    `Can do: ${p.canDo.map((r) => sentence(r.job)).join('; ') || 'nothing listed'}.`,
    p.cannotDo.length
      ? `Not for: ${p.cannotDo.map((r) => `${lowerFirst(sentence(r.reason))}${r.useInstead ? ` (${insteadParts(r.useInstead).label === 'Note' ? 'note' : 'instead'}: ${insteadParts(r.useInstead).text})` : ''}`).join('; ')}.`
      : '',
    limitsWords(p.limits).length ? `Limits: ${limitsWords(p.limits).join('; ')}.` : '',
    licenceWords(p) ? `Licence: ${licenceWords(p)}.` : ''
  ]
  return lines.filter(Boolean).join('\n')
}

// A short label for a rule ("Still images, logos, icons, textures, sprites" stays; long ones are cut at a comma).
export function shortLabel(text: string, max = 44): string {
  const s = sentence(
    String(text ?? '')
      .replace(/\([^)]*\)/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  )
  if (s.length <= max) return lowerFirst(s)
  const cut = s.slice(0, max)
  const at = Math.max(cut.lastIndexOf(','), cut.lastIndexOf(';'), cut.lastIndexOf(':'))
  const words = (at > 12 ? cut.slice(0, at) : cut.slice(0, cut.lastIndexOf(' ')) || cut).trim().split(' ')
  while (words.length > 1 && /^(a|an|the|of|or|and|in|on|to|with|for|from|across)$/i.test(words[words.length - 1])) words.pop()
  return lowerFirst(words.join(' '))
}

// One short line for a prompt (the worker brief): "Not for: a, b, c (refused with what to use instead)."
export function policyBriefLine(p: UsagePolicy | null | undefined): string {
  if (!p) return 'no usage policy yet, so each use needs the user’s OK'
  const can = p.canDo
    .slice(0, 3)
    .map((r) => shortLabel(r.job, 40))
    .join('; ')
  const not = p.cannotDo.map((r) => shortLabel(r.reason, 40)).join('; ')
  const lim = limitsWords(p.limits).slice(0, 2).join(', ')
  return [`for ${can}`, not ? `not for ${not}` : '', lim].filter(Boolean).join('. ')
}

// ---- Reading a linked file (CAPABILITIES.md and the like) ----

// What a known tool adds to its file's text: trigger words and examples for rows the file has
// (found by `test` on the row's text), and fields a file doesn't say (licence link, hints).
export interface PolicyExtras {
  title?: string
  pipeline_tag?: string
  canDo?: { test: RegExp; match?: string[]; examples?: PolicyExamples }[]
  cannotDo?: {
    test: RegExp
    match?: string[]
    content?: boolean
    examples?: PolicyExamples
  }[]
  limits?: PolicyLimits
  hints?: Pick<UsagePolicy, 'readOnlyHint' | 'destructiveHint' | 'idempotentHint' | 'openWorldHint'>
  license?: string
  license_link?: string
}

const md = (s: string): string =>
  s
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim()

type Section = 'can' | 'cannot' | 'limits' | 'licence' | 'other'
const sectionOf = (heading: string): Section => {
  const h = heading.toLowerCase().trim()
  if (/^(can do|good for|uses|direct use)\b/.test(h)) return 'can'
  if (/^(cannot do|can['’]?t do|not for|out[- ]of[- ]scope)/.test(h)) return 'cannot'
  if (/^(limits?|limitations?)\b/.test(h)) return 'limits'
  if (/^licen[cs]e/.test(h)) return 'licence'
  return 'other'
}

const sameText = (a: string, b: string) =>
  a
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim() ===
  b
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

// The policy a markdown file describes: "Can do" (a table's first column is the job, the rest its
// note; a "Good uses:" line too), "Cannot do" (a table: what, then what to use instead), "Limits"
// (bullets; one at a time, whole GPU, size rules and Licence are recognised) and "Licence".
// `previous` keeps the trigger words and examples of rows it already had, and rows written in
// Settings (own); `extras` fills in what a known tool's file doesn't say.
export function policyFromMarkdown(
  text: string,
  o: {
    title: string
    source?: string
    now?: number
    extras?: PolicyExtras
    previous?: UsagePolicy | null
  }
): UsagePolicy {
  const canDo: PolicyCanDo[] = []
  const cannotDo: PolicyCannotDo[] = []
  const limits: PolicyLimits = { ...(o.extras?.limits ?? {}) }
  const notes: string[] = []
  let licenceText = ''
  let section: Section = 'other'
  let tableRow = 0
  let bullet: string | null = null
  let goodUses: string | null = null

  const flushBullet = () => {
    if (bullet === null) return
    const b = md(bullet)
    bullet = null
    if (!b) return
    if (section === 'licence') licenceText ||= b
    if (section !== 'limits') return
    const lic = /^licen[cs]e:\s*(.+)$/i.exec(b)
    if (lic) return void (licenceText = lic[1])
    const size = /^size rules?:\s*(.+)$/i.exec(b)
    if (size) return void (limits.sizeRules = size[1].replace(/\.$/, ''))
    let used = false
    if (/\bone (clip|job|image|file|request)s? at a time\b|never .*in parallel/i.test(b)) {
      limits.concurrency = 1
      used = true
    }
    if (/\b(whole|entire|all of the) (gpu|graphics card)\b/i.test(b)) {
      limits.gpuHeavy = true
      used = true
    }
    if (!used) notes.push(b)
  }
  const flushGood = () => {
    if (goodUses === null) return
    const g = md(goodUses).replace(/\.$/, '')
    goodUses = null
    if (g)
      canDo.push({
        job: g.charAt(0).toUpperCase() + g.slice(1),
        note: 'Good uses'
      })
  }

  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trimEnd()
    const h = /^\s{0,3}#{1,6}\s+(.*)$/.exec(line)
    if (h) {
      flushBullet()
      flushGood()
      section = sectionOf(md(h[1]))
      tableRow = 0
      continue
    }
    if (/^\s*\|/.test(line)) {
      flushBullet()
      flushGood()
      const cells = line
        .trim()
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((c) => md(c))
      if (cells.every((c) => /^:?-{2,}:?$/.test(c) || !c)) continue
      tableRow++
      if (tableRow === 1) continue // the header
      if (section === 'can' && cells[0])
        canDo.push({
          job: cells[0],
          ...(cells.slice(1).filter(Boolean).length ? { note: cells.slice(1).filter(Boolean).join(' · ') } : {})
        })
      if (section === 'cannot' && cells[0])
        cannotDo.push({
          reason: cells[0],
          useInstead: cells[1] ?? '',
          match: []
        })
      continue
    }
    tableRow = 0
    if (!line.trim()) {
      flushBullet()
      flushGood()
      continue
    }
    const b = /^\s*[-*]\s+(.*)$/.exec(line)
    if (b) {
      flushBullet()
      flushGood()
      bullet = b[1]
      continue
    }
    if (bullet !== null && /^\s+/.test(raw)) {
      bullet += ` ${line.trim()}`
      continue
    }
    if (section === 'can') {
      const g = /^good (uses|for):\s*(.*)$/i.exec(line.trim())
      if (g) {
        goodUses = g[2]
        continue
      }
      if (goodUses !== null) {
        goodUses += ` ${line.trim()}`
        continue
      }
    }
    if (section === 'licence' && !licenceText) licenceText = md(line)
  }
  flushBullet()
  flushGood()

  // Trigger words: the previous copy's for the same row, else the known tool's, else from the text.
  const prev = o.previous ?? null
  const x = o.extras ?? {}
  for (const r of canDo) {
    const before = prev?.canDo.find((p) => sameText(p.job, r.job))
    const extra = x.canDo?.find((e) => e.test.test(r.job))
    const match = before?.match ?? extra?.match
    const examples = before?.examples ?? extra?.examples
    if (match?.length) r.match = match
    if (examples) r.examples = examples
  }
  for (const r of cannotDo) {
    const before = prev?.cannotDo.find((p) => sameText(p.reason, r.reason))
    const extra = x.cannotDo?.find((e) => e.test.test(r.reason))
    r.match = before?.match?.length ? before.match : extra?.match?.length ? extra.match : deriveMatch(r.reason)
    if (before ? before.content : extra?.content) r.content = true
    const examples = before?.examples ?? extra?.examples
    if (examples) r.examples = examples
  }
  // Rows written in Settings stay.
  for (const r of prev?.canDo ?? []) if (r.own && !canDo.some((c) => sameText(c.job, r.job))) canDo.push(r)
  for (const r of prev?.cannotDo ?? []) if (r.own && !cannotDo.some((c) => sameText(c.reason, r.reason))) cannotDo.push(r)

  if (notes.length) limits.notes = notes.slice(0, 12)
  const out: UsagePolicy = {
    title: x.title || o.title,
    ...(x.pipeline_tag ? { pipeline_tag: x.pipeline_tag } : {}),
    canDo,
    cannotDo,
    limits,
    ...(x.hints ?? {})
  }
  if (licenceText) {
    const firstStop = licenceText.search(/\.\s/)
    const name = (firstStop > 0 ? licenceText.slice(0, firstStop) : licenceText).replace(/\.$/, '').trim()
    const rest = firstStop > 0 ? licenceText.slice(firstStop + 1).trim() : ''
    out.license = x.license ?? 'other'
    out.license_name = name.slice(0, 120)
    if (rest) out.licenseNote = rest
  } else if (prev?.license_name) {
    out.license = prev.license
    out.license_name = prev.license_name
    if (prev.licenseNote) out.licenseNote = prev.licenseNote
  }
  if (x.license_link ?? prev?.license_link) out.license_link = (x.license_link ?? prev?.license_link) as string
  if (o.source) out.source = o.source
  if (o.now) {
    out.sourceReadAt = o.now
    out.updatedAt = o.now
  }
  return normalisePolicy(out) ?? out
}

// ---- model_provider_add's policy argument ----

// A policy given to a tool: an object in this shape, or plain lists ("can_do": [...], "not_for":
// [{"what", "use_instead"}]). Null: none given.
export function parsePolicyArg(raw: unknown, title: string, now: number): { ok: true; value: UsagePolicy | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null }
  if (typeof raw !== 'object' || Array.isArray(raw))
    return {
      ok: false,
      error: 'policy must be an object: { canDo: [{job}], cannotDo: [{reason, useInstead, match}], limits, license_name }.'
    }
  const r = raw as Record<string, any>
  const shaped = {
    ...r,
    title: r.title ?? title,
    canDo: r.canDo ?? r.can_do,
    cannotDo: (r.cannotDo ?? r.not_for ?? r.cannot_do ?? []).map((x: any) =>
      typeof x === 'string'
        ? { reason: x }
        : {
            ...x,
            reason: x?.reason ?? x?.what,
            useInstead: x?.useInstead ?? x?.use_instead
          }
    ),
    updatedAt: now
  }
  const p = normalisePolicy(shaped)
  if (!p) return { ok: false, error: 'That policy couldn’t be read.' }
  const why = policyProblem(p)
  if (why) return { ok: false, error: `The policy isn’t complete: ${why}` }
  return { ok: true, value: p }
}
