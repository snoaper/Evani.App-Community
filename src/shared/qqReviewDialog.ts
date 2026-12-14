// What the paged review dialog (src/renderer/src/components/ReviewDetailDialog.tsx) shows and allows, worked out from a
// card and its saved review (QQ-19, the Evani Bible: src/shared/bible/stages.ts). Pure and Electron-free, so the tests
// can check every state without a window: which page it opens on, the header's counts and badge, each page's position
// words, the final button's state and words, and what was sent once it went.
//
// The pages, summary and hand-off themselves come from qqReviewView (src/shared/qqReviewDetail.ts, part 1 of the redesign).

import type { AskRequest } from './askUser'
import { QQ_ASK_KEY_PREFIX, type QQReviewDetail, type QQReviewSent, type QQReviewView } from './qqReviewDetail'
import type { QQDecisions, QQFindingView, QQReviewPage } from './qqFindings'

// 'decide': a QQloop question card with findings that need the owner: Apply change / Keep current and the one final send.
// 'view': anything else with a review behind it (a stop card, a Code review card with nothing to decide): the same pages
// to look through, and the card's own choices at the foot, as before.
export type QQDialogMode = 'decide' | 'view'
export function qqDialogMode(r: Pick<AskRequest, 'source' | 'key'>, view: Pick<QQReviewView, 'summary'>): QQDialogMode {
  return r.source === 'qqloop' && !!r.key?.startsWith(QQ_ASK_KEY_PREFIX) && view.summary.needDecision > 0 ? 'decide' : 'view'
}

// Decisions can still change: the card waits and the batch hasn't gone.
export const qqDialogOpen = (r: Pick<AskRequest, 'state'>, d: Pick<QQReviewDetail, 'sent'>): boolean => r.state === 'pending' && !d.sent

// Opening (or reopening) goes to the first page still waiting for a decision; with none waiting, the first page.
export function qqStartPage(pages: readonly Pick<QQReviewPage, 'needsDecision' | 'decision'>[]): number {
  const at = pages.findIndex((p) => p.needsDecision && !p.decision)
  return at < 0 ? 0 : at
}

// The next page still waiting after `from` (wrapping round), or -1 when none is.
export function qqNextOpenPage(pages: readonly Pick<QQReviewPage, 'needsDecision' | 'decision'>[], from: number): number {
  for (let k = 1; k <= pages.length; k++) {
    const i = (from + k) % pages.length
    if (pages[i].needsDecision && !pages[i].decision) return i
  }
  return -1
}

// The header: "Visual Review", "Review 2 of 2 · 8 findings", the badge, and the running tally.
export interface QQDialogHeader {
  title: string
  sub: string
  levels: string // "1 critical, 5 minor, 2 informational"
  badge?: { text: string; tone: 'attention' | 'done' }
  tally?: { apply: number; kept: number; toDecide: number; line: string }
}
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`
export function qqDialogHeader(kind: QQReviewDetail['kind'], view: Pick<QQReviewView, 'rounds' | 'summary'>, mode: QQDialogMode): QQDialogHeader {
  const s = view.summary
  const sub = [view.rounds ? `Review ${view.rounds.used} of ${view.rounds.cap}` : '', plural(s.total, 'finding', 'findings')].filter(Boolean).join(' · ')
  const levels = (['critical', 'minor', 'informational'] as const).filter((l) => s[l]).map((l) => `${s[l]} ${l}`).join(', ')
  const header: QQDialogHeader = { title: kind === 'code' ? 'Code Review' : 'Visual Review', sub, levels }
  if (mode !== 'decide') return header
  header.badge = s.awaiting ? { text: `${s.awaiting} need${s.awaiting === 1 ? 's' : ''} attention`, tone: 'attention' } : { text: 'All decided', tone: 'done' }
  header.tally = { apply: s.applied, kept: s.kept, toDecide: s.awaiting, line: `${s.applied} to apply · ${s.kept} kept · ${s.awaiting} to decide` }
  return header
}

// Where a page sits: "Finding 3 of 8 · Weather effects", or for a group "Findings 1–3 of 8 · Weather effects".
export function qqPagePosition(pages: readonly Pick<QQReviewPage, 'kind' | 'title' | 'findings'>[], index: number, total: number): string {
  const before = pages.slice(0, index).reduce((n, p) => n + p.findings.length, 0)
  const page = pages[index]
  if (!page) return ''
  const n = page.findings.length
  const where = n > 1 ? `Findings ${before + 1}–${before + n} of ${total}` : `Finding ${before + 1} of ${total}`
  const category = page.kind === 'group' ? `${n} related findings` : page.findings[0]?.groupName
  return [where, category].filter(Boolean).join(' · ')
}

// What a screen reader hears when the page changes.
export function qqPageAnnouncement(page: Pick<QQReviewPage, 'title' | 'levelWords' | 'needsDecision' | 'decision'>, index: number, count: number): string {
  const state = !page.needsDecision ? 'nothing to decide' : page.decision === 'apply' ? 'change applied' : page.decision === 'keep' ? 'kept as it is' : page.decision === 'mixed' ? 'decided finding by finding' : 'needs your decision'
  return `Page ${index + 1} of ${count}: ${page.title}, ${page.levelWords}, ${state}.`
}

// A page dot's state and name.
export function qqDotState(page: Pick<QQReviewPage, 'needsDecision' | 'decision'>): 'open' | 'decided' | 'info' {
  return !page.needsDecision ? 'info' : page.decision ? 'decided' : 'open'
}

// A finding's own state on a group page's row.
export function qqFindingState(f: Pick<QQFindingView, 'handling' | 'key'>, decisions: QQDecisions): string {
  if (f.handling === 'info') return 'For your information'
  if (f.handling === 'auto') return 'Handled without you'
  const d = decisions[f.key]
  return d === 'apply' ? 'Apply change' : d === 'keep' ? 'Keep current' : 'To decide'
}

// The one final button: off, saying how many decisions are left, until every finding that needs one has one; then
// "Send N approved changes", or "Finish" when everything was kept (nothing will be sent, and it says so).
export interface QQSendButton {
  enabled: boolean
  label: string
  hint: string
}
export function qqSendButton(view: Pick<QQReviewView, 'batch'>): QQSendButton {
  const b = view.batch
  if (!b.ready) return { enabled: false, label: 'Send approved changes', hint: `${plural(b.awaiting, 'decision', 'decisions')} left before you can send.` }
  const n = b.applied.length
  if (!n) return { enabled: true, label: 'Finish', hint: 'You kept everything as it is, so nothing will be sent.' }
  return { enabled: true, label: `Send ${plural(n, 'approved change', 'approved changes')}`, hint: `Sends ${n === 1 ? 'it' : `all ${n}`} to the helper together. Nothing kept is sent.` }
}

// After the send: the titles of what went and what was kept, for the dialog's result panel.
export function qqSentLists(view: Pick<QQReviewView, 'findings'>, sent: QQReviewSent): { applied: string[]; kept: string[] } {
  const title = (k: string) => view.findings.find((f) => f.key === k)?.title ?? k
  return { applied: sent.applied.map(title), kept: sent.kept.map(title) }
}

