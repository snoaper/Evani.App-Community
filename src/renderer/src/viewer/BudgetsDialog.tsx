// This project's budgets for the Viewer's checks (0 turns a check off).

import { useState } from 'react'
import { DEFAULT_THRESHOLDS, type ViewerSettings, type ViewerThresholds } from '../../../shared/viewer'
import { api, errorText } from '../util'

const FIELDS: { key: keyof ViewerThresholds; label: string; unit: string }[] = [
  { key: 'maxTriangles', label: 'Triangles per model', unit: 'triangles' },
  { key: 'maxTextureSize', label: 'Texture size (longer side)', unit: 'px' },
  { key: 'maxFileSizeMB', label: 'File size', unit: 'MB' },
  { key: 'maxDrawCalls', label: 'Draw calls per model', unit: 'calls' },
  { key: 'maxMaterials', label: 'Materials per model', unit: 'materials' }
]

export default function BudgetsDialog({ projectId, settings, onSaved, onClose }: { projectId: string; settings: ViewerSettings; onSaved: (s: ViewerSettings) => void; onClose: () => void }) {
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(FIELDS.map((f) => [f.key, String(settings.thresholds[f.key])])))
  const [error, setError] = useState('')

  const save = async () => {
    const thresholds: Partial<ViewerThresholds> = {}
    for (const f of FIELDS) {
      const n = Number(values[f.key])
      if (!Number.isFinite(n) || n < 0) {
        setError(`${f.label}: use a number (0 turns the check off).`)
        return
      }
      thresholds[f.key] = n
    }
    try {
      onSaved(await api.viewerSetSettings(projectId, { thresholds }))
      onClose()
    } catch (e) {
      setError(errorText(e))
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
        <h2>Viewer budgets</h2>
        <p className="muted small">For this project. Models and textures over these are flagged in Stats. 0 turns a check off.</p>
        {FIELDS.map((f) => (
          <label key={f.key}>
            {f.label}
            <span className="row">
              <input type="number" min={0} value={values[f.key]} onChange={(e) => setValues({ ...values, [f.key]: e.target.value })} />
              <span className="muted small">{f.unit}</span>
            </span>
          </label>
        ))}
        {error && <div className="error-line">{error}</div>}
        <div className="row end">
          <button onClick={() => setValues(Object.fromEntries(FIELDS.map((f) => [f.key, String(DEFAULT_THRESHOLDS[f.key])])))}>Defaults</button>
          <span className="spacer" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" onClick={save}>
            Save
          </button>
        </div>
      </div>
    </div>
  )
}
