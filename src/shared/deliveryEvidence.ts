// What Evani.App checked itself, with no model call, before a thread whose work is done but whose
// delivery is unconfirmed or blocked goes to the orchestrator or to you (src/main/deliveryEvidenceCore.ts
// decides it; src/main/threadRecoveryCore.ts uses it). Saved on the thread's recovery record, so the
// orchestrator's message and the help card can say what was checked and what was missing.
//
// Pure: no Electron (tests/deliveryEvidence.test.mjs). The renderer reads the card it shapes.

import type { HelpCard } from './threadRecovery'

// The plain words for each kind of gap: the card's visible sentence uses only these (no file names).
export const MISSING_WORDS = {
  report: 'its final report',
  handover: 'a final report of its own (it handed its work on)',
  transcript: 'its work log',
  check: 'a check that passed after its last change',
  git: "the project's change history"
} as const
export const CONFLICT_WORDS = {
  'files-unchanged': "its report lists changes that aren't there",
  'files-absent': "its report lists files that don't exist",
  'check-failed': 'its last check failed',
  'check-claim': 'its report says its checks passed, but none ran after its last change',
  'check-others': "a check fails in files it didn't change"
} as const
export type MissingKey = keyof typeof MISSING_WORDS
export type ConflictKey = keyof typeof CONFLICT_WORDS

export interface EvidenceItem<K extends string> {
  key: K
  text: string // the detail (may name a file or a command): shown only under Details
}

export interface DeliveryEvidence {
  at: number
  endedAt?: number // the end it was checked for: a later end makes it stale
  verdict: 'match' | 'missing' | 'conflict'
  checked: string[] // what was looked at and found fine (detail lines)
  missing: EvidenceItem<MissingKey>[]
  conflicts: EvidenceItem<ConflictKey>[]
}

const LIST_MAX = 8
const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

// The evidence still describes this thread's latest end.
export const evidenceCurrent = (ev: DeliveryEvidence | undefined, run: { endedAt?: number }): ev is DeliveryEvidence =>
  !!ev && (ev.endedAt === undefined || ev.endedAt === run.endedAt)

// One plain sentence for the card: what didn't match, then what was missing. No file names.
export function evidenceGap(ev: DeliveryEvidence): string {
  const parts = [
    ...[...new Set(ev.conflicts.map((c) => c.key))].map((k) => CONFLICT_WORDS[k]),
    ...[...new Set(ev.missing.map((m) => m.key))].map((k) => `missing ${MISSING_WORDS[k]}`)
  ]
  return parts.join('; ')
}

// The detail lines: what was checked, what was missing, what disagreed.
export function evidenceDetails(ev: DeliveryEvidence): string {
  const block = (title: string, lines: string[]) =>
    lines.length ? [title, ...lines.slice(0, LIST_MAX).map((l) => `- ${clip(l, 200)}`), ...(lines.length > LIST_MAX ? [`- and ${lines.length - LIST_MAX} more`] : [])] : []
  return [
    ...block('Evani.App checked (no model call):', ev.checked.length ? ev.checked : ['nothing it could confirm']),
    ...block('Missing:', ev.missing.map((m) => m.text)),
    ...block("Didn't match:", ev.conflicts.map((c) => c.text))
  ].join('\n')
}

// For the orchestrator's message: one line, so it doesn't redo what was already checked.
export function evidenceLine(ev: DeliveryEvidence): string {
  const checked = ev.checked.length ? clip(ev.checked.join('; '), 300) : 'nothing it could confirm'
  const gaps = [...ev.conflicts.map((c) => `didn't match: ${c.text}`), ...ev.missing.map((m) => `missing: ${m.text}`)]
  return ` Evani.App already checked (no model call): ${checked.replace(/[.\s]+$/, '')}.${gaps.length ? ` ${clip(gaps.join('; '), 400).replace(/[.\s]+$/, '')}.` : ''}`
}

// The help card, saying what was checked and what was missing (the gap in plain words; the
// detail under Details). A card the evidence can't add to is returned as it is.
export function cardWithEvidence(card: HelpCard, ev: DeliveryEvidence): HelpCard {
  if (ev.verdict === 'match') return card
  const gap = evidenceGap(ev)
  const stuck = ev.verdict === 'conflict'
    ? `It finished, but what it reported doesn't match what Evani.App found: ${gap}.`
    : `It finished, but Evani.App couldn't confirm its delivery: ${gap}.`
  return { ...card, stuck, details: [evidenceDetails(ev), card.details].filter(Boolean).join('\n') }
}
