// The length a user asks for when they start a new motion (Motion tab, new-motion form). Pure: no DOM,
// no Electron, no Node. tests/motionDuration.test.mjs.
//
// The user types minutes and seconds as m:ss ("95:23" is 95 minutes 23 seconds); a plain whole number is
// whole minutes ("3" is 3:00). There is no upper limit. The ONE conversion is parseDuration(): text in,
// whole SECONDS out. Everything stored or sent on (motion.json "targetSeconds", the IPC call, the
// prompt) is whole seconds; formatDuration() turns them back into m:ss for the screen and the prompt.
//
// It is a TARGET for the planner, not a promise: the producer plans to it and says so when it can't.

export const MOTION_MIN_TARGET_SECONDS = 5 // 0:05, the shortest film worth planning
export const MOTION_FLOW_SECONDS = 600 // long films are produced in flows of about 10 minutes each

export type DurationResult = { ok: true; seconds: number } | { ok: false; error: string }

export const DURATION_HELP = 'Use minutes:seconds, for example 1:30 or 95:23. A whole number such as 3 means 3 minutes.'

const FORMAT = /^(\d{1,9})(?::(\d{2}))?$/

// "1:30" -> 90; "95:23" -> 5723; "3" -> 180. Anything else is refused with a plain reason.
export function parseDuration(input: unknown): DurationResult {
  const raw = typeof input === 'string' ? input.trim() : ''
  if (!raw) return { ok: false, error: 'Enter how long the video should be, as minutes:seconds (for example 3:00).' }
  const m = FORMAT.exec(raw)
  if (!m) return { ok: false, error: DURATION_HELP }
  const minutes = Number(m[1])
  const secs = m[2] === undefined ? 0 : Number(m[2])
  if (secs > 59) return { ok: false, error: 'Seconds must be 00 to 59, for example 2:45.' }
  const seconds = minutes * 60 + secs
  if (!Number.isSafeInteger(seconds)) return { ok: false, error: DURATION_HELP }
  if (seconds < MOTION_MIN_TARGET_SECONDS) return { ok: false, error: `The video needs to be at least ${formatDuration(MOTION_MIN_TARGET_SECONDS)} long.` }
  return { ok: true, seconds }
}

// A stored or sent length: whole seconds, at least the minimum. (Main checks what the screen sends.)
export const isTargetSeconds = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= MOTION_MIN_TARGET_SECONDS

// 5723 -> "95:23"; 90 -> "1:30"; 5 -> "0:05".
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

// How many flows of about ten minutes a film needs (1 for anything up to about 15 minutes).
export const flowCount = (seconds: number): number => Math.max(1, Math.round(seconds / MOTION_FLOW_SECONDS))

// The line that goes with the user's brief to Motion AI (and into the first message of a thread).
export function targetLengthLine(seconds: number): string {
  const label = formatDuration(seconds)
  const base = `Target length: ${label} (${seconds} seconds), set by the user as a required input. Plan to it as a target, not an exact promise: if the content needs a bit more or less, say so and why.`
  if (seconds <= MOTION_FLOW_SECONDS * 1.5) return base
  const n = flowCount(seconds)
  return `${base} That is long, so produce it in ${n} flows of about 10 minutes each: plan the whole film in storyboard.md first, then take the flows one at a time (scenes, build, check), and join them at the end.`
}

// What Motion AI receives as the first message of a new motion.
export const motionBriefMessage = (brief: string, seconds: number): string => `${String(brief ?? '').trim()}\n\n${targetLengthLine(seconds)}`
