// Evani Live › Project Setup › Scripts (redesign step 2): this project's simple stream scripts: ordered steps
// (switch scene, wait, play the intro, post in chat, start a saved poll, mic or camera on/off, show or hide the
// branding, and Go live / End stream, which only ever open the review or the confirm on the PC: see
// src/shared/liveShow.ts runScript). A script runs from here, Live Studio, the phone deck or a planned stream.

import { useEffect, useMemo, useState } from 'react'
import type { LiveView } from '../../../shared/liveStream'
import { CHAT_TEXT_MAX, SCRIPTS_MAX, SCRIPT_NAME_MAX, SCRIPT_STEPS_MAX, STEP_KINDS, STEP_NAME, WAIT_MAX_S, newShowId, stepWords, type LiveScript, type ScriptStep } from '../../../shared/liveShow'
import { api } from '../util'
import Dictate from './Dictate'
import type { Act, Busy } from './LiveStudio'

function newStep(kind: ScriptStep['kind'], view: LiveView): ScriptStep {
  switch (kind) {
    case 'scene':
      return { kind, sceneId: view.scene?.scenes[0]?.id ?? 'screen-camera' }
    case 'wait':
      return { kind, seconds: 10 }
    case 'chat':
      return { kind, text: 'Welcome in! 👋' }
    case 'poll':
      return { kind, pollId: view.show?.polls[0]?.id ?? '' }
    case 'mic':
    case 'camera':
    case 'branding':
      return { kind, on: true }
    default:
      return { kind } as ScriptStep
  }
}

/** A running script, in one line, with Stop (Live Studio and the scripts editor). */
export function ScriptRunning({ view, pid, act }: { view: LiveView; pid: string; act: Act }) {
  const run = view.show?.running
  if (!run) return null
  return (
    <div className="lsc-running" role="status" data-test="lsc-running">
      <span className="lsc-running-dot" aria-hidden="true" />
      <span className="lsc-running-words">
        <b className="ellipsis">Running “{run.name}”</b>
        <span className="small ellipsis" title={run.words}>
          Step {run.step + 1}: {run.words}
        </span>
      </span>
      <button type="button" className="small" onClick={() => act('scriptStop', () => api.liveShow(pid, { op: 'stopScript' }), 'Script stopped.')} data-test="lsc-stop">
        ■ Stop
      </button>
    </div>
  )
}

export default function LiveScripts({ view, pid, act, busy }: { view: LiveView; pid: string; act: Act; busy: Busy }) {
  const scripts = view.show?.scripts ?? []
  const polls = view.show?.polls ?? []
  const scenes = view.scene?.scenes ?? []
  const [pick, setPick] = useState<string>(scripts[0]?.id ?? '')
  const saved = scripts.find((s) => s.id === pick)
  const [draft, setDraft] = useState<LiveScript | null>(() => (saved ? structuredClone(saved) : null))
  const savedKey = saved ? JSON.stringify(saved) : ''
  const dirty = !!draft && JSON.stringify(draft) !== savedKey
  // the saved script comes back from main (cleaned): follow it while nothing here is being changed
  useEffect(() => {
    if (saved && (!draft || draft.id !== saved.id || !dirty)) setDraft(structuredClone(saved))
  }, [savedKey]) // eslint-disable-line react-hooks/exhaustive-deps
  const names = useMemo(() => ({ scene: (id: string) => scenes.find((s) => s.id === id)?.name ?? null, poll: (id: string) => polls.find((p) => p.id === id)?.question ?? null }), [scenes, polls])

  const choose = (id: string) => {
    setPick(id)
    const s = scripts.find((x) => x.id === id)
    setDraft(s ? structuredClone(s) : null)
  }
  const make = () => {
    const id = newShowId(scripts.map((s) => s.id), 'script')
    setPick(id)
    setDraft({ id, name: 'Start of stream', steps: [{ kind: 'scene', sceneId: scenes[0]?.id ?? 'screen-camera' }, { kind: 'chat', text: 'We’re live! Say hi in chat 👋' }] })
  }
  const setStep = (i: number, s: ScriptStep) => setDraft((d) => (d ? { ...d, steps: d.steps.map((x, j) => (j === i ? s : x)) } : d))
  const move = (i: number, by: -1 | 1) =>
    setDraft((d) => {
      if (!d) return d
      const j = i + by
      if (j < 0 || j >= d.steps.length) return d
      const steps = [...d.steps]
      ;[steps[i], steps[j]] = [steps[j], steps[i]]
      return { ...d, steps }
    })
  const save = () => draft && act('scriptSave', () => api.liveShow(pid, { op: 'saveScript', value: draft }), 'Script saved for this project.')
  const remove = () =>
    draft &&
    act(
      'scriptSave',
      async () => {
        const r = await api.liveShow(pid, { op: 'scripts', value: scripts.filter((s) => s.id !== draft.id) })
        if (r.ok) choose('')
        return r
      },
      'Script deleted.'
    )
  const running = view.show?.running ?? null
  const run = () => draft && act('script', () => api.liveShow(pid, { op: 'runScript', scriptId: draft.id, from: 'Project Setup' }), `Running “${draft.name}”.`)

  return (
    <div className="lsc" data-test="lsc-scripts">
      <aside className="lsu-card lsc-list" aria-label="Scripts">
        <div className="lpl-cal-head">
          <h3>Scripts</h3>
          <span className="spacer" />
          <button type="button" className="small" disabled={scripts.length >= SCRIPTS_MAX} onClick={make} data-test="lsc-new">
            ＋ New
          </button>
        </div>
        {scripts.length === 0 && !draft && <p className="small muted">No scripts yet. A script runs simple steps for you, like switching scene, posting in chat or starting a poll.</p>}
        {scripts.map((s) => (
          <button key={s.id} type="button" className={`lp-item${pick === s.id ? ' on' : ''}`} onClick={() => choose(s.id)} data-test="lsc-item">
            <span className="ellipsis">{s.name}</span>
            <span className="small muted">
              {s.steps.length} step{s.steps.length === 1 ? '' : 's'}
            </span>
          </button>
        ))}
        {draft && !saved && (
          <button type="button" className="lp-item on">
            <span className="ellipsis">{draft.name || 'New script'}</span>
            <span className="small muted">Not saved yet</span>
          </button>
        )}
      </aside>

      <section className="lsu-card lsc-edit" aria-label="Script" data-test="lsc-editor">
        {!draft ? (
          <p className="muted">Pick a script, or make a new one.</p>
        ) : (
          <>
            <ScriptRunning view={view} pid={pid} act={act} />
            <label className="lsu-row">
              <span className="lsu-label">Name</span>
              <Dictate projectId={pid}><input value={draft.name} maxLength={SCRIPT_NAME_MAX} onChange={(e) => setDraft({ ...draft, name: e.target.value })} data-test="lsc-name" /></Dictate>
            </label>
            <ol className="lsc-steps" data-test="lsc-steps">
              {draft.steps.map((s, i) => (
                <li key={i} className="lsc-step" data-test="lsc-step">
                  <span className="lsc-num" aria-hidden="true">
                    {i + 1}
                  </span>
                  <select value={s.kind} onChange={(e) => setStep(i, newStep(e.target.value as ScriptStep['kind'], view))} aria-label={`Step ${i + 1}`} data-test="lsc-kind">
                    {STEP_KINDS.map((k) => (
                      <option key={k} value={k}>
                        {STEP_NAME[k]}
                      </option>
                    ))}
                  </select>
                  <span className="lsc-arg">
                    {s.kind === 'scene' && (
                      <select value={s.sceneId} onChange={(e) => setStep(i, { kind: 'scene', sceneId: e.target.value })} aria-label="Scene">
                        {!scenes.some((x) => x.id === s.sceneId) && <option value={s.sceneId}>A scene that isn’t there any more</option>}
                        {scenes.map((x) => (
                          <option key={x.id} value={x.id}>
                            {x.name}
                          </option>
                        ))}
                      </select>
                    )}
                    {s.kind === 'wait' && (
                      <span className="lsc-inline">
                        <input type="number" min={1} max={WAIT_MAX_S} value={s.seconds} onChange={(e) => setStep(i, { kind: 'wait', seconds: Math.min(WAIT_MAX_S, Math.max(1, Math.round(Number(e.target.value) || 1))) })} aria-label="Seconds" />
                        <span className="small muted">seconds</span>
                      </span>
                    )}
                    {s.kind === 'chat' && <Dictate projectId={pid}><input value={s.text} maxLength={CHAT_TEXT_MAX} onChange={(e) => setStep(i, { kind: 'chat', text: e.target.value })} aria-label="Chat message" /></Dictate>}
                    {s.kind === 'poll' &&
                      (polls.length ? (
                        <select value={s.pollId} onChange={(e) => setStep(i, { kind: 'poll', pollId: e.target.value })} aria-label="Poll">
                          {!polls.some((p) => p.id === s.pollId) && <option value={s.pollId}>Pick a saved poll</option>}
                          {polls.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.question}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <span className="small muted">Save a poll first (Live Studio › Chat › Poll).</span>
                      ))}
                    {(s.kind === 'mic' || s.kind === 'camera' || s.kind === 'branding') && (
                      <select value={s.on ? 'on' : 'off'} onChange={(e) => setStep(i, { kind: s.kind, on: e.target.value === 'on' })} aria-label="On or off">
                        <option value="on">{s.kind === 'branding' ? 'Show' : 'On'}</option>
                        <option value="off">{s.kind === 'branding' ? 'Hide' : s.kind === 'mic' ? 'Mute' : 'Off'}</option>
                      </select>
                    )}
                    {(s.kind === 'goLive' || s.kind === 'end') && <span className="small muted">{s.kind === 'goLive' ? 'Opens Review & go live; the script waits for your Go live.' : 'Opens the End stream confirm; the script waits for your answer.'}</span>}
                    {s.kind === 'intro' && <span className="small muted">Plays the intro video picked in Stream setup.</span>}
                  </span>
                  <span className="lsc-moves">
                    <button type="button" className="small" disabled={i === 0} onClick={() => move(i, -1)} aria-label="Move up">
                      ↑
                    </button>
                    <button type="button" className="small" disabled={i === draft.steps.length - 1} onClick={() => move(i, 1)} aria-label="Move down">
                      ↓
                    </button>
                    <button type="button" className="small" onClick={() => setDraft({ ...draft, steps: draft.steps.filter((_, j) => j !== i) })} aria-label={`Remove step ${i + 1}`} data-test="lsc-remove-step">
                      ✕
                    </button>
                  </span>
                </li>
              ))}
            </ol>
            <div className="lsc-add">
              <select
                value=""
                disabled={draft.steps.length >= SCRIPT_STEPS_MAX}
                onChange={(e) => e.target.value && setDraft({ ...draft, steps: [...draft.steps, newStep(e.target.value as ScriptStep['kind'], view)] })}
                aria-label="Add a step"
                data-test="lsc-add-step"
              >
                <option value="">＋ Add a step…</option>
                {STEP_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {STEP_NAME[k]}
                  </option>
                ))}
              </select>
              <span className="small muted ellipsis" title={draft.steps.map((s) => stepWords(s, names)).join(' → ')}>
                {draft.steps.map((s) => stepWords(s, names)).join(' → ') || 'No steps yet.'}
              </span>
            </div>
            <div className="ls-modal-foot">
              <button type="button" className="primary" disabled={!dirty || busy.scriptSave} onClick={save} data-test="lsc-save">
                💾 Save script
              </button>
              {saved && (
                <button type="button" className="text-button" disabled={busy.scriptSave} onClick={remove} data-test="lsc-delete">
                  Delete
                </button>
              )}
              <span className="small muted">{dirty ? 'Not saved yet.' : 'Saved for this project.'}</span>
              <span className="spacer" />
              <button type="button" disabled={!saved || dirty || !!running || busy.script || !draft.steps.length} title={dirty ? 'Save it first' : running ? 'A script is already running' : 'Run it now'} onClick={run} data-test="lsc-run">
                ▶ Run
              </button>
            </div>
          </>
        )}
      </section>
    </div>
  )
}
