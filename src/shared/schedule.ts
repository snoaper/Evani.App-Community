// Schedule maths, shared by the scheduler (src/main/scheduler.ts) and the
// Schedules editor: a small cron parser, the next due time of each kind of
// trigger, and plain-English descriptions ("Every weekday at 08:00").
//
// Times are local, like the clock on your taskbar. Daylight saving:
//   - A time that doesn't exist (02:30 on the night clocks go forward) runs
//     at the same minute after the jump (03:30), once.
//   - A time that happens twice (02:30 on the night clocks go back) runs once,
//     the first time.
//   - "Every N hours" counts real hours, so it's unaffected.
//
// Plain logic with type-only imports, so it runs in Node tests without
// Electron (tests/scheduler.test.mjs).

import type { ScheduleInput, ScheduleMaker, ScheduleTrigger } from './types'
import { SCHEDULED_RUN_DIRECTIVE } from './bible/cards' // words: the Evani Bible (ASK-16)

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const MAX_DAYS = 366 * 5 // how far ahead a cron expression is searched (Feb 29 needs 4 years)

// ---- Cron ----

export interface CronSpec {
  minutes: number[]
  hours: number[]
  days: Set<number> // 1-31
  months: Set<number> // 1-12
  weekdays: Set<number> // 0-6, Sunday = 0
  anyDay: boolean // the day-of-month field is * (or starts with *)
  anyWeekday: boolean // the weekday field is * (or starts with *)
  fields: string[] // the five fields as written (macros expanded)
}

const MONTH_NAMES = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
const DAY_NAMES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']
const MACROS: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
  '@weekdays': '0 0 * * 1-5'
}

interface Field {
  name: string
  min: number
  max: number
  names?: string[]
  offset?: number
}

const FIELDS: Field[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTH_NAMES, offset: 1 },
  { name: 'weekday', min: 0, max: 7, names: DAY_NAMES, offset: 0 }
]

function parseField(text: string, f: Field): number[] {
  const value = (s: string): number => {
    const upper = s.toUpperCase()
    const named = f.names?.indexOf(upper.slice(0, 3)) ?? -1
    if (named >= 0 && /^[A-Z]{3}/.test(upper)) return named + (f.offset ?? 0)
    if (!/^\d+$/.test(s)) throw new Error(`"${s}" isn't a valid ${f.name}`)
    const n = Number(s)
    if (n < f.min || n > f.max) throw new Error(`${f.name} must be ${f.min}-${f.max} (got ${n})`)
    return n
  }
  const out = new Set<number>()
  for (const part of text.split(',')) {
    if (!part) throw new Error(`Empty item in the ${f.name} field`)
    const [range, stepText] = part.split('/')
    if (part.split('/').length > 2) throw new Error(`"${part}" has more than one /`)
    let step = 1
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1) throw new Error(`"${stepText}" isn't a valid step in the ${f.name} field`)
      step = Number(stepText)
    }
    let lo: number
    let hi: number
    if (range === '*' || range === '?') {
      lo = f.min
      hi = f.name === 'weekday' ? 6 : f.max
    } else if (range.includes('-')) {
      const [a, b] = range.split('-')
      lo = value(a)
      hi = value(b)
      if (hi < lo) throw new Error(`"${range}" goes backwards in the ${f.name} field`)
    } else {
      lo = value(range)
      hi = stepText !== undefined ? (f.name === 'weekday' ? 6 : f.max) : lo
    }
    for (let n = lo; n <= hi; n += step) out.add(f.name === 'weekday' && n === 7 ? 0 : n)
  }
  return [...out].sort((a, b) => a - b)
}

// Throws an Error with a readable message if the expression isn't valid.
export function parseCron(expr: string): CronSpec {
  const trimmed = expr.trim()
  const expanded = MACROS[trimmed.toLowerCase()] ?? trimmed
  const fields = expanded.split(/\s+/).filter(Boolean)
  if (fields.length !== 5) {
    throw new Error(`Use 5 fields: minute hour day-of-month month weekday (e.g. "0 8 * * 1-5"); this has ${fields.length}.`)
  }
  const [minutes, hours, days, months, weekdays] = fields.map((t, i) => parseField(t, FIELDS[i]))
  return {
    minutes,
    hours,
    days: new Set(days),
    months: new Set(months),
    weekdays: new Set(weekdays),
    anyDay: fields[2].startsWith('*') || fields[2] === '?',
    anyWeekday: fields[4].startsWith('*') || fields[4] === '?',
    fields
  }
}

// Like classic cron: when both day of month and weekday are restricted, either matches.
function dayMatches(spec: CronSpec, date: Date): boolean {
  if (!spec.months.has(date.getMonth() + 1)) return false
  const dom = spec.days.has(date.getDate())
  const dow = spec.weekdays.has(date.getDay())
  if (spec.anyDay && spec.anyWeekday) return true
  if (spec.anyDay) return dow
  if (spec.anyWeekday) return dom
  return dom || dow
}

// The first time strictly after `after` (ms) that matches, or null if none within 5 years.
export function cronNext(spec: CronSpec, after: number): number | null {
  const start = new Date(after)
  for (let i = 0; i <= MAX_DAYS; i++) {
    // Noon, so the date is right whatever daylight saving does that night.
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i, 12)
    if (!dayMatches(spec, day)) continue
    let best: number | null = null
    for (const h of spec.hours) {
      for (const m of spec.minutes) {
        // A time skipped by daylight saving comes out an hour later; a repeated one, the first time.
        const t = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m).getTime()
        if (t > after && (best === null || t < best)) best = t
      }
    }
    if (best !== null) return best
  }
  return null
}

// ---- Describing a cron expression ----

const pad = (n: number) => String(n).padStart(2, '0')
const LONG_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const LONG_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

function list(items: string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

function ordinal(n: number): string {
  const s = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'
  return `${n}${s}`
}

// "Every weekday at 08:00", "Every 15 minutes", "On the 1st of the month at 00:00".
export function describeCron(expr: string): string {
  const spec = parseCron(expr)
  const [mField, hField] = spec.fields
  const allHours = spec.hours.length === 24
  const allMinutes = spec.minutes.length === 60

  let time: string
  const stepOf = (field: string) => /^\*\/(\d+)$/.exec(field)?.[1]
  if (allMinutes && allHours) time = 'every minute'
  else if (allMinutes) time = `every minute during ${list(spec.hours.map((h) => `${pad(h)}:00–${pad(h)}:59`))}`
  else if (allHours && stepOf(mField)) time = `every ${stepOf(mField)} minutes`
  else if (allHours) time = `every hour at ${list(spec.minutes.map((m) => `:${pad(m)}`))}`
  else if (stepOf(hField) && spec.minutes.length === 1) time = `every ${stepOf(hField)} hours at :${pad(spec.minutes[0])}`
  else {
    const times = spec.hours.flatMap((h) => spec.minutes.map((m) => `${pad(h)}:${pad(m)}`))
    time = times.length <= 6 ? `at ${list(times)}` : `at ${times.length} times a day (${times.slice(0, 3).join(', ')}…)`
  }

  const wd = [...spec.weekdays].sort((a, b) => a - b)
  let days: string
  if (spec.anyDay && spec.anyWeekday) days = 'every day'
  else {
    const weekdayText =
      wd.join() === '1,2,3,4,5' ? 'every weekday' : wd.join() === '0,6' ? 'every weekend day' : `every ${list(wd.map((d) => LONG_DAYS[d]))}`
    const dayText = `on the ${list([...spec.days].sort((a, b) => a - b).map(ordinal))} of the month`
    days = spec.anyDay ? weekdayText : spec.anyWeekday ? dayText : `${dayText} and ${weekdayText}`
  }
  const months = spec.months.size === 12 ? '' : ` in ${list([...spec.months].sort((a, b) => a - b).map((m) => LONG_MONTHS[m - 1]))}`

  const text = time.startsWith('every') && days === 'every day' ? `${time}${months}` : `${days} ${time}${months}`
  return text.charAt(0).toUpperCase() + text.slice(1)
}

// ---- Triggers ----

export function parseTime(time: string): { h: number; m: number } | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim())
  if (!match) return null
  const h = Number(match[1])
  const m = Number(match[2])
  return h < 24 && m < 60 ? { h, m } : null
}

// The cron expression a daily, weekday, weekly or cron trigger stands for.
export function triggerCron(t: ScheduleTrigger): string | null {
  const time = 'time' in t ? parseTime(t.time) : null
  switch (t.kind) {
    case 'daily':
      return time && `${time.m} ${time.h} * * *`
    case 'weekdays':
      return time && `${time.m} ${time.h} * * 1-5`
    case 'weekly':
      return time && t.days.length ? `${time.m} ${time.h} * * ${[...new Set(t.days)].sort((a, b) => a - b).join(',')}` : null
    case 'cron':
      return t.expr
    default:
      return null
  }
}

// Triggers with a due time worked out from the clock alone.
export const isClockTrigger = (t: ScheduleTrigger) => ['once', 'daily', 'weekdays', 'weekly', 'hours', 'cron'].includes(t.kind)
// Triggers whose due time is known ahead (the clock, or a limit's reset time).
export const isTimedTrigger = (t: ScheduleTrigger) => isClockTrigger(t) || t.kind === 'reset'

// The next due time strictly after `after`, for clock triggers. Null when
// there isn't one (a "once" that has passed) or the trigger isn't clock-based.
export function nextClockTime(t: ScheduleTrigger, after: number): number | null {
  if (t.kind === 'once') return t.at > after ? t.at : null
  if (t.kind === 'hours') {
    const step = Math.max(1, t.every) * HOUR
    if (after < t.from) return t.from
    return t.from + (Math.floor((after - t.from) / step) + 1) * step
  }
  const expr = triggerCron(t)
  if (!expr) return null
  try {
    return cronNext(parseCron(expr), after)
  } catch {
    return null
  }
}

// The next `count` due times after `from` (for the editor's preview).
export function nextClockTimes(t: ScheduleTrigger, from: number, count = 3): number[] {
  const out: number[] = []
  let after = from
  while (out.length < count) {
    const next = nextClockTime(t, after)
    if (next === null) break
    out.push(next)
    after = next
  }
  return out
}

const LIMIT_NAME = { session: 'session (5-hour) limit', week: 'weekly limit' }

export function formatWhen(time: number, now = Date.now()): string {
  const d = new Date(time)
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const today = new Date(now)
  const dayDiff = Math.round(
    (new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()) / (24 * HOUR)
  )
  if (dayDiff === 0) return `today ${hm}`
  if (dayDiff === 1) return `tomorrow ${hm}`
  if (dayDiff === -1) return `yesterday ${hm}`
  const sameYear = d.getFullYear() === today.getFullYear()
  return `${LONG_DAYS[d.getDay()].slice(0, 3)} ${d.getDate()} ${LONG_MONTHS[d.getMonth()].slice(0, 3)}${sameYear ? '' : ` ${d.getFullYear()}`} ${hm}`
}

// One line about when a schedule runs. `names` turns ids into names.
export function describeTrigger(t: ScheduleTrigger, names: { project?: (id: string) => string | undefined; schedule?: (id: string) => string | undefined } = {}): string {
  switch (t.kind) {
    case 'once':
      return `Once, ${formatWhen(t.at)}`
    case 'daily':
      return `Every day at ${t.time}`
    case 'weekdays':
      return `Every weekday at ${t.time}`
    case 'weekly':
      return t.days.length === 7 ? `Every day at ${t.time}` : `Every ${list([...t.days].sort((a, b) => a - b).map((d) => LONG_DAYS[d]))} at ${t.time}`
    case 'hours':
      return t.every === 1 ? 'Every hour' : `Every ${t.every} hours`
    case 'cron':
      try {
        return describeCron(t.expr)
      } catch {
        return `Cron: ${t.expr} (invalid)`
      }
    case 'reset':
      return `${t.delayMin ? `${t.delayMin} min after` : 'When'} the ${LIMIT_NAME[t.limit]} resets`
    case 'below':
      return `When the ${LIMIT_NAME[t.limit]} is below ${t.percent}% (once per window)`
    case 'after': {
      const project = t.projectId ? names.project?.(t.projectId) ?? 'another project' : 'this project'
      if (t.event === 'thread') return `After a thread in ${project} finishes`
      if (t.event === 'idle') return `When ${project} goes idle`
      return `After "${(t.scheduleId && names.schedule?.(t.scheduleId)) || 'another schedule'}" finishes`
    }
  }
}

// What's wrong with a schedule, or null if it's fine.
export function checkSchedule(s: ScheduleInput, now = Date.now()): string | null {
  if (!s.name.trim()) return 'Give the schedule a name.'
  if (!s.prompt.trim()) return 'Write the prompt to send.'
  if (!s.projectId) return 'Pick a project.'
  const t = s.trigger
  if ('time' in t && !parseTime(t.time)) return 'Use a time like 08:00.'
  if (t.kind === 'once' && !(t.at > now)) return 'Pick a time in the future.'
  if (t.kind === 'weekly' && !t.days.length) return 'Pick at least one day.'
  if (t.kind === 'hours' && !(t.every >= 1 && t.every <= 24 * 7)) return 'Every 1 to 168 hours.'
  if (t.kind === 'cron') {
    try {
      if (cronNext(parseCron(t.expr), now) === null) return 'That cron expression never runs.'
    } catch (e) {
      return (e as Error).message
    }
  }
  if (t.kind === 'below' && !(t.percent > 0 && t.percent <= 100)) return 'Pick a percentage from 1 to 100.'
  if (t.kind === 'reset' && !(t.delayMin >= 0 && t.delayMin <= 24 * 60)) return 'The delay must be 0 to 1440 minutes.'
  if (t.kind === 'after' && t.event === 'schedule' && !t.scheduleId) return 'Pick the schedule to run after.'
  const b = s.budget
  for (const n of [b?.session, b?.week]) if (n !== undefined && !(n > 0 && n <= 100)) return 'Budget limits are percentages from 1 to 100.'
  return null
}

// ---- The message ----

export const SCHEDULED_PREFIX = '⏰ Scheduled: '

// A scheduled run's message, as Evani.App sent it: its schedule's name and the prompt (the first block after the
// label line). Null for any other message.
export function scheduledParts(text: string): { name: string; prompt: string } | null {
  if (typeof text !== 'string' || !text.startsWith(SCHEDULED_PREFIX)) return null
  const rest = text.slice(SCHEDULED_PREFIX.length)
  const cut = rest.indexOf('\n\n')
  const name = (cut < 0 ? rest : rest.slice(0, cut)).trim()
  const body = cut < 0 ? '' : rest.slice(cut + 2)
  const end = body.search(/\n\n\(Evani\.App scheduled this run/)
  return { name, prompt: (end < 0 ? body : body.slice(0, end)).trim() }
}

// What every scheduled run is told (ASK-16, the owner's rule of 2026-11-03): nobody is there to answer a card.
export const SCHEDULED_RUN_NOTE = `(${SCHEDULED_RUN_DIRECTIVE} See ASK-16.)`

// Who made it, for the orchestrator and the Schedules window: a helper's schedule names that helper (its thread may
// have finished long ago; the run is the orchestrator's as usual).
export function madeByLabel(m: ScheduleMaker): string {
  const title = m.thread.replace(/\s+/g, ' ').trim()
  return `helper “${title.length > 80 ? `${title.slice(0, 79).trimEnd()}…` : title || 'unnamed'}”`
}

// What the orchestrator receives. The first line labels it in the chat.
export function scheduledMessage(name: string, prompt: string, effort?: string, madeBy?: ScheduleMaker): string {
  const hint = effort
    ? `\n\n(Evani.App scheduled this run. Suggested worker effort: ${effort}, so hand the work to opus-${effort} unless it's trivial.)`
    : '\n\n(Evani.App scheduled this run.)'
  const maker = madeBy ? `\n(Made by ${madeByLabel(madeBy)}, thread ${madeBy.runId}. That helper may have finished: this run is yours to carry out as usual.)` : ''
  return `${SCHEDULED_PREFIX}${name.replace(/\s+/g, ' ').trim()}\n\n${prompt.trim()}${hint}${maker}\n${SCHEDULED_RUN_NOTE}`
}

// Placeholders: {next step} or {next step N} become that open Next steps item.
const NEXT_STEP = /\{next step(?:\s*#?(\d+))?\}/gi

export function usesNextStep(prompt: string): boolean {
  return new RegExp(NEXT_STEP.source, 'i').test(prompt)
}

// `used`: the indexes of the steps it put in (they leave the open list once sent).
export function expandPrompt(prompt: string, steps: { title: string; detail: string }[]): { text: string; used: number[] } | { error: string } {
  let error = ''
  const used: number[] = []
  const text = prompt.replace(NEXT_STEP, (_all, n) => {
    const i = (n ? Number(n) : 1) - 1
    const step = steps[i]
    if (!step) {
      error ||= `There's no open next step #${n || 1}.`
      return ''
    }
    if (!used.includes(i)) used.push(i)
    return `${step.title}${step.detail ? ` (${step.detail})` : ''}`
  })
  return error ? { error } : { text, used }
}
