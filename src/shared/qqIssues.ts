// Both the text and visual review loops compare questions and pass the
// same issue fields back to a helper. Neither loop needs to initialize the other.
import type { QQIssue } from './qqLoop'

export function qqWorkerIssue(i: QQIssue) {
  return {
    id: i.id,
    severity: i.severity,
    area: i.area,
    ...(i.expectation ? { expectation: i.expectation } : {}),
    ...(i.delivered ? { delivered: i.delivered } : {}),
    ...(i.gap ? { gap: i.gap } : {}),
    ...(i.evidence ? { evidence: i.evidence } : {}),
    problem: i.problem,
    expected: i.expected,
    verify: i.verify,
    ...(i.reasoning ? { reasoning: i.reasoning } : {}),
    ...(i.correction ? { correction: i.correction } : {})
  }
}

export const normalizedIssue = (t: string) => String(t ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

// The same question to the owner, however it's worded: the same words once normalised, or most of the
// shorter one's content words in the other (a rough stem: "rocks"/"rock", "lighting"/"light"). A reviewer
// words a question afresh each round; matching only exact words asked the owner twice.
const STOP = new Set(['the', 'and', 'for', 'are', 'was', 'with', 'that', 'this', 'its', 'too', 'not', 'but', 'has', 'have', 'from', 'into', 'than', 'then', 'should', 'would', 'could', 'make', 'made', 'more', 'less', 'very', 'any', 'all', 'one', 'there', 'their', 'they', 'them', 'what', 'when', 'which', 'while', 'will', 'can', 'does', 'did', 'been', 'being', 'also', 'only', 'just', 'still', 'now', 'use', 'used', 'uses', 'user', 'owner'])
const stem = (w: string) => w.replace(/(ings|ing|ed|es|s)$/, '') || w
const words = (t: string): Set<string> => new Set(normalizedIssue(t).split(' ').filter((w) => w.length >= 3 && !STOP.has(w)).map(stem))
export function qqSameQuestion(a: string, b: string): boolean {
  if (!normalizedIssue(a) || !normalizedIssue(b)) return false
  if (normalizedIssue(a) === normalizedIssue(b)) return true
  const x = words(a), y = words(b)
  const shared = [...x].filter((w) => y.has(w)).length
  return shared >= 2 && shared / Math.min(x.size, y.size) >= 0.6
}
