// The game recipe above the message box (src/shared/recipe.ts, Bible TOOL-42): every Evani.commons block pinned to this
// chat as ONE pill, "Game recipe · 47 blocks", never one chip each. The pill opens a tray: the blocks grouped by kind, a
// search, one compact row each (small picture, name, style, "not live yet" where evani.app has no approved version, an X),
// Clear all with a few seconds' undo, Save as recipe, and the recipes saved on this PC with Pin all.
// Every change is the owner's own click (finishedAct, src/main/finishedCards.ts). Names come from tabs and the library:
// shown as text, never as HTML.

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { finishedAct, useFinished } from '../finishedStore'
import { groupBlocks, isEngineBlock, notLiveCount, pillText, styleOfBlock, type RecipeBlock, type RecipeBlockView } from '../../../shared/recipe'
import { api } from '../util'
import '../recipe.css'

const PIN = 'M8 14.5s4.5-4 4.5-7.5a4.5 4.5 0 0 0-9 0c0 3.5 4.5 7.5 4.5 7.5Z'
const UNDO_MS = 6000

// ---- Small pictures: asked for one at a time, only for rows on screen, kept while the window is open ----
const pics = new Map<string, string | null>()
const want: string[] = []
let busy = false
const picListeners = new Set<() => void>()
const picSub = (l: () => void) => {
  picListeners.add(l)
  return () => picListeners.delete(l)
}
type PicApi = { recipePicture?: (block: string) => Promise<string | null> }
function pump(): void {
  const get = (api as unknown as PicApi | undefined)?.recipePicture
  if (busy || !get) return
  const block = want.shift()
  if (!block) return
  if (pics.has(block)) return pump()
  busy = true
  get(block)
    .then((s) => (typeof s === 'string' && s.startsWith('data:image/') ? s : null), () => null)
    .then((s) => {
      pics.set(block, s)
      busy = false
      for (const l of picListeners) l()
      pump()
    })
}
function usePic(block: string, visible: boolean): string | null {
  const get = () => pics.get(block) ?? null
  const src = useSyncExternalStore(picSub, get, get)
  useEffect(() => {
    if (!visible || pics.has(block) || want.includes(block)) return
    want.push(block)
    pump()
  }, [block, visible])
  return src
}

function Row({ b, projectId, onRemoved }: { b: RecipeBlockView; projectId: string; onRemoved: (b: RecipeBlock) => void }) {
  const ref = useRef<HTMLLIElement>(null)
  const [seen, setSeen] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el || seen || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver((es) => {
      if (es.some((e) => e.isIntersecting)) {
        setSeen(true)
        io.disconnect()
      }
    })
    io.observe(el)
    return () => io.disconnect()
  }, [seen])
  const pic = usePic(b.block, seen)
  const style = styleOfBlock(b.block)
  return (
    <li ref={ref} className="recipe-row" data-test="recipe-row" data-block={b.block} title={`${b.name}\n${b.block}${b.approved ? `\nApproved version on evani.app: ${b.approved.slice(b.approved.indexOf('#') + 1)}` : isEngineBlock(b) ? '\nComes with the engine (a code mechanic).' : '\nNot live yet: evani.app has no approved version of this block.'}`}>
      {pic ? <img className="recipe-pic" src={pic} alt="" /> : <span className="recipe-pic tile" aria-hidden="true">{(b.name || b.block).slice(0, 1).toUpperCase()}</span>}
      <span className="recipe-name">{b.name || b.block}</span>
      <span className="recipe-style">{style}</span>
      {!b.approved &&
        (isEngineBlock(b) ? (
          <span className="recipe-engine" title="A code mechanic: it comes with the engine (never sent for approval)">
            engine
          </span>
        ) : (
          <span className="recipe-notlive" data-test="recipe-notlive">
            not live yet
          </span>
        ))}
      <button
        type="button"
        className="icon-button small"
        data-test="recipe-remove"
        aria-label={`Remove ${b.name || b.block} from the recipe`}
        title="Remove from the recipe"
        onClick={() => {
          onRemoved(b)
          void finishedAct(projectId, { kind: 'recipe-unpin', block: b.block })
        }}
      >
        ×
      </button>
    </li>
  )
}

export default function RecipePill({ projectId }: { projectId: string }) {
  const view = useFinished(projectId)
  const recipe = view.recipe
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  // Esc or a click anywhere else closes the tray (like the app's other pop-ups); the message box keeps its room.
  useEffect(() => {
    if (!open) return
    const away = (e: Event) => {
      if (box.current && e.target instanceof Node && !box.current.contains(e.target)) setOpen(false)
    }
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && box.current?.contains(document.activeElement)) setOpen(false)
    }
    document.addEventListener('click', away, true)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('click', away, true)
      document.removeEventListener('keydown', esc)
    }
  }, [open])
  const [search, setSearch] = useState('')
  const [naming, setNaming] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [undo, setUndo] = useState<{ blocks: RecipeBlock[]; name: string | null; words: string } | null>(null)
  useEffect(() => {
    if (!undo) return
    const t = setTimeout(() => setUndo(null), UNDO_MS)
    return () => clearTimeout(t)
  }, [undo])
  useEffect(() => {
    if (!note) return
    const t = setTimeout(() => setNote(''), UNDO_MS)
    return () => clearTimeout(t)
  }, [note])
  const blocks = recipe?.blocks ?? []
  const saved = recipe?.saved ?? []
  if (!recipe || (!blocks.length && !saved.length && !undo)) return null
  const n = blocks.length
  const notLive = notLiveCount(blocks)
  const groups = groupBlocks(blocks, search)
  const shown = groups.reduce((m, g) => m + g.blocks.length, 0)
  const lock = recipe.lock
  const removed = (b: RecipeBlock) => setUndo({ blocks: [b], name: recipe.name, words: `Removed ${b.name || b.block}.` })
  const label = n ? pillText(n) : `Saved recipes · ${saved.length}`
  return (
    <div className="recipe" data-test="recipe" ref={box}>
      <div className="recipe-bar">
        <button type="button" className={`recipe-pill${n ? '' : ' empty'}`} data-test="recipe-pill" aria-expanded={open} onClick={() => setOpen(!open)} title={n ? `${label}${recipe.name ? ` (“${recipe.name}”)` : ''}: goes to the chat so the AI uses all of them in the game. Click to see them.` : 'Your saved game recipes'}>
          <svg className="recipe-pill-icon" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true">
            <path d={PIN} />
            <circle cx="8" cy="7" r="1.6" />
          </svg>
          <span className="recipe-pill-text">{label}</span>
          {recipe.name && n > 0 && <span className="recipe-pill-name">“{recipe.name}”</span>}
          {notLive > 0 && <span className="recipe-pill-warn">{notLive} not live yet</span>}
          <span className="recipe-pill-caret" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
        </button>
        {undo && (
          <span className="recipe-undo" role="status" data-test="recipe-undo">
            {undo.words}{' '}
            <button
              type="button"
              className="recipe-link"
              onClick={() => {
                void finishedAct(projectId, { kind: 'recipe-restore', blocks: undo.blocks, name: undo.name })
                setUndo(null)
              }}
            >
              Undo
            </button>
          </span>
        )}
        {note && !undo && (
          <span className="recipe-note" role="status">
            {note}
          </span>
        )}
      </div>
      {open && (
        <div className="recipe-tray" data-test="recipe-tray" role="region" aria-label="Game recipe">
          <div className="recipe-tools">
            <input className="recipe-search" type="search" placeholder="Search the recipe" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search the recipe" data-test="recipe-search" disabled={!n} />
            <span className="recipe-count" data-test="recipe-count">
              {search ? `${shown} of ${n}` : `${n} block${n === 1 ? '' : 's'}`}
            </span>
            {naming === null ? (
              <button type="button" className="recipe-btn" data-test="recipe-save" disabled={!n} onClick={() => setNaming(recipe.name ?? '')}>
                Save as recipe
              </button>
            ) : (
              <form
                className="recipe-naming"
                onSubmit={(e) => {
                  e.preventDefault()
                  const name = naming.trim()
                  if (!name) return
                  void finishedAct(projectId, { kind: 'recipe-save', name }).then((r) => setNote(r.ok ? `Saved as “${name}”.` : r.reason))
                  setNaming(null)
                }}
              >
                <input autoFocus value={naming} maxLength={80} placeholder="Recipe name" aria-label="Recipe name" data-test="recipe-name" onChange={(e) => setNaming(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setNaming(null)} />
                <button type="submit" className="recipe-btn primary" disabled={!naming.trim()}>
                  Save
                </button>
              </form>
            )}
            <button
              type="button"
              className="recipe-btn"
              data-test="recipe-clear"
              disabled={!n}
              onClick={() => {
                setUndo({ blocks, name: recipe.name, words: `Cleared ${n} block${n === 1 ? '' : 's'}.` })
                void finishedAct(projectId, { kind: 'recipe-clear' })
              }}
            >
              Clear all
            </button>
          </div>
          {lock && (lock.used > 0 || lock.newer > 0) && (
            <div className="recipe-lock" data-test="recipe-lock">
              Recorded in the game’s lock: {lock.used} of {lock.used + lock.notUsed}{lock.newer ? ` · ${lock.newer} block${lock.newer === 1 ? ' has' : 's have'} a newer approved version` : ''}
            </div>
          )}
          {(n > 0 || saved.length > 0) && (
            <div className="recipe-groups" data-test="recipe-groups">
              {groups.map((g) => (
                <section key={g.group} className="recipe-group">
                  <h4>
                    {g.group} <span className="recipe-group-n">{g.blocks.length}</span>
                  </h4>
                  <ul>
                    {g.blocks.map((b) => (
                      <Row key={b.block} b={b} projectId={projectId} onRemoved={removed} />
                    ))}
                  </ul>
                </section>
              ))}
              {n > 0 && !groups.length && <p className="recipe-empty">No pinned block matches “{search}”.</p>}
            {saved.length > 0 && (
              <div className="recipe-saved" data-test="recipe-saved">
                <h4>Saved recipes</h4>
                <ul>
                  {saved.map((r) => (
                    <li key={r.id} className="recipe-saved-row" data-test="recipe-saved-row">
                      <span className="recipe-name" title={r.name}>
                        {r.name}
                      </span>
                      <span className="recipe-style">
                        {r.blocks.length} block{r.blocks.length === 1 ? '' : 's'}
                      </span>
                      <button type="button" className="recipe-btn" data-test="recipe-pin-all" title="Pin all of its blocks to this chat (ones already pinned stay once)" onClick={() => void finishedAct(projectId, { kind: 'recipe-pin-saved', id: r.id }).then((x) => setNote(x.ok ? `Pinned “${r.name}”.` : x.reason))}>
                        Pin all
                      </button>
                      <button type="button" className="icon-button small" aria-label={`Delete the saved recipe ${r.name}`} title="Delete this saved recipe (the blocks pinned now stay)" onClick={() => void finishedAct(projectId, { kind: 'recipe-delete-saved', id: r.id })}>
                        ×
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
