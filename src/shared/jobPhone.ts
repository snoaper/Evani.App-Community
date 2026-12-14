// Stage 5 S7: the phone shows the PC's record (docs/refactor/stage5-job-core.md 3.3, 8.1 and 10.4 S7). The phone page
// draws the desktop's own Threads view; with this step it draws the PC's own answer for every job and task (the words
// the PC worked out from the one job record, src/shared/jobStatus.ts shownOf), each job's timeline from the PC, each
// card's phone mode and the actions the one device table (src/shared/jobCore.ts JOB_ACTIONS) allows this phone, so the
// phone and the PC never disagree, whatever page build the phone runs. Every action the phone offers goes to the PC
// through the remote call list (src/main/remoteApiCore.ts REMOTE_CALLS); PHONE_ROUTES below is that list as the phone's
// screens use it, and tests/remoteApiList.test.mjs fails when a phone screen calls something that isn't on it.
//
// Behind Stage 2's switch jobs.phone (src/shared/featureFlags.ts), read live on the PC and told to the page at hello
// (phone.hello) and with each activity update (ProjectActivity.jobs.phone):
//   off     the PC sends nothing new; the page draws as today
//   shadow  (the default) the PC sends its words, timeline answers stay empty; a page that understands them compares its
//           own answer with the PC's and reports the differences (jobs.seen: job numbers, field names and fixed labels
//           only); nothing on the phone changes
//   on      the page draws the PC's words (with the quiet clock ticking on the phone), each job's timeline, each card's
//           phone mode; hides the buttons the table keeps on the PC; keeps a tap that can't reach the PC and sends it by
//           itself ("Waiting for your PC: your answer will be sent"); marks what it shows "Last updated HH:MM" while the
//           link is down
// A page announces what it understands when it connects (phone.hello); an older page never does and keeps getting
// today's events (the new fields are extra, and only sent once a page has said it reads them), so nothing breaks before
// its screens are updated. Pure (no DOM, no Electron). Tests: tests/jobPhone.test.mjs, tests/remoteApiList.test.mjs.

import { JOB_ACTIONS, type Device, type JobAction, type JobView, type TaskView } from './jobCore'
import { LIST_OF, TAB_OF, shownOf, withQuietClock, type Shown, type ShownOptions } from './jobStatus'
import { cardTakesWords, phoneAskMode, type PhoneAskMode } from './remoteCards'
import { askCanDismiss, type AskSource } from './askUser'

export const PHONE_SWITCH = 'jobs.phone'
export type PhoneMode = 'off' | 'shadow' | 'on'
export const PHONE_MODES: readonly PhoneMode[] = ['off', 'shadow', 'on']
export const isPhoneMode = (v: unknown): v is PhoneMode => typeof v === 'string' && (PHONE_MODES as readonly string[]).includes(v)

// ---- The handshake: what a page understands (phone.hello) ----

export const PHONE_PROTOCOL = 1
// jobs.shown: the PC's words per job and task; jobs.timeline: the timeline call; jobs.actions: the table's actions per
// device; cards.phone: each card's phone mode from the PC; outbox: taps kept while the PC is out of reach; stale: the
// "Last updated" mark.
export const PHONE_CAPS = ['jobs.shown', 'jobs.timeline', 'jobs.actions', 'cards.phone', 'outbox', 'stale'] as const
export type PhoneCap = (typeof PHONE_CAPS)[number]

export interface PhoneHello {
  v: number
  caps: PhoneCap[]
  build: string | null // the page's own build (src/shared/relayPage.ts), so a difference can be told apart from an older page
}
const BUILD = /^[A-Za-z0-9._-]{1,80}$/
export function cleanHello(raw: unknown): PhoneHello | null {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null) as Record<string, unknown> | null
  if (!r || !Number.isInteger(r.v) || (r.v as number) < 1) return null
  const caps = (Array.isArray(r.caps) ? r.caps : []).filter((c): c is PhoneCap => (PHONE_CAPS as readonly unknown[]).includes(c))
  return { v: r.v as number, caps: [...new Set(caps)], build: typeof r.build === 'string' && BUILD.test(r.build) ? r.build : null }
}

// The PC's answer to a page's hello: the switch's mode as the PC decides it (off while the job record doesn't run, or
// the switch tripped), and the two switches that decide what the PC's own Threads tab draws, so the page draws the same.
export interface PhoneHelloAnswer {
  mode: PhoneMode
  readers: PhoneMode // jobs.readers: the record draws the PC's tab (on) or today's computation does
  plans: PhoneMode // jobs.plans: the PC's rows show their timeline (on)
}

// ---- The PC's words for each job and task (they ride on the activity's job views, ProjectActivity.jobs) ----

// What the PC worked out for one job (or one of its tasks), without what its view already carries.
export type PhoneShown = Pick<Shown, 'tab' | 'own' | 'list' | 'reason' | 'waitingFor' | 'next' | 'progress' | 'chip' | 'pill' | 'mention'>
// The actions the one table allows each kind of phone (a phone allowed to send, a view-only phone) right now.
export interface PhoneActs {
  send: JobAction[]
  view: JobAction[]
}
export interface PhoneExtra {
  shown: PhoneShown
  acts: PhoneActs
}
export type PhoneTaskView = TaskView & { phone?: PhoneExtra }
export type PhoneJobView = Omit<JobView, 'tasks'> & { tasks: PhoneTaskView[]; phone?: PhoneExtra }

const SHOWN_KEYS = ['tab', 'own', 'list', 'reason', 'waitingFor', 'next', 'progress', 'chip', 'pill', 'mention'] as const
const shownPart = (s: Shown): PhoneShown => Object.fromEntries(SHOWN_KEYS.map((k) => [k, s[k]])) as PhoneShown

// The table's offer for a task: its own state and wait, its job's look and archive.
const actsOf = (view: JobView, s: Shown, task?: TaskView | null): PhoneActs => {
  const subject = { state: s.state, section: s.own.section, look: view.look, archived: view.archived, waitFor: (task ?? view).waitFor }
  const of = (device: Device) => JOB_ACTIONS.filter((row) => row.who[device] && row.offered(subject)).map((row) => row.action)
  return { send: of('phone-full'), view: of('phone-view') }
}

// The PC: the view as a phone gets it, with the PC's words for the job and each task (no quiet clock: the phone draws the
// clock from the run's last step, as the PC's own tab does) and the actions each kind of phone may take.
export function withPhoneExtras(view: JobView, now: number): PhoneJobView {
  const job = shownOf(view, null, { now })
  return {
    ...view,
    phone: { shown: shownPart(job), acts: actsOf(view, job) },
    tasks: view.tasks.map((task) => {
      const s = shownOf(view, task, { now })
      return { ...task, phone: { shown: shownPart(s), acts: actsOf(view, s, task) } }
    })
  }
}

const validShown = (v: unknown): v is PhoneShown => {
  const s = v as Partial<PhoneShown> | null
  return !!s && typeof s === 'object' && typeof s.tab === 'string' && typeof s.reason === 'string' && !!s.chip && typeof s.chip.kind === 'string' && typeof s.chip.text === 'string' && !!s.own && typeof s.own.tab === 'string' && !!s.pill && !!s.mention
}

// The PC's words for a job or one of its tasks, if it sent them.
export function carriedShown(view: PhoneJobView | JobView, task?: PhoneTaskView | TaskView | null): PhoneShown | null {
  const c = (task ? (task as PhoneTaskView).phone?.shown : (view as PhoneJobView).phone?.shown) ?? null
  return validShown(c) ? c : null
}

// The phone: what a job or task shows. With the PC's words (switch on): those, with the quiet clock drawn here from the
// run's last step; without them (an older PC, or the switch not on): the page's own answer from the same view, as today.
export function phoneShown(view: PhoneJobView | JobView, task: PhoneTaskView | TaskView | null | undefined, o: ShownOptions, usePc: boolean): Shown {
  const c = usePc ? carriedShown(view, task) : null
  if (!c) return shownOf(view as JobView, task as TaskView | null | undefined, o)
  const subject = task ?? view
  const s: Shown = { jobId: view.jobId, job: view.no, ...(task ? { task: task.no } : {}), state: subject.state, section: view.section, seq: view.seq, ...c }
  return withQuietClock(s, task as TaskView | null | undefined, o)
}

// The row that holds several jobs: the PC's words of the most urgent one (as src/shared/jobStatus.ts rowShown picks it).
export function phoneRowShown(views: readonly (PhoneJobView | JobView)[], o: ShownOptions, usePc: boolean, rowShown: (v: readonly JobView[], o: ShownOptions) => Shown | null): Shown | null {
  if (!usePc) return rowShown(views as JobView[], o)
  const lead = rowShown(views as JobView[], o)
  if (!lead) return null
  const view = views.find((v) => v.jobId === lead.jobId)
  return view ? phoneShown(view, null, o, true) : lead
}

// ---- What the phone may do: the one device table (src/shared/jobCore.ts JOB_ACTIONS) ----

export type PhoneScope = 'send' | 'view'
const deviceOf = (scope: PhoneScope): Device => (scope === 'send' ? 'phone-full' : 'phone-view')
// Whether the table lets this kind of phone take the action at all (in some state).
export function tableAllows(action: JobAction, scope: PhoneScope): boolean {
  return JOB_ACTIONS.some((row) => row.action === action && row.who[deviceOf(scope)])
}
// A button the phone page hides (switch on): an action the table keeps on the PC. Off and shadow: today's buttons.
export function phoneHides(action: JobAction, scope: PhoneScope | null, mode: PhoneMode): boolean {
  return mode === 'on' && !tableAllows(action, scope ?? 'view')
}
// The actions the PC allows this phone on a job or task right now (from its extras), or null when the PC sent none.
export function actsFor(x: { phone?: PhoneExtra } | null | undefined, scope: PhoneScope): JobAction[] | null {
  const a = x?.phone?.acts?.[scope]
  return Array.isArray(a) ? a : null
}

// ---- Cards: the PC decides each card's phone mode (PHONE-010) ----

export type CardAct = 'answer' | 'dismiss' | 'one-tap' | 'ready-check'
export interface PhoneCard {
  mode: PhoneAskMode
  send: CardAct[] // what a phone allowed to send may do on it
  view: CardAct[] // a view-only phone: nothing (it sees the card's words and where it stands)
}
// choose: its options, and your own words and Dismiss where the PC card has them (not on a choices-only card), as on
// the PC (the owner, 2026-11-17: every card answerable on the phone).
const CARD_ACTS: Record<PhoneAskMode, CardAct[]> = { answer: ['answer', 'dismiss'], check: ['ready-check'], restart: ['one-tap', 'dismiss'], choose: ['one-tap', 'answer', 'dismiss'], view: [] }
// The PC: a card's phone mode and what each kind of phone may do on it (only while it waits).
export function cardPhone(card: { source?: unknown; state?: unknown; choicesOnly?: unknown; fyi?: unknown; publish?: unknown; evani?: unknown; xpost?: unknown; modelUse?: unknown; mail?: unknown }): PhoneCard {
  const mode = phoneAskMode(card.source)
  const pending = card.state === undefined || card.state === 'pending'
  const send = pending
    ? CARD_ACTS[mode].filter((a) => {
        if (mode === 'answer') return true
        if (a === 'dismiss') return askCanDismiss({ source: card.source as AskSource | undefined, choicesOnly: card.choicesOnly === true, state: 'pending' })
        if (a === 'answer') return cardTakesWords(card)
        return true
      })
    : []
  return { mode, send, view: [] }
}
const ASK_MODES: readonly PhoneAskMode[] = ['answer', 'check', 'restart', 'choose', 'view']
export function cardPhoneOf(v: unknown): PhoneCard | null {
  const c = v as Partial<PhoneCard> | null
  return c && typeof c === 'object' && ASK_MODES.includes(c.mode as PhoneAskMode) && Array.isArray(c.send) ? { mode: c.mode as PhoneAskMode, send: c.send.filter((a) => typeof a === 'string') as CardAct[], view: Array.isArray(c.view) ? (c.view as CardAct[]) : [] } : null
}
// The phone: how to draw a card. The PC's decision when it sent one and the switch is on; else the page's own table.
export function cardModeOf(card: { source?: unknown; phone?: unknown }, usePc: boolean): PhoneAskMode {
  const pc = usePc ? cardPhoneOf(card.phone) : null
  return pc ? pc.mode : phoneAskMode(card.source)
}

// ---- Every phone action, and where it goes (the one list the phone's screens use; tests/remoteApiList.test.mjs) ----

// A window.api call the phone's job and card screens make (ThreadsPanel, ThreadView, RunStatusChip, JobTimeline, the
// cards, Next steps, Restart & update, approvals, the bell) and the PC's remote call it goes to (REMOTE_CALLS), with the
// scope that call needs and the table's action it carries out. The phone's window.api (src/renderer/src/remote/
// remoteApi.ts) sends each of these to exactly that remote call.
export interface PhoneRoute {
  api: string
  remote: string
  scope: PhoneScope
  actions?: (JobAction | CardAct)[]
}
export const PHONE_ROUTES: readonly PhoneRoute[] = [
  { api: 'getActivity', remote: 'threads.list', scope: 'view', actions: ['see'] },
  { api: 'jobsTimeline', remote: 'jobs.timeline', scope: 'view', actions: ['see'] },
  { api: 'getSentMessageEdits', remote: 'prompts.list', scope: 'view', actions: ['see'] },
  { api: 'checkThreadsNow', remote: 'threads.checkNow', scope: 'view', actions: ['check'] },
  { api: 'nudgeThread', remote: 'threads.nudge', scope: 'send', actions: ['nudge'] }, // Nudge it and Restart it
  { api: 'archivePrompt', remote: 'threads.archivePrompt', scope: 'send', actions: ['archive'] },
  { api: 'restoreThread', remote: 'threads.restore', scope: 'send', actions: ['restore'] },
  // A job that couldn't finish: its help card's and its row's Try again (the owner, 2026-11-17: every card answerable on
  // the phone). The PC's own thread:tryAgain; phones allowed to send only.
  { api: 'threadTryAgain', remote: 'threads.tryAgain', scope: 'send', actions: ['try-again'] },
  { api: 'sendChat', remote: 'chat.send', scope: 'send', actions: ['type'] },
  // A job's own thread box, and a queued thread message's Retry and × (the PC's thread box).
  { api: 'sendToThread', remote: 'threads.message', scope: 'send', actions: ['type'] },
  { api: 'removeThreadMessage', remote: 'threads.messageRemove', scope: 'send', actions: ['type'] },
  { api: 'retryThreadMessage', remote: 'threads.messageRetry', scope: 'send', actions: ['type'] },
  { api: 'openChat', remote: 'chat.open', scope: 'view', actions: ['see'] },
  { api: 'getWorkPauses', remote: 'work.pauses', scope: 'view', actions: ['see'] },
  { api: 'getState', remote: 'projects.list', scope: 'view', actions: ['see'] },
  { api: 'resumeWork', remote: 'work.resume', scope: 'send', actions: ['resume'] },
  { api: 'askList', remote: 'asks.list', scope: 'view', actions: ['see'] },
  // Every card's options: a plain question, and every one-tap card (publish, the library's publish, permission,
  // folder, device, build, Restart & update ...): the same answer path as the PC card's button.
  { api: 'askAnswer', remote: 'asks.answer', scope: 'send', actions: ['answer', 'one-tap'] },
  { api: 'askDismiss', remote: 'asks.dismiss', scope: 'send', actions: ['dismiss'] },
  { api: 'askCheck', remote: 'asks.check', scope: 'send', actions: ['ready-check'] },
  { api: 'askNoticed', remote: 'asks.noticed', scope: 'send' },
  { api: 'getNextSteps', remote: 'nextsteps.list', scope: 'view' },
  { api: 'setNextStepTrigger', remote: 'nextsteps.trigger', scope: 'send' },
  { api: 'restoreSkipped', remote: 'queue.restore', scope: 'send' },
  { api: 'startHeldNow', remote: 'queue.startNow', scope: 'send' },
  { api: 'researchChoose', remote: 'research.choose', scope: 'send' },
  { api: 'researchDismiss', remote: 'research.choose', scope: 'send' }
]
// The table's phone actions and the card answers, each with the remote call that carries it out.
export const ROUTED_ACTIONS: ReadonlySet<string> = new Set(PHONE_ROUTES.flatMap((r) => r.actions ?? []))

// Calls the phone's job and card screens make that stay on the PC, and why. With the switch on the phone hides their
// buttons (phoneHides); an action the table gives the phone can never be here (the test checks both ways).
export const PHONE_PC_ONLY: Readonly<Record<string, { action?: JobAction; why: string }>> = {
  threadStopResume: { action: 'stop', why: 'Stop on one job stays on the PC until Stage 7 (#18)' },
  switchWorker: { action: 'switch', why: "Switching a job's worker stays on the PC until Stage 7 (#18)" },
  cancelWorkerSwitch: { action: 'switch', why: "Switching a job's worker stays on the PC until Stage 7 (#18)" },
  setQQRounds: { action: 'retry-review', why: 'Another review round stays on the PC until Stage 7 (#18)' },
  markThread: { action: 'mark', why: 'Verified / Resolved stay on the PC until Stage 7 (#18)' },
  allowWaiting: { why: 'the inline permission row: on the phone its "needs you" card answers it (PHONE-011)' },
  dismissWaiting: { why: 'the inline permission row: on the phone its "needs you" card answers it (PHONE-011)' },
  removeAllowedPath: { why: "a project's allowed folders are the PC's Settings" },
  askEnsureCard: { why: "the PC's own sidebar card (the phone's cards come from asks.list)" },
  retrySharedQQ: { action: 'retry-review', why: 'Retry on a shared review stays on the PC until Stage 7 (#18)' },
  pauseJob: { action: 'pause', why: 'Pause on one job stays on the PC until Stage 7 (#18)' },
  stopJob: { action: 'stop', why: 'Stop on one job stays on the PC until Stage 7 (#18)' },
  resumeJob: { why: "one paused job's Resume goes with its Pause, the PC's until Stage 7 (#18); the paused project's Resume is the phone's (work.resume)" },
  getJobPauses: { why: "one job's pauses are the PC's until Stage 7 (#18)" },
  onJobPauses: { why: "one job's pauses are the PC's until Stage 7 (#18)" },
  getStopOffers: { why: "after Stop, the PC asks whether to remove what the job did: the PC's" },
  onStopOffers: { why: "after Stop, the PC asks whether to remove what the job did: the PC's" },
  pauseWork: { why: "Pause and Stop for a whole project are the PC's; its Resume is the phone's (work.resume)" },
  stopWork: { why: "Pause and Stop for a whole project are the PC's; its Resume is the phone's (work.resume)" },
  // A mistaken Stop costs nothing (REPO-25): the question before a Stop, its Undo and a stopped thread's Carry on go with
  // the PC's own Stop; the owner's reply to a stopped thread from his phone still carries it on (ORCH-30).
  stopPreview: { why: "the question before a Stop goes with the PC's own Stop" },
  getStopUndos: { why: "Undo after a Stop goes with the PC's own Stop (a reply from the phone still carries a stopped job on)" },
  onStopUndos: { why: "Undo after a Stop goes with the PC's own Stop (a reply from the phone still carries a stopped job on)" },
  undoStop: { why: "Undo after a Stop goes with the PC's own Stop (a reply from the phone still carries a stopped job on)" },
  dismissStopUndo: { why: "Undo after a Stop goes with the PC's own Stop" },
  keepStoppedWork: { why: "after Stop, the PC asks whether to remove what the job did: the PC's (Undo answers it Keep)" },
  carryOnThread: { why: "Carry on on a stopped thread is the PC's until Stage 7 (#18); a reply from the phone still carries it on" },
  taskFlagPrepare: { why: "a request's research, concept and review switches change how a running job is done: the PC's (it asks first)" },
  taskFlagCancel: { why: "a request's research, concept and review switches change how a running job is done: the PC's (it asks first)" },
  taskFlagConfirm: { why: "a request's research, concept and review switches change how a running job is done: the PC's (it asks first)" },
  getThreadReviews: { why: "each finished job's git look is worked out on the PC (THREADS-101: the record will carry it)" },
  askLater: { why: '"Check after restart" needs the PC\'s screen' }
}

// Calls those screens make that the phone answers itself (nothing goes to the PC), and why.
export const PHONE_LOCAL: Readonly<Record<string, string>> = {
  jobsSeen: "the Threads tab's own comparison is the PC's (the phone reports its own through jobs.seen, src/renderer/src/remote/phoneRecord.ts)",
  jobsWatch: "the Threads tab's own watch is the PC's (the PC checks the words it sends the phone)",
  onAskShow: "the PC's sidebar asks its window to show a card; the phone opens cards from its bell",
  onAskUpdate: 'the PC\'s ask:update event, forwarded',
  onNextSteps: "the PC's nextsteps:update event, forwarded",
  onWorkPauses: "the PC's workPause:update event, forwarded (and asked again on each connection)"
}

// ---- Fresh, or says it isn't (PHONE-033) ----

const two = (n: number) => String(n).padStart(2, '0')
// "Last updated 14:02" (an earlier day: "Last updated 28 Oct 14:02"), in the phone's own clock.
export function staleLine(at: number | null | undefined, now: number): string {
  if (!at || !Number.isFinite(at)) return 'Not updated yet'
  const d = new Date(at)
  const n = new Date(now)
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()
  return sameDay ? `Last updated ${time}` : `Last updated ${d.getDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()]} ${time}`
}
export const STALE_TAIL = 'not live while your PC is out of reach'

// ---- The shadow: the page's own answer beside the PC's (reported with jobs.seen) ----

export type PhoneSeenView = 'phone-row' | 'phone-task' | 'phone-card'
export interface PhoneDiff {
  view: PhoneSeenView
  job?: string // J12
  task?: string // J12·T2
  card?: string // a card's id
  field: string // which part differs: tab, own.tab, chip.kind, chip.text, reason, pill.text, mention.kind, waitingFor, mode
  phone: string // fixed labels and state names only; words that differ read "words"
  pc: string
}
// Fixed vocabularies go as they are; anything with a task's or card's words is only "words".
const LABELS: Record<string, (s: Shown) => string> = {
  tab: (s) => s.tab, 'own.tab': (s) => s.own.tab, list: (s) => s.list, 'chip.kind': (s) => s.chip.kind, 'pill.text': (s) => s.pill.text, 'mention.kind': (s) => s.mention.kind
}
const WORDS: Record<string, (s: Shown) => string> = {
  reason: (s) => s.reason, 'chip.text': (s) => s.chip.text, 'chip.tip': (s) => s.chip.tip, waitingFor: (s) => s.waitingFor ?? '', next: (s) => s.next, progress: (s) => s.progress
}
export function diffShown(view: PhoneSeenView, own: Shown, pc: Shown): PhoneDiff[] {
  const base = { view, job: pc.job, ...(pc.task ? { task: pc.task } : {}) }
  const out: PhoneDiff[] = []
  for (const [field, get] of Object.entries(LABELS)) if (get(own) !== get(pc)) out.push({ ...base, field, phone: get(own), pc: get(pc) })
  for (const [field, get] of Object.entries(WORDS)) if (get(own) !== get(pc)) out.push({ ...base, field, phone: 'words', pc: 'words' })
  return out
}
// Every job and task the page holds: what it would draw itself beside what the PC sent. `lastAt`: a task's last step.
export function comparePhoneViews(views: readonly PhoneJobView[], o: { now: number; lastAt?: (task: PhoneTaskView) => number | undefined }): PhoneDiff[] {
  const out: PhoneDiff[] = []
  for (const v of views) {
    if (carriedShown(v)) out.push(...diffShown('phone-row', shownOf(v as unknown as JobView, null, { now: o.now }), phoneShown(v, null, { now: o.now }, true)))
    for (const t of v.tasks) {
      if (!carriedShown(v, t)) continue
      const lastAt = o.lastAt?.(t)
      const opts = { now: o.now, ...(lastAt ? { lastAt } : {}) }
      out.push(...diffShown('phone-task', shownOf(v as unknown as JobView, t, opts), phoneShown(v, t, opts, true)))
    }
  }
  return out
}
export function comparePhoneCards(cards: readonly { id?: unknown; source?: unknown; phone?: unknown }[]): PhoneDiff[] {
  const out: PhoneDiff[] = []
  for (const c of cards) {
    const pc = cardPhoneOf(c.phone)
    if (!pc || typeof c.id !== 'string') continue
    const own = phoneAskMode(c.source)
    if (own !== pc.mode) out.push({ view: 'phone-card', card: c.id.slice(0, 60), field: 'mode', phone: own, pc: pc.mode })
  }
  return out
}
export const phoneDiffKey = (d: PhoneDiff): string => `${d.view}|${d.job ?? ''}|${d.task ?? ''}|${d.card ?? ''}|${d.field}|${d.phone}|${d.pc}`

// The PC: what a page may report (its own differences only, fixed labels, never a task's words; dropped otherwise).
const FIELDS = new Set([...Object.keys(LABELS), ...Object.keys(WORDS), 'mode'])
// The fixed vocabulary each labelled field can take (anything else is dropped: a page can never put words in the log).
const TABS = new Set(Object.values(TAB_OF))
const VOCAB: Record<string, ReadonlySet<string>> = {
  tab: TABS, 'own.tab': TABS, list: new Set(Object.values(LIST_OF)),
  'chip.kind': new Set(['running', 'quiet', 'stuck', 'you', 'others', 'paused', 'stopped', 'finished']),
  'pill.text': new Set(['Working', 'Waiting for you', 'Waiting', 'Queued', 'Paused', 'Failed', 'Stopped', 'Archived', 'Ready for review', 'Verified', 'Committed', 'Resolved']),
  'mention.kind': new Set(['working', 'waiting-on-you', 'waiting', 'pending', 'done', 'archived']),
  mode: new Set(['answer', 'check', 'restart', 'choose', 'view'])
}
const allowed = (field: string, v: string): boolean => (VOCAB[field] ? VOCAB[field].has(v) : v === 'words')
const VIEWS: readonly PhoneSeenView[] = ['phone-row', 'phone-task', 'phone-card']
const LABEL = /^[A-Za-z][A-Za-z0-9 ·:'’-]{0,39}$/
export function cleanPhoneSeen(raw: unknown): { build: string | null; diffs: PhoneDiff[] } {
  const r = (raw ?? {}) as { build?: unknown; diffs?: unknown }
  const diffs = (Array.isArray(r.diffs) ? r.diffs : []).slice(0, 500).flatMap((d): PhoneDiff[] => {
    const x = (d ?? {}) as Record<string, unknown>
    if (!VIEWS.includes(x.view as PhoneSeenView) || !FIELDS.has(String(x.field))) return []
    const phone = String(x.phone ?? '')
    const pc = String(x.pc ?? '')
    if (!LABEL.test(phone) || !LABEL.test(pc) || !allowed(String(x.field), phone) || !allowed(String(x.field), pc)) return []
    const job = typeof x.job === 'string' && /^J\d{1,6}$/.test(x.job) ? x.job : undefined
    const task = typeof x.task === 'string' && /^J\d{1,6}·T\d{1,4}$/.test(x.task) ? x.task : undefined
    const card = typeof x.card === 'string' && /^[A-Za-z0-9_.:-]{1,60}$/.test(x.card) ? x.card : undefined
    if (x.view === 'phone-card' ? !card : !job) return []
    return [{ view: x.view as PhoneSeenView, ...(job ? { job } : {}), ...(task ? { task } : {}), ...(card ? { card } : {}), field: String(x.field), phone, pc }]
  })
  return { build: typeof r.build === 'string' && BUILD.test(r.build) ? r.build : null, diffs }
}
