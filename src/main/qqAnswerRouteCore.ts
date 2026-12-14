// Where the owner's answer on a QQloop question card goes, and whether it goes at all (Electron-free).
//
// 2026-11-04 (Evani.Dev, rock lighting): a shared review's card was answered, and the answer went to
// every task thread of the prompt, archived ones too, which woke an old worker; the same question,
// worded afresh by a later round, got a second card and the opposite answer ("keep it", then "make it").
// Now: one answer, to the one thread that asked (followed to the helper carrying it on), never to an
// archived one; and a question already answered never gets the opposite answer from Evani.App.
import { qqSameQuestion } from '../shared/qqLoop'

export type QQAnswerRun = { id: string; archived?: unknown; continues?: string }

export type QQAnswerTarget = { to: string; why?: undefined } | { to: null; why: string }

// builderId: the review's builder (a worker run, the orchestrator, or a shared review's prompt key).
// asker: for a shared review, the worker that asked for it (from the card's key; cards raised before
// this fix carry none, and then nobody is guessed at).
export function qqAnswerTarget(o: { builderId: string; shared: boolean; asker?: string; orchestrator: string; runs: readonly QQAnswerRun[] }): QQAnswerTarget {
  if (!o.shared && o.builderId === o.orchestrator) return { to: o.orchestrator }
  const start = o.shared ? o.asker : o.builderId
  if (!start) return { to: null, why: 'this shared review card names no asking thread' }
  // Carried on by a fresh helper: the newest one in that line has the work (and the loop) now.
  let id = start
  const seen = new Set([id])
  for (;;) {
    const next = [...o.runs].reverse().find((r) => r.continues === id && !seen.has(r.id))
    if (!next) break
    seen.add(next.id)
    id = next.id
  }
  const run = o.runs.find((r) => r.id === id)
  if (!run) return { to: null, why: 'its thread is gone' }
  if (run.archived) return { to: null, why: 'its thread is archived' }
  return { to: id }
}

// The answers already sent, by review (project and builder): one question, one answer. A later card on
// the same question (however it's worded) can't send the opposite. Only the owner's own answer can
// change what Evani.App decided while they were away (the owner has the last word).
type Decision = { texts: string[]; yes: boolean; owner: boolean }

export function createQQDecisions() {
  const byReview = new Map<string, Decision[]>()
  return {
    decide(review: string, issue: { problem: string; expected: string }, yes: boolean, owner: boolean): { send: boolean; why?: string } {
      const list = byReview.get(review) ?? []
      const texts = [issue.problem, issue.expected].filter(Boolean)
      const earlier = list.find((d) => d.texts.some((a) => texts.some((b) => qqSameQuestion(a, b))))
      if (!earlier) {
        list.push({ texts, yes, owner })
        byReview.set(review, list.slice(-100))
        return { send: true }
      }
      if (earlier.yes === yes) return { send: false, why: 'the same answer to this question was already sent' }
      if (owner && !earlier.owner) {
        Object.assign(earlier, { yes, owner, texts: [...new Set([...earlier.texts, ...texts])] })
        return { send: true }
      }
      return { send: false, why: `this question was already answered ${earlier.yes ? 'yes' : 'no'}${earlier.owner ? ' by the owner' : ''}; the opposite answer isn't sent` }
    }
  }
}

// The card's key carries the review, round and issue; a shared review's also carries who asked.
// Keys raised before (four parts) still read: no asker.
export function qqAskParts(parts: unknown): { projectId: string; builderId: string; sub: number; id: string; asker?: string } | null {
  if (!Array.isArray(parts) || parts.length < 4) return null
  const [projectId, builderId, sub, id, asker] = parts
  if (typeof projectId !== 'string' || typeof builderId !== 'string' || typeof id !== 'string') return null
  return { projectId, builderId, sub: Number(sub), id, ...(typeof asker === 'string' && asker ? { asker } : {}) }
}
