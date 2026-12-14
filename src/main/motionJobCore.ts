// The orchestrator's motion_create_job tool, without Electron (tests: tests/motionCreateJob.test.mjs;
// motion.ts wires it to the real Motion tab).
//
// One call is the same as pressing New in the Motion tab and sending the brief: a new motion folder
// (it appears in the Jobs list), on screen, with its own Motion AI that gets the brief plus the
// target length as its first message (shared/motionDuration.ts motionBriefMessage), so it starts at
// once. Nothing here duplicates that path: it only checks the input, then calls the tab's own steps.
//
// - Duration is required (minutes, or "m:ss"). Missing or unusable: a plain error and nothing is made.
// - Two calls at once never cross: the steps of one job (make, put on screen, send) run one after
//   another per project, so a brief always reaches the motion it was made for.
// - Past the most motions that may work at once (shared/motion.ts), nothing is made.

import { DURATION_HELP, formatDuration, isTargetSeconds, motionBriefMessage, parseDuration } from '../shared/motionDuration'
import { motionTitleFromBrief } from '../shared/motion'

export interface MotionJobArgs {
  title?: unknown
  brief?: unknown
  duration_minutes?: unknown
  openai_model?: string
  effort?: string
}

export type ParsedMotionJob = { ok: true; title: string; brief: string; seconds: number } | { ok: false; error: string }

const squash = (s: unknown, n: number): string => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

// Minutes as a number (1.5 is 90 seconds), or text as the form takes it ("3", "1:30").
export function secondsFromMinutes(raw: unknown): { ok: true; seconds: number } | { ok: false; error: string } {
  const need = `Say how long the video should be: pass duration_minutes (a number of minutes such as 3 or 1.5, or "m:ss" such as "1:30"). No motion was made.`
  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) return { ok: false, error: need }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return { ok: false, error: `duration_minutes must be more than 0 minutes. ${need}` }
    const seconds = Math.round(raw * 60)
    if (!isTargetSeconds(seconds)) return { ok: false, error: `The video needs to be at least ${formatDuration(5)} long (that is ${(5 / 60).toFixed(2)} minutes). No motion was made.` }
    return { ok: true, seconds }
  }
  if (typeof raw === 'string') {
    const r = parseDuration(raw)
    return r.ok ? r : { ok: false, error: `${r.error} (duration_minutes: ${DURATION_HELP}) No motion was made.` }
  }
  return { ok: false, error: need }
}

export function parseMotionJob(args: MotionJobArgs): ParsedMotionJob {
  const brief = String(args?.brief ?? '').trim().slice(0, 8000)
  if (!brief) return { ok: false, error: 'Give the brief: what the film is about (brief). No motion was made.' }
  const d = secondsFromMinutes(args?.duration_minutes)
  if (!d.ok) return d
  // A short working title; the UI derives it from the brief the same way.
  const title = squash(args?.title, 120) || squash(motionTitleFromBrief(brief) || brief, 120)
  return { ok: true, title, brief, seconds: d.seconds }
}

export interface MotionJobDeps {
  // 'direct': the tab's own Motion AI builds it. 'orchestrator': this project uses another account or
  // provider, where the tab's AI is not used and a worker builds it with motion_open / motion_write.
  mode(args: MotionJobArgs): 'direct' | 'orchestrator'
  // A refusal when the most motions already work (null: it may start).
  limit(): string | null
  // The motion folder (it joins the Jobs list), then on screen with its own Motion AI ready.
  // The brief also chooses its music (motionMusicCore.ts).
  make(title: string, seconds: number, brief: string, args: MotionJobArgs): Promise<{ slug: string; title: string }> | { slug: string; title: string }
  // The brief to that motion's own AI: it starts working.
  start(slug: string, message: string): Promise<{ ok: true } | { ok: false; error: string }> | { ok: true } | { ok: false; error: string }
}

export type MotionJobResult =
  | { ok: true; id: string; title: string; seconds: number; status: 'started' | 'created' }
  | { ok: false; error: string; id?: string }

export function createMotionJobMaker(deps: MotionJobDeps) {
  // One at a time per maker (the tab has one project's worth of steps in flight at once).
  let tail: Promise<unknown> = Promise.resolve()
  return function createJob(args: MotionJobArgs): Promise<MotionJobResult> {
    const p = parseMotionJob(args)
    if (!p.ok) return Promise.resolve({ ok: false, error: p.error })
    const run = async (): Promise<MotionJobResult> => {
      const direct = deps.mode(args) === 'direct'
      if (direct) {
        const full = deps.limit()
        if (full) return { ok: false, error: `${full} No motion was made.` }
      }
      const made = await deps.make(p.title, p.seconds, p.brief, args)
      if (!direct) return { ok: true, id: made.slug, title: made.title, seconds: p.seconds, status: 'created' }
      const s = await deps.start(made.slug, motionBriefMessage(p.brief, p.seconds))
      if (!s.ok) return { ok: false, id: made.slug, error: `The motion ${made.slug} was made (it is in the Jobs list) but could not start: ${s.error}` }
      return { ok: true, id: made.slug, title: made.title, seconds: p.seconds, status: 'started' }
    }
    const next = tail.then(run, run)
    tail = next.catch(() => {})
    return next
  }
}

// What the orchestrator reads back.
export function motionJobReply(r: MotionJobResult & { ok: true }, note?: string): string {
  const length = `${formatDuration(r.seconds)} target`
  if (r.status === 'started') {
    return `Motion job started. id: ${r.id}; title: "${r.title}"; ${length}; status: started (its own Motion AI is working on it now). It is in the Evani.Motion tab's Jobs list and on screen there. Check it with motion_status while it is on screen, or motion_open with slug "${r.id}" to bring it back; the Motion AI may ask the user questions in that tab.${note ? ` ${note}` : ''}`
  }
  return `Motion job created but NOT started. id: ${r.id}; title: "${r.title}"; ${length}; status: created. It is in the Evani.Motion tab's Jobs list and on screen, but this project sends the Motion tab's prompts to the orchestrator instead of the tab's own AI, so no Motion AI is running. Have a worker build it: motion_open with slug "${r.id}", then motion_write.${note ? ` ${note}` : ''}`
}
