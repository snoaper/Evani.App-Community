// Settings › General › Recover: go back to the version Evani.App had before its
// last update (src/main/recover.ts). One earlier version is kept; Recover takes
// Restart & update's own safe path (pause at a safe point, close, swap back,
// check it starts, or return to today's version with an error report). Once the
// pause begins, the Restart & update window shows it (App.tsx opens it).

import { useEffect, useState } from 'react'
import type { RecoverInfo } from '../../../shared/types'
import { api, errorText } from '../util'
import '../updateSummary.css'

// The short build id ("410fd3e" from "410fd3e + 3 uncommitted changes"), shown
// only on the small details line; the plain names below never carry it.
export function shortBuild(label?: string): string {
  if (!label || label === 'an unknown build' || label.startsWith('version')) return ''
  return label.split(' ')[0]
}

// What the row and the confirm step call the earlier version: "version 0.2.2", or,
// when today's has the same number (a local build), "the version from 15 Oct, 20:42".
export function recoverName(info: Pick<RecoverInfo, 'version' | 'label' | 'current' | 'keptAt'>): string {
  const kept = keptOn(info.keptAt)
  if (info.version && info.version !== info.current) return `version ${info.version}`
  if (kept) return `the version from ${kept}`
  return info.version ? `the earlier version ${info.version}` : 'the earlier version'
}

function keptOn(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}

function sizeText(mb?: number): string {
  if (typeof mb !== 'number' || mb <= 0) return ''
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.max(1, Math.round(mb))} MB`
}

export function whereFrom(info: RecoverInfo): string {
  if (info.how === 'release') return 'Downloaded again from the Evani.App website and checked first.'
  const size = sizeText(info.sizeMb)
  return `Kept on this PC${size ? ` (${size})` : ''}.`
}

export default function RecoverSettings({ onClose }: { onClose: () => void }) {
  const [info, setInfo] = useState<RecoverInfo | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState('')

  const load = () =>
    api
      .getRecoverInfo()
      .then(setInfo)
      .catch((e) => setInfo({ available: false, why: errorText(e) }))
  useEffect(() => {
    void load()
  }, [])

  const go = async () => {
    setStarting(true)
    setError('')
    try {
      // Resolves once the pause has begun; the Restart & update window then shows it.
      await api.beginRecover()
      onClose()
    } catch (e) {
      setError(errorText(e))
      setStarting(false)
      void load()
    }
  }

  if (!info) return <p className="muted small">Looking for the earlier version…</p>

  const name = recoverName(info)
  const kept = keptOn(info.keptAt)
  // A local build often has the same version number as today's: then the date tells them apart.
  const sameNumber = !!info.version && info.version === info.current
  const today = info.current && !sameNumber ? `today’s version (${info.current})` : 'today’s version'
  const hasKept = !!(info.version || info.label)
  const build = shortBuild(info.label)
  // The details line: the number and build, even when the name goes by date.
  const parts = [info.version && !name.includes(`version ${info.version}`) ? `version ${info.version}` : '', build ? `build ${build}` : '', kept && !name.includes(kept) ? `kept ${kept}` : ''].filter(Boolean).join(', ')
  const details = parts ? parts[0].toUpperCase() + parts.slice(1) : ''

  return (
    <div className="recover-settings" data-test="recover-settings">
      <p className="muted small">For when the last update isn’t working for you.</p>
      {hasKept && (
        <p className="small" data-test="recover-version">
          Goes back to <strong>{name}</strong>. {whereFrom(info)}
          {details && <span className="muted"> {details}.</span>}
        </p>
      )}
      {!confirming && (
        <div className="row">
          <button data-test="recover-open" disabled={!info.available} onClick={() => setConfirming(true)}>
            Recover…
          </button>
        </div>
      )}
      {!info.available && info.why && (
        <p className="muted small" data-test="recover-why">
          {info.why}
        </p>
      )}
      {confirming && info.available && (
        <div className="recover-confirm" data-test="recover-confirm">
          <p>
            <strong>Go back to {name}?</strong>
          </p>
          <ul className="small">
            {info.how === 'release' && <li>It downloads the earlier version first, which can take a few minutes. Nothing changes until it has been checked.</li>}
            <li>Work pauses at a safe point and is saved, just like Restart &amp; update.</li>
            <li>Evani.App closes, puts {name} back, checks it starts and opens again by itself. Paused work picks up where it left off.</li>
            <li>If the earlier version doesn’t start, {today} comes back and you get a plain report of what went wrong.</li>
            {info.dataNote && <li>{info.dataNote}</li>}
          </ul>
          {starting && (
            <div className="pause-progress small">
              <span className="pause-spinner" />
              <span>{info.how === 'release' ? 'Downloading the earlier version and checking it…' : 'Getting ready…'}</span>
            </div>
          )}
          <div className="row end">
            <button onClick={() => setConfirming(false)} disabled={starting}>
              Cancel
            </button>
            <button className="primary" data-test="recover-go" onClick={() => void go()} disabled={starting}>
              Go back
            </button>
          </div>
        </div>
      )}
      {error && <div className="error-line">{error}</div>}
    </div>
  )
}
