// The quiet time under each chat message: "14:32" today, "Yesterday 23:10", "Mon 13 Oct, 23:10"
// earlier (the year too when it isn't this one). It follows the PC's language and 12/24-hour
// setting. A message with no time (old saved history) shows nothing rather than a wrong time.

import { formatDateTime } from './dateFormat'

export interface MessageTime {
  text: string
  title: string // the full date and time, for the hover
}

function startOfDay(ms: number): number {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

// `now` and `locale` are only for tests; the app passes neither (the PC's own locale).
export function messageTime(time: number | undefined, now: number = Date.now(), locale?: string): MessageTime | null {
  if (typeof time !== 'number' || !Number.isFinite(time) || time <= 0) return null
  const at = new Date(time)
  // Kept formatters (dateFormat.ts): the same text as toLocaleTimeString / toLocaleString, without a new one per call.
  const clock = formatDateTime(at, { hour: 'numeric', minute: '2-digit' }, locale)
  const title = formatDateTime(at, { dateStyle: 'full', timeStyle: 'medium' }, locale)
  const today = startOfDay(now)
  const day = startOfDay(time)
  // Calendar days apart, so a daylight-saving change can't make "yesterday" wrong.
  const apart = Math.round((today - day) / 86_400_000)
  if (apart <= 0) return { text: clock, title }
  if (apart === 1) return { text: `Yesterday ${clock}`, title }
  const sameYear = at.getFullYear() === new Date(now).getFullYear()
  const date = formatDateTime(at, sameYear ? { weekday: 'short', day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' }, locale)
  return { text: `${date}, ${clock}`, title }
}
