// Burn mode (src/shared/burn.ts, src/main/burn.ts): near the end of a usage
// window with usage left over, work through a project's Next steps one at a
// time on the stronger models, committing nothing, and review it all at the end.
//
//   BurnButton      "Burn remaining usage" in the Next steps tab's header
//   BurnStartDialog which account to burn (with more than one: each with its
//                   usage left; the project moves there if it's on another),
//                   what it does, the usage left and when it resets, which
//                   steps will run (and which only as far as ready for
//                   review), then Start
//   BurnSection     in the Next steps tab: the live status (step 3 of 9,
//                   elapsed, usage left, Stop) or the summary when it ends
//   BurnSidebar     the sidebar's usage area: each burning project's status
//                   with Stop, or "Burn leftover usage…" for the open project

import { useEffect, useState } from 'react'
import type { AppState, Project } from '../../../shared/types'
import {
  burnClock,
  burnDuration,
  burnEndText,
  burnHeadroom,
  burnStatusText,
  burnTally,
  type BurnPreview,
  type BurnStepResult,
  type BurnUsage,
  type BurnView
} from '../../../shared/burn'
import { api, errorText } from '../util'
import { openChat } from '../chatStore'
import { burnOf, noteBurn, setBurns, useBurns } from '../burnStore'
import { AwayBurnNote } from './AwayControls'
import '../burn.css'

// Re-render every few seconds while something is burning (the elapsed time).
function useNow(on: boolean, every = 5000): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!on) return
    const timer = setInterval(() => setNow(Date.now()), every)
    return () => clearInterval(timer)
  }, [on, every])
  return now
}

const openTab = (projectId: string, tab: string) => window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { projectId, tab } }))
const showThread = (projectId: string, agentId: string) => window.dispatchEvent(new CustomEvent('vibedeck:show-thread', { detail: { projectId, agentId } }))

// "Session: 37% left, resets 3:20 AM (in 1h 12m)" and the week.
function usageLines(usage: BurnUsage | undefined, threshold: number, now: number): string[] {
  const lines: string[] = []
  const s = usage?.session
  if (s) lines.push(`This session: ${Math.max(0, Math.round(100 - s.percent))}% left${s.resetsAt ? `, resets at ${burnClock(s.resetsAt)} (in ${burnDuration(s.resetsAt - now)})` : ''}.`)
  if (usage?.week) lines.push(`This week: ${Math.round(usage.week.percent)}% used.`)
  const room = burnHeadroom(usage, threshold)
  if (room !== null) lines.push(`About ${room}% can be used before it stops at ${threshold}%.`)
  if (!lines.length) lines.push(`No usage reading right now; it still stops at ${threshold}% once one comes in.`)
  return lines
}

// "Account 2 · about 37% to burn, resets 3:20 AM"
function accountOption(a: { label: string; usage?: BurnUsage }, threshold: number): string {
  const room = burnHeadroom(a.usage, threshold)
  const resets = a.usage?.session?.resetsAt
  return `${a.label} · ${room === null ? 'no usage reading' : `about ${room}% to burn`}${resets ? `, resets ${burnClock(resets)}` : ''}`
}

// The project moved to another account (its chat reloads from there).
function afterMove(projectId: string): void {
  window.dispatchEvent(new Event('vibedeck:reload-state'))
  void openChat(projectId).catch(() => {})
}

// ---- Start ----

export function BurnStartDialog({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const [preview, setPreview] = useState<BurnPreview | null>(null)
  const [account, setAccount] = useState<string | undefined>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [starting, setStarting] = useState(false)
  const now = Date.now()

  // Again for each account you pick: its usage, and whether it can start there.
  useEffect(() => {
    let live = true
    setLoading(true)
    api
      .burnPreview(projectId, account)
      .then((p) => live && setPreview(p))
      .catch((e) => live && setError(errorText(e)))
      .finally(() => live && setLoading(false))
    return () => {
      live = false
    }
  }, [projectId, account])

  const start = async () => {
    if (!preview) return
    setStarting(true)
    setError('')
    try {
      noteBurn(await api.startBurn(projectId, preview.account))
      if (preview.account !== preview.currentAccount) afterMove(projectId)
      openTab(projectId, 'next')
      onClose()
    } catch (e) {
      setError(errorText(e))
      setStarting(false)
    }
  }

  const choices = preview?.accounts ?? []
  const nameOf = (id: string) => choices.find((a) => a.id === id)?.label ?? id
  const moving = !!preview && preview.account !== preview.currentAccount

  const resets = preview?.usage?.session?.resetsAt
  const shown = preview?.runnable.slice(0, 8) ?? []
  return (
    <div className="modal-backdrop" onMouseDown={() => !starting && onClose()}>
      <div className="modal burn-modal" data-test="burn-start" onMouseDown={(e) => e.stopPropagation()}>
        <h2>Burn remaining usage{preview ? ` in ${preview.projectName}` : ''}</h2>
        {!preview && !error && <p className="muted">Checking the next steps and your usage…</p>}
        {preview && (
          <>
            <p>Evani.App works through this project's next steps one after another, as fast as it can, on the stronger models (Opus, or Sonnet at high effort).</p>
            <ul className="burn-points">
              <li>Nothing is committed, pushed, posted or released. Every change is left for you to review at the end.</li>
              <li>Nobody is asked anything while it runs: sensible assumptions are made and noted. Anything that really needs you is put back in the list.</li>
              <li>
                Steps that would post, release, deploy, delete data, send emails or take payments are only taken as far as ready for review: that last part is
                left for you.
              </li>
              <li>It works on the steps listed below, plus any you add while it runs. New steps suggested meanwhile wait for you.</li>
              <li>
                It stops by itself when the list is done, when usage reaches {preview.threshold}%, or when the session resets
                {resets ? ` at ${burnClock(resets)}` : ''}. You can stop it at any time.
              </li>
            </ul>
            {/* The "I'm away" setting as it is now, with a switch (AwayControls.tsx). */}
            <AwayBurnNote />
            {choices.length > 1 && (
              <label className="burn-account">
                <span>Account to burn</span>
                <select data-test="burn-account" value={preview.account} disabled={starting} onChange={(e) => setAccount(e.target.value)}>
                  {choices.map((a) => (
                    <option key={a.id} value={a.id}>
                      {accountOption(a, preview.threshold)}
                      {a.id === preview.currentAccount ? ' (this project is on it)' : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {moving && (
              <div className="info-line small">
                {preview.projectName} runs on {nameOf(preview.currentAccount)} now. Burning {nameOf(preview.account)} moves it there first, and its conversation goes
                along. You can move it back from the summary afterwards.
              </div>
            )}
            <div className="burn-usage">
              {preview.accountLabel && <div className="muted small">{preview.accountLabel}</div>}
              {usageLines(preview.usage, preview.threshold, now).map((line) => (
                <div key={line}>{line}</div>
              ))}
            </div>
            {preview.runnable.length > 0 && (
              <div className="burn-list">
                <div className="burn-list-title">
                  Will run, in order ({preview.runnable.length})
                </div>
                {shown.map((s, i) => (
                  <div key={s.id} className="burn-list-row" title={s.why}>
                    <span className="muted">{i + 1}.</span> <span className="ellipsis">{s.title}</span>
                    {s.heldBack && (
                      <span className="pill burn-held" title={`Only as far as ready for review. ${s.heldBack}`}>
                        you finish
                      </span>
                    )}
                    <span className="pill">{s.workerLabel}</span>
                  </div>
                ))}
                {preview.runnable.length > shown.length && <div className="muted small">and {preview.runnable.length - shown.length} more</div>}
              </div>
            )}
            {preview.cantStart && <div className="info-line">{preview.cantStart}</div>}
          </>
        )}
        {error && <div className="error-line">{error}</div>}
        <div className="row">
          <span className="spacer" />
          <button onClick={onClose} disabled={starting}>
            Cancel
          </button>
          <button className="primary" data-test="burn-start-go" disabled={!preview || loading || !!preview.cantStart || starting} onClick={start}>
            {starting ? (moving ? `Moving to ${nameOf(preview!.account)}…` : 'Starting…') : moving ? `Move and start burning` : 'Start burning'}
          </button>
        </div>
      </div>
    </div>
  )
}

export function BurnButton({ project }: { project: Project }) {
  const burns = useBurns()
  const [open, setOpen] = useState(false)
  const v = burnOf(burns, project.id)
  const burning = !!v && v.phase !== 'ended'
  return (
    <>
      <button
        disabled={burning}
        title={
          burning
            ? 'Burn mode is running in this project'
            : "Use usage you'd otherwise leave on the table: work through these steps one at a time on the stronger models. Nothing is committed; you review it all at the end."
        }
        onClick={() => setOpen(true)}
      >
        Burn remaining usage
      </button>
      {open && <BurnStartDialog projectId={project.id} onClose={() => setOpen(false)} />}
    </>
  )
}

// ---- While it runs ----

function useStop(projectId: string) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const stop = async (mode: 'after-step' | 'now') => {
    setBusy(true)
    setError('')
    try {
      noteBurn(await api.stopBurn(projectId, mode))
    } catch (e) {
      setError(errorText(e))
    }
    setBusy(false)
  }
  // Pause / Resume: the run waits at its step with the project's work (nothing lost), then carries on.
  const pause = async (on: boolean) => {
    setBusy(true)
    setError('')
    try {
      const views = on ? await api.pauseBurn(projectId) : await api.resumeBurn(projectId)
      for (const v of views) noteBurn(v)
    } catch (e) {
      setError(errorText(e))
    }
    setBusy(false)
  }
  return { busy, error, stop, pause }
}

function BurnStatus({ v }: { v: BurnView }) {
  const now = useNow(true)
  const { busy, error, stop, pause } = useStop(v.projectId)
  const room = burnHeadroom(v.usage, v.threshold)
  const ready = v.steps.filter((s) => s.outcome === 'ready').length
  return (
    <div className="burn-status" role="status" data-test="burn-status">
      <div className="burn-status-line">
        {v.phase !== 'paused' && <span className="pause-spinner" />}
        <span className="ellipsis">{burnStatusText(v)}</span>
      </div>
      <div className="burn-status-sub">
        Running {burnDuration(now - v.startedAt)}
        {v.accountName ? ` on ${v.accountName}` : ''}
        {room !== null ? ` · ${room}% left before it stops at ${v.threshold}%` : ''}
        {v.windowResetsAt ? ` · ends at the ${burnClock(v.windowResetsAt)} reset` : ''}
        {ready ? ` · ${ready} ready for review` : ''}
        {v.blocked.length ? ` · ${v.blocked.length} blocked` : ''}
      </div>
      <div className="burn-actions">
        {v.phase === 'paused' ? (
          <button className="text-button" disabled={busy} title="Carry on from the same step, with everything it knew" onClick={() => pause(false)}>
            Resume
          </button>
        ) : (
          <button className="text-button" disabled={busy} title="Pause at a safe point: nothing is lost, and Resume carries on from this step" onClick={() => pause(true)}>
            Pause
          </button>
        )}
        {v.phase === 'running' && (
          <button className="text-button" disabled={busy} title="The current step finishes; nothing new starts" onClick={() => stop('after-step')}>
            Stop after this step
          </button>
        )}
        <button className="text-button" disabled={busy} title="Stop the current step straight away (it goes back in the list)" onClick={() => stop('now')}>
          Stop now
        </button>
      </div>
      {error && <div className="error-line">{error}</div>}
    </div>
  )
}

// ---- The summary ----

function StepRow({ s, projectId }: { s: BurnStepResult; projectId: string }) {
  const [open, setOpen] = useState(false)
  const details = s.assumptions.length + s.files.length
  return (
    <div className="burn-step">
      <div className="burn-step-head">
        <span className="ellipsis burn-step-title" title={s.title}>
          {s.title}
        </span>
        <span className="pill" title={s.workerWhy}>
          {s.worker}
        </span>
        {s.threads.map((t, i) => (
          <button key={t.id} className="link-button small" title={`Show the thread "${t.task}" (its Ready for review card)`} onClick={() => showThread(projectId, t.id)}>
            {s.threads.length > 1 ? `Thread ${i + 1}` : 'Show thread'}
          </button>
        ))}
        {details > 0 && (
          <button className="link-button small" onClick={() => setOpen(!open)}>
            {open ? 'Less' : 'More'}
          </button>
        )}
      </div>
      {s.heldBack && s.outcome === 'ready' && <div className="burn-step-held">{s.heldBack}</div>}
      {s.why && <div className="burn-step-why">{s.why}</div>}
      {open && (
        <div className="burn-step-more">
          {s.assumptions.length > 0 && (
            <>
              <div className="muted small">Questions it would have asked you (it assumed instead):</div>
              <ul>
                {s.assumptions.map((a, i) => (
                  <li key={i}>{a}</li>
                ))}
              </ul>
            </>
          )}
          {s.files.length > 0 && (
            <>
              <div className="muted small">Files it changed:</div>
              <ul className="burn-files">
                {s.files.slice(0, 20).map((f) => (
                  <li key={f}>{f}</li>
                ))}
                {s.files.length > 20 && <li className="muted">and {s.files.length - 20} more</li>}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  )
}

function Group({ title, children, count }: { title: string; count: number; children: React.ReactNode }) {
  if (!count) return null
  return (
    <div className="burn-group">
      <div className="burn-list-title">
        {title} ({count})
      </div>
      {children}
    </div>
  )
}

// The project moved to the account you burned: one click moves it back (and its conversation with it).
function MoveBack({ v, project }: { v: BurnView; project: Project }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (!v.movedFrom || (project.accountId ?? 'default') !== v.account) return null
  const from = v.movedFrom
  const back = async () => {
    setBusy(true)
    setError('')
    try {
      await api.setProjectAccount(v.projectId, from, 'move')
      afterMove(v.projectId)
    } catch (e) {
      setError(errorText(e))
    }
    setBusy(false)
  }
  return (
    <div className="small">
      For the burn, {v.projectName} moved from {v.movedFromName ?? from} to {v.accountName ?? v.account}, and it still runs there.{' '}
      <button className="link-button small" data-test="burn-move-back" disabled={busy} onClick={back}>
        {busy ? 'Moving…' : `Move it back to ${v.movedFromName ?? from}`}
      </button>
      {error && <div className="error-line">{error}</div>}
    </div>
  )
}

function BurnSummary({ v, project }: { v: BurnView; project: Project }) {
  const [error, setError] = useState('')
  const by = (...o: BurnStepResult['outcome'][]) => v.steps.filter((s) => o.includes(s.outcome))
  const ready = by('ready')
  const needs = by('needs-you')
  const short = by('failed', 'stopped', 'paused', 'unfinished')
  const files = [...new Set(v.steps.flatMap((s) => s.files))]
  const dismiss = async () => {
    try {
      setBurns(await api.dismissBurn(v.projectId))
    } catch (e) {
      setError(errorText(e))
    }
  }
  return (
    <div className="burn-summary" data-test="burn-summary">
      <div className="burn-summary-head">
        <strong>Burn finished</strong>
        <span className="muted small ellipsis">
          {burnTally(v)}
          {v.endedAt ? ` · ran ${burnDuration(v.endedAt - v.startedAt)}` : ''}
        </span>
        <span className="spacer" />
        <button className="icon-button small" title="Close this summary" onClick={dismiss}>
          ×
        </button>
      </div>
      <div className="small">
        {burnEndText(v)} Nothing was committed
        {v.uncommitted !== undefined ? `: ${v.uncommitted} file${v.uncommitted === 1 ? ' has' : 's have'} uncommitted changes to review` : ''}.
      </div>
      <MoveBack v={v} project={project} />
      <Group title="Ready for review" count={ready.length}>
        {ready.map((s) => (
          <StepRow key={s.stepId} s={s} projectId={v.projectId} />
        ))}
      </Group>
      <Group title="Needs you (back in the list)" count={needs.length}>
        {needs.map((s) => (
          <StepRow key={s.stepId} s={s} projectId={v.projectId} />
        ))}
      </Group>
      <Group title="Didn't finish" count={short.length}>
        {short.map((s) => (
          <StepRow key={s.stepId} s={s} projectId={v.projectId} />
        ))}
      </Group>
      <Group title="Blocked (not run)" count={v.blocked.length}>
        {v.blocked.slice(0, 12).map((b, i) => (
          <div key={i} className="burn-step-why" title={b.detail}>
            {b.what}
            {b.agent === 'orchestrator' ? ' by the orchestrator' : ' by a worker'}
            {b.step ? ` (${b.step})` : ''}
          </div>
        ))}
      </Group>
      {files.length > 0 && (
        <div className="burn-group">
          <div className="burn-list-title">
            Files changed ({files.length}){' '}
            <button className="link-button small" onClick={() => openTab(v.projectId, 'git')}>
              Open Git
            </button>
          </div>
          <ul className="burn-files">
            {files.slice(0, 12).map((f) => (
              <li key={f}>{f}</li>
            ))}
            {files.length > 12 && <li className="muted">and {files.length - 12} more</li>}
          </ul>
        </div>
      )}
      {error && <div className="error-line">{error}</div>}
    </div>
  )
}

// The Next steps tab: the live status, or the summary once it ends.
export function BurnSection({ project }: { project: Project }) {
  const v = burnOf(useBurns(), project.id)
  if (!v) return null
  return v.phase === 'ended' ? <BurnSummary v={v} project={project} /> : <BurnStatus v={v} />
}

// ---- The sidebar's usage area ----

export function BurnSidebar({ state, onChange }: { state: AppState; onChange: (state: AppState) => void }) {
  const burns = useBurns()
  const [starting, setStarting] = useState<string | null>(null)
  const burning = burns.filter((v) => v.phase !== 'ended')
  const selected = state.projects.find((p) => p.id === state.selectedProjectId)
  const show = async (projectId: string) => {
    localStorage.setItem('projectTab', 'next')
    if (projectId !== state.selectedProjectId) onChange(await api.selectProject(projectId))
    setTimeout(() => openTab(projectId, 'next'), 60)
  }
  return (
    <div className="burn-sidebar">
      {burning.map((v) => (
        <SidebarRow key={v.projectId} v={v} onShow={() => show(v.projectId)} />
      ))}
      {selected && !burning.some((v) => v.projectId === selected.id) && (
        <button
          className="text-button burn-sidebar-start"
          title={`Use leftover usage: work through ${selected.name}'s next steps one at a time on the stronger models. Nothing is committed; you review it all at the end.`}
          onClick={() => setStarting(selected.id)}
        >
          Burn leftover usage…
        </button>
      )}
      {starting && <BurnStartDialog projectId={starting} onClose={() => setStarting(null)} />}
    </div>
  )
}

function SidebarRow({ v, onShow }: { v: BurnView; onShow: () => void }) {
  const { busy, stop, pause } = useStop(v.projectId)
  const index = v.steps.length
  const total = index + v.remaining
  return (
    <div className="burn-sidebar-row" role="status">
      <button className="text-button ellipsis burn-sidebar-text" title={`${burnStatusText(v)}\nClick to see it in Next steps.`} onClick={onShow}>
        {v.phase !== 'paused' && <span className="pause-spinner" />} {v.phase === 'stopping' ? 'Stopping' : v.phase === 'paused' ? 'Paused' : 'Burning'} {v.projectName}
        {v.current ? ` · ${index} of ${total}` : ''}
      </button>
      <button
        className="text-button"
        disabled={busy}
        title={v.phase === 'paused' ? 'Carry on from the same step' : 'Pause at a safe point (nothing is lost)'}
        onClick={() => pause(v.phase !== 'paused')}
      >
        {v.phase === 'paused' ? 'Resume' : 'Pause'}
      </button>
      <button className="text-button" disabled={busy} title={v.phase === 'running' ? 'Stop after the current step' : 'Stop the current step now'} onClick={() => stop(v.phase === 'running' ? 'after-step' : 'now')}>
        Stop
      </button>
    </div>
  )
}
