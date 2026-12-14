// EVANI AI's own schedule tools (create_schedule, change_schedule): turning what
// she heard ("every weekday at 9, run the tests in Gauntlet") into a normal
// schedule, the same kind the Schedules window makes. Pure (type-only imports
// plus shared/schedule.ts), so the main process, EVANI AI's agent and the tests
// share it (tests/tessSchedule.test.mjs).
//
// Her defaults for a new schedule: wait for the project to be idle, run a
// missed time once when Evani.App is next open, tell the user when it finishes,
// and Account 1 (or Account 2 if Account 1 has run out) for every run.

import type { Schedule, ScheduleInput, ScheduleTrigger } from './types'
import { checkSchedule, nextClockTime, parseTime } from './schedule'

export const TESS_REPEATS = ['once', 'daily', 'weekdays', 'weekly', 'hours'] as const
export type TessRepeat = (typeof TESS_REPEATS)[number]

// What EVANI AI passes (as the tool gave it: strings, maybe numbers).
export interface TessScheduleArgs {
  prompt?: unknown
  repeat?: unknown
  time?: unknown
  days?: unknown
  date?: unknown
  every?: unknown
  name?: unknown
}

const HOUR = 60 * 60_000
const pad = (n: number) => String(n).padStart(2, '0')
const text = (v: unknown) => (v === undefined || v === null ? '' : String(v).replace(/\s+/g, ' ').trim())

// "9", "9am", "9.30 pm", "21:30", "0930", "noon", "midnight" -> "HH:MM", or null.
export function parseClock(raw: unknown): string | null {
  const v = text(raw)
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/([ap])\.?m\.?$/, '$1m') // "p.m."
    .replace(/\./g, ':')
  if (!v) return null
  if (v === 'noon' || v === 'midday') return '12:00'
  if (v === 'midnight') return '00:00'
  const m = /^(\d{1,2})(?::(\d{2}))?(am|pm|a|p)?$/.exec(v) ?? /^(\d{2})(\d{2})()$/.exec(v)
  if (!m) return null
  let h = Number(m[1])
  const min = m[2] ? Number(m[2]) : 0
  const half = m[3]?.[0]
  if (half) {
    if (h < 1 || h > 12) return null
    if (half === 'a' && h === 12) h = 0
    if (half === 'p' && h !== 12) h += 12
  }
  if (h > 23 || min > 59) return null
  return parseTime(`${pad(h)}:${pad(min)}`) ? `${pad(h)}:${pad(min)}` : null
}

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']

// Day names ("monday", "Tue", "weekend", "0" = Sunday) -> sorted day numbers, or null if one isn't a day.
export function parseDays(raw: unknown): number[] | null {
  const list = (Array.isArray(raw) ? raw : text(raw).split(/[,;/&]|\band\b/i)).map((d) => text(d).toLowerCase()).filter(Boolean)
  if (!list.length) return null
  const out = new Set<number>()
  for (const d of list) {
    if (d === 'weekend' || d === 'weekends') [0, 6].forEach((n) => out.add(n))
    else if (d === 'weekday' || d === 'weekdays') [1, 2, 3, 4, 5].forEach((n) => out.add(n))
    else if (/^[0-6]$/.test(d)) out.add(Number(d))
    else {
      const word = d.length > 3 ? d.replace(/s$/, '') : d // "mondays", "tues"
      const i = word.length >= 2 ? DAY_NAMES.findIndex((n) => n.startsWith(word)) : -1
      if (i < 0) return null
      out.add(i)
    }
  }
  return [...out].sort((a, b) => a - b)
}

// A one-off's moment: the date (YYYY-MM-DD, "today", "tomorrow") at the time,
// local. No date: the next time that clock time comes round.
function onceAt(date: unknown, time: string, now: number): number | { error: string } {
  const t = parseTime(time)!
  const d = text(date).toLowerCase()
  if (!d) {
    const today = new Date(now)
    const at = new Date(today.getFullYear(), today.getMonth(), today.getDate(), t.h, t.m).getTime()
    return at > now ? at : new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1, t.h, t.m).getTime()
  }
  if (d === 'today' || d === 'tomorrow') {
    const today = new Date(now)
    return new Date(today.getFullYear(), today.getMonth(), today.getDate() + (d === 'tomorrow' ? 1 : 0), t.h, t.m).getTime()
  }
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(d)
  if (!m) return { error: `"${text(date)}" isn't a date: use YYYY-MM-DD, "today" or "tomorrow".` }
  const at = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), t.h, t.m)
  if (at.getMonth() !== Number(m[2]) - 1) return { error: `"${text(date)}" isn't a real date.` }
  return at.getTime()
}

// The trigger for `repeat` (with `fallbackTime` when no time was given).
function triggerFor(repeat: TessRepeat, args: TessScheduleArgs, now: number, fallbackTime?: string): ScheduleTrigger | { error: string } {
  const timeGiven = text(args.time)
  const time = timeGiven ? parseClock(timeGiven) : (fallbackTime ?? null)
  if (timeGiven && !time) return { error: `"${timeGiven}" isn't a time: use one like 09:00, 9am or 21:30.` }
  if (repeat === 'hours') {
    const every = Math.round(Number(args.every ?? 0))
    if (!(every >= 1 && every <= 24 * 7)) return { error: 'For "every N hours", give every: a whole number of hours from 1 to 168.' }
    // From the time given (its next occurrence), or the next whole hour.
    const from = time ? (nextClockTime({ kind: 'daily', time }, now - 1) ?? now) : Math.ceil(now / HOUR) * HOUR
    return { kind: 'hours', every, from }
  }
  if (!time) return { error: `A ${repeat === 'once' ? 'one-off' : repeat} schedule needs a time, like 09:00.` }
  if (repeat === 'once') {
    const at = onceAt(args.date, time, now)
    return typeof at === 'number' ? { kind: 'once', at } : at
  }
  if (repeat === 'weekly') {
    const days = parseDays(args.days)
    if (!days?.length) return { error: 'A weekly schedule needs its days, e.g. ["monday", "thursday"].' }
    return { kind: 'weekly', days, time }
  }
  return { kind: repeat, time }
}

// Just the editable part of a saved schedule (what the Schedules editor saves).
export function scheduleInputOf(s: Schedule | ScheduleInput): ScheduleInput {
  const { name, projectId, prompt, trigger, effort, delivery, budget, missed, enabled, notify, runWhenClosed, accountRule } = s
  const input: ScheduleInput = { name, projectId, prompt, trigger, delivery, missed, enabled, notify }
  if (effort !== undefined) input.effort = effort
  if (budget !== undefined) input.budget = budget
  if (runWhenClosed !== undefined) input.runWhenClosed = runWhenClosed
  if (accountRule !== undefined) input.accountRule = accountRule
  return input
}

// A short name from the prompt: its first line, at most 48 characters.
export function nameFromPrompt(prompt: string): string {
  const first = prompt.split(/\n|(?<=[.!?])\s/)[0].replace(/[.!?:;,]+$/, '').trim()
  const clipped = first.length > 48 ? `${first.slice(0, 47).trimEnd()}…` : first
  return clipped ? clipped[0].toUpperCase() + clipped.slice(1) : 'Scheduled job'
}

const asRepeat = (v: unknown): TessRepeat | null => {
  const r = text(v).toLowerCase()
  return (TESS_REPEATS as readonly string[]).includes(r) ? (r as TessRepeat) : null
}

// A new schedule from EVANI AI's create_schedule, or what's wrong with it (for her to fix or ask).
export function buildScheduleFromTess(args: TessScheduleArgs, projectId: string, now: number): ScheduleInput | { error: string } {
  const prompt = String(args.prompt ?? '').trim()
  if (!prompt) return { error: 'Say what the schedule should send to the project (prompt).' }
  if (!projectId) return { error: 'Say which project it is for.' }
  const repeat = asRepeat(args.repeat)
  if (!repeat) return { error: `repeat must be one of: ${TESS_REPEATS.join(', ')}.` }
  const trigger = triggerFor(repeat, args, now)
  if ('error' in trigger) return trigger
  const input: ScheduleInput = {
    name: text(args.name) || nameFromPrompt(prompt),
    projectId,
    prompt,
    trigger,
    delivery: 'idle',
    missed: 'run',
    enabled: true,
    notify: { start: false, finish: true },
    accountRule: 'one-then-two'
  }
  const problem = checkSchedule(input, now)
  return problem ? { error: problem } : input
}

// EVANI AI's change_schedule: only what she was told to change; the rest stays.
export function changeScheduleFromTess(existing: ScheduleInput, args: TessScheduleArgs, now: number): ScheduleInput | { error: string } {
  const has = (k: keyof TessScheduleArgs) => text(args[k]) !== '' || (Array.isArray(args[k]) && (args[k] as unknown[]).length > 0)
  if (!(['prompt', 'repeat', 'time', 'days', 'date', 'every', 'name'] as const).some(has)) {
    return { error: 'Say what to change: the prompt, name, repeat, time, days, date or hours.' }
  }
  const old = existing.trigger
  const oldTime = 'time' in old ? old.time : old.kind === 'once' ? `${pad(new Date(old.at).getHours())}:${pad(new Date(old.at).getMinutes())}` : undefined
  let trigger: ScheduleTrigger = old
  const timing = has('repeat') || has('time') || has('days') || has('date') || has('every')
  if (timing) {
    const oldRepeat: TessRepeat | null = (TESS_REPEATS as readonly string[]).includes(old.kind) ? (old.kind as TessRepeat) : null
    // Days alone make it weekly; hours alone make it "every N hours".
    const repeat = asRepeat(args.repeat) ?? (has('days') ? 'weekly' : has('every') ? 'hours' : has('date') ? 'once' : oldRepeat)
    if (has('repeat') && !asRepeat(args.repeat)) return { error: `repeat must be one of: ${TESS_REPEATS.join(', ')}.` }
    if (!repeat) return { error: 'This schedule runs on another kind of trigger: say how often it should repeat (repeat).' }
    const keepDays = repeat === 'weekly' && !has('days') && old.kind === 'weekly' ? { ...args, days: old.days.map((d) => DAY_NAMES[d]) } : args
    const keepDate =
      repeat === 'once' && !has('date') && old.kind === 'once' && old.at > now
        ? { ...keepDays, date: `${new Date(old.at).getFullYear()}-${pad(new Date(old.at).getMonth() + 1)}-${pad(new Date(old.at).getDate())}` }
        : keepDays
    const keepEvery = repeat === 'hours' && !has('every') && old.kind === 'hours' ? { ...keepDate, every: old.every } : keepDate
    const next = triggerFor(repeat, keepEvery, now, oldTime)
    if ('error' in next) return next
    // Same "every N hours" from the same start: keep it.
    trigger = repeat === 'hours' && old.kind === 'hours' && !has('time') && next.kind === 'hours' ? { ...next, from: old.from } : next
  }
  const prompt = has('prompt') ? String(args.prompt).trim() : existing.prompt
  const changed: ScheduleInput = { ...scheduleInputOf(existing), prompt, trigger, ...(has('name') ? { name: text(args.name) } : {}) }
  const problem = checkSchedule(changed, now)
  return problem ? { error: problem } : changed
}
