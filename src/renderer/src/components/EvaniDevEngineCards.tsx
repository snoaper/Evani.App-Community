// The Evani.dev tab's cards for the engine installed with Evani.App (docs/evani-engine-in-app.md):
//   - RequirementsCard: a free Microsoft (or Apple) tool the build needs is missing: the checker's own
//     words, Install build tools (the official page; the user installs it), Check again, Not now;
//   - EngineProgress: the first start's "Getting Evani's game engine ready… 45%", or why it couldn't;
//   - UpgradeCard: "This game was made with engine X. Upgrade it to engine Y?", See the change (a dry
//     run with the before and after pictures), Upgrade, Not now; never switched silently.
// Plain words, sized by their own space (container queries in evaniDevEngine.css).

import { useState } from 'react'
import type { DevView } from '../../../shared/evaniDev'
import { PROBE_FAILED_TEXT, changedText, upgradeQuestion, type EngineAction } from '../../../shared/enginePack'
import '../evaniDevEngine.css'

const api = window.api

function useRun(): [string | null, (key: EngineAction, arg?: string) => Promise<void>] {
  const [busy, setBusy] = useState<string | null>(null)
  const run = async (key: EngineAction, arg?: string) => {
    setBusy(key)
    try {
      await api.evaniDevEngine(key, arg)
    } finally {
      setBusy(null)
    }
  }
  return [busy, run]
}

export function RequirementsCard({ view }: { view: DevView }) {
  const [busy, run] = useRun()
  const r = view.requirements
  if (!r) return null
  const checking = r.state === 'checking' || busy === 'reqcheck'
  return (
    <div className="evd-engine-card evd-reqs" role="status" data-test="evanidev-reqs" data-state={r.state}>
      <div className="evd-engine-text">
        {r.state === 'checking' && <b>Checking the build tools Evani needs…</b>}
        {r.state !== 'checking' && r.capabilities && r.capabilities.length > 0 && (
          <ul className="evd-caps" data-test="evanidev-req-caps">
            {r.capabilities.map((c) => (
              <li key={c.id} className={c.ready ? 'ok' : 'needs'} title={`${c.label}: ${c.status}`}>
                <b>{c.label}:</b> {c.ready ? 'ready' : c.status}
              </li>
            ))}
          </ul>
        )}
        {r.state !== 'checking' &&
          r.missing.map((m) => (
            <div key={m.id} className="evd-req" data-test={`evanidev-req-${m.id}`}>
              <b title={m.name}>{m.name}</b>
              <p>{m.message}</p>
              {m.install_hint && <p className="muted small">{m.install_hint}</p>}
            </div>
          ))}
        {r.state === 'probe-failed' && (
          <>
            <b>{PROBE_FAILED_TEXT}</b>
            {r.probeDetail && (
              <details className="small">
                <summary>Details</summary>
                <pre>{r.probeDetail}</pre>
              </details>
            )}
          </>
        )}
        {r.state === 'error' && <b>{r.error ?? 'The build tools check didn’t answer.'}</b>}
        {r.lowDisk && <p className="evd-warn small">{r.lowDisk}</p>}
        {r.state !== 'checking' && <p className="muted small">Playing and editing keep working; building games and importing models wait for this.</p>}
      </div>
      <div className="evd-engine-buttons">
        {r.state !== 'checking' &&
          r.missing.map((m) => {
            const label = m.id === 'vc-runtime' ? 'Install the C++ runtime' : r.missing.filter((x) => x.id !== 'vc-runtime').length > 1 ? `Install ${m.name}` : 'Install build tools'
            return (
              <button key={m.id} className={m.id === 'vc-runtime' && r.missing.length > 1 ? '' : 'primary'} disabled={!!busy} title={`${label}: opens Microsoft’s own page${m.install_url ? ` (${m.install_url})` : ''}`} onClick={() => void run('reqopen', m.id)} data-test={`evanidev-req-install-${m.id}`}>
                {label}
              </button>
            )
          })}
        <button disabled={checking || !!busy} onClick={() => void run('reqcheck')} data-test="evanidev-req-again">
          {checking ? 'Checking…' : 'Check again'}
        </button>
        <button disabled={!!busy} onClick={() => void run('reqdismiss')} data-test="evanidev-req-later">
          Not now
        </button>
      </div>
    </div>
  )
}

// While the engine is being set up on first start (or downloaded after an update).
export function EngineProgress({ view }: { view: DevView }) {
  const p = view.enginePack
  if (!p || !p.text) return null
  const pct = p.total ? Math.min(100, Math.floor(((p.done ?? 0) * 100) / p.total)) : null
  const working = p.phase === 'placing' || p.phase === 'checking' || p.phase === 'downloading'
  if (!working) return null
  return (
    <div className="evd-engine-progress" data-test="evanidev-engine-progress">
      <p>{p.text}</p>
      <div className="evd-bar" aria-hidden={pct === null}>
        <span style={{ width: `${pct ?? 15}%` }} className={pct === null ? 'evd-bar-busy' : ''} />
      </div>
      <p className="muted small">This happens once, after Evani.App is installed or updated.</p>
    </div>
  )
}

export function EngineRetry() {
  const [busy, run] = useRun()
  return (
    <button className="primary" disabled={!!busy} onClick={() => void run('pack-retry')} data-test="evanidev-engine-retry">
      {busy ? 'Trying…' : 'Try again'}
    </button>
  )
}

export function UpgradeCard({ view }: { view: DevView }) {
  const [busy, run] = useRun()
  const u = view.upgrade
  if (!u?.offer) return null
  const r = u.run
  const running = r?.state === 'running' || busy === 'upgrade-dry' || busy === 'upgrade'
  const pics = r?.pictures
  const report = r?.report
  return (
    <div className="evd-upgrade" data-test="evanidev-upgrade">
      <h2>{upgradeQuestion(u.offer)}</h2>
      <p className="muted">The game {u.offer.game} stays as it is until you choose Upgrade. A copy is built and checked first; the game itself changes only if the copy works.</p>
      {running && <p data-test="evanidev-upgrade-running">{r?.dry === false || busy === 'upgrade' ? 'Upgrading… this builds the game twice and can take a few minutes.' : 'Building a copy on the new engine to show you the change…'}</p>}
      {r && r.state !== 'running' && report && (
        <>
          <p className={report.pictures.flagged ? 'evd-warn' : ''} data-test="evanidev-upgrade-change">
            {changedText(report.pictures.changedPercent, report.pictures.flagged)}
          </p>
          {(pics?.before || pics?.after) && (
            <div className="evd-pictures">
              {pics?.before && (
                <figure>
                  <img src={pics.before} alt="The game on its own engine" />
                  <figcaption>Now (engine {u.offer.from})</figcaption>
                </figure>
              )}
              {pics?.after && (
                <figure>
                  <img src={pics.after} alt="The game on the new engine" />
                  <figcaption>After (engine {u.offer.to})</figcaption>
                </figure>
              )}
              {report.pictures.flagged && pics?.diff && (
                <figure>
                  <img src={pics.diff} alt="What changed, in red" />
                  <figcaption>What changed (red)</figcaption>
                </figure>
              )}
            </div>
          )}
          {!report.pictures.taken && report.pictures.notes[0] && <p className="muted small">{report.pictures.notes[0]}</p>}
        </>
      )}
      {r?.state === 'failed' && (
        <p className="error-line" data-test="evanidev-upgrade-error">
          {r.error ?? 'The upgrade didn’t work.'} The game is unchanged.
        </p>
      )}
      <div className="row wrap evd-engine-buttons">
        <button className={r?.state === 'done' && r.dry ? '' : 'primary'} disabled={running} onClick={() => void run('upgrade-dry')} data-test="evanidev-upgrade-see">
          See the change
        </button>
        <button className={r?.state === 'done' && r.dry ? 'primary' : ''} disabled={running} onClick={() => void run('upgrade')} data-test="evanidev-upgrade-go">
          Upgrade
        </button>
        <button disabled={running} onClick={() => void run('upgrade-dismiss')} data-test="evanidev-upgrade-later">
          Not now
        </button>
      </div>
    </div>
  )
}
