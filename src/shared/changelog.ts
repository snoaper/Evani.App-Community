// What's New: the one list of release notes (changelog.json, next to this file).
// Evani.App's What's New button and the website's change history both read that
// same file, so they cannot disagree. Pure: no DOM, no Electron. Notes are plain
// words for people who do not write code: what changed for them.
//
// An entry may carry a motion graphic (media), but only when one was asked for:
// nothing here makes one (docs/whats-new.md).

export interface ChangelogMedia {
  kind: 'video'
  /** File name inside whats-new/ (src/renderer/public/whats-new/ in the app, /whats-new/ on the website). */
  file: string
  /** Poster picture shown before play, also a file name inside whats-new/. */
  poster?: string
}

export interface ChangelogEntry {
  /** "0.2.2": three numbers. */
  version: string
  /** "2026-10-13" (a real calendar day). */
  date: string
  title: string
  /** Plain-language bullets, one sentence or two each. */
  notes: string[]
  /** Work that is done but not in a released installer yet (shown as "Coming in the next update"). */
  upcoming?: boolean
  media?: ChangelogMedia
}

const VERSION = /^\d+\.\d+\.\d+$/
const DAY = /^\d{4}-\d{2}-\d{2}$/
const MEDIA_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.(mp4|webm|png|jpg|jpeg|webp)$/
const VIDEO_FILE = /\.(mp4|webm)$/i

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0)
  return 0
}

function validDay(day: string): boolean {
  if (!DAY.test(day)) return false
  const d = new Date(`${day}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day
}

/** Every problem with a raw changelog (an empty list means it is fine). */
export function changelogProblems(raw: unknown): string[] {
  const problems: string[] = []
  const list = (raw as { entries?: unknown } | null)?.entries
  if (!Array.isArray(list) || list.length === 0) return ['"entries" must be a list with at least one version']
  const seen = new Set<string>()
  let prev: { version: string; date: string } | null = null
  list.forEach((e: unknown, i) => {
    const at = `entry ${i + 1}`
    const x = e as Partial<ChangelogEntry> | null
    if (!x || typeof x !== 'object') return void problems.push(`${at}: not an object`)
    const name = typeof x.version === 'string' ? `version ${x.version}` : at
    if (typeof x.version !== 'string' || !VERSION.test(x.version)) problems.push(`${at}: version must look like 1.2.3`)
    else if (seen.has(x.version)) problems.push(`${name}: listed twice`)
    else seen.add(x.version)
    if (typeof x.date !== 'string' || !validDay(x.date)) problems.push(`${name}: date must be a real day like 2026-10-13`)
    if (typeof x.title !== 'string' || !x.title.trim()) problems.push(`${name}: title is missing`)
    if (!Array.isArray(x.notes) || x.notes.length === 0 || x.notes.some((n) => typeof n !== 'string' || !n.trim())) problems.push(`${name}: notes must be a list of non-empty sentences`)
    if (x.upcoming !== undefined && typeof x.upcoming !== 'boolean') problems.push(`${name}: upcoming must be true or false`)
    if (x.media !== undefined) {
      const m = x.media as Partial<ChangelogMedia> | null
      if (!m || typeof m !== 'object' || m.kind !== 'video') problems.push(`${name}: media.kind must be "video"`)
      else {
        if (typeof m.file !== 'string' || !MEDIA_FILE.test(m.file) || !VIDEO_FILE.test(m.file)) problems.push(`${name}: media.file must be a plain .mp4 or .webm file name`)
        if (m.poster !== undefined && (typeof m.poster !== 'string' || !MEDIA_FILE.test(m.poster) || VIDEO_FILE.test(m.poster))) problems.push(`${name}: media.poster must be a plain picture file name`)
      }
    }
    if (prev && typeof x.version === 'string' && VERSION.test(x.version) && compareVersions(prev.version, x.version) <= 0) problems.push(`${name}: versions must run newest first`)
    if (prev && typeof x.date === 'string' && validDay(x.date) && prev.date < x.date) problems.push(`${name}: a newer version cannot have an older date`)
    if (typeof x.version === 'string' && VERSION.test(x.version) && typeof x.date === 'string' && validDay(x.date)) prev = { version: x.version, date: x.date }
  })
  return problems
}

/** The entries, newest first, or an error that says what is wrong with the file. */
export function parseChangelog(raw: unknown): ChangelogEntry[] {
  const problems = changelogProblems(raw)
  if (problems.length) throw new Error(`changelog.json: ${problems.join('; ')}`)
  return (raw as { entries: ChangelogEntry[] }).entries
}

/** The newest version in the list (the first one), or '' for an empty list. */
export function latestVersion(entries: ChangelogEntry[]): string {
  return entries[0]?.version ?? ''
}

/**
 * Whether the newest notes have not been seen: nothing seen yet, or what was seen is older than
 * the newest version. A "seen" value that is not a version counts as nothing seen.
 */
export function hasUnseen(entries: ChangelogEntry[], lastSeen: string | null | undefined): boolean {
  const newest = latestVersion(entries)
  if (!newest) return false
  if (typeof lastSeen !== 'string' || !VERSION.test(lastSeen)) return true
  return compareVersions(newest, lastSeen) > 0
}

/** The address of a media file on the page that shows it. */
export function mediaUrl(base: string, file: string): string {
  return `${base.replace(/\/+$/, '')}/${encodeURIComponent(file)}`
}
