import { useCallback, useEffect, useRef, useState } from 'react'
import type { CloudModelManagement, CloudModelRole } from '../../../shared/evaniCloud'
import { api, errorText } from '../util'
import CloudModelSetup from './CloudModelSetup'
import '../cloudModels.css'

const groups: { role: CloudModelRole; title: string; detail: string }[] = [
  { role: 'worker', title: 'Chat & agents', detail: 'Active, verified language models appear under the single Evani Cloud account.' },
  { role: 'generator', title: 'Creative generators', detail: 'Image, video and speech generation tools. They never become chat models.' },
  { role: 'processor', title: 'Vision & audio tools', detail: 'Detection, segmentation and transcription. Available only after their execution path is verified.' }
]
const number = (value: number) => new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 }).format(value)
export default function CloudModelsControl() {
  const [open, setOpen] = useState(false), [state, setState] = useState<CloudModelManagement | null>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [wallet, setWallet] = useState(false)
  const version = useRef(0), container = useRef<HTMLDivElement>(null)
  const pending = useRef(false)
  const save = useCallback(async (action: () => Promise<CloudModelManagement>) => {
    const at = ++version.current
    pending.current = true
    setBusy(true); setError('')
    try { const value = await action(); if (at === version.current) setState(value) }
    catch (e) { if (at === version.current) setError(errorText(e)) }
    finally { if (at === version.current) { pending.current = false; setBusy(false) } }
  }, [])
  const refresh = useCallback(() => save(() => api.evaniCloudModels()), [save])
  useEffect(() => {
    if (!open) return
    void refresh()
    const accountChanged = () => { setState(null); void refresh() }
    const stop = api.onEvaniChanged(accountChanged)
    const stopUpdate = api.onEvaniCloudUpdate?.(({ management }) => {
      if (!pending.current) { setState(management); setError('') }
    })
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false) }
    const outside = (event: PointerEvent) => { if (!container.current?.contains(event.target as Node)) setOpen(false) }
    document.addEventListener('keydown', key)
    document.addEventListener('pointerdown', outside)
    return () => { version.current++; stop(); stopUpdate?.(); document.removeEventListener('keydown', key); document.removeEventListener('pointerdown', outside) }
  }, [open, refresh])
  return <div className="cloud-models-control" ref={container}>
    <button type="button" className="text-button toolbar-shrink" title="Models: Evani Cloud models" data-test="main-models" aria-expanded={open} aria-controls="cloud-models-panel" onClick={() => { setState(null); setOpen(value => !value) }}>Models</button>
    {open && <section id="cloud-models-panel" className="cloud-models-panel" role="dialog" aria-label="Evani Cloud models" data-test="cloud-models-panel">
      <div className="cloud-models-heading"><div><strong>Evani Cloud models</strong><p className="muted small">Checks every 15 minutes while signed in. New models start Off.</p></div><button type="button" className="text-button" aria-label="Close models" onClick={() => setOpen(false)}>Close</button></div>
      <div className="cloud-models-heading"><span role="status">{busy ? 'Checking models…' : state?.message || 'Check available models.'}</span><button type="button" className="text-button" disabled={busy} onClick={() => void refresh()}>Refresh</button></div>
      {error && <p className="error-line" role="alert">{error}</p>}
      {state?.signedIn && <><button type="button" className="text-button" data-test="cloud-wallet-entry" aria-expanded={wallet} onClick={() => setWallet(v => !v)}>Wallet & buy credits</button>{wallet && <CloudModelSetup walletOnly />}</>}
      {state?.signedIn && groups.map(group => <section className="cloud-models-group" key={group.role}>
        <h3>{group.title}</h3><p className="muted small">{group.detail}</p>
        {!state.models.some(model => model.role === group.role) && <p className="muted small">No models listed yet.</p>}
        {state.models.filter(model => model.role === group.role).map(model => {
          const ready = model.state === 'ready' && model.role !== 'processor'
          const efforts = model.supportedEfforts ?? []
          return <div className="cloud-models-row" key={model.id} data-model={model.id}>
            <span><strong>{model.label}</strong><small>{!ready ? `Unavailable · ${model.reason || 'Execution is not verified yet'}` : model.mode === 'off' ? 'Off · cannot be used' : model.mode === 'manual' ? 'Manual · only when you choose it' : 'Auto · you or the orchestrator can choose it'}</small>
              {model.tokenPrice && <small>{number(model.tokenPrice.inputCreditsPerMillion)} input / {number(model.tokenPrice.outputCreditsPerMillion)} output credits per million tokens{model.tokenPrice.cachedInputCreditsPerMillion !== undefined ? ` · ${number(model.tokenPrice.cachedInputCreditsPerMillion)} cached input` : ''}</small>}
              {model.price && <small>{model.price.maximum ? 'Up to ' : ''}{number(model.price.credits)} credits per {model.price.unit}</small>}
            </span>
            <div className="cloud-models-options"><span className="model-mode-buttons" role="group" aria-label={`${model.label} mode`}>{(['off', 'auto', 'manual'] as const).map(mode => <button type="button" key={mode} data-mode={mode} aria-pressed={model.mode === mode} disabled={busy || mode !== 'off' && !ready} onClick={() => void save(() => api.evaniCloudSetMode(model.id, mode))}>{mode[0].toUpperCase() + mode.slice(1)}</button>)}</span>
              <span className="effort-chips" aria-label={`${model.label} effort levels`}>{efforts.length ? efforts.map(e => {
                const enabled = !model.disabledEfforts?.includes(e), last = enabled && efforts.filter(x => !model.disabledEfforts?.includes(x)).length === 1
                return <button type="button" key={e} role="switch" data-effort={e} aria-checked={enabled} disabled={busy || last} className={`effort-chip ${enabled ? 'on' : 'off'}`} title={last ? 'At least one effort level stays on' : `${e} effort for ${model.label}`} onClick={() => void save(() => api.evaniCloudSetEffort(model.id, e, !enabled))}>{e[0].toUpperCase() + e.slice(1)}</button>
              }) : <small className="models-efforts">{model.supportsReasoningEffort === false || model.role !== 'worker' ? 'no effort setting' : 'effort support unverified'}</small>}</span>
            </div>
          </div>
        })}
      </section>)}
      <p className="muted small">Changes save to this Evani account. Off stops new work; existing paid jobs remain available to check, cancel or save. Manual requires your explicit model choice.</p>
    </section>}
  </div>
}
