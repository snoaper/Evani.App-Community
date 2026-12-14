// Evani Live › Planner › Schedule on YouTube, without Electron (liveStream.ts uses it; tests fake `fetch`).
// The owner's request (8 Dec 2026): "if you have a planner, you can click it and say whether or not to schedule
// it on YouTube". Each step runs only from the owner's own click, after the planner's plain review:
//
//   - schedule: a scheduled live event (liveBroadcasts.insert with scheduledStartTime) from the plan's time,
//     title, description and privacy, starting and ending itself with the picture (enableAutoStart/AutoStop);
//     its category and tags (videos.update) and its thumbnail (thumbnails.set) when the plan has one ready;
//   - update: the plan's new time, words, privacy or thumbnail sent to the same event (liveBroadcasts.update);
//   - unschedule: the event removed (liveBroadcasts.delete) only while it is still upcoming. One that has run
//     keeps its video on YouTube and is only unlinked; one that is live is refused;
//   - reschedule: a fresh scheduled event (as schedule) for a plan whose event has run, is live or is gone; the
//     plan is relinked to it and the old event is left exactly as it is (remembered as prevBroadcastId);
//   - check: how each scheduled plan's event stands on YouTube now (liveBroadcasts.list by id, 1 unit).
//
// Going live later uses that same event (liveStream.ts: Load today's plan sets This stream's useBroadcast; the
// go-live binds it to the stream and YouTube starts it, or a transition does). The sign-in's scope
// (https://www.googleapis.com/auth/youtube) covers all of these, so no new sign-in is needed.

import { SCHEDULE_LEAD_MS, type PlanPrivacy, type PlannedStream, type RemoteEvent } from '../shared/liveShow'
import { createBroadcast, deleteBroadcast, getBroadcast, getBroadcasts, setThumbnail, setVideoDetails, updateScheduled, YtError, type YtBroadcast, type YtClient, type YtLatency } from './youtubeLiveCore'

export interface PlanYtDeps {
  yt: YtClient
  settings: { privacy: PlanPrivacy; latency: YtLatency; dvr: boolean; madeForKids: boolean; record: boolean }
  categoryId: string | null
  /** The plan's thumbnail when it is on disk and usable: its bytes and stamp (null: none or not ready). */
  thumb: (plan: PlannedStream) => { data: Uint8Array; stamp: string } | null
  now: () => number
}

export type PlanYtResult = { ok: true; plan: PlannedStream; words: string; problem?: string } | { ok: false; error: string; removed?: boolean; plan?: PlannedStream }

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const UPCOMING = ['created', 'ready']
const ON_AIR = ['live', 'liveStarting', 'testing', 'testStarting']

const whenWords = (at: number) => new Date(at).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

// the event as YouTube has it now; null when YouTube no longer has it (an empty answer or "not found")
async function lookUp(yt: YtClient, id: string): Promise<YtBroadcast | null> {
  try {
    return await getBroadcast(yt, id)
  } catch (e) {
    if (e instanceof YtError && e.status === 404) return null
    throw e
  }
}

async function sendThumb(d: PlanYtDeps, plan: PlannedStream, id: string): Promise<{ stamp: string | null; problem?: string }> {
  const t = plan.thumbnail ? d.thumb(plan) : null
  if (!t) return { stamp: null }
  try {
    await setThumbnail(d.yt, id, t.data)
    return { stamp: t.stamp }
  } catch (e) {
    return { stamp: null, problem: `The thumbnail wasn’t sent: ${errText(e)}` }
  }
}

/** Schedule on YouTube: one new scheduled event for the plan. Refused when it is already scheduled. */
export async function schedulePlan(plan: PlannedStream, d: PlanYtDeps): Promise<PlanYtResult> {
  if (plan.broadcastId) return { ok: false, error: 'It’s already scheduled on YouTube.' }
  if (plan.at < d.now() + SCHEDULE_LEAD_MS) return { ok: false, error: 'Pick a time at least a few minutes from now.' }
  if (!plan.title.trim()) return { ok: false, error: 'Give it a title first.' }
  const privacy = plan.privacy ?? d.settings.privacy
  let b: YtBroadcast
  try {
    b = await createBroadcast(d.yt, { title: plan.title, description: plan.description, privacy, latency: d.settings.latency, dvr: d.settings.dvr, madeForKids: d.settings.madeForKids, record: d.settings.record, startAt: new Date(plan.at) })
  } catch (e) {
    if (!d.settings.dvr || !(e instanceof YtError) || e.status !== 400) return { ok: false, error: errText(e) }
    // YouTube may not allow rewind with this delay setting: scheduled without it
    try {
      b = await createBroadcast(d.yt, { title: plan.title, description: plan.description, privacy, latency: d.settings.latency, dvr: false, madeForKids: d.settings.madeForKids, record: d.settings.record, startAt: new Date(plan.at) })
    } catch (e2) {
      return { ok: false, error: errText(e2) }
    }
  }
  const problems: string[] = []
  if (plan.tags.length || d.categoryId) await setVideoDetails(d.yt, b.id, { title: plan.title, description: plan.description, categoryId: d.categoryId ?? '20', tags: plan.tags }).catch((e) => problems.push(`The tags weren’t set: ${errText(e)}`))
  const th = await sendThumb(d, plan, b.id)
  if (th.problem) problems.push(th.problem)
  const next: PlannedStream = { ...plan, broadcastId: b.id, privacy, yt: { at: plan.at, title: plan.title, description: plan.description, privacy, thumb: th.stamp, sentAt: d.now() } }
  return { ok: true, plan: next, words: `Scheduled on YouTube for ${whenWords(plan.at)}.`, ...(problems.length ? { problem: problems.join(' ') } : {}) }
}

/**
 * Re-schedule (the owner, 8 Dec 2026: "I started it way early and stopped it, so I just need to re-schedule it"):
 * a fresh scheduled event for a plan whose linked event has run, is on air or is gone from YouTube, made by the
 * same steps as Schedule on YouTube (its title, description, tags, thumbnail and privacy). The plan is relinked to
 * the new event and remembers the old one only as `prevBroadcastId`: the old event and its video are never
 * changed or deleted (nothing is sent for it but one look-up). An event that is still upcoming is refused: Update
 * changes that one, so no second event is made beside it.
 */
export async function reschedulePlan(plan: PlannedStream, d: PlanYtDeps): Promise<PlanYtResult> {
  const old = plan.broadcastId
  if (!old) return schedulePlan(plan, d)
  if (plan.at < d.now() + SCHEDULE_LEAD_MS) return { ok: false, error: 'Pick a time at least a few minutes from now.' }
  if (!plan.title.trim()) return { ok: false, error: 'Give it a title first.' }
  let was: YtBroadcast | null
  try {
    was = await lookUp(d.yt, old)
  } catch (e) {
    return { ok: false, error: `Couldn’t check the earlier event on YouTube, so nothing was made: ${errText(e)}` }
  }
  if (was && UPCOMING.includes(was.life)) return { ok: false, error: 'Its YouTube event is still scheduled and hasn’t run, so use “Update the YouTube event” to change its time instead.' }
  const res = await schedulePlan({ ...plan, broadcastId: null, yt: null }, d)
  if (!res.ok) return res
  const kept = was ? 'The earlier event stays on your channel as it is.' : 'The earlier event was already gone from YouTube.'
  return { ...res, plan: { ...res.plan, prevBroadcastId: old }, words: `${res.words} ${kept}` }
}

/** Update the YouTube event: the plan's time, title, description, privacy and (when it changed) thumbnail. */
export async function updatePlanEvent(plan: PlannedStream, d: PlanYtDeps): Promise<PlanYtResult> {
  if (!plan.broadcastId) return { ok: false, error: 'It isn’t scheduled on YouTube.' }
  if (plan.at < d.now() + SCHEDULE_LEAD_MS) return { ok: false, error: 'Pick a time at least a few minutes from now.' }
  let now: YtBroadcast | null
  try {
    now = await lookUp(d.yt, plan.broadcastId)
  } catch (e) {
    return { ok: false, error: errText(e) }
  }
  if (!now || now.life === 'revoked') return { ok: false, removed: true, error: 'That event was removed on YouTube, so there’s nothing to update. Schedule it again if you want it back.' }
  if (!UPCOMING.includes(now.life)) return { ok: false, error: ON_AIR.includes(now.life) ? 'It’s live on YouTube right now, so it can’t be changed from the planner.' : 'That event has already run on YouTube, so it can’t be changed.' }
  const privacy = plan.privacy ?? plan.yt?.privacy ?? d.settings.privacy
  try {
    await updateScheduled(d.yt, plan.broadcastId, { title: plan.title, description: plan.description, startAt: new Date(plan.at), privacy })
  } catch (e) {
    return { ok: false, error: errText(e) }
  }
  const problems: string[] = []
  if (plan.tags.length || d.categoryId) await setVideoDetails(d.yt, plan.broadcastId, { title: plan.title, description: plan.description, categoryId: d.categoryId ?? '20', tags: plan.tags }).catch((e) => problems.push(`The tags weren’t set: ${errText(e)}`))
  let thumb = plan.yt?.thumb ?? null
  const t = plan.thumbnail ? d.thumb(plan) : null
  if (t && t.stamp !== thumb) {
    const th = await sendThumb(d, plan, plan.broadcastId)
    if (th.problem) problems.push(th.problem)
    if (th.stamp) thumb = th.stamp
  }
  const next: PlannedStream = { ...plan, privacy, yt: { at: plan.at, title: plan.title, description: plan.description, privacy, thumb, sentAt: d.now() } }
  return { ok: true, plan: next, words: 'The YouTube event is up to date.', ...(problems.length ? { problem: problems.join(' ') } : {}) }
}

/** Unschedule: the upcoming event removed from YouTube; the plan stays, no longer linked. */
export async function unschedulePlan(plan: PlannedStream, d: PlanYtDeps): Promise<PlanYtResult> {
  if (!plan.broadcastId) return { ok: true, plan: { ...plan, broadcastId: null, yt: null }, words: 'It wasn’t scheduled on YouTube.' }
  const unlinked: PlannedStream = { ...plan, broadcastId: null, yt: null }
  let now: YtBroadcast | null
  try {
    now = await lookUp(d.yt, plan.broadcastId)
  } catch (e) {
    return { ok: false, error: errText(e) }
  }
  if (!now || now.life === 'revoked') return { ok: true, plan: unlinked, words: 'The event was already gone from YouTube. The plan is kept here.' }
  if (ON_AIR.includes(now.life)) return { ok: false, error: 'It’s live on YouTube right now. End the stream first.' }
  // Only an event that never ran is deleted: a finished one is the stream's video, kept on the channel.
  if (now.life === 'complete') return { ok: true, plan: unlinked, words: 'That event has already run, so its video stays on YouTube. The plan is no longer linked to it.' }
  try {
    await deleteBroadcast(d.yt, plan.broadcastId)
  } catch (e) {
    if (!(e instanceof YtError && e.status === 404)) return { ok: false, error: errText(e) }
  }
  return { ok: true, plan: unlinked, words: 'Removed from YouTube. The plan is kept here.' }
}

/**
 * Going live on a scheduled event (Load today's plan, or Edit details › Use scheduled stream): that same event,
 * with this stream's title and description and the review's privacy, so no second broadcast is made. `gone`: it
 * was removed on YouTube or has already run (a new one is made then, and the owner is told). A failed lookup is
 * asked once more and then stops the start, rather than making a second event beside the scheduled one.
 */
export async function useScheduledBroadcast(yt: YtClient, id: string, want: { title: string; description: string; privacy: PlanPrivacy }): Promise<{ broadcast: YtBroadcast; gone: false } | { broadcast: null; gone: true; life: string | null }> {
  let planned: YtBroadcast | null
  try {
    planned = await getBroadcast(yt, id)
  } catch (e) {
    if (e instanceof YtError && e.status === 404) planned = null
    else {
      try {
        planned = await getBroadcast(yt, id)
      } catch (e2) {
        if (e2 instanceof YtError && e2.status === 404) planned = null
        else throw new YtError(`Couldn’t reach your scheduled YouTube event, so nothing was started: ${errText(e2)}`, e2 instanceof YtError ? e2.status : 0, 'scheduledLookup')
      }
    }
  }
  if (!planned || !UPCOMING.includes(planned.life)) return { broadcast: null, gone: true, life: planned?.life ?? null }
  let b: YtBroadcast = planned
  // best effort: YouTube keeps the scheduled words if these don't go through, and the stream still starts
  try {
    b = (await updateScheduled(yt, id, { title: want.title, description: want.description, startAt: new Date(Date.parse(planned.scheduledStart ?? '') > 0 ? Date.parse(planned.scheduledStart as string) : Date.now()), privacy: want.privacy })) ?? { ...planned, title: want.title, description: want.description, privacy: want.privacy }
  } catch {
    b = planned
  }
  return { broadcast: b, gone: false }
}

/** How each scheduled plan's event stands on YouTube (one call for up to 50). */
export async function checkPlanEvents(plans: readonly PlannedStream[], yt: YtClient): Promise<Map<string, RemoteEvent | null>> {
  const ids = plans.map((p) => p.broadcastId).filter((x): x is string => !!x)
  const found = await getBroadcasts(yt, ids)
  const out = new Map<string, RemoteEvent | null>()
  for (const [id, b] of found) out.set(id, b ? { life: b.life, title: b.title, scheduledStart: b.scheduledStart, privacy: b.privacy } : null)
  return out
}

/** The plans worth checking: linked ones from two days ago on, soonest first, at most 50. */
export function plansToCheck(plans: readonly PlannedStream[], now: number): PlannedStream[] {
  return plans
    .filter((p) => p.broadcastId && p.at >= now - 2 * 86_400_000)
    .sort((a, b) => a.at - b.at)
    .slice(0, 50)
}
