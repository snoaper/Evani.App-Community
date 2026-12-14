// "Move as soon as it's free": the pending account switch, applied at the first safe moment
// (the rules: src/shared/pendingAccountSwitch.ts). Plain logic with everything it touches
// passed in, so it runs in Node tests (tests/pendingAccountSwitch.test.mjs);
// pendingSwitch.ts wires it to the chat, Threads, usage readings and accounts.ts.
//
//   request   saves it on the project and binds the workers (new ones start on the target
//             now), then tries straight away: an idle project moves at once.
//   check     on every turn end, worker end, chat ready, usage limit and a slow tick while
//             one waits. Never stops anything: the orchestrator moves only when it's free.
//   limited   the source account hit its limit: noted, and once the blocked orchestrator is
//             free it moves and is told to carry on there (unless the usage pause's own resume
//             does that). Its blocked workers are picked up again on the target by the
//             usual worker recovery (workerResume.ts), which now finds usage there.
//   cancel    back as it was before it was asked (what already moved stays moved).
//   failed    kept, shown on the account button with Try again and Cancel; never dropped.

import {
  carryOnAfterLimit,
  orchestratorFree,
  workersOnMove,
  workersOnRequest,
  workersSettled,
  type AccountSwitchScope,
  type OrchestratorNow,
  type PendingAccountSwitch,
  type RunningWorker
} from '../shared/pendingAccountSwitch'

export interface PendingProject {
  id: string
  account: string // the orchestrator's Claude account now
  workers?: string // Project.workerClaudeAccount
  pending?: PendingAccountSwitch
  otherChat?: boolean // the chat runs on OpenAI or a model of your own
}

export interface PendingSwitchDeps {
  project(projectId: string): PendingProject | undefined
  pendingIds(): string[] // projects with a pending switch
  save(projectId: string, change: { pending?: PendingAccountSwitch | null; workers?: string | null }): void
  accounts(): { id: string; label: string; status?: string }[] // the Claude accounts
  orchestrator(projectId: string): OrchestratorNow & { connected: boolean }
  runningWorkers(projectId: string): RunningWorker[]
  // Move the orchestrator (accounts.ts switchProjectAccount 'move', workers in a session of their own kept).
  move(projectId: string, to: string, why: string): Promise<void>
  carryOn(projectId: string, text: string, shown: string): void
  notice(projectId: string, text: string, tone?: 'info' | 'error'): void
  changed(): void
  now(): number
  log?(line: string): void
}

// Work started just then, or another move is under way: it goes at the next free moment.
const NOT_SWITCHED = /^Not switched|already switching accounts/

export function createPendingSwitches(d: PendingSwitchDeps) {
  const inFlight = new Set<string>()
  const label = (id: string) => d.accounts().find((a) => a.id === id)?.label ?? 'that account'

  function save(projectId: string, change: { pending?: PendingAccountSwitch | null; workers?: string | null }) {
    d.save(projectId, change)
    d.changed()
  }

  function fail(projectId: string, p: PendingAccountSwitch, why: string) {
    save(projectId, { pending: { ...p, failed: why } })
    d.notice(projectId, `Couldn’t move this project to ${label(p.to)}: ${why} It’s still waiting: Try again or Cancel on the account button.`, 'error')
    d.log?.(`${projectId}: move to ${p.to} failed: ${why}`)
  }

  // "Move as soon as it's free".
  async function request(projectId: string, to: string, scope: AccountSwitchScope): Promise<void> {
    const p = d.project(projectId)
    if (!p) throw new Error('That project isn’t in Evani.App any more.')
    const target = d.accounts().find((a) => a.id === to)
    if (!target) throw new Error('That account isn’t set up in Evani.App.')
    if (target.status === 'signed-out') throw new Error(`${target.label} isn’t signed in. Sign it in under Settings › Accounts first.`)
    if (p.otherChat && scope !== 'workers') throw new Error('This project’s chat runs on another model. Move it now instead.')
    const orchestratorStays = scope === 'workers' || p.account === to
    if (scope === 'orchestrator' && p.account === to) throw new Error(`The orchestrator is already on ${target.label}.`)
    const workers = workersOnRequest(scope, p.account, to, p.workers)
    // A new request replaces a waiting one; the workers' account it found is the one to restore.
    const prevWorkers = p.pending ? p.pending.prevWorkers : p.workers ?? null
    const pending: PendingAccountSwitch = { to, scope, from: p.account, at: d.now(), prevWorkers, ...(orchestratorStays ? { orchestratorDone: true } : {}) }
    save(projectId, { pending, workers: workers ?? null })
    d.log?.(`${projectId}: ${scope} to ${to} when free`)
    await check(projectId)
  }

  function cancel(projectId: string): void {
    const p = d.project(projectId)
    const pending = p?.pending
    if (!p || !pending) return
    // The workers go back where they were, unless the orchestrator already took them along.
    const restore = pending.scope === 'workers' || (pending.scope === 'both' && !pending.orchestratorDone)
    save(projectId, { pending: null, ...(restore ? { workers: pending.prevWorkers } : {}) })
    d.notice(projectId, `Called off the move to ${label(pending.to)}. ${pending.orchestratorDone && pending.scope !== 'workers' ? `The orchestrator stays on ${label(pending.to)}.` : 'Nothing moved.'} Workers already started keep running where they are.`)
  }

  async function retry(projectId: string): Promise<void> {
    const p = d.project(projectId)
    if (!p?.pending?.failed) return
    const { failed: _f, ...rest } = p.pending
    save(projectId, { pending: rest })
    await check(projectId)
  }

  // The account hit its usage limit: every switch waiting to leave it goes at the first chance.
  function limited(account: string): string[] {
    const hit: string[] = []
    for (const id of d.pendingIds()) {
      const p = d.project(id)
      const pending = p?.pending
      if (!p || !pending || pending.orchestratorDone || pending.failed || p.account !== account || pending.limitedAt) continue
      save(id, { pending: { ...pending, limitedAt: d.now() } })
      hit.push(id)
    }
    return hit
  }

  async function check(projectId: string): Promise<void> {
    if (inFlight.has(projectId)) return
    inFlight.add(projectId)
    try {
      await step(projectId)
    } finally {
      inFlight.delete(projectId)
    }
  }

  async function step(projectId: string): Promise<void> {
    const p = d.project(projectId)
    const pending = p?.pending
    if (!p || !pending || pending.failed) return
    const target = d.accounts().find((a) => a.id === pending.to)
    if (!target) return fail(projectId, pending, `${label(pending.to)} isn’t set up in Evani.App any more.`)
    if (!pending.orchestratorDone) {
      // Moved meanwhile (Automatic accounts, by hand): already there.
      if (p.account === pending.to) {
        save(projectId, { pending: { ...pending, orchestratorDone: true }, workers: workersOnMove(pending.scope, pending.from, pending.to, p.workers) ?? null })
        return step(projectId)
      }
      const o = d.orchestrator(projectId)
      // The usage pause holding it counts as running out: it moves now, and the pause's resume carries it on there.
      const held = o.usagePause === 'paused'
      if (held && !pending.limitedAt) save(projectId, { pending: { ...pending, limitedAt: d.now() } })
      if (!orchestratorFree(o).free) return
      if (target.status === 'signed-out') return fail(projectId, pending, `${target.label} isn’t signed in. Sign it in under Settings › Accounts.`)
      const from = p.account
      const limit = !!pending.limitedAt || held
      const why = limit ? `${label(from)} ran out of usage, so it moved straight away, as you asked.` : 'Moved as soon as it was free, as you asked.'
      try {
        await d.move(projectId, pending.to, why)
      } catch (e) {
        const msg = (e as Error).message
        // Work started just then: it goes at the next free moment.
        if (NOT_SWITCHED.test(msg)) return
        return fail(projectId, pending, msg)
      }
      const now = d.project(projectId)
      const left = now?.pending
      if (!now || !left) return
      save(projectId, { pending: { ...left, orchestratorDone: true }, workers: workersOnMove(left.scope, from, left.to, now.workers) ?? null })
      d.log?.(`${projectId}: orchestrator moved ${from} -> ${left.to}${limit ? ' (source ran out)' : ''}`)
      // Its reply was cut off by the limit: it carries on there (the usage pause's resume does that itself).
      if (limit && !held && o.connected) {
        const m = carryOnAfterLimit(label(from), label(left.to))
        d.carryOn(projectId, m.text, m.shown)
      }
    }
    const after = d.project(projectId)?.pending
    if (!after?.orchestratorDone) return
    if (after.scope === 'orchestrator' || workersSettled(after.to, d.runningWorkers(projectId))) {
      save(projectId, { pending: null })
      if (after.scope !== 'orchestrator') d.notice(projectId, after.scope === 'workers' ? `This project’s workers now all run on ${label(after.to)}.` : `Everything in this project now runs on ${label(after.to)}.`)
    }
  }

  async function checkAll(): Promise<void> {
    for (const id of d.pendingIds()) await check(id)
  }

  return { request, cancel, retry, limited, check, checkAll }
}

export type PendingSwitches = ReturnType<typeof createPendingSwitches>
