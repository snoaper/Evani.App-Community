import { useEffect, useState } from 'react'
import type { CloudModelManagement } from '../../../shared/evaniCloud'
import { MEDIA_OUTPUTS, MEDIA_OUTPUT_LABEL, cloudMediaPreferredOf, selectableModels, type CloudMediaPreferred, type MediaOutput } from '../../../shared/cloudMediaPreference'
import { api, errorText } from '../util'

// Settings > Models > Evani Cloud: the model preferred for image, video and audio generation. Each list holds
// the enabled (Auto or Manual, never Off) Evani Cloud generators of that kind, plus "No preference" (the helper
// picks the best fit). A preference only puts that model first on the paid-model card; every use still needs
// your own Approve.
export default function CloudMediaPreferences({ models }: { models: CloudModelManagement['models'] }) {
  const [saved, setSaved] = useState<CloudMediaPreferred>({})
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    void api.getState().then((s) => { if (live) setSaved(cloudMediaPreferredOf(s.settings.cloudMediaPreferred)) }).catch(() => {})
    return () => { live = false }
  }, [])
  const choose = async (output: MediaOutput, id: string) => {
    const next = { ...saved }
    if (id) next[output] = id
    else delete next[output]
    setSaved(next); setError('')
    try { const s = await api.setSettings({ cloudMediaPreferred: next }); setSaved(cloudMediaPreferredOf(s.settings.cloudMediaPreferred)) }
    catch (e) { setError(`Couldn’t save: ${errorText(e)}`) }
  }
  return <div className="model-catalog-group" data-test="cloud-media-preferences">
    <strong>Preferred models</strong>
    <p className="muted small">Pick the Evani Cloud model helpers offer first for images, video and audio. Every use still asks for your approval.</p>
    {MEDIA_OUTPUTS.map(output => {
      const options = selectableModels(models, output)
      // A saved choice that is off, gone or no longer listed reads as "No preference".
      const value = options.some(m => m.id === saved[output]) ? saved[output]! : ''
      return <label key={output} className="cloud-media-preference" data-output={output} style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '4px 0' }}>
        <span style={{ minWidth: 56 }}>{MEDIA_OUTPUT_LABEL[output]}</span>
        <select value={value} aria-label={`Preferred ${output} model`} onChange={e => void choose(output, e.target.value)}>
          <option value="">No preference</option>
          {options.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
        </select>
      </label>
    })}
    {error && <p role="alert" className="error-line">{error}</p>}
  </div>
}
