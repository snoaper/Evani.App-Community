// Tool and system clean-ups in the Disk clean-up list (EVANI AI's all-projects view): each kind is a group of its own
// in the same list (DiskList.tsx `extra`), ranked with the rest (Safe to delete first, then Keep, each by size). A
// group opens to say what it is and why; one a tool can clean has "Preview what it would remove", which asks the tool
// (it removes nothing), then "Clean up now" with Cancel. Only that click runs the tool's own command; the result says
// what was estimated and what free space was measured on the drive before and after. Docker volumes, Time Machine's
// snapshots, Xcode's archives and the Mac's caches have no button at all: advice only. The rules are in
// src/shared/diskTools.ts and src/main/diskToolsCore.ts.

import { useCallback, useEffect, useRef, useState } from 'react'
import { bytesText } from '../../../shared/diskRetention'
import { TOOL_NAMES, TOOL_RISK_LABEL, commandText, toolResultText, type ToolLook, type ToolPreview, type ToolTask } from '../../../shared/diskTools'
import { api, errorText } from '../util'
import type { ListExtra } from './DiskList'
import { phoneDiskConfirm } from '../phoneCalls'

const countWords: Partial<Record<ToolTask['id'], [string, string]>> = {
  'docker-dangling-images': ['image', 'images'],
  'docker-stopped-containers': ['container', 'containers'],
  'docker-volumes': ['volume', 'volumes'],
  'docker-build-cache': ['cache entry', 'cache entries'],
  'xcode-unavailable-simulators': ['simulator', 'simulators'],
  'time-machine-snapshots': ['snapshot', 'snapshots']
}
function countText(t: ToolTask): string {
  if (!t.count) return '—'
  const w = countWords[t.id] ?? ['file', 'files']
  return `${t.count.toLocaleString('en-GB')} ${t.count === 1 ? w[0] : w[1]}`
}
const sizeText = (t: Pick<ToolTask, 'bytes' | 'sizeKnown' | 'partial'>): string => (!t.sizeKnown ? 'Not shown' : `${t.partial ? 'at least ' : ''}${bytesText(t.bytes)}`)

// The tools that weren't found, in one line ("Not on this computer: pnpm, Yarn · Docker isn't running").
export function toolsLine(look: ToolLook | null): string {
  if (!look) return ''
  const missing = look.tools.filter((t) => t.state === 'missing' && t.id !== 'tmutil').map((t) => TOOL_NAMES[t.id])
  const parts: string[] = []
  if (missing.length) parts.push(`Not on this computer: ${missing.join(', ')}`)
  for (const t of look.tools) if (t.state === 'stopped') parts.push(`${TOOL_NAMES[t.id]} isn’t running: start it to see what it keeps`)
  for (const t of look.tools) if (t.state === 'unrunnable') parts.push(`${TOOL_NAMES[t.id]} is here but can’t be run safely`)
  return parts.join(' · ')
}

type Step = { at: 'idle' } | { at: 'previewing' } | { at: 'preview'; preview: ToolPreview } | { at: 'running'; preview: ToolPreview } | { at: 'done'; text: string } | { at: 'error'; text: string }

function ToolGroup({ task, open, onToggle, onDone }: { task: ToolTask; open: boolean; onToggle: () => void; onDone: () => void }) {
  const [step, setStep] = useState<Step>({ at: 'idle' })
  const can = task.how === 'tool' || task.how === 'path'
  const preview = async () => {
    setStep({ at: 'previewing' })
    try {
      const r = await api.diskToolsPreview(task.id)
      setStep(r.ok ? { at: 'preview', preview: r.preview } : { at: 'error', text: r.reason })
    } catch (e) {
      setStep({ at: 'error', text: errorText(e) })
    }
  }
  const run = async (p: ToolPreview) => {
    setStep({ at: 'running', preview: p })
    try {
      phoneDiskConfirm() // on the paired phone: this press's own id, carried out once (src/shared/phoneDisk.ts)
      const r = await api.diskToolsRun(p.id, true)
      if (!r.ok) setStep({ at: 'error', text: r.reason })
      else {
        setStep({ at: 'done', text: `${toolResultText(task.label, r.estimated, r.sizeKnown, r.space, bytesText)}${r.note ? ` ${r.note}` : ''}` })
        onDone()
      }
    } catch (e) {
      setStep({ at: 'error', text: errorText(e) })
    }
  }
  const p = step.at === 'preview' || step.at === 'running' ? step.preview : null
  return (
    <li className={`disk-group disk-tool${open ? ' open' : ''}`} data-group-id={`tool:${task.id}`} data-advice={task.risk} data-tool-task={task.id}>
      <div className="disk-group-head">
        <span className="disk-row-gap" aria-hidden="true" />
        <button type="button" className="disk-group-toggle" aria-expanded={open} title={task.hint} onClick={onToggle}>
          <span className="disk-caret" aria-hidden="true">
            ›
          </span>
          <span className="disk-group-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17v3h3l5.3-5.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z" />
            </svg>
          </span>
          <span className="disk-group-name">
            <strong>{task.label}</strong>
            <span className="muted">{task.hint}</span>
          </span>
        </button>
        <span className="disk-group-count">{countText(task)}</span>
        <span className="disk-group-size" title={task.sizeKnown ? undefined : 'The tool doesn’t say how big this is.'}>
          {sizeText(task)}
        </span>
        <span className="disk-group-oldest muted">—</span>
        <span className="disk-group-advice">
          <span className={`disk-advice ${task.risk}`} data-advice={task.risk} title={task.why}>
            <span aria-hidden="true">{task.risk === 'safe' ? '✓' : 'i'}</span> {TOOL_RISK_LABEL[task.risk]}
          </span>
        </span>
      </div>
      {open && (
        <div className="disk-tool-body" data-testid="disk-tool-body">
          <p className="disk-tool-why">{task.why}</p>
          {task.path && (
            <p className="disk-tool-path muted" title={task.path}>
              {task.path}
            </p>
          )}
          {!!task.details?.length && (
            <ul className="disk-tool-lines" aria-label="What it holds">
              {task.details.map((d) => (
                <li key={d}>{d}</li>
              ))}
            </ul>
          )}
          {can && step.at === 'idle' && (
            <div className="disk-actions">
              <button type="button" onClick={preview} data-testid="disk-tool-preview">
                Preview what it would remove
              </button>
              <span className="muted disk-tool-cmd">Nothing is removed by the preview.</span>
            </div>
          )}
          {step.at === 'previewing' && <p className="muted disk-progress">Asking {task.tool ? TOOL_NAMES[task.tool] : 'it'} what it would remove…</p>}
          {p && (
            <div className="disk-confirm disk-confirm-box" data-testid="disk-tool-preview-box">
              <p>
                {p.how === 'path' ? 'The ordinary delete would remove' : `${task.tool ? TOOL_NAMES[task.tool] : 'The tool'} would remove`} {p.sizeKnown ? bytesText(p.bytes) : 'an amount it only says once it has run'}:
              </p>
              {p.lines.length ? (
                <ul className="disk-tool-lines">
                  {p.lines.map((l, n) => (
                    <li key={n} title={l}>
                      {l}
                    </li>
                  ))}
                  {p.more > 0 && <li className="muted">And {p.more.toLocaleString('en-GB')} more.</li>}
                </ul>
              ) : null}
              {p.note && <p className="muted">{p.note}</p>}
              <p className="muted">
                {p.how === 'path' ? 'Deleted for good: it doesn’t go to the Recycle Bin.' : <>It runs <code>{commandText(p.command)}</code>, the tool’s own clean-up. This can’t be undone.</>}
              </p>
              <div className="disk-actions">
                <button type="button" className="primary danger" disabled={step.at === 'running'} onClick={() => void run(p)} data-testid="disk-tool-run">
                  {step.at === 'running' ? 'Cleaning up…' : 'Clean up now'}
                </button>
                <button type="button" disabled={step.at === 'running'} onClick={() => setStep({ at: 'idle' })}>
                  Cancel
                </button>
              </div>
            </div>
          )}
          {step.at === 'done' && (
            <p className="disk-done" role="status" data-testid="disk-tool-done">
              {step.text}
            </p>
          )}
          {step.at === 'error' && (
            <p className="disk-error" role="status">
              {step.text}{' '}
              {can && (
                <button type="button" className="link" onClick={() => setStep({ at: 'idle' })}>
                  Try again
                </button>
              )}
            </p>
          )}
        </div>
      )}
    </li>
  )
}

// The look: the last one at once, a new one when the tab first opens with none, and when `lookAgain` changes (the
// owner's Check again). Only asks the tools; removes nothing.
export function useDiskTools(lookAgain: number, active = true): { look: ToolLook | null; looking: boolean; refresh: () => void } {
  const [look, setLook] = useState<ToolLook | null>(null)
  const [looking, setLooking] = useState(false)
  const alive = useRef(true)
  useEffect(
    () => () => {
      alive.current = false
    },
    []
  )
  const refresh = useCallback(() => {
    setLooking(true)
    api
      .diskToolsLook()
      .then((l) => alive.current && setLook(l))
      .catch(() => {})
      .finally(() => alive.current && setLooking(false))
  }, [])
  useEffect(() => {
    if (!active) return
    let first = true
    api
      .diskToolsStatus()
      .then((l) => {
        if (!alive.current) return
        if (l) setLook(l)
        else if (first) refresh()
      })
      .catch(() => {})
    return () => {
      first = false
    }
  }, [active, refresh])
  const seen = useRef(lookAgain)
  useEffect(() => {
    if (!active || seen.current === lookAgain) return
    seen.current = lookAgain
    refresh()
  }, [lookAgain, refresh, active])
  return { look, looking, refresh }
}

// The tool groups for the list: each with its risk and size for the ranking, drawn by ToolGroup.
export function toolExtras(look: ToolLook | null, open: ReadonlySet<string>, toggle: (id: string) => void, onDone: () => void): ListExtra[] {
  if (!look) return []
  return look.tasks.map((t) => ({
    id: `tool:${t.id}`,
    advice: t.risk,
    bytes: t.sizeKnown ? t.bytes : 0,
    search: `${t.label} ${t.hint} ${t.path ?? ''} ${t.tool ? TOOL_NAMES[t.tool] : ''}`,
    node: <ToolGroup key={`tool:${t.id}`} task={t} open={open.has(`tool:${t.id}`)} onToggle={() => toggle(`tool:${t.id}`)} onDone={onDone} />
  }))
}
