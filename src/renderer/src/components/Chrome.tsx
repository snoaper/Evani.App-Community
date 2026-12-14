// Claude in Chrome in the window:
//   ChromeControl    the chat header's browser button: on/off for this project,
//                    whether it's connected, and "Restart chat now"
//   ChromeStatusCard the same status, for the popover and the MCP tab
//   ChromeTabs       which tabs belong to which project and thread
//   ChromeIndicator  the sidebar footer line: who is driving Chrome right now
//   ChromeBadge      a 🌐 on a project or thread that is using Chrome

import { useEffect, useRef, useState } from 'react'
import type { AppState, ChromeStatus, Project } from '../../../shared/types'
import { siteOf } from '../../../shared/chrome'
import { api, errorText } from '../util'
import { openChat } from '../chatStore'
import { checkChrome, driverText, othersThan, showDriver, useActiveDrivers, useChromeActivity, useChromeStatus } from '../chromeStore'

type Tone = 'ok' | 'warn' | 'bad' | 'off' | 'idle'

// One line on where Chrome stands for a project, and what to do about it.
export function chromeSummary(status: ChromeStatus | undefined): { tone: Tone; text: string; reason?: string; hint?: string; details?: string[] } {
  if (!status) return { tone: 'idle', text: 'Checking…' }
  if (status.restartNeeded) {
    return {
      tone: 'warn',
      text: status.enabled ? 'On after a restart' : 'Off after a restart',
      hint: `The running chat started with Chrome ${status.running ? 'on' : 'off'}. The change applies when the chat starts again.`
    }
  }
  if (!status.enabled) return { tone: 'off', text: 'Off', hint: 'Turn it on to let Claude use your browser through the Claude in Chrome extension.' }
  if (status.running === undefined) return { tone: 'idle', text: 'On (starts with the chat)', hint: 'Start the chat to check the connection.' }
  if (status.server === 'missing' || status.server === 'failed' || status.server === 'disabled') {
    return {
      tone: 'bad',
      text: status.server === 'disabled' ? 'Turned off in Claude Code' : "Claude in Chrome isn't available",
      hint: status.error || 'Claude Code started without its Claude in Chrome server. Check that your Claude Code version supports --chrome.'
    }
  }
  if (status.browsers === undefined) return { tone: 'idle', text: status.checking ? 'Checking the connection…' : 'Connection not checked yet' }
  if (!status.browsers.length) {
    // Why, from this computer's browsers and the account the extension is signed in to.
    if (status.why) return { tone: 'warn', text: 'Not connected', reason: status.why.reason, hint: status.why.fix, details: status.why.details }
    return {
      tone: 'warn',
      text: 'No browser connected',
      hint:
        status.extensionInstalled === false
          ? 'Install the Claude in Chrome extension in Chrome or Edge, sign in to claude.ai with the same account as Claude Code, then check again.'
          : 'Open Chrome (or Edge) with the Claude in Chrome extension, signed in to claude.ai with the same account as Claude Code, then check again. After a first install, restart the browser.'
    }
  }
  const current = status.browsers.find((b) => b.current) ?? status.browsers[0]
  const more = status.browsers.length > 1 ? ` (+${status.browsers.length - 1} more)` : ''
  return { tone: 'ok', text: `Connected · ${current.name}${more}` }
}

const toneClass = (tone: Tone) => `chrome-tone ${tone}`

// Status, hint, links, "Check again", the project's on/off, and "Restart chat now"
// when the running chat started with the other setting.
export function ChromeStatusCard({ project, status, busy, onStateChange }: { project: Project; status: ChromeStatus | undefined; busy?: boolean; onStateChange?: (state: AppState) => void }) {
  const [error, setError] = useState('')
  const [restarting, setRestarting] = useState(false)
  const summary = chromeSummary(status)
  const choice = status?.override === undefined ? 'follow' : status.override ? 'on' : 'off'

  const setChoice = async (value: string) => {
    setError('')
    try {
      const state = await api.setProjectChrome(project.id, value === 'follow' ? null : value === 'on')
      onStateChange?.(state)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const restart = async () => {
    if (busy && !confirm('The agent is working. Restarting stops the current reply; the conversation continues afterwards. Restart now?')) return
    setRestarting(true)
    setError('')
    try {
      await api.restartChat(project.id)
      await openChat(project.id)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setRestarting(false)
    }
  }

  const links = status?.urls
  return (
    <div className="chrome-card">
      <div className="row">
        <span className={toneClass(summary.tone)}>
          <span className="chrome-dot" /> {summary.text}
        </span>
        <span className="spacer" />
        {status?.running && status.enabled && !status.restartNeeded && (
          <button className="text-button" disabled={status.checking} onClick={() => checkChrome(project.id).catch((e) => setError(errorText(e)))}>
            {status.checking ? 'Checking…' : 'Check again'}
          </button>
        )}
      </div>
      {summary.reason && <p className="small">{summary.reason}</p>}
      {summary.hint && <p className="muted small">{summary.reason ? `What to do: ${summary.hint}` : summary.hint}</p>}
      {summary.details
        ?.filter((line) => line !== summary.reason)
        .map((line) => (
          <p key={line} className="muted small">
            Also: {line}
          </p>
        ))}
      {summary.tone === 'warn' && !status?.restartNeeded && links && (links.install || links.reconnect) && (
        <p className="small">
          {links.install && (
            <a href={links.install} target="_blank" rel="noreferrer">
              Get the extension
            </a>
          )}
          {links.install && links.reconnect && ' · '}
          {links.reconnect && (
            <a href={links.reconnect} target="_blank" rel="noreferrer">
              Reconnect help
            </a>
          )}
        </p>
      )}
      <label className="chrome-choice">
        Chrome for {project.name}
        <select value={choice} onChange={(e) => setChoice(e.target.value)}>
          <option value="follow">Follow Settings ({status?.globalDefault ? 'on' : 'off'})</option>
          <option value="on">On</option>
          <option value="off">Off</option>
        </select>
      </label>
      {status?.restartNeeded ? (
        <div className="chrome-restart">
          <span className="small">Applies when the chat next starts.</span>
          <button className="primary" disabled={restarting} onClick={restart} title="Stop the orchestrator and start it again; it continues the same conversation">
            {restarting ? 'Restarting…' : 'Restart chat now'}
          </button>
        </div>
      ) : (
        <p className="muted small">Changes apply when the chat next starts.</p>
      )}
      {error && <div className="error-line">{error}</div>}
    </div>
  )
}

// The tabs Claude has opened or used, and whose they are (this project's highlighted).
export function ChromeTabs({ projectId }: { projectId?: string }) {
  const { tabs } = useChromeActivity()
  if (!tabs.length) return <p className="muted small">No tabs used yet in this Evani.App session.</p>
  return (
    <div className="chrome-tabs">
      {tabs.slice(0, 20).map((t) => (
        <div key={t.tabId} className={t.projectId === projectId ? 'chrome-tab mine' : 'chrome-tab'} title={t.url || ''}>
          <span className="mono">Tab {t.tabId}</span>
          <span className="ellipsis">{t.url ? siteOf(t.url) : t.title || 'blank'}</span>
          <span className="spacer" />
          <span className="muted ellipsis">
            {t.projectName} › {t.agentId === 'orchestrator' ? 'Orchestrator' : t.thread}
          </span>
        </div>
      ))}
    </div>
  )
}

// The chat header's browser button and its popover.
export function ChromeControl({ project, busy, onStateChange }: { project: Project; busy: boolean; onStateChange: (state: AppState) => void }) {
  const status = useChromeStatus(project.id, project.chrome)
  const active = useActiveDrivers()
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const summary = chromeSummary(status)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [open])

  const mine = active.filter((d) => d.projectId === project.id)
  const others = othersThan(active, project.id)
  const using = mine.length > 0
  const conflict = using && others.length > 0
  const shownOn = status ? (status.running ?? status.enabled) : false

  return (
    <div className="chrome-control" ref={box}>
      <button
        className={`chrome-button ${summary.tone}${using ? ' using' : ''}${conflict ? ' conflict' : ''}`}
        title={
          using
            ? `Using Chrome now: ${mine.map((d) => driverText(d, false)).join(', ')}${conflict ? `\nChrome is also being used by ${others.map((d) => driverText(d)).join(', ')}` : ''}`
            : `Claude in Chrome: ${summary.text}${summary.reason ? `\n${summary.reason}` : ''}`
        }
        onClick={() => setOpen(!open)}
      >
        🌐 <span className="chrome-dot" />
        {using ? 'Using Chrome' : shownOn ? 'Chrome' : 'Chrome off'}
        {status?.restartNeeded && <span className="chrome-pending">restart</span>}
        {conflict && <span className="chrome-pending">shared</span>}
      </button>
      {open && (
        <div className="chrome-popover">
          <div className="chrome-popover-title">Claude in Chrome</div>
          <ChromeStatusCard project={project} status={status} busy={busy} onStateChange={onStateChange} />
          {using && (
            <div className="small">
              Using it now: {mine.map((d) => driverText(d, false)).join(', ')}
              {mine[0]?.lastLabel && <div className="muted ellipsis">{mine[0].lastLabel}</div>}
            </div>
          )}
          {others.length > 0 && (
            <div className="chrome-warning small">
              ⚠ Chrome is {using ? 'also ' : ''}being used by {others.map((d) => driverText(d)).join(', ')}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// The sidebar footer: who is driving Chrome, and a warning when several are.
export function ChromeIndicator({ selectedProjectId, onChange }: { selectedProjectId: string | null; onChange: (state: AppState) => void }) {
  const active = useActiveDrivers()
  if (!active.length) return null
  const [first, ...rest] = active
  return (
    <div className={rest.length ? 'chrome-indicator conflict' : 'chrome-indicator'}>
      <button
        className="text-button chrome-indicator-main"
        title={`${driverText(first)} is using Chrome: ${first.lastLabel}${first.site ? ` (${siteOf(first.site)})` : ''}. Click to show it.`}
        onClick={() => showDriver(first, selectedProjectId, onChange)}
      >
        <span className={first.running ? 'chrome-dot running' : 'chrome-dot'} />
        <span className="ellipsis">🌐 Chrome: {driverText(first)}</span>
      </button>
      <div className="chrome-indicator-sub muted ellipsis">{first.lastLabel}</div>
      {rest.map((d) => (
        <button
          key={d.key}
          className="text-button chrome-indicator-other"
          title={`Several threads are using Chrome at once. ${driverText(d)}: ${d.lastLabel}. Click to show it.`}
          onClick={() => showDriver(d, selectedProjectId, onChange)}
        >
          <span className="ellipsis">⚠ Also using Chrome: {driverText(d)}</span>
        </button>
      ))}
    </div>
  )
}

// 🌐 on a project (no agentId) or a thread that is using Chrome right now.
export function ChromeBadge({ projectId, agentId }: { projectId: string; agentId?: string }) {
  const active = useActiveDrivers()
  const mine = active.filter((d) => d.projectId === projectId && (agentId === undefined || d.agentId === agentId))
  if (!mine.length) return null
  const others = othersThan(active, projectId, agentId)
  const title =
    `Using Chrome now: ${mine[0].lastLabel}` + (others.length ? `\nChrome is also being used by ${others.map((d) => driverText(d)).join(', ')}` : '')
  return (
    <span className={others.length ? 'chrome-badge conflict' : 'chrome-badge'} title={title}>
      🌐{others.length ? '⚠' : ''}
    </span>
  )
}
