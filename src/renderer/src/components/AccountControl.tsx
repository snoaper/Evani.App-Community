// Which Claude account a project (or a thread) runs on, shown when more than
// one account is set up (Settings > Accounts):
//   AccountBadge             a small badge in the project list
//   RunAccountBadge          a thread's account, on its row in Threads
//   WorkerAccountPill        a worker's account on its row, and choosing one for it
//   AccountControl           the chat header: the account, and switching it
//   AccountSuggestionBanner  "Account 1 is at 92%… Move to Account 2" (failover)
// Switching moves the project's conversation to the other account (it's
// copied there and continues), or starts fresh there with a summary.
// "Keep this project on Account 2" (the menu's last row) pins it there: a small
// pin shows by its account, and Evani.App never moves it by itself.
// The menu lists every account, OpenAI ones too (src/shared/projectAccounts.ts): choosing an
// OpenAI account puts the orchestrator and new workers there; switching back resumes Claude.

import { useEffect, useRef, useState } from 'react'
import type { AccountInfo, AccountSwitchMode, AgentRun, AppState, Project } from '../../../shared/types'
import { accountBadgeText, resolveWorkerAccount, workerAccountView } from '../../../shared/workerAccount'
import { bundleAccountChoices, projectAccountChoices, workerModelChoices, workerModelFor, type ProjectAccountChoice } from '../../../shared/projectAccounts'
import { usePopoverInWindow } from '../popoverPlacement'
import { useModelProviders } from '../modelProviderStore'
import { useModelToggles } from '../modelCatalogStore'
import { accountModelToggles, modelAllowed } from '../../../shared/modelToggles'
import { ProviderBadge } from './ProviderAccounts'
import { api, errorText } from '../util'
import { openChat } from '../chatStore'
import { accountShort, accountTitle, projectAccount, useAccountSuggestion, useAutomaticAccounts } from '../accountStore'
import '../accounts.css'
import { useAiAccounts } from '../aiAccountStore'
import { accountOption } from '../../../shared/aiAccounts'
import { CHOOSE_AI_ACCOUNT_EVENT } from '../aiSetup'
import { workerProviderName } from '../../../shared/workerRuntime'
import { SCOPE_LABELS, WHEN_FREE_TEXT, pendingDetail, pendingTag, type AccountSwitchScope } from '../../../shared/pendingAccountSwitch'

const STATUS: Record<AccountInfo['status'], string> = {
  'signed-in': 'Signed in',
  'signed-out': 'Not signed in',
  checking: 'Checking…',
  'signing-in': 'Signing in…',
  unknown: 'Status unknown'
}

// A small pin: the project is kept on this account.
export function PinMark() {
  return (
    <svg className="account-pin" viewBox="0 0 16 16" width="10" height="10" aria-label="Kept on this account" role="img">
      <path d="M9.8 1.5 14.5 6.2l-1.4 1.4-.9-.4-2.6 2.6.3 2.9-1.3 1.3-2.5-2.5L2.6 15 1 13.4l3.5-3.5L2 7.4l1.3-1.3 2.9.3 2.6-2.6-.4-.9z" fill="currentColor" />
    </svg>
  )
}

export function AccountBadge({ project }: { project: Project }) {
  const accounts = useAiAccounts().map(accountOption)
  const automatic = useAutomaticAccounts()
  const chosen = !!project.accountPin
  // Automatic: the pool's name only ("Claude", "OpenAI"); the account it is on now shows in the tooltip.
  const pooled = automatic && !chosen
  const openai = accounts.find((a) => a.id === project.chatAccount)
  if (openai) return <span className={`account-badge${pooled ? '' : ' other'}`} title={`Chat runs on ${openai.label}`}>{pooled ? 'OpenAI' : accountShort(openai)}</span>
  if (project.chatAccount) return <span className="account-badge other" title="The selected OpenAI account is unavailable">OpenAI</span>
  if (accounts.length < 2) return null
  const account = projectAccount(accounts, project)
  return (
    <span
      className={`account-badge${account?.isDefault || pooled ? '' : ' other'}${project.accountPin ? ' pinned' : ''}`}
      title={`${accountTitle(account)}${project.accountPin ? '. Kept on this account.' : pooled ? '. Automatic: switches between your Claude accounts by itself.' : ''}`}
    >
      {project.accountPin && <PinMark />}
      {account ? accountBadgeText({ automatic, provider: 'claude', label: account.label, chosen }) : ''}
    </span>
  )
}

// `extra`: other accounts a worker can run on, from the caller (Threads adds the OpenAI ones).
// `chosen`: this account was chosen for it (or the project is kept on it), so it shows even on Automatic.
export function RunAccountBadge({ accountId, extra = [], chosen = false }: { accountId?: string; extra?: AccountInfo[]; chosen?: boolean }) {
  const views = useAiAccounts()
  const accounts = views.map(accountOption)
  const automatic = useAutomaticAccounts()
  const pooled = automatic && !chosen
  const providerOf = (id: string) => (views.find((v) => v.id === id)?.provider === 'claude' ? 'claude' : 'openai')
  const badge = (a: AccountInfo) => accountBadgeText({ automatic, provider: providerOf(a.id), label: a.label, chosen })
  const other = accounts.find((a) => a.id === accountId && !a.isDefault)
  if (other)
    return (
      <span className={`pill account-pill${pooled ? '' : ' other'}`} title={`Ran on ${other.label}${other.plan ? ` (${other.plan})` : ''}`}>
        {badge(other)}
      </span>
    )
  if (accounts.length < 2) return null
  const account = accounts.find((a) => a.id === (accountId ?? 'default')) ?? (!accountId ? accounts.find((a) => a.isDefault) : undefined)
  if (!account && accountId) return <span className="pill account-pill other" title={`Account no longer connected: ${accountId}`}>Removed account</span>
  return (
    <span className={`pill account-pill${account?.isDefault || pooled ? '' : ' other'}`} title={account ? `Ran on ${account.label}${account.email ? ` (${account.email})` : ''}` : ''}>
      {account ? badge(account) : ''}
    </span>
  )
}

// A worker's usage account, on its row in Threads: the account it runs on (or will start on),
// whether that's automatic or chosen by you, and a small menu to choose one
// (src/shared/workerAccount.ts). A running worker keeps its account until it restarts.
// `extra`: other accounts the worker may be put on, after the Claude ones (Threads adds the OpenAI ones).
// `label`: the Threads row's name for the account the job really runs on (src/shared/threadRowModel.ts
// runAccountName), shown instead of the pool's "Claude · auto"; the menu to choose one stays.
export function WorkerAccountPill({ project, run, changeable, extra = [], label }: { project: Project; run: AgentRun; changeable: boolean; extra?: AccountInfo[]; label?: string }) {
  const accountViews = useAiAccounts()
  const accounts = accountViews.map(accountOption)
  const automatic = useAutomaticAccounts()
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const box = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [open])
  usePopoverInWindow(open, box, '.account-menu')

  const providerName = workerProviderName(run)
  if (label && (accounts.length < 2 || !changeable)) return <span className="pill account-pill" data-row-item="account" title={`${run.endedAt ? 'Ran on' : 'Runs on'} ${label}`}>{label}</span>
  if (accounts.length < 2) return providerName ? <span className="pill" title={run.model}>{providerName}</span> : null
  if (providerName && !changeable) return <span className="pill" title={run.model}>{providerName}</span>
  if (!changeable) return <RunAccountBadge accountId={run.account} extra={extra} chosen={!!(run.accountChoiceProvenance && run.accountChoice) || !!project.accountPin || !!project.workerAccount} />
  const running = !run.endedAt
  // Older records mixed user choices with prompt markers. Preserve their history,
  // but show an override only when its user/job provenance is recorded.
  const trustedChoice = run.accountChoiceProvenance ? run.accountChoice : undefined
  const view = workerAccountView({
    running,
    ranOn: run.account,
    choice: trustedChoice,
    project: project.workerAccount || project.chatAccount || (project.chatProvider ? undefined : project.workerClaudeAccount),
    pin: project.accountPin,
    assigned: projectAccount(accounts, project)?.id,
    accounts
  })
  const next = resolveWorkerAccount({ choice: trustedChoice, project: project.workerAccount || project.chatAccount || (project.chatProvider ? undefined : project.workerClaudeAccount), pin: project.accountPin, assigned: projectAccount(accounts, project)?.id, accounts }).account
  const shown = accounts.find((a) => a.id === (running ? (run.account ?? next) : next))
  const how = view.source === 'manual' ? 'chosen' : view.source === 'project' ? 'project' : view.source === 'pinned' ? 'kept' : 'auto'
  // Automatic and not chosen: the pool's name only ("Claude"); the account itself is in the tooltip and menu.
  const chosen = view.source === 'manual' || view.source === 'pinned' || view.source === 'project'
  const shownText = shown ? accountBadgeText({ automatic, provider: accountViews.find((v) => v.id === shown.id)?.provider === 'claude' ? 'claude' : 'openai', label: shown.label, chosen }) : ''

  const choose = async (choice: string | null) => {
    setSaving(true)
    setError('')
    try {
      await api.setWorkerAccount(project.id, run.id, choice)
      setOpen(false)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="account-control worker-account" ref={box} onClick={(e) => e.stopPropagation()}>
      <button
        className={`pill account-pill worker-account-pill${shown?.isDefault ? '' : ' other'}${view.source === 'manual' ? ' chosen' : ''}`}
        data-test="worker-account"
        data-row-item={label ? 'account' : undefined}
        title={providerName ? `${providerName} · ${run.model}. Click to choose the account for the next worker.` : `${running ? 'Runs on' : 'Starts on'} ${label || view.label} (${view.sourceText}). Click to choose its usage account.`}
        onClick={() => {
          setOpen(!open)
          setError('')
        }}
      >
        {label || `${providerName || shownText || view.label} · ${how}`}
        {view.pendingLabel ? ' ⟳' : ''}
      </button>
      {open && (
        <div className="account-menu worker-account-menu">
          <div className="account-menu-title">Usage account for this worker</div>
          <button className={!trustedChoice ? 'account-option current' : 'account-option'} disabled={saving} onClick={() => void choose(null)}>
            <span>{!trustedChoice ? '✓ ' : ''}Automatic</span>
            <span className="muted small">The project’s account (pins and automatic accounts apply)</span>
          </button>
          {accounts.map((a) => (
            <button
              key={a.id}
              className={a.id === trustedChoice ? 'account-option current' : 'account-option'}
              disabled={saving || a.status === 'signed-out'}
              onClick={() => void choose(a.id)}
            >
              <span>
                {a.id === trustedChoice ? '✓ ' : ''}
                {a.label}
              </span>
              <span className="muted small">{accountViews.find((view) => view.id === a.id)?.capabilities.workers === false
                ? 'API key: Codex workers need a ChatGPT sign-in.'
                : [a.email, a.plan, a.status !== 'signed-in' ? STATUS[a.status] : ''].filter(Boolean).join(' · ') || STATUS[a.status]}</span>
            </button>
          ))}
          <p className="muted small" data-test="worker-account-note">
            {view.sourceText}: {running ? 'runs on' : 'starts on'} {view.label}. {view.note}
          </p>
          {error && <div className="error-line">{error}</div>}
        </div>
      )}
    </div>
  )
}

interface ControlProps {
  project: Project
  busy: boolean
  onStateChange: (state: AppState) => void
  // Settings › Accounts is on Automatic: one entry per provider (shared/projectAccounts.ts bundleAccountChoices).
  automatic?: boolean
}

// Move the project to another account and reopen its chat there. `scope` (the Move popover):
// the orchestrator and its workers, the orchestrator only (its workers stay), or the workers only.
async function switchTo(project: Project, to: string, mode: AccountSwitchMode, force: boolean, onStateChange: (s: AppState) => void, scope?: AccountSwitchScope) {
  if (project.chatAccount) await api.setProjectChatAccount(project.id, null)
  const state = scope ? await api.moveProjectScoped(project.id, to, mode, force, scope) : await api.setProjectAccount(project.id, to, mode, force)
  onStateChange(state)
  if (scope !== 'workers') await openChat(project.id).catch(() => {})
}

// "Moving to #3 Claude" by the account button while a move waits for a free moment: Cancel
// (and Try again when it couldn't be done). src/shared/pendingAccountSwitch.ts.
function PendingMoveTag({ project, labelOf, onStateChange }: { project: Project; labelOf: (id: string) => string; onStateChange: (s: AppState) => void }) {
  const [working, setWorking] = useState(false)
  const pending = project.pendingAccountSwitch
  if (!pending) return null
  const run = async (fn: () => Promise<AppState>) => {
    setWorking(true)
    try {
      onStateChange(await fn())
    } catch {
      // The chat says what went wrong.
    } finally {
      setWorking(false)
    }
  }
  const to = labelOf(pending.to)
  return (
    <span className={`account-pending${pending.failed ? ' failed' : ''}`} data-test="account-pending" title={pendingDetail(pending, { from: labelOf(pending.from), to })}>
      {pendingTag(pending, to)}
      {pending.failed && (
        <button className="text-button" disabled={working} onClick={() => void run(() => api.retryPendingMove(project.id))} data-test="account-pending-retry">
          Try again
        </button>
      )}
      <button className="text-button" disabled={working} onClick={() => void run(() => api.cancelPendingMove(project.id))} data-test="account-pending-cancel" title="Call off this move">
        Cancel
      </button>
    </span>
  )
}

export function AccountControl({ project, busy, onStateChange, automatic = false }: ControlProps) {
  const allAccounts = useAiAccounts()
  const accounts = allAccounts.flatMap((a) => a.provider === 'claude' ? [a.account] : [])
  const openai = allAccounts.flatMap((a) => a.provider === 'openai' ? [a.account] : [])
  const custom = useModelProviders()
  const modelToggles = useModelToggles()
  const [customModel, setCustomModel] = useState('')
  const [open, setOpen] = useState(false)
  // A model of your own chosen in the menu: its confirm step (chat and workers, or workers only).
  const [customTarget, setCustomTarget] = useState<ProjectAccountChoice | null>(null)
  const chosenProvider = custom.find(p => p.id === customTarget?.id)
  const customModels = chosenProvider?.models.filter(m => modelAllowed(m, true, accountModelToggles(modelToggles, chosenProvider.modelModes, chosenProvider.disabledModelEfforts))) ?? []
  const [target, setTarget] = useState<AccountInfo | null>(null)
  // An OpenAI account chosen in the menu: its confirm step (workers only).
  const [workerTarget, setWorkerTarget] = useState<ProjectAccountChoice | null>(null)
  const [force, setForce] = useState(false)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const [pinning, setPinning] = useState(false)
  // What moves (the orchestrator and its workers by default), and how many workers run now.
  const [scope, setScope] = useState<AccountSwitchScope>('both')
  const [agents, setAgents] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const ownAccountId = projectAccount(accounts, project)?.id

  // The confirm step: what it starts on, and how many workers are running (moving now would stop them).
  useEffect(() => {
    if (!target) return
    let live = true
    setScope(target.id === ownAccountId ? 'workers' : 'both')
    api.getActivity(project.id).then((a) => { if (live) setAgents(a.runs.filter((r) => !r.endedAt).length) }, () => { if (live) setAgents(0) })
    return () => {
      live = false
    }
  }, [target?.id, project.id, ownAccountId])

  useEffect(() => {
    setOpen(false)
    setTarget(null)
    setWorkerTarget(null)
    setCustomTarget(null)
    setError('')
  }, [project.id])
  useEffect(() => {
    const chooseAccount = (event: Event) => {
      if ((event as CustomEvent).detail === project.id) setOpen(true)
    }
    window.addEventListener(CHOOSE_AI_ACCOUNT_EVENT, chooseAccount)
    return () => window.removeEventListener(CHOOSE_AI_ACCOUNT_EVENT, chooseAccount)
  }, [project.id])

  // Close when clicking elsewhere.
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) {
        setOpen(false)
        setTarget(null)
        setWorkerTarget(null)
        setCustomTarget(null)
      }
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [open])
  usePopoverInWindow(open, box, '.account-menu')

  const current = projectAccount(accounts, project)
  // Every account, Claude and OpenAI (src/shared/projectAccounts.ts).
  const choices = projectAccountChoices(project, current?.id, accounts, openai, custom)
  if (choices.length < 2 && !choices.some((c) => c.provider === 'openai' || c.cloudModel)) return null
  // The chat on a model of your own (chat and workers), and workers alone elsewhere (OpenAI, or a model of your own).
  const chatOn = choices.find((c) => c.provider !== 'claude' && c.chat)
  const workersOn = choices.find((c) => c.provider !== 'claude' && c.workers && !c.chat)
  // The workers on another Claude account than the orchestrator (the Move popover's "Workers only").
  const claudeWorkersOn = choices.find((c) => c.provider === 'claude' && c.workers && !c.chat)
  const labelOf = (id: string) => accounts.find((a) => a.id === id)?.label ?? 'that account'

  // Where the project's workers run: an OpenAI account (Codex agents), or null for its Claude account.
  const setWorkers = async (accountId: string | null, model?: string) => {
    setWorking(true)
    setError('')
    try {
      const changed = await api.setProjectWorkerAccount(project.id, accountId)
      onStateChange(model ? await api.setProjectWorkerModel(project.id, model) : changed)
      setOpen(false)
      setWorkerTarget(null)
      setCustomTarget(null)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setWorking(false)
    }
  }

  // "Run this project on <your own model>": chat and workers (null: the chat back on Claude), or workers only.
  const setChatProvider = async (providerId: string | null, model?: string) => {
    setWorking(true)
    setError('')
    try {
      onStateChange(await api.setProjectChatProvider(project.id, providerId, model))
      await openChat(project.id).catch(() => {})
      setOpen(false)
      setCustomTarget(null)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setWorking(false)
    }
  }

  // Automatic: one entry per provider; picking one acts on the account it stands for.
  const shown = automatic ? bundleAccountChoices(choices, openai, current?.id) : choices
  const choose = (c: ProjectAccountChoice) => {
    if (c.bundle) {
      const member = c.bundle.target ? choices.find((x) => x.id === c.bundle!.target) : undefined
      if (member) choose(member)
      return
    }
    setError('')
    if (c.cloudModel && c.cloudAccount) { void setChatProvider(c.cloudAccount, c.cloudModel); return }
    if (c.provider === 'openai') {
      if (!c.chat) {
        setWorking(true)
        void api.setProjectChatAccount(project.id, c.id).then((state) => { onStateChange(state); setOpen(false) }, (e) => setError(errorText(e))).finally(() => setWorking(false))
      }
      return
    }
    if (c.provider === 'custom') {
      setCustomModel(c.chat ? project.chatProviderModel ?? '' : '')
      setCustomTarget(c)
      return
    }
    // The chat is on a model of your own: its own Claude account brings it back (a fresh conversation).
    if ((chatOn || project.chatAccount) && c.id === current?.id) {
      if (project.chatAccount) {
        setWorking(true)
        void api.setProjectChatAccount(project.id, null).then((state) => { onStateChange(state); setOpen(false) }, (e) => setError(errorText(e))).finally(() => setWorking(false))
      } else void setChatProvider(null)
      return
    }
    if (c.id === current?.id) {
      // The chat's own account: bring the workers back to it.
      if (workersOn) void setWorkers(null)
      else if (claudeWorkersOn && current) setTarget(current)
      return
    }
    const a = accounts.find((x) => x.id === c.id)
    if (a) setTarget(a)
  }
  const realLabel = chatOn?.label ?? (project.chatAccount ? 'OpenAI account unavailable' : current?.label ?? 'Account 1')
  // Automatic and not pinned: the pool's name only ("Claude", "OpenAI"); Evani.App switches the account behind the scenes.
  const pooledOpenAI = automatic && !project.accountPin && (chatOn ? chatOn.provider === 'openai' : !!project.chatAccount)
  const pooled = automatic && !project.accountPin && (pooledOpenAI || !chatOn)
  const activeLabel = pooled ? accountBadgeText({ automatic: true, provider: pooledOpenAI ? 'openai' : 'claude', label: realLabel }) : realLabel
  const keepLabel = `${realLabel}${workersOn ? ` and ${workersOn.label}` : claudeWorkersOn ? ` and ${claudeWorkersOn.label}` : ''}`
  const workerModels = workerModelChoices(openai.find((a) => a.id === workerTarget?.id))
  const workerModelName = workerModels.find((m) => m.id === workerModelFor(workerModels, project.workerModel))?.name

  const pin = async (pinned: boolean) => {
    setPinning(true)
    setError('')
    try {
      onStateChange(await api.pinProjectAccount(project.id, pinned))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setPinning(false)
    }
  }

  const go = async (mode: AccountSwitchMode) => {
    if (!target) return
    setWorking(true)
    setError('')
    try {
      // Off your own model first (back on Claude, a fresh conversation), then moved as usual.
      if (chatOn) onStateChange(await api.setProjectChatProvider(project.id, null))
      await switchTo(project, target.id, mode, force, onStateChange, scope)
      setOpen(false)
      setTarget(null)
      setForce(false)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setWorking(false)
    }
  }

  // "Move as soon as it's free": nothing is stopped; it moves at the first free moment (or when this account runs out).
  const whenFree = async () => {
    if (!target) return
    setWorking(true)
    setError('')
    try {
      onStateChange(await api.moveProjectWhenFree(project.id, target.id, scope))
      setOpen(false)
      setTarget(null)
      setForce(false)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setWorking(false)
    }
  }
  const running = busy || agents > 0
  const notSwitched = /Not switched/.test(error)
  const shownError = notSwitched ? 'Work is running, so nothing was moved. Use “Move as soon as it’s free”, or tick the box above to stop the work and switch now.' : error

  return (
    <div className="account-control" ref={box}>
      <button
        className={`account-button${current?.isDefault || pooled ? '' : ' other'}`}
        data-test="account-button"
        title={`${chatOn?.label ?? accountTitle(current)}${workersOn ? `. Its workers run on ${workersOn.label}` : ''}${project.accountPin ? '. Kept on this account' : ''}. Click to choose the account this project runs on.`}
        onClick={() => {
          setOpen(!open)
          setTarget(null)
          setWorkerTarget(null)
          setCustomTarget(null)
          setError('')
        }}
      >
        <span className="account-dot" />
        {activeLabel}
        {chatOn && !pooledOpenAI && <span className="provider-badge provider-custom">{chatOn.provider === 'openai' ? 'OpenAI' : chatOn.badge ?? 'Custom'}</span>}
        {workersOn && <span className="account-workers">+ {workersOn.provider === 'openai' ? 'OpenAI' : workersOn.label} workers</span>}
        {!workersOn && claudeWorkersOn && <span className="account-workers">+ {claudeWorkersOn.label} workers</span>}
        {project.accountPin && <PinMark />}
      </button>
      <PendingMoveTag project={project} labelOf={labelOf} onStateChange={onStateChange} />
      {open && (
        <div className="account-menu" data-test="account-menu">
          {customTarget ? (
            <div className="account-confirm" data-test="account-custom-confirm">
              <div className="account-menu-title">Run this project on {customTarget.label}</div>
              <label className="account-model-choice">Project model
                <select aria-label="Project language model" value={customModel} disabled={working} onChange={e => setCustomModel(e.target.value)}>
                  <option value="">Choose a model</option>
                  {customModels.map(model => <option key={model} value={model}>{model}</option>)}
                </select>
              </label>
              <p className="muted small">
                Choose any enabled language model above. Auto and Manual models can both be selected explicitly for this project.
              </p>
              <button className="primary" disabled={working || !customTarget.usable || !customModels.includes(customModel)} onClick={() => void setChatProvider(customTarget.id, customModel)} data-test="account-custom-chat">
                Run chat and workers here
              </button>
              <p className="muted small">The selected model runs the orchestrator and new workers. Previous conversations remain available in Transcript.</p>
              <button disabled={working || !customTarget.usable || !customModels.includes(customModel)} onClick={() => void setWorkers(customTarget.id, customModel)} data-test="account-custom-workers">
                Run only workers here
              </button>
              <p className="muted small">The chat stays where it is; new workers run on this model, each in a session of its own.</p>
              {error && <div className="error-line">{error}</div>}
              <div className="row end">
                <button className="text-button" onClick={() => setCustomTarget(null)} disabled={working}>
                  Back
                </button>
              </div>
            </div>
          ) : workerTarget ? (
            <div className="account-confirm">
              <div className="account-menu-title">Run this project’s workers on {workerTarget.label}</div>
              <p className="muted small">
                New workers run as Codex agents on {workerTarget.label}
                {workerModelName ? `, using ${workerModelName}` : ''}. Choosing workers only keeps the chat on its current account. You can change the workers’ model under the message box.
              </p>
              <button className="primary" disabled={working || !workerTarget.usable} onClick={() => void setWorkers(workerTarget.id)} data-test="account-workers-go">
                Run workers on {workerTarget.label}
              </button>
              <p className="muted small">Workers already running keep their account until they restart.</p>
              {error && <div className="error-line">{error}</div>}
              <div className="row end">
                <button className="text-button" onClick={() => setWorkerTarget(null)} disabled={working}>
                  Back
                </button>
              </div>
            </div>
          ) : !target ? (
            <>
              <div className="account-menu-title">Run this project on</div>
              {automatic && (
                <p className="muted small account-bundle-note" data-test="account-bundle-note">
                  Automatic: Evani.App picks the account inside each provider and moves between them as usage runs low. Choose Manual in Settings › Accounts to pick one yourself.
                </p>
              )}
              {shown.map((c) => {
                const here = c.chat || c.workers
                // The chat's account stays clickable while the workers are elsewhere: it brings them back.
                // A model of your own running only the workers stays clickable too: it offers the chat as well.
                const idle = c.chat && !(c.provider === 'claude' && workersOn)
                return (
                  <button
                    key={c.id}
                    className={`account-option${idle ? ' current' : ''}${c.usable ? '' : ' unavailable'}`}
                    disabled={idle && c.provider !== 'custom' || !c.usable || working}
                    onClick={() => choose(c)}
                    data-test={c.cloudModel ? "account-cloud-model" : c.bundle ? `account-bundle-${c.provider}` : `account-option-${c.provider}`}
                    data-model={c.cloudModel}
                    title={
                      c.reason ??
                      (c.provider === 'openai'
                        ? c.chat ? 'The orchestrator and new workers run on this OpenAI account.' : 'Run the orchestrator and new workers on this OpenAI account.'
                        : c.chat && workersOn
                          ? `Bring this project's workers back to ${c.label}.`
                          : undefined)
                    }
                  >
                    <span className="account-option-name">
                      {here ? '✓ ' : ''}
                      {c.label}
                      {c.provider === 'custom' ? (
                        <span className="provider-badge provider-custom" title={c.badge === 'Local' ? 'Your own model, on this PC or your home network' : 'Your own model, at a web address you added'}>
                          {c.cloudModel ? 'Evani Cloud' : c.badge ?? 'Custom'}
                        </span>
                      ) : c.bundle ? (
                        <><span className={`provider-badge provider-${c.provider} account-bundle-count`} title={`All ${c.bundle.accounts} ${c.label} accounts, treated as one`}>{c.bundle.accounts} {c.bundle.accounts === 1 ? 'account' : 'accounts'}</span>{c.provider === 'openai' && <span className="muted small">Preview</span>}</>
                      ) : (
                        <><ProviderBadge provider={c.provider} tested={c.provider === 'claude' || c.tested} />{c.provider === 'openai' && <span className="muted small">Preview</span>}</>
                      )}
                      {c.chatOnly && <span className="untested-mark" title="This model can’t use tools, and Evani.App’s chat and agents need them, so it can’t be picked for a project.">Chat only</span>}
                    </span>
                    <span className="muted small">{c.reason ?? (c.detail || (c.provider === 'claude' ? STATUS['signed-in'] : ''))}</span>
                  </button>
                )
              })}
              <label className="checkbox account-pin-row" title="It starts on this account and stays while it has room. Inside your Claude bundle it still moves to the account with the most room once this one is nearly used up; an OpenAI project stays and waits for the reset.">
                <input type="checkbox" checked={!!project.accountPin} disabled={pinning} onChange={(e) => void pin(e.target.checked)} />
                <span>Keep this project on {keepLabel}</span>
              </label>
              {error && <div className="error-line">{error}</div>}
            </>
          ) : (
            <div className="account-confirm" data-test="account-move-confirm">
              <div className="account-menu-title">Move “{project.name}” to {target.label}</div>
              {target.status === 'signed-out' && (
                <div className="error-line">{target.label} isn't signed in. Sign it in under Settings › Accounts first.</div>
              )}
              {target.id !== current?.id && !chatOn && !project.chatAccount && (
                <div className="account-scope" role="radiogroup" aria-label="What moves" data-test="account-scope">
                  {(['both', 'orchestrator', 'workers'] as const).map((s) => (
                    <label key={s} className={`account-scope-option${scope === s ? ' current' : ''}`}>
                      <input type="radio" name="account-scope" checked={scope === s} disabled={working} onChange={() => setScope(s)} />
                      <span>{SCOPE_LABELS[s]}</span>
                    </label>
                  ))}
                </div>
              )}
              {scope === 'workers' ? (
                <>
                  <button className="primary" disabled={working || target.status === 'signed-out'} onClick={() => void whenFree()} data-test="account-move-workers">
                    Move workers to {target.label}
                  </button>
                  <p className="muted small">{WHEN_FREE_TEXT.workers(target.label, current?.label ?? 'its account')}</p>
                </>
              ) : (
                <>
                  {running && !chatOn && (
                    <>
                      <button className="primary" disabled={working || target.status === 'signed-out'} onClick={() => void whenFree()} data-test="account-move-when-free">
                        Move as soon as it’s free
                      </button>
                      <p className="muted small">{WHEN_FREE_TEXT[scope](target.label, current?.label ?? 'its account')}</p>
                    </>
                  )}
                  {(running || notSwitched) && (
                    <label className="checkbox account-force">
                      <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
                      <span>The orchestrator (or its agents) is working. Stop that work and switch now.</span>
                    </label>
                  )}
                  <button className={running ? '' : 'primary'} disabled={working || target.status === 'signed-out'} onClick={() => go('move')} data-test="account-move-now">
                    Move conversation to {target.label}
                  </button>
                  <p className="muted small">
                    {workersOn
                      ? `The conversation is copied to ${target.label} and continues there. Its workers stay on ${workersOn.label}.`
                      : scope === 'orchestrator'
                        ? `The conversation is copied to ${target.label} and continues there. Its workers stay on ${current?.label ?? 'their account'}.`
                        : `The conversation is copied to ${target.label} and continues there, workers included. New work uses ${target.label}'s limits.`}
                  </p>
                  <button disabled={working || target.status === 'signed-out'} onClick={() => go('handoff')}>
                    Start fresh on {target.label} with a summary
                  </button>
                  <p className="muted small">A new conversation, given a summary of where this one left off. This one stays readable in Transcript.</p>
                </>
              )}
              {shownError && <div className="error-line">{shownError}</div>}
              <div className="row end">
                <button className="text-button" onClick={() => setTarget(null)} disabled={working}>
                  Back
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// Failover's suggestion for this project (Settings > Accounts), above the chat.
export function AccountSuggestionBanner({ project, onStateChange }: { project: Project; onStateChange: (state: AppState) => void }) {
  const suggestion = useAccountSuggestion(project.id)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  if (!suggestion) return null
  const move = async (force: boolean) => {
    setWorking(true)
    setError('')
    try {
      await switchTo(project, suggestion.to, 'move', force, onStateChange)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setWorking(false)
    }
  }
  return (
    <div className="account-suggestion">
      <span className="account-suggestion-text">{suggestion.reason}</span>
      <button className="primary" disabled={working} onClick={() => move(false)}>
        Move to {suggestion.toLabel}
      </button>
      <button className="text-button" disabled={working} onClick={() => api.dismissAccountSuggestion(project.id)}>
        Not now
      </button>
      {error && (
        <div className="error-line account-suggestion-error">
          {error}{' '}
          {/Not switched/.test(error) && (
            <button className="text-button" onClick={() => move(true)}>
              Switch anyway
            </button>
          )}
        </div>
      )}
    </div>
  )
}
