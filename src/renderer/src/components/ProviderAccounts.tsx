// Settings › Accounts: OpenAI accounts next to the Claude ones, and
// the provider picker behind "Add account". An API key is typed only into the
// password field here; it goes to the main process, which checks it, saves it
// encrypted and sends back only its last four characters
// (src/main/providerAccounts.ts). "Sign in with ChatGPT" runs OpenAI's own
// Codex CLI: work handed to that account runs as a Codex agent on the ChatGPT
// plan (never ChatGPT's chat), and its card shows the plan's Codex usage limits.
// "Add a Claude account" offers the same two ways: an API key from the Claude Console (checked with Anthropic, saved
// encrypted: main/accounts.ts addClaudeKeyAccount) or "Sign in with Claude" (a Claude plan, in your browser).

import { useEffect, useState, type ReactNode } from 'react'
import { codexCreditsText, codexOwnerOnCredits, codexPercentText } from '../../../shared/codexUsage'
import { creditGuardLine } from '../../../shared/codexCreditGuard'
import {
  PROVIDERS,
  UNTESTED_PROVIDERS,
  CODEX_WORKER_FAMILY,
  accountUntested,
  codexModelOptionName,
  codexUsageNote,
  codexWorkerModels,
  providerMethodLabel,
  type AccountProvider,
  type CodexUsage,
  type OtherProvider,
  type ProviderAccountInfo,
  type ProviderOptions
} from '../../../shared/providers'
import { api, errorText } from '../util'
import { setProviderAccounts, useProviderLogin } from '../providerStore'
import { setAccounts } from '../accountStore'
import { CLAUDE_KEY_AUTO_NOTE, UNTESTED_CLAUDE_KEY } from '../../../shared/claudeKeys'
import Dictate from './Dictate'
import { LAST_KNOWN, signInAlerts } from '../../../shared/signInAlert'
import { SignInCard } from './SignInBar'

export function ProviderBadge({ provider, tested, untestedNote }: { provider: AccountProvider; tested?: boolean; untestedNote?: string }) {
  // untestedNote: "Untested" for one way of connecting (the Claude API key) where the provider itself is tried.
  const untested = tested ? undefined : (untestedNote ?? UNTESTED_PROVIDERS[provider])
  const badge = (
    <span className={`provider-badge provider-${provider}`} title={`${PROVIDERS[provider].label} account (${PROVIDERS[provider].company})`}>
      {PROVIDERS[provider].label}
    </span>
  )
  if (!untested) return badge
  return (
    <span className="provider-badges">
      {badge}
      <span className="untested-mark" title={untested}>
        Untested
      </span>
    </span>
  )
}

const STATUS: Record<ProviderAccountInfo['status'], { text: string; tone: string }> = {
  connected: { text: 'Connected', tone: 'good' },
  'bad-key': { text: 'Key not accepted', tone: 'bad' },
  unreachable: { text: 'Couldn’t check', tone: 'warn' },
  'signed-out': { text: 'Not signed in', tone: 'bad' },
  unknown: { text: 'Not checked yet', tone: '' },
  checking: { text: 'Checking…', tone: '' },
  'signing-in': { text: 'Signing in…', tone: 'warn' }
}

export function KeyField({ value, onChange, provider, autoFocus }: { value: string; onChange: (v: string) => void; provider: AccountProvider; autoFocus?: boolean }) {
  return (
    <input
      type="password"
      className="provider-key"
      data-test="provider-key"
      autoFocus={autoFocus}
      autoComplete="off"
      spellCheck={false}
      placeholder={`${PROVIDERS[provider].label} API key`}
      aria-label={`${PROVIDERS[provider].label} API key`}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  )
}

// A ChatGPT sign-in's Codex usage windows (5-hour, weekly), like a Claude account's meter.
function CodexMeter({ account }: { account: ProviderAccountInfo }) {
  const usage: CodexUsage | undefined = account.usage
  const note = codexUsageNote(account)
  return (
    <div className="codex-usage" data-test="codex-usage">
      {usage?.windows.length ? (
        <div className="account-meter">
          {usage.windows.map((w, i) => (
            <div key={`${w.label}-${i}`} className="usage-row" title={`${w.label}: ${Math.round(w.percent)}% used${w.resetsAt ? ` · resets ${new Date(w.resetsAt).toLocaleString()}` : ''}`}>
              <span>{w.label}</span>
              <div className="usage-bar">
                <div className={w.percent >= 95 ? 'usage-fill full' : w.percent >= 80 ? 'usage-fill high' : 'usage-fill'} style={{ width: `${Math.min(100, w.percent)}%` }} />
              </div>
              <span>{codexPercentText(w.percent)}</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="muted small">{note}</div>
      )}
      {usage?.windows.length ? (
        <div className="muted small">
          {usage.windows
            .filter((w) => w.resetsAt)
            .map((w) => `${w.label} resets ${new Date(w.resetsAt!).toLocaleString()}`)
            .join(' · ')}
          {usage.at ? ` · read ${new Date(usage.at).toLocaleTimeString()}` : ''}
        </div>
      ) : null}
      <div className="muted small" data-test="codex-credits">{codexCreditsText(usage)}</div>
      {usage?.stale && <div className="muted small">{note}</div>}
      {usage?.blocked && <div className={codexOwnerOnCredits(usage, Date.now()) ? 'muted small' : 'error-line'}>{usage.blocked}{codexOwnerOnCredits(usage, Date.now()) ? ' Reviews and pictures carry on on credits.' : ''}</div>}
      {usage?.creditGuard && (usage.credits || usage.creditGuard.stop) ? <CreditGuardEditor guard={usage.creditGuard} /> : null}
    </div>
  )
}

// Evani.App's own optional guards on OpenAI credits (TOOL-24, TOOL-44), the same for every OpenAI sign-in: the floor
// and the daily limit each have a switch and a figure in Settings › Usage & limits (DailyCreditLimitSettings.tsx).
// This only shows how they stand: nothing when both are off and nothing stops credits (the owner, 3 Dec 2026).
function CreditGuardEditor({ guard }: { guard: NonNullable<CodexUsage['creditGuard']> }) {
  const line = creditGuardLine(guard)
  if (!line && !guard.stop) return null
  return (
    <div className="credit-guard" data-test="credit-guard">
      {guard.stop && <div className="error-line" data-test="credit-guard-stop">{guard.stop}</div>}
      {line && <div className="muted small" data-test="credit-guard-daily">{line} (set in Usage &amp; limits).</div>}
    </div>
  )
}

export function ProviderAccountLoginBox({ accountId }: { accountId: string }) {
  const login = useProviderLogin(accountId)
  if (!login) return null
  const active = login.phase === 'starting' || login.phase === 'waiting'
  return (
    <div className={`account-login ${login.phase}`}>
      <div>{login.message}</div>
      {login.phase === 'waiting' && (
        <p className="muted small">
          The sign-in is in this account’s own window, so your other accounts aren’t touched.{' '}
          <button type="button" className="text-button" data-test="show-signin-window" onClick={() => void api.openAccountWeb(accountId).catch(() => {})}>
            Show its sign-in window
          </button>
        </p>
      )}
      {active && (
        <div className="row end">
          <button type="button" className="text-button" onClick={() => api.cancelProviderSignIn(accountId)}>
            Cancel sign-in
          </button>
        </div>
      )}
    </div>
  )
}

export function ProviderAccountRow({ account, children }: { account: ProviderAccountInfo; children?: ReactNode }) {
  const [renaming, setRenaming] = useState(false)
  const [name, setName] = useState(account.label)
  const [replacing, setReplacing] = useState(false)
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const status = STATUS[account.status] ?? STATUS.unknown

  const run = async (fn: () => Promise<ProviderAccountInfo[]>) => {
    setError('')
    setBusy(true)
    try {
      setProviderAccounts(await fn())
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
    await run(() => api.renameProviderAccount(account.id, name))
  }

  const how = providerMethodLabel(account)
  const codex = account.method === 'subscription'
  // Its known status says the sign-in or key is gone (shared/signInAlert.ts): said first, figures kept as "last known".
  const lost = signInAlerts([], [account])[0]
  const models = account.models ?? []
  const workerModels = codexWorkerModels(models)

  return (
    <div className="account-row" data-provider={account.provider}>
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
        <ProviderBadge provider={account.provider} tested={!accountUntested(account)} />
        <span className={`account-status ${status.tone}`}>{status.text}</span>
        <span className="spacer" />
        <span className="muted small">{how}</span>
      </div>
      {lost && <SignInCard alert={lost} />}
      <div className="muted small">
        {account.status === 'connected' || account.status === 'checking'
          ? `${codex ? `Workers you put on this account run as Codex agents${account.usage?.plan ? ` on your ${account.usage.plan} plan` : ''}` : 'Connected. Workers on OpenAI run through a ChatGPT sign-in for now, not an API key'}${account.checkedAt ? ` · checked ${new Date(account.checkedAt).toLocaleString()}` : ''}`
          : account.error || 'Not checked yet'}
      </div>
      {codex && lost && account.usage?.windows.length ? (
        <div data-test="signin-last-known">
          <div className="signin-last-known-label">{LAST_KNOWN}</div>
          <div className="signin-last-known">
            <CodexMeter account={account} />
          </div>
        </div>
      ) : (
        codex && <CodexMeter account={account} />
      )}
      {codex && models.length > 0 && (
        <div className="muted small" data-test="codex-models" title={`Workers run as Codex agents on any of these. ${CODEX_WORKER_FAMILY} is the default: it is made for coding-agent work.`}>
          {workerModels.length
            ? `Workers can use Codex ${workerModels.map(codexModelOptionName).join(', ')}`
            : 'This account offers no Codex models, so it can’t run workers.'}
        </div>
      )}
      {account.folder && (
        <div className="muted small ellipsis" title={account.folder}>
          Codex folder: <code>{account.folder}</code>
        </div>
      )}
      <ProviderAccountLoginBox accountId={account.id} />
      {children}
      {replacing && (
        <form
          className="account-add"
          onSubmit={async (e) => {
            e.preventDefault()
            if (await run(() => api.replaceProviderKey(account.id, key))) {
              setReplacing(false)
            }
            setKey('')
          }}
        >
          <KeyField value={key} onChange={setKey} provider={account.provider} autoFocus />
          <button type="button" onClick={() => (setReplacing(false), setKey(''))}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy || !key.trim()}>
            {busy ? 'Checking…' : 'Check and save'}
          </button>
        </form>
      )}
      {error && <div className="error-line">{error}</div>}
      <div className="row end">
        <button className="text-button" disabled={busy || account.status === 'checking' || account.status === 'signing-in'} onClick={() => run(() => api.checkProviderAccount(account.id))}>
          Check again
        </button>
        {account.method === 'api-key' ? (
          <button className="text-button" disabled={busy} onClick={() => setReplacing(true)}>
            Replace key
          </button>
        ) : (
          <button
            className="text-button"
            disabled={account.status === 'signing-in'}
            onClick={() => api.signInChatGPT(undefined, account.id).catch((e) => setError(errorText(e)))}
          >
            {account.status === 'connected' ? 'Sign in again' : 'Sign in'}
          </button>
        )}
        <button className="text-button" onClick={() => setRenaming(true)}>
          Rename
        </button>
        <button
          className="text-button"
          onClick={async () => {
            const what = account.method === 'api-key' ? 'Its saved key is deleted from this computer.' : 'Its Codex folder stays on disk.'
            if (!confirm(`Remove ${account.label} from Evani.App? ${what}`)) return
            await run(() => api.removeProviderAccount(account.id))
          }}
        >
          Remove
        </button>
      </div>
    </div>
  )
}

// ---- Add account: pick the provider, then how to connect ----

const CHOICES: { provider: AccountProvider; line: string }[] = [
  { provider: 'claude', line: 'Sign in with your Claude plan, or use an API key from the Claude Console. Projects run on Claude accounts.' },
  { provider: 'openai', line: 'Codex, OpenAI’s coding agent: sign in with your ChatGPT plan, or use an API key.' }
]

export function ProviderPicker({ onPick, onCancel }: { onPick: (p: AccountProvider) => void; onCancel: () => void }) {
  return (
    <div className="provider-picker" role="group" aria-label="Which kind of account">
      <div className="provider-picker-title">Which kind of account?</div>
      <div className="provider-choices">
        {CHOICES.map((c) => (
          <button key={c.provider} type="button" className={`provider-choice provider-choice-${c.provider}`} onClick={() => onPick(c.provider)}>
            <ProviderBadge provider={c.provider} />
            <span className="provider-choice-name">{PROVIDERS[c.provider].label}</span>
            <span className="muted small">{c.line}</span>
          </button>
        ))}
      </div>
      <div className="row end">
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  )
}

// onClaudeSignIn: "Sign in with Claude" (the Claude sign-in in your browser, Settings › Accounts' own flow).
export function AddProviderAccount({ provider, onDone, onCancel, onClaudeSignIn }: { provider: AccountProvider; onDone: () => void; onCancel: () => void; onClaudeSignIn?: (label: string | undefined) => Promise<void> }) {
  const meta = PROVIDERS[provider]
  const claude = provider === 'claude'
  const [options, setOptions] = useState<ProviderOptions | null>(null)
  const [loginId, setLoginId] = useState<string | null>(null)
  const login = useProviderLogin(loginId)
  const signingIn = login?.phase === 'starting' || login?.phase === 'waiting'
  const [method, setMethod] = useState<'api-key' | 'subscription'>('api-key')
  const [label, setLabel] = useState('')
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    api.providerOptions().then(setOptions).catch(() => {})
  }, [provider])
  useEffect(() => {
    if (login?.phase === 'done') onDone()
  }, [login?.phase, onDone])

  // The Claude sign-in is always offered (Claude Code signs in itself); its key is offered when keys can be saved here.
  const opts = claude ? (options?.claude ? { apiKey: options.claude.apiKey, subscription: { available: true } } : options ? { apiKey: { available: false, reason: 'This copy of Evani.App can’t save Claude keys yet.' }, subscription: { available: true } } : undefined) : options?.openai
  const sub = claude ? { available: true, reason: undefined } : opts?.subscription
  const subName = claude ? 'Sign in with Claude' : 'Sign in with ChatGPT'

  const submit = async () => {
    setError('')
    setBusy(true)
    try {
      if (method === 'api-key' && claude) {
        setAccounts(await api.addClaudeKeyAccount(label.trim() || undefined, key))
        setKey('')
        onDone()
      } else if (claude) {
        await onClaudeSignIn?.(label.trim() || undefined)
        onDone()
      } else if (method === 'api-key') {
        setProviderAccounts(await api.addProviderKey(provider, label.trim() || undefined, key))
        setKey('')
        onDone()
      } else {
        const started = await api.signInChatGPT(label.trim() || undefined)
        setLoginId(started.accountId)
      }
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="provider-add"
      data-provider={provider}
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <div className="provider-add-head">
        <ProviderBadge provider={provider} untestedNote={claude && method === 'api-key' ? UNTESTED_CLAUDE_KEY : undefined} />
        <b>Add {provider === 'openai' ? 'an' : 'a'} {meta.label} account</b>
      </div>
      <div className="account-mode provider-methods" role="radiogroup" aria-label="How to connect">
        <label className={`account-mode-option${method === 'api-key' ? ' on' : ''}`}>
          <input type="radio" name="provider-method" checked={method === 'api-key'} onChange={() => setMethod('api-key')} />
          <span>
            <b>API key</b>
            <span className="muted small">
              Paste a key from{' '}
              <a href={meta.keysUrl} target="_blank" rel="noreferrer">
                {meta.keysUrl!.replace(/^https:\/\//, '')}
              </a>
              {claude ? ' (Settings › API keys)' : ''}. It's checked with {meta.company}, then saved encrypted on this computer.
              {claude ? ` ${CLAUDE_KEY_AUTO_NOTE.replace(/^Costs/, 'It costs')}` : ''}
            </span>
          </span>
        </label>
        <label className={`account-mode-option${method === 'subscription' ? ' on' : ''}${sub && !sub.available ? ' off' : ''}`}>
          <input type="radio" name="provider-method" disabled={!sub?.available} checked={method === 'subscription'} onChange={() => setMethod('subscription')} />
          <span>
            <b>{subName}</b>
            <span className="muted small">
              {claude
                ? 'Opens your browser to sign in with your Claude plan (Pro or Max). Its usage counts against that plan’s limits.'
                : sub?.available
                ? 'Opens your browser to sign in with your ChatGPT plan. Work then runs as Codex agents on that plan, through OpenAI’s Codex.'
                : (sub?.reason ?? 'Checking…')}
            </span>
          </span>
        </label>
      </div>
      <div className="account-add">
        <Dictate>
          <input placeholder={`Name (optional, e.g. ${meta.label} work)`} aria-label="Account name" value={label} onChange={(e) => setLabel(e.target.value)} />
        </Dictate>
      </div>
      {method === 'api-key' && (
        <div className="account-add">
          <KeyField value={key} onChange={setKey} provider={provider} autoFocus />
        </div>
      )}
      {opts && !opts.apiKey.available && method === 'api-key' && <div className="muted small">{opts.apiKey.reason}</div>}
      {error && <div className="error-line">{error}</div>}
      {loginId && <ProviderAccountLoginBox accountId={loginId} />}
      <div className="row end">
        <button type="button" onClick={() => {
          if (loginId && signingIn) void api.cancelProviderSignIn(loginId)
          onCancel()
        }}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={busy || signingIn || (method === 'api-key' ? !key.trim() || (opts ? !opts.apiKey.available : false) : !sub?.available)}>
          {busy ? 'Checking…' : method === 'api-key' ? 'Check and add' : subName}
        </button>
      </div>
    </form>
  )
}
