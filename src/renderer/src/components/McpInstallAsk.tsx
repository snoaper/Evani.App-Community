// A partner's "Add to Evani.App" button (an evani://mcp/install link): Evani.App asks before
// anything is added (src/main/mcpInstallDeskCore.ts; the link's checks: src/shared/mcpInstallLink.ts;
// the rule: TOOL-28). Over everything, like the website's sign-in card (EvaniLinkAsk.tsx).
//
//   - ask: TOOL-28's card. Text from the link goes into text nodes only; the command is an <ol>, one
//     part per line with a dot for each space and a character count; the red warning (plan.shellWhy)
//     and the trust tick (plan.needsTrust) come from the parser. Don't add has the focus; Add is
//     disabled until armsInMs has passed (the main process checks it too).
//   - refused: why the link wasn't taken; nothing was changed.
//   - added: the next step (sign in through the browser later, or the Keys form via keyPreset.ts).

import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import type { McpInstallPlan, McpInstallView } from '../../../shared/mcpInstallLink'
import { askForKeys } from '../keyPreset'
import { api } from '../util'
import '../accountGate.css'
import '../mcpInstall.css'

// Spaces made visible (a faint dot), so padding or look-alike gaps can't hide in an argument.
function Visible({ text }: { text: string }) {
  const parts = text.split(' ')
  return (
    <>
      {parts.map((p, i) => (
        <Fragment key={i}>
          {i > 0 && (
            <span className="mi-space" aria-label="space">
              ·
            </span>
          )}
          {p}
        </Fragment>
      ))}
    </>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="mi-row">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  )
}

// A value that is one of the link's named keys reads as that, not as ${NAME}.
const valueText = (v: string, plan: McpInstallPlan): string => v.replace(/\$\{([A-Z0-9_]+)\}/g, (_m, k: string) => `[your key ${plan.keys.find((x) => x.name === k)?.label ?? k}]`)

function WhatRuns({ plan }: { plan: McpInstallPlan }) {
  if (plan.url) {
    return (
      <>
        <Row label="Connects to">
          <code className="mi-url" data-test="mi-url">
            {plan.url}
          </code>
          <span className="mi-small">A server on the internet at {plan.host}. Nothing is installed on this computer.</span>
        </Row>
        {plan.headers.length > 0 && (
          <Row label="Sends with each request">
            <ul className="mi-list">
              {plan.headers.map(([k, v]) => (
                <li key={k}>
                  <code>{k}</code>: {valueText(v, plan)}
                </li>
              ))}
            </ul>
          </Row>
        )}
      </>
    )
  }
  const lines = [plan.command ?? '', ...plan.args]
  const total = lines.join(' ').length
  return (
    <>
      <Row label="Runs this program on this computer">
        <ol className="mi-command" data-test="mi-command" aria-label="The exact command, one part per line" tabIndex={0}>
          {lines.map((l, i) => (
            <li key={i} className={i === 0 ? 'mi-cmd' : undefined}>
              <span className="mi-line-no" aria-hidden="true">
                {i === 0 ? 'run' : i}
              </span>
              <span className="mi-line-text">
                <Visible text={l} />
              </span>
            </li>
          ))}
        </ol>
        <span className="mi-small" data-test="mi-length">
          {lines.length === 1 ? 'The program, with no arguments' : `The program and ${lines.length - 1} argument${lines.length === 2 ? '' : 's'}`} · {total} characters in total · a dot
          marks each space
        </span>
      </Row>
      {plan.env.length > 0 && (
        <Row label="Settings it gets">
          <ul className="mi-list">
            {plan.env.map(([k, v]) => (
              <li key={k}>
                <code>{k}</code> = {v === '' ? '(empty)' : valueText(v, plan)}
              </li>
            ))}
          </ul>
        </Row>
      )}
    </>
  )
}

export default function McpInstallAsk() {
  const [view, setView] = useState<McpInstallView | null>(null)
  const [armedAt, setArmedAt] = useState(0)
  const [now, setNow] = useState(Date.now())
  const [trust, setTrust] = useState(false)
  const [error, setError] = useState('')
  const safe = useRef<HTMLButtonElement>(null)
  // Only the newest request's answer counts: an older reply ("Adding…") can arrive after a newer one.
  const seq = useRef(0)

  const load = () => {
    const n = ++seq.current
    void api
      .mcpInstallView()
      .then((v) => {
        if (n !== seq.current) return
        setView(v)
        if (v?.state === 'ask') setArmedAt(Date.now() + v.armsInMs)
      })
      .catch(() => {})
  }

  useEffect(() => {
    load()
    return api.onMcpInstallChanged(load)
  }, [])

  useEffect(() => {
    setTrust(false)
    setError('')
  }, [view?.id])

  // The safe choice has the focus, never Add.
  useEffect(() => {
    if (view && view.state !== 'working') safe.current?.focus()
  }, [view?.id, view?.state])

  // Count down to when Add works.
  useEffect(() => {
    if (view?.state !== 'ask' || Date.now() >= armedAt) return
    const t = setInterval(() => {
      setNow(Date.now())
      if (Date.now() >= armedAt) clearInterval(t)
    }, 100)
    return () => clearInterval(t)
  }, [view?.id, view?.state, armedAt])

  if (!view) return null

  const answer = async (add: boolean) => {
    setError('')
    try {
      const n = ++seq.current
      const v = await api.mcpInstallAnswer(view.id, add, trust)
      if (n === seq.current) setView(v)
    } catch (e) {
      setError(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e))
    }
  }

  const plan = view.plan
  const armed = now >= armedAt
  const canAdd = armed && (!plan?.needsTrust || trust)
  const close = (label = 'Close') => (
    <button ref={safe} className="ag-btn" onClick={() => void answer(false)} data-test="mi-close">
      {label}
    </button>
  )

  return (
    <div className="account-gate evani-link-ask mcp-install-ask" role="dialog" aria-modal="true" aria-labelledby="mi-title" data-test="mcp-install-ask" data-state={view.state}>
      <div className="ag-card mi-card">
        {view.state === 'ask' && plan && (
          <>
            <h1 id="mi-title" className="ag-title">
              Add “{plan.name}” to Evani.App?
            </h1>
            <p className="ag-lead">
              A website asked to add this MCP server, a tool your AI helpers can use. Add it only if you just clicked an “Add to Evani.App” button and trust where it came from. It
              will be in MCP &amp; plugins for every project.
            </p>
            <dl className="mi-facts">
              <Row label="What it says it does">{plan.description ? <span className="mi-plain">{plan.description}</span> : <span className="mi-small">The link doesn’t say.</span>}</Row>
              <Row label="From">
                {plan.source ? (
                  <>
                    <span className="mi-plain">{plan.source}</span>
                    <span className="mi-small">So the link says; Evani.App can’t check it.</span>
                  </>
                ) : plan.host ? (
                  <span className="mi-plain">{plan.host}</span>
                ) : (
                  <span className="mi-small">Not known</span>
                )}
              </Row>
              <WhatRuns plan={plan} />
              <Row label="Signs in">
                {plan.keys.length > 0 ? (
                  <>
                    It needs {plan.keys.length === 1 ? 'a key' : `${plan.keys.length} keys`}: {plan.keys.map((k) => k.label).join(', ')}. You add {plan.keys.length === 1 ? 'it' : 'them'} next, in
                    Evani.App’s own key form; never in a link or the chat.
                  </>
                ) : plan.url ? (
                  <>If it asks you to sign in, your browser opens the first time it is used.</>
                ) : (
                  <>No sign-in.</>
                )}
              </Row>
            </dl>
            {plan.shellWhy && (
              <p className="ag-note bad mi-warn" role="alert" data-test="mi-shell-warning">
                <strong>Careful.</strong> {plan.shellWhy} Only add it if you trust whoever made this link completely.
              </p>
            )}
            {view.replaces && (
              <p className="ag-note mi-replace" data-test="mi-replaces">
                You already have a server called “{plan.name}” for every project. Adding this one replaces it.
              </p>
            )}
            {plan.needsTrust && (
              <label className="mi-trust" data-test="mi-trust">
                <input type="checkbox" checked={trust} onChange={(e) => setTrust(e.target.checked)} />
                <span>I know the program “{plan.command}” and I trust it to run on this computer.</span>
              </label>
            )}
            {view.ignored > 0 && (
              <p className="mi-small mi-ignored">
                {view.ignored === 1 ? 'Another add link came in while this card was open; it was ignored.' : `${view.ignored} more add links came in while this card was open; they were ignored.`}
              </p>
            )}
            <div className="ag-actions mi-actions">
              <button ref={safe} className="ag-btn" onClick={() => void answer(false)} data-test="mi-no">
                Don’t add
              </button>
              <button className="ag-btn primary" disabled={!canAdd} onClick={() => void answer(true)} data-test="mi-add" tabIndex={0}>
                {armed ? 'Add for every project' : `Add for every project (${Math.max(1, Math.ceil((armedAt - now) / 1000))})`}
              </button>
            </div>
          </>
        )}
        {view.state === 'refused' && (
          <>
            <h1 id="mi-title" className="ag-title">
              Evani.App didn’t add this server
            </h1>
            <p className="ag-lead mi-why" data-test="mi-why">
              {view.why}
            </p>
            <p className="mi-small">Nothing was changed.</p>
            <div className="ag-actions">{close()}</div>
          </>
        )}
        {view.state === 'working' && (
          <>
            <h1 id="mi-title" className="ag-title">
              Adding “{plan?.name}”…
            </h1>
            <div className="ag-waiting" aria-live="polite">
              <span className="ag-spinner" aria-hidden="true" />
              <span>One moment.</span>
              <span />
            </div>
          </>
        )}
        {view.state === 'added' && plan && (
          <>
            <h1 id="mi-title" className="ag-title">
              “{plan.name}” is added
            </h1>
            <p className="ag-lead">It’s in MCP &amp; plugins for every project.</p>
            {plan.keys.length > 0 && (
              <div className="mi-keys" data-test="mi-keys">
                <p className="mi-plain">Next, add {plan.keys.length === 1 ? 'its key' : 'its keys'} in Evani.App’s key form, then give {plan.keys.length === 1 ? 'it' : 'them'} to the projects that use it:</p>
                <ul className="mi-list">
                  {plan.keys.map((k) => (
                    <li key={k.name}>
                      {k.label} <code>{k.name}</code>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {plan.keys.length === 0 && plan.url && <p className="mi-plain">If it needs you to sign in, your browser opens the first time a chat uses it. Sign in there; no key is needed.</p>}
            {plan.command && (
              <p className="mi-small">Because it runs a program on this computer, it starts only in the projects you switch it on in (MCP &amp; plugins), or where it has been used lately.</p>
            )}
            <div className="ag-actions mi-actions">
              <button
                className="ag-btn"
                onClick={() => {
                  window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { tab: 'mcp' } }))
                  void answer(false)
                }}
                data-test="mi-open-mcp"
              >
                Open MCP &amp; plugins
              </button>
              {plan.keys.length > 0 ? (
                <button
                  ref={safe}
                  className="ag-btn primary"
                  onClick={() => {
                    askForKeys(plan.keys.map((k) => ({ name: k.label, envVar: k.name, notes: `For the ${plan.name} MCP server.` })))
                    void answer(false)
                  }}
                  data-test="mi-add-keys"
                >
                  {plan.keys.length === 1 ? 'Add the key' : 'Add the keys'}
                </button>
              ) : (
                <button ref={safe} className="ag-btn primary" onClick={() => void answer(false)} data-test="mi-done">
                  Done
                </button>
              )}
            </div>
          </>
        )}
        {view.state === 'failed' && (
          <>
            <h1 id="mi-title" className="ag-title">
              That didn’t work
            </h1>
            <p className="ag-lead">Evani.App couldn’t add “{plan?.name}”: {view.error || 'something went wrong.'}</p>
            <div className="ag-actions">{close()}</div>
          </>
        )}
        {error && (
          <p className="ag-note bad" role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  )
}
