import { useState } from 'react'
import type { ModelConnectionResult } from '../../../shared/modelSetup'
import { isLocalAddress } from '../../../shared/modelProviders'
import { api, errorText } from '../util'
import CloudModelSetup from './CloudModelSetup'
import Dictate from './Dictate'
import '../modelSetup.css'

// Consumer cloud access belongs to Evani. Upstream credentials must never be collected here.
export default function ModelConnectionForm({ onConnected, firstRun = false }: { onConnected?: () => void; firstRun?: boolean }) {
  const [route, setRoute] = useState<'cloud' | 'local' | null>(null)
  const [name, setName] = useState(''), [baseUrl, setUrl] = useState(''), [model, setModel] = useState('')
  const [context, setContext] = useState('65536'), [images, setImages] = useState(false)
  const [result, setResult] = useState<ModelConnectionResult | null>(null)
  const [tested, setTested] = useState(false)
  const [useDefault, setDefault] = useState(firstRun), [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [ok, setOk] = useState(false)
  return <div className="model-setup" data-test="model-setup">
    <div className="model-routes">
      <button type="button" className="model-route" aria-expanded={route === 'cloud'} aria-controls="model-cloud-details" data-test="choose-evani-cloud" disabled={busy} onClick={() => setRoute(route === 'cloud' ? null : 'cloud')}>
        <span className="model-route-icon" aria-hidden="true">E</span><span><strong>Evani Cloud models</strong><small>Managed by Evani · pay with EVANI credits</small></span><span className="model-route-state">View status</span>
      </button>
      <button type="button" className="model-route" aria-expanded={route === 'local'} aria-controls="model-local-details" data-test="choose-local-model" disabled={busy} onClick={() => setRoute(route === 'local' ? null : 'local')}>
        <span className="model-route-icon" aria-hidden="true">⌘</span><span><strong>Local model</strong><small>Connect a model running on your computer or network</small></span><span aria-hidden="true">{route === 'local' ? '−' : '+'}</span>
      </button>
    </div>
    {route === 'cloud' && <CloudModelSetup onConnected={onConnected} />}
    {route === 'local' && <form id="model-local-details" className="model-connection" data-test="model-connection" onChange={() => { setResult(null); setMessage(''); setOk(false) }} onSubmit={async event => {
      event.preventDefault(); setBusy(true); setMessage(''); setOk(false); setResult(null)
      try {
        const url = new URL(baseUrl.trim())
        const local = isLocalAddress(url.toString())
        if (!local || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Enter a local endpoint on localhost or your private network, without credentials in the address.')
        const result = await api.connectModelProvider({ name: name.trim(), baseUrl: url.toString(), model: model.trim(), contextTokens: Number(context), images, useForNewProjects: useDefault })
        setResult(result); setTested(true); setOk(result.ok); setMessage(result.message); if (result.ok) onConnected?.()
      } catch (e) { setMessage(errorText(e)) } finally { setBusy(false) }
    }}>
      <strong>Connect your local language model</strong><p className="muted small">Start your model server, then enter its endpoint and exact model name. No Claude or OpenAI sign-in needed.</p>
      <p className="muted small">Language models run chat and agents. Image, video and audio generators are separate tools; they do not replace your chat model.</p>
      <fieldset disabled={busy}>
        <label>Connection name<Dictate><input data-test="connection-name" value={name} onChange={e => setName(e.target.value)} placeholder="My local coding model" /></Dictate></label>
        <label>Local inference endpoint<input required type="url" data-test="connection-url" value={baseUrl} onChange={e => setUrl(e.target.value)} placeholder="http://localhost:1234/v1" autoComplete="off" spellCheck={false} /></label>
        <label>Served model name<input required data-test="connection-model" value={model} onChange={e => setModel(e.target.value)} placeholder="Model name from your server" spellCheck={false} /></label>
        <label>Context limit (tokens)<input required data-test="connection-context" type="number" min="1024" max="10000000" step="1" value={context} onChange={e => setContext(e.target.value)} /></label>
        <label className="model-check"><input data-test="connection-images" type="checkbox" checked={images} onChange={e => setImages(e.target.checked)} />Test image understanding before enabling it</label>
        <label className="model-check"><input data-test="connection-default" type="checkbox" checked={useDefault} onChange={e => setDefault(e.target.checked)} />Use for new projects</label>
      </fieldset>
      <p className="muted small">Every connection runs Evani’s test, even for a known model name: {images ? 'four' : 'three'} small inference checks, including a tool-call round trip{images ? ' and a fresh synthetic image' : ''}. Context capacity and coding quality are not benchmarked. Existing chats keep their current model.</p>
      {busy && <p role="status" data-test="connection-progress">{tested ? 'Re-running' : 'Running'} Evani’s connection test…</p>}
      <button className="primary ag-btn" data-test="connection-submit" disabled={busy}>{busy ? 'Testing connection…' : tested ? 'Re-test connection' : 'Check and connect'}</button>
      {result?.checks && <ul data-test="connection-checklist" aria-label="Connection test results">{result.checks.map(check => <li key={check.id} data-check={check.id} data-state={check.state}>
        <strong>{check.state === 'passed' ? '✓' : check.state === 'failed' ? '✕' : check.state === 'unable' ? '!' : '—'} {check.label}: {check.state === 'unable' ? 'Unable to check' : check.state === 'not-tested' ? 'Not tested' : check.state === 'passed' ? 'Passed' : 'Failed'}</strong><span className="muted small"> — {check.detail}</span>
      </li>)}</ul>}
      {result?.capabilities && <p data-test="connection-roles">{result.capabilities.tools ? result.ok ? 'Ready for chat and agent tool use.' : 'Text and tool checks passed; this connection was not saved.' : result.capabilities.text ? 'Text response works; agent tool use is not verified.' : 'No model role is verified yet.'} {result.capabilities.images ? 'Image understanding is verified.' : 'Image understanding is not enabled.'} Context capacity remains unverified.</p>}
      {message && <p className={ok ? 'model-connected' : 'error-line'} role={ok ? 'status' : 'alert'} data-test="connection-result">{message}</p>}
    </form>}
  </div>
}



