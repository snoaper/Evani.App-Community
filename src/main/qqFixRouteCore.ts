// Who gets a shared review's fix list (Electron-free): the task(s) whose work it reviewed, never a
// read-only scorer or reviewer filed under the same job; and a round whose fixes went to the wrong task
// doesn't use up the round cap.
//
// 2026-11-05 (Evani.Dev, faceted concrete ball, blocker V1 "the height view's right edge"): rounds 3 and
// 4 of 10 went to a read-only cone scorer ("Score the cone's round 15") instead of the ball's builder.
// Why (5 Whys): the scorer refused, so nothing changed → the fix list went to the scorer → the review's
// owner was "the most recent delivered task of this prompt" (promptStagesRuntimeCore.ts autoOwner) →
// a task that changed no files delivers by its report alone, so a scorer counts as delivered, and it
// ended last → nothing asked whether that task could make changes, or which task made the reviewed files.
// Now: owners are tasks that can change things (qqReadOnlyHelper), each finding goes to the task that
// made what it is about (qqFixTargets), and a delivery that a wrong task refused gives its round back
// and goes to the right one (qqFixMisdelivered, qqRefundRound).
import type { QQIssue, QQState } from '../shared/qqLoop'
import { qqHasLookFiles } from '../shared/qqMode'
import type { QQFixSent } from '../shared/promptStages'
export type { QQFixSent }

export type FixChild = {
  id: string
  state: string
  sources: readonly { path: string }[]
  artifacts?: readonly { path: string }[]
  setAside?: boolean
  grouped?: boolean
  // A research helper's task (promptStages.ts PromptStageWork): its delivery is a Prior art report.
  research?: boolean
}
// `startedAt`, `handedOver`, `continues`, `taskKey` (its start packet's task id), `firstAt` (when that start was made: a
// resume keeps it, though it resets startedAt and clears handedOver) and `stopped` say who holds a task's work now
// (qqWorkHolder). Without them a run holds its own work, as before.
export type FixRun = { id: string; task?: string; files?: readonly string[]; endedAt?: number; archived?: unknown; startedAt?: number; handedOver?: boolean; continues?: string; taskKey?: string; firstAt?: number; stopped?: boolean }

// A project's run as the fix routing reads it (an AgentRun has all of it).
export function fixRunOf(x: { id: string; task?: string; files?: readonly string[]; endedAt?: number; archived?: unknown; startedAt?: number; handedOver?: boolean; continues?: string; start?: { taskId?: string; at?: number }; end?: { kind?: string } }): FixRun {
  return { id: x.id, task: x.task, ...(x.files ? { files: x.files } : {}), ...(x.endedAt ? { endedAt: x.endedAt } : {}), ...(x.archived ? { archived: x.archived } : {}),
    ...(x.startedAt ? { startedAt: x.startedAt } : {}), ...(x.handedOver ? { handedOver: true } : {}), ...(x.continues ? { continues: x.continues } : {}),
    ...(x.start?.taskId ? { taskKey: x.start.taskId } : {}), ...(x.start?.at ? { firstAt: x.start.at } : {}), ...(x.end?.kind === 'stopped' ? { stopped: true } : {}) }
}

// Who holds a task's work now (2026-11-10, the website redesign: the review's picture requests, the owner's "Try again"
// and the "one more round" fixes all went to a helper that had handed over, while a fresh helper, started for the same
// task but not linked to its thread, was building the real pages; the old one woke, photographed the early concept page
// and its stale pictures were judged twice). `id` itself while it still has the work; the run that carries it on when
// the work went on in another run of the same task (one that carries its thread on, or one whose start packet names the
// same task): the one still running first, else the one started last. Undefined: it handed over and no run of it is
// known, so nobody can take what is sent (nothing is sent, and no card is raised for it). Pure.
export function qqWorkHolder(id: string, runs: readonly FixRun[]): string | undefined {
  const byId = new Map(runs.map((r) => [r.id, r]))
  const me = byId.get(id)
  if (!me) return id
  const linked = (r: FixRun): boolean => {
    const seen = new Set<string>()
    for (let at = r.continues; at && !seen.has(at) && seen.size < 50; at = byId.get(at)?.continues) { if (at === id) return true; seen.add(at) }
    return false
  }
  const first = (r: FixRun) => r.firstAt ?? r.startedAt ?? 0
  const same = runs.filter((r) => r.id !== id && !r.archived && !r.stopped && (linked(r) || (!!me.taskKey && r.taskKey === me.taskKey)))
  const newest = (list: FixRun[]) => [...list].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0]?.id
  // Working on it itself, and it didn't hand it on: it holds it.
  if (!me.endedAt && !me.handedOver) return id
  const running = same.filter((r) => !r.endedAt && !r.handedOver)
  if (running.length) return newest(running)
  // Ended: a run of the same task begun after it (by its first start, which a resume keeps) carries its work.
  const later = same.filter((r) => !r.handedOver && first(r) > first(me))
  if (later.length) return newest(later)
  return me.handedOver ? undefined : id
}

// Who a review's own message goes to (its picture requests, the owner's Try again, "one more round", an undo): a
// request's, the task that takes its fixes now (`requestOwner`, which qqFixOwner already maps to the holder); a lone
// helper's, the run that holds its work now. Undefined: nobody holds it, so nothing is sent.
export function qqReviewTarget(o: { builderId: string; request: boolean; requestOwner?: string; runs: readonly FixRun[] }): string | undefined {
  return o.request ? o.requestOwner : qqWorkHolder(o.builderId, o.runs)
}

// Whether a review card may be raised (2026-11-10): a "couldn't take pictures" card only while someone holds the work,
// so its Try again reaches the helper doing it; never for a helper that handed over to nobody known (the review then
// waits quietly for the run that holds it). Every other card is raised as before. `helped`: the orchestrator was asked
// for help with the pictures first and its tries ran out (QQ-15): that last card is raised, and its Try again goes to
// the orchestrator when nobody running holds the work.
export function qqCardRaised(type: string, target: string | undefined, helped = 0): boolean {
  return type !== 'no-pictures' || !!target || helped > 0
}

// A brief that hands out looking, not making: scoring, rating, reviewing, auditing, checking a result.
// The owner's own words for it ("read-only", "no edits") always count. A brief that also asks for a
// change (fix, build, make, ...) is a builder's, whatever else it says.
// "Visual review of ...", "Independent check of ..." count too (2026-11-10: a read-only "Visual review of round-8 realism
// comparison" helper was asked for pictures).
const LOOK_VERB = /^\s*(?:\W*\s*)?(?:(?:visual|code|final|independent|second|fresh|quick|blind)[- ]+)?(?:score|scoring|rate|rating|grade|grading|judge|judging|review|reviewing|audit|auditing|assess|assessing|inspect|inspecting|evaluate|evaluating|verify|verifying|critique|compare|measure|check)\b/i
const LOOK_WORD = /\bread[- ]?only\b|\bscorer\b|\breviewer\b|\bno (?:file )?(?:edits|changes)\b|\b(?:do not|don't|never) (?:edit|change|modify)\b/i
const MAKE_WORD = /\b(?:fix|fixes|fixing|build|builds|building|make|making|implement|add|create|write|model|modell?ing|rework|repair|update|change|edit|refactor|rebuild|redo|port|sculpt|texture|rig)\b/i

export function qqReadOnlyTask(task: string | undefined): boolean {
  const t = String(task ?? '')
  if (/\bread[- ]?only\b|\bno (?:file )?(?:edits|changes)\b|\b(?:do not|don't|never) (?:edit|change|modify) (?:any|the)? ?files?\b/i.test(t)) return true
  return (LOOK_VERB.test(t) || LOOK_WORD.test(t)) && !MAKE_WORD.test(t.replace(LOOK_WORD, ' '))
}

// A task that can't make the fixes: one whose brief is for looking (qqReadOnlyTask), or one that changed
// no file at all (as workerEndCore.ts reads read-only). A researcher who wrote its report made that
// report: it is the producer of what a review of it finds.
export function qqReadOnlyHelper(child: FixChild, run?: FixRun): boolean {
  // A researcher's Prior art report is not work a review can send fixes to: its saved report counted as a file
  // it made, which made it an owner of the review's findings (2026-11-06, the two "Prior art" threads that
  // got "Yours to fix"). (Not reportOnly: a builder whose changes live in a worktree outside this folder is one too.)
  if (child.research) return true
  if (qqReadOnlyTask(run?.task)) return true
  const made = child.sources.length + (child.artifacts?.length ?? 0) + (run?.files?.length ?? 0)
  return made === 0
}

// The task that owns the review the app starts and takes its fixes: the integration worker when it can
// make changes, else the most recent delivered task that can (this very prompt's first, then one filed
// here). Never a read-only scorer or reviewer, never an archived thread; `exclude` leaves out tasks that
// already refused these fixes.
export function qqFixOwner(o: {
  children: readonly FixChild[]
  runs: readonly FixRun[]
  lead?: string
  sameRequest(c: FixChild): boolean
  exclude?: ReadonlySet<string>
}): string | undefined {
  const runOf = (id: string) => o.runs.find((r) => r.id === id)
  const holders = qqHolders(o.children, o.runs, o.exclude)
  const able = o.children.filter((c) => holders.has(c.id))
  const to = (id: string | undefined) => (id ? holders.get(id) : undefined)
  if (o.lead && able.some((c) => c.id === o.lead)) return to(o.lead)
  const at = (id: string) => runOf(id)?.endedAt ?? 0
  const pick = (list: FixChild[]) => [...list].sort((a, b) => at(b.id) - at(a.id))[0]?.id
  return to(pick(able.filter((c) => o.sameRequest(c))) ?? pick(able.filter((c) => c.grouped)) ?? pick(able))
}

// The delivered tasks that can make changes, each with the run that holds its work now (qqWorkHolder): a task whose
// work went on in a fresh helper is answered by that helper; one that handed over to nobody known, by nobody. A holder
// that is read-only, archived or already refused (`exclude`) takes nothing.
export function qqHolders(children: readonly FixChild[], runs: readonly FixRun[], exclude?: ReadonlySet<string>): Map<string, string> {
  const runOf = (id: string) => runs.find((r) => r.id === id)
  const out = new Map<string, string>()
  for (const c of children) {
    const run = runOf(c.id)
    if (c.state !== 'delivered' || c.setAside || !run || run.archived || run.stopped || qqReadOnlyHelper(c, run)) continue
    const h = qqWorkHolder(c.id, runs)
    if (!h || exclude?.has(h) || (h !== c.id && (runOf(h)?.archived || qqReadOnlyTask(runOf(h)?.task)))) continue
    out.set(c.id, h)
  }
  return out
}

// Runs that hold a delivered task's work now and are still working on it (a fresh helper of the same task not linked to
// its thread): the request isn't finished while one runs, so no review starts by itself and nothing is asked of the old one.
export function qqLiveHolders(children: readonly FixChild[], runs: readonly FixRun[]): string[] {
  const out = new Set<string>()
  for (const [id, h] of qqHolders(children, runs)) if (h !== id && !runs.find((r) => r.id === h)?.endedAt) out.add(h)
  return [...out]
}

// Delivered tasks whose work was handed on to nobody known: the review has no one to take its requests.
export function qqOrphaned(children: readonly FixChild[], runs: readonly FixRun[]): string[] {
  return children.filter((c) => c.state === 'delivered' && !c.setAside && !qqReadOnlyHelper(c, runs.find((r) => r.id === c.id)) && qqWorkHolder(c.id, runs) === undefined).map((c) => c.id)
}

// Words in a file name or brief too common to tell two tasks apart.
const COMMON = new Set(['src', 'main', 'index', 'test', 'tests', 'spec', 'the', 'and', 'for', 'with', 'from', 'into', 'its', 'this', 'that', 'file', 'files',
  'scene', 'model', 'models', 'mesh', 'asset', 'assets', 'game', 'games', 'shot', 'shots', 'view', 'views', 'png', 'jpg', 'jpeg', 'webp', 'glb', 'gltf', 'blend',
  'json', 'mjs', 'tsx', 'html', 'css', 'evani', 'tmp', 'public', 'static', 'build', 'make', 'fix', 'new', 'round', 'final', 'draft', 'part', 'parts', 'job',
  'task', 'work', 'height', 'side', 'top', 'front', 'back', 'left', 'right', 'edge', 'look', 'render', 'renders', 'picture', 'pictures', 'image', 'images'])
const tokens = (t: string): string[] => String(t ?? '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !COMMON.has(w) && !/^\d+$/.test(w))
  .map((w) => w.replace(/(?:ies)$/, 'y').replace(/(?:es|s)$/, '') || w)
const base = (p: string) => p.replace(/\\/g, '/').split('/').pop()!.toLowerCase()

const issueText = (i: QQIssue) => [i.area, i.problem, i.expected, i.verify, i.delivered, i.evidence, i.gap, i.expectation].filter(Boolean).join('\n')

// The full review text goes to each target. If any finding lacks an owner, keep the round together
// for the existing help/refund path instead of sending unassigned instructions to another builder.
const pictureRequest = /\b(?:screenshots?|pictures?|captures?|retake|re-take|screen shots?)\b/i
export function qqFixTargets(o: {
  issues: readonly QQIssue[]
  children: readonly FixChild[]
  runs: readonly FixRun[]
  owner: string | undefined
  exclude?: ReadonlySet<string>
}): { to: string; ids: string[] }[] {
  const runOf = (id: string) => o.runs.find((r) => r.id === id)
  const holders = qqHolders(o.children, o.runs, o.exclude)
  const able = o.children.filter((c) => holders.has(c.id))
  const paths = new Map(able.map((c) => [c.id, [...c.sources, ...(c.artifacts ?? [])].map((a) => a.path).concat(runOf(c.id)?.files ?? [])]))
  const owner = o.owner && [...holders.values()].includes(o.owner) ? o.owner : undefined
  const visual = able.filter(c => qqHasLookFiles(paths.get(c.id)!))
  const pictureOwner = new Set(visual.map(c => holders.get(c.id)!))
  if (!o.issues.length) {
    // A generic hand-back to this request's sole builder can precede its first capture.
    // Never infer that for a grouped task, a missing builder or a named picture finding.
    const sole = o.children.length === 1 && !able[0]?.grouped ? owner : undefined
    const to = pictureOwner.size === 1 ? [...pictureOwner][0] : sole
    return to ? [{ to, ids: [] }] : []
  }
  const wordsOf = new Map(able.map((c) => [c.id, new Set([...paths.get(c.id)!.flatMap((p) => tokens(base(p))), ...tokens(runOf(c.id)?.task ?? '')])]))
  // A word only one task has tells them apart; one they share (or a scorer's) doesn't.
  const count = new Map<string, number>()
  for (const ws of wordsOf.values()) for (const w of ws) count.set(w, (count.get(w) ?? 0) + 1)
  const out = new Map<string, string[]>()
  const give = (to: string, id: string) => out.set(to, [...(out.get(to) ?? []), id])
  for (const issue of o.issues) {
    const text = issueText(issue).toLowerCase().replace(/\\/g, '/')
    const said = new Set(tokens(text))
    const filenames = new Set(text.split(/[\s/'"`()[\],:]+/))
    let best: string | undefined, top = 0
    for (const c of able) {
      const named = paths.get(c.id)!.some((p) => {
        const f = p.replace(/\\/g, '/').toLowerCase()
        return !!f && (text.includes(f) || (base(f).length >= 5 && filenames.has(base(f))))
      })
      const own = [...wordsOf.get(c.id)!].filter((w) => count.get(w) === 1 && said.has(w)).length
      const score = (named ? 100 : 0) + own
      if (score > top) { top = score; best = c.id } else if (score === top && score > 0) best = undefined // a tie names neither
    }
    const pictures = pictureRequest.test(text)
    const namesFile = /\b[\w-]+\.(?:[jt]sx?|mjs|css|html?|png|webp|jpe?g|glb|blend|vue|svelte)\b/i.test(text)
    if (namesFile && top < 100) return []
    const to = best ? holders.get(best) : !pictures && !top && new Set(holders.values()).size === 1 ? owner : undefined
    if (!to || (pictures && top < 100 && !pictureOwner.has(to))) return []
    give(to, issue.id)
  }
  const list = [...out.entries()].map(([to, ids]) => ({ to, ids }))
  return list.sort((a, b) => (a.to === o.owner ? -1 : b.to === o.owner ? 1 : 0))
}

// The fix list for one of several tasks: which findings are its own, and who has the rest.
export function qqFixTextFor(text: string, mine: string[], others: { task: string; ids: string[] }[]): string {
  if (!others.length) return text
  const theirs = others.filter((x) => x.ids.length).map((x) => `${x.ids.join(', ')} went to the task "${x.task.slice(0, 80)}"`).join('; ')
  return `${mine.length ? `Yours to fix (about the work you made): ${mine.join(', ')}.` : 'None of these findings is about the work you made.'}${theirs ? ` The others are another task's: ${theirs}. Leave those to it.` : ''}\n\n${text}`
}

// The fixes went out, every task they went to has ended since, and nothing of the reviewed work changed
// (the review isn't out of date): they were refused. Those of them that weren't the right task for
// these findings (a read-only scorer, or another task's work) are the misdelivery; empty: none, or the
// right task refused them (that is the review's ordinary course: its own rounds decide).
export function qqFixMisdelivered(o: {
  sent: QQFixSent
  runs: readonly FixRun[]
  unchanged: boolean
  right: readonly string[] // where the findings belong now (qqFixTargets, with nobody left out)
}): { refused: string[]; wrong: string[] } | null {
  if (!o.unchanged || !o.sent.to.length) return null
  const ended = o.sent.to.every((id) => { const r = o.runs.find((x) => x.id === id); return !r || !!r.archived || (r.endedAt ?? 0) > o.sent.at })
  if (!ended) return null
  const refused = [...new Set([...(o.sent.refused ?? []), ...o.sent.to])]
  return { refused, wrong: o.sent.to.filter((id) => !o.right.includes(id)) }
}

// Give a round back: the round whose fixes never reached a task that could make them doesn't count.
// Its record stays (what it found), marked why; the count drops by one, never below zero.
export function qqRefundRound(state: QQState, round: number, why: string): QQState {
  if (!round || state.full < round) return state
  const subs = state.subs.map((s) => (s.round === round ? (({ round: _r, ...rest }) => ({ ...rest, why }))(s) : s))
  if (!subs.some((s, i) => s !== state.subs[i])) return state
  const full = Math.max(0, state.full - 1)
  return { ...state, full, subs, ...(state.stage === 'capped' && full < state.cap ? { stage: 'issues' as const } : {}) }
}
