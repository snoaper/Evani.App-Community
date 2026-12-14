// Switching the worker on a running job, from its Threads row (src/shared/workerSwitch.ts):
//   WorkerSwitchPill    the "Opus · high ▾" pill: a small menu of the project's enabled
//                       workers, the current one ticked (a plain label when it can't switch).
//                       A Codex job (OpenAI) gets its own account's OpenAI models instead, one
//                       row per model with its effort levels (codexWorkerChoices.ts), never Claude's.
//   WorkerSwitchConfirm the one-line "Switch to …?" in the row
//   WorkerSwitchStatus  "Switching to … at its next step…" with Cancel while it can be called off

import { useEffect, useRef, useState } from 'react'
import type { Worker } from '../../../shared/workers'
import { workerLabel } from '../../../shared/workers'
import { switchConfirmText, type SwitchView } from '../../../shared/workerSwitch'
import { usePopoverInWindow } from '../popoverPlacement'
import type { CodexChoiceModel } from '../../../shared/codexWorkerChoices'

export function WorkerSwitchPill({ text, title, current, pending, roster, codex, enabled, onPick }: { text: string; title: string; current: string; pending?: string; roster: Worker[]; codex?: CodexChoiceModel[]; enabled: boolean; onPick: (to: string) => void }) {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!open) return
    const away = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false)
    }
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    document.addEventListener('mousedown', away)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('mousedown', away)
      document.removeEventListener('keydown', esc)
    }
  }, [open])
  usePopoverInWindow(open, box, '.worker-switch-menu')
  const pick = (to: string, here: boolean) => {
    setOpen(false)
    if (!here || pending) onPick(to)
  }
  if (!enabled) {
    return (
      <span className="pill" title={title}>
        {text}
      </span>
    )
  }
  return (
    <span className="worker-switch" ref={box} onClick={(e) => e.stopPropagation()}>
      <button className="pill worker-switch-pill" title={`${title}. Click to switch this job to another worker.`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        {text} <span className="worker-switch-caret">▾</span>
      </button>
      {open && (
        <div className={codex ? 'worker-switch-menu codex' : 'worker-switch-menu'} role="menu" data-test={codex ? 'worker-switch-codex' : undefined}>
          <div className="worker-switch-head">Switch this job to</div>
          {codex?.map((m) => {
            const mine = m.efforts.some((e) => e.to === current)
            return (
              <div key={m.model} className={mine ? 'worker-switch-model current' : 'worker-switch-model'} role="group" aria-label={m.name}>
                <span className="worker-switch-tick">{mine ? '✓' : ''}</span>
                <span className="worker-switch-model-name" title={`${m.name} (${m.model})`}>{m.name}</span>
                <span className="worker-switch-efforts">
                  {m.efforts.map((e) => {
                    const here = e.to === current
                    return (
                      <button
                        key={e.to}
                        role="menuitemradio"
                        aria-checked={here}
                        aria-label={e.label}
                        title={here ? `${e.label}: what it runs on now` : e.to === pending ? `${e.label}: switching to it` : `Switch to ${e.label}`}
                        className={here ? 'worker-switch-effort current' : e.to === pending ? 'worker-switch-effort pending' : 'worker-switch-effort'}
                        onClick={() => pick(e.to, here)}
                      >
                        {e.effort ?? 'default'}
                      </button>
                    )
                  })}
                </span>
              </div>
            )
          })}
          {!codex && roster.map((w) => {
            const here = w.name === current
            return (
              <button
                key={w.name}
                role="menuitemradio"
                aria-checked={here}
                className={here ? 'worker-switch-item current' : w.name === pending ? 'worker-switch-item pending' : 'worker-switch-item'}
                onClick={() => pick(w.name, here)}
              >
                <span className="worker-switch-tick">{here ? '✓' : ''}</span>
                {workerLabel(w, true)}
                {w.name === pending && <span className="worker-switch-soon">switching</span>}
              </button>
            )
          })}
        </div>
      )}
    </span>
  )
}

export function WorkerSwitchConfirm({ to, busy, onYes, onNo }: { to: string; busy: boolean; onYes: () => void; onNo: () => void }) {
  return (
    <div className="worker-switch-confirm" onClick={(e) => e.stopPropagation()}>
      <span>{switchConfirmText(to)}</span>
      <button className="text-button worker-switch-yes" disabled={busy} onClick={onYes}>
        Switch
      </button>
      <button className="text-button" disabled={busy} onClick={onNo}>
        Keep the current one
      </button>
    </div>
  )
}

export function WorkerSwitchStatus({ view, busy, onCancel }: { view: SwitchView; busy: boolean; onCancel: () => void }) {
  return (
    <div className="thread-status worker-switch-status" onClick={(e) => e.stopPropagation()}>
      <span className="worker-switch-spin" aria-hidden="true" />
      {view.text}
      {view.cancellable && (
        <button className="text-button" disabled={busy} title="Call the switch off: the current worker carries on" onClick={onCancel}>
          Cancel
        </button>
      )}
    </div>
  )
}
