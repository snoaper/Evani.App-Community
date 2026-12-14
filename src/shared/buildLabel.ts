// The version label at the bottom of the main window (BuildVersionLabel.tsx), composed in ONE place.
//
//   release install   "0.5.3"
//   dev install       "0.5.3 · build 5231 · a1b2c3d"   (the commit count, then the short commit id)
//   built with edits  "0.5.3 · build 5231 · a1b2c3d+"  (a "+": files differ from that commit)
//   no Git facts      "0.5.3 · build unknown"          (never a stale or blank value)
//
// Where the inputs come from: the version is the build's own package.json (app.getVersion()); the revision is what
// the build stamped into itself when it was made (out/main/vibedeck-build.json: rust-shell/scripts/buildStamp.mjs
// computes it from Git on every build, package.mjs writes it). The running app never asks Git for the label, and
// nothing here is typed by hand. A build made without Git facts (or an older one that has no count) says "unknown".
//
// Two installs built from the same commit show the same string: the short id is the first 7 characters of the full
// commit id (Git's own `--short` grows with the repository, so two PCs could disagree), and the count is
// `git rev-list --count HEAD`, which depends only on the commit. Tests: tests/buildLabel.test.mjs.

// What the build wrote about itself (BuildInfo in types.ts is a superset: only these keys matter here).
export interface BuildStampFacts {
  commit?: string // the full commit id
  short?: string // Git's short id (used only when `commit` is missing)
  count?: number | null // commits up to it (git rev-list --count HEAD); null when Git couldn't tell
  unsaved?: boolean // built with changes that aren't in that commit (tracked edits, or new source files)
  kind?: string // 'self' (Restart & update), 'release' (the website build), 'test', 'beta'
  builtAt?: string // ISO time the build was made (the tooltip only: never part of the label's text)
  fingerprint?: string // the app files' fingerprint (scripts/buildFingerprint.mjs)
  nativeFingerprint?: string // the Rust program's fingerprint (rust-shell/scripts/shellFingerprint.mjs)
}

export interface BuildLabel {
  version: string
  dev: boolean // a source-built install: the revision is shown
  revision: 'known' | 'unknown' | 'none' // none: a release install, no revision
  count: number | null
  id: string // the short commit id ('' when unknown)
  changed: boolean // the "+"
  text: string // the whole label: tooltip, accessible name, what a click copies
  // The full facts for the tooltip (never part of `text`, so a different build time can't make two PCs look different).
  commit: string // the full commit id ('' when unknown)
  builtAt: string // ISO ('' when unknown)
  appFiles: string // the first 12 of the app files' fingerprint ('' when unknown)
  program: string // the first 12 of the Rust program's fingerprint ('' when unknown)
  // The label's pieces, for narrow widths: the window drops "build" first, then the count, then the id, then the revision.
  // Longest first; the first is `text`.
  forms: string[]
}

export const UNKNOWN_VERSION = 'unknown'
const SHORT_ID_LENGTH = 7
const HEX = /^[0-9a-f]+$/i

// THE one place that decides whether an install counts as a dev version (the owner's card on this is still open, so
// this is the starting default and his answer is a change to this function alone): a build made on this PC from the
// source folder (Restart & update, package.mjs, a test build) is dev; the build the release pipeline makes for the
// website says kind 'release' and is not. A build with no stamp, or a stamp with no kind, can't prove it is a release,
// so it counts as dev and says "unknown" rather than hiding what it is.
export function isDevBuild(stamp: BuildStampFacts | null | undefined): boolean {
  return stamp?.kind !== 'release'
}

// The first 7 characters of the commit id, or '' when the stamp holds no real id.
export function shortCommitId(stamp: BuildStampFacts | null | undefined): string {
  const full = String(stamp?.commit ?? '').trim()
  const from = full.length >= SHORT_ID_LENGTH ? full : String(stamp?.short ?? '').trim()
  return from.length >= SHORT_ID_LENGTH && HEX.test(from) ? from.slice(0, SHORT_ID_LENGTH).toLowerCase() : ''
}

const countOf = (stamp: BuildStampFacts | null | undefined): number | null => {
  const n = stamp?.count
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null
}

const FP_LENGTH = 12
const fpOf = (x: unknown): string => {
  const f = String(x ?? '').trim()
  return HEX.test(f) ? f.slice(0, FP_LENGTH).toLowerCase() : ''
}

export function composeBuildLabel(version: string | null | undefined, stamp: BuildStampFacts | null | undefined): BuildLabel {
  const v = String(version ?? '').trim() || UNKNOWN_VERSION
  const facts = {
    commit: HEX.test(String(stamp?.commit ?? '').trim()) ? String(stamp?.commit).trim().toLowerCase() : '',
    builtAt: Number.isNaN(new Date(String(stamp?.builtAt ?? '')).getTime()) ? '' : String(stamp?.builtAt),
    appFiles: fpOf(stamp?.fingerprint),
    program: fpOf(stamp?.nativeFingerprint)
  }
  if (!isDevBuild(stamp)) return { version: v, dev: false, revision: 'none', count: null, id: '', changed: false, text: v, ...facts, forms: [v] }
  const id = shortCommitId(stamp)
  if (!id) {
    const text = `${v} · build unknown`
    return { version: v, dev: true, revision: 'unknown', count: null, id: '', changed: false, text, ...facts, forms: [text, v] }
  }
  const count = countOf(stamp)
  const changed = stamp?.unsaved === true
  const mark = changed ? '+' : ''
  const n = count === null ? '?' : String(count)
  const forms = [`${v} · build ${n} · ${id}${mark}`, `${v} · ${n} · ${id}${mark}`, `${v} · ${id}${mark}`, v]
  return { version: v, dev: true, revision: 'known', count, id, changed, text: forms[0], ...facts, forms }
}

// The tooltip and accessible name: the whole label, and for a "+" what it means, then the full facts. `sameAs`: what the
// two-PC check says about this build against the other PC's (BuildVersionLabel.tsx), one plain line, or ''.
export function buildLabelTitle(label: BuildLabel, copied = false, sameAs = ''): string {
  if (copied) return `Copied: ${label.text}`
  const more = label.changed ? ' ("+": built with changes that are not saved in that commit)' : label.revision === 'unknown' ? ' (Git could not say which build this is)' : ''
  const lines = [`Evani.App ${label.text}${more}. Click to copy.`]
  if (sameAs) lines.push(sameAs)
  if (label.dev) {
    lines.push('A dev build: made on this PC from the source folder (Restart & update).')
    lines.push(`Version ${label.version}`)
    if (label.commit) lines.push(`Commit ${label.commit}`)
    if (label.builtAt) lines.push(`Built ${label.builtAt}`)
    if (label.program) lines.push(`Rust program ${label.program}: the same on both PCs means the program itself did not change`)
    if (label.appFiles) lines.push(`App files ${label.appFiles}`)
  }
  return lines.join('\n')
}

// What the two-PC check (src/shared/pcSync.ts) says about this build, as the label's mark and tooltip line.
export function sameAsOther(view: { available: boolean; on: boolean; phase: string; remoteShort?: string } | null | undefined): { mark: '' | 'same' | 'different'; line: string } {
  if (!view || !view.available || !view.on) return { mark: '', line: '' }
  const r = view.remoteShort ? ` (${view.remoteShort})` : ''
  if (view.phase === 'in-step') return { mark: 'same', line: `Same version as your other PC${r}: both match the shared GitHub copy.` }
  if (view.phase === 'leading' || view.phase === 'following' || view.phase === 'stopped' || view.phase === 'held') return { mark: 'different', line: `Different from your other PC${r}: see Settings › Updates.` }
  return { mark: '', line: '' }
}
