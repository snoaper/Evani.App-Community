// Settings > Accounts: the Claude accounts Evani.App uses. Account 1 is your
// normal Claude Code login; "Add account" signs another one in, in your
// browser, into a Claude Code config folder of its own. Each account shows
// its email and plan, whether it's signed in, and its own usage meter.
// Failover (off by default) suggests or makes moves to another account when
// one runs low. "Assigning accounts": Manual (you choose; the default) or
// Automatic (src/shared/accountPolicy.ts, src/main/accountAuto.ts), and
// "Keep <project> on <account>" for the project on screen.
// OpenAI accounts are listed here too (ProviderAccounts.tsx), each with
// a provider label; "Add account" asks which kind first. A Claude account can also use
// an API key (KeyAccountRow): pay per use, no plan bars, only used when you choose it.

import { useEffect, useState, type ReactNode } from 'react'
import type { AccountInfo, AccountUsage, AppState, FailoverSettings, Settings, UsageLimit } from '../../../shared/types'
import { api, errorText } from '../util'
import { useAccountLogin, setAccounts } from '../accountStore'
import { More, SettingGroup, SettingRow, Toggle, controlId } from './SettingRow'
import { accountModeOf, type AccountMode } from '../../../shared/accountPolicy'
import { activateReset, canUseReset, RESET_PAGE_URL, resetLine, useResetLabel } from '../../../shared/usageReset'
import '../accounts.css'
import Dictate from './Dictate'
import { AddProviderAccount, KeyField, ProviderAccountRow, ProviderBadge, ProviderPicker } from './ProviderAccounts'
import { setProviderAccounts } from '../providerStore'
import type { AccountProvider } from '../../../shared/providers'
import { CLAUDE_KEY_AUTO_NOTE, CLAUDE_KEY_USAGE_NOTE, UNTESTED_CLAUDE_KEY, isClaudeKeyAccount } from '../../../shared/claudeKeys'
import { useAiAccounts } from '../aiAccountStore'
import { LAST_KNOWN, signInAlerts, signInCheckingText, signInWords } from '../../../shared/signInAlert'
import { SignInCard } from './SignInBar'
import { modelLimitNote, usageRowKey, usageRowLabel, usageRows } from '../../../shared/usageRows'
import { BUNDLE_RUN_OUT_DESCRIPTION, BUNDLE_RUN_OUT_LABEL, bundleRunOutOn, bundleRunOutWhen } from '../../../shared/bundleRunOut'

const USAGE_REFRESH_MS = 2 * 60 * 1000
const DEFAULT_FAILOVER: FailoverSettings = { mode: 'off', sessionPercent: 90 }

const STATUS: Record<AccountInfo['status'], { text: string; tone: string }> = {
  'signed-in': { text: 'Signed in', tone: 'good' },
  'signed-out': { text: 'Not signed in', tone: 'bad' },
  checking: { text: 'Checking…', tone: '' },
  'signing-in': { text: 'Signing in…', tone: 'warn' },
  unknown: { text: 'Status unknown', tone: '' }
}

function Meter({ limits, error }: { limits: UsageLimit[] | null | undefined; error?: string }) {
  if (!limits?.length) return <div className="muted small">{error || 'No usage reading yet'}</div>
  // The session, each model's own rows (Fable's 5-hour, a model's week), then the week (shared/usageRows.ts).
  const shown = usageRows(limits).filter((l) => !l.uncapped)
  return (
    <div className="account-meter">
      {shown.map((l) => (
        <div key={usageRowKey(l)} className="usage-row" title={`${usageRowLabel(l)}: ${l.percent}% used${modelLimitNote(l) ? ` (${modelLimitNote(l)})` : ''} · resets ${new Date(l.resetsAt).toLocaleString()}`}>
          <span>{usageRowLabel(l)}</span>
          <div className="usage-bar">
            <div className={l.percent >= 95 ? 'usage-fill full' : l.percent >= 80 ? 'usage-fill high' : 'usage-fill'} style={{ width: `${Math.min(100, l.percent)}%` }} />
          </div>
          <span>{Math.round(l.percent)}%</span>
        </div>
      ))}
    </div>
  )
}

// The account's one-off usage reset (shared/usageReset.ts). Shown only from
// what the usage meter already read; "Use reset on <account> →" needs a click
// and then only opens the usage page on claude.ai, in a window signed in as that
// account (main/usageResetWindow.ts). "Open in my browser instead" is the old way.
function ResetLine({ account, usage }: { account: AccountInfo; usage: AccountUsage | undefined }) {
  if (account.status !== 'signed-in') return null
  const status = usage?.reset
  return (
    <div className={`account-reset${status?.state === 'available' ? ' available' : ''}`}>
      <span className={status?.state === 'available' ? 'pill reset-pill' : 'muted small'}>{resetLine(status)}</span>
      {canUseReset(status) && (
        <>
          <button
            className="text-button"
            data-test="use-reset"
            title="Opens your claude.ai usage page in a window signed in as this account. You use the reset yourself there."
            onClick={() => activateReset({ id: account.id }, { open: (id) => api.openAccountReset(id).catch(() => {}) })}
          >
            {useResetLabel(account)}
          </button>
          <button
            className="text-button muted small"
            data-test="use-reset-browser"
            title="Opens the usage page in your normal browser, which may be signed in as another account"
            onClick={() => api.browserOpenExternal(RESET_PAGE_URL)}
          >
            Open in my browser instead
          </button>
        </>
      )}
      {!status && (
        <button
          className="text-button muted small"
          data-test="check-reset"
          title="Opens the usage page in your normal browser, where you can see whether this account has a reset"
          onClick={() => api.browserOpenExternal(RESET_PAGE_URL)}
        >
          Check on claude.ai
        </button>
      )}
    </div>
  )
}

export function ClaudeAccountLoginBox({ accountId }: { accountId: string }) {
  const login = useAccountLogin(accountId)
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  if (!login) return null
  const active = login.phase === 'starting' || login.phase === 'waiting'
  return (
    <div className={`account-login ${login.phase}`}>
      <div>{login.message}</div>
      {login.phase === 'waiting' && (
        <>
          <p className="muted small">
            The sign-in is in this account’s own window, so your other accounts aren’t touched. Evani.App picks it up by
            itself; if it asks for a code, paste it here.{' '}
            <button type="button" className="text-button" data-test="show-signin-window" onClick={() => void api.openAccountWeb(accountId).catch(() => {})}>
              Show its sign-in window
            </button>
          </p>
          <form
            className="row"
            onSubmit={async (e) => {
              e.preventDefault()
              setError('')
              try {
                await api.sendAccountLoginCode(accountId, code)
                setCode('')
              } catch (err) {
                setError(errorText(err))
              }
            }}
          >
            <Dictate>
              <input className="account-code" placeholder="Code from the sign-in page" value={code} onChange={(e) => setCode(e.target.value)} />
            </Dictate>
            <button type="submit" disabled={!code.trim()}>
              Submit code
            </button>
          </form>
        </>
      )}
      {error && <div className="error-line">{error}</div>}
      {active && (
        <div className="row end">
          <button className="text-button" onClick={() => api.cancelAccountLogin(accountId)}>
            Cancel sign-in
          </button>
        </div>
      )}
    </div>
  )
}

const KEY_STATUS: Record<string, { text: string; tone: string }> = {
  'signed-in': { text: 'Connected', tone: 'good' },
  'signed-out': { text: 'Key not accepted', tone: 'bad' },
  checking: { text: 'Checking…', tone: '' },
  unknown: { text: 'Not checked yet', tone: '' }
}

// A Claude account that uses an API key: like an OpenAI key account's row (ProviderAccountRow), no plan bars.
function KeyAccountRow({ account }: { account: AccountInfo }) {
  const [renaming, setRenaming] = useState(false)
  const [name, setName] = useState(account.label)
  const [replacing, setReplacing] = useState(false)
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const status = KEY_STATUS[account.status] ?? KEY_STATUS.unknown
  const tested = account.keyState === 'connected' && !!account.keyCheckedAt

  const run = async (fn: () => Promise<AccountInfo[]>) => {
    setError('')
    setBusy(true)
    try {
      setAccounts(await fn())
      return true
    } catch (e) {
      setError(errorText(e))
      return false
    } finally {
      setBusy(false)
    }
  }
  const rename = async () => {
    setRenaming(false)
    if (!name.trim() || name.trim() === account.label) return
    await run(() => api.renameAccount(account.id, name))
  }

  return (
    <div className="account-row" data-test="claude-key-account" data-provider="claude">
      <div className="account-head">
        {renaming ? (
          <Dictate>
            <input
              autoFocus
              className="account-rename"
              value={name}
              onChange={(e) => setName(e.target.value)}
              onBlur={rename}
              onKeyDown={(e) => {
                if (e.key === 'Enter') rename()
                if (e.key === 'Escape') setRenaming(false)
              }}
            />
          </Dictate>
        ) : (
          <strong className="account-name" title="Double-click to rename" onDoubleClick={() => setRenaming(true)}>
            {account.label}
          </strong>
        )}
        <ProviderBadge provider="claude" tested={tested} untestedNote={UNTESTED_CLAUDE_KEY} />
        <span className={`account-status ${status.tone}`}>{status.text}</span>
        <span className="spacer" />
        <span className="muted small">API key{account.keyHint ? ` ending ${account.keyHint}` : ''}</span>
      </div>
      <div className="muted small" data-test="claude-key-usage">
        {account.status === 'signed-out' ? account.error || 'Anthropic didn’t accept this key.' : CLAUDE_KEY_USAGE_NOTE}
        {account.keyCheckedAt ? ` · checked ${new Date(account.keyCheckedAt).toLocaleString()}` : ''}
      </div>
      <div className="muted small">
        {CLAUDE_KEY_AUTO_NOTE} {account.projects} project{account.projects === 1 ? '' : 's'} on it.
      </div>
      {account.status !== 'signed-out' && account.error && <div className="muted small">{account.error}</div>}
      {replacing && (
        <form
          className="account-add"
          onSubmit={async (e) => {
            e.preventDefault()
            if (await run(() => api.replaceClaudeKey(account.id, key))) setReplacing(false)
            setKey('')
          }}
        >
          <KeyField value={key} onChange={setKey} provider="claude" autoFocus />
          <button type="button" onClick={() => (setReplacing(false), setKey(''))}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy || !key.trim()}>
            {busy ? 'Checking…' : 'Check and save'}
          </button>
        </form>
      )}
      {error && <div className="error-line">{error}</div>}
      {note && <div className="muted small">{note}</div>}
      <div className="row end">
        <button className="text-button" disabled={busy || account.status === 'checking'} onClick={() => run(() => api.checkClaudeAccount(account.id))}>
          Check again
        </button>
        <button className="text-button" disabled={busy} onClick={() => setReplacing(true)}>
          Replace key
        </button>
        <button className="text-button" onClick={() => setRenaming(true)}>
          Rename
        </button>
        <button
          className="text-button"
          onClick={async () => {
            if (!confirm(`Remove ${account.label} from Evani.App? Its saved key is deleted from this computer. Its folder (transcripts) stays on disk.`)) return
            try {
              const r = await api.removeAccount(account.id)
              setAccounts(r.accounts)
              setNote(`Removed. Its folder is still at ${r.folder}.`)
            } catch (e) {
              setError(errorText(e))
            }
          }}
        >
          Remove
        </button>
      </div>
    </div>
  )
}

function AccountRow({ account, usage, children }: { account: AccountInfo; usage: AccountUsage | undefined; children?: ReactNode }) {
  const [renaming, setRenaming] = useState(false)
  const [name, setName] = useState(account.label)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  // Sign-in gone (shared/signInAlert.ts): said first and loudly, with its own button; the figures stay, greyed, as "last known".
  const lost = signInAlerts([account])[0]
  const status = lost ? { text: signInWords(lost.kind).replace(/^./, (c) => c.toUpperCase()), tone: 'bad' } : account.signIn ? { text: 'Checking sign-in…', tone: 'warn' } : STATUS[account.status]

  const rename = async () => {
    setRenaming(false)
    if (!name.trim() || name.trim() === account.label) return
    try {
      setAccounts(await api.renameAccount(account.id, name))
    } catch (e) {
      setError(errorText(e))
    }
  }

  return (
    <div className="account-row">
      <div className="account-head">
        {renaming ? (
          <Dictate>
            <input
              autoFocus
              className="account-rename"
              value={name}
              onChange={(e) => setName(e.target.value)}
              onBlur={rename}
              onKeyDown={(e) => {
                if (e.key === 'Enter') rename()
                if (e.key === 'Escape') setRenaming(false)
              }}
            />
          </Dictate>
        ) : (
          <strong className="account-name" title="Double-click to rename" onDoubleClick={() => setRenaming(true)}>
            {account.label}
          </strong>
        )}
        <ProviderBadge provider="claude" />
        {account.isDefault && <span className="pill">default</span>}
        <span className={`account-status ${status.tone}`}>{status.text}</span>
        <span className="spacer" />
        <span className="muted small">
          {account.projects} project{account.projects === 1 ? '' : 's'}
        </span>
      </div>
      {lost && <SignInCard alert={lost} />}
      {!lost && account.signIn && <div className="signin-checking" data-test="signin-checking">{signInCheckingText(account.signIn)}</div>}
      <div className="muted small">
        {[account.email, account.plan && `${account.plan} plan`, account.org].filter(Boolean).join(' · ') ||
          (lost ? '' : account.status === 'signed-in' ? 'Signed in' : 'Not signed in yet')}
      </div>
      <div className="muted small ellipsis" title={account.configDir}>
        Claude Code folder: <code>{account.configDir}</code>
      </div>
      {lost && usage?.limits?.length ? (
        <div data-test="signin-last-known">
          <div className="signin-last-known-label">{LAST_KNOWN}{usage.checkedAt ? ` · read ${new Date(usage.checkedAt).toLocaleString()}` : ''}</div>
          <div className="signin-last-known">
            <Meter limits={usage.limits} />
          </div>
        </div>
      ) : (
        <Meter limits={usage?.limits} error={lost ? 'No usage figures were read before the sign-in went' : account.status === 'signed-out' ? 'Not signed in' : usage?.error} />
      )}
      <ResetLine account={account} usage={usage} />
      <ClaudeAccountLoginBox accountId={account.id} />
      {children}
      {error && <div className="error-line">{error}</div>}
      {note && <div className="muted small">{note}</div>}
      <div className="row end">
        <button className="text-button" onClick={() => setRenaming(true)}>
          Rename
        </button>
        <button type="button" className="text-button" data-test="reconnect-claude-account" disabled={account.status === 'signing-in'} onClick={() => api.signInAccount(account.id).catch((e) => setError(errorText(e)))} title={`Open Claude sign-in for ${account.label}; keep this account and its conversations`}>
          {account.status === 'signed-in' ? 'Reconnect Claude' : 'Sign in to Claude'}
        </button>
        {account.isDefault ? (
          <span className="muted small">This is the Claude Code login shared on this computer.</span>
        ) : (
          <>
            <button
              className="text-button"
              onClick={async () => {
                if (!confirm(`Remove ${account.label} from Evani.App? Its folder (login and transcripts) stays on disk.`)) return
                try {
                  const r = await api.removeAccount(account.id)
                  setAccounts(r.accounts)
                  setNote(`Removed. Its folder is still at ${r.folder}.`)
                } catch (e) {
                  setError(errorText(e))
                }
              }}
            >
              Remove
            </button>
          </>
        )}
      </div>
    </div>
  )
}

interface PanelProps {
  settings: Settings
  onChange: (state: AppState) => void
  project?: { id: string; name: string; accountId?: string; accountPin?: string; chatAccount?: string } // the project on screen
  // Which cards to show (Settings puts "When an account runs low" under Usage & limits); leave out for all.
  parts?: AccountsPart[]
}

export type AccountsPart = 'accounts' | 'assign' | 'failover'

// "Continue until usage runs out (all jobs)" (shared/bundleRunOut.ts), next to the bundle's usage: on (and until when) or
// off. Only the owner's own click on the bundle card turns it on; here it can only be turned off.
function BundleRunOutRow({ settings, onChange }: { settings: Settings; onChange: (state: AppState) => void }) {
  const [error, setError] = useState('')
  const policy = settings.bundleRunOut
  const on = bundleRunOutOn(policy, Date.now())
  const off = async () => {
    setError('')
    try { onChange(await api.setSettings({ bundleRunOut: null } as unknown as Partial<Settings>)) } catch (e) { setError(errorText(e)) }
  }
  return (
    <SettingRow
      id="bundleRunOut"
      label={BUNDLE_RUN_OUT_LABEL}
      description={on
        ? `On until ${bundleRunOutWhen(policy.until)}, when your bundle's weekly usage resets. ${BUNDLE_RUN_OUT_DESCRIPTION} Turn it off to be asked again when your bundle runs low.`
        : 'Off: when your Claude bundle runs low, you are asked what to do. Picking this answer there turns it on for every job until the weekly usage resets.'}
    >
      <span className="bundle-run-out" data-test="bundle-run-out" data-on={on ? 'yes' : 'no'}>
        <Toggle id="bundleRunOut" checked={on} disabled={!on} title={on ? 'Turn it off' : 'Turned on from the bundle card'} onChange={(next) => { if (!next) void off() }} />
      </span>
      {error && <div className="error-line">{error}</div>}
    </SettingRow>
  )
}

export default function AccountsPanel({ settings, onChange, project, parts }: PanelProps) {
  const has = (p: AccountsPart) => !parts || parts.includes(p)
  const allAccounts = useAiAccounts()
  const accounts = allAccounts.flatMap((a) => a.provider === 'claude' ? [a.account] : [])
  const [usage, setUsage] = useState<AccountUsage[]>([])
  // "Add account": which kind first (the picker), then its own form.
  const [adding, setAdding] = useState<null | 'pick' | AccountProvider>(null)
  const [error, setError] = useState('')
  const failover = { ...DEFAULT_FAILOVER, ...settings.failover }
  const mode = accountModeOf(settings)
  const projectOn = project ? (allAccounts.find((a) => a.id === (project.chatAccount || project.accountId)) ?? allAccounts.find((a) => a.provider === 'claude' && a.account.isDefault)) : undefined

  useEffect(() => {
    api.refreshAccounts().then(setAccounts).catch(() => {})
    const load = (fresh = false) => {
      api.getAccountsUsage(fresh).then(setUsage).catch(() => {})
      // ChatGPT sign-ins' Codex usage (read again only when stale; no quota used).
      api.refreshProviderUsage().then(setProviderAccounts).catch(() => {})
    }
    load(true) // Settings just opened: also read the usage reset status now
    const timer = setInterval(() => load(), USAGE_REFRESH_MS)
    // The usage page window was left or closed (main/accounts.ts): the reset may have been used.
    const off = api.onAccounts(() => load())
    return () => {
      clearInterval(timer)
      off?.()
    }
  }, [accounts.length])

  // "Sign in with Claude" in the add form: the browser sign-in (its progress shows on the new account's row).
  const signInNew = async (name: string | undefined) => {
    await api.addAccount(name)
    setAccounts(await api.listAccounts())
  }

  const setFailover = async (changes: Partial<FailoverSettings>) => {
    onChange(await api.setSettings({ failover: { ...failover, ...changes } }))
  }

  const setMode = async (next: AccountMode) => {
    setError('')
    try {
      onChange(await api.setAccountMode(next))
    } catch (e) {
      setError(errorText(e))
    }
  }

  const setPin = async (pinned: boolean) => {
    if (!project) return
    setError('')
    try {
      onChange(await api.pinProjectAccount(project.id, pinned))
    } catch (e) {
      setError(errorText(e))
    }
  }

  return (
    <div className="accounts-panel">
      {has('accounts') && (
      <SettingGroup
        title="AI accounts"
        settingId="accounts"
        plain
        hint={
          <>
            Pick a Claude or OpenAI account in the chat header. OpenAI chat and workers run through Codex with a ChatGPT sign-in.
            API keys are kept encrypted. An OpenAI key supports direct model calls, but cannot run Codex workers. A Claude key runs
            Claude Code and is paid per use, so Evani.App only uses it when you choose it.{' '}
            <More>
              Account 1 is your normal Claude Code login. An added account signs in to its own Claude Code folder, so the two logins never
              mix. It gets Account 1's CLAUDE.md, settings, agents, skills, commands, plugins and MCP servers (copied or linked into its
              folder, never the login).
            </More>
          </>
        }
      >
        {allAccounts.map((a) => a.provider === 'claude'
          ? isClaudeKeyAccount(a.account)
            ? <KeyAccountRow key={`claude:${a.id}`} account={a.account} />
            : <AccountRow key={`claude:${a.id}`} account={a.account} usage={usage.find((u) => u.accountId === a.id)} />
          : <ProviderAccountRow key={`openai:${a.id}`} account={a.account} />)}
        <BundleRunOutRow settings={settings} onChange={onChange} />
        <p className="muted small">Set each account's starting model and effort in <button type="button" className="text-button" onClick={() => window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: { tab: 'models', setting: 'modelList' } }))}>AI &amp; replies › Starting model</button>.</p>

        {adding === 'pick' ? (
          <ProviderPicker onPick={(p) => setAdding(p)} onCancel={() => setAdding(null)} />
        ) : adding === 'openai' || adding === 'claude' ? (
          <AddProviderAccount provider={adding} onDone={() => setAdding(null)} onCancel={() => setAdding(null)} onClaudeSignIn={signInNew} />
        ) : (
          <div className="row">
            <button className="primary" onClick={() => setAdding('pick')}>
              Add account
            </button>
            <span className="muted small">A Claude or OpenAI account.</span>
          </div>
        )}
        {error && <div className="error-line">{error}</div>}
      </SettingGroup>
      )}

      {has('assign') && (
      <SettingGroup title="Which account a project uses" settingId="accountMode">
        <SettingRow
          id="accountMode"
          stack
          labelFor={false}
          more="Automatic treats your Claude accounts as one bundle and your OpenAI accounts as another. When an account is needed, it prefers one with enough room whose weekly allowance resets soonest. As its five-hour or weekly usage approaches the limit, work moves to the next available account in that bundle at a safe point. In the day and a half before an account's week resets, workers keep using it up to your pause percentage, so its allowance isn't left unused. Resuming an orchestrator or worker checks its saved account first: if it still has enough room, its account and conversation stay together. If the whole bundle is unavailable, Evani asks before using another bundle or spending available cloud credits. Without approval or available usage, it pauses safely at your configured percentage and keeps the work saved."
        >
          <div className="account-mode" role="radiogroup" aria-label="How projects get an account">
            <label className={`account-mode-option${mode === 'manual' ? ' on' : ''}`}>
              <input type="radio" name="account-mode" checked={mode === 'manual'} onChange={() => void setMode('manual')} />
              <span>
                <b>Manual</b>
                <span className="muted small">You choose each project's account in the chat header. Nothing moves by itself.</span>
              </span>
            </label>
            <label className={`account-mode-option${mode === 'automatic' ? ' on' : ''}`}>
              <input type="radio" name="account-mode" checked={mode === 'automatic'} onChange={() => void setMode('automatic')} />
              <span>
                <b>Automatic</b>
                <span className="muted small">Accounts of one provider work as one: a project uses up one account, then moves between turns to another of the same provider.</span>
              </span>
            </label>
          </div>
        </SettingRow>
        {project ? (
          <SettingRow
            id="accountPin"
            label={`Keep ${project.name} on ${projectOn?.label ?? 'Account 1'}`}
            description={allAccounts.length > 1 ? 'Evani.App never moves it by itself. If that account runs out, it waits for the reset.' : 'Add a second account first: with one account there is nowhere to move it.'}
          >
            <Toggle id="accountPin" checked={!!project.accountPin} disabled={allAccounts.length < 2} onChange={(on) => void setPin(on)} />
          </SettingRow>
        ) : (
          <SettingRow id="accountPin" labelFor={false} />
        )}
        {!has('accounts') && error && <div className="error-line">{error}</div>}
      </SettingGroup>
      )}

      {has('failover') && (
      <SettingGroup
        title="When an account runs low"
        hint={mode === 'automatic' ? 'Automatic already moves projects off an account that runs low, so this waits until you switch back to Manual.' : undefined}
      >
        <SettingRow
          id="failover"
          more="When a project's account passes a share of its 5-hour session limit, or is refused for hitting a limit, move the project's new work to another signed-in account (its conversation moves with it). Shown as a notice in the chat."
        >
          <select id={controlId('failover')} disabled={mode === 'automatic'} value={failover.mode} onChange={(e) => setFailover({ mode: e.target.value as FailoverSettings['mode'] })}>
            <option value="off">Off</option>
            <option value="suggest">Suggest a move</option>
            <option value="auto">Move automatically when idle</option>
          </select>
        </SettingRow>
        <SettingRow
          id="failoverAt"
          label="Move at"
          description="The share of the 5-hour session limit that counts as running low."
         
        >
          <input
            id={controlId('failoverAt')}
            disabled={mode === 'automatic'}
            type="number"
            min={50}
            max={100}
            value={failover.sessionPercent}
            onChange={(e) => {
              const v = Math.min(100, Math.max(50, Number(e.target.value) || 90))
              setFailover({ sessionPercent: v })
            }}
          />
          <span className="set-unit">% of the session limit</span>
        </SettingRow>
      </SettingGroup>
      )}
    </div>
  )
}
