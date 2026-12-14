// Evani.Mail's calendar: repeating events (RFC 5545 RRULE), written in-house from the standard
// (no library code). Electron-free.
//
//   - Works on "wall" times (the clock on the wall in the event's own time zone), so a weekly 09:00
//     meeting stays at 09:00 across summer-time changes. calendarTzCore.ts turns wall times into
//     instants.
//   - FREQ DAILY, WEEKLY, MONTHLY and YEARLY with INTERVAL, COUNT, UNTIL, BYDAY (with ordinals:
//     2MO, -1FR), BYMONTHDAY (negatives count from the month's end), BYMONTH, BYSETPOS and WKST.
//     HOURLY and finer, BYWEEKNO, BYYEARDAY and BYHOUR-style parts are not offered by the editor;
//     a rule using them still shows its first time (never a crash, never thousands of copies).
//   - Bounded: at most MAX_PERIODS periods are walked and MAX_OUT times returned per call.

export interface Wall {
  y: number
  m: number // 1-12
  d: number
  h: number
  mi: number
  s: number
}

export type Freq = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY'
export interface ByDay {
  n?: number // the 2 of 2MO, the -1 of -1FR (none: every one)
  wd: number // 0 Sunday ... 6 Saturday
}
export interface RRule {
  freq: Freq
  interval: number
  count?: number
  until?: { utc: boolean; wall: Wall; dateOnly: boolean } // as written; the caller decides how to compare
  byDay?: ByDay[]
  byMonthDay?: number[]
  byMonth?: number[]
  bySetPos?: number[]
  wkst: number
  unsupported?: string[] // parts we don't expand (the event then shows once)
}

export const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const
const MAX_PERIODS = 200_000
export const MAX_OUT = 5000

// ---- Day arithmetic (day numbers since 1970-01-01, no time zones involved) ----

export const dayNumber = (y: number, m: number, d: number): number => Math.floor(Date.UTC(y, m - 1, d) / 86_400_000)
export function fromDayNumber(n: number): { y: number; m: number; d: number } {
  const t = new Date(n * 86_400_000)
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() }
}
export const weekdayOf = (n: number): number => (((n + 4) % 7) + 7) % 7 // 1970-01-01 was a Thursday
export const daysInMonth = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate()
export const wallKey = (w: Wall): number => Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s) // sortable, comparable wall time

export function wallFromKey(k: number): Wall {
  const t = new Date(k)
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), h: t.getUTCHours(), mi: t.getUTCMinutes(), s: t.getUTCSeconds() }
}

// ---- Reading and writing RRULE text ----

const int = (s: string): number | null => (/^[+-]?\d{1,6}$/.test(s) ? Number(s) : null)

export function parseRRule(text: string): RRule | null {
  const src = String(text ?? '').replace(/^RRULE:/i, '').trim()
  if (!src || src.length > 1000) return null
  const parts: Record<string, string> = {}
  for (const p of src.split(';')) {
    const i = p.indexOf('=')
    if (i <= 0) continue
    parts[p.slice(0, i).trim().toUpperCase()] = p.slice(i + 1).trim()
  }
  const freq = (parts.FREQ ?? '').toUpperCase()
  const unsupported: string[] = []
  if (!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(freq)) {
    if (['SECONDLY', 'MINUTELY', 'HOURLY'].includes(freq)) unsupported.push(`FREQ=${freq}`)
    else return null
  }
  const r: RRule = { freq: (unsupported.length ? 'DAILY' : freq) as Freq, interval: 1, wkst: 1 }
  const interval = int(parts.INTERVAL ?? '1')
  r.interval = interval && interval > 0 ? Math.min(interval, 1000) : 1
  if (parts.COUNT) {
    const c = int(parts.COUNT)
    if (c && c > 0) r.count = Math.min(c, 100_000)
  }
  if (parts.UNTIL) {
    const u = parts.UNTIL.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/)
    if (u) r.until = { utc: !!u[7], dateOnly: !u[4], wall: { y: +u[1], m: +u[2], d: +u[3], h: +(u[4] ?? 23), mi: +(u[5] ?? 59), s: +(u[6] ?? 59) } }
  }
  if (parts.WKST) {
    const w = WEEKDAYS.indexOf(parts.WKST.toUpperCase() as (typeof WEEKDAYS)[number])
    if (w >= 0) r.wkst = w
  }
  if (parts.BYDAY) {
    const days: ByDay[] = []
    for (const x of parts.BYDAY.split(',').slice(0, 60)) {
      const m = x.trim().toUpperCase().match(/^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/)
      if (!m) continue
      const n = m[1] ? Number(m[1]) : undefined
      if (n === 0 || (n !== undefined && Math.abs(n) > 53)) continue
      days.push({ ...(n !== undefined ? { n } : {}), wd: WEEKDAYS.indexOf(m[2] as (typeof WEEKDAYS)[number]) })
    }
    if (days.length) r.byDay = days
  }
  const list = (s: string | undefined, lo: number, hi: number, neg: boolean): number[] | undefined => {
    if (!s) return undefined
    const out = s
      .split(',')
      .slice(0, 400)
      .map((x) => int(x.trim()))
      .filter((n): n is number => n !== null && n !== 0 && Math.abs(n) <= hi && (neg || n >= lo))
    return out.length ? [...new Set(out)] : undefined
  }
  r.byMonthDay = list(parts.BYMONTHDAY, 1, 31, true)
  r.byMonth = list(parts.BYMONTH, 1, 12, false)
  r.bySetPos = list(parts.BYSETPOS, 1, 366, true)
  for (const k of ['BYWEEKNO', 'BYYEARDAY', 'BYHOUR', 'BYMINUTE', 'BYSECOND']) if (parts[k]) unsupported.push(k)
  if (!r.byMonthDay) delete r.byMonthDay
  if (!r.byMonth) delete r.byMonth
  if (!r.bySetPos) delete r.bySetPos
  if (unsupported.length) r.unsupported = unsupported
  return r
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0')
export const wallText = (w: Wall, dateOnly = false): string => `${pad(w.y, 4)}${pad(w.m)}${pad(w.d)}${dateOnly ? '' : `T${pad(w.h)}${pad(w.mi)}${pad(w.s)}`}`

export function formatRRule(r: RRule): string {
  const out = [`FREQ=${r.freq}`]
  if (r.interval > 1) out.push(`INTERVAL=${r.interval}`)
  if (r.count) out.push(`COUNT=${r.count}`)
  else if (r.until) out.push(`UNTIL=${wallText(r.until.wall, r.until.dateOnly)}${r.until.utc && !r.until.dateOnly ? 'Z' : ''}`)
  if (r.byDay?.length) out.push(`BYDAY=${r.byDay.map((b) => `${b.n ?? ''}${WEEKDAYS[b.wd]}`).join(',')}`)
  if (r.byMonthDay?.length) out.push(`BYMONTHDAY=${r.byMonthDay.join(',')}`)
  if (r.byMonth?.length) out.push(`BYMONTH=${r.byMonth.join(',')}`)
  if (r.bySetPos?.length) out.push(`BYSETPOS=${r.bySetPos.join(',')}`)
  if (r.wkst !== 1) out.push(`WKST=${WEEKDAYS[r.wkst]}`)
  return out.join(';')
}

// ---- Expansion ----

// The days of one month a BYDAY list picks (ordinals count within the month).
function monthByDay(y: number, m: number, byDay: ByDay[]): number[] {
  const first = dayNumber(y, m, 1)
  const len = daysInMonth(y, m)
  const out: number[] = []
  for (const b of byDay) {
    const firstWd = (b.wd - weekdayOf(first) + 7) % 7 // offset of the first such weekday
    const all: number[] = []
    for (let d = firstWd; d < len; d += 7) all.push(first + d)
    if (b.n === undefined) out.push(...all)
    else {
      const pick = b.n > 0 ? all[b.n - 1] : all[all.length + b.n]
      if (pick !== undefined) out.push(pick)
    }
  }
  return out
}

function monthDays(y: number, m: number, byMonthDay: number[]): number[] {
  const len = daysInMonth(y, m)
  const first = dayNumber(y, m, 1)
  return byMonthDay.map((d) => (d > 0 ? d : len + d + 1)).filter((d) => d >= 1 && d <= len).map((d) => first + d - 1)
}

// The days of one year a BYDAY list picks when it counts within the year (YEARLY without BYMONTH).
function yearByDay(y: number, byDay: ByDay[]): number[] {
  const first = dayNumber(y, 1, 1)
  const len = dayNumber(y + 1, 1, 1) - first
  const out: number[] = []
  for (const b of byDay) {
    const firstWd = (b.wd - weekdayOf(first) + 7) % 7
    const all: number[] = []
    for (let d = firstWd; d < len; d += 7) all.push(first + d)
    if (b.n === undefined) out.push(...all)
    else {
      const pick = b.n > 0 ? all[b.n - 1] : all[all.length + b.n]
      if (pick !== undefined) out.push(pick)
    }
  }
  return out
}

const intersect = (a: number[], b: number[]) => {
  const s = new Set(b)
  return a.filter((x) => s.has(x))
}

// One period's candidate days (sorted, unique), before BYSETPOS.
function periodDays(r: RRule, start: { y: number; m: number; d: number; dn: number }, p: { y: number; m: number; dn: number }): number[] {
  let days: number[] = []
  const wdOnly = r.byDay?.filter((b) => b.n === undefined).map((b) => b.wd)
  switch (r.freq) {
    case 'DAILY': {
      days = [p.dn]
      if (r.byDay) days = days.filter((dn) => wdOnly!.includes(weekdayOf(dn)))
      if (r.byMonthDay) {
        const { y, m } = fromDayNumber(p.dn)
        const md = monthDays(y, m, r.byMonthDay)
        days = intersect(days, md)
      }
      break
    }
    case 'WEEKLY': {
      // p.dn is the week's first day (WKST)
      if (r.byDay) days = [...new Set(r.byDay.map((b) => p.dn + ((b.wd - r.wkst + 7) % 7)))]
      else days = [p.dn + ((weekdayOf(start.dn) - r.wkst + 7) % 7)]
      break
    }
    case 'MONTHLY': {
      if (r.byMonthDay && r.byDay) days = intersect(monthDays(p.y, p.m, r.byMonthDay), monthByDay(p.y, p.m, r.byDay))
      else if (r.byMonthDay) days = monthDays(p.y, p.m, r.byMonthDay)
      else if (r.byDay) days = monthByDay(p.y, p.m, r.byDay)
      else if (start.d <= daysInMonth(p.y, p.m)) days = [dayNumber(p.y, p.m, start.d)]
      break
    }
    case 'YEARLY': {
      const months = r.byMonth ?? (r.byMonthDay || (r.byDay && !r.byMonth && r.byDay.every((b) => b.n === undefined)) ? Array.from({ length: 12 }, (_, i) => i + 1) : [start.m])
      if (r.byDay && !r.byMonth && !r.byMonthDay && r.byDay.some((b) => b.n !== undefined)) days = yearByDay(p.y, r.byDay)
      else
        for (const m of months) {
          if (r.byMonthDay && r.byDay) days.push(...intersect(monthDays(p.y, m, r.byMonthDay), monthByDay(p.y, m, r.byDay)))
          else if (r.byMonthDay) days.push(...monthDays(p.y, m, r.byMonthDay))
          else if (r.byDay) days.push(...monthByDay(p.y, m, r.byDay))
          else if (start.d <= daysInMonth(p.y, m)) days.push(dayNumber(p.y, m, start.d))
        }
      break
    }
  }
  if (r.byMonth && r.freq !== 'YEARLY') days = days.filter((dn) => r.byMonth!.includes(fromDayNumber(dn).m))
  days = [...new Set(days)].sort((a, b) => a - b)
  if (r.bySetPos?.length) {
    const picked = r.bySetPos.map((i) => (i > 0 ? days[i - 1] : days[days.length + i])).filter((x): x is number => x !== undefined)
    days = [...new Set(picked)].sort((a, b) => a - b)
  }
  return days
}

export interface ExpandOptions {
  // Only times whose wall key is below this are wanted (the end of the shown range, padded);
  // with COUNT the walk still counts every earlier time.
  beforeKey?: number
  // Times before this wall key are skipped (not returned) but still counted.
  fromKey?: number
  // UNTIL written in UTC: is this wall time after it? (the caller knows the zone)
  afterUntil?: (wallKey: number) => boolean
  max?: number
}

// Every start (as wall keys) of a rule from its first start, the first start included (RFC 5545: DTSTART
// always counts as the first instance, even when it doesn't fit the rule).
export function expandRule(r: RRule, dtstart: Wall, o: ExpandOptions = {}): number[] {
  const startKey = wallKey(dtstart)
  const max = Math.min(o.max ?? MAX_OUT, MAX_OUT)
  const out: number[] = []
  const timeOfDay = startKey - Date.UTC(dtstart.y, dtstart.m - 1, dtstart.d)
  const untilKey = r.until && !r.until.utc ? wallKey(r.until.wall) : undefined
  const pastUntil = (k: number) => (untilKey !== undefined ? k > untilKey : r.until?.utc && o.afterUntil ? o.afterUntil(k) : false)
  let counted = 0
  const take = (k: number): boolean => {
    // false: stop
    if (pastUntil(k)) return false
    if (r.count !== undefined && counted >= r.count) return false
    counted++
    if (o.beforeKey !== undefined && k >= o.beforeKey) return false
    if (o.fromKey === undefined || k >= o.fromKey) out.push(k)
    return out.length < max
  }
  if (!take(startKey)) return out
  if (r.unsupported?.length) return out
  const sdn = dayNumber(dtstart.y, dtstart.m, dtstart.d)
  const start = { y: dtstart.y, m: dtstart.m, d: dtstart.d, dn: sdn }
  // The period index to start at: with no COUNT, periods wholly before fromKey are skipped.
  let i = 0
  const fromDn = o.fromKey !== undefined ? Math.floor(o.fromKey / 86_400_000) : undefined
  if (r.count === undefined && fromDn !== undefined && fromDn > sdn) {
    if (r.freq === 'DAILY') i = Math.max(0, Math.floor((fromDn - sdn) / r.interval) - 1)
    else if (r.freq === 'WEEKLY') i = Math.max(0, Math.floor((fromDn - sdn) / 7 / r.interval) - 1)
    else {
      const f = fromDayNumber(fromDn)
      const months = (f.y - start.y) * 12 + (f.m - start.m)
      i = Math.max(0, Math.floor(months / (r.freq === 'MONTHLY' ? r.interval : 12 * r.interval)) - 1)
    }
  }
  const weekStart = sdn - ((weekdayOf(sdn) - r.wkst + 7) % 7)
  for (let steps = 0; steps < MAX_PERIODS; steps++, i++) {
    let p: { y: number; m: number; dn: number }
    if (r.freq === 'DAILY') p = { ...fromDayNumber(sdn + i * r.interval), dn: sdn + i * r.interval }
    else if (r.freq === 'WEEKLY') p = { ...fromDayNumber(weekStart + i * 7 * r.interval), dn: weekStart + i * 7 * r.interval }
    else {
      const months = start.m - 1 + i * (r.freq === 'MONTHLY' ? r.interval : 12 * r.interval)
      const y = start.y + Math.floor(months / 12)
      const m = (months % 12) + 1
      if (y > 9999) break
      p = { y, m, dn: dayNumber(y, m, 1) }
    }
    if (p.y > 9999) break
    const periodStartKey = p.dn * 86_400_000
    if (o.beforeKey !== undefined && r.count === undefined && periodStartKey - 86_400_000 * 2 > o.beforeKey) break
    if (untilKey !== undefined && periodStartKey > untilKey) break
    for (const dn of periodDays(r, start, p)) {
      const k = dn * 86_400_000 + timeOfDay
      if (k <= startKey) continue
      if (!take(k)) return out
    }
  }
  return out
}

// "Every week on Monday and Wednesday, 10 times": the rule in plain words for the editor and cards.
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const ORD = (n: number) => (n === -1 ? 'last' : n === 1 ? 'first' : n === 2 ? 'second' : n === 3 ? 'third' : n === 4 ? 'fourth' : n < 0 ? `${-n}th from last` : `${n}th`)

export function ruleWords(r: RRule | null): string {
  if (!r) return 'Doesn’t repeat'
  const every = (unit: string) => (r.interval > 1 ? `Every ${r.interval} ${unit}s` : `Every ${unit}`)
  let s = ''
  const weekdays = r.byDay?.filter((b) => b.n === undefined).map((b) => b.wd) ?? []
  if (r.freq === 'DAILY') s = every('day')
  else if (r.freq === 'WEEKLY') {
    const work = weekdays.length === 5 && [1, 2, 3, 4, 5].every((d) => weekdays.includes(d))
    s = work && r.interval === 1 ? 'Every weekday' : `${every('week')}${weekdays.length ? ` on ${weekdays.map((d) => DAY_NAMES[d]).join(', ')}` : ''}`
  } else if (r.freq === 'MONTHLY') {
    const ordinal = r.byDay?.find((b) => b.n !== undefined)
    if (ordinal) s = `${every('month')} on the ${ORD(ordinal.n!)} ${DAY_NAMES[ordinal.wd]}`
    else if (r.byDay?.length && r.bySetPos?.length) s = `${every('month')} on the ${ORD(r.bySetPos[0])} ${r.byDay.map((b) => DAY_NAMES[b.wd]).join('/')}`
    else if (r.byMonthDay?.length) s = `${every('month')} on day ${r.byMonthDay.map((d) => (d === -1 ? 'last' : d)).join(', ')}`
    else s = every('month')
  } else {
    const m = r.byMonth?.[0]
    const ordinal = r.byDay?.find((b) => b.n !== undefined)
    s = every('year')
    if (m && ordinal) s += ` on the ${ORD(ordinal.n!)} ${DAY_NAMES[ordinal.wd]} of ${MONTH_NAMES[m - 1]}`
    else if (m) s += ` in ${MONTH_NAMES[m - 1]}`
  }
  if (r.count) s += `, ${r.count} times`
  else if (r.until) s += `, until ${r.until.wall.d} ${MONTH_NAMES[r.until.wall.m - 1].slice(0, 3)} ${r.until.wall.y}`
  return s
}
