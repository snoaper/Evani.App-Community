// runModel: the one way Evani.App's small helper calls run (the rules and the flow: runModelCore.ts).
//
// Every helper builds its `claude -p` call as it always has and hands it here, with the project
// it's for. Then:
//   - a project on a model of the user's own runs it there (claude.ts runClaude → ownModelHelper),
//     never on Claude;
//   - with a Claude account it runs exactly as before (runClaude: same program, arguments, account,
//     pause gate, timeout);
//   - with no Claude account and a ChatGPT sign-in it runs as `codex exec` on that sign-in: the
//     Codex workers' guards (codexGuard.ts: every step checked, the clean environment, Codex's own
//     Windows sandbox when it reads files), read-only, no session saved, the model chosen for the
//     helper's tier (cheap, standard, strong) from what that account offers;
//   - with neither: a plain refusal, which the caller shows as it shows any helper error.
// Restart & update's pause gate holds every helper on any engine (except the update's own summary).
// A Codex helper isn't priced in the Costs tab (Claude's rates don't apply); its ChatGPT plan's usage
// is read again after it, so the usage meter and Automatic mode see what it used.

import os from 'node:os'
import type { ClaudeReadiness } from '../shared/types'
import { getState } from './store'
import { accountOf, DEFAULT_ACCOUNT } from './accountDirs'
import { accountModeOf, helperAccount, type AccountReading, type HelperAccountChoice } from '../shared/accountPolicy'
import { claudeProgram, projectForFolder, runClaude } from './claude'
import { listAccounts, refreshAccounts } from './accounts'
import { codexAccountCandidates, codexModelsFor, getProviderCredential, readCodexUsage, noteCodexCapacityFailure } from './providerAccounts'
import { holdCredits, startCreditWork } from './codexCreditGuard'
import { usagePauses } from './usagePauseControl'
import { pauseGate } from './pauseGateCore'
import { codexVersion, prepareCodexHome, setUpCodexGuard } from './codexGuard'
import { CODEX_GUARD_MIN_VERSION, versionAtLeast } from './codexGuardCore'
import { ownedSpawn } from './procOwner'
import { killTree } from './killTree'
import { currentToggles } from '../shared/modelToggles'
import { getProviderModelGroups } from './providerModelSettings'
import { createHelperRunner, type CodexHelperAnswer, type HelperEngine, type HelperPlan, type ModelRequest } from './runModelCore'

export type { HelperEngine, ModelRequest }

const runner = createHelperRunner({
  ownModel: (id) => !!getState().projects.find((p) => p.id === id)?.chatProvider,
  projectForFolder,
  project: (id) => getState().projects.find((p) => p.id === id),
  claudeInstalled: () => !!claudeProgram(),
  claudeAccounts: () => listAccounts(false),
  refreshClaude: () => refreshAccounts(),
  openai: () => {
    const paused = new Set(usagePauses().map((v) => v.account))
    return codexAccountCandidates().map((c) => ({ ...c, method: c.method === 'subscription' ? 'subscription' : 'api-key', ...(paused.has(c.id) ? { paused: true } : {}) }))
  },
  claudeAccountFor: (projectId, model) => {
    const p = projectId ? getState().projects.find((x) => x.id === projectId) : undefined
    // A project on a model of its own never runs a helper on Claude here (ownModel decides first).
    return bundleHelperAccount(projectId, p ? accountOf(p) : DEFAULT_ACCOUNT, model)
  },
  runClaude: (req) =>
    runClaude(req.args, req.cwd, req.timeoutMs, req.input, req.account, {
      ...(req.userModel ? { userModel: req.userModel } : {}),
      ...(req.route ? { route: req.route } : {}),
      ...(req.validate ? { validate: req.validate } : {}),
      ...(req.duringPause ? { duringPause: true } : {}),
      ...(req.projectId ? { projectId: req.projectId } : {}),
      ...(req.images ? { images: true } : {}),
      ...(req.signal ? { signal: req.signal } : {})
    }),
  gate: (projectId, label) => {
    const g = pauseGate.ask('helper', projectId ? { projectId } : {})
    if (!g.go) return { go: false, why: g.why }
    const busy = pauseGate.track('helper', label, projectId ?? undefined)
    return { go: true, end: () => busy.end() }
  },
  credential: (account) => {
    const c = getProviderCredential(account)
    return c.method === 'subscription' ? { method: 'subscription', codexPath: c.codexPath, codexHome: c.codexHome } : { method: 'api-key' }
  },
  prepareHome: prepareCodexHome,
  codexVersion,
  minCodexVersion: CODEX_GUARD_MIN_VERSION,
  versionAtLeast,
  models: codexModelsFor,
  readUsage: (account) => readCodexUsage(account, true),
  capacityFailed: noteCodexCapacityFailure,
  creditWork: startCreditWork,
  creditsRefused: (account) => holdCredits(account),
  toggles: () => currentToggles(),
  modelGroups: getProviderModelGroups,
  setUpGuard: async (p, runId, add, codex, mode, investigation) => {
    const live = getState().projects.find((x) => x.id === p.id)
    // The guard reads the project's own settings by id; the folder is this run's.
    const set = await setUpCodexGuard({ ...(live ?? {}), ...p, allowedPaths: [] } as Parameters<typeof setUpCodexGuard>[0], runId, add, codex, { mode, investigation })
    return set
  },
  spawn: (exe, args, o, meta) =>
    ownedSpawn(exe, args, { env: o.env, cwd: o.cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }, { ...meta, provider: 'codex', kind: 'helper' }),
  killTree: (pid) => killTree(pid),
  tmpdir: () => os.tmpdir(),
  log: (line) => console.log(`[helpers] ${line}`)
})

// Automatic accounts: the Claude account a one-shot helper of this project runs on when `account`
// (the project's) can't take it: another of the Claude bundle with room (accountPolicy.ts
// helperAccount). Manual or a pinned project: `account`, as before. `allowed`: accounts the
// caller can use (the prompt engineer: ones offering its model).
// The Claude accounts' readings, usage pauses included: accountAuto.ts hands them in (importing
// tess.ts here would make an import loop through chat.ts). None yet: the project's own account.
let claudeReadings: () => AccountReading[] = () => []
export function setClaudeReadings(fn: () => AccountReading[]): void {
  claudeReadings = fn
}

export function bundleHelperAccount(projectId: string | null, account: string, model?: string, allowed?: (id: string) => boolean): HelperAccountChoice {
  const p = projectId ? getState().projects.find((x) => x.id === projectId) : undefined
  return helperAccount(account, claudeReadings(), { mode: accountModeOf(getState().settings), pin: p?.accountPin, model, now: Date.now(), ...(allowed ? { allowed } : {}) })
}

// Run one helper call on the engine the user has (above).
export const runModel = (req: ModelRequest): Promise<string> => runner.run(req)

// One helper on Codex, on a ChatGPT sign-in already chosen (the QQloop reviewer's turns).
export const askCodex = (req: Omit<ModelRequest, 'args'> & { projectId: string | null }, plan: HelperPlan, on: { account: string; label: string }): Promise<CodexHelperAnswer> =>
  runner.askCodex(req, plan, on)

// The QQloop reviewer's engine, chosen now (runModelCore.ts reviewerEngine).
export const reviewerEngineNow = (projectId: string | null): HelperEngine => runner.reviewerEngine(projectId)

// What the chats' own Claude engine found about each Claude account (index.ts hands every
// readiness change here): signed in (it started) or signed out. Known without Claude Code on PATH.
export function noteChatReadiness(projectId: string, r: ClaudeReadiness): void {
  const p = getState().projects.find((x) => x.id === projectId)
  if (!p || p.chatProvider || r.ownModel) return // a model of the user's own says nothing about Claude
  if (r.state === 'ready') runner.noteChatSignIn(accountOf(p), true)
  else if (r.state === 'error' && r.signedOut) runner.noteChatSignIn(accountOf(p), false)
}
