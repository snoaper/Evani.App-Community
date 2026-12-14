// Settings › Accounts › Local models and tools: every local model or tool added to Evani.App, with
// its usage policy in plain words (Can do / Not for, and what to use instead / Limits / Licence).
// Evani.App checks that policy itself before a helper uses one (src/shared/usagePolicy.ts,
// src/main/localGenerators.ts): a job it isn't for is refused, an unclear one asks the user first.
// Here the user reads it, edits it, reads a linked file again (Refresh from file), switches a tool
// on or off for helpers, and stops the clip being made. Docs: docs/local-tools.md.

import { useEffect, useState } from 'react'
import ModelConnectionForm from './ModelConnectionForm'
import type { LocalGeneratorView, LocalModelPolicyView, LocalToolsView } from '../../../shared/localGenerators'
import { insteadParts, licenceWords, limitsWords, type PolicyCanDo, type PolicyCannotDo, type UsagePolicy } from '../../../shared/usagePolicy'
import { api } from '../util'
import Dictate from './Dictate'
import { SettingGroup, Toggle } from './SettingRow'
import '../localModels.css'

const trimEnd = (s: string) => s.replace(/[.\s]+$/, '')

function PolicyView({ policy }: { policy: UsagePolicy | undefined }) {
  if (!policy) return <p className="lm-none">No usage policy yet: helpers have to ask you before each use.</p>
  const limits = limitsWords(policy.limits)
  const licence = licenceWords(policy)
  return (
    <dl className="lm-policy">
      <dt>Can do</dt>
      <dd>
        <ul>
          {policy.canDo.map((r, i) => (
            <li key={i}>
              {trimEnd(r.job)}
              {r.note && <span className="lm-note"> ({trimEnd(r.note)})</span>}
            </li>
          ))}
        </ul>
      </dd>
      {policy.cannotDo.length > 0 && (
        <>
          <dt>Not for</dt>
          <dd>
            <ul>
              {policy.cannotDo.map((r, i) => (
                <li key={i}>
                  {trimEnd(r.reason)}
                  {r.content && <span className="lm-note"> (also checked in the prompt)</span>}
                  {r.useInstead && (
                    <span className="lm-instead">
                      {' '}
                      {insteadParts(r.useInstead).label}: {insteadParts(r.useInstead).text}.
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </dd>
        </>
      )}
      {limits.length > 0 && (
        <>
          <dt>Limits</dt>
          <dd>
            <ul>
              {limits.map((l, i) => (
                <li key={i}>{l}</li>
              ))}
            </ul>
          </dd>
        </>
      )}
      {licence && (
        <>
          <dt>Licence</dt>
          <dd>{licence}.</dd>
        </>
      )}
    </dl>
  )
}

// ---- The edit form ----

interface CanRow {
  key: number
  job: string
  orig?: PolicyCanDo
}
interface NotRow {
  key: number
  reason: string
  useInstead: string
  content: boolean
  orig?: PolicyCannotDo
}
interface Draft {
  can: CanRow[]
  not: NotRow[]
  oneAtATime: boolean
  wholeGpu: boolean
  typicalRun: string
  maxSeconds: string
  notes: string
  licenceName: string
  licenceNote: string
}

let nextKey = 1
const draftOf = (p: UsagePolicy | undefined): Draft => ({
  can: (p?.canDo.length ? p.canDo : [{ job: '' }]).map((r) => ({
    key: nextKey++,
    job: r.job,
    ...(r.job ? { orig: r } : {})
  })),
  not: (p?.cannotDo ?? []).map((r) => ({
    key: nextKey++,
    reason: r.reason,
    useInstead: r.useInstead,
    content: r.content === true,
    orig: r
  })),
  oneAtATime: p?.limits.concurrency === 1,
  wholeGpu: !!p?.limits.gpuHeavy,
  typicalRun: p?.limits.typicalRun ?? '',
  maxSeconds: p?.limits.maxSeconds ? String(p.limits.maxSeconds) : '',
  notes: (p?.limits.notes ?? []).join('\n'),
  licenceName: p?.license_name ?? '',
  licenceNote: p?.licenseNote ?? ''
})

// The row with its "Also check the prompt" tick as the user left it.
function withContent(row: PolicyCannotDo, content: boolean): PolicyCannotDo {
  const { content: _was, ...rest } = row
  return content ? { ...rest, content: true } : rest
}

// The policy the form describes. Rows whose words weren't changed keep their trigger words and
// examples; new or reworded rows are the user's own (kept when the linked file is read again).
function policyOf(d: Draft, name: string, before: UsagePolicy | undefined): UsagePolicy {
  const canDo: PolicyCanDo[] = d.can.filter((r) => r.job.trim()).map((r) => (r.orig && r.orig.job === r.job.trim() ? r.orig : { job: r.job.trim(), own: true }))
  const cannotDo: PolicyCannotDo[] = d.not
    .filter((r) => r.reason.trim())
    .map((r) =>
      r.orig && r.orig.reason === r.reason.trim()
        ? { ...withContent(r.orig, r.content), useInstead: r.useInstead.trim() }
        : {
            reason: r.reason.trim(),
            useInstead: r.useInstead.trim(),
            match: [],
            ...(r.content ? { content: true } : {}),
            own: true
          }
    )
  const secs = Number(d.maxSeconds)
  const { concurrency: _c, gpuHeavy: _g, typicalRun: _t, maxSeconds: _m, notes: _n, ...otherLimits } = before?.limits ?? {}
  const notes = d.notes
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
  const { license_name: _ln, licenseNote: _lnote, ...rest } = before ?? ({} as Partial<UsagePolicy>)
  return {
    ...rest,
    title: before?.title ?? name,
    canDo,
    cannotDo,
    limits: {
      ...otherLimits,
      ...(d.oneAtATime ? { concurrency: 1 } : before?.limits.concurrency && before.limits.concurrency > 1 ? { concurrency: before.limits.concurrency } : {}),
      ...(d.wholeGpu ? { gpuHeavy: true } : {}),
      ...(d.typicalRun.trim() ? { typicalRun: d.typicalRun.trim() } : {}),
      ...(d.maxSeconds.trim() && Number.isFinite(secs) && secs > 0 ? { maxSeconds: secs } : {}),
      ...(notes.length ? { notes } : {})
    },
    ...(d.licenceName.trim()
      ? {
          license_name: d.licenceName.trim(),
          license: before?.license ?? 'other'
        }
      : {}),
    ...(d.licenceNote.trim() ? { licenseNote: d.licenceNote.trim() } : {})
  }
}

function PolicyForm({ id, name, policy, onDone }: { id: string; name: string; policy: UsagePolicy | undefined; onDone: (warnings: string[]) => void }) {
  const [d, setD] = useState<Draft>(() => draftOf(policy))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)
  const set = (patch: Partial<Draft>) => setD((x) => ({ ...x, ...patch }))
  const save = async (clear = false) => {
    setBusy(true)
    setError('')
    try {
      const r = await api.setLocalToolPolicy(id, clear ? null : policyOf(d, name, policy))
      if (r.ok) onDone(r.warnings)
      else setError(r.error)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const field = `lm-${id}`
  return (
    <form
      className="lm-form"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <fieldset>
        <legend>Can do</legend>
        <p className="lm-help">The jobs it is really good at, a few words each.</p>
        {d.can.map((r, i) => (
          <div className="lm-row" key={r.key}>
            <Dictate>
              <input
                aria-label={`Job ${i + 1} it can do`}
                value={r.job}
                placeholder="e.g. Short video clips from a text prompt"
                onChange={(e) =>
                  set({
                    can: d.can.map((x) => (x.key === r.key ? { ...x, job: e.target.value } : x))
                  })
                }
              />
            </Dictate>
            <button type="button" className="lm-remove" title="Remove this job" aria-label="Remove this job" onClick={() => set({ can: d.can.filter((x) => x.key !== r.key) })}>
              ×
            </button>
          </div>
        ))}
        <button type="button" className="lm-add" onClick={() => set({ can: [...d.can, { key: nextKey++, job: '' }] })}>
          + Add a job
        </button>
      </fieldset>

      <fieldset>
        <legend>Not for</legend>
        <p className="lm-help">
          Jobs a helper asks for that it can’t do well. Each is refused, with what to use instead. Tick “Also check the prompt” to refuse it when the prompt itself asks for it, not only the stated
          purpose.
        </p>
        {d.not.map((r, i) => (
          <div className="lm-row lm-row-two" key={r.key}>
            <Dictate>
              <input
                aria-label={`Thing ${i + 1} it is not for`}
                value={r.reason}
                placeholder="e.g. Still images, logos, icons"
                onChange={(e) =>
                  set({
                    not: d.not.map((x) => (x.key === r.key ? { ...x, reason: e.target.value } : x))
                  })
                }
              />
            </Dictate>
            <Dictate>
              <input
                aria-label={`What to use instead of it for thing ${i + 1}`}
                value={r.useInstead}
                placeholder="Use instead, e.g. an image model"
                onChange={(e) =>
                  set({
                    not: d.not.map((x) => (x.key === r.key ? { ...x, useInstead: e.target.value } : x))
                  })
                }
              />
            </Dictate>
            <button type="button" className="lm-remove" title="Remove this" aria-label="Remove this" onClick={() => set({ not: d.not.filter((x) => x.key !== r.key) })}>
              ×
            </button>
            <label className="lm-check lm-row-check" title="Also refuse it when the prompt itself asks for this, even if the stated purpose sounds harmless">
              <input
                type="checkbox"
                aria-label={`Also check the prompt for thing ${i + 1}`}
                checked={r.content}
                onChange={(e) =>
                  set({
                    not: d.not.map((x) => (x.key === r.key ? { ...x, content: e.target.checked } : x))
                  })
                }
              />{' '}
              Also check the prompt
            </label>
          </div>
        ))}
        <button
          type="button"
          className="lm-add"
          onClick={() =>
            set({
              not: [...d.not, { key: nextKey++, reason: '', useInstead: '', content: false }]
            })
          }
        >
          + Add something it isn’t for
        </button>
      </fieldset>

      <fieldset>
        <legend>Limits</legend>
        <label className="lm-check">
          <input type="checkbox" checked={d.oneAtATime} onChange={(e) => set({ oneAtATime: e.target.checked })} /> One job at a time
        </label>
        <label className="lm-check">
          <input type="checkbox" checked={d.wholeGpu} onChange={(e) => set({ wholeGpu: e.target.checked })} /> Uses the whole graphics card
        </label>
        <label className="lm-field" htmlFor={`${field}-run`}>
          How long a job takes
          <Dictate>
            <input id={`${field}-run`} value={d.typicalRun} placeholder="e.g. minutes to hours per clip" onChange={(e) => set({ typicalRun: e.target.value })} />
          </Dictate>
        </label>
        <label className="lm-field" htmlFor={`${field}-secs`}>
          Longest output, in seconds
          <input id={`${field}-secs`} type="number" min={0} step="any" value={d.maxSeconds} placeholder="no limit" onChange={(e) => set({ maxSeconds: e.target.value })} />
        </label>
        <label className="lm-field" htmlFor={`${field}-notes`}>
          Other notes, one per line
          <Dictate>
            <textarea id={`${field}-notes`} rows={3} value={d.notes} onChange={(e) => set({ notes: e.target.value })} />
          </Dictate>
        </label>
      </fieldset>

      <fieldset>
        <legend>Licence</legend>
        <label className="lm-field" htmlFor={`${field}-lic`}>
          Name
          <Dictate>
            <input id={`${field}-lic`} value={d.licenceName} placeholder="e.g. LTX-2 Community License" onChange={(e) => set({ licenceName: e.target.value })} />
          </Dictate>
        </label>
        <label className="lm-field" htmlFor={`${field}-licnote`}>
          What it allows
          <Dictate>
            <input id={`${field}-licnote`} value={d.licenceNote} placeholder="e.g. free for personal use" onChange={(e) => set({ licenceNote: e.target.value })} />
          </Dictate>
        </label>
      </fieldset>

      {error && (
        <p className="lm-error" role="alert">
          {error}
        </p>
      )}
      <div className="lm-actions">
        <button type="submit" className="primary" disabled={busy}>
          Save
        </button>
        <button type="button" disabled={busy} onClick={() => onDone([])}>
          Cancel
        </button>
        {policy && !confirmClear && (
          <>
            <span className="spacer" />
            <button type="button" disabled={busy} title="With no policy, helpers have to ask you before each use" onClick={() => setConfirmClear(true)}>
              Clear policy
            </button>
          </>
        )}
      </div>
      {confirmClear && (
        <div className="lm-confirm" role="alert">
          <span>Clear {name}’s usage policy? Helpers will then have to ask you before each use.</span>
          <button type="button" className="danger" disabled={busy} onClick={() => void save(true)}>
            Clear it
          </button>
          <button type="button" disabled={busy} onClick={() => setConfirmClear(false)}>
            Keep it
          </button>
        </div>
      )}
    </form>
  )
}

// ---- One card per model or tool ----

function ToolCard({ id, name, kind, detail, policy, generator }: { id: string; name: string; kind: string; detail?: string; policy?: UsagePolicy; generator?: LocalGeneratorView }) {
  const [editing, setEditing] = useState(false)
  const [message, setMessage] = useState<{
    text: string
    bad?: boolean
    list?: string[]
  } | null>(null)
  const [busy, setBusy] = useState(false)
  const [stopping, setStopping] = useState('')
  // A good-news note clears itself after a few seconds; problems stay until the next action.
  useEffect(() => {
    if (!message || message.bad) return
    const t = setTimeout(() => setMessage(null), 5000)
    return () => clearTimeout(t)
  }, [message])
  // The Stop button is back once that job is no longer the running one.
  useEffect(() => {
    if (stopping && generator?.jobId !== stopping) setStopping('')
  }, [generator?.jobId, stopping])
  const stop = async (jobId: string) => {
    setStopping(jobId)
    setMessage(null)
    try {
      await api.cancelLocalToolJob(jobId)
    } catch (e) {
      setStopping('')
      setMessage({
        text: `Couldn’t stop it: ${(e as Error).message}`,
        bad: true
      })
    }
  }
  const setOffered = async (on: boolean) => {
    setMessage(null)
    try {
      await api.setLocalToolEnabled(id, on)
    } catch (e) {
      setMessage({
        text: `Couldn’t switch it ${on ? 'on' : 'off'}: ${(e as Error).message}`,
        bad: true
      })
    }
  }
  const refresh = async () => {
    setBusy(true)
    setMessage(null)
    try {
      const r = await api.refreshLocalToolPolicy(id)
      setMessage(r.ok ? { text: 'Read again from its file.' } : { text: r.error, bad: true })
    } catch (e) {
      setMessage({ text: (e as Error).message, bad: true })
    } finally {
      setBusy(false)
    }
  }
  const fileName = policy?.source ? policy.source.split(/[\\/]/).pop() : ''
  return (
    <article className="lm-card" data-tool={id}>
      <header className="lm-head">
        <div className="lm-title">
          <strong>{name}</strong>
          <span className="lm-kind">{kind}</span>
          {generator && !generator.installed && <span className="lm-missing">Not found on this PC</span>}
        </div>
        {detail && <div className="lm-detail">{detail}</div>}
        {generator && (
          <label className="lm-offer" title="Let helpers use it (they still follow its usage policy)">
            <span>Offer to helpers</span>
            <Toggle id={`localTool-${id}`} checked={generator.enabled} disabled={!generator.installed && !generator.enabled} onChange={(on) => void setOffered(on)} />
          </label>
        )}
      </header>

      {generator?.activity && (
        <div className="lm-activity">
          <span>
            {generator.activity}
            {generator.queued ? ` · ${generator.queued} waiting` : ''}
          </span>
          {generator.jobId && (
            <button type="button" className="danger" disabled={stopping === generator.jobId} onClick={() => void stop(generator.jobId as string)}>
              {stopping === generator.jobId ? 'Stopping…' : 'Stop'}
            </button>
          )}
        </div>
      )}

      {editing ? (
        <PolicyForm
          id={id}
          name={name}
          policy={policy}
          onDone={(warnings) => {
            setEditing(false)
            setMessage(
              warnings.length
                ? {
                    text: 'Saved. Some of its own examples don’t match it:',
                    bad: true,
                    list: warnings
                  }
                : null
            )
          }}
        />
      ) : (
        <>
          <PolicyView policy={policy} />
          {generator?.policyProblems?.length ? (
            <div className="lm-warn">
              Some of its policy’s own examples don’t match it:
              <ul>
                {generator.policyProblems.slice(0, 4).map((p, i) => (
                  <li key={i}>{p}</li>
                ))}
              </ul>
            </div>
          ) : null}
          <div className="lm-actions">
            <button
              type="button"
              onClick={() => {
                setMessage(null)
                setEditing(true)
              }}
            >
              {policy ? 'Edit' : 'Add a policy'}
            </button>
            {fileName && (
              <button type="button" disabled={busy} title={`Read ${fileName} again; what you added here stays`} onClick={() => void refresh()}>
                Refresh from file
              </button>
            )}
            {fileName && <span className="lm-source">From {fileName}</span>}
          </div>
        </>
      )}
      {message && (
        <div className={message.bad ? 'lm-warn' : 'lm-ok'} role="status">
          {message.text}
          {message.list && (
            <ul>
              {message.list.slice(0, 4).map((p, i) => (
                <li key={i}>{p}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </article>
  )
}

const KIND_WORDS: Record<string, string> = {
  video: 'Video',
  image: 'Picture',
  audio: 'Sound'
}

export default function LocalModelsSettings() {
  const [view, setView] = useState<LocalToolsView | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    api
      .listLocalTools()
      .then((v) => live && setView(v))
      .catch((e: Error) => live && setError(e.message))
    const off = api.onLocalTools((v) => setView(v))
    return () => {
      live = false
      off()
    }
  }, [])

  return (
    <SettingGroup
      title="Models and generators"
      settingId="localModels"
      hint="Local and cloud models, their roles, capabilities and usage rules. Language models can run chats and workers; image, video and audio generators are separate tools."
      plain
    >
      <ModelConnectionForm onConnected={() => { void api.listLocalTools().then(setView) }} />
      {error && <p className="lm-error">{error}</p>}
      {!view && !error && <p className="muted small">Loading…</p>}
      {view?.damaged && <p className="lm-error">The saved list can’t be read: {view.damaged}</p>}
      {view && !view.damaged && !view.generators.length && !view.models.length && (
        <p className="lm-empty">No local models or tools yet. A video model found on this PC shows up here by itself; models of your own appear once a helper adds them.</p>
      )}
      {view?.generators.map((g) => (
        <ToolCard key={g.id} id={g.id} name={g.name} kind={KIND_WORDS[g.kind] ?? 'Tool'} policy={g.policy} generator={g} />
      ))}
      {view?.models.map((m: LocalModelPolicyView) => (
        <ToolCard key={m.id} id={m.id} name={m.name} kind="Chat model" detail={m.detail} policy={m.policy} />
      ))}
    </SettingGroup>
  )
}
