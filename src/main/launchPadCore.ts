// Launch Pad's host side (src/shared/launchPad.ts; docs/launch-pad.md). Electron-free.
//
//   Who      only the visible tab `launch-pad` (never a hidden copy running an agent's action), on the
//            owner PC (premiumState().ownerPC), in the Evani.App source project. Everything else is
//            refused before anything is read or sent (launchPadOwnerAllowed).
//   Start    one press = one saved request with the area's fixed brief, sent to the project's
//            orchestrator the way a Next step's Send goes (promptEngineer.ts sendLaunchPadRequest). Its
//            submission id is kept in launch-pad.json so the card can follow the helper it starts. A
//            second press while that area's job waits or runs is refused; so is a double press.
//   Release  the App update release's Start also needs a real click on the visible tab (ctx.gesture: the window's user
//            activation, which no page or agent can make up) and the tab's page to be exactly the Launch Pad this Evani.App
//            ships (ctx.pinned: every file its frame was served matched src/shared/launchPadTemplate.ts, customTabsCore.ts),
//            so a tab whose code anyone changed can never start it (the first review's M1). Its lists' fingerprint is
//            required. Once its brief (with a one-time release run token) is sent, that press makes the one-run release grant
//            (ASK-26, launchPadGrantCore.ts: this run's own release publish and deploy steps get no Allow card), bound to the
//            request it just sent, the version picked, the version before it and the token. Nothing else makes one.
//   Dry run  EVANI_LAUNCH_PAD_DRY_RUN=1 (or deps.dryRun): the press is checked and recorded, nothing
//            is sent and no grant is made. Tests use it; nothing is ever published from a test.
//   Status   from the project's threads whose saved request is that submission (AgentRun.submittedRequest). The App
//            update release's ends read its helper's "Launch Pad result:" line (Built, or Stopped at <check>); Published
//            only once Launch Pad itself read the version on the live update feeds and the website (deps.liveFacts, the
//            first review's S5); otherwise "Finished, not confirmed live".
//   Open     the last job's thread id, which the window opens in Threads (CustomTabPage.tsx).
import type { OwnerPress } from './launchPadGrantCore'
import {
  JOB_STATE_WORDS,
  LAUNCH_PAD_AREAS,
  LOCK_LISTS_WHILE_RELEASING,
  releaseContentsText,
  releaseResultOf,
  LAUNCH_PAD_TAB,
  areaOf,
  launchPadArgs,
  launchPadBrief,
  bumpOf,
  bumpVersion,
  parseVersion,
  versionInfo,
  versionText,
  type LaunchPadAreaId,
  type LaunchPadAreaView,
  type LaunchPadJobView,
  type LaunchPadRelease,
  type ReleaseMoves,
  type SentContents,
  type VersionBump,
  type VersionFacts,
  type VersionInfo
} from '../shared/launchPad'

const OWNER_PROJECT = 'c:/vibearea/example-desktop'
export const WAIT_LIMIT_MS = 6 * 60 * 60 * 1000 // sent, but no helper after this: "No helper started for it"
export const DOUBLE_PRESS_MS = 5000
const MAX_JOBS = 40

// gesture: the window saw a real click on the visible Launch Pad tab just now (customTabsCore.ts passes it; false when unknown).
// pinned: the tab's page is exactly the Launch Pad this Evani.App ships (customTabsCore.ts; false when unknown).
export interface LaunchPadContext { projectId: string; projectPath: string; ownerPC: boolean; tabId: string; mode: string; gesture?: boolean; pinned?: boolean }

export function launchPadOwnerAllowed(ctx: Pick<LaunchPadContext, 'projectPath' | 'ownerPC' | 'tabId' | 'mode'>): boolean {
  return ctx.ownerPC === true && String(ctx.projectPath ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === OWNER_PROJECT && ctx.tabId === LAUNCH_PAD_TAB && ctx.mode === 'tab'
}

export const LAUNCH_PAD_ERRORS = {
  permission: 'Launch Pad works only in your own Launch Pad tab, on your PC, in the Evani.App project.',
  args: 'That isn’t a Launch Pad button.',
  version: 'Launch Pad couldn’t read the current version.',
  busy: (name: string) => `A ${name} job is already on its way. Wait for it to finish (or stop it in Threads) before pressing again.`,
  double: 'That was pressed a moment ago. Wait a few seconds, then press again if you meant to.',
  noThread: 'This job has no thread yet: its helper hasn’t started.',
  send: 'The job couldn’t be sent to the project chat. Nothing was started.',
  locked: 'A release job is on its way: its lists are locked until it ends.',
  noEntry: 'That item isn’t in this release any more. Press Refresh to see the current lists.',
  stale: 'The release contents changed since the card was drawn (new work came in). The card has been refreshed: check the lists, then press Start again.',
  click: 'The release starts only from your own click on Start in the Launch Pad tab. Click Start again.',
  code: 'This Launch Pad tab isn’t the one this Evani.App ships (it’s an older copy, or its code was changed), so its Start can’t publish a release. Ask the AI to “put back the Launch Pad tab this Evani.App ships”, then press Start again.'
}

// Why a release Start whose arguments don't pass launchPadArgs is refused, in words that say what to do. Only for a
// press that is otherwise a well-formed release Start (the area, a strict bump, no other keys) but carries no lists'
// fingerprint: an older Launch Pad page (before template 1.1.0 it never sent one, so after an app update its Start read
// "That isn’t a Launch Pad button."), or the shipped page while a release job locks its lists. It is still refused.
export function releasePressRefusal(raw: unknown, ctx: { pinned?: boolean }, busy: () => string | null): string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return LAUNCH_PAD_ERRORS.args
  const a = raw as Record<string, unknown>
  const wellFormed = a.op === 'start' && a.area === 'app-release' && bumpOf(a.bump) !== null && a.contents === undefined && Object.keys(a).every((k) => k === 'op' || k === 'area' || k === 'bump')
  if (!wellFormed) return LAUNCH_PAD_ERRORS.args
  if (ctx.pinned !== true) return LAUNCH_PAD_ERRORS.code
  return busy() ?? LAUNCH_PAD_ERRORS.stale
}

// What Launch Pad itself reads on the live update feeds and the website (launchPad.ts; read-only, nothing is changed).
export interface LiveFacts { feed: string | null; mac: string | null; site: boolean }
export const LIVE_RECHECK_MS = 2 * 60 * 1000
export const LIVE_CHECK_FOR_MS = 7 * 24 * 60 * 60 * 1000
// `some`: when it isn't live everywhere yet, the update feeds that already offer it ("Windows", "Mac", "Windows and Mac"):
// installed copies on those already get it, so the card never calls that release stopped.
export function liveVerdict(f: LiveFacts | null, version: string): { ok: boolean; why?: string; some?: string } {
  if (!f) return { ok: false, why: 'the update feeds and the website couldn’t be read' }
  const missing = [
    f.feed !== version ? `the Windows update feed offers ${f.feed ?? 'nothing readable'}` : '',
    f.mac !== version ? `the Mac update feed offers ${f.mac ?? 'nothing readable'}` : '',
    !f.site ? 'the website’s download page didn’t answer' : ''
  ].filter(Boolean)
  if (!missing.length) return { ok: true }
  const some = [f.feed === version ? 'Windows' : '', f.mac === version ? 'Mac' : ''].filter(Boolean).join(' and ')
  return { ok: false, why: missing.join('; '), ...(some ? { some } : {}) }
}

// The bits of a thread (AgentRun) the status needs.
export interface RunLike {
  id: string
  task?: string
  startedAt: number
  endedAt?: number
  summary?: string
  paused?: boolean
  archived?: unknown
  end?: { kind?: string; reason?: string } | null
  submittedRequest?: { submissionId?: string } | null
  launchPadToken?: string
  start?: { by: string; mode: string; root: string; request?: { submissionId: string } }
}

// version: the App update release's version (the one the owner picked); its result line is read against it.
// approved: the press made the one-run release grant (ASK-26).
// live: Launch Pad's own last read of the live update feeds and website for that version (Published needs ok).
interface Job { area: LaunchPadAreaId; projectId: string; startedAt: number; submissionId?: string; dryRun?: true; contents?: SentContents; version?: string; approved?: boolean; live?: { at: number; ok: boolean; why?: string; some?: string } }
// launch-pad.json: the jobs, and the owner's moves for the release being prepared (reset by a new tag).
interface Saved { jobs: Job[]; moves: ReleaseMoves | null }
const MAX_MOVES = 400

export interface LaunchPadDeps {
  now(): number
  load(): string | null
  save(text: string): void
  // Sends the brief as a saved request to the project's orchestrator; resolves with its submission id.
  send(projectId: string, text: string): Promise<string>
  runs(projectId: string): RunLike[]
  savedReleaseToken?(projectId: string, submissionId: string): string | undefined
  dryRun(): boolean
  // Read-only: the newest published release tag (its version is the current one; package.json's only when
  // there is no tag) and the changes since it (launchPadVersion.ts).
  versionFacts(projectPath: string): Promise<VersionFacts>
  // Makes the one-run release grant (launchPad.ts wires launchPadGrant.ts issueLaunchPadReleaseGrant). Called only by
  // start() below, for the App update release, after the owner's checked click and a successful send.
  grant?(press: OwnerPress): boolean
  // A fresh one-time release run token (lp- and 24 hex) for the brief the press sends (launchPad.ts: crypto).
  token?(): string
  // Read-only: the versions the live update feeds offer and whether the website's download page answers.
  liveFacts?(): Promise<LiveFacts | null>
}

const firstLine = (s: string | undefined, max = 160): string => {
  const line = String(s ?? '').split(/\r?\n/).map((x) => x.replace(/^[#>*\s-]+/, '').trim()).find(Boolean) ?? ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

export function createLaunchPad(d: LaunchPadDeps) {
  const pressing = new Set<LaunchPadAreaId>()

  function saved(): Saved {
    try {
      const raw = d.load()
      const parsed = raw ? JSON.parse(raw) : null
      const list = Array.isArray(parsed?.jobs) ? parsed.jobs : []
      const jobs = list.filter((j: Job) => j && areaOf(j.area) && typeof j.projectId === 'string' && Number.isFinite(j.startedAt))
      const m = parsed?.moves
      const items: Record<string, VersionBump> = {}
      if (m && typeof m.since === 'string' && m.items && typeof m.items === 'object') for (const [k, v] of Object.entries(m.items)) if (bumpOf(v)) items[k] = v as VersionBump
      return { jobs, moves: m && typeof m.since === 'string' ? { since: m.since, items } : null }
    } catch {
      return { jobs: [], moves: null }
    }
  }
  const jobs = (): Job[] => saved().jobs
  const write = (s: Saved) => d.save(JSON.stringify({ schema: 1, jobs: s.jobs.slice(-MAX_JOBS), ...(s.moves ? { moves: s.moves } : {}) }, null, 2))
  const keep = (list: Job[]) => write({ ...saved(), jobs: list })

  function viewOf(job: Job): LaunchPadJobView {
    const base = { area: job.area, startedAt: job.startedAt }
    if (job.dryRun) return { ...base, state: 'dry-run', line: JOB_STATE_WORDS['dry-run'] }
    const runs = d.runs(job.projectId)
    const mine = runs.filter((r) => r && job.submissionId && r.submittedRequest?.submissionId === job.submissionId)
    // Older builds sometimes filed a stopped release under a similar title while preserving its exact
    // Start id in the shadow record. Recover its status only. Never change runs or restore a grant.
    if (!mine.length && job.area === 'app-release' && job.approved && job.version && job.submissionId) {
      const version = job.version
      const candidates = runs.filter(r => r?.start?.mode === 'shadow' && r.start.request?.submissionId === job.submissionId && r.startedAt >= job.startedAt)
      const token = candidates.length && d.savedReleaseToken?.(job.projectId, job.submissionId)
      const roots = candidates.filter(r => token && r.launchPadToken === token && r.start?.by === 'turn' && r.start.root === r.id)
      if (roots.length === 1 && candidates.every(r => r.endedAt && r.start?.root === roots[0].id && releaseResultOf(r.summary, version)?.state === 'stopped')) {
        mine.push(...candidates)
      }
    }
    if (!mine.length) {
      const state = d.now() - job.startedAt > WAIT_LIMIT_MS ? 'not-started' : 'waiting'
      return { ...base, state, line: JOB_STATE_WORDS[state] }
    }
    const thread = (r: RunLike) => ({ threadId: r.id, ...(r.task ? { threadTitle: firstLine(r.task, 120) } : {}) })
    const open = mine.filter((r) => !r.endedAt).sort((a, b) => b.startedAt - a.startedAt)[0]
    if (open) return { ...base, state: 'running', line: open.paused ? `${JOB_STATE_WORDS.running}: paused` : JOB_STATE_WORDS.running, ...(open.paused ? { detail: 'Paused' } : {}), ...thread(open) }
    const last = [...mine].sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0]
    const ended = last.endedAt ? { endedAt: last.endedAt } : {}
    // The App update release (a job that carries its version): Published only on its helper's own "Published <v>" line
    // for that version; a finished run that doesn't say so was built at most; a check that stopped it says where.
    if (job.area === 'app-release' && job.version) {
      const v = job.version
      const view = (state: LaunchPadJobView['state'], detail: string, plain = false) => ({ ...base, state, line: plain ? detail : `${JOB_STATE_WORDS[state]}: ${detail}`, detail, ...thread(last), ...ended })
      // Published only on Launch Pad's own read of the live update feeds and website, never on the helper's word alone.
      // That read comes first, whatever the run said (the second review's S4): a run that published and then stopped at
      // a later check, or said it only built, never reads "Stopped" or "Built" while users already get the update.
      const result = releaseResultOf(last.summary, v)
      const endedEarly = result?.state === 'stopped' || result?.state === 'built' || last.end?.kind === 'stopped' || last.end?.kind === 'failed'
      const runSaid = endedEarly ? firstLine(result?.detail ?? last.end?.reason ?? '') : ''
      if (job.live?.ok) {
        if (endedEarly) return view('published', `${v} is live for users, but its run stopped before it finished${runSaid ? ` (${runSaid.replace(/[.。]$/, '')})` : ''}. Launch Pad found it on the Windows and Mac update feeds, and the website answers.`, true)
        return view('published', `${v} is live for users: Launch Pad found it on the Windows and Mac update feeds, and the website answers.`)
      }
      // Part of it is live (one update feed offers it): say so, with where its run stopped.
      if (job.live?.some) return view('unconfirmed', `${v} is live for ${job.live.some} users, not yet for everyone (${job.live.why ?? 'the rest isn’t live yet'})${runSaid ? `. Its run stopped: ${runSaid.replace(/[.。]$/, '')}` : ''}.`, true)
      if (result?.state === 'built') return view('built', result.detail)
      if (result?.state === 'stopped') return view('stopped', result.detail, true)
      if (!last.end?.kind || result?.state === 'published') {
        const why = job.live?.why ? ` (${job.live.why})` : ''
        const said = result?.state === 'published' ? `Its report says ${v} went live, but Launch Pad hasn’t found it live yet${why}.` : `Its report doesn’t say ${v} went live${why}.`
        return view('unconfirmed', said)
      }
    }
    const state = last.end?.kind === 'failed' ? 'failed' : last.end?.kind === 'stopped' ? 'stopped' : 'done'
    const said = state === 'done' ? firstLine(last.summary) : firstLine(last.end?.reason)
    return { ...base, state, line: said ? `${JOB_STATE_WORDS[state]}: ${said}` : JOB_STATE_WORDS[state], ...(said ? { detail: said } : {}), ...thread(last), ...ended }
  }

  function lastJob(projectId: string, area: LaunchPadAreaId): Job | undefined {
    return jobs().filter((j) => j.projectId === projectId && j.area === area).sort((a, b) => b.startedAt - a.startedAt)[0]
  }

  function status(projectId: string): { areas: LaunchPadAreaView[]; dryRun: boolean } {
    const areas = LAUNCH_PAD_AREAS.map((a) => {
      const j = lastJob(projectId, a.id)
      const last = j ? viewOf(j) : null
      return { id: a.id, name: a.name, line: a.line, last, busy: pressing.has(a.id) || last?.state === 'waiting' || last?.state === 'running' }
    })
    return { areas, dryRun: d.dryRun() }
  }

  // The App update release job that is waiting or running, if any: while it is, the lists are locked.
  function releaseBusy(projectId: string): Job | null {
    const j = lastJob(projectId, 'app-release')
    const v = j ? viewOf(j) : null
    return j && v && (v.state === 'waiting' || v.state === 'running') ? j : null
  }

  // The version step's facts, read-only: the current version, the recommended step, the next versions and
  // the release's contents with the owner's saved moves (moves saved for an older release are ignored).
  async function version(projectPath: string, projectId = ''): Promise<VersionInfo> {
    let info: VersionInfo
    try {
      info = versionInfo(await d.versionFacts(projectPath), saved().moves)
    } catch (e) {
      throw new Error(e instanceof Error && e.message ? e.message : LAUNCH_PAD_ERRORS.version)
    }
    const busy = LOCK_LISTS_WHILE_RELEASING && projectId ? releaseBusy(projectId) : null
    if (busy) {
      info.locked = busy.contents
        ? { line: 'A release job is on its way: these are the lists sent with it. They can be changed again once it ends.', sent: busy.contents }
        : { line: 'A release job is on its way, so the lists can’t be changed until it ends. It was started before Launch Pad sent its lists with the job.', sent: null }
    }
    return info
  }

  // Moves one entry to another list (label only: it still ships). Moving it back to where it was sorted
  // drops the move. Saved for this release; a new release tag starts with none.
  async function move(projectId: string, projectPath: string, key: string, to: VersionBump): Promise<VersionInfo> {
    if (LOCK_LISTS_WHILE_RELEASING && (pressing.has('app-release') || releaseBusy(projectId))) throw new Error(LAUNCH_PAD_ERRORS.locked)
    const facts = await d.versionFacts(projectPath)
    if (!facts.tag) throw new Error(LAUNCH_PAD_ERRORS.noEntry)
    const s = saved()
    const items = s.moves && s.moves.since === facts.tag ? { ...s.moves.items } : {}
    const entry = versionInfo(facts, { since: facts.tag, items }).entries.find((e) => e.key === key)
    if (!entry) throw new Error(LAUNCH_PAD_ERRORS.noEntry)
    if (entry.auto === to) delete items[key]
    else items[key] = to
    write({ ...s, moves: { since: facts.tag, items: Object.fromEntries(Object.entries(items).slice(-MAX_MOVES)) } })
    return version(projectPath, projectId)
  }

  // The release the App update brief carries: the current (published) version raised by the owner's step, read now,
  // and the lists as the card showed them. `shown` is the card's fingerprint of its lists: if the contents
  // changed since (new work came in), Start is refused, so the brief never carries lists the owner didn't see.
  async function releaseFor(projectPath: string, bump: VersionBump, shown?: string): Promise<{ release: LaunchPadRelease; sent: SentContents | null }> {
    const info = await version(projectPath)
    const cur = parseVersion(info.current)
    if (!cur) throw new Error(LAUNCH_PAD_ERRORS.version)
    // The lists' fingerprint is required (the first review's M1): a press that doesn't say what it showed is stale.
    if (!shown || shown !== info.digest) throw new Error(LAUNCH_PAD_ERRORS.stale)
    const sent: SentContents | null = info.since ? { since: info.since, digest: info.digest, bump, entries: info.entries.map((e) => ({ title: e.title, list: e.list, count: e.count })) } : null
    return { release: { version: versionText(bumpVersion(cur, bump)), bump, previous: versionText(cur), ...(sent ? { contents: releaseContentsText(sent.since, sent.entries, bump) } : {}) }, sent }
  }

  // Launch Pad's own read of the live update feeds and website for the App update release's last job, once its helper
  // has ended, however it ended (the second review's S4: a run that said Stopped or Built, or was stopped or failed, may
  // still have published first, so its card reads the feeds before it says so): at most every LIVE_RECHECK_MS, for
  // LIVE_CHECK_FOR_MS after the press, and never again once found. Read-only. The card says Published only after this
  // read found the version.
  const LIVE_READ_STATES: ReadonlySet<LaunchPadJobView['state']> = new Set(['unconfirmed', 'stopped', 'built', 'failed', 'done'])
  let liveReading: Promise<void> | null = null
  async function confirmLive(projectId: string): Promise<void> {
    if (!d.liveFacts) return
    const j = lastJob(projectId, 'app-release')
    if (!j || j.dryRun || !j.version || j.live?.ok || !j.submissionId) return
    const now = d.now()
    if (now - j.startedAt > LIVE_CHECK_FOR_MS || (j.live && now - j.live.at < LIVE_RECHECK_MS)) return
    const view = viewOf(j)
    if (!LIVE_READ_STATES.has(view.state)) return
    if (liveReading) return liveReading
    liveReading = (async () => {
      let facts: LiveFacts | null = null
      try {
        facts = await d.liveFacts!()
      } catch {
        facts = null
      }
      const verdict = liveVerdict(facts, j.version!)
      const live = { at: d.now(), ok: verdict.ok, ...(verdict.why ? { why: verdict.why } : {}), ...(verdict.some ? { some: verdict.some } : {}) }
      keep(jobs().map((x) => (x.projectId === j.projectId && x.area === j.area && x.startedAt === j.startedAt && x.submissionId === j.submissionId ? { ...x, live } : x)))
    })().finally(() => {
      liveReading = null
    })
    return liveReading
  }

  // `press`: the owner's checked click (handle() passes it only after launchPadOwnerAllowed, with the window's gesture
  // and whether the page is the Launch Pad this Evani.App ships).
  async function start(projectId: string, id: LaunchPadAreaId, projectPath = '', bump?: VersionBump, shown?: string, press?: { ownerAllowed: boolean; gesture: boolean; pinned?: boolean }): Promise<{ started: LaunchPadAreaId; dryRun: boolean; approved?: boolean }> {
    const area = areaOf(id)
    if (!area) throw new Error(LAUNCH_PAD_ERRORS.args)
    if ((id === 'app-release') !== (bump !== undefined) || (bump !== undefined && !bumpOf(bump))) throw new Error(LAUNCH_PAD_ERRORS.args)
    // The release goes all the way to live on its press alone, so only the owner's own click on Evani.App's own Start
    // (the shipped Launch Pad page, never a changed one) starts it.
    if (id === 'app-release' && !(press?.ownerAllowed === true && press.gesture === true)) throw new Error(LAUNCH_PAD_ERRORS.click)
    if (id === 'app-release' && press?.pinned !== true) throw new Error(LAUNCH_PAD_ERRORS.code)
    if (pressing.has(id)) throw new Error(LAUNCH_PAD_ERRORS.busy(area.name))
    const last = lastJob(projectId, id)
    const lastView = last ? viewOf(last) : null
    if (lastView && (lastView.state === 'waiting' || lastView.state === 'running')) throw new Error(LAUNCH_PAD_ERRORS.busy(area.name))
    const newest = jobs().filter((j) => j.projectId === projectId).sort((a, b) => b.startedAt - a.startedAt)[0]
    if (newest && newest.area === id && d.now() - newest.startedAt < DOUBLE_PRESS_MS) throw new Error(LAUNCH_PAD_ERRORS.double)
    pressing.add(id)
    try {
      const r = bump ? await releaseFor(projectPath, bump, shown) : undefined
      // The release run's one-time token: in the brief, so the grant serves only the helper that brief goes to.
      let token: string | undefined
      try {
        token = r && !d.dryRun() ? d.token?.() : undefined
      } catch {
        token = undefined
      }
      const release = r ? { ...r.release, ...(token ? { token } : {}) } : undefined
      const contents = r?.sent ? { contents: r.sent } : {}
      const version = release ? { version: release.version } : {}
      const startedAt = d.now()
      if (d.dryRun()) {
        keep([...jobs(), { area: id, projectId, startedAt, dryRun: true, ...contents, ...version }])
        return { started: id, dryRun: true }
      }
      let submissionId: string
      try {
        submissionId = await d.send(projectId, launchPadBrief(area, release))
      } catch (e) {
        const why = e instanceof Error && e.message ? ` (${firstLine(e.message, 200)})` : ''
        throw new Error(`${LAUNCH_PAD_ERRORS.send}${why}`)
      }
      if (typeof submissionId !== 'string' || !submissionId) throw new Error(LAUNCH_PAD_ERRORS.send)
      // The one-run release grant (ASK-26): bound to the request just sent and the version picked. A grant that can't be
      // made leaves the job as it was: its publish steps then show their cards.
      let approved: boolean | undefined
      if (id === 'app-release' && release && press && token && release.previous) {
        try {
          approved = d.grant?.({ projectId, submissionId, version: release.version, previous: release.previous, token, area: id, ownerAllowed: press.ownerAllowed, gesture: press.gesture, pinned: press.pinned === true, projectPath }) === true
        } catch {
          approved = false
        }
      }
      keep([...jobs(), { area: id, projectId, startedAt, submissionId, ...contents, ...version, ...(approved !== undefined ? { approved } : {}) }])
      return { started: id, dryRun: false, ...(approved !== undefined ? { approved } : {}) }
    } finally {
      pressing.delete(id)
    }
  }

  // The tool's one entry (customTabs.ts runTool → launchPad.ts): checked owner context, then the op.
  async function handle(ctx: LaunchPadContext, raw: unknown): Promise<unknown> {
    if (!launchPadOwnerAllowed(ctx)) throw new Error(LAUNCH_PAD_ERRORS.permission)
    const args = launchPadArgs(raw)
    if (!args) {
      // Still refused; the words say why when it is a release Start from an older page or a locked release.
      const area = areaOf('app-release')
      throw new Error(releasePressRefusal(raw, ctx, () => (area && (pressing.has('app-release') || releaseBusy(ctx.projectId)) ? LAUNCH_PAD_ERRORS.busy(area.name) : null)))
    }
    if (args.op === 'status') {
      await confirmLive(ctx.projectId)
      return status(ctx.projectId)
    }
    if (args.op === 'version') return version(ctx.projectPath, ctx.projectId)
    if (args.op === 'move') return move(ctx.projectId, ctx.projectPath, args.key, args.to)
    if (args.op === 'start') {
      // launchPadOwnerAllowed passed above; the click and the page's code check are the window's and Evani.App's own
      // (never the tab's word for them).
      const r = await start(ctx.projectId, args.area, ctx.projectPath, args.bump, args.contents, { ownerAllowed: true, gesture: ctx.gesture === true, pinned: ctx.pinned === true })
      return { ...r, ...status(ctx.projectId) }
    }
    const j = lastJob(ctx.projectId, args.area)
    const v = j ? viewOf(j) : null
    if (!v?.threadId) throw new Error(LAUNCH_PAD_ERRORS.noThread)
    return { show: { agentId: v.threadId } }
  }

  return { handle, status, start, version, move, confirmLive }
}
export type LaunchPad = ReturnType<typeof createLaunchPad>
