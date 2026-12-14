// Settings › General › Updates › "Same version on both PCs": the version stamp of this copy (the commit it was
// built from), where it stands against the owner's other PC, Check now, and the switch that keeps them in step
// (src/main/pcSync.ts, docs/two-pcs.md). A copy that can't follow (a downloaded install, a test copy) shows the
// stamp only.

import { useEffect, useState } from 'react'
import type { PcSyncView } from '../../../shared/pcSync'
import { versionLine } from '../../../shared/pcSync'
import { api, errorText } from '../util'
import { Toggle } from './SettingRow'

const oneLine: React.CSSProperties = { display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }

export default function VersionSyncSettings() {
  const [view, setView] = useState<PcSyncView | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let gone = false
    api
      .getPcSync()
      .then((v) => !gone && setView(v))
      .catch(() => {})
    return () => {
      gone = true
    }
  }, [])

  const run = async (fn: () => Promise<PcSyncView>) => {
    setBusy(true)
    setError('')
    try {
      setView(await fn())
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const build = view?.build ?? null
  return (
    <div className="update-settings pc-sync" data-test="pc-sync">
      <p className="muted small" data-test="version-stamp" style={oneLine} title={build ? `${build.short} · ${build.subject}` : undefined}>
        {versionLine(build)}
        {build?.subject ? ` · ${build.subject}` : ''}
      </p>
      {view?.available && (
        <>
          <p className="muted small" data-test="pc-sync-line">
            {busy ? 'Checking your other PC’s version…' : view.line}
            {view.on && (
              <>
                {' '}
                <button className="text-button" disabled={busy} onClick={() => void run(() => api.checkPcSync())} title="Compare this PC’s version with the shared GitHub copy now">
                  Check now
                </button>
              </>
            )}
          </p>
          <label className="small" style={{ display: 'flex', flexDirection: 'row', gap: 8, alignItems: 'center', justifyContent: 'flex-start', textAlign: 'left', width: '100%', margin: '4px 0', flexWrap: 'wrap' }}>
            <Toggle id="pcSyncOn" checked={view.on} disabled={busy} onChange={(on) => void run(() => api.setPcSync(on))} title="Keep this PC on the same version as your other PC" />
            <span>Keep this PC on the same version as my other PC</span>
          </label>
          {view.stop && (
            <div className="error-line" data-test="pc-sync-stop">
              {view.stop.text}
            </div>
          )}
        </>
      )}
      {error && <div className="error-line">{error}</div>}
    </div>
  )
}
