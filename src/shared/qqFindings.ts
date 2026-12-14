// Visual review findings in two parts (QQ-18), and the logic under the review dialog that shows them one at a time (QQ-19).
// The owner's words and the rules: the Evani Bible, QQ-18 and QQ-19 (src/shared/bible/stages.ts).
//
// - The human-review part (QQFindingHuman): a short title, one or two plain sentences, what should change, a group, the
//   picture pair (expected and current result) and an area to outline. Never coordinates, sums, file names or jargon
//   (ASK-03): the reviewer is told so (src/shared/bible/stages.ts QQ_VISUAL_TWO_PARTS_RULE) and qqPlainText takes out what
//   can be taken out. The default view is built from this part only.
// - The agent-evidence part (QQFindingAgent): everything else. Shown only under "Technical evidence", and the only thing
//   the building helper gets for a change the owner approved (qqDecisionBatch).
//
// Pure and Electron-free, no zod (the reviewer's reply is read with zod in src/shared/qqFindingsSchema.ts). The card's saved
// view of a review: src/shared/qqReviewDetail.ts. Reviews saved before this change are read by qqFindingView.

// ---- Severity: Critical, Minor, Informational (replacing "Big problem", "Smaller problem", "Polish") ----

export type QQLevel = 'critical' | 'minor' | 'informational'
export const QQ_LEVELS: readonly QQLevel[] = ['critical', 'minor', 'informational']
export const QQ_LEVEL_WORDS: Record<QQLevel, string> = { critical: 'Critical', minor: 'Minor', informational: 'Informational' }
const LEVEL_RANK: Record<QQLevel, number> = { critical: 0, minor: 1, informational: 2 }

// The loop keeps its own words for severity (visual: high, medium, low; an issue: blocker, major, minor). Maps to the
// owner's three. Careful: an issue's "minor" is its lowest (informational), not the new Minor.
export function qqLevelOf(severity: unknown): QQLevel {
  const s = String(severity ?? '').trim().toLowerCase()
  if (s === 'critical' || s === 'high') return 'critical'
  if (s === 'minor' || s === 'medium') return 'minor'
  return 'informational'
}
export const qqIssueLevel = (severity: unknown): QQLevel => (severity === 'blocker' ? 'critical' : severity === 'major' ? 'minor' : 'informational')
// A card saved before this change kept the words it showed: "Big problem", "Smaller problem", "Polish" (visual) or
// "Blocker", "Major", "Minor" (code).
export function qqSavedLevel(words: unknown): QQLevel {
  const s = String(words ?? '').trim().toLowerCase()
  if (s === 'big problem' || s === 'blocker' || s === 'critical') return 'critical'
  if (s === 'smaller problem' || s === 'major') return 'minor'
  return 'informational'
}
export const qqVisualSeverityOf = (l: QQLevel): 'high' | 'medium' | 'low' => (l === 'critical' ? 'high' : l === 'minor' ? 'medium' : 'low')

// ---- The two parts ----

export interface QQOutline { x: number; y: number; w: number; h: number } // fractions (0 to 1) of the current picture
export interface QQPictureNo { n: number; last?: true } // "Picture 3" of this look, or "Last round's picture 2"
export interface QQPictureFile { file: string; label: string; role?: 'ours' | 'reference' }

export interface QQFindingHuman {
  title: string // a few plain words
  explanation: string // one or two plain sentences: what differs and why it matters
  change?: string // one plain sentence: what should change
  group?: string // a short key that related findings share ("camera")
  groupName?: string // its plain name ("Camera and framing")
  // As the reviewer named them (picture numbers of its look), until Evani.App puts them to files (qqResolveFindingPictures).
  expectedPicture?: QQPictureNo
  currentPicture?: QQPictureNo
  expected?: QQPictureFile
  current?: QQPictureFile
  outline?: QQOutline // where on the current picture
  derived?: true // the reviewer gave no human part: made from its evidence (an older reviewer, or one that left it out)
}

export interface QQFindingAgent {
  id: string
  where: string // the picture and the place on it, coordinates welcome
  observed: string // the full observation
  expected: string // what it should look like
  measured?: string // the numbers and visible details it rests on, and how sure it is
  reasoning?: string // calculations and reasoning
  correction?: string // detailed correction instructions
  verify?: string // how to check the fix in the same view
}

// ---- Plain words for the human part ----

const PLAIN_LIMITS = { title: 60, explanation: 320, change: 220, groupName: 40 } as const
const squash = (t: unknown): string => String(t ?? '').replace(/\s+/g, ' ').trim()
export function qqCut(text: unknown, max: number): string {
  const t = squash(text)
  if (t.length <= max) return t
  const cut = t.slice(0, max - 1)
  const at = cut.lastIndexOf(' ')
  return `${(at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:.–—-]+$/, '')}…`
}

// What makes words technical for the owner's view: pixel coordinates, sums, file names and paths.
const COORD = /\b[xyz]\s*[≈=~:]\s*-?\d+(?:\.\d+)?(?:\s*[–—-]\s*-?\d+(?:\.\d+)?)?/gi
const PIXELS = /-?\d+(?:\.\d+)?\s*(?:px|pixels?)\b/gi
const FILE = /(?:[A-Za-z]:[\\/]|\.{0,2}\/)?(?:[\w.-]+[\\/])*[\w.-]+\.(?:png|jpe?g|webp|gif|bmp|json|tsx?|m?js|glsl|wgsl|hlsl|html?|css|glb|gltf|blend|exr|hdr)\b/gi
const PATH = /(?:[A-Za-z]:[\\/]|\/)(?:[\w .-]+[\\/])+[\w .-]*/g
const SUM = /\b\d+(?:\.\d+)?\s*[−\-+×*/÷–]\s*\d+(?:\.\d+)?\s*(?:=|≈|gives|makes)\s*≈?\s*\d+(?:\.\d+)?/g
const APPROX = /(?<![xyz]\s*)≈\s*-?\d+(?:\.\d+)?/gi // "≈485" (not a coordinate's "x≈485")
const NUMBERED_ASIDE = /\s*\([^()]*\d[^()]*\)/g // "(a narrow strip at x≈1280–1300)", "(pitch 0.9° down, fov_y 36°)"
const MARKS: [RegExp, string][] = [[COORD, 'coordinates'], [PIXELS, 'pixel sizes'], [SUM, 'calculations'], [APPROX, 'calculations'], [FILE, 'file names'], [PATH, 'file names']]

// The technical bits still in a text (for checks and tests; an empty list: plain).
export function qqPlainProblems(text: string): string[] {
  return [...new Set(MARKS.filter(([re]) => new RegExp(re.source, re.flags.replace('g', '')).test(text)).map(([, what]) => what))]
}

const strip = (t: string): string =>
  MARKS.reduce((x, [re]) => x.replace(re, ''), t)
    .replace(/\(\s*\)/g, '')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/([,;:])(?=[.!?])/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
// Sentences end at . ! or ? before a space or the end (so "a.png" or "0.9" never ends one).
const sentencesOf = (t: string): string[] => t.split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean)

// The human part's words with what can be taken out taken out. Asides in brackets that hold numbers go; with `sentences`
// (a limit on how many), a sentence that is technical (coordinates, pixel sizes, a sum, a file name) is left out while a
// plain one remains, and only then are the technical bits taken out of what is left. Cut on a word to `max`.
export function qqPlainText(text: unknown, max: number, sentences = 0): string {
  const t = squash(text).replace(NUMBERED_ASIDE, '')
  if (!sentences) return qqCut(strip(t), max)
  const all = sentencesOf(t)
  const plain = all.filter((x) => !qqPlainProblems(x).length)
  const kept = (plain.length ? plain : all.map(strip).filter((x) => /[a-z]/i.test(x))).slice(0, sentences)
  return qqCut(strip(kept.join(' ')), max)
}

export const qqGroupKey = (raw: unknown): string =>
  squash(raw).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)

const capital = (t: string): string => (t ? t[0].toUpperCase() + t.slice(1) : t)

// A plain group name for a key without one ("camera-framing" -> "Camera framing").
export const qqGroupName = (key: string, name?: unknown): string => qqPlainText(name, PLAIN_LIMITS.groupName) || capital(key.replace(/-/g, ' '))

// The human part, cleaned (a reviewer's, or one saved before): limits, plain words, a group key.
// The words may be anything a reviewer sent (they are cleaned here); the pictures are already read.
export type QQHumanInput = Omit<Partial<QQFindingHuman>, 'title' | 'explanation' | 'change' | 'group' | 'groupName' | 'outline'> & { title?: unknown; explanation?: unknown; change?: unknown; group?: unknown; groupName?: unknown; outline?: unknown }
export function qqCleanHuman(h: QQHumanInput): QQFindingHuman | undefined {
  const explanation = qqPlainText(h.explanation, PLAIN_LIMITS.explanation, 2)
  const change = qqPlainText(h.change, PLAIN_LIMITS.change, 1)
  const title = qqPlainText(sentencesOf(squash(h.title))[0] ?? '', PLAIN_LIMITS.title).replace(/[.]+$/, '') || titleFrom(explanation || change)
  if (!title && !explanation) return undefined
  const group = qqGroupKey(h.group)
  const outline = qqOutline(h.outline)
  return {
    title,
    explanation: explanation || change || title,
    ...(change ? { change } : {}),
    ...(group ? { group, groupName: qqGroupName(group, h.groupName) } : {}),
    ...(h.expectedPicture ? { expectedPicture: h.expectedPicture } : {}),
    ...(h.currentPicture ? { currentPicture: h.currentPicture } : {}),
    ...(h.expected ? { expected: h.expected } : {}),
    ...(h.current ? { current: h.current } : {}),
    ...(outline ? { outline } : {}),
    ...(h.derived ? { derived: true as const } : {})
  }
}

// A short title from a sentence: its first clause, a few words.
function titleFrom(text: string): string {
  const first = squash(text).split(/(?<=[.!?])\s+/).find((s) => s.split(' ').length >= 3) ?? squash(text)
  return qqCut(first.replace(/[.!?]+$/, '').split(/[,;:–—]\s*/)[0], PLAIN_LIMITS.title)
}

// No human part in the reply (an older reviewer, or one that left it out): made from the evidence, so the finding is
// kept and shown, never dropped. Marked `derived`, and the words are the reviewer's own, cleaned.
export function qqDerivedHuman(seen: string, expected: string): QQFindingHuman {
  const explanation = qqPlainText(seen, PLAIN_LIMITS.explanation, 2) || qqCut(seen, PLAIN_LIMITS.explanation)
  const change = qqPlainText(expected, PLAIN_LIMITS.change, 1)
  return { title: titleFrom(explanation) || 'Finding', explanation, ...(change ? { change } : {}), derived: true }
}

// An area to outline: {x, y, w, h} (or [x, y, w, h]) as fractions of the picture. Anything else (pixels, a half-off box)
// is left out rather than drawn in the wrong place.
export function qqOutline(raw: unknown): QQOutline | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const v: Record<string, unknown> = Array.isArray(raw) ? { x: raw[0], y: raw[1], w: raw[2], h: raw[3] } : (raw as Record<string, unknown>)
  const pick = (...ks: string[]): number => {
    for (const k of ks) if (typeof v[k] === 'number' && Number.isFinite(v[k])) return v[k] as number
    return NaN
  }
  const [x, y, w, h] = [pick('x'), pick('y'), pick('w', 'width'), pick('h', 'height')]
  if ([x, y, w, h].some((z) => Number.isNaN(z) || z < 0 || z > 1) || w <= 0 || h <= 0) return undefined
  const r = (z: number) => Math.round(z * 1000) / 1000
  return { x: r(x), y: r(y), w: r(Math.min(w, 1 - x)), h: r(Math.min(h, 1 - y)) }
}

// "Picture 3", 3, "#3", "picture3" -> this look's picture 3; "Last round's picture 2" -> last round's. None: undefined.
export function qqPictureNo(raw: unknown): QQPictureNo | undefined {
  if (typeof raw === 'number') return Number.isInteger(raw) && raw >= 1 && raw <= 200 ? { n: raw } : undefined
  const t = squash(raw)
  if (!t) return undefined
  const last = /last\s+round(?:'|’)?s?\s+picture\s*#?\s*(\d+)/i.exec(t)
  const now = last ? null : /^(?:picture\s*#?\s*)?(\d+)\b/i.exec(t) ?? /\bpicture\s*#?\s*(\d+)\b/i.exec(t)
  const n = Number((last ?? now)?.[1])
  if (!Number.isInteger(n) || n < 1 || n > 200) return undefined
  return last ? { n, last: true } : { n }
}

// The pictures a look was handed, in its own numbering (qqVisualBrief: "Picture N: view · part", then "Last round's picture
// N: …"), put to files. A "current result" is never a reference picture: one named so is the expected picture instead.
const REFERENCE_MARK = ' (the reference)'
export function qqResolveFindingPictures(h: QQFindingHuman, turn: readonly { file: string; label: string }[]): QQFindingHuman {
  const find = (no?: QQPictureNo): QQPictureFile | undefined => {
    if (!no) return undefined
    const lead = no.last ? `Last round's picture ${no.n}: ` : `Picture ${no.n}: `
    const p = turn.find((x) => x.label.startsWith(lead))
    if (!p) return undefined
    const rest = p.label.slice(lead.length)
    const reference = rest.endsWith(REFERENCE_MARK)
    return { file: p.file, label: reference ? rest.slice(0, -REFERENCE_MARK.length) : rest, ...(reference ? { role: 'reference' as const } : {}) }
  }
  let expected = find(h.expectedPicture) ?? h.expected
  let current = find(h.currentPicture) ?? h.current
  if (current?.role === 'reference') [expected, current] = expected && expected.role !== 'reference' ? [current, expected] : [current, undefined]
  if (expected && current && expected.file === current.file) expected = undefined
  const { expectedPicture: _e, currentPicture: _c, expected: _x, current: _y, ...rest } = h
  return { ...rest, ...(expected ? { expected } : {}), ...(current ? { current } : {}) }
}

// ---- The card's saved view of one finding (qqReviewDetail.ts) and the dialog's view of it ----

// Who acts on it: the owner decides ('decide'), Evani.App passes it on by itself ('auto': to the helper, or to Next steps),
// or it is for information only ('info'). Only 'decide' gets Apply change / Keep current and counts as needing a decision.
export type QQHandling = 'decide' | 'auto' | 'info'
export const QQ_HANDLING_WORDS: Record<QQHandling, string> = {
  decide: 'Needs your decision',
  auto: 'Being handled without you',
  info: 'For your information'
}

// The human part as the card keeps it: the picture pair as places in the card's own picture list (its ids), never paths.
export interface QQDetailHuman {
  title: string
  explanation: string
  change?: string
  group?: string
  groupName?: string
  expected?: number
  current?: number
  outline?: QQOutline
  derived?: true
}

// The owner's choice on one finding. Saved on the card as it is made (QQReviewDetail.decisions), by the finding's key.
export type QQDecision = 'apply' | 'keep'
export type QQDecisions = Record<string, QQDecision>
export const QQ_DECISION_WORDS: Record<QQDecision, { button: string; does: string; done: string }> = {
  apply: { button: 'Apply change', does: 'The helper makes this change, together with the others you apply, once you send them.', done: 'Change applied' },
  keep: { button: 'Keep current', does: 'Nothing changes and nothing is sent: it stays as it is.', done: 'Kept as it is' }
}

// What a saved finding may hold: the current shape, or one saved before this change (severity words, area, problem…).
export interface QQSavedFinding {
  id: string
  key?: string
  severity?: string
  level?: QQLevel
  handling?: QQHandling
  human?: QQDetailHuman
  agent?: QQFindingAgent
  area?: string
  problem?: string
  expected?: string
  evidence?: string
  delivered?: string
  gap?: string
  verify?: string
}

export interface QQPictureView {
  // side-by-side: the expected and the current result; single: the current picture alone, its area outlined; none: words only
  mode: 'side-by-side' | 'single' | 'none'
  expected?: number
  current?: number
  outline?: QQOutline
}

export interface QQFindingView {
  key: string
  id: string
  level: QQLevel
  levelWords: string
  title: string
  explanation: string
  change?: string
  group?: string
  groupName?: string
  handling: QQHandling
  handlingWords: string
  picture: QQPictureView
  derived: boolean
  // "Technical evidence": closed by default; the agent's part, row by row.
  evidence: QQFindingAgent
  evidenceRows: { label: string; text: string }[]
}

const same = (a?: string, b?: string): boolean => !!a && !!b && squash(a).toLowerCase() === squash(b).toLowerCase()

// One saved finding as the dialog shows it. A finding saved before this change keeps its old words: the problem is the
// explanation, the expected look is what should change, and the rest goes under Technical evidence (owner's choice,
// 11 Nov 2026). Its old severity words map to the new three. `lead`: the finding its card was raised for, which is the
// one an old card asked the owner about.
export function qqFindingView(f: QQSavedFinding, index: number, o: { pictures: number; lead?: boolean } = { pictures: 0 }): QQFindingView {
  const level = f.level ?? qqSavedLevel(f.severity)
  const old = !f.human
  const human: QQDetailHuman = f.human ?? {
    title: titleFrom(squash(f.problem)) || `Finding ${index + 1}`,
    explanation: qqCut(f.problem, 700) || qqCut(f.expected, 700),
    ...(f.expected && !same(f.expected, f.problem) ? { change: qqCut(f.expected, 400) } : {}),
    derived: true
  }
  const agent: QQFindingAgent = f.agent ?? {
    id: f.id,
    where: squash(f.area),
    observed: squash(f.delivered && !same(f.delivered, f.problem) ? `${f.problem} ${f.delivered}` : f.problem),
    expected: squash(f.expected),
    ...(f.gap ? { measured: squash(f.gap) } : {}),
    ...(f.evidence && !same(f.evidence, f.expected) ? { reasoning: squash(f.evidence) } : {}),
    ...(f.verify ? { verify: squash(f.verify) } : {})
  }
  const handling: QQHandling = f.handling ?? (level === 'informational' ? 'info' : old && o.lead ? 'decide' : 'auto')
  const inRange = (n?: number) => (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < o.pictures ? n : undefined)
  const expected = inRange(human.expected)
  const current = inRange(human.current)
  const picture: QQPictureView =
    current !== undefined && expected !== undefined
      ? { mode: 'side-by-side', expected, current, ...(human.outline ? { outline: human.outline } : {}) }
      : current !== undefined
        ? { mode: 'single', current, ...(human.outline ? { outline: human.outline } : {}) }
        : expected !== undefined
          ? { mode: 'single', current: expected } // only the target was named: shown alone, nothing outlined
          : { mode: 'none' }
  return {
    key: f.key || f.id || `f${index + 1}`,
    id: f.id,
    level,
    levelWords: QQ_LEVEL_WORDS[level],
    title: human.title,
    explanation: human.explanation,
    ...(human.change ? { change: human.change } : {}),
    ...(human.group ? { group: human.group, groupName: human.groupName ?? qqGroupName(human.group) } : {}),
    handling,
    handlingWords: QQ_HANDLING_WORDS[handling],
    picture,
    derived: !!human.derived,
    evidence: agent,
    evidenceRows: qqEvidenceRows(agent)
  }
}

export const QQ_EVIDENCE_LABELS: Record<Exclude<keyof QQFindingAgent, 'id'>, string> = {
  where: 'Where',
  observed: 'What it saw',
  expected: 'What it should look like',
  measured: 'Measured',
  reasoning: 'Reasoning',
  correction: 'How to correct it',
  verify: 'How to check the fix'
}
export function qqEvidenceRows(a: QQFindingAgent): { label: string; text: string }[] {
  return (Object.keys(QQ_EVIDENCE_LABELS) as (keyof typeof QQ_EVIDENCE_LABELS)[]).flatMap((k) => (a[k] ? [{ label: QQ_EVIDENCE_LABELS[k], text: a[k] as string }] : []))
}

// ---- Pages: one finding or one group per page, critical first ----

export interface QQReviewPage {
  key: string // 'finding:<key>' or 'group:<group>'
  kind: 'finding' | 'group'
  title: string // the finding's title, or the group's name
  level: QQLevel // the most severe in it
  levelWords: string
  findings: QQFindingView[]
  needsDecision: boolean // any of its findings needs the owner's decision
  decision?: QQDecision | 'mixed' // what was chosen for the ones that need it (none yet: undefined)
}

// Findings that share a group key are one review group (two or more); every other finding is a page of its own. Order:
// Critical, then Minor, then Informational; within one, pages that need a decision first; then as the reviewer listed them.
export function qqReviewPages(findings: readonly QQFindingView[], decisions: QQDecisions = {}): QQReviewPage[] {
  const groups = new Map<string, QQFindingView[]>()
  for (const f of findings) if (f.group) groups.set(f.group, [...(groups.get(f.group) ?? []), f])
  const pages: (QQReviewPage & { order: number })[] = []
  const placed = new Set<string>()
  findings.forEach((f, order) => {
    if (f.group && (groups.get(f.group)?.length ?? 0) > 1) {
      if (placed.has(f.group)) return
      placed.add(f.group)
      const members = groups.get(f.group)!
      const level = members.reduce<QQLevel>((a, m) => (LEVEL_RANK[m.level] < LEVEL_RANK[a] ? m.level : a), 'informational')
      pages.push({ key: `group:${f.group}`, kind: 'group', title: f.groupName ?? qqGroupName(f.group), level, levelWords: QQ_LEVEL_WORDS[level], findings: members, needsDecision: members.some((m) => m.handling === 'decide'), order })
      return
    }
    pages.push({ key: `finding:${f.key}`, kind: 'finding', title: f.title, level: f.level, levelWords: QQ_LEVEL_WORDS[f.level], findings: [f], needsDecision: f.handling === 'decide', order })
  })
  pages.sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level] || Number(b.needsDecision) - Number(a.needsDecision) || a.order - b.order)
  return pages.map(({ order: _o, ...p }) => {
    const d = qqPageDecision(p, decisions)
    return d ? { ...p, decision: d } : p
  })
}

// What was chosen on a page: the one choice for all its findings that need one, 'mixed' when they differ (a group decided
// finding by finding), undefined while any of them is still open.
export function qqPageDecision(page: Pick<QQReviewPage, 'findings'>, decisions: QQDecisions): QQDecision | 'mixed' | undefined {
  const picks = page.findings.filter((f) => f.handling === 'decide').map((f) => decisions[f.key])
  if (!picks.length || picks.some((p) => !p)) return undefined
  return picks.every((p) => p === picks[0]) ? picks[0] : 'mixed'
}

// Apply change / Keep current on a page (every finding on it that needs a decision) or on one finding by its key; null
// takes the choice back. Findings that don't need a decision are never given one. Returns the new decisions (the old
// object is left as it was).
export function qqDecide(findings: readonly QQFindingView[], decisions: QQDecisions, target: { page: Pick<QQReviewPage, 'findings'> } | { keys: readonly string[] }, choice: QQDecision | null): QQDecisions {
  const keys = 'page' in target ? target.page.findings.map((f) => f.key) : target.keys
  const open = new Set(findings.filter((f) => f.handling === 'decide').map((f) => f.key))
  const next: QQDecisions = {}
  for (const [k, v] of Object.entries(decisions)) if (open.has(k) && (v === 'apply' || v === 'keep')) next[k] = v
  for (const k of keys) {
    if (!open.has(k)) continue
    if (choice) next[k] = choice
    else delete next[k]
  }
  return next
}

// ---- The summary: how many of each, how many applied, how many still need a decision ----

export interface QQReviewSummary {
  total: number
  critical: number
  minor: number
  informational: number
  needDecision: number
  applied: number
  kept: number
  awaiting: number
  line: string // "8 findings · 2 critical, 4 minor, 2 informational · 1 applied, 2 still need you"
}

export function qqReviewSummary(findings: readonly QQFindingView[], decisions: QQDecisions = {}): QQReviewSummary {
  const count = (l: QQLevel) => findings.filter((f) => f.level === l).length
  const deciding = findings.filter((f) => f.handling === 'decide')
  const applied = deciding.filter((f) => decisions[f.key] === 'apply').length
  const kept = deciding.filter((f) => decisions[f.key] === 'keep').length
  const s = { total: findings.length, critical: count('critical'), minor: count('minor'), informational: count('informational'), needDecision: deciding.length, applied, kept, awaiting: deciding.length - applied - kept }
  const levels = QQ_LEVELS.filter((l) => s[l]).map((l) => `${s[l]} ${l}`).join(', ')
  const decided = !s.needDecision
    ? 'nothing needs your decision'
    : [applied ? `${applied} applied` : '', kept ? `${kept} kept` : '', s.awaiting ? `${s.awaiting} still need${s.awaiting === 1 ? 's' : ''} you` : 'all decided'].filter(Boolean).join(', ')
  return { ...s, line: [`${s.total} ${s.total === 1 ? 'finding' : 'findings'}`, levels, decided].filter(Boolean).join(' · ') }
}

// ---- The hand-off: one batch of approved changes, once every decision is made ----

export interface QQDecisionBatch {
  ready: boolean // every finding that needs a decision has one
  awaiting: number
  approved: QQFindingAgent[] // exactly the applied findings' agent-evidence parts, in page order
  applied: string[] // their keys, in the same order
  kept: string[] // keys kept as they are: nothing of them is sent
  // The helper's message for the approved changes; undefined while not ready, or when nothing was applied.
  text?: string
}

export const QQ_BATCH_LEAD = '[QQloop] The owner decided on the review\'s suggested changes.'

// The hand-off QQ-19 describes: `ready` only when no decision is open; `text` holds the applied findings' agent parts
// and nothing of a kept one. `tool`: the review tool's name, for "then call it again".
export function qqDecisionBatch(findings: readonly QQFindingView[], decisions: QQDecisions = {}, tool = 'request_review'): QQDecisionBatch {
  const order = qqReviewPages(findings).flatMap((p) => p.findings)
  const deciding = order.filter((f) => f.handling === 'decide')
  const awaiting = deciding.filter((f) => !decisions[f.key]).length
  const applying = deciding.filter((f) => decisions[f.key] === 'apply')
  const approved = applying.map((f) => f.evidence)
  const kept = deciding.filter((f) => decisions[f.key] === 'keep').map((f) => f.key)
  const ready = awaiting === 0
  const text = ready && approved.length
    ? `${QQ_BATCH_LEAD} Make ${approved.length === 1 ? 'this change' : `these ${approved.length} changes`} (the reviewer's evidence and correction for each), run your check, take the same views again and call ${tool} again:\n${JSON.stringify({ approved })}`
    : undefined
  return { ready, awaiting, approved, applied: applying.map((f) => f.key), kept, ...(text ? { text } : {}) }
}
