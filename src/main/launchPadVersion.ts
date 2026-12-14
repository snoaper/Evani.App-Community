// Launch Pad's version step, read-only (src/shared/launchPad.ts holds the rules; docs/launch-pad.md).
// The current version is the newest release that has gone out: the highest vX.Y.Z tag in the repo,
// whichever branch it sits on (a release tag is made only after its release is published, by
// scripts/release-source-archive.mjs). package.json's version is used only when there is no such tag:
// the main branch's file lags whenever a release branch isn't merged back (0.5.1, 2026-11-10). Then the
// commit subjects and bodies since that tag, and the release notes (docs/releases/*.md) changed since
// it. No AI call, no network, nothing written. Plain git through the repo's bounded runner.
import fs from 'node:fs'
import path from 'node:path'
import { gitText } from './boundedRunCore'
import type { GraphCommit, VersionFacts } from '../shared/launchPad'

const MAX_COMMITS = 300
const MAX_GRAPH = 800
const MAX_NOTE_BYTES = 200_000
const SEP_COMMIT = '\u001e'
const SEP_FIELD = '\u001f'

export function parseCommitLog(text: string): { subject: string; body: string }[] {
  return text
    .split(SEP_COMMIT)
    .map((chunk) => {
      const [subject = '', ...rest] = chunk.split(SEP_FIELD)
      return { subject: subject.trim(), body: rest.join(SEP_FIELD).trim() }
    })
    .filter((c) => c.subject)
}

export async function readVersionFacts(projectPath: string): Promise<VersionFacts> {
  const pkg = JSON.parse(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8')) as { version?: unknown }
  const pkgVersion = typeof pkg.version === 'string' ? pkg.version : ''
  const git = (args: string[]) => gitText(projectPath, args, { timeoutMs: 20_000, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })

  let tag: string | null = null
  try {
    tag = newestReleaseTag(await git(['tag', '--list', 'v[0-9]*']))
  } catch {
    tag = null // no release tag yet
  }
  const version = tag ? tag.slice(1) : pkgVersion

  const range = tag ? [`${tag}..HEAD`] : []
  const log = await git(['log', '--no-merges', `-n${tag ? MAX_COMMITS : 30}`, `--format=%s${SEP_FIELD}%b${SEP_COMMIT}`, ...range])
  const commits = parseCommitLog(log)

  // Every commit since the tag, merges included, with parents, and the first-parent line: the release's
  // contents are grouped from these (releaseEntries). Two git calls; optional (a failure leaves no graph).
  let graph: VersionFacts['graph']
  if (tag) {
    try {
      const all = parseGraphLog(await git(['log', `-n${MAX_GRAPH}`, `--format=%H${SEP_FIELD}%P${SEP_FIELD}%s${SEP_FIELD}%b${SEP_COMMIT}`, ...range]))
      const firstParent = (await git(['rev-list', '--first-parent', `--max-count=${MAX_GRAPH}`, ...range])).split(/\r?\n/).map((h) => h.trim()).filter(Boolean)
      graph = { commits: all, firstParent }
    } catch {
      graph = undefined
    }
  }

  const notes: string[] = []
  if (tag) {
    try {
      // From where this branch and the release meet (the tag itself when it is in this branch's history),
      // so notes only the release branch has don't count as changed here.
      const base = (await git(['merge-base', tag, 'HEAD']).catch(() => '')).trim() || tag
      const names = (await git(['diff', '--name-only', base, '--', 'docs/releases'])).split(/\r?\n/).filter((n) => /^docs\/releases\/[^/]+\.md$/.test(n) && !/README\.md$/i.test(n))
      for (const n of names.slice(0, 20)) {
        try {
          notes.push(fs.readFileSync(path.join(projectPath, n), 'utf8').slice(0, MAX_NOTE_BYTES))
        } catch {
          /* a deleted note: nothing to read */
        }
      }
    } catch {
      /* notes are optional */
    }
  }
  return { version, tag, commits, notes, ...(graph ? { graph } : {}) }
}

export function parseGraphLog(text: string): GraphCommit[] {
  return text
    .split(SEP_COMMIT)
    .map((chunk) => {
      const [hash = '', parents = '', subject = '', ...rest] = chunk.split(SEP_FIELD)
      return { hash: hash.trim(), parents: parents.trim().split(/\s+/).filter(Boolean), subject: subject.trim(), body: rest.join(SEP_FIELD).trim() }
    })
    .filter((c) => /^[0-9a-f]{7,64}$/.test(c.hash))
}

// The newest release tag in `git tag --list` output: strict vX.Y.Z only (an old "v1.0" or a "-rc" tag is
// not a release), compared as numbers. null when there is none.
export function newestReleaseTag(list: string): string | null {
  let best: { tag: string; v: [number, number, number] } | null = null
  for (const line of list.split(/\r?\n/)) {
    const tag = line.trim()
    const m = /^v(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.exec(tag)
    if (!m) continue
    const v: [number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3])]
    if (!best || v[0] > best.v[0] || (v[0] === best.v[0] && (v[1] > best.v[1] || (v[1] === best.v[1] && v[2] > best.v[2])))) best = { tag, v }
  }
  return best ? best.tag : null
}
