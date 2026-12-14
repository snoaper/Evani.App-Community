// The shared game server's Loaded / Running panel (src/main/gameServer.ts, src/shared/gameServer.ts), opened by the
// Evani.dev tab's Games button. Worded after `ollama ps`: every game Evani.App can serve is Loaded; the ones in use
// are Running. Stop is offered only for what Evani.App started (it never stops anyone else's program); a finished
// game opens in the default browser at its own address. A strip in the tab's flow (the game page is drawn over
// the slot below, so nothing here may float over it); it sizes by its own width (@container, evaniDev.css).

import { useEffect, useState } from 'react'
import { EMPTY_GAME_SERVER, canStop, serverLine, sourceLabel, stateLabel, type GameServerView } from '../../../shared/gameServer'
import { api, errorText } from '../util'

export default function GameServerPanel() {
  const [v, setV] = useState<GameServerView>(EMPTY_GAME_SERVER)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    void api.gameServerView().then((next) => live && setV(next)).catch(() => {})
    const off = api.onGameServerUpdate((next) => setV(next))
    return () => {
      live = false
      off()
    }
  }, [])

  const run = async (what: string, fn: () => Promise<{ ok: boolean; error?: string; view: GameServerView }>) => {
    setBusy(what)
    setError(null)
    try {
      const r = await fn()
      setV(r.view)
      if (!r.ok && r.error) setError(r.error)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(null)
    }
  }
  const running = v.games.some((g) => g.state === 'running' || g.state === 'starting')

  return (
    <div className="gs-panel" data-test="game-server-panel" aria-label="Game server">
      <div className="gs-head">
        <strong>Game server</strong>
        <span className="gs-line ellipsis" title={serverLine(v)} role="status" data-test="game-server-line">
          {serverLine(v)}
        </span>
        <button className="text-button small" disabled={!!busy || (!v.up && !running)} onClick={() => void run('all', () => api.gameServerStopAll())} title="Stop every game Evani.App started, and the server itself. Programs started elsewhere keep running." data-test="game-server-stop-all">
          Stop all
        </button>
      </div>
      {error && (
        <div className="gs-error" role="alert" data-test="game-server-error">
          {error}
        </div>
      )}
      {v.games.length === 0 ? (
        <div className="gs-empty muted">No games loaded yet. A game shows here once it opens in this tab, or once it is built for the Evani library.</div>
      ) : (
        <ul className="gs-list" data-test="game-server-list">
          {v.games.map((g) => (
            <li key={g.name} className={`gs-row ${g.state}`} data-test={`game-server-row-${g.name}`}>
              <span className={`gs-dot ${g.state}`} aria-hidden="true" />
              <span className="gs-name ellipsis" title={`${g.label}\n${g.url}`}>
                {g.label}
              </span>
              <span className="gs-state ellipsis" title={g.error ?? stateLabel(g)}>
                {stateLabel(g)}
              </span>
              <span className="gs-source ellipsis muted" title={`${sourceLabel(g)}${g.coi ? ' · cross-origin isolated' : ''}${g.pid ? ` · process ${g.pid}` : ''}`}>
                {sourceLabel(g)}
                {g.coi ? ' · isolated' : ''}
              </span>
              <span className="gs-actions">
                {g.kind === 'static' && (
                  <button className="text-button small" disabled={!!busy} onClick={() => void run(`open:${g.name}`, () => api.gameServerOpen(g.name))} title={`Open ${g.label} in your browser at ${g.url}`}>
                    Open
                  </button>
                )}
                {canStop(g) && (
                  <button className="text-button small" disabled={!!busy} onClick={() => void run(`stop:${g.name}`, () => api.gameServerStop(g.name))} title={`Stop ${g.label}`} data-test={`game-server-stop-${g.name}`}>
                    Stop
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
