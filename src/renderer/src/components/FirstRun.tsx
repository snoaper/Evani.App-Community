// First-time setup (src/shared/firstRun.ts has the steps; src/main/firstRun.ts does the
// work): one full-window screen over the app on a brand-new Evani.App, in the account
// gate's look (accountGate.css) plus firstRun.css. Steps: the look (light, dark or Sticker Shop,
// applied at once), update, Evani account, projects folder, AI accounts, their programs; then the
// main window opens with the short tour. The AI step's words are shared/aiReady.ts's: Claude runs
// the chat that plans the work, ChatGPT runs agents alongside it.
//
// Like the account gate it never closes or stops anything: the app stays mounted
// behind it (inert, App.tsx). It is role="dialog", so the native views hide behind it.

import { useEffect, useRef, useState } from 'react'
import '../cliPath.css'
import ModelConnectionForm from './ModelConnectionForm'
import {
  FIRST_RUN_STEPS,
  STEP_TITLE,
  TOOL_NAME,
  aiCanContinue,
  coversApp,
  stepIndex,
  type AiProvider,
  type FirstRunView,
  type ToolStatus,
  type UpdateProgress
} from '../../../shared/firstRun'
import { AI_PROVIDER_LINE, aiStepNote } from '../../../shared/aiReady'
import { setTheme } from '../theme'
import LookPicker from './LookPicker'
import { setFirstRun, refreshFirstRun, useFirstRun } from '../firstRunStore'
import { activeTour, startTour, useActiveTour } from '../tourStore'
import { api, errorText } from '../util'
import EvaniWordmark from './EvaniWordmark'
import GoogleRow, { useGoogle } from './GoogleSetup'
import '../accountGate.css'
import '../firstRun.css'

type Note = { text: string; bad?: boolean } | null

export default function FirstRun() {
  const v = useFirstRun()
  const s = v?.state ?? null
  useTutorial(v)
  if (!v || !s || !coversApp(s)) return null
  const at = s.at as Exclude<typeof s.at, 'done' | 'tutorial'>
  return (
    <div className="account-gate first-run" role="dialog" aria-modal="true" aria-labelledby="fr-title" data-test="first-run" data-step={at}>
      {/* The card and its wordmark stay (the letters drop in once); each step fades in inside it. */}
      <div className={`ag-card fr-card${at === 'look' ? ' fr-wide' : ''}`}>
        <EvaniWordmark className="ag-mark fr-mark" />
        <Steps at={at} />
        <div className="fr-body" key={at}>
          {at === 'look' && <LookStep />}
          {at === 'update' && <UpdateStep view={v} />}
          {at === 'evani' && <EvaniStep view={v} />}
          {at === 'projects' && <ProjectsStep view={v} />}
          {at === 'ai' && <AiStep view={v} />}
          {at === 'tools' && <ToolsStep view={v} />}
        </div>
      </div>
    </div>
  )
}

function Steps({ at }: { at: (typeof FIRST_RUN_STEPS)[number] }) {
  const i = stepIndex(at)
  return (
    <div className="fr-steps" aria-label={`Step ${i + 1} of ${FIRST_RUN_STEPS.length}: ${STEP_TITLE[at]}`} data-test="fr-steps">
      <span className="fr-dots" aria-hidden="true">
        {FIRST_RUN_STEPS.map((x, n) => (
          <i key={x} className={n === i ? 'now' : n < i ? 'past' : ''} />
        ))}
      </span>
      <span>
        Step {i + 1} of {FIRST_RUN_STEPS.length} · {STEP_TITLE[at]}
      </span>
    </div>
  )
}

const after = (p: Promise<FirstRunView>) => p.then(setFirstRun)

// ---- 1. The look ----

// Three big pictures; a click applies one at once (and saves it). Following Windows is the small
// second choice; Skip keeps whatever is showing now.
function LookStep() {
  const [picked, setPicked] = useState<'look' | 'system' | null>(null)
  const go = () => void after(api.firstRunAdvance('look')).catch(() => {})
  return (
    <>
      <h1 id="fr-title" className="ag-title">
        Which look do you like?
      </h1>
      <p className="ag-lead">Pick one and it changes straight away. Switch any time from the top bar.</p>
      <LookPicker big marked={picked === 'look'} onPick={() => setPicked('look')} />
      <div className="ag-actions fr-foot-actions">
        <button className="ag-btn primary" onClick={go} data-test="fr-look-continue" autoFocus>
          {picked ? 'Continue' : 'Skip'}
        </button>
        <button
          className="fr-link"
          aria-pressed={picked === 'system'}
          onClick={() => {
            void setTheme('system')
            setPicked('system')
          }}
          data-test="fr-look-system"
        >
          {picked === 'system' ? 'Following Windows ✓' : 'Follow Windows instead'}
        </button>
      </div>
    </>
  )
}

// ---- 2. Update ----

function UpdateStep({ view }: { view: FirstRunView }) {
  const [p, setP] = useState<UpdateProgress | null>(null)
  const [busy, setBusy] = useState(false)
  const result = view.state?.update?.result
  const stopped = result === 'offline' || result === 'failed'

  const run = () => {
    setBusy(true)
    setP({ phase: 'checking' })
    void after(api.firstRunRunUpdate()).finally(() => setBusy(false))
  }
  useEffect(() => {
    const off = api.onFirstRunUpdate(setP)
    void api.firstRunUpdateProgress().then((now) => {
      if (now && now.phase !== 'finished') setP(now)
    })
    // First time on this step (or back after a restart that didn't finish it): check now.
    if (!stopped) run()
    return off
  }, [])

  const note = view.state?.update?.note
  if (stopped && !busy) {
    return (
      <>
        <h1 id="fr-title" className="ag-title">
          {result === 'offline' ? 'No connection to evani.app' : 'The update didn’t finish'}
        </h1>
        <p className="ag-lead">{note || 'You can carry on with this version. Evani.App checks again later by itself.'}</p>
        <div className="ag-actions">
          <button className="ag-btn primary" onClick={run} data-test="fr-update-retry" autoFocus>
            Try again
          </button>
          <button className="ag-btn" onClick={() => void after(api.firstRunSkipUpdate())} data-test="fr-update-continue">
            Continue
          </button>
        </div>
      </>
    )
  }
  const phase = p?.phase ?? 'checking'
  return (
    <>
      <h1 id="fr-title" className="ag-title">
        {phase === 'downloading' ? 'Getting the latest Evani.App' : phase === 'installing' ? 'Installing the update' : 'Checking for updates'}
      </h1>
      <p className="ag-lead">
        {phase === 'installing'
          ? 'Evani.App closes and opens again by itself in a moment. Setup carries on where it left off.'
          : 'A new Evani.App always starts with the latest version, so you have every fix from day one.'}
      </p>
      <div className="fr-progress" aria-live="polite" data-test="fr-update-progress" data-phase={phase}>
        {phase === 'downloading' && p?.phase === 'downloading' ? (
          <>
            <div className="fr-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={p.percent}>
              <span style={{ width: `${p.percent}%` }} />
            </div>
            <span className="ag-small">
              Downloading version {p.version}… {p.percent}%
            </span>
          </>
        ) : (
          <>
            <div className="fr-bar busy" role="progressbar" aria-busy="true">
              <span />
            </div>
            <span className="ag-small">{phase === 'installing' ? 'Installing…' : 'Asking evani.app for the newest version…'}</span>
          </>
        )}
      </div>
    </>
  )
}

// ---- 3. Evani account ----

function EvaniStep({ view }: { view: FirstRunView }) {
  const [busy, setBusy] = useState<'signin' | 'create' | null>(null)
  const [note, setNote] = useState<Note>(null)
  const first = useRef<HTMLButtonElement>(null)
  const signedIn = view.facts.evaniSignedIn
  useEffect(() => {
    if (!signedIn) return
    // Signed in: a moment to see it, then on.
    const t = setTimeout(() => void after(api.firstRunAdvance('evani')).catch(() => {}), 900)
    return () => clearTimeout(t)
  }, [signedIn])
  useEffect(() => {
    if (!signedIn && !busy) first.current?.focus()
  }, [signedIn, busy])

  const start = async (mode: 'signin' | 'create') => {
    setBusy(mode)
    setNote(null)
    try {
      const r = await api.firstRunEvaniSignIn(mode === 'create')
      if (!r.ok) setNote(/^sign-in cancelled/i.test(r.error ?? '') ? { text: 'Sign-in cancelled.' } : { text: r.error || 'Sign-in didn’t finish. Try again.', bad: true })
    } catch (e) {
      setNote({ text: errorText(e), bad: true })
    } finally {
      setBusy(null)
      await refreshFirstRun(true)
    }
  }

  if (signedIn) {
    return (
      <>
        <h1 id="fr-title" className="ag-title">
          You’re signed in
        </h1>
        <p className="ag-lead" data-test="fr-evani-done">
          {view.facts.evaniName ? `Welcome, ${view.facts.evaniName}.` : 'Your Evani account is connected.'} Next, where your projects live.
        </p>
      </>
    )
  }
  return (
    <>
      <h1 id="fr-title" className="ag-title">
        Your Evani account
      </h1>
      <p className="ag-lead">Evani.App works with your Evani account. Sign in, or make a free account, in your browser. You stay signed in on this computer.</p>
      {busy ? (
        <div className="ag-waiting" aria-live="polite" data-test="fr-evani-waiting">
          <span className="ag-spinner" aria-hidden="true" />
          <div>
            <b>Finish in your browser…</b>
            <span className="ag-small">{busy === 'create' ? 'Make your account on the Evani page that opened.' : 'Sign in on the Evani page that opened.'} Setup carries on by itself.</span>
          </div>
          <button className="ag-btn" onClick={() => void api.firstRunEvaniCancel()} data-test="fr-evani-cancel">
            Cancel
          </button>
        </div>
      ) : (
        <div className="ag-actions">
          <button ref={first} className="ag-btn primary" onClick={() => void start('signin')} data-test="fr-evani-signin">
            Sign in
          </button>
          <button className="ag-btn" onClick={() => void start('create')} data-test="fr-evani-create">
            Create account
          </button>
        </div>
      )}
      {note && !busy && (
        <p className={`ag-note${note.bad ? ' bad' : ''}`} role={note.bad ? 'alert' : 'status'} data-test="fr-evani-note">
          {note.text}
        </p>
      )}
    </>
  )
}

// ---- 4. Projects folder ----

// Where every project's folder is made. Suggests the folder the app already uses (Settings ›
// General › Projects folder), or any folder picked; the main process makes it, proves it can be
// written to and saves it as that same setting.
function ProjectsStep({ view }: { view: FirstRunView }) {
  const suggested = view.facts.projectsRoot
  const [folder, setFolder] = useState(suggested)
  const [custom, setCustom] = useState(false)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<Note>(null)
  useEffect(() => {
    if (!custom && suggested) setFolder(suggested)
  }, [suggested, custom])

  const pick = async () => {
    setNote(null)
    try {
      const chosen = await api.firstRunProjectsPick(folder)
      if (!chosen) return
      setFolder(chosen)
      setCustom(true)
      const c = await api.firstRunProjectsCheck(chosen)
      if (!c.ok) setNote({ text: c.problem || 'That folder won’t work. Pick another one.', bad: true })
    } catch (e) {
      setNote({ text: errorText(e), bad: true })
    }
  }
  const go = async () => {
    setBusy(true)
    setNote(null)
    try {
      const r = await api.firstRunProjectsUse(folder)
      if (!r.ok) setNote({ text: r.problem || 'That folder won’t work. Pick another one.', bad: true })
      else if (r.view) setFirstRun(r.view)
    } catch (e) {
      setNote({ text: errorText(e), bad: true })
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <h1 id="fr-title" className="ag-title">
        Where should your projects live?
      </h1>
      <p className="ag-lead">Each project you start gets its own folder on this computer. Pick the one place they all go, so you can always find them. You can change it later in Settings.</p>
      <div className="fr-providers">
        <div className="fr-provider fr-folder" data-test="fr-folder" data-custom={custom ? '1' : '0'}>
          <div className="fr-logo fr-logo-folder" aria-hidden="true">
            ▤
          </div>
          <div className="fr-provider-text">
            <b>{custom ? 'Your folder' : 'Suggested folder'}</b>
            <span className="fr-path" data-test="fr-folder-path" title={folder}>
              {folder || '…'}
            </span>
            <span className="ag-small">{custom ? 'Evani.App makes it if it isn’t there yet.' : 'The usual place for Evani.App projects. Made for you if it isn’t there yet.'}</span>
          </div>
          <div className="fr-provider-act">
            <button className="ag-btn small" onClick={() => void pick()} disabled={busy} data-test="fr-folder-choose">
              Choose another folder…
            </button>
          </div>
        </div>
      </div>
      <div className="ag-actions fr-foot-actions">
        <button className="ag-btn primary" disabled={busy || !folder} onClick={() => void go()} data-test="fr-folder-continue" autoFocus>
          {busy ? 'Setting up…' : 'Continue'}
        </button>
      </div>
      {note && (
        <p className={`ag-note${note.bad ? ' bad' : ''}`} role={note.bad ? 'alert' : 'status'} data-test="fr-folder-note">
          {note.text}
        </p>
      )}
    </>
  )
}

// ---- 5. AI accounts ----

interface Login {
  phase: string
  message: string
  /** The account signing in: its own window shows the sign-in (Show sign-in window). */
  accountId?: string
}

// One provider's row: connected, or Connect (its program installed first when missing, then its own sign-in page).
function ProviderRow({ provider, view, tool, login, error, onConnect, onCancel }: { provider: AiProvider; view: FirstRunView; tool?: ToolStatus; login?: Login; error?: string; onConnect: () => void; onCancel: () => void }) {
  const linked = view.facts.linked[provider]
  const as = view.facts.linkedAs[provider]
  const installing = tool && (tool.phase === 'checking' || tool.phase === 'installing' || tool.phase === 'verifying')
  const waiting = !linked && login && (login.phase === 'starting' || login.phase === 'waiting')
  const state = linked ? 'linked' : installing ? 'installing' : waiting ? 'signing-in' : error ? 'error' : 'idle'
  return (
    <div className={`fr-provider is-${state}`} data-test={`fr-provider-${provider}`} data-state={state}>
      <div className={`fr-logo fr-logo-${provider}`} aria-hidden="true">
        {provider === 'claude' ? 'C' : 'G'}
      </div>
      <div className="fr-provider-text">
        <b>{provider === 'claude' ? 'Continue with Claude' : 'Continue with OpenAI'}</b>
        <span className="ag-small">
          {linked
            ? `Connected${as ? ` as ${as}` : ''}`
            : installing
              ? tool?.phase === 'checking'
                ? `Looking for ${TOOL_NAME[provider]}…`
                : tool?.line || `Installing ${TOOL_NAME[provider]}…`
              : waiting
                ? login?.message || 'Finish signing in in the account’s own window that opened.'
                : provider === 'openai' ? 'Use your ChatGPT account with Codex for chat and agents.' : AI_PROVIDER_LINE[provider](TOOL_NAME[provider], view.facts.linked.openai)}
        </span>
        {waiting && login?.accountId && ((id: string) => (
          <button type="button" className="text-button" data-test="show-signin-window" onClick={() => void api.openAccountWeb(id).catch(() => {})}>
            Show sign-in window
          </button>
        ))(login.accountId)}
        {installing && <ToolBar tool={tool!} />}
        {error && !installing && !waiting && !linked && (
          <span className="fr-error" role="alert" data-test={`fr-provider-${provider}-error`}>
            {error}
          </span>
        )}
      </div>
      <div className="fr-provider-act">
        {linked ? (
          <span className="fr-tick" aria-label="Connected">
            ✓
          </span>
        ) : waiting ? (
          <button className="ag-btn small" onClick={onCancel} data-test={`fr-cancel-${provider}`}>
            Cancel
          </button>
        ) : (
          <button className="ag-btn small primary" disabled={!!installing} onClick={onConnect} data-test={`fr-connect-${provider}`}>
            {error ? 'Try again' : 'Connect'}
          </button>
        )}
      </div>
    </div>
  )
}

// A program being installed: a moving bar and how long it has taken (the installers don't say how far they are).
function ToolBar({ tool }: { tool: ToolStatus }) {
  const [, tick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [])
  const secs = tool.startedAt ? Math.max(0, Math.floor((Date.now() - tool.startedAt) / 1000)) : 0
  return (
    <span className="fr-toolbar" data-test={`fr-tool-${tool.provider}`} data-phase={tool.phase}>
      <span className="fr-bar busy" role="progressbar" aria-busy="true" aria-label={`Installing ${TOOL_NAME[tool.provider]}`}>
        <span />
      </span>
      {tool.startedAt ? <span className="fr-time">{`${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`}</span> : null}
    </span>
  )
}

// The tool, sign-in and error state of both providers, from the main process's messages.
function useConnect(view: FirstRunView) {
  const [tools, setTools] = useState<Partial<Record<AiProvider, ToolStatus>>>({})
  const [logins, setLogins] = useState<Partial<Record<AiProvider, Login>>>({})
  const [errors, setErrors] = useState<Partial<Record<AiProvider, string>>>({})
  useEffect(() => {
    void api.firstRunToolStatus().then((list) => setTools(Object.fromEntries(list.map((t) => [t.provider, t]))))
    const login = (provider: AiProvider, phase: string, message: string, accountId?: string) => {
      setLogins((l) => ({ ...l, [provider]: { phase, message, accountId } }))
      if (phase === 'failed') setErrors((e) => ({ ...e, [provider]: message || 'Sign-in didn’t finish. Try again.' }))
      if (phase === 'done' || phase === 'failed' || phase === 'cancelled') void refreshFirstRun(true)
    }
    const offs = [
      api.onFirstRunTool((t) => {
        setTools((x) => ({ ...x, [t.provider]: t }))
        if (t.phase === 'failed') setErrors((e) => ({ ...e, [t.provider]: t.error || `${TOOL_NAME[t.provider]} couldn’t be installed.` }))
      }),
      api.onFirstRunLogin((l) => login(l.provider, l.phase, l.message)),
      // The usual sign-ins (accounts.ts for Claude's main account, providerAccounts.ts for ChatGPT).
      api.onAccountLogin((l) => {
        if (l.accountId === 'default') login('claude', l.phase, l.message ?? '', l.accountId)
      }),
      api.onProviderLogin((l) => login('openai', l.phase, l.message ?? '', l.accountId))
    ]
    return () => offs.forEach((f) => f())
  }, [])
  const connect = async (p: AiProvider) => {
    setErrors((e) => ({ ...e, [p]: undefined }))
    setLogins((l) => ({ ...l, [p]: undefined }))
    try {
      const r = await api.firstRunConnect(p)
      if (!r.ok) setErrors((e) => ({ ...e, [p]: r.error || 'That didn’t work. Try again.' }))
    } catch (e) {
      setErrors((x) => ({ ...x, [p]: errorText(e) }))
    }
    await refreshFirstRun(true)
  }
  const cancel = (p: AiProvider) => void api.firstRunCancelConnect(p)
  return { tools, logins, errors, connect, cancel, linkedAny: aiCanContinue(view.facts.linked) }
}

export function AiPanel({ view, onContinue, onSkip, continueLabel = 'Continue' }: { view: FirstRunView; onContinue: () => void; onSkip?: () => void; continueLabel?: string }) {
  const c = useConnect(view)
  return (
    <>
      <h1 id="fr-title" className="ag-title">
        Connect your AI
      </h1>
      <p className="ag-lead">Choose how to power your projects. Connect an account, use Evani Cloud, or bring a local model.</p>
      <div className="fr-providers">
        {(['claude', 'openai'] as const).map((p) => (
          <ProviderRow key={p} provider={p} view={view} tool={c.tools[p]} login={c.logins[p]} error={c.errors[p]} onConnect={() => void c.connect(p)} onCancel={() => c.cancel(p)} />
        ))}
        {/* Google (Gemini): optional, beside Claude or ChatGPT; its own install, sign-in and check (GoogleSetup.tsx). */}
        <GoogleRow place="ai" />
      </div>
      <ModelConnectionForm firstRun onConnected={() => { void refreshFirstRun(true) }} />
      <div className="ag-actions fr-foot-actions">
        <button className="ag-btn primary" disabled={!c.linkedAny} onClick={onContinue} data-test="fr-ai-continue">
          {continueLabel}
        </button>
        {onSkip && (
          <button className="fr-link" onClick={onSkip} data-test="fr-ai-skip">
            Skip for now
          </button>
        )}
      </div>
      {view.facts.linked.custom && <p className="ag-note" role="status" data-test="fr-custom-connected">{view.facts.customName || 'Your model'} is connected. You can continue without a Claude or OpenAI account.</p>}
      {!view.facts.linked.custom && aiStepNote(view.facts.linked, !!onSkip) && (
        <p className="ag-foot" data-test="fr-ai-note">
          {!view.facts.linked.claude && !view.facts.linked.openai ? 'You can connect a model later in Settings. Chat and agents need a connected model before they can start.' : aiStepNote(view.facts.linked, !!onSkip)}
        </p>
      )}
    </>
  )
}

function AiStep({ view }: { view: FirstRunView }) {
  const [note, setNote] = useState<Note>(null)
  return (
    <>
      <AiPanel
        view={view}
        onContinue={() => void after(api.firstRunAdvance('ai')).catch((e) => setNote({ text: errorText(e), bad: true }))}
        onSkip={() => void after(api.firstRunSkipAi())}
      />
      {note && (
        <p className="ag-note bad" role="alert">
          {note.text}
        </p>
      )}
    </>
  )
}

// ---- 6. Tools ----

function ToolsStep({ view }: { view: FirstRunView }) {
  const [list, setList] = useState<ToolStatus[] | null>(null)
  const [live, setLive] = useState<Partial<Record<AiProvider, ToolStatus>>>({})
  const [running, setRunning] = useState(false)
  const [loadError, setLoadError] = useState('')
  // "Evani found Claude's command tool and made it available everywhere" (src/main/cliPathSetup.ts):
  // shown here while setup covers the app, and then counted as seen (no second card later).
  const [pathNote, setPathNote] = useState<string | null>(null)
  useEffect(() => {
    const take = (v: { note: string | null }) => setPathNote(v.note)
    void api.cliPathNotice().then(take).catch(() => {})
    return api.onCliPath(take)
  }, [])
  useEffect(() => {
    if (pathNote) void api.cliPathNoticeSeen().catch(() => {})
  }, [pathNote])
  const run = () => {
    setRunning(true)
    setLoadError('')
    void api
      .firstRunTools()
      .then(setList)
      .catch((e) => { setList(null); setLoadError(errorText(e)) })
      .finally(() => setRunning(false))
  }
  useEffect(() => {
    const off = api.onFirstRunTool((t) => setLive((x) => ({ ...x, [t.provider]: t })))
    run()
    return off
  }, [])
  // Google's tool, when it was set up on the AI step: shown here with its check; setup waits while it is busy.
  const google = useGoogle(true)
  const googleShown = !!google.s && google.s.phase !== 'missing'
  const googleBusy = !!google.s && (google.s.phase === 'checking' || google.s.phase === 'installing' || google.s.phase === 'signing-in')
  const allReady = !!list && !running && list.every((t) => t.phase === 'ready') && !googleBusy
  useEffect(() => {
    if (!allReady) return
    const t = setTimeout(() => void after(api.firstRunAdvance('tools')).catch(() => {}), list!.length ? 2000 : 300)
    return () => clearTimeout(t)
  }, [allReady])

  const providers = (['claude', 'openai'] as const).filter((p) => view.facts.linked[p] || live[p] || list?.some((t) => t.provider === p))
  const failed = !running && (!!loadError || (!!list && list.some((t) => t.phase === 'failed')))
  return (
    <>
      <h1 id="fr-title" className="ag-title">
        {allReady ? 'All set' : 'Getting your tools ready'}
      </h1>
      <p className="ag-lead">
        {view.facts.linked.custom ? 'Your model runs at the endpoint you chose. Evani.App checks the local agent-tool runtime; this does not require a Claude or OpenAI sign-in.' : providers.length
          ? 'Each AI works through its own program on this computer. Evani.App checks it’s there and runs, and installs it if it isn’t.'
          : 'No AI account is connected yet, so there’s nothing to install. You can connect one later.'}
      </p>
      <div className="fr-providers">
        {providers.map((p) => {
          const t = live[p] ?? list?.find((x) => x.provider === p)
          const phase = t?.phase ?? 'checking'
          const busy = phase === 'checking' || phase === 'installing' || phase === 'verifying'
          return (
            <div key={p} className={`fr-provider is-${phase}`} data-test={`fr-tool-row-${p}`} data-state={phase}>
              <div className={`fr-logo fr-logo-${p}`} aria-hidden="true">
                {p === 'claude' ? 'C' : 'G'}
              </div>
              <div className="fr-provider-text">
                <b>{TOOL_NAME[p]}</b>
                <span className="ag-small">
                  {phase === 'ready' ? `Ready, version ${t?.version}` : phase === 'failed' ? 'Not installed' : phase === 'checking' ? 'Looking for it…' : t?.line || `Installing ${TOOL_NAME[p]}…`}
                </span>
                {busy && phase !== 'checking' && <ToolBar tool={t!} />}
                {phase === 'failed' && t?.error && (
                  <span className="fr-error" role="alert">
                    {t.error}
                  </span>
                )}
              </div>
              <div className="fr-provider-act">{phase === 'ready' ? <span className="fr-tick">✓</span> : busy ? <span className="ag-spinner" aria-hidden="true" /> : null}</div>
            </div>
          )
        })}
        {googleShown && <GoogleRow place="tools" />}
      </div>
      {pathNote && (
        <p className="ag-note fr-cli-path-note" role="status" data-test="fr-cli-path-note">
          {pathNote}
        </p>
      )}
      {loadError && <p className="ag-note bad" role="alert">Could not check the agent tools: {loadError}</p>}
      {failed && (
        <div className="ag-actions fr-foot-actions">
          <button className="ag-btn primary" onClick={run} data-test="fr-tools-retry">
            Try again
          </button>
          <button className="fr-link" onClick={() => void after(api.firstRunAdvance('tools'))} data-test="fr-tools-continue">
            Continue without it
          </button>
        </div>
      )}
    </>
  )
}

// ---- 7. The tour ----

// On the tutorial step the main window shows and the setup tour runs (its first step: the
// three looks). Once it has been shown and closed (finished or skipped), setup is done.
function useTutorial(v: FirstRunView | null) {
  const active = useActiveTour()
  const at = v?.state?.at
  const started = useRef(false)
  useEffect(() => {
    if (at !== 'tutorial' || started.current) return
    // A moment for the main window to draw behind it.
    const t = setTimeout(() => {
      // The setup tour may have started by itself a moment earlier (Tours.tsx): that one counts.
      if (startTour('setup', true) || activeTour()?.id === 'setup') started.current = true
      else void after(api.firstRunAdvance('tutorial')).catch(() => {}) // another tour is up: don't hold setup
    }, 600)
    return () => clearTimeout(t)
  }, [at])
  useEffect(() => {
    if (at === 'tutorial' && started.current && !active) void after(api.firstRunAdvance('tutorial')).catch(() => {})
  }, [active, at])
}
