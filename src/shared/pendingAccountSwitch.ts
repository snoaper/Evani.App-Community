// "Move as soon as it's free" (the chat header's Move popover): an account switch that
// waits for a safe moment instead of stopping work.
//
//   scope        what moves: the orchestrator and its workers ('both', the default), the
//                orchestrator only, or the workers only. The orchestrator and its workers
//                have separate Claude accounts: Project.accountId is the orchestrator's,
//                Project.workerClaudeAccount the workers' (unset: they follow the orchestrator).
//   workers      bound straight away: every worker started from now on (a new one, a retry,
//                a handover to a fresh worker) starts on the target. A running worker keeps
//                its account until it finishes or hands over; nothing is stopped.
//   orchestrator moves at its first free moment: its current reply has ended and no worker
//                is running inside its session (those share its process, so moving it then
//                would stop them). Workers in a session of their own don't hold it up.
//   running out  once the source account hits its usage limit (a refused request, or the
//                usage pause holding the project), the blocked orchestrator moves as soon
//                as its blocked turn has ended, and carries on there without waiting for
//                the reset; its blocked workers are picked up again on the target.
//   kept         on the project (saved with the app's state), so a restart keeps it.
//   never lost   it ends applied, cancelled by you, or shown as failed with Try again.
//
// Pure: no Electron. src/main/pendingSwitchCore.ts drives it; tests/pendingAccountSwitch.test.mjs.

export type AccountSwitchScope = 'both' | 'orchestrator' | 'workers'

export interface PendingAccountSwitch {
  to: string // the target Claude account
  scope: AccountSwitchScope
  from: string // the orchestrator's account when it was asked
  at: number
  // The workers' account before it was asked (restored on cancel); null: they followed the orchestrator.
  prevWorkers: string | null
  orchestratorDone?: boolean // the orchestrator is on the target (or it isn't moving)
  limitedAt?: number // the source account hit its usage limit while this was waiting
  failed?: string // it couldn't be applied: why, in plain words (Try again or Cancel)
}

export const SCOPES: readonly AccountSwitchScope[] = ['both', 'orchestrator', 'workers']

export const isScope = (v: unknown): v is AccountSwitchScope => typeof v === 'string' && (SCOPES as readonly string[]).includes(v)

// ---- The workers' account ----

// The workers' Claude account once the switch is asked (undefined: they follow the orchestrator).
// 'both' and 'workers' bind them to the target straight away, so new workers start there.
export function workersOnRequest(scope: AccountSwitchScope, orchestrator: string, to: string, current: string | undefined): string | undefined {
  if (scope === 'orchestrator') return current
  return to === orchestrator ? undefined : to
}

// The workers' account once the orchestrator has moved from `from` to `to`.
// 'both': they follow it. 'orchestrator': they stay where they ran (the old account, or the one chosen for them).
export function workersOnMove(scope: AccountSwitchScope, from: string, to: string, current: string | undefined): string | undefined {
  if (scope === 'both') return undefined
  if (scope === 'workers') return current === to ? undefined : current
  const keep = current ?? from
  return keep === to ? undefined : keep
}

// ---- Is the orchestrator free to move? ----

export interface OrchestratorNow {
  busy: boolean // mid-reply
  starting?: boolean
  compacting?: boolean
  switching?: boolean // already moving accounts, or burning
  inSessionWorkers: number // workers running inside its session (they'd stop with it)
  usagePause?: 'pausing' | 'tidying' | 'paused' | 'resuming' | null // the usage pause holding the project
}

export function orchestratorFree(o: OrchestratorNow): { free: boolean; waitingFor?: string } {
  if (o.switching) return { free: false, waitingFor: 'another account move' }
  if (o.usagePause && o.usagePause !== 'paused') return { free: false, waitingFor: 'the usage pause' }
  if (o.starting) return { free: false, waitingFor: 'the orchestrator to start' }
  if (o.compacting) return { free: false, waitingFor: 'the orchestrator to finish compacting' }
  if (o.busy) return { free: false, waitingFor: 'the orchestrator’s current reply' }
  if (o.inSessionWorkers > 0) return { free: false, waitingFor: `${o.inSessionWorkers} worker${o.inSessionWorkers === 1 ? '' : 's'} running inside its session` }
  return { free: true }
}

// ---- Are the workers all on the target? ----

export interface RunningWorker {
  account?: string // the Claude account it runs on (unset: Account 1)
  claude: boolean // a Claude worker (not Codex, not a model of your own)
  chosen?: string // a thread choice you made for it (it stays there; not waited for)
}

export function workersSettled(to: string, running: readonly RunningWorker[], defaultAccount = 'default'): boolean {
  return !running.some((w) => w.claude && (w.account ?? defaultAccount) !== to && !(w.chosen && w.chosen !== to))
}

// ---- What the header shows ----

const SCOPE_WORDS: Record<AccountSwitchScope, string> = {
  both: '',
  orchestrator: 'Orchestrator ',
  workers: 'Workers '
}

// The tag on the account button: "Moving to #3 Claude", "Workers moving to #3 Claude", "Couldn't move to #3 Claude".
export function pendingTag(p: PendingAccountSwitch, toLabel: string): string {
  if (p.failed) return `Couldn’t move to ${toLabel}`
  const who = SCOPE_WORDS[p.scope]
  return `${who}${who ? 'moving' : 'Moving'} to ${toLabel}`
}

// One plain sentence: what it's waiting for.
export function pendingDetail(p: PendingAccountSwitch, labels: { from: string; to: string }): string {
  if (p.failed) return `${p.failed} Try again, or cancel to stay on ${labels.from}.`
  const workers = 'Workers already running finish on their account; new ones start on ' + labels.to + '.'
  if (p.orchestratorDone) return p.scope === 'orchestrator' ? `The orchestrator is on ${labels.to}.` : `Waiting for workers still on ${labels.from} to finish or hand over. New workers start on ${labels.to}.`
  const limit = p.limitedAt ? `${labels.from} has run out, so it moves as soon as its blocked reply has ended. ` : ''
  if (p.scope === 'orchestrator') return `${limit}The orchestrator moves to ${labels.to} when its current reply ends. Its workers stay on ${labels.from}.`
  return `${limit}The orchestrator moves to ${labels.to} when its current reply ends. ${workers}`
}

// The popover's lines under each option (the existing wording's style).
export const WHEN_FREE_TEXT: Record<AccountSwitchScope, (to: string, from: string) => string> = {
  both: (to) => `Nothing is stopped. The orchestrator moves to ${to} when its current reply ends, and each worker when it finishes or hands over. New workers start on ${to} straight away. If this account runs out first, it moves then.`,
  orchestrator: (to, from) => `Nothing is stopped. The orchestrator moves to ${to} when its current reply ends. Its workers stay on ${from}. If this account runs out first, it moves then.`,
  workers: (to) => `Nothing is stopped. New workers start on ${to} straight away; each running worker moves when it finishes or hands over. The orchestrator stays where it is.`
}

export const SCOPE_LABELS: Record<AccountSwitchScope, string> = {
  both: 'Orchestrator and workers',
  orchestrator: 'Orchestrator only',
  workers: 'Workers only'
}

// The message that carries a blocked orchestrator on after it moved because its account ran out.
export function carryOnAfterLimit(fromLabel: string, toLabel: string): { text: string; shown: string } {
  return {
    text: `[Evani.App: ${fromLabel} ran out of usage, so this conversation moved to ${toLabel}, as the user asked ("Move as soon as it's free"). Carry on from where you were stopped; workers that were cut off are picked up again on ${toLabel}.]`,
    shown: `Moved to ${toLabel} after ${fromLabel} ran out: carrying on`
  }
}
