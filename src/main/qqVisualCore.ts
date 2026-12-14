// Visual review's reply as it comes back from a reviewer: read with zod, never trusted. Electron-free. The loop's
// rules: src/shared/qqVisual.ts. A reply that doesn't fit is asked for once more, then the look failed.

import { z } from 'zod'
import { QQ_VISUAL_CONFIRM_LINE, QQ_VISUAL_CONFIRM_SHAPE, QQ_VISUAL_REPLY_SHAPE, QQ_JSON_LINE } from '../shared/bible/stages'
import { QQ_UPGRADE_SECTIONS_MAX, type QQPicture, type QQUpgradeBrief, type QQUpgradeSection, type QQVisualFinding, type QQVisualReply } from '../shared/qqVisual'
import { qqVisualFindingsSchema } from '../shared/qqFindingsSchema'
import { qqResolveFindingPictures } from '../shared/qqFindings'

// Longer than any view name a helper writes; one longer still is cut with "…" and still matched by qqMatchReviewedViews.
export const QQ_VIEW_NAME_MAX = 1000

const text = (max: number) => z.unknown().optional().transform((v) => {
  const t = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : ''
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`
})

// A finding in two parts, the owner's and the agent's (QQ-18): read in src/shared/qqFindingsSchema.ts, one at a time.

// The pictures a finding's human part names, from the numbers the look was handed (qqVisualBrief) to the files themselves,
// so the owner's dialog can show the expected and the current picture side by side.
export function qqFindingsWithPictures(findings: readonly QQVisualFinding[], turn: readonly QQPicture[]): QQVisualFinding[] {
  return findings.map((f) => (f.human ? { ...f, human: qqResolveFindingPictures(f.human, turn) } : f))
}

// A list of short lines: an array of strings or numbers (a single string is taken as one line).
const lines = (maxEach: number, maxCount: number) => z.unknown().optional().transform((v) => {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? [v] : []
  return raw.filter((x) => typeof x === 'string' || typeof x === 'number').map((x) => text(maxEach).parse(String(x))).filter(Boolean).slice(0, maxCount)
})

// The upgrade brief (QQ-08). Never trusted and never a reason to refuse the reply: a brief that doesn't fit is left out,
// and the findings still count.
const upgradeSection = z.object({
  title: text(160),
  reference: text(1200),
  ours: text(1200),
  change: text(1500),
  parameters: lines(200, 10),
  findings: lines(20, 10)
}).transform((s): QQUpgradeSection => ({
  title: s.title, reference: s.reference, ours: s.ours, change: s.change,
  ...(s.parameters.length ? { parameters: s.parameters } : {}),
  ...(s.findings.length ? { findings: s.findings } : {})
}))

export const qqUpgradeBriefSchema = z.object({
  objective: text(800),
  sections: z.array(z.unknown()).optional().transform((xs) => (xs ?? []).flatMap((x) => {
    const r = upgradeSection.safeParse(x)
    return r.success && (r.data.title || r.data.change) ? [r.data] : []
  }).slice(0, QQ_UPGRADE_SECTIONS_MAX)),
  acceptance: lines(400, 12),
  priorities: lines(300, 12),
  verification: lines(300, 12),
  verdict: text(800)
}).transform((b): QQUpgradeBrief | undefined => (b.objective || b.sections.length || b.acceptance.length || b.verdict ? b : undefined))

export const qqVisualReplySchema = z.object({
  verdict: z.enum(['pass', 'needs_work']).catch('needs_work'),
  // A view's name as long as the helper made it: the check below matches it against the packet's (a cut name never did).
  views: z.array(z.object({ name: text(QQ_VIEW_NAME_MAX), reviewed: z.boolean().catch(false), trend: z.enum(['first', 'better', 'same', 'worse']).optional().catch(undefined) })).max(200),
  findings: qqVisualFindingsSchema,
  numbers_explained: z.array(z.object({ number: text(120), visible_cause: text(240) })).max(20).optional().catch(undefined),
  summary: text(400),
  upgrade_brief: qqUpgradeBriefSchema.optional().catch(undefined)
})

function jsonCandidates(raw: string): unknown[] {
  const t = String(raw ?? '').trim()
  const fenced = /```(?:json)?\s*\n?([\s\S]*?)```/i.exec(t)?.[1]
  const out: unknown[] = []
  for (const c of [fenced, t, t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)]) {
    if (!c || !c.trim().startsWith('{')) continue
    try { out.push(JSON.parse(c)) } catch { /* the next shape */ }
  }
  return out
}

export function parseVisualReply(raw: string): { ok: true; reply: QQVisualReply } | { ok: false; error: string } {
  let error = 'the reply was not JSON'
  for (const json of jsonCandidates(raw)) {
    const r = qqVisualReplySchema.safeParse(json)
    if (r.success) {
      const { upgrade_brief, findings, ...rest } = r.data
      return { ok: true, reply: { ...rest, findings: findings.findings, ...(findings.unread ? { unread: findings.unread } : {}), views: rest.views.filter((v) => v.name), ...(rest.summary ? { summary: rest.summary } : { summary: undefined }), ...(upgrade_brief ? { upgrade_brief } : {}) } as QQVisualReply }
    }
    const first = r.error.issues[0]
    error = `the reply didn't fit the shape (${first ? `${first.path.join('.') || 'reply'}: ${first.message}` : 'invalid'})`
  }
  return { ok: false, error }
}

export const QQ_VISUAL_JSON_REQUEST = `Your reply wasn't valid JSON in the required shape, so Evani.App can't read it. Reply again now. ${QQ_JSON_LINE}\n${QQ_VISUAL_REPLY_SHAPE}`
export const qqVisualMissingRequest = (views: string[]): string =>
  `You didn't look at these views (each name exactly as given):\n${views.map((v) => `- ${v}`).join('\n')}\nLook at them now and reply again with the JSON only, in the same shape, listing every view by its name exactly as given.`

// Which of the packet's views the reviewer looked at. A reply's view counts for a packet view when its name is the
// same (case, spacing and punctuation aside; then with no spaces at all, and with times written any common way:
// "1.6 s", "1.6s", "1.6 sec", "00:01.6" are one time), or when the reviewer shortened it with "…" and the part it
// kept (at least SHORT_MIN letters) begins exactly one view's name. A view of several pictures (a video's stills)
// also counts when the reviewer ticked off every one of its pictures instead ("<view> · <picture>", "Picture 3",
// or a picture's own label when only one picture has it). A view listed but not marked reviewed, or not listed, or
// with one of its pictures unlooked at, is missed: nothing here passes a view the reviewer didn't look at.
// `views`: the reply's views under the packet's own names, so trends and later rounds line up.
// Each packet view is its name, or (for picture-by-picture matching) its name and its pictures' labels in order.
const SHORT_MIN = 24
export type QQViewNames = string | { name: string; parts?: readonly { label: string }[] }
const viewKey = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const secs = (n: number): string => `${Math.round(n * 1000) / 1000}`.replace('.', 'p')
// Times to one form ("t1p6s"), then every other non-letter dropped: a reviewer's own spacing never decides.
export const qqLooseViewKey = (t: string): string =>
  t
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\b(?:(\d{1,2}):)?(\d{1,2}):(\d{2}(?:\.\d+)?)\b/g, (_, h, m, s) => ` t${secs(Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s))}s `)
    .replace(/\b(\d+(?:\.\d+)?)\s*(?:s|secs?|seconds?)\b/g, (_, n) => ` t${secs(Number(n))}s `)
    .replace(/(\d)\.(\d)/g, '$1p$2')
    .replace(/[^a-z0-9]+/g, '')
const SHORTENED = /(?:…|\.\.\.)\s*$/
const PICTURE_NO = /^\s*picture\s*#?\s*(\d+)\b\s*[:.\-–—]?\s*/i
export function qqMatchReviewedViews<V extends { name: string; reviewed: boolean }>(packet: readonly QQViewNames[], replied: readonly V[]): { views: V[]; missed: string[] } {
  const names = packet.map((v) => (typeof v === 'string' ? v : v.name))
  const keys = names.map(viewKey)
  const loose = names.map(qqLooseViewKey)
  const only = (list: number[]): number[] => (list.length === 1 ? list : [])
  const fits = (said: string): number[] => {
    const k = viewKey(said)
    const same = keys.flatMap((x, i) => (x === k ? [i] : []))
    if (same.length) return same
    const l = qqLooseViewKey(said)
    const near = only(loose.flatMap((x, i) => (x === l ? [i] : [])))
    if (near.length || !SHORTENED.test(said) || l.length < SHORT_MIN) return near
    return only(loose.flatMap((x, i) => (x.startsWith(l) ? [i] : [])))
  }
  // Every picture, numbered as the brief numbers them (from 1, in order), with the names it can be ticked off by.
  const pictures = packet.flatMap((v, i) => (typeof v === 'string' ? [] : (v.parts ?? []).map((p) => ({ view: i, label: p.label }))))
  const labelCount = new Map<string, number>()
  for (const p of pictures) labelCount.set(qqLooseViewKey(p.label), (labelCount.get(qqLooseViewKey(p.label)) ?? 0) + 1)
  const pictureOf = (said: string): number | undefined => {
    const no = PICTURE_NO.exec(said)
    if (no) {
      const n = Number(no[1]) - 1
      return n >= 0 && n < pictures.length ? n : undefined
    }
    const l = qqLooseViewKey(said)
    const whole = pictures.flatMap((p, n) => (qqLooseViewKey(`${names[p.view]} ${p.label}`) === l ? [n] : []))
    if (whole.length === 1) return whole[0]
    const own = pictures.flatMap((p, n) => (qqLooseViewKey(p.label) === l && labelCount.get(l) === 1 ? [n] : []))
    return own.length === 1 && !loose.includes(l) ? own[0] : undefined
  }
  const looked = new Set<number>()
  const pictured = new Set<number>()
  const byPicture = new Map<number, V>() // a view ticked off picture by picture: its first entry, for its trend
  const views: V[] = []
  for (const v of replied) {
    const at = fits(v.name)
    if (at.length) {
      if (v.reviewed) at.forEach((i) => looked.add(i))
      views.push(at.length === 1 ? { ...v, name: names[at[0]] } : v)
      continue
    }
    const n = pictureOf(v.name)
    if (n === undefined) { views.push(v); continue }
    if (v.reviewed) pictured.add(n)
    const view = pictures[n].view
    if (!byPicture.has(view) || ((v as { trend?: string }).trend === 'worse' && (byPicture.get(view) as { trend?: string }).trend !== 'worse')) byPicture.set(view, v)
  }
  // A view not named itself, with every one of its pictures looked at: looked at, under its own name.
  packet.forEach((v, i) => {
    if (looked.has(i) || typeof v === 'string' || !v.parts?.length) return
    const own = pictures.flatMap((p, n) => (p.view === i ? [n] : []))
    if (!own.every((n) => pictured.has(n))) return
    looked.add(i)
    const first = byPicture.get(i)
    views.push({ ...(first as V), name: names[i], reviewed: true })
  })
  return { views, missed: names.filter((_, i) => !looked.has(i)) }
}

// The confirming look: a fresh reviewer gets the same pictures and the list.
export function qqVisualConfirmBrief(findings: readonly QQVisualFinding[]): string {
  return [
    QQ_VISUAL_CONFIRM_LINE,
    JSON.stringify(findings.map((f) => ({ id: f.id, where: [f.panel, f.region].filter(Boolean).join(' · '), seen: f.seen }))),
    '',
    `${QQ_JSON_LINE}\n${QQ_VISUAL_CONFIRM_SHAPE}`
  ].join('\n')
}

// Which findings it could see. Unreadable: undefined (the first look stands, marked unconfirmed).
export function parseVisualConfirm(raw: string): Set<string> | undefined {
  for (const json of jsonCandidates(raw)) {
    const checks = (json as { checks?: unknown })?.checks
    if (!Array.isArray(checks)) continue
    return new Set(checks.filter((c: any) => c?.seen === true).map((c: any) => String(c.id)))
  }
  return undefined
}

// One turn for the Agent SDK: each picture with its short label before it, then the words. `read` gives a file's bytes.
export type QQContentBlock = { type: 'text'; text: string } | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }

export const pictureMediaType = (file: string): string => (/\.png$/i.test(file) ? 'image/png' : /\.webp$/i.test(file) ? 'image/webp' : 'image/jpeg')

export function pictureBlocks(body: string, pictures: readonly QQPicture[], read: (file: string) => Buffer): QQContentBlock[] {
  return [
    { type: 'text', text: body },
    ...pictures.flatMap((p): QQContentBlock[] => [
      { type: 'text', text: p.label },
      { type: 'image', source: { type: 'base64', media_type: pictureMediaType(p.file), data: read(p.file).toString('base64') } }
    ])
  ]
}
