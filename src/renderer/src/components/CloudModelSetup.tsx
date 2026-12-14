import { useEffect, useRef, useState } from 'react'
import { api, errorText } from '../util'
import CloudCreditPurchase from './CloudCreditPurchase'
import CloudMediaPreferences from './CloudMediaPreferences'
import { parseCloudStatus, type EvaniCloudStatus, type CloudModelManagement } from '../../../shared/evaniCloud'

// This is customer-facing Evani state. Upstream hosts and credentials stay server-side.
export default function CloudModelSetup({ onConnected, walletOnly = false, purchaseDisabled = false, creditDecimals }: { onConnected?: () => void; walletOnly?: boolean; purchaseDisabled?: boolean; creditDecimals?: 2 }) {
  const creditText = (credits: number) => credits.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  const [status, setStatus] = useState<EvaniCloudStatus | null>(null)
  const [management, setManagement] = useState<CloudModelManagement | null>(null)
  const rateText = (value: number) => value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 6 })
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [selecting, setSelecting] = useState<string | null>(null)
  const mounted = useRef(false), refreshVersion = useRef(0), accountVersion = useRef(0)
  const buying = useRef(false)
  useEffect(() => api.onEvaniCloudUpdate?.(({ status, management }) => {
    if (buying.current || busy || selecting) return
    setStatus(parseCloudStatus(status))
    setError('')
    if (!walletOnly) setManagement(management)
  }), [busy, selecting, walletOnly])
  const selectMode = async (modelId: string, mode: 'off' | 'auto' | 'manual') => {
    if (selecting || busy) return
    const account = accountVersion.current
    setSelecting(modelId); setError('')
    try {
      const result = await api.evaniCloudSetMode(modelId, mode)
      if (!mounted.current || account !== accountVersion.current) return
      setManagement(result)
      onConnected?.()
    } catch (e) { if (mounted.current && account === accountVersion.current) setError(errorText(e)) }
    finally { if (mounted.current && account === accountVersion.current) setSelecting(null) }
  }
  const refresh = async () => {
    const version = ++refreshVersion.current
    const current = () => mounted.current && version === refreshVersion.current
    setBusy(true); setError('')
    try {
      if (typeof api.evaniCloudStatus !== 'function') { if (current()) setStatus(null); return }
      const [raw, managed] = await Promise.all([api.evaniCloudStatus(), !walletOnly && typeof api.evaniCloudModels === 'function' ? api.evaniCloudModels() : Promise.resolve(null)])
      const next = parseCloudStatus(raw)
      if (current()) { setStatus(next); setManagement(managed) }
    } catch (e) { if (current()) { setStatus(null); setError(errorText(e)) } } finally { if (current()) setBusy(false) }
  }
  useEffect(() => {
    mounted.current = true
    void refresh()
    const returned = () => { if (!buying.current) void refresh() }
    const accountChanged = () => {
      accountVersion.current++
      setStatus(null); setManagement(null); setSelecting(null)
      void refresh()
    }
    const offAccount = typeof api.onEvaniChanged === 'function' ? api.onEvaniChanged(accountChanged) : undefined
    window.addEventListener('focus', returned)
    return () => {
      mounted.current = false; refreshVersion.current++; accountVersion.current++
      offAccount?.(); window.removeEventListener('focus', returned)
    }
  }, [])
  const ready = status?.service.state === 'ready'
  return <section id="model-cloud-details" className="model-connection model-cloud" data-test="cloud-model-setup" aria-busy={busy}>
    <div className="model-cloud-heading"><strong>Your models. One Evani account.</strong><button type="button" className="ag-btn small" disabled={busy} onClick={() => void refresh()} data-test="cloud-refresh">{busy ? 'Checking…' : 'Refresh'}</button></div>
    <p>Use EVANI credits purchased from Evani. Evani manages the models and hosting, so you do not need a separate provider account or API key.</p>
    {error && <p role="alert" data-test="cloud-error">{error}</p>}
    <p className="model-availability" role="status" data-test="cloud-availability">{busy ? 'Checking your Evani Cloud account…' : status?.service.message || 'Cloud models and credit purchases are not available in this version yet. Choose Claude, OpenAI or a local model to get started.'}</p>
    {status && <>
      <div className="model-wallet" data-test="cloud-wallet"><span>EVANI credits</span><strong>{status.wallet.state === 'available' && status.wallet.availableCredits !== null ? creditText(status.wallet.availableCredits) : 'Balance unavailable'}</strong>{status.wallet.state === 'available' && !!status.wallet.reservedCredits && <small>{creditText(status.wallet.reservedCredits)} reserved for running work</small>}</div>
      <p className="muted small" data-test="cloud-commerce">{status.commerce.message || 'Credit purchases are not available yet.'}</p>
      <CloudCreditPurchase commerce={ready ? status.commerce : { ...status.commerce, state: 'unavailable', purchaseEnabled: false, message: status.service.message }} models={status.models} disabled={purchaseDisabled} creditDecimals={creditDecimals} onOpenChange={open => { buying.current = open }} onPaid={() => void refresh()} />
      {!walletOnly && (['worker', 'generator'] as const).map(role => {
        const models = (management?.models ?? status.models).filter(model => model.role === role)
        return <div className="model-catalog-group" key={role} data-test={`cloud-${role}-models`}>
          {role === 'generator' && <><strong>Generators · images, video and audio</strong><p className="muted small">Generators create media when an agent needs it. They do not run your chat.</p></>}
          {!models.length ? <small className="muted">No {role === 'worker' ? 'language models' : 'generators'} available yet.</small> : <ul className="model-catalog">{models.map(model => {
            const settings = management?.models.find(m => m.id === model.id)
            const available = ready && model.state === 'ready'
            return <li key={model.id} className="cloud-catalog-row" data-model={model.id}>
              <div className="cloud-catalog-name"><b>{model.label}</b><small>{role === 'worker' ? 'Language · orchestrator · worker' : model.capabilities.join(' · ')}</small></div>
              <div className="cloud-catalog-price" aria-label={`${model.label} price including 10% markup`}>
                {model.tokenPrice ? <><small className="cloud-cost-label">Model cost · credits per 1M tokens</small><strong>{rateText(model.tokenPrice.inputCreditsPerMillion)} input · {rateText(model.tokenPrice.outputCreditsPerMillion)} output</strong><small>{model.tokenPrice.cachedInputCreditsPerMillion !== undefined ? `${rateText(model.tokenPrice.cachedInputCreditsPerMillion)} cached input · ` : ''}Includes 10% markup</small></> : model.price ? <><small className="cloud-cost-label">Model cost</small><strong>{model.price.maximum ? 'Up to ' : ''}{rateText(model.price.credits)} credits / {model.price.unit}</strong><small>Includes 10% markup</small></> : <small>Price unavailable</small>}
              </div>
              <span className="cloud-catalog-availability">{available ? 'Available' : 'Unavailable'}</span>
              <span className="model-mode-buttons" role="group" aria-label={`${model.label} mode`}>{(['off', 'auto', 'manual'] as const).map(mode => <button type="button" key={mode} data-mode={mode} aria-pressed={settings?.mode === mode} disabled={busy || !!selecting || !settings || mode !== 'off' && !available} title={mode === 'off' ? 'Cannot be used' : mode === 'manual' ? 'Only when you explicitly choose this model' : 'You or an agent can choose this model, including for workers'} onClick={() => void selectMode(model.id, mode)}>{mode[0].toUpperCase() + mode.slice(1)}</button>)}</span>
              {!available && model.reason && <small className="model-catalog-reason">{model.reason}</small>}
            </li>
          })}</ul>}
        </div>
      })}
      {!walletOnly && <CloudMediaPreferences models={management?.models ?? []} />}
    </>}
    <small>Evani Premium and model credits are separate.</small>
  </section>
}




