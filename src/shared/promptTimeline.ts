import { MILESTONE_TYPES, lookWords, shapeOf, type MilestoneTimes, type MilestoneType, type NodeLook, type PlanNode, type PlanView } from './milestones'
import { asDecided, countedThreads, dispatchOpen, missingWorkers, ownDeliveryCheckOpen, promptProgress, type PromptGroup, type PromptFacts } from './promptGroups'
import type { AgentRun } from './types'
import { stageBlockerKind } from './promptStages'
import type { HandoverMarker } from './handoverMark'

// Presentation only: existing shared decisions + observed child plans + delivery
// evidence. This is never submitted, persisted as a plan, or assigned to a parent.
export function promptTimeline(shown: PromptGroup, facts: PromptFacts, viewOf: (run: AgentRun) => PlanView | null) {
  const progress = promptProgress(shown, facts)
  // Its own request's record decides its stages (promptGroups.ts ownSubmission): another request's job
  // shown here never gets a stage of a request whose own jobs are all archived.
  const group = asDecided(shown)
  const stages = group.submission?.stages
  const nodes: PlanNode[] = [], segments: number[] = [], times: MilestoneTimes[] = []
  const add = (type: MilestoneType, label: string, look: NodeLook, fill = look === 'done' ? 1 : 0) => {
    nodes.push({ type, label, look, tip: `${label} — ${lookWords(look)}` })
    segments.push(fill)
    times.push({})
  }
  if (stages && stages.research !== 'off') add('research', 'Shared research', stages.research === 'selected' || stages.researchSettled ? 'done' : stages.research === 'skipped' ? 'skipped' : 'waiting', stages.research === 'pending' ? 0 : 1)
  if (stages && stages.concept !== 'off') add('plan', 'Shared concept', stages.concept === 'approved' || stages.conceptSettled ? 'done' : stages.concept === 'rejected' ? 'blocked' : 'waiting')
  const childOffset = nodes.length
  const counted = countedThreads(group)
  const views = counted.map(t => viewOf(t.head))
  const single = counted.length === 1 ? views[0] : null
  if (single) {
    nodes.push(...single.nodes)
    segments.push(...single.segments.map((fill, i) => single.nodes[i].look === 'skipped' ? 0 : fill))
    // Its worker's recorded step times go with its nodes (the shared stages and Delivery have none).
    times.push(...single.nodes.map((_, i) => single.times?.[i] ?? {}))
  } else if (counted.length > 1) {
    // Only types actually present in these workers' plans. No guessed future
    // workers or invented build/test/release sequence. Children keep full plans.
    for (const type of MILESTONE_TYPES) {
      const entries = views.flatMap(view => view?.nodes.flatMap((node, i) => node.type === type ? [{ node, fill: view.segments[i] ?? 0 }] : []) ?? [])
      if (!entries.length) continue
      const done = entries.filter(e => e.node.look === 'done').length
      const look = done === entries.length ? 'done' : (['waiting', 'blocked', 'stopped', 'current', 'todo', 'skipped'] as NodeLook[]).find(l => entries.some(e => e.node.look === l))!
      add(type, `${shapeOf(type).name} · ${done} of ${entries.length} milestones done`, look,
        entries.reduce((sum, e) => sum + (e.node.look === 'skipped' ? 0 : e.fill), 0) / entries.length)
    }
  }

  const missing = missingWorkers(group, facts).length > 0
  const coordinating = dispatchOpen(group, facts)
  const delivered = progress.total > 0 && progress.delivered === progress.total && !missing && !coordinating && group.submission?.state !== 'failed'
  const replyDone = !progress.total && !!group.submission?.replyFinished && !missing && group.submission.state !== 'failed'
  // Blocked means nobody can move forward without you. While any child is working,
  // queued or awaiting continuation (section working/awaiting), delivery is just waiting.
  const outstanding = progress.total - progress.delivered
  const moving = ['working', 'awaiting'].includes(progress.section) && outstanding > 0
  // Finished tasks whose checks haven't come in yet (promptGroups.ts awaitingChecks) are waiting, not
  // blocked: the same neutral look as other waiting, "waiting for checks". A failed check, a card shown
  // to you, a missing worker or a failed request still reads blocked.
  const checks = !!progress.awaitingChecks && !missing && !coordinating
  const deliveryLook: NodeLook = delivered || replyDone ? 'done' : progress.section === 'waiting' || moving || checks ? 'waiting'
    : missing || progress.section === 'failed' || progress.section === 'archived' ? 'blocked'
    : group.submission?.state === 'queued' ? 'todo' : 'current'
  // All local milestones can finish while checks, history or dispatch are still
  // unresolved. Keep that real lifecycle state visible rather than painting 100%.
  add('other', progress.total ? `Delivery · ${progress.delivered} of ${progress.total} tasks confirmed` : progress.summary, deliveryLook)
  if (moving && deliveryLook === 'waiting') nodes[nodes.length - 1].tip = `${nodes[nodes.length - 1].label} — waiting on ${outstanding} task${outstanding === 1 ? '' : 's'}`
  else if (checks && deliveryLook === 'waiting') nodes[nodes.length - 1].tip = `${nodes[nodes.length - 1].label} — waiting for checks`
  // The magnifier for each review that ran (passed, issues, capped, re-check, partial). The review of a
  // request lives with the request, not on a worker's run, so the row reads it here (stages.reviewMarks).
  const reviewMarkers: HandoverMarker[] = []
  if (stages && stages.qq !== 'off') {
    // Every task ended and the review nothing runs by itself is the orchestrator's to get going (groupSection.ts): current, not to-do.
    const starting = ['pending', 'stale', 'issues'].includes(stages.qq) && outstanding === 0 && progress.section === 'working'
    const look: NodeLook = stages.qq === 'passed' || stages.qq === 'accepted' ? 'done' : stages.qq === 'reviewing' || starting ? 'current'
      : ['issues', 'capped', 'stale'].includes(stages.qq) ? 'blocked'
      : ['stopped', 'ended'].includes(stages.qq) ? 'stopped'
      : stages.qq === 'skipped' ? 'skipped' : stages.qq === 'paused' ? 'waiting' : 'todo'
    add('review', `Shared QQ · ${stages.qq}`, look)
    if (starting) nodes[nodes.length - 1].tip = `Shared QQ · ${stages.qq} — the orchestrator is getting the review run`
    // "capped — blocked" alone left the owner asking why: say what the cap is and the way on. Its list is in the
    // thread, not on the row (src/shared/cappedReview.ts).
    if (stages.qq === 'accepted') {
      const n = stages.acceptedAsIs?.findings.length ?? stages.openIssues?.length ?? 0
      nodes[nodes.length - 1].tip = `Shared QQ · accepted as is by the owner at the round limit — it did not pass review${n ? `; ${n} finding${n === 1 ? '' : 's'} still open, listed inside the thread` : ''}.`
    }
    if (stages.qq === 'capped') {
      const r = stages.rounds
      nodes[nodes.length - 1].tip = `Shared QQ · capped — ${r ? `its last allowed review round (${r.full} of ${r.cap})` : 'its last allowed review round'} didn't pass, so the review stopped and what it found went to Next steps. Press + by its rounds to allow another round.${stages.openIssues?.length ? '\nWhat it last found is listed inside the thread once its tasks have finished.' : ''}`
    }
  }
  if (stages && stages.qq !== 'off' && stages.reviewMarks?.length) {
    const qqAt = nodes.findIndex(n => n.type === 'review')
    for (const m of stages.reviewMarks) {
      // Where the asking worker's plan bar stood, when this request has one worker; otherwise (or with no
      // plan) just before the shared review's own node.
      const onPlan = !!m.mark && !!single && single.nodes.length > 0
      const milestone = onPlan ? Math.min(Math.max(0, Math.floor(m.mark!.milestone)), single!.nodes.length - 1) + childOffset : Math.max(0, qqAt - 1)
      const fraction = onPlan ? Math.min(1, Math.max(0, Number(m.mark!.fraction) || 0)) : 1
      reviewMarkers.push({ milestone, fraction, tip: m.tip, review: true, partial: m.partial })
    }
  }
  // An authoritative incomplete parent may have additional evidence blockers.
  // While the orchestrator checks it (src/main/threadRecoveryCore.ts "delivery blocked": asked at
  // most twice), it is "being checked", never the red blocked mark; its "can't fix", its tries running
  // out, or a decision of yours (research, concept, QQ) shows it blocked.
  // A shared review that was skipped (nothing changed to review) already shows as its own skipped node:
  // its "Parent QQ is skipped…" line adds no second, red node after it. Before this a finished row under
  // Ready for review ended in "blocked" at 2 of 4 for a step that was rightly skipped.
  const open = stages && stages.qq === 'skipped' ? stages.blockers.filter(b => !b.startsWith('Parent QQ is skipped')) : stages?.blockers ?? []
  if (stages && !stages.complete && (open.length || stages.qq !== 'skipped') && nodes.every(n => n.look === 'done' || n.look === 'skipped')) {
    const checking = progress.section !== 'archived' && ownDeliveryCheckOpen(group) && open.every(b => stageBlockerKind(b) === 'evidence')
    add('other', open.join(' · ') || 'Combined delivery unconfirmed', checking ? 'current' : 'blocked')
    if (checking) nodes[nodes.length - 1].tip = `Delivery — being checked by the orchestrator (${open.join(' · ')})`
  }
  const done = nodes.filter(n => n.look === 'done').length
  const current = nodes.findIndex(n => ['current', 'waiting', 'stopped'].includes(n.look))
  const view: PlanView = {
    nodes, segments, done, total: nodes.length,
    percent: Math.round(100 * segments.reduce((a, b) => a + b, 0) / nodes.length),
    current,
    live: views.some(v => v?.live) || (!!coordinating && !group.threads.length) || stages?.qq === 'reviewing',
    summary: `${done} of ${nodes.length} milestones done · ${progress.summary}`,
    phase: single && current === childOffset + single.current ? single.phase : '',
    times
  }
  return { view, childOffset, childView: single, reviewMarkers }
}
