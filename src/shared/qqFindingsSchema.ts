// One Visual review finding as a reviewer writes it (Claude's reviewer and the OpenAI CLI reviewer alike: both replies are
// read by src/main/qqVisualCore.ts parseVisualReply), read with zod and never trusted. QQ-18: two parts per finding,
//   "human": the owner's plain view (title, explanation, change, severity, group, picture pair, outline)
//   "agent": the evidence (panel, region, seen, expected, cites, reasoning, correction, verify, confidence)
// A reply written the older, flat way (panel, region, seen… on the finding itself, severity high / medium / low) is still
// read: its human part is made from its evidence and marked `derived`, so no finding is lost for leaving the new part out.
// The words the reviewer is given: src/shared/bible/stages.ts QQ_VISUAL_REPLY_SHAPE. Pure types and logic:
// src/shared/qqFindings.ts.

import { z } from 'zod'
import type { QQVisualFinding } from './qqVisual'
import { qqCleanHuman, qqDerivedHuman, qqLevelOf, qqPictureNo, qqVisualSeverityOf } from './qqFindings'

const squash = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\s+/g, ' ').trim() : '')
const clip = (v: unknown, max: number): string => {
  const t = squash(v)
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`
}
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const first = (...vs: unknown[]): unknown => vs.find((v) => v !== undefined && v !== null && v !== '')

const SEVERITY_WORDS = new Set(['critical', 'minor', 'informational', 'high', 'medium', 'low'])

// The finding: an object, the rest lenient. An unknown severity reads as minor; a missing id gets one from its place.
export const qqVisualFindingSchema = z.record(z.string(), z.unknown()).transform((raw, ctx): QQVisualFinding => {
  const human = obj(raw.human)
  const agent = { ...raw, ...obj(raw.agent) } // the evidence: nested under "agent", or on the finding itself (the older shape)
  const sev = squash(first(human.severity, raw.severity, agent.severity)).toLowerCase()
  const level = SEVERITY_WORDS.has(sev) ? qqLevelOf(sev) : 'minor'
  const conf = squash(agent.confidence).toLowerCase()
  const confidence = conf === 'high' || conf === 'low' ? conf : 'medium'
  const cites = (Array.isArray(agent.cites) ? agent.cites : typeof agent.cites === 'string' ? [agent.cites] : []).map((c) => squash(c)).filter(Boolean).slice(0, 8)
  const expectedPicture = qqPictureNo(first(human.expected_picture, human.expectedPicture))
  const currentPicture = qqPictureNo(first(human.current_picture, human.currentPicture))
  const given = Object.keys(human).length
    ? qqCleanHuman({
        title: human.title,
        explanation: first(human.explanation, human.summary, human.what_differs),
        change: first(human.change, human.what_should_change),
        group: human.group,
        groupName: squash(first(human.group_name, human.groupName)) || undefined,
        ...(expectedPicture ? { expectedPicture } : {}),
        ...(currentPicture ? { currentPicture } : {}),
        outline: human.outline
      })
    : undefined
  let seen = clip(first(agent.seen, agent.observed, agent.observations), 1500)
  const expected = clip(agent.expected, 1000)
  // Only a human part: its words stand in for the evidence, so the finding is still checked and kept.
  if (!seen && given) seen = given.explanation
  const made = given ?? (seen ? qqDerivedHuman(seen, expected) : undefined)
  if (!made) {
    ctx.addIssue({ code: 'custom', message: 'a finding with neither a human part nor what was seen' })
    return z.NEVER
  }
  const id = clip(first(raw.id, human.id), 20) || 'V'
  const panel = clip(agent.panel, 160) || (currentPicture ? `${currentPicture.last ? "Last round's picture" : 'Picture'} ${currentPicture.n}` : '')
  const reasoning = clip(first(agent.reasoning, agent.calculations), 2000)
  const correction = clip(first(agent.correction, agent.corrections, agent.instructions), 2000)
  const userReason = clip(first(raw.user_reason, human.user_reason), 300)
  return {
    id,
    severity: qqVisualSeverityOf(level),
    panel,
    region: clip(agent.region, 300),
    seen,
    expected,
    cites,
    verify: clip(agent.verify, 600),
    confidence,
    human: made,
    ...(reasoning ? { reasoning } : {}),
    ...(correction ? { correction } : {}),
    ...(first(raw.needs_user, human.needs_user) === true ? { needs_user: true } : {}),
    ...(userReason ? { user_reason: userReason } : {})
  }
})

// The findings list: each finding read alone, so one that can't be read never takes the others with it. `unread`: how
// many were left out (the caller logs it; nothing is dropped silently).
export const qqVisualFindingsSchema = z.unknown().transform((v): { findings: QQVisualFinding[]; unread: number } => {
  const list = Array.isArray(v) ? v.slice(0, 40) : []
  const findings: QQVisualFinding[] = []
  let unread = 0
  list.forEach((x, i) => {
    const r = qqVisualFindingSchema.safeParse(x)
    if (r.success) findings.push(r.data.id === 'V' ? { ...r.data, id: `V${i + 1}` } : r.data)
    else unread++
  })
  return { findings, unread }
})

// What the dialog saves as the owner decides (the ask:reviewDecide call): the card, the findings' keys, the choice.
export const qqReviewDecideSchema = z.object({
  id: z.string().min(1).max(200),
  keys: z.array(z.string().min(1).max(80)).min(1).max(40),
  choice: z.enum(['apply', 'keep']).nullable()
})
export type QQReviewDecideInput = z.infer<typeof qqReviewDecideSchema>
