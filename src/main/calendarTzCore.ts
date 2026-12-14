// Evani.Mail's calendar: time zones. Electron-free, written in-house.
//
//   - IANA names ("Europe/London") use the zone data built into the runtime (Intl).
//   - Outlook writes Windows names ("W. Europe Standard Time", "GMT Standard Time"): mapped to IANA
//     by WINDOWS_ZONES (the facts of the Unicode CLDR windowsZones table, typed in here).
//   - Anything else that comes with its own VTIMEZONE (STANDARD / DAYLIGHT parts with offsets and a
//     yearly rule) is worked out from those rules (calendarRecurCore.ts expands them).
//   - A time with no zone is "floating": this computer's own zone.

import { expandRule, parseRRule, wallFromKey, wallKey, type Wall } from './calendarRecurCore'

export interface Zone {
  id: string // what we write back as TZID ("floating" and "UTC" are special)
  // the instant (ms) a wall time means here; a time skipped by a summer-time change moves forward
  toUtc(w: Wall): number
  toWall(ms: number): Wall
  offsetAt(ms: number): number // minutes east of UTC
}

const fmtCache = new Map<string, Intl.DateTimeFormat>()
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    fmtCache.set(tz, f)
  }
  return f
}

export function isIanaZone(tz: string): boolean {
  if (!tz || tz.length > 64 || !/^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(tz)) return false
  try {
    fmt(tz)
    return true
  } catch {
    return false
  }
}

function ianaWall(ms: number, tz: string): Wall {
  const parts = fmt(tz).formatToParts(new Date(ms))
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0)
  return { y: get('year'), m: get('month'), d: get('day'), h: get('hour') % 24, mi: get('minute'), s: get('second') }
}

// A zone from an offset function (minutes east of UTC at an instant).
function zoneFrom(id: string, offsetAt: (ms: number) => number, toWallFn?: (ms: number) => Wall): Zone {
  const toWall = toWallFn ?? ((ms: number) => wallFromKey(ms + offsetAt(ms) * 60_000))
  return {
    id,
    offsetAt,
    toWall,
    toUtc(w: Wall): number {
      const k = wallKey(w)
      // Two refinements settle every real zone; a skipped time lands just after the change.
      let t = k - offsetAt(k) * 60_000
      t = k - offsetAt(t) * 60_000
      const back = wallKey(toWall(t))
      if (back !== k) {
        const t2 = k - offsetAt(t) * 60_000
        if (wallKey(toWall(t2)) === k) return t2
        // A wall time that doesn't exist (spring forward): the hour after.
        return k - offsetAt(t - 3_600_000) * 60_000
      }
      return t
    }
  }
}

export const UTC_ZONE: Zone = zoneFrom('UTC', () => 0, (ms) => wallFromKey(ms))

export function ianaZone(tz: string): Zone {
  const offsetAt = (ms: number) => Math.round((wallKey(ianaWall(ms, tz)) - Math.floor(ms / 1000) * 1000) / 60_000)
  return zoneFrom(tz, offsetAt, (ms) => ianaWall(ms, tz))
}

export const localZoneId = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

// ---- VTIMEZONE rules (a zone that came with an invite and has no IANA or Windows name we know) ----

export interface Observance {
  start: Wall // DTSTART, in the offset before it (TZOFFSETFROM)
  from: number // minutes
  to: number // minutes
  rrule?: string
  rdates?: Wall[]
}

export function rulesZone(id: string, obs: Observance[]): Zone {
  const list = obs.filter((o) => Number.isFinite(o.from) && Number.isFinite(o.to)).slice(0, 40)
  if (!list.length) return { ...UTC_ZONE, id }
  const cache = new Map<number, { at: number; to: number }[]>()
  // Every change in a year and the one before, as instants.
  const changes = (year: number) => {
    let c = cache.get(year)
    if (c) return c
    c = []
    const fromKey = Date.UTC(year - 1, 0, 1)
    const beforeKey = Date.UTC(year + 1, 0, 1)
    for (const o of list) {
      const starts: number[] = []
      const r = o.rrule ? parseRRule(o.rrule) : null
      if (r) starts.push(...expandRule(r, o.start, { fromKey, beforeKey, max: 50 }))
      else starts.push(wallKey(o.start))
      for (const d of o.rdates ?? []) starts.push(wallKey(d))
      for (const k of starts) if (k < beforeKey) c.push({ at: k - o.from * 60_000, to: o.to })
    }
    c.sort((a, b) => a.at - b.at)
    if (cache.size > 50) cache.clear()
    cache.set(year, c)
    return c
  }
  const earliest = [...list].sort((a, b) => wallKey(a.start) - wallKey(b.start))[0]
  const offsetAt = (ms: number) => {
    const y = new Date(ms).getUTCFullYear()
    const c = changes(y)
    let off: number | undefined
    for (const x of c) if (x.at <= ms) off = x.to
    if (off === undefined) {
      // before every change this year: the last change of earlier years
      const prev = changes(y - 1).filter((x) => x.at <= ms)
      off = prev.length ? prev[prev.length - 1].to : earliest.from
    }
    return off
  }
  return zoneFrom(id, offsetAt)
}

// ---- Windows zone names (from Outlook and Exchange) to IANA ----

export const WINDOWS_ZONES: Record<string, string> = {
  'Dateline Standard Time': 'Etc/GMT+12',
  'UTC-11': 'Etc/GMT+11',
  'Aleutian Standard Time': 'America/Adak',
  'Hawaiian Standard Time': 'Pacific/Honolulu',
  'Marquesas Standard Time': 'Pacific/Marquesas',
  'Alaskan Standard Time': 'America/Anchorage',
  'UTC-09': 'Etc/GMT+9',
  'Pacific Standard Time (Mexico)': 'America/Tijuana',
  'UTC-08': 'Etc/GMT+8',
  'Pacific Standard Time': 'America/Los_Angeles',
  'US Mountain Standard Time': 'America/Phoenix',
  'Mountain Standard Time (Mexico)': 'America/Mazatlan',
  'Mountain Standard Time': 'America/Denver',
  'Yukon Standard Time': 'America/Whitehorse',
  'Central America Standard Time': 'America/Guatemala',
  'Central Standard Time': 'America/Chicago',
  'Easter Island Standard Time': 'Pacific/Easter',
  'Central Standard Time (Mexico)': 'America/Mexico_City',
  'Canada Central Standard Time': 'America/Regina',
  'SA Pacific Standard Time': 'America/Bogota',
  'Eastern Standard Time (Mexico)': 'America/Cancun',
  'Eastern Standard Time': 'America/New_York',
  'Haiti Standard Time': 'America/Port-au-Prince',
  'Cuba Standard Time': 'America/Havana',
  'US Eastern Standard Time': 'America/Indiana/Indianapolis',
  'Turks And Caicos Standard Time': 'America/Grand_Turk',
  'Paraguay Standard Time': 'America/Asuncion',
  'Atlantic Standard Time': 'America/Halifax',
  'Venezuela Standard Time': 'America/Caracas',
  'Central Brazilian Standard Time': 'America/Cuiaba',
  'SA Western Standard Time': 'America/La_Paz',
  'Pacific SA Standard Time': 'America/Santiago',
  'Newfoundland Standard Time': 'America/St_Johns',
  'Tocantins Standard Time': 'America/Araguaina',
  'E. South America Standard Time': 'America/Sao_Paulo',
  'SA Eastern Standard Time': 'America/Cayenne',
  'Argentina Standard Time': 'America/Buenos_Aires',
  'Greenland Standard Time': 'America/Godthab',
  'Montevideo Standard Time': 'America/Montevideo',
  'Magallanes Standard Time': 'America/Punta_Arenas',
  'Saint Pierre Standard Time': 'America/Miquelon',
  'Bahia Standard Time': 'America/Bahia',
  'UTC-02': 'Etc/GMT+2',
  'Mid-Atlantic Standard Time': 'Etc/GMT+2',
  'Azores Standard Time': 'Atlantic/Azores',
  'Cape Verde Standard Time': 'Atlantic/Cape_Verde',
  UTC: 'Etc/UTC',
  'Coordinated Universal Time': 'Etc/UTC',
  'GMT Standard Time': 'Europe/London',
  'Greenwich Standard Time': 'Atlantic/Reykjavik',
  'Sao Tome Standard Time': 'Africa/Sao_Tome',
  'Morocco Standard Time': 'Africa/Casablanca',
  'W. Europe Standard Time': 'Europe/Berlin',
  'Central Europe Standard Time': 'Europe/Budapest',
  'Romance Standard Time': 'Europe/Paris',
  'Central European Standard Time': 'Europe/Warsaw',
  'W. Central Africa Standard Time': 'Africa/Lagos',
  'Jordan Standard Time': 'Asia/Amman',
  'GTB Standard Time': 'Europe/Bucharest',
  'Middle East Standard Time': 'Asia/Beirut',
  'Egypt Standard Time': 'Africa/Cairo',
  'E. Europe Standard Time': 'Europe/Chisinau',
  'Syria Standard Time': 'Asia/Damascus',
  'West Bank Standard Time': 'Asia/Hebron',
  'South Africa Standard Time': 'Africa/Johannesburg',
  'FLE Standard Time': 'Europe/Kiev',
  'Israel Standard Time': 'Asia/Jerusalem',
  'South Sudan Standard Time': 'Africa/Juba',
  'Kaliningrad Standard Time': 'Europe/Kaliningrad',
  'Sudan Standard Time': 'Africa/Khartoum',
  'Libya Standard Time': 'Africa/Tripoli',
  'Namibia Standard Time': 'Africa/Windhoek',
  'Arabic Standard Time': 'Asia/Baghdad',
  'Turkey Standard Time': 'Europe/Istanbul',
  'Arab Standard Time': 'Asia/Riyadh',
  'Belarus Standard Time': 'Europe/Minsk',
  'Russian Standard Time': 'Europe/Moscow',
  'E. Africa Standard Time': 'Africa/Nairobi',
  'Volgograd Standard Time': 'Europe/Volgograd',
  'Iran Standard Time': 'Asia/Tehran',
  'Arabian Standard Time': 'Asia/Dubai',
  'Astrakhan Standard Time': 'Europe/Astrakhan',
  'Azerbaijan Standard Time': 'Asia/Baku',
  'Russia Time Zone 3': 'Europe/Samara',
  'Mauritius Standard Time': 'Indian/Mauritius',
  'Saratov Standard Time': 'Europe/Saratov',
  'Georgian Standard Time': 'Asia/Tbilisi',
  'Caucasus Standard Time': 'Asia/Yerevan',
  'Afghanistan Standard Time': 'Asia/Kabul',
  'West Asia Standard Time': 'Asia/Tashkent',
  'Ekaterinburg Standard Time': 'Asia/Yekaterinburg',
  'Pakistan Standard Time': 'Asia/Karachi',
  'Qyzylorda Standard Time': 'Asia/Qyzylorda',
  'India Standard Time': 'Asia/Kolkata',
  'Sri Lanka Standard Time': 'Asia/Colombo',
  'Nepal Standard Time': 'Asia/Kathmandu',
  'Central Asia Standard Time': 'Asia/Almaty',
  'Bangladesh Standard Time': 'Asia/Dhaka',
  'Omsk Standard Time': 'Asia/Omsk',
  'Myanmar Standard Time': 'Asia/Yangon',
  'SE Asia Standard Time': 'Asia/Bangkok',
  'Altai Standard Time': 'Asia/Barnaul',
  'W. Mongolia Standard Time': 'Asia/Hovd',
  'North Asia Standard Time': 'Asia/Krasnoyarsk',
  'N. Central Asia Standard Time': 'Asia/Novosibirsk',
  'Tomsk Standard Time': 'Asia/Tomsk',
  'China Standard Time': 'Asia/Shanghai',
  'North Asia East Standard Time': 'Asia/Irkutsk',
  'Singapore Standard Time': 'Asia/Singapore',
  'W. Australia Standard Time': 'Australia/Perth',
  'Taipei Standard Time': 'Asia/Taipei',
  'Ulaanbaatar Standard Time': 'Asia/Ulaanbaatar',
  'Aus Central W. Standard Time': 'Australia/Eucla',
  'Transbaikal Standard Time': 'Asia/Chita',
  'Tokyo Standard Time': 'Asia/Tokyo',
  'North Korea Standard Time': 'Asia/Pyongyang',
  'Korea Standard Time': 'Asia/Seoul',
  'Yakutsk Standard Time': 'Asia/Yakutsk',
  'Cen. Australia Standard Time': 'Australia/Adelaide',
  'AUS Central Standard Time': 'Australia/Darwin',
  'E. Australia Standard Time': 'Australia/Brisbane',
  'AUS Eastern Standard Time': 'Australia/Sydney',
  'West Pacific Standard Time': 'Pacific/Port_Moresby',
  'Tasmania Standard Time': 'Australia/Hobart',
  'Vladivostok Standard Time': 'Asia/Vladivostok',
  'Lord Howe Standard Time': 'Australia/Lord_Howe',
  'Bougainville Standard Time': 'Pacific/Bougainville',
  'Russia Time Zone 10': 'Asia/Srednekolymsk',
  'Magadan Standard Time': 'Asia/Magadan',
  'Norfolk Standard Time': 'Pacific/Norfolk',
  'Sakhalin Standard Time': 'Asia/Sakhalin',
  'Central Pacific Standard Time': 'Pacific/Guadalcanal',
  'Russia Time Zone 11': 'Asia/Kamchatka',
  'New Zealand Standard Time': 'Pacific/Auckland',
  'UTC+12': 'Etc/GMT-12',
  'Fiji Standard Time': 'Pacific/Fiji',
  'Chatham Islands Standard Time': 'Pacific/Chatham',
  'UTC+13': 'Etc/GMT-13',
  'Tonga Standard Time': 'Pacific/Tongatapu',
  'Samoa Standard Time': 'Pacific/Apia',
  'Line Islands Standard Time': 'Pacific/Kiritimati'
}

// Outlook sometimes writes the display name instead: "(UTC+01:00) Amsterdam, Berlin, Bern, ...".
const DISPLAY_HINTS: [RegExp, string][] = [
  [/Amsterdam|Berlin|Bern|Rome|Stockholm|Vienna/i, 'Europe/Berlin'],
  [/Brussels|Copenhagen|Madrid|Paris/i, 'Europe/Paris'],
  [/Belgrade|Bratislava|Budapest|Ljubljana|Prague/i, 'Europe/Budapest'],
  [/Sarajevo|Skopje|Warsaw|Zagreb/i, 'Europe/Warsaw'],
  [/Dublin|Edinburgh|Lisbon|London/i, 'Europe/London'],
  [/Eastern Time/i, 'America/New_York'],
  [/Central Time/i, 'America/Chicago'],
  [/Mountain Time/i, 'America/Denver'],
  [/Pacific Time/i, 'America/Los_Angeles'],
  [/Helsinki|Kyiv|Kiev|Riga|Sofia|Tallinn|Vilnius/i, 'Europe/Kiev'],
  [/Athens|Bucharest/i, 'Europe/Bucharest'],
  [/Moscow|St\. Petersburg/i, 'Europe/Moscow'],
  [/Chennai|Kolkata|Mumbai|New Delhi/i, 'Asia/Kolkata'],
  [/Beijing|Chongqing|Hong Kong|Urumqi/i, 'Asia/Shanghai'],
  [/Osaka|Sapporo|Tokyo/i, 'Asia/Tokyo'],
  [/Canberra|Melbourne|Sydney/i, 'Australia/Sydney'],
  [/Auckland|Wellington/i, 'Pacific/Auckland'],
  [/Coordinated Universal Time|^\(UTC\)\s*$/i, 'Etc/UTC']
]

// A TZID as written in a file to an IANA name we can use (null: none we know).
export function ianaFor(tzid: string): string | null {
  const raw = String(tzid ?? '').trim().replace(/^"|"$/g, '')
  if (!raw) return null
  // Some writers prefix a path ("/mozilla.org/20050126_1/Europe/London", "/softwarestudio.org/...").
  const cleaned = raw.replace(/^\/(?:[^/]+\/)*?(?=(?:Africa|America|Antarctica|Asia|Atlantic|Australia|Europe|Indian|Pacific|Etc)\/)/, '')
  if (/^UTC$|^GMT$|^Z$|^Etc\/(UTC|GMT)$/i.test(cleaned)) return 'Etc/UTC'
  if (cleaned.includes('/') && isIanaZone(cleaned)) return cleaned
  const win = WINDOWS_ZONES[cleaned] ?? Object.entries(WINDOWS_ZONES).find(([k]) => k.toLowerCase() === cleaned.toLowerCase())?.[1]
  if (win && isIanaZone(win)) return win
  for (const [re, id] of DISPLAY_HINTS) if (re.test(cleaned) && isIanaZone(id)) return id
  return null
}

const zoneCache = new Map<string, Zone>()

// The zone for a TZID (with its VTIMEZONE rules when the file had them). Unknown and empty: floating.
export function resolveZone(tzid: string | undefined, rules?: Observance[]): Zone {
  if (tzid === 'UTC') return UTC_ZONE
  if (!tzid || tzid === 'floating') return zoneFor(localZoneId())
  const iana = ianaFor(tzid)
  if (iana) return zoneFor(iana)
  if (rules?.length) return rulesZone(tzid, rules)
  return zoneFor(localZoneId())
}

export function zoneFor(iana: string): Zone {
  let z = zoneCache.get(iana)
  if (!z) {
    z = iana === 'Etc/UTC' ? { ...UTC_ZONE, id: 'Etc/UTC' } : isIanaZone(iana) ? ianaZone(iana) : UTC_ZONE
    zoneCache.set(iana, z)
  }
  return z
}

// ---- Writing a VTIMEZONE for an IANA zone (so Outlook and others read our times right) ----

const pad = (n: number, w = 2) => String(n).padStart(w, '0')
const offText = (min: number) => `${min < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(min) / 60))}${pad(Math.abs(min) % 60)}`

// The zone's changes in one year, found by stepping through it (at most two for real zones).
function yearChanges(z: Zone, year: number): { at: number; from: number; to: number }[] {
  const out: { at: number; from: number; to: number }[] = []
  let t = Date.UTC(year, 0, 1)
  const end = Date.UTC(year + 1, 0, 1)
  let prev = z.offsetAt(t)
  const step = 86_400_000
  while (t < end) {
    const next = t + step
    const o = z.offsetAt(next)
    if (o !== prev) {
      let lo = t
      let hi = next
      while (hi - lo > 60_000) {
        const mid = Math.floor((lo + hi) / 2 / 60_000) * 60_000
        if (z.offsetAt(mid) === prev) lo = mid
        else hi = mid
      }
      out.push({ at: hi, from: prev, to: o })
      prev = o
    }
    t = next
  }
  return out
}

const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

export function vtimezoneFor(iana: string, year = new Date().getUTCFullYear()): string[] {
  const z = zoneFor(iana)
  if (z === UTC_ZONE || iana === 'Etc/UTC') return []
  const changes = yearChanges(z, year)
  const lines = ['BEGIN:VTIMEZONE', `TZID:${iana}`]
  if (!changes.length) {
    const o = z.offsetAt(Date.UTC(year, 0, 1))
    lines.push('BEGIN:STANDARD', 'DTSTART:19700101T000000', `TZOFFSETFROM:${offText(o)}`, `TZOFFSETTO:${offText(o)}`, 'END:STANDARD')
  } else
    for (const c of changes.slice(0, 4)) {
      const w = wallFromKey(c.at + c.from * 60_000) // the wall clock just before the change
      const dim = new Date(Date.UTC(w.y, w.m, 0)).getUTCDate()
      const wd = new Date(Date.UTC(w.y, w.m - 1, w.d)).getUTCDay()
      const nth = w.d + 7 > dim ? -1 : Math.ceil(w.d / 7)
      const kind = c.to > c.from ? 'DAYLIGHT' : 'STANDARD'
      lines.push(
        `BEGIN:${kind}`,
        `DTSTART:1970${pad(w.m)}${pad(Math.min(w.d, 28))}T${pad(w.h)}${pad(w.mi)}00`,
        `TZOFFSETFROM:${offText(c.from)}`,
        `TZOFFSETTO:${offText(c.to)}`,
        `RRULE:FREQ=YEARLY;BYMONTH=${w.m};BYDAY=${nth}${DAYS[wd]}`,
        `END:${kind}`
      )
    }
  lines.push('END:VTIMEZONE')
  return lines
}

export const parseOffset = (s: string): number => {
  const m = String(s ?? '').trim().match(/^([+-])(\d{2})(\d{2})(\d{2})?$/)
  if (!m) return NaN
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]))
}
