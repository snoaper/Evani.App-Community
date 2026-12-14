// A project's deliverables, and which versions of them stay (pure: no fs, no Electron).
//
// The owner's brief "Disk clean-up retention policy" (2 Dec 2026; the rule is SAFE-47, his words are in
// docs/disk-clean-up-retention.md). For Evani.Map he chose to record each project's finished results and versions, so
// clean-up knows what to keep.
//
// This file holds the record's shape and reading (`<project>/.evani/deliverables.json`, docs/disk-clean-up-retention.md),
// how an output's kind is told when the record says nothing (by its extension or its folder), and which versions of one
// kind stay: exactly the newest KEEP_VERSIONS of each kind's stream. The rules that use it are src/main/diskPolicyCore.ts.

import { splitExt, versionOf } from './diskVersions'

export const DELIVERABLES_FILE = 'deliverables.json'
export const DELIVERABLES_SCHEMA = 1
// The deliverable policy keeps this many versions of each kind of output (the owner: "the last two versions").
export const KEEP_VERSIONS = 2

// What an output is, in the words the report and the list use. The record may name its own kinds; any text is a kind.
export const OUTPUT_KINDS: Readonly<Record<string, string>> = {
  'game-build': 'Game build',
  'app-package': 'App package or installer',
  website: 'Website build',
  video: 'Video',
  'final-images': 'Final images',
  audio: 'Audio',
  model: '3D model or scene export',
  document: 'Document or report',
  'source-maps': 'Release source maps',
  package: 'Packaged archive',
  other: 'Other output'
}
export const kindLabel = (kind: string): string => OUTPUT_KINDS[kind] ?? kind

// One kind of output a project ships. `paths` say where its versions are (project-relative, `/` between parts, `*` is
// any run of characters inside one part, `**` any number of parts, `?` one character); each match is one version. A
// `stream` is one named outcome inside a kind (a trailer and a gameplay video are two streams of `video`): the newest
// two of each stream stay. Without one, the versions of a kind that look like versions of each other (the same name
// with another version mark) are one stream, and the rest of the kind's outputs are one stream together.
export interface DeliverableKind {
  kind: string
  label?: string
  paths: string[]
  stream?: string
  keep?: number // at most 5 (default KEEP_VERSIONS)
}

// Sources that can't be made again and are not in git (art, recordings, references, hand-made data): never Safe to delete.
export interface DeliverableSource {
  paths: string[]
  why: string
}

export interface DeliverablesRecord {
  version: typeof DELIVERABLES_SCHEMA
  updatedAt?: number
  by?: string // who wrote it: the helper's name, "Evani.Map" or "owner"
  kinds: DeliverableKind[]
  sources?: DeliverableSource[]
  // Folders (project-relative, same patterns) that a build or tool makes again from what is kept: Safe to delete when
  // the owner ticks them, never by themselves.
  rebuildable?: string[]
}

export const EMPTY_DELIVERABLES: DeliverablesRecord = { version: DELIVERABLES_SCHEMA, kinds: [] }

const MAX_PATTERNS = 200
const MAX_KINDS = 100
const MAX_KEEP = 5

const text = (v: unknown, max = 200): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const slash = (p: string): string => p.replace(/\\/g, '/').replace(/^\.?\/+/, '').replace(/\/+$/, '')
const patterns = (v: unknown): string[] =>
  (Array.isArray(v) ? v : [])
    .map((x) => slash(text(x, 300)))
    // Never an absolute path, a parent folder or the whole project: a record can only speak about what is inside.
    .filter((x) => x && !/^[a-z]:/i.test(x) && !x.split('/').includes('..') && x !== '*' && x !== '**')
    .slice(0, MAX_PATTERNS)

// Read the record's text. Never throws: what can't be read is left out and named in `problems` (a damaged record only
// ever means less is known, which keeps more).
export function parseDeliverables(raw: string | null | undefined): { record: DeliverablesRecord; problems: string[] } {
  const problems: string[] = []
  let j: any
  try {
    j = JSON.parse(String(raw ?? ''))
  } catch {
    return { record: { ...EMPTY_DELIVERABLES, kinds: [] }, problems: raw ? ['the record is not valid JSON'] : [] }
  }
  if (!j || typeof j !== 'object') return { record: { ...EMPTY_DELIVERABLES, kinds: [] }, problems: ['the record is not an object'] }
  if (j.version !== DELIVERABLES_SCHEMA) problems.push(`the record's version is ${String(j.version)}, read as ${DELIVERABLES_SCHEMA}`)
  const kinds: DeliverableKind[] = []
  for (const k of (Array.isArray(j.kinds) ? j.kinds : []).slice(0, MAX_KINDS)) {
    const kind = text(k?.kind, 60).toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
    const paths = patterns(k?.paths)
    if (!kind || !paths.length) {
      problems.push('a kind with no name or no usable path was left out')
      continue
    }
    const keep = Number.isFinite(Number(k?.keep)) ? Math.min(MAX_KEEP, Math.max(1, Math.floor(Number(k.keep)))) : undefined
    kinds.push({ kind, ...(text(k?.label, 80) ? { label: text(k.label, 80) } : {}), paths, ...(text(k?.stream, 80) ? { stream: text(k.stream, 80) } : {}), ...(keep ? { keep } : {}) })
  }
  const sources: DeliverableSource[] = []
  for (const s of (Array.isArray(j.sources) ? j.sources : []).slice(0, MAX_KINDS)) {
    const paths = patterns(s?.paths)
    if (paths.length) sources.push({ paths, why: text(s?.why, 200) || 'Named in the project’s record of what can’t be made again' })
  }
  const rebuildable = patterns(j.rebuildable)
  const record: DeliverablesRecord = {
    version: DELIVERABLES_SCHEMA,
    ...(Number.isFinite(Number(j.updatedAt)) ? { updatedAt: Number(j.updatedAt) } : {}),
    ...(text(j.by, 80) ? { by: text(j.by, 80) } : {}),
    kinds,
    ...(sources.length ? { sources } : {}),
    ...(rebuildable.length ? { rebuildable } : {})
  }
  return { record, problems }
}

// ---- Patterns ----

const escapeRe = (s: string): string => s.replace(/[.+^${}()|[\]\\]/g, '\\$&')
const reCache = new Map<string, RegExp>()
export function patternRe(pattern: string): RegExp {
  const hit = reCache.get(pattern)
  if (hit) return hit
  let out = ''
  const p = slash(pattern)
  for (let i = 0; i < p.length; i++) {
    if (p.startsWith('**/', i)) {
      out += '(?:.*/)?'
      i += 2
    } else if (p.startsWith('**', i)) {
      out += '.*'
      i += 1
    } else if (p[i] === '*') out += '[^/]*'
    else if (p[i] === '?') out += '[^/]'
    else out += escapeRe(p[i])
  }
  const re = new RegExp(`^${out}(?:/.*)?$`, 'i') // a match also covers everything inside it
  if (reCache.size > 2000) reCache.clear()
  reCache.set(pattern, re)
  return re
}
export const matches = (patternList: readonly string[] | undefined, rel: string): boolean => !!patternList?.some((p) => patternRe(p).test(slash(rel)))

// The record's kind for a path (the first that names it), or null.
export function recordKindOf(record: DeliverablesRecord | null | undefined, rel: string): DeliverableKind | null {
  return record?.kinds.find((k) => matches(k.paths, rel)) ?? null
}
export const recordSourceOf = (record: DeliverablesRecord | null | undefined, rel: string): DeliverableSource | null => record?.sources?.find((s) => matches(s.paths, rel)) ?? null
export const recordRebuildable = (record: DeliverablesRecord | null | undefined, rel: string): boolean => matches(record?.rebuildable, rel)

// ---- Telling a kind of output when the record says nothing ----

const EXT_KIND: [RegExp, string][] = [
  [/^\.(msi|msix|appx|appxbundle|dmg|pkg|apk|aab|ipa|deb|rpm|appimage)$/, 'app-package'],
  [/^\.(mp4|webm|mov|mkv|avi|m4v|gifv)$/, 'video'],
  [/^\.(png|jpe?g|webp|gif|bmp|tiff?|exr|psd|svg)$/, 'final-images'],
  [/^\.(wav|mp3|ogg|flac|m4a|aac|opus)$/, 'audio'],
  [/^\.(glb|gltf|fbx|obj|usd|usdz|usda|blend|stl|3mf|ply)$/, 'model'],
  [/^\.(pdf|docx?|xlsx?|pptx?|md|epub)$/, 'document'],
  [/^\.(zip|7z|rar|tar|tgz|gz|xz)$/, 'package'],
  [/^\.(exe)$/, 'app-package']
]
const GAME_DIR = /^(dist|build|builds|web-?build|www|out|export|exports|bundle|publish|public-build|playable|game-build)(?:[-_. ]|$)|(?:[-_. ])(dist|build|export|playable)$/i
const PACKAGE_DIR = /^(release|releases|installers?|packages?|artifacts?|release-artifacts?)$/i

// The kind of one output by its own name, or null when it does not look like an output at all.
export function defaultKindOf(rel: string, isDir: boolean): string | null {
  const parts = slash(rel).split('/').filter(Boolean)
  const name = parts[parts.length - 1] ?? ''
  if (!name) return null
  if (isDir) {
    if (parts.some((p) => PACKAGE_DIR.test(p))) return 'app-package'
    if (parts.some((p) => GAME_DIR.test(p)) || /^v?\d+\.\d+\.\d+/.test(name)) return 'game-build'
    return null
  }
  const { ext } = splitExt(name, false)
  if (/^(setup|install(er)?).*\.exe$/i.test(name)) return 'app-package'
  for (const [re, kind] of EXT_KIND) if (re.test(ext)) return kind
  return null
}

// ---- Which versions of one kind stay ----

export interface OutputVersion {
  id: string // the item's id (its path from the project folder)
  name: string // its last name part
  isDir: boolean
  newest: number // when it was last changed (ms)
}
export interface VersionPlace {
  kind: string
  stream: string
  rank: number // 1 is the newest
  of: number // how many versions the stream has
  keep: boolean
  newestId: string // the newest version's id
  keptIds: string[] // every version that stays, newest first
}

// A stream's versions in order, newest first: by version number when two or more carry one (the number is what the
// maker wrote; a later copy of an old version has a newer time), else by last change. Ties go to the later change, then
// the name, so the order is always the same.
export function newestFirst<T extends OutputVersion & { nums?: number[] | null }>(members: readonly T[]): T[] {
  const withNums = members.filter((m) => m.nums && m.nums.length).length >= 2
  const cmp = (a: number[] | null | undefined, b: number[] | null | undefined): number => {
    const x = a ?? []
    const y = b ?? []
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const d = (y[i] ?? 0) - (x[i] ?? 0)
      if (d) return d
    }
    return 0
  }
  return [...members].sort((a, b) => (withNums ? cmp(a.nums, b.nums) : 0) || b.newest - a.newest || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

// The stream a version belongs to when the record names none: its name without its version mark, in its own folder.
export function streamOf(v: Pick<OutputVersion, 'id' | 'name' | 'isDir'>): string {
  const parts = slash(v.id).split('/')
  parts.pop()
  const w = versionOf(v.name, v.isDir)
  return `${parts.join('/')}|${w.stem}${w.ext}`
}

export interface VersionInput extends OutputVersion {
  kind: string
  stream?: string
  keep?: number
}

// Exactly the newest `keep` versions of each stream of each kind stay; every older one is an older version.
export function planVersions(entries: readonly VersionInput[], keepDefault = KEEP_VERSIONS): Map<string, VersionPlace> {
  const groups = new Map<string, (VersionInput & { nums: number[] | null })[]>()
  for (const e of entries) {
    const stream = e.stream || streamOf(e)
    const key = `${e.kind}\u0000${stream}`
    const v = versionOf(e.name, e.isDir)
    groups.set(key, [...(groups.get(key) ?? []), { ...e, stream, nums: v.nums }])
  }
  const out = new Map<string, VersionPlace>()
  for (const list of groups.values()) {
    const ordered = newestFirst(list)
    const keep = Math.max(1, Math.min(MAX_KEEP, Math.floor(ordered[0].keep ?? keepDefault)))
    const kept = ordered.slice(0, keep).map((m) => m.id)
    ordered.forEach((m, i) => out.set(m.id, { kind: m.kind, stream: m.stream ?? '', rank: i + 1, of: ordered.length, keep: i < keep, newestId: ordered[0].id, keptIds: kept }))
  }
  return out
}

// "version 2 of 5, the newest" in plain words, for a row.
export function placeText(p: VersionPlace): string {
  const label = kindLabel(p.kind).toLowerCase()
  return p.of === 1 ? `the only version of this ${label}` : `${p.rank === 1 ? 'the newest' : p.rank === 2 ? 'the second newest' : `number ${p.rank} by age`} of ${p.of} versions of this ${label}`
}
