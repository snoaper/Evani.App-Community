// Evani Live › Project Setup › Edit stream deck (redesign step 2): the phone's button grid. Pick the grid size,
// click a cell, then give it an action: microphone, camera, next scene, a scene, a saved poll, one of this
// project's scripts, Go live or End stream. Move a button into an empty cell, or remove it. Every change goes
// through deck:edit (src/main/streamDeck.ts deckEdit: the same checked schema the AI's live_deck_* tools use) and
// the phone updates at once. Go live and End stream from the phone only open the same Review stream or End
// stream confirm on the PC (src/shared/streamDeck.ts live.stream.start / live.stream.end).
// The deck is one per computer (it lives with Evani Remote's pairing), so the editor shows that one deck.

import { useEffect, useState } from 'react'
import type { LiveView } from '../../../shared/liveStream'
import { DECK_ACTIONS, DECK_ICONS, DECK_LABEL_MAX, DECK_MAX_COLS, DECK_MAX_ROWS, deckFace, type Deck, type DeckButton, type DeckState } from '../../../shared/streamDeck'
import { api } from '../util'

type View = { deck: Deck; state: DeckState; project: string | null; images: Record<string, string> }
type Choice = { key: string; group: string; label: string; action: { id: string; args?: Record<string, unknown> }; look?: { label: string }; note?: string }

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)

/** What a cell can be given: the fixed controls, then this project's scenes, polls and scripts. */
export function deckChoices(view: LiveView): Choice[] {
  const out: Choice[] = [
    { key: 'mic', group: 'Controls', label: 'Microphone mute', action: { id: 'live.mic.toggle' } },
    { key: 'camera', group: 'Controls', label: 'Camera on or off', action: { id: 'live.camera.toggle' } },
    { key: 'next', group: 'Controls', label: 'Next scene', action: { id: 'live.scene.next' } },
    { key: 'start', group: 'Stream', label: 'Go live', action: { id: 'live.stream.start' }, note: 'Opens Review & go live on your PC' },
    { key: 'end', group: 'Stream', label: 'End stream', action: { id: 'live.stream.end' }, note: 'Asks on your PC first' }
  ]
  for (const s of view.scene?.scenes ?? []) out.push({ key: `scene:${s.id}`, group: 'Scenes', label: s.name, action: { id: 'live.scene.pick', args: { sceneId: s.id } }, look: { label: cut(s.name, DECK_LABEL_MAX) } })
  for (const p of view.show?.polls ?? []) {
    // the phone's poll button takes up to 4 short answers: longer saved polls are shortened to fit
    const options = p.options.filter(Boolean).slice(0, 4).map((o) => cut(o, 24))
    const question = cut(p.question, 90)
    if (question.length < 3 || options.length < 2) continue
    out.push({ key: `poll:${p.id}`, group: 'Polls', label: p.question, action: { id: 'live.poll.toggle', args: { question, options } }, look: { label: cut(`Poll: ${p.question}`, DECK_LABEL_MAX) } })
  }
  for (const s of view.show?.scripts ?? []) out.push({ key: `script:${s.id}`, group: 'Scripts', label: s.name, action: { id: 'live.script.run', args: { scriptId: s.id } }, look: { label: cut(s.name, DECK_LABEL_MAX) } })
  return out
}

function Face({ b, state, images }: { b: DeckButton; state: DeckState; images: Record<string, string> }) {
  const f = deckFace(b, state)
  return (
    <>
      {f.image && images[f.image] ? (
        <img src={images[f.image]} alt="" />
      ) : f.icon ? (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d={DECK_ICONS[f.icon]} />
        </svg>
      ) : null}
      <span className="ld-label ellipsis">{f.label}</span>
    </>
  )
}

export default function LiveDeckEditor({ view: live }: { view: LiveView }) {
  const [view, setView] = useState<View | null>(null)
  const [sel, setSel] = useState<{ row: number; col: number } | null>(null)
  const [moving, setMoving] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [said, setSaid] = useState('')
  useEffect(() => {
    let alive = true
    const load = () =>
      void api.liveDeckView().then(
        (v) => alive && setView(v),
        () => {}
      )
    load()
    const offState = api.onDeckState((state) => setView((v) => (v ? { ...v, state } : v)))
    const offConfig = api.onDeckConfig(() => load())
    return () => {
      alive = false
      offState()
      offConfig()
    }
  }, [])
  if (!view) return <p className="muted">Loading the stream deck…</p>
  const { deck, state } = view
  const at = (row: number, col: number) => deck.buttons.find((x) => x.row === row && x.col === col)
  const selected = sel ? at(sel.row, sel.col) : undefined
  const choices = deckChoices(live)

  const edit = async (e: Record<string, unknown>, words: string): Promise<boolean> => {
    setError('')
    setSaid('')
    const r = await api.liveDeckEdit(e)
    if (!r.ok) {
      setError(r.error)
      return false
    }
    const v = await api.liveDeckView().catch(() => null)
    if (v) setView(v)
    setSaid(words)
    return true
  }
  const grid = (rows: number, cols: number) => void edit({ op: 'grid', rows, cols }, `The deck is ${rows} × ${cols}.`)
  const assign = async (c: Choice) => {
    if (!sel) return
    const where = { row: sel.row, col: sel.col }
    // a new action gets a fresh button (and the registry's look), in the same cell
    if (selected && !(await edit({ op: 'remove', id: selected.id }, ''))) return
    await edit({ op: 'add', ...where, action: c.action, ...(c.look ? { look: c.look } : {}) }, `“${c.label}” is on row ${where.row + 1}, column ${where.col + 1}.`)
  }
  const click = (row: number, col: number) => {
    const b = at(row, col)
    if (moving) {
      if (!b) void edit({ op: 'edit', id: moving, row, col }, `Moved to row ${row + 1}, column ${col + 1}.`).then((ok) => ok && setSel({ row, col }))
      else setError('Move it into an empty cell.')
      setMoving(null)
      return
    }
    setSel({ row, col })
  }
  const groups = [...new Set(choices.map((c) => c.group))]
  const current = selected ? choices.find((c) => c.action.id === selected.action.id && JSON.stringify(c.action.args ?? {}) === JSON.stringify(selected.action.args ?? {})) : undefined

  return (
    <div className="ld" data-test="ld-editor">
      <div className="ld-top">
        <span className="ld-size">
          <b>Grid</b>
          <select aria-label="Rows" value={deck.rows} onChange={(e) => grid(Number(e.target.value), deck.cols)} data-test="ld-rows">
            {Array.from({ length: DECK_MAX_ROWS }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>
                {n} {n === 1 ? 'row' : 'rows'}
              </option>
            ))}
          </select>
          <span aria-hidden="true">×</span>
          <select aria-label="Columns" value={deck.cols} onChange={(e) => grid(deck.rows, Number(e.target.value))} data-test="ld-cols">
            {Array.from({ length: DECK_MAX_COLS }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>
                {n} {n === 1 ? 'column' : 'columns'}
              </option>
            ))}
          </select>
        </span>
        <span className="small muted">On your phone: Evani Remote › Stream deck. One deck for this computer.</span>
      </div>
      <div className="ld-cols">
        <div className="ld-phone" aria-label="Phone deck">
          <div className="ld-grid" style={{ gridTemplateColumns: `repeat(${deck.cols}, minmax(0, 1fr))` }} data-test="ld-grid">
            {Array.from({ length: deck.rows * deck.cols }, (_, i) => {
              const row = Math.floor(i / deck.cols)
              const col = i % deck.cols
              const b = at(row, col)
              const on = sel?.row === row && sel?.col === col
              const f = b ? deckFace(b, state) : null
              return (
                <button
                  key={i}
                  type="button"
                  className={`ld-cell${b ? '' : ' empty'}${on ? ' on' : ''}${moving && !b ? ' target' : ''}`}
                  style={f?.color ? { background: f.color, color: '#fff' } : undefined}
                  aria-pressed={on}
                  aria-label={b ? `${f?.label}: row ${row + 1}, column ${col + 1}` : `Empty: row ${row + 1}, column ${col + 1}`}
                  title={b ? DECK_ACTIONS[b.action.id].title : moving ? 'Move here' : 'Empty: click to give it a button'}
                  onClick={() => click(row, col)}
                  data-test="ld-cell"
                  data-row={row}
                  data-col={col}
                >
                  {b ? <Face b={b} state={state} images={view.images} /> : <span className="ld-plus" aria-hidden="true">{moving ? '↓' : '＋'}</span>}
                </button>
              )
            })}
          </div>
        </div>
        <div className="ld-side" data-test="ld-side">
          {!sel ? (
            <p className="muted">Click a cell to give it a button, or to change or move one.</p>
          ) : (
            <>
              <div className="ld-side-head">
                <b>
                  Row {sel.row + 1}, column {sel.col + 1}
                </b>
                <span className="small muted ellipsis">{selected ? `Now: ${current?.label ?? DECK_ACTIONS[selected.action.id].title}` : 'Empty'}</span>
              </div>
              {selected && (
                <div className="ld-side-acts">
                  <button type="button" className="small" aria-pressed={moving === selected.id} onClick={() => setMoving(moving === selected.id ? null : selected.id)} data-test="ld-move">
                    {moving === selected.id ? 'Cancel move' : '↔ Move to an empty cell'}
                  </button>
                  <button type="button" className="small danger-text" onClick={() => void edit({ op: 'remove', id: selected.id }, 'Button removed.')} data-test="ld-remove">
                    Remove
                  </button>
                </div>
              )}
              {moving && <p className="small ld-hint">Now click an empty cell.</p>}
              <div className="ld-choices" data-test="ld-choices">
                {groups.map((g) => (
                  <div key={g} className="ld-group">
                    <span className="small muted">{g}</span>
                    <div className="ld-chips">
                      {choices
                        .filter((c) => c.group === g)
                        .map((c) => (
                          <button key={c.key} type="button" className={`ld-chip${current?.key === c.key ? ' on' : ''}`} title={c.note ?? c.label} onClick={() => void assign(c)} data-test="ld-choice" data-key={c.key}>
                            <span className="ellipsis">{c.label}</span>
                            {c.note && <small className="muted ellipsis">{c.note}</small>}
                          </button>
                        ))}
                    </div>
                  </div>
                ))}
                {!(live.show?.polls ?? []).length && <p className="small muted">Save a poll (Live Studio › Chat › Poll) to put it on a button.</p>}
                {!(live.show?.scripts ?? []).length && <p className="small muted">Make a script (Project Setup › Scripts) to run it from a button.</p>}
              </div>
            </>
          )}
          {error && (
            <p className="small ld-error" role="alert" data-test="ld-error">
              {error}
            </p>
          )}
          {said && !error && <p className="small muted">{said}</p>}
        </div>
      </div>
      <p className="small muted">Go live and End stream from the phone never act by themselves: they open the same Review stream or End stream confirm on this PC.</p>
    </div>
  )
}
