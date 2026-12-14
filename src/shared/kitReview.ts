// Kit review cards: what `cargo xtask review <kit>` writes in an Evani.Dev engine folder
// (`.vibedeck/review/<app>/card.json`, Evani.Dev's docs/KIT_PROCESS.md step 9), read into
// one plain card for Evani.App's chat, and QQ's gate on it.
//
// The gate: a card with any FAIL (a Done-when item, a process check, the bench, the
// captures) or a critic that hasn't passed (the KIT_PROCESS.md pass rule: every applicable
// item 2 or more, mean 2.3 or more, no must-fix items, and a "pass" verdict) is NOT shown
// to Chris. It goes back to the builder through QQloop's channel with the failing items as
// evidence (kitReviewSendBack). Only a clean card reaches him (src/main/kitReview.ts).
// FLAG, "not run", hand checks and n/a never block: they show on the card for him to judge.
//
// Pure (no Electron, no fs, no node:path): the main process reads the files, the renderer
// draws the card (KitReviewCard.tsx), the tests run this in Node.

import { QQ_LABEL } from './qqLoop'
import { isVisibleText } from './cardContract'

export type KitStatus = 'pass' | 'fail' | 'flag' | 'not_run' | 'manual' | 'na'

// The Done-when items of KIT_PROCESS.md, short, for rows a card doesn't carry (an older xtask
// wrote fewer items). Never renumbered there; later checks are appended.
export const DONE_WHEN: readonly string[] = [
  'Builds from evani.toml with only the listed modules and effects',
  'Playable from title screen to a win or lose',
  'Bench passes on every tier',
  'Runs with another look',
  'Tunables registered; bake reproduces the look',
  'Earlier kits build; workspace tests pass',
  'SPEC, README, CHANGES and the ROADMAP row',
  'Visual quality bar',
  'Placeholder bar',
  'Hero assets hold up close (Stage 3 on)',
  'Tier cost order',
  'Architecture conformance',
  'Captures hide the overlay and show the HUD',
  'No world edge from any scripted camera',
  'Hand-over states size and main-line commit',
  'Target pack complete',
  'Two build passes (greybox, then art)',
  'Signature-moment captures and run video',
  'Contact shadows',
  'Distinct colours',
  'Visual regression',
  'Playtest bot reaches a win and a lose',
  'Geocheck: no untagged geometry issue',
  'Camera framing (2D)',
  'Bot level checks (2D)',
  'UI text rule (2D)',
  'Independent critic passed',
  'Human fix rounds (at most one)'
]

export const STATUS_LABEL: Record<KitStatus, string> = {
  pass: 'PASS',
  fail: 'FAIL',
  flag: 'FLAG',
  not_run: 'Not run',
  manual: 'Hand check',
  na: 'N/A'
}

export interface KitRow {
  n: number
  title: string // the short Done-when wording
  text: string // the card's own wording ('' when the card doesn't carry the item)
  status: KitStatus
  evidence: string
  onCard: boolean
}

export interface KitShot {
  file: string // a plain file name in the review folder
  label: string
  width?: number
  height?: number
}

export interface KitCritic {
  verdict: string // the critic's own word ('pass' / 'fail')
  passed: boolean // the KIT_PROCESS.md pass rule, recomputed here
  mean: number | null
  round: number
  roundsRun: number
  maxRounds: number
  mustFix: string[]
  summary: string
  scores: { id: string; score: number | null; applicable: boolean; evidence: string }[]
  why: string[] // why it hasn't passed (empty when it has)
}

export interface KitGeoFinding {
  check: string
  object: string
  message: string
}

export interface KitGeocheck {
  untagged: number
  tagged: number
  findings: KitGeoFinding[] // the first few untagged issues
}

export interface KitReviewCard {
  app: string
  kit: string
  look: string
  when: string
  commit: string
  projectId: string // the engine project the card belongs to (its chat, its pictures)
  dir: string // the review folder, relative to that project's folder, forward slashes ('' = no pictures)
  headline: string
  lines: { label: string; text: string }[] // the card's top section, in its own words
  rows: KitRow[] // Done-when 1..28 (and any later items)
  process: { check: string; status: KitStatus; evidence: string }[]
  counts: Record<KitStatus, number>
  shots: KitShot[] // the three captures, then the showcase shots
  video: { file: string; seconds: number | null } | null
  critic: KitCritic | null
  geocheck: KitGeocheck | null
  bench: { passes: boolean | null; tiers: { label: string; result: string; avgMs: number | null; p95Ms: number | null }[] }
  sizeGz: number | null
  captureError: string | null
}

// ---- Reading ----

const str = (v: unknown, max = 600): string => (typeof v === 'string' ? v.trim().slice(0, max) : typeof v === 'number' ? String(v) : '')
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

export function kitStatus(raw: unknown): KitStatus {
  const s = str(raw).toLowerCase().replace(/[\s/-]+/g, '_')
  if (s === 'pass' || s === 'passed' || s === 'ok') return 'pass'
  if (s === 'fail' || s === 'failed') return 'fail'
  if (s === 'flag') return 'flag'
  if (s === 'manual' || s === 'qq' || s === 'hand') return 'manual'
  if (s === 'not_applicable' || s === 'n_a' || s === 'na') return 'na'
  return 'not_run'
}

// A picture or video the card names: a plain file name only (no folders, nothing odd).
const FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/
const PICTURE = /\.(png|jpe?g|webp)$/i
const VIDEO = /\.(webm|mp4)$/i
export function cardFile(raw: unknown, kind: 'picture' | 'video'): string | null {
  const f = str(raw, 200).replace(/\\/g, '/')
  const name = f.slice(f.lastIndexOf('/') + 1)
  if (!FILE.test(name) || name.includes('..')) return null
  return (kind === 'picture' ? PICTURE : VIDEO).test(name) ? name : null
}

// The card's top section ("**Ready for review: x** (kit k, look l)" then "- **Label:** text" lines).
export function topLines(top: unknown): { headline: string; lines: { label: string; text: string }[] } {
  const plain = (s: string) => s.replace(/\*\*/g, '').replace(/`/g, '').trim()
  const all = str(top, 8000).replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean)
  const head = all.find((l) => !l.startsWith('- ')) ?? ''
  const lines = all
    .filter((l) => l.startsWith('- '))
    .slice(0, 12)
    .map((l) => {
      const m = /^- \*\*([^*]{1,60}?):?\*\*:?\s*(.*)$/.exec(l)
      return m ? { label: plain(m[1]).replace(/:$/, ''), text: plain(m[2]).slice(0, 700) } : { label: '', text: plain(l.slice(2)).slice(0, 700) }
    })
  return { headline: plain(head).slice(0, 200), lines }
}

// KIT_PROCESS.md step 8's pass rule (and xtask's recomputation: the stricter of it and the critic's own verdict).
export const CRITIC_ITEM_MIN = 2
export const CRITIC_MEAN_MIN = 2.3
export function readCritic(raw: unknown): KitCritic | null {
  if (!raw || typeof raw !== 'object') return null
  const c = obj(raw)
  const scores = arr(c.scores)
    .slice(0, 30)
    .map((s) => {
      const o = obj(s)
      return { id: str(o.id, 10), score: num(o.score), applicable: o.applicable !== false, evidence: str(o.evidence, 400) }
    })
  const used = scores.filter((s) => s.applicable)
  const mean = num(c.mean) ?? (used.length && used.every((s) => s.score !== null) ? used.reduce((a, s) => a + (s.score ?? 0), 0) / used.length : null)
  const mustFix = arr(c.must_fix)
    .map((m) => (typeof m === 'string' ? m : str(obj(m).what) || str(obj(m).text)))
    .map((m) => m.trim().slice(0, 400))
    .filter(Boolean)
    .slice(0, 20)
  const verdict = str(c.verdict, 20).toLowerCase()
  const why: string[] = []
  if (verdict !== 'pass') why.push(`the critic's verdict is ${verdict || 'missing'}`)
  const low = used.filter((s) => s.score === null || s.score < CRITIC_ITEM_MIN)
  if (low.length) why.push(`${low.map((s) => `${s.id} scored ${s.score ?? 'nothing'}`).join(', ')} (each needs ${CRITIC_ITEM_MIN} or more)`)
  if (!used.length) why.push('no applicable scores')
  if (mean === null || mean < CRITIC_MEAN_MIN) why.push(`mean ${mean === null ? 'missing' : mean.toFixed(2)} (needs ${CRITIC_MEAN_MIN} or more)`)
  if (mustFix.length) why.push(`${mustFix.length} must-fix item${mustFix.length === 1 ? '' : 's'}`)
  return {
    verdict: verdict || 'missing',
    passed: why.length === 0,
    mean,
    round: num(c.round) ?? 0,
    roundsRun: num(c.rounds_run) ?? num(c.round) ?? 0,
    maxRounds: num(c.max_rounds) ?? 3,
    mustFix,
    summary: str(c.summary, 600),
    scores,
    why
  }
}

// The geocheck report (`.vibedeck/geocheck/<app>/report.json`): 3D lists `issues` with `tagged`
// null or a reason; 2D lists `groups[].issues` with `tagged` true or false.
export function readGeocheck(raw: unknown): KitGeocheck | null {
  if (!raw || typeof raw !== 'object') return null
  const r = obj(raw)
  const issues = [...arr(r.issues), ...arr(r.groups).flatMap((g) => arr(obj(g).issues))].map(obj)
  if (!issues.length && !Array.isArray(r.issues) && !Array.isArray(r.groups)) return null
  const isTagged = (i: Record<string, unknown>) => i.tagged === true || (typeof i.tagged === 'string' && i.tagged.trim() !== '')
  const open = issues.filter((i) => !isTagged(i))
  return {
    untagged: open.length,
    tagged: issues.length - open.length,
    findings: open.slice(0, 8).map((i) => ({ check: str(i.check, 40), object: str(i.object, 120), message: str(i.message, 300) || str(i.location, 300) }))
  }
}

export function parseKitCard(raw: unknown, o: { projectId: string; dir: string; geocheck?: unknown }): KitReviewCard | null {
  const c = obj(raw)
  const app = str(c.app, 80) || str(c.game, 80)
  if (!app || !Array.isArray(c.checklist)) return null
  const { headline, lines } = topLines(c.top)
  const listed = new Map<number, KitRow>()
  for (const item of arr(c.checklist)) {
    const i = obj(item)
    const n = num(i.n)
    if (n === null || n < 1 || n > 99 || listed.has(n)) continue
    listed.set(n, { n, title: DONE_WHEN[n - 1] ?? str(i.text, 80), text: str(i.text, 600), status: kitStatus(i.status), evidence: str(i.evidence, 600), onCard: true })
  }
  const last = Math.max(DONE_WHEN.length, ...listed.keys())
  const rows: KitRow[] = []
  for (let n = 1; n <= last; n++) rows.push(listed.get(n) ?? { n, title: DONE_WHEN[n - 1] ?? `Item ${n}`, text: '', status: 'not_run', evidence: 'Not on this card (an older `cargo xtask review` wrote it).', onCard: false })
  const counts: Record<KitStatus, number> = { pass: 0, fail: 0, flag: 0, not_run: 0, manual: 0, na: 0 }
  for (const r of rows) counts[r.status]++
  const p = obj(c.process)
  const process = arr(p.checks)
    .slice(0, 40)
    .map((x) => {
      const k = obj(x)
      return { check: str(k.check, 80), status: kitStatus(k.result ?? (k.pass === true ? 'pass' : k.pass === false ? 'fail' : '')), evidence: str(k.evidence, 600) }
    })
    .filter((k) => k.check)
  const shots: KitShot[] = []
  const seen = new Set<string>()
  const addShot = (x: unknown, fallback: string) => {
    const s = obj(x)
    const file = cardFile(s.file, 'picture')
    if (!file || seen.has(file) || shots.length >= 24) return
    seen.add(file)
    const label = str(s.label, 120) || [fallback, str(s.moment, 40), str(s.tier, 20)].filter(Boolean).join(' · ')
    shots.push({ file, label, ...(num(s.width) ? { width: num(s.width)! } : {}), ...(num(s.height) ? { height: num(s.height)! } : {}) })
  }
  arr(c.captures).forEach((x, i) => addShot(x, `View ${i + 1}`))
  arr(p.showcase).forEach((x, i) => addShot(x, `Showcase ${i + 1}`))
  const v = obj(p.video)
  const videoFile = cardFile(v.file, 'video')
  const b = obj(c.bench)
  return {
    app,
    kit: str(c.kit, 80),
    look: str(c.look, 80),
    when: str(c.when, 40),
    commit: str(c.commit, 40),
    projectId: o.projectId,
    dir: o.dir,
    headline: headline || `Ready for review: ${app}`,
    lines,
    rows,
    process,
    counts,
    shots,
    video: videoFile ? { file: videoFile, seconds: num(v.seconds) } : null,
    critic: readCritic(p.critic),
    geocheck: readGeocheck(o.geocheck),
    bench: {
      passes: typeof b.passes === 'boolean' ? b.passes : null,
      tiers: arr(b.tiers)
        .slice(0, 8)
        .map((t) => {
          const x = obj(t)
          return { label: str(x.label, 20) || str(x.tier, 20), result: str(x.result, 20), avgMs: num(x.avg_ms), p95Ms: num(x.p95_ms) }
        })
    },
    sizeGz: num(obj(c.size).total_gz),
    captureError: str(c.capture_error, 400) || null
  }
}

// ---- QQ's gate ----

export interface KitGate {
  show: boolean // true: the card goes to Chris
  failing: string[] // what sends it back, each with its evidence
}

export function kitReviewGate(card: KitReviewCard): KitGate {
  const failing: string[] = []
  const ev = (e: string) => (e ? ` Evidence: ${e}` : '')
  for (const r of card.rows) if (r.status === 'fail') failing.push(`Done-when ${r.n} FAIL (${r.title}).${ev(r.evidence)}`)
  const said = new Set(card.rows.filter((r) => r.status === 'fail').map((r) => r.evidence))
  for (const k of card.process) if (k.status === 'fail' && !said.has(k.evidence)) failing.push(`Process check "${k.check}" FAIL.${ev(k.evidence)}`)
  if (card.bench.passes === false && !card.rows.some((r) => r.n === 3 && r.status === 'fail')) {
    const bad = card.bench.tiers.filter((t) => t.result === 'fail').map((t) => t.label)
    failing.push(`The bench fails${bad.length ? ` on ${bad.join(', ')}` : ''}.`)
  }
  if (card.captureError) failing.push(`The captures failed: ${card.captureError}`)
  if (!card.critic) failing.push('The independent critic has not passed this kit: no critic round on the card (not run). Run the critic rounds (KIT_PROCESS.md step 8) before handing over.')
  else if (!card.critic.passed) failing.push(`The independent critic has not passed this kit (round ${card.critic.round} of ${card.critic.maxRounds}): ${card.critic.why.join('; ')}.${card.critic.mustFix.length ? ` Must fix: ${card.critic.mustFix.join(' | ')}` : ''}`)
  if (card.geocheck && card.geocheck.untagged > 0 && !card.rows.some((r) => r.n === 23 && r.status === 'fail'))
    failing.push(`The geocheck has ${card.geocheck.untagged} untagged issue${card.geocheck.untagged === 1 ? '' : 's'}, e.g. ${card.geocheck.findings.slice(0, 3).map((f) => f.message || f.check).join(' | ')}`)
  return { show: failing.length === 0, failing }
}

// ---- What goes back to the builder (QQloop's channel), and what Chris's card says ----

const clip = (t: string, max: number) => (t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`)

export function kitReviewSendBack(card: KitReviewCard, gate: KitGate): string {
  const where = card.dir ? `${card.dir}/card.md` : `.vibedeck/review/${card.app}/card.md`
  return (
    `[${QQ_LABEL}] Kit review card for ${card.app} (kit ${card.kit || '?'}, look ${card.look || '?'}, ${card.when || 'no date'}, engine ${card.commit || '?'}) ` +
    "did not pass QQ's gate, so Evani.App has NOT shown it to the user. Send it back to the kit's builder: give a worker this critique word for word. " +
    `It fixes every item, runs \`cargo xtask review ${card.app}\` again and ends with its final report. Evani.App checks the new card as soon as it is written ` +
    'and shows the user only a clean one (no FAIL anywhere, and a passed critic). Tell the user only briefly that the kit went back for fixes.\n' +
    `<qq_critique>\nVerdict: not yet\nGaps:\n${gate.failing
      .slice(0, 20)
      .map((f) => `- ${clip(f, 600)}`)
      .join('\n')}\nEvidence:\n- ${where}\n</qq_critique>`
  )
}

// The card's own words in the chat (a heads-up: nothing waits on Chris).
// Plain face: the kit's name only when it reads as words ("forest-kit" reads as "Forest kit"), no
// score and no "QQ"; the app id, kit, look, score, engine and card file go under Details (context).
export function kitReviewWords(card: KitReviewCard): { question: string; reason: string; impact: string; context: string } {
  const c = card.counts
  const hand = c.manual ? `, ${c.manual} to check by hand` : ''
  const flags = c.flag ? `, ${c.flag} flagged for you to judge` : ''
  const spaced = card.app.replace(/[-_]+/g, ' ').trim()
  const nice = spaced ? spaced[0].toUpperCase() + spaced.slice(1) : ''
  const name = isVisibleText(card.app) ? card.app : nice && isVisibleText(nice) ? nice : ''
  const where = card.dir ? `${card.dir}/card.md` : `.vibedeck/review/${card.app}/card.md`
  return {
    question: name ? `Kit ready for your review: ${name}` : 'A kit is ready for your review',
    reason: `The automatic review checked it: nothing failed and the independent critic passed it${flags}${hand}.`,
    impact: 'Look through the pictures and try the demo when you’re ready.',
    context: [
      `App: ${card.app}${card.kit ? `, kit ${card.kit}` : ''}${card.look ? `, look ${card.look}` : ''}${card.when ? `, ${card.when}` : ''}${card.commit ? `, engine ${card.commit}` : ''}.`,
      card.critic?.mean != null ? `Critic score: ${card.critic.mean.toFixed(1)} out of 3 (round ${card.critic.round} of ${card.critic.maxRounds}).` : '',
      `Review card: ${where}`
    ]
      .filter(Boolean)
      .join('\n')
  }
}

// A card is new when its text changed (a fresh `cargo xtask review` run).
export const kitCardKey = (projectId: string, app: string, hash: string): string => `kitreview:${projectId}:${app}:${hash.slice(0, 12)}`
