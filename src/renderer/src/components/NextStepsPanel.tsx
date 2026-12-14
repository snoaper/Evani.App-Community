// Next steps: the project's suggested next steps, as short headers with a
// one-line detail, a rough size, the worker effort that suits it and an
// estimated usage (% of the 5-hour session limit).
//
// The list is reviewed by a cheap Claude call only once work has finished
// (the orchestrator's turn is over and no agents are running), or when you
// click "Review now". You can add, edit, reorder (drag), finish or dismiss
// steps; reviews keep your changes. "Send" hands a step to the orchestrator:
// it leaves the list at once (its work shows in Threads), and comes back if
// the send is cancelled or the work fails (see src/main/nextStepsCore.ts).
// Send doesn't push it into the chat at once: it waits in the chat's send line
// ("Queued · 2nd", removable) and goes when the chat is idle, one at a time, in
// click order (src/main/stepSendQueueCore.ts; memory only).

import { useEffect, useState } from 'react'
import type { Effort, ImageAttachment, NextStep, NextStepsReview, NextStepsState, Project, StepSize, UsageReference } from '../../../shared/types'
import { picturesLabel } from '../../../shared/imageAttach'
import { reviewedWith } from '../../../shared/modelLadder'
import { useImageAttach } from '../useImageAttach'
import { ImageBox, ImagePickButton } from './ImageAttach'
import { api, errorText } from '../util'
import { scheduleMessage } from '../scheduleStore'
import { nextStepMessage, nextStepWorker } from '../../../shared/nextStepNote'
import { WORKER_MODEL_INFO, pickerModels, workerPolicyOf, type WorkerModel, type WorkerPolicy } from '../../../shared/workers'
import Dictate from './Dictate'
import { BurnButton, BurnSection } from './BurnMode'
import { ChainView, TriggerEditor, TriggerLine } from './StepTrigger'
import type { TriggerChange } from '../../../shared/stepTriggers'
import { queuedLabel } from '../../../shared/stepQueueLabel'
import { PLAN_TAG, PLAN_TAG_TITLE } from '../../../shared/savedPlan'

const SIZES: StepSize[] = ['S', 'M', 'L', 'XL']
const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh']
const SIZE_NAMES: Record<StepSize, string> = { S: 'Small', M: 'Medium', L: 'Large', XL: 'Extra large' }

function ago(time: number): string {
  const s = Math.max(0, (Date.now() - time) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

const percent = (n?: number) => (n === undefined ? '?' : `${n.toFixed(2)}%`)

// The worker a step suggests, and the message a step becomes in the chat (shared with EVANI AI).
const stepWorker = nextStepWorker
const stepMessage = (step: NextStep): string => nextStepMessage(step)

// Put text (and the step's pictures) into the chat's message box (ChatPanel listens for this).
function putInChat(projectId: string, text: string, images: ImageAttachment[] = []): void {
  window.dispatchEvent(new CustomEvent('vibedeck:compose', { detail: { projectId, text, ...(images.length ? { images } : {}) } }))
}

function estimateTitle(step: NextStep, ref?: UsageReference): string {
  const lines = [`Estimated usage: ${percent(step.estimate)} of the 5-hour session limit.`]
  const model = step.model ?? 'opus'
  const name = WORKER_MODEL_INFO[model].short
  // That model's own past runs, else Opus's (scaled to the model's price for Sonnet and Haiku).
  const own = model === 'opus' ? undefined : (ref?.byWorkerSize?.[`${model}/${step.effort}/${step.size}`] ?? ref?.byWorker?.[`${model}/${step.effort}`])
  const exact = ref?.bySize[`${step.effort}/${step.size}`]
  const base = ref?.byEffort[step.effort]
  const scaled = model === 'opus' ? '' : `, scaled to ${name}'s price`
  if (own) lines.push(`Past ${name} ${step.effort}-effort runs: median ${percent(own.median)} over ${own.count}.`)
  else if (exact) lines.push(`Past Opus ${step.effort}-effort size ${step.size} runs: median ${percent(exact.median)} over ${exact.count}${scaled}.`)
  else if (base) lines.push(`Past Opus ${step.effort}-effort runs: median ${percent(base.median)} over ${base.count}${scaled}.`)
  if (ref?.calibrating) lines.push('Calibrating: no measured agent runs yet, so this is a rough guess.')
  return lines.join('\n')
}

function reviewLine(review: NextStepsReview): string {
  const cost = [
    review.costUsd !== undefined && `$${review.costUsd.toFixed(4)}`,
    review.percent !== undefined && `${review.percent.toFixed(4)}% of session`,
    review.tokens !== undefined && `${(review.tokens / 1000).toFixed(1)}k tokens`
  ].filter(Boolean)
  return `${review.ok ? review.changes || 'reviewed' : `failed: ${review.error}`}${review.fallback ? ` · ${reviewedWith('Reviewed', review.fallback)}` : ''}${cost.length ? ` · ${cost.join(' · ')}` : ''}`
}

interface Draft {
  title: string
  detail: string
  size: StepSize
  effort: Effort
  model: WorkerModel
}
const emptyDraft: Draft = { title: '', detail: '', size: 'M', effort: 'medium', model: 'opus' }

// `onSave(images)`: the step's pictures as they are now (undefined: Edit couldn't load them, so leave them as they were).
// `loadImages`: Edit's step's pictures, shown to keep or remove.
function StepForm({
  draft,
  onChange,
  onSave,
  onCancel,
  saveLabel,
  loadImages,
  policy
}: {
  draft: Draft
  onChange: (d: Draft) => void
  onSave: (images: ImageAttachment[] | undefined) => void
  onCancel: () => void
  saveLabel: string
  loadImages?: () => Promise<ImageAttachment[]>
  policy: WorkerPolicy // the project's worker models: Fable is listed while it's on
}) {
  // Pictures for the worker (paste, drop, +): they go with the step when it's sent.
  const attach = useImageAttach()
  const [loaded, setLoaded] = useState(!loadImages)
  useEffect(() => {
    if (!loadImages) return
    let live = true
    loadImages()
      .then((list) => {
        if (!live) return
        attach.addAttachments(list)
        setLoaded(true)
      })
      .catch((e) => live && attach.setError(`This step's pictures couldn't be loaded, so they stay as they are: ${errorText(e)}`))
    return () => {
      live = false
    }
  }, [])
  return (
    <form
      className="step-form"
      onClick={(e) => e.stopPropagation()}
      onSubmit={(e) => {
        e.preventDefault()
        if (attach.adding) return attach.setError('Still adding your pictures; save again in a moment.')
        onSave(loaded ? attach.payload() : undefined)
      }}
    >
      <ImageBox attach={attach}>
        <Dictate>
          <input autoFocus required placeholder="Header, e.g. Add tests for the Git tab" value={draft.title} onChange={(e) => onChange({ ...draft, title: e.target.value })} onPaste={attach.onPaste} />
        </Dictate>
        <Dictate>
          <textarea rows={4} placeholder="Detail: what should be done and why (paste or drop pictures here too)" value={draft.detail} onChange={(e) => onChange({ ...draft, detail: e.target.value })} onPaste={attach.onPaste} />
        </Dictate>
      </ImageBox>
      <div className="row">
        <ImagePickButton attach={attach} />
        <select value={draft.size} onChange={(e) => onChange({ ...draft, size: e.target.value as StepSize })} title="Rough size">
          {SIZES.map((s) => (
            <option key={s} value={s}>
              {SIZE_NAMES[s]}
            </option>
          ))}
        </select>
        <select value={draft.model} onChange={(e) => onChange({ ...draft, model: e.target.value as WorkerModel })} title="Worker model">
          {pickerModels(policy, draft.model).map((m) => (
            <option key={m} value={m}>
              {WORKER_MODEL_INFO[m].short}
            </option>
          ))}
        </select>
        <select value={draft.effort} onChange={(e) => onChange({ ...draft, effort: e.target.value as Effort })} title="Worker effort">
          {EFFORTS.map((x) => (
            <option key={x} value={x}>
              {x} effort
            </option>
          ))}
        </select>
        <span className="spacer" />
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary">
          {saveLabel}
        </button>
      </div>
    </form>
  )
}

export default function NextStepsPanel({ project }: { project: Project }) {
  const [state, setState] = useState<NextStepsState | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('') // e.g. a saved plan's card was reopened in the chat
  const [, setTick] = useState(0)
  const [adding, setAdding] = useState<Draft | null>(null)
  const [editing, setEditing] = useState<{ id: string; draft: Draft } | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [dragging, setDragging] = useState<string | null>(null)
  const [triggering, setTriggering] = useState<string | null>(null) // the step whose "Start…" editor is open
  const [open, setOpen] = useState({ done: false, dismissed: false, reviews: false })

  useEffect(() => {
    api.getNextSteps(project.id).then(setState).catch((e) => setError(errorText(e)))
    const off = api.onNextSteps((id, next) => id === project.id && setState(next))
    // Keep "Last reviewed" fresh.
    const timer = setInterval(() => setTick((n) => n + 1), 30_000)
    return () => {
      off()
      clearInterval(timer)
    }
  }, [project.id])

  const run = async (action: () => Promise<NextStepsState>) => {
    setError('')
    try {
      setState(await action())
    } catch (e) {
      setError(errorText(e))
    }
  }

  if (!state) return <div className="next-steps">{error ? <div className="error-line">{error}</div> : <p className="muted">Loading…</p>}</div>

  const steps = state.steps.filter((s) => s.status === 'open')
  const done = state.steps.filter((s) => s.status === 'done')
  const dismissed = state.steps.filter((s) => s.status === 'dismissed')
  const sent = state.steps.filter((s) => s.status === 'sent')
  // Older closed steps kept in the archive (each kind keeps its newest 200 here): counted, not listed.
  const archived = state.archived ?? { done: 0, dismissed: 0, sent: 0 }
  const archivedNote = (n: number) =>
    n > 0 ? (
      <div key="archived" className="thread-sub muted" style={{ padding: '4px 8px' }}>
        {`+ ${n} older, kept in the archive`}
      </div>
    ) : null
  const lastReview = state.reviews[0]
  const lastOk = state.reviews.find((r) => r.ok)
  const ref = state.reference

  // Send puts it in the chat's line; it leaves this list only when it is handed over (an idle chat takes it at once).
  const queuedIds = state.sendQueue ?? []
  // A saved plan (the prompt engineer card's "Add to next steps") reopens its brief card in the chat instead.
  const send = (step: NextStep) => {
    setNotice(step.plan ? `“${step.title}” is open as a brief card in the chat. Check it there, then Confirm & start.` : '')
    return run(() => api.enqueueNextStep(project.id, step.id))
  }
  const unqueue = (step: NextStep) => run(() => api.unqueueNextStep(project.id, step.id))

  // A step's start trigger (the PC checks it and refuses loops; the editor shows that error).
  const setTrigger = async (step: NextStep, change: TriggerChange) => setState(await api.setNextStepTrigger(project.id, step.id, change))

  // Drag a step onto another to move it there.
  const drop = (targetId: string) => {
    if (!dragging || dragging === targetId) return
    const ids = steps.map((s) => s.id).filter((id) => id !== dragging)
    ids.splice(ids.indexOf(targetId) + (steps.findIndex((s) => s.id === dragging) < steps.findIndex((s) => s.id === targetId) ? 1 : 0), 0, dragging)
    setDragging(null)
    run(() => api.reorderNextSteps(project.id, ids))
  }

  const toggle = (key: keyof typeof open) => setOpen((o) => ({ ...o, [key]: !o[key] }))
  const section = (key: keyof typeof open, title: string, count: number, body: React.ReactNode) => (
    <div className="thread-section">
      <button className="thread-section-header" onClick={() => toggle(key)}>
        <span className="chevron">{open[key] ? '▾' : '▸'}</span>
        {title} <span className="muted">{count}</span>
      </button>
      {open[key] && body}
    </div>
  )

  const closedRow = (step: NextStep) => (
    <div key={step.id} className="step closed">
      <div className="thread-main">
        <div className="step-title">{step.title}</div>
        <div className="thread-sub">
          {step.status === 'done'
            ? `Done ${step.doneBy === 'review' ? '(spotted by review) ' : step.doneBy === 'claude' ? 'by the agent ' : ''}${step.doneAt ? ago(step.doneAt) : ''}`
            : `Dismissed${step.doneBy === 'claude' ? ` by the agent ${step.doneAt ? ago(step.doneAt) : ''}` : ''}`}
          {step.status === 'done' && step.estimate !== undefined && ` · estimated ~${percent(step.estimate)}`}
          {step.actual !== undefined && ` · used ${percent(step.actual)} over ${step.actualRuns} agent run${step.actualRuns === 1 ? '' : 's'}`}
          {step.actual === undefined && step.actualRuns ? ` · ${step.actualRuns} agent run${step.actualRuns === 1 ? '' : 's'} (usage not measured yet)` : ''}
        </div>
      </div>
      <button className="icon-button small" title="Back to the list" onClick={() => run(() => api.setNextStepStatus(project.id, step.id, 'open'))}>
        ↺
      </button>
    </div>
  )

  return (
    <div className="next-steps">
      <div className="next-steps-header">
        <div className="thread-main">
          <h2>Next steps</h2>
          <div className="muted small" title={lastReview ? `Last review: ${new Date(lastReview.at).toLocaleString()}\n${reviewLine(lastReview)}` : undefined}>
            {state.reviewing
              ? 'Reviewing…'
              : lastOk
                ? `Last reviewed ${ago(lastOk.at)}${lastOk.costUsd !== undefined ? ` · cost $${lastOk.costUsd.toFixed(4)}` : ''}${lastOk.percent !== undefined ? ` (${lastOk.percent.toFixed(4)}%)` : ''}`
                : 'Not reviewed yet. Reviews run by themselves once work finishes.'}
          </div>
        </div>
        {/* Burn mode: the list one step at a time with spare usage, nothing committed (BurnMode.tsx). */}
        {steps.length > 0 && <BurnButton project={project} />}
        <button onClick={() => setAdding(adding ? null : emptyDraft)}>{adding ? 'Cancel' : 'Add step'}</button>
        <button
          className="primary"
          disabled={state.reviewing}
          title="Review the list now with a quick, cheap Claude call (it also runs by itself whenever work finishes)"
          onClick={() => run(() => api.reviewNextSteps(project.id))}
        >
          {state.reviewing ? 'Reviewing…' : 'Review now'}
        </button>
      </div>

      <BurnSection project={project} />
      {error && <div className="error-line">{error}</div>}
      {notice && !error && <div className="info-line small">{notice}</div>}
      {state.sendError && !error && <div className="error-line">A step couldn't be sent and is back in the list: {state.sendError}</div>}
      {lastReview && !lastReview.ok && !error && <div className="error-line">Last review failed: {lastReview.error}</div>}
      {/* Its first-choice model was off or out of reach and a dearer switched-on one did it (REPO-30). */}
      {lastReview?.ok && lastReview.fallback && !state.reviewing && (
        <div className="info-line small" data-testid="next-steps-fallback-note">{reviewedWith('Reviewed', lastReview.fallback)}.</div>
      )}
      {ref?.calibrating && (
        <div className="info-line small" title="Estimates come from what past agent runs of the same effort and size used, once their usage can be measured.">
          Calibrating: usage estimates are rough guesses until some agent runs have been measured
          {ref.note ? ` (${ref.note})` : ''}.
        </div>
      )}

      {adding && (
        <StepForm
          draft={adding}
          onChange={setAdding}
          onCancel={() => setAdding(null)}
          saveLabel="Add"
          policy={workerPolicyOf(project)}
          onSave={(images) => {
            const draft = adding
            setAdding(null)
            run(() => api.addNextStep(project.id, draft, images ?? []))
          }}
        />
      )}

      <ChainView steps={state.steps} />

      <div className="step-list">
        {steps.map((step, i) => {
          const isOpen = expanded === step.id
          if (editing?.id === step.id) {
            return (
              <StepForm
                key={step.id}
                draft={editing.draft}
                onChange={(draft) => setEditing({ id: step.id, draft })}
                onCancel={() => setEditing(null)}
                saveLabel="Save"
                policy={workerPolicyOf(project)}
                loadImages={step.images ? () => api.nextStepImages(project.id, step.id) : undefined}
                onSave={(images) => {
                  const changes = editing.draft
                  setEditing(null)
                  run(() => api.editNextStep(project.id, step.id, changes, images))
                }}
              />
            )
          }
          return (
            <div
              key={step.id}
              className={['step', isOpen && 'open', dragging === step.id && 'dragging'].filter(Boolean).join(' ')}
              draggable
              onDragStart={(e) => {
                setDragging(step.id)
                e.dataTransfer.effectAllowed = 'move'
              }}
              onDragEnd={() => setDragging(null)}
              onDragOver={(e) => dragging && e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault()
                drop(step.id)
              }}
              onClick={() => setExpanded(isOpen ? null : step.id)}
            >
              <span className="step-handle" title="Drag to reorder">
                ⋮⋮
              </span>
              <span className="step-rank">{i + 1}</span>
              <div className="thread-main">
                <div className="step-title">
                  {step.title}
                  {step.plan && (
                    <span className="pill plan-tag" title={PLAN_TAG_TITLE}>
                      {PLAN_TAG}
                    </span>
                  )}
                  {(step.edited || step.source === 'you') && (
                    <span className="muted small" title={step.addedBy === 'claude' && !step.edited ? 'Added by the agent; reviews keep its wording' : 'You wrote or edited this; reviews keep your wording'}>
                      ✎
                    </span>
                  )}
                </div>
                <div className="thread-sub" title={step.detail}>
                  {step.plan ? step.plan.result.brief.goal : step.detail}
                  {step.images ? <span className="muted" title="Pictures that go with this step when it's sent"> · {picturesLabel(step.images)}</span> : null}
                </div>
                {queuedIds.includes(step.id) && (
                  <div className="muted small step-queued" onClick={(e) => e.stopPropagation()}>
                    <span title="Waiting for the chat to finish its turn; it goes by itself, one step at a time, in the order you sent them">{queuedLabel(queuedIds.indexOf(step.id) + 1)}</span>{' '}
                    <button className="link-button" title="Take it out of the line; it stays in this list" onClick={() => unqueue(step)}>
                      Remove
                    </button>
                  </div>
                )}
                {step.returnedAt && (
                  <div className="muted small" title={`Back ${ago(step.returnedAt)}: the send was cancelled, or the work it started failed or was stopped.`}>
                    Sent, but didn't finish; back in the list
                  </div>
                )}
                <TriggerLine step={step} steps={state.steps} onChange={(change) => run(() => api.setNextStepTrigger(project.id, step.id, change))} />
                {triggering === step.id && (
                  <TriggerEditor
                    projectId={project.id}
                    step={step}
                    steps={state.steps}
                    onCancel={() => setTriggering(null)}
                    onSave={async (change) => {
                      await setTrigger(step, change)
                      setTriggering(null)
                    }}
                  />
                )}
                {isOpen && step.plan && (
                  <pre className="step-plan-text" onClick={(e) => e.stopPropagation()}>
                    {step.detail}
                  </pre>
                )}
                {isOpen && (
                  <div className="step-actions" onClick={(e) => e.stopPropagation()}>
                    <button
                      onClick={async () => {
                        let images: ImageAttachment[] = []
                        if (step.images) {
                          images = await api.nextStepImages(project.id, step.id).catch(() => [])
                          if (images.length < step.images) setError("This step's pictures couldn't be read, so only its words went to the chat box.")
                        }
                        putInChat(project.id, stepMessage(step), images)
                      }}
                      title="Put this step in the chat's message box to edit before sending (it leaves this list once you send it)">
                      Put in chat box
                    </button>
                    <button
                      title={`Send this step to the orchestrator later: at a time, after your usage resets, when the project is idle…${step.images ? " (its pictures aren't included in a schedule; use Start… to keep them)" : ''}`}
                      onClick={() => scheduleMessage({ projectId: project.id, prompt: stepMessage(step), name: step.title, effort: step.effort })}
                    >
                      Schedule…
                    </button>
                    <button
                      data-trig="open"
                      title="Start this step by itself: at a time, after threads finish, or after other next steps (a chain)"
                      onClick={() => setTriggering(triggering === step.id ? null : step.id)}
                    >
                      {step.trigger && step.trigger.state !== 'started' ? 'Change start…' : 'Start…'}
                    </button>
                    <button onClick={() => setEditing({ id: step.id, draft: { title: step.title, detail: step.detail, size: step.size, effort: step.effort, model: step.model ?? 'opus' } })}>
                      Edit
                    </button>
                  </div>
                )}
              </div>
              <span className="pill" title={`Size: ${SIZE_NAMES[step.size]}`}>
                {step.size}
              </span>
              <span className="pill" title={`Suggested worker: ${stepWorker(step).name} (${WORKER_MODEL_INFO[step.model ?? 'opus'].label}, ${step.effort} effort)`}>
                {WORKER_MODEL_INFO[step.model ?? 'opus'].short} · {step.effort}
              </span>
              <span className={ref?.calibrating || step.estimate === undefined ? 'pill estimate calibrating' : 'pill estimate'} title={estimateTitle(step, ref)}>
                ~{percent(step.estimate)}
              </span>
              <button
                className="icon-button small"
                disabled={queuedIds.includes(step.id)}
                title={
                  queuedIds.includes(step.id)
                    ? 'Already in the line; it goes when the chat is idle'
                    : step.plan
                      ? 'Reopen this brief on a card in the chat so you can check it first. Nothing starts until you confirm it there.'
                      : 'Send to the orchestrator: it goes when the chat is idle, one step at a time (it leaves this list then; its work shows in Threads)'
                }
                onClick={(e) => {
                  e.stopPropagation()
                  send(step)
                }}
              >
                ↑
              </button>
              <button
                className="icon-button small"
                title="Done"
                onClick={(e) => {
                  e.stopPropagation()
                  run(() => api.setNextStepStatus(project.id, step.id, 'done'))
                }}
              >
                ✓
              </button>
              <button
                className="icon-button small"
                title="Dismiss (reviews won't suggest it again)"
                onClick={(e) => {
                  e.stopPropagation()
                  run(() => api.setNextStepStatus(project.id, step.id, 'dismissed'))
                }}
              >
                ×
              </button>
            </div>
          )
        })}
        {!steps.length && !adding && (
          <p className="thread-empty">
            No next steps yet. When the orchestrator and its agents finish some work, a quick review suggests what to do next. You can also add your own.
          </p>
        )}
      </div>

      {sent.length + archived.sent > 0 && (
        <button
          className="link-button"
          style={{ margin: '6px 0', alignSelf: 'flex-start' }}
          title="Steps you sent to the orchestrator. Their work is in Threads (resolved once finished)."
          onClick={() => window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { projectId: project.id, tab: 'threads' } }))}
        >
          {sent.length + archived.sent} sent · see Threads
        </button>
      )}
      {done.length > 0 && section('done', 'Done', done.length + archived.done, [...done.map(closedRow), archivedNote(archived.done)])}
      {dismissed.length > 0 && section('dismissed', 'Dismissed', dismissed.length + archived.dismissed, [...dismissed.map(closedRow), archivedNote(archived.dismissed)])}
      {state.reviews.length > 0 &&
        section(
          'reviews',
          'Reviews',
          state.reviews.length,
          state.reviews.map((r) => (
            <div key={r.at} className="step closed" title={r.model ? `Model: ${r.model}` : undefined}>
              <div className="thread-main">
                <div className="thread-sub">
                  {new Date(r.at).toLocaleString()} · {r.trigger === 'auto' ? 'after work finished' : 'Review now'}
                </div>
                <div className="thread-sub">{reviewLine(r)}</div>
              </div>
            </div>
          ))
        )}
    </div>
  )
}
