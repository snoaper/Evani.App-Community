// Evani Remote's Deck pane (docs/phone-stream-deck.md): the owner's stream deck for Evani.Live, one grid of buttons
// that fills the screen in portrait and landscape (a wide deck turns in portrait: src/shared/streamDeck.ts
// deckLayout). Each button's look comes from the PC's state (deckFace): the mic shows Muted while it is muted, Go
// live shows End stream while live. A tap sends the button's press (deckStore.ts); "End stream" asks for a second
// tap within 3 seconds. Nothing here decides what a button does: the PC checks and runs it.

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { DECK_ICONS, DECK_WORDS, deckFace, deckLayout, type DeckButton } from '../../../shared/streamDeck'
import { appShell } from '../../../shared/remoteUpdate'
import { deckSnapshot, pressButton, subscribeDeck, syncDeck } from './deckStore'

const CONFIRM_MS = 3000

function useSize<T extends HTMLElement>(): [React.RefObject<T | null>, { w: number; h: number }] {
  const ref = useRef<T>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }))
    ro.observe(el)
    setSize({ w: el.clientWidth, h: el.clientHeight })
    return () => ro.disconnect()
  }, [])
  return [ref, size]
}

export default function DeckPane({ visible, scope }: { visible: boolean; scope: 'view' | 'send' | null }) {
  const snap = useSyncExternalStore(subscribeDeck, deckSnapshot)
  const [gridRef, size] = useSize<HTMLDivElement>()
  const [armed, setArmed] = useState<string | null>(null) // a button waiting for its second tap
  const [pending, setPending] = useState<string | null>(null)
  const [line, setLine] = useState<{ text: string; bad: boolean } | null>(null)

  useEffect(() => {
    if (visible && snap.connected) void syncDeck()
  }, [visible, snap.connected])
  useEffect(() => {
    if (!armed) return
    const t = setTimeout(() => setArmed(null), CONFIRM_MS)
    return () => clearTimeout(t)
  }, [armed])
  useEffect(() => {
    if (!line) return
    const t = setTimeout(() => setLine(null), line.bad ? 6000 : 2500)
    return () => clearTimeout(t)
  }, [line])

  const { deck, state } = snap
  const canPress = scope === 'send' && snap.connected
  const shell = appShell(navigator.userAgent)
  const oldApp = !!deck && shell?.platform === 'android' && shell.version < deck.minApp
  const live = state['stream.live'] === true

  const press = async (b: DeckButton, confirm: boolean) => {
    if (confirm && armed !== b.id) {
      setArmed(b.id)
      return
    }
    setArmed(null)
    setPending(b.id)
    try {
      navigator.vibrate?.(12)
    } catch {
      // No vibration here.
    }
    const r = await pressButton(b.id)
    setPending(null)
    setLine(r.ok ? (r.words ? { text: r.words, bad: false } : null) : { text: r.error, bad: true })
  }

  const notes: string[] = []
  if (!snap.connected) notes.push(DECK_WORDS.offline)
  else if (scope === 'view') notes.push(DECK_WORDS.viewOnly)
  else if (snap.synced && state['deck.ready'] === false) notes.push(DECK_WORDS.noProject)
  if (oldApp && live) notes.push(DECK_WORDS.oldApp)

  const layout = deck ? deckLayout(deck, size.w, size.h, 8) : null
  return (
    <div className="deck-pane" data-remote="deck" data-live={live ? 'true' : 'false'}>
      <div className="deck-head">
        <span className={`deck-live ${live ? 'on' : ''}`} data-remote="deck-live">
          {live ? 'Live' : 'Not live'}
        </span>
        {snap.project && (
          <span className="deck-project" title={snap.project}>
            {snap.project}
          </span>
        )}
      </div>
      {notes.map((n) => (
        <p key={n} className="deck-note" role="status">
          {n}
        </p>
      ))}
      <div className="deck-grid-box" ref={gridRef}>
        {!deck ? (
          <p className="remote-empty muted">{snap.connected ? (snap.error || 'Loading the deck…') : DECK_WORDS.offline}</p>
        ) : !deck.buttons.length ? (
          <p className="remote-empty muted">{DECK_WORDS.empty}</p>
        ) : (
          layout && (
            <div
              className="deck-grid"
              data-remote="deck-grid"
              data-rows={layout.rows}
              data-cols={layout.cols}
              data-turned={layout.turned ? 'true' : 'false'}
              style={{ gridTemplateColumns: `repeat(${layout.cols}, ${layout.cell}px)`, gridTemplateRows: `repeat(${layout.rows}, ${layout.cell}px)` }}
            >
              {deck.buttons.map((b) => {
                const f = deckFace(b, state)
                const at = layout.place(b.row, b.col)
                const isArmed = armed === b.id
                const off = !canPress || f.disabled
                return (
                  <button
                    key={b.id}
                    type="button"
                    className={`deck-button${isArmed ? ' armed' : ''}${pending === b.id ? ' pending' : ''}`}
                    data-deck-button={b.id}
                    data-action={b.action.id}
                    disabled={off}
                    aria-label={f.detail ? `${f.label}, ${f.detail}` : f.label}
                    style={{ gridRow: at.row + 1, gridColumn: at.col + 1, ...(f.color ? { background: f.color, color: '#fff' } : {}), fontSize: Math.max(11, Math.min(18, layout.cell / 7)) }}
                    onClick={() => void press(b, f.confirm)}
                  >
                    {f.image && snap.images[f.image] ? (
                      <img className="deck-picture" src={snap.images[f.image]} alt="" draggable={false} />
                    ) : f.icon ? (
                      <svg className="deck-icon" viewBox="0 0 24 24" aria-hidden="true">
                        <path d={DECK_ICONS[f.icon]} />
                      </svg>
                    ) : null}
                    <span className="deck-label">{isArmed ? DECK_WORDS.tapAgain : f.label}</span>
                    {f.detail && !isArmed && <span className="deck-detail">{f.detail}</span>}
                  </button>
                )
              })}
            </div>
          )
        )}
      </div>
      <p className={`deck-line${line?.bad ? ' bad' : ''}`} role="status" data-remote="deck-line">
        {line?.text ?? ''}
      </p>
    </div>
  )
}
