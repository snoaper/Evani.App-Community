// "Move as soon as it's free" wired to the app (the logic: pendingSwitchCore.ts; the rules:
// src/shared/pendingAccountSwitch.ts). Driven by what Evani.App already sees: a turn ending,
// the chat getting ready, a worker ending, a usage limit, a slow tick while one waits, and
// once at start-up (a saved switch carries on after a restart).
//
// Not asked of the pause gate: it starts no session itself. Moving goes through accounts.ts
// switchProjectAccount and chat.openChat/sendMessage, which ask the gate as they always do.
//
// Also the Move popover's scoped moves now (accounts:moveScoped): "Orchestrator only" keeps
// the workers where they were; "Orchestrator and workers" brings them along.

import { BrowserWindow } from 'electron'
import type { AccountSwitchMode, AppState } from '../shared/types'
import { isScope, workersOnMove, type AccountSwitchScope } from '../shared/pendingAccountSwitch'
import { createPendingSwitches } from './pendingSwitchCore'
import * as chat from './chat'
import { getActivity, onActivityChange } from './activity'
import { onRateLimited } from './usage'
import { DEFAULT_ACCOUNT, accountOf, knownAccounts } from './accountDirs'
import { isSwitching, listAccounts, switchProjectAccount } from './accounts'
import { ownSessionWorkers } from './ownSessionWorkers'
import { usagePauseOf } from './usagePauseControl'
import { burning } from './burn'
import { findProject, getState, updateState } from './store'
import { headless } from './health'
import { workersUsageChanged } from './workerResume'

const SETTLE_MS = 1500 // a turn end, then ready, then a reading: one check
const TICK_MS = 20_000 // while one waits (the usage pause's phases have no event)

const log = (line: string) => console.log(`[pending switch] ${line}`)

function changed(): void {
  for (const w of BrowserWindow.getAllWindows()) if (!w.webContents.isDestroyed()) w.webContents.send('state:changed')
}

// Workers in a session of their own (another account, Codex, a model of your own): moving the orchestrator doesn't stop them.
function ownSessionIds(projectId: string): Set<string> {
  return new Set(ownSessionWorkers(projectId))
}

const switches = createPendingSwitches({
  project(projectId) {
    const p = getState().projects.find((x) => x.id === projectId)
    if (!p) return undefined
    return {
      id: p.id,
      account: accountOf(p),
      ...(p.workerClaudeAccount ? { workers: p.workerClaudeAccount } : {}),
      ...(p.pendingAccountSwitch ? { pending: p.pendingAccountSwitch } : {}),
      ...(p.chatAccount || p.chatProvider ? { otherChat: true } : {})
    }
  },
  pendingIds: () => getState().projects.filter((p) => p.pendingAccountSwitch).map((p) => p.id),
  save(projectId, change) {
    updateState((s) => {
      const p = s.projects.find((x) => x.id === projectId)
      if (!p) return
      if ('pending' in change) {
        if (change.pending) p.pendingAccountSwitch = change.pending
        else delete p.pendingAccountSwitch
      }
      if ('workers' in change) {
        if (change.workers) p.workerClaudeAccount = change.workers
        else delete p.workerClaudeAccount
      }
    })
  },
  accounts: () => {
    try {
      return listAccounts(false).map((a) => ({ id: a.id, label: a.label, status: a.status }))
    } catch {
      return knownAccounts().map((id) => ({ id, label: id }))
    }
  },
  orchestrator(projectId) {
    const s = chat.chatStatus(projectId)
    const own = ownSessionIds(projectId)
    const inSession = getActivity(projectId).runs.filter((r) => !r.endedAt && !own.has(r.id) && !r.workerSessionId && !r.codexThreadId).length
    return {
      busy: s.busy,
      starting: s.starting,
      compacting: s.compacting,
      connected: s.connected,
      switching: isSwitching(projectId) || burning(projectId),
      inSessionWorkers: inSession,
      usagePause: usagePauseOf(projectId)?.phase ?? null
    }
  },
  runningWorkers(projectId) {
    const claude = new Set(knownAccounts())
    return getActivity(projectId)
      .runs.filter((r) => !r.endedAt)
      .map((r) => ({
        account: r.account ?? DEFAULT_ACCOUNT,
        claude: claude.has(r.account ?? DEFAULT_ACCOUNT) && !r.codexThreadId,
        ...(r.accountChoiceProvenance === 'user' && r.accountChoice ? { chosen: r.accountChoice } : {})
      }))
  },
  async move(projectId, to, why) {
    // The Move popover's choice, carried out when work allowed: the owner's own pick.
    await switchProjectAccount(projectId, to, 'move', false, why, { ownSessionKept: true, ownerPick: true })
    changed()
    // Workers that were cut off by the old account's limit look for room again (they start on the new one).
    workersUsageChanged()
  },
  carryOn(projectId, text, shown) {
    try {
      void Promise.resolve(chat.sendMessage(findProject(projectId), text, [], { shown, auto: true, continueWorkerModelJob: true })).catch((e) => log(`couldn't carry ${projectId} on: ${(e as Error).message}`))
    } catch (e) {
      log(`couldn't carry ${projectId} on: ${(e as Error).message}`)
    }
  },
  notice: (projectId, text, tone) => chat.postNotice(projectId, text, tone),
  changed,
  now: Date.now,
  log
})

let timer: NodeJS.Timeout | null = null
function checkSoon(): void {
  if (timer || !getState().projects.some((p) => p.pendingAccountSwitch)) return
  timer = setTimeout(() => {
    timer = null
    void switches.checkAll().catch((e) => log(`check failed: ${(e as Error).message}`))
  }, SETTLE_MS)
  timer.unref?.()
}

chat.onTurnEnd(() => checkSoon())
chat.onChatReady(() => checkSoon())
chat.onReadinessChange(() => checkSoon())
onActivityChange((projectId) => {
  if (getState().projects.find((p) => p.id === projectId)?.pendingAccountSwitch) checkSoon()
})
// Running out: whatever waits to leave that account goes at the first chance.
onRateLimited((account) => {
  if (switches.limited(account).length) log(`${account} hit its usage limit: pending moves go now`)
  checkSoon()
})
if (!headless || process.env.VIBEDECK_CHAT_TEST === '1') {
  setInterval(() => checkSoon(), TICK_MS).unref()
  // A switch saved before Evani.App closed carries on.
  setTimeout(() => checkSoon(), 5000).unref()
}

// ---- Moving now, with a scope (the Move popover) ----

export async function moveScoped(projectId: string, to: string, mode: AccountSwitchMode, force: boolean, scope: AccountSwitchScope): Promise<AppState> {
  const project = findProject(projectId)
  const from = accountOf(project)
  // Workers only: nothing to stop; they're bound now and each running one moves when it finishes or hands over.
  if (scope === 'workers') {
    await switches.request(projectId, to, 'workers')
    return getState()
  }
  await switchProjectAccount(projectId, to, mode, force, undefined, { ownerPick: true })
  const now = findProject(projectId)
  updateState((s) => {
    const p = s.projects.find((x) => x.id === projectId)
    if (!p) return
    // A move now replaces a waiting one.
    delete p.pendingAccountSwitch
    const workers = workersOnMove(scope, from, accountOf(now), now.workerClaudeAccount)
    if (workers) p.workerClaudeAccount = workers
    else delete p.workerClaudeAccount
  })
  changed()
  return getState()
}

// ---- Requests from the window ----

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerPendingSwitchHandlers(handle: Handle): void {
  handle('accounts:moveScoped', (projectId: string, to: string, mode: AccountSwitchMode, force: boolean, scope: string) =>
    moveScoped(String(projectId), String(to), mode === 'handoff' ? 'handoff' : 'move', !!force, isScope(scope) ? scope : 'both')
  )
  handle('accounts:moveWhenFree', async (projectId: string, to: string, scope: string) => {
    await switches.request(String(projectId), String(to), isScope(scope) ? scope : 'both')
    return getState()
  })
  handle('accounts:cancelPendingMove', (projectId: string) => {
    switches.cancel(String(projectId))
    return getState()
  })
  handle('accounts:retryPendingMove', async (projectId: string) => {
    await switches.retry(String(projectId))
    return getState()
  })
}

// ---- Test instances only (headless, VIBEDECK_CHAT_TEST=1) ----
if (headless && process.env.VIBEDECK_CHAT_TEST === '1') {
  ;(globalThis as any).__vibedeckPendingSwitchTest = { checkAll: () => switches.checkAll(), limited: (account: string) => switches.limited(account) }
}
