// "What's in this update": plain-language bullets for Restart & update, shown in
// the Restart & update dialog, Settings › Updates, EVANI AI's confirmation question
// and the "Updated to …" notice after a restart.
//
// Pure rules here (no Electron, no git, no Claude), shared by the main process
// (src/main/updateSummary.ts gathers the facts and makes the call), the window
// and the tests (tests/updateSummary.test.mjs):
//   - what goes into the call (commit subjects and bodies since the running
//     build, uncommitted build files), trimmed;
//   - reading its reply (zod), and the fallback when the call fails (the raw
//     commit subjects);
//   - the cache key (running fingerprint → current fingerprint);
//   - the "still being made" warning when an agent in Evani.App's own project
//     is working;
//   - the finished work that isn't in the installed build (pendingWork.ts, the same list
//     as the chat's "still waiting for Restart & update" line): its task titles come first,
//     and only the file changes that match no task are described, honestly, as "other".

import { z } from 'zod'

export interface UpdateCommit {
  subject: string
  body: string
}

// The facts the summary is made from.
export interface UpdateChanges {
  runningCommit: string | null // the running build's commit (null: unknown)
  head: string | null // HEAD now
  commits: UpdateCommit[] // running..HEAD, newest first (capped)
  moreCommits: number // left out of `commits` by the cap
  uncommitted: string[] // build files with changes not saved in git yet that no finished task accounts for (git status)
  diffStat: string // `git diff --stat` summary line, e.g. "3 files changed, 40 insertions(+)"
  diffExcerpt?: string // a short piece of those changes' diff, for the summary call
}

// A worker still busy in Evani.App's own project.
export interface InProgressWork {
  task: string
  worker?: string
}

export interface UpdateSummary {
  key: string // cacheKey(running, current)
  committed: string[] // bullets for the saved (committed) changes
  uncommitted: string[] // bullets for the other changes not saved in git yet (no finished task accounts for them)
  // Titles of the finished work waiting to go in (src/shared/pendingWork.ts), added fresh each
  // time it is read (never cached, because tasks finish all the time).
  finished?: string[]
  source: 'ai' | 'fallback' | 'none' // 'none': nothing to describe
  error?: string // why it fell back
  commitCount: number
  uncommittedCount: number
  at: number // when it was made (ms)
}

// What the window gets: the summary plus the live "still being made" warning.
export interface UpdateSummaryView {
  summary: UpdateSummary
  finished: string[] // the finished work waiting to go in (same as summary.finished, but kept current while shown)
  warning?: string
  inProgress: InProgressWork[]
  // The two-PC sync: Restart & update sends this version to GitHub before it restarts (src/main/pcSync.ts).
  github?: import('./pcSync').ShipView | null
  // The plain list for now (the commit titles): the plain-words summary is still being written and
  // follows (src/main/updateSummaryFlowCore.ts).
  pending?: boolean
}

export const MAX_BULLETS = 8
export const MAX_COMMITS = 40
const MAX_BULLET_WORDS = 18 // asked for ≤ 15; a little slack before cutting
const MAX_PROMPT_CHARS = 9000

// ---- Cache key ----

// Reopening the dialog for the same pair of builds is instant. When a
// fingerprint is unknown, the commit and the changed-file list stand in.
export function cacheKey(running: string | null, current: string | null, changes?: Pick<UpdateChanges, 'runningCommit' | 'head' | 'uncommitted'>): string {
  const part = (fp: string | null, alt: string) => fp || `?${alt}`
  const alt = changes ? `${changes.runningCommit ?? ''}:${changes.head ?? ''}:${hash(changes.uncommitted.join('\n'))}` : ''
  // The other changes depend on which tasks have finished, which the fingerprints don't show.
  const others = changes ? `#${hash(changes.uncommitted.join('\n'))}` : ''
  return `${part(running, alt)}>${part(current, alt)}${others}`
}

// A small, stable string hash (FNV-1a), so the key stays short.
function hash(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16)
}

// ---- Reading git output ----

const RS = '\x1e' // between commits
const US = '\x1f' // between subject and body

// The `git log` format parseCommits reads.
export const LOG_FORMAT = `--format=${'%x1e'}%s${'%x1f'}%b`

export function parseCommits(raw: string): UpdateCommit[] {
  return raw
    .split(RS)
    .map((chunk) => {
      const [subject = '', body = ''] = chunk.split(US)
      return { subject: subject.trim(), body: stripTrailers(body) }
    })
    .filter((c) => c.subject)
}

// Co-Authored-By and similar lines say nothing about the change.
function stripTrailers(body: string): string {
  return body
    .split('\n')
    .filter((l) => !/^\s*(co-authored-by|signed-off-by|🤖|generated with)\b/i.test(l))
    .join('\n')
    .trim()
}

// `git status --porcelain=v1 -z` → paths (renames: the new path).
// `git status --porcelain=v2 --branch -z --untracked-files=all`: the commit HEAD is at (null: none yet) and the
// changed files, in one git call (updateSummaryCore.ts gatherChanges).
export function parseStatusV2(raw: string): { head: string | null; files: string[] } {
  const parts = raw.split('\0')
  let head: string | null = null
  const out: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]
    if (!entry) continue
    const kind = entry[0]
    // Fields before the path: "1 XY sub mH mI mW hH hI", "2 XY sub mH mI mW hH hI Xscore", "u XY sub m1 m2 m3 mW h1 h2 h3".
    const after = (fields: number) => entry.split(' ').slice(fields).join(' ')
    if (entry.startsWith('# branch.oid ')) {
      const oid = entry.slice('# branch.oid '.length).trim()
      head = /^[0-9a-f]{7,64}$/i.test(oid) ? oid : null
    } else if (kind === '1') out.push(after(8))
    else if (kind === '2') {
      out.push(after(9))
      i++ // the old path follows
    } else if (kind === 'u') out.push(after(10))
    else if (kind === '?') out.push(entry.slice(2))
  }
  return { head, files: [...new Set(out.filter(Boolean).map((p) => p.replace(/\\/g, '/')))] }
}

export function parseStatus(raw: string): string[] {
  const parts = raw.split('\0')
  const out: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]
    if (entry.length < 4) continue
    const code = entry.slice(0, 2)
    out.push(entry.slice(3).replace(/\\/g, '/'))
    if (code[0] === 'R' || code[0] === 'C') i++ // the old path follows
  }
  return [...new Set(out)]
}

// ---- The call ----

export const SUMMARY_SYSTEM = `You write the "What's in this update" list for Evani.App, a desktop app, shown to its non-technical owner before it restarts to install new code.
Describe what changes for the person using the app, in plain everyday words. No file names, no code, no jargon (no "IPC", "renderer", "refactor", "zod", "schema", "typecheck").
Each bullet: at most 15 words, starting with what changed, e.g. "Prompt engineer no longer fails when you quote words" or "New Pause all and quit button in the tray and sidebar".
Merge related commits into one bullet; leave out tests, docs and pure housekeeping unless that's all there is.
Reply with JSON only: {"committed": [...], "uncommitted": [...]}.
"committed": 3 to 8 bullets for the saved commits (fewer if there are fewer changes; [] if there are none).
"uncommitted": 0 to 4 bullets for "Other changes": small leftovers that no finished task covers, described from the diff excerpt. Say what they change for the person; if they are only housekeeping, one bullet "Small internal tidy-ups" is enough. Never guess a feature from a file name alone ([] if there are none).`

export const SUMMARY_JSON_SCHEMA = {
  type: 'object',
  properties: {
    committed: { type: 'array', items: { type: 'string' } },
    uncommitted: { type: 'array', items: { type: 'string' } }
  },
  required: ['committed', 'uncommitted']
}

const clip = (text: string, max: number) => (text.length > max ? text.slice(0, max - 1) + '…' : text)

// The prompt: commit subjects and bodies, then the unsaved file paths, trimmed to fit.
export function buildSummaryPrompt(c: UpdateChanges): string {
  const lines: string[] = []
  lines.push(`Saved commits since the running version (${c.commits.length}${c.moreCommits ? ` of ${c.commits.length + c.moreCommits}` : ''}), newest first:`)
  if (!c.commits.length) lines.push('(none)')
  let budget = MAX_PROMPT_CHARS - 1500
  for (const commit of c.commits) {
    const body = commit.body ? '\n  ' + clip(commit.body.replace(/\s*\n\s*/g, ' '), 400) : ''
    const entry = `- ${clip(commit.subject, 200)}${body}`
    if (budget - entry.length < 0) {
      lines.push(`- ${clip(commit.subject, 120)}`)
      budget -= 125
      continue
    }
    lines.push(entry)
    budget -= entry.length
  }
  lines.push('', `Other changes not saved in git yet (${c.uncommitted.length} files${c.diffStat ? `; ${c.diffStat}` : ''}); finished tasks are listed elsewhere:`)
  if (!c.uncommitted.length) lines.push('(none)')
  for (const p of c.uncommitted.slice(0, 60)) lines.push(`- ${p}`)
  if (c.uncommitted.length > 60) lines.push(`- … and ${c.uncommitted.length - 60} more`)
  if (c.diffExcerpt) lines.push('', 'A short excerpt of those changes:', c.diffExcerpt)
  return clip(lines.join('\n'), MAX_PROMPT_CHARS)
}

const Bullets = z
  .array(z.unknown())
  .catch([])
  .transform((items) =>
    items
      .map((b) => cleanBullet(typeof b === 'string' ? b : typeof (b as any)?.text === 'string' ? (b as any).text : ''))
      .filter(Boolean)
      .slice(0, MAX_BULLETS)
  )

const ReplySchema = z.object({ committed: Bullets, uncommitted: Bullets })

function cleanBullet(text: string): string {
  let t = text.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').replace(/\s+/g, ' ').trim()
  const words = t.split(' ')
  if (words.length > MAX_BULLET_WORDS) t = words.slice(0, MAX_BULLET_WORDS).join(' ') + '…'
  return t
}

// Reads one `claude -p --output-format json` result: the structured output if
// there is one, else JSON in the reply text. Throws when it can't be read.
export function parseSummaryReply(stdout: string): { committed: string[]; uncommitted: string[] } {
  const out = JSON.parse(stdout)
  if (out.is_error && !/structured/i.test(String(out.subtype ?? ''))) throw new Error(String(out.result || 'Claude reported an error'))
  let value: unknown = out.structured_output
  if (!value || typeof value !== 'object') {
    const text = String(out.result ?? '')
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start < 0 || end <= start) throw new Error('The summary was not JSON.')
    value = JSON.parse(text.slice(start, end + 1))
  }
  const parsed = ReplySchema.safeParse(value)
  if (!parsed.success) throw new Error('The summary came back in the wrong shape.')
  return parsed.data
}

// ---- Fallback: the raw commit subjects ----

// The honest line for leftover file changes no finished task accounts for.
export const otherChangesLine = (files: number): string => `Other small changes (${files} file${files === 1 ? '' : 's'})`

export function fallbackBullets(c: UpdateChanges): { committed: string[]; uncommitted: string[] } {
  const committed = c.commits.slice(0, MAX_BULLETS).map((x) => clip(x.subject, 120))
  if (c.commits.length > MAX_BULLETS || c.moreCommits) committed.push(`… and ${c.commits.length + c.moreCommits - MAX_BULLETS} more`)
  const uncommitted = c.uncommitted.length ? [otherChangesLine(c.uncommitted.length)] : []
  return { committed, uncommitted }
}

export const hasChanges = (c: UpdateChanges) => c.commits.length + c.moreCommits + c.uncommitted.length > 0

// Make the summary: `ask` runs the call and returns its stdout. Never throws:
// a failed call gives the fallback, with the reason.
export async function summarize(c: UpdateChanges, key: string, ask: (prompt: string) => Promise<string>, now = Date.now()): Promise<UpdateSummary> {
  const base = { key, commitCount: c.commits.length + c.moreCommits, uncommittedCount: c.uncommitted.length, at: now }
  if (!hasChanges(c)) return { ...base, committed: [], uncommitted: [], source: 'none' }
  try {
    const reply = parseSummaryReply(await ask(buildSummaryPrompt(c)))
    // Something to say for each part that has changes: else the fallback for that part.
    const fb = fallbackBullets(c)
    const committed = c.commits.length && !reply.committed.length ? fb.committed : c.commits.length ? reply.committed : []
    const uncommitted = c.uncommitted.length ? (reply.uncommitted.length ? reply.uncommitted.slice(0, 4) : fb.uncommitted) : []
    return { ...base, committed, uncommitted, source: 'ai' }
  } catch (e) {
    return { ...base, ...fallbackBullets(c), source: 'fallback', error: String((e as Error)?.message ?? e).slice(0, 300) }
  }
}

// ---- Work still in progress ----

export function inProgressWarning(work: InProgressWork[]): string | undefined {
  const tasks = work.map((w) => w.task.trim()).filter(Boolean)
  if (!tasks.length) return undefined
  const named = tasks.length === 1 ? tasks[0] : `${tasks[0]} (and ${tasks.length - 1} more)`
  return `A change is still being made: ${named}. Updating now may install it half-finished.`
}

// ---- One line (EVANI AI) ----

export function summaryLine(s: UpdateSummary | null | undefined, maxBullets = 3): string {
  const finished = s?.finished ?? []
  if (!s || (s.source === 'none' && !finished.length)) return ''
  // The bullets are the changes (several commits may make one); the raw subjects: each commit, plus the unsaved work.
  const own = s.source === 'ai' ? s.committed.length + s.uncommitted.length : s.commitCount + (s.uncommittedCount ? 1 : 0)
  const count = (s.source === 'none' ? 0 : own) + finished.length
  const all = [...finished, ...(s.source === 'none' ? [] : [...s.committed.filter((b) => !b.startsWith('… and')), ...s.uncommitted])]
  const bullets = all.slice(0, maxBullets)
  if (!bullets.length) return ''
  const n = count === 1 ? '1 change' : `${count} changes`
  const rest = all.length > bullets.length ? '; and more' : ''
  return `This installs ${n}: ${bullets.map((b) => b.replace(/[.…]+$/, '')).join('; ')}${rest}.`
}
