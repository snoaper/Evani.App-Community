// Evani.Map's "What is this?" (src/shared/evaniMapWhat.ts has the rules): the right-click menu on a group's dot, a
// group's card or a "Most connected" row, and the small pop-up next to what was clicked with the AI's plain answer.
//   menu   the app's own context-menu look (.context-menu), one item; Up/Down/Enter, Esc, a click outside or the window
//          losing focus close it.
//   pop-up asking (a calm loading line), the answer (with "Ask again", and a closed Details holding the names and
//          numbers), or the error with "Try again". When the answer spotted something: the notice "We spotted something
//          here. Want us to look into it?" with "Look into it" (one read-only helper, once) and "Not now" (nothing).
//          Placed beside the item on the side with room, inside the window at every width (shared/popoverPlacement.ts);
//          Esc, a click outside or scrolling the page under it close it.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { placePopover, type PlaceBox } from '../../../shared/popoverPlacement'
import { createLookChoice, LOOK_NO, LOOK_NOTICE, LOOK_YES, MAP_WHAT_MENU, type MapLookResult, type MapWhatAnswer, type MapWhatTarget } from '../../../shared/evaniMapWhat'
import { api, errorText } from '../util'

const MARGIN = 8

/** Pin a fixed box beside `anchor` (window coordinates), inside the window; corrected for a parent that moves fixed boxes. */
function placeBeside(el: HTMLElement, anchor: PlaceBox): void {
  const s = el.style
  s.transition = 'none'
  s.left = '0px'
  s.top = '0px'
  s.maxHeight = ''
  s.width = ''
  const cap = parseFloat(getComputedStyle(el).maxHeight)
  const p = placePopover({
    anchor,
    size: { width: el.offsetWidth, height: el.scrollHeight + (el.offsetHeight - el.clientHeight) },
    viewport: { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight },
    margin: MARGIN,
    gap: 6,
    ...(Number.isFinite(cap) ? { maxHeight: cap } : {})
  })
  if (p.width < el.offsetWidth) s.width = `${p.width}px`
  s.maxHeight = `${p.maxHeight}px`
  s.left = `${p.left}px`
  s.top = `${p.top}px`
  // A parent with containment or a transform is the fixed box's frame: measure and correct.
  const r = el.getBoundingClientRect()
  if (Math.abs(r.left - p.left) > 0.5) s.left = `${p.left - (r.left - p.left)}px`
  if (Math.abs(r.top - p.top) > 0.5) s.top = `${p.top - (r.top - p.top)}px`
}

function usePlaced(ref: React.RefObject<HTMLElement | null>, anchor: PlaceBox) {
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    placeBeside(el, anchor)
    // Later moves wait for the next frame: placing changes the box's size, and doing it inside the size watcher's own
    // call would loop.
    let frame = 0
    const go = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => placeBeside(el, anchor))
    }
    window.addEventListener('resize', go)
    const watch = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(go)
    watch?.observe(el)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('resize', go)
      watch?.disconnect()
    }
  }, [ref, anchor])
}

/** Closed by a press outside, the window losing focus, and (pop-up) the page scrolling under it. */
function useCloseOutside(ref: React.RefObject<HTMLElement | null>, onClose: () => void, onScroll: boolean) {
  useEffect(() => {
    const away = (e: Event) => {
      if (e.type === 'blur' || !ref.current?.contains(e.target as Node)) onClose()
    }
    window.addEventListener('mousedown', away, true)
    window.addEventListener('blur', away)
    if (onScroll) window.addEventListener('scroll', away, true)
    return () => {
      window.removeEventListener('mousedown', away, true)
      window.removeEventListener('blur', away)
      window.removeEventListener('scroll', away, true)
    }
  }, [ref, onClose, onScroll])
}

export const isMenuKey = (e: { key: string; shiftKey: boolean }): boolean => e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')
export const boxOf = (el: Element): PlaceBox => {
  const r = el.getBoundingClientRect()
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
}
export const pointBox = (x: number, y: number): PlaceBox => ({ left: x, top: y, right: x, bottom: y })

// ---- The menu ----

export function WhatMenu({ at, onPick, onClose }: { at: PlaceBox; onPick: () => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  usePlaced(ref, at)
  useCloseOutside(ref, onClose, true)
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('[role=menuitem]')?.focus({ preventScroll: true })
  }, [])
  return (
    <div
      className="context-menu emap-what-menu"
      ref={ref}
      role="menu"
      aria-label="This item"
      data-testid="emap-what-menu"
      onKeyDown={(e) => {
        if (e.key === 'Escape' || e.key === 'Tab') {
          e.preventDefault()
          e.stopPropagation()
          onClose()
        }
      }}
    >
      <button type="button" role="menuitem" data-testid="emap-what-item" onClick={onPick}>
        <span aria-hidden="true">?</span> {MAP_WHAT_MENU}
      </button>
    </div>
  )
}

// ---- The pop-up ----

type Shown = { state: 'asking' } | { state: 'done'; answer: MapWhatAnswer }
type Look = { state: 'open' } | { state: 'sending' } | { state: 'sent'; already: boolean } | { state: 'declined' } | { state: 'failed'; error: string }

const KIND_WORDS: Record<MapWhatTarget['kind'], string> = { group: 'This group of files', thing: 'This part of the project' }

export function WhatPopup({ projectId, target, anchor, onClose }: { projectId: string; target: MapWhatTarget; anchor: PlaceBox; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [shown, setShown] = useState<Shown>({ state: 'asking' })
  const [look, setLook] = useState<Look>({ state: 'open' })
  const choice = useRef<ReturnType<typeof createLookChoice> | null>(null)
  const seq = useRef(0)
  usePlaced(ref, anchor)
  useCloseOutside(ref, onClose, true)

  const ask = useCallback(
    (again: boolean) => {
      const mine = ++seq.current
      setShown({ state: 'asking' })
      setLook({ state: 'open' })
      choice.current = null
      api
        .evaniMapWhat(projectId, target, again)
        .then((answer: MapWhatAnswer) => mine === seq.current && setShown({ state: 'done', answer }))
        .catch((e: unknown) => mine === seq.current && setShown({ state: 'done', answer: { ok: false, error: errorText(e) } }))
    },
    [projectId, target]
  )
  useEffect(() => {
    ask(false)
    ref.current?.focus({ preventScroll: true })
    return () => {
      seq.current++
    }
  }, [ask])

  // The owner's own press: one helper, once; a press that failed to start can be tried again.
  const accept = () => {
    choice.current ??= createLookChoice(() => api.evaniMapLookInto(projectId, target))
    const sent = choice.current.accept()
    if (!sent) return
    setLook({ state: 'sending' })
    sent
      .then((r: MapLookResult) => {
        if (r.ok) setLook({ state: 'sent', already: r.already })
        else {
          choice.current = null
          setLook({ state: 'failed', error: r.error })
        }
      })
      .catch((e: unknown) => {
        choice.current = null
        setLook({ state: 'failed', error: errorText(e) })
      })
  }
  const decline = () => {
    choice.current ??= createLookChoice(() => api.evaniMapLookInto(projectId, target))
    choice.current.decline()
    setLook({ state: 'declined' })
  }

  const answer = shown.state === 'done' ? shown.answer : null
  return (
    <div
      className="emap-what"
      ref={ref}
      role="dialog"
      aria-label={MAP_WHAT_MENU}
      tabIndex={-1}
      data-testid="emap-what"
      data-state={shown.state === 'asking' ? 'asking' : answer?.ok ? 'answer' : 'error'}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          onClose()
        }
      }}
    >
      <div className="emap-what-head">
        <h4>{KIND_WORDS[target.kind]}</h4>
        <button type="button" className="emap-what-x" onClick={onClose} aria-label="Close" title="Close (Esc)" data-testid="emap-what-close">
          ×
        </button>
      </div>
      {shown.state === 'asking' && (
        <p className="emap-what-asking muted" role="status" data-testid="emap-what-asking">
          <span className="emap-what-spin" aria-hidden="true" />
          Asking your AI what this is…
        </p>
      )}
      {answer && !answer.ok && (
        <div className="emap-what-error" role="alert" data-testid="emap-what-error">
          <p>
            <b>That didn’t work.</b> {answer.error}
          </p>
          <button type="button" className="emap-what-btn" onClick={() => ask(true)} data-testid="emap-what-retry">
            Try again
          </button>
        </div>
      )}
      {answer && answer.ok && (
        <>
          <p className="emap-what-text" data-testid="emap-what-text" aria-live="polite">
            {answer.explanation}
          </p>
          {answer.issue && look.state !== 'declined' && (
            <div className="emap-what-issue" data-testid="emap-what-issue">
              <p className="emap-what-issue-head">
                <span aria-hidden="true">!</span> {LOOK_NOTICE}
              </p>
              <p className="emap-what-issue-what">{answer.issue}</p>
              {(look.state === 'open' || look.state === 'failed' || look.state === 'sending') && (
                <div className="emap-what-actions">
                  <button type="button" className="emap-what-btn primary" onClick={accept} disabled={look.state === 'sending'} data-testid="emap-what-look">
                    {look.state === 'sending' ? 'Starting…' : LOOK_YES}
                  </button>
                  <button type="button" className="emap-what-btn" onClick={decline} disabled={look.state === 'sending'} data-testid="emap-what-not-now">
                    {LOOK_NO}
                  </button>
                </div>
              )}
              {look.state === 'failed' && <p className="emap-bad">{look.error}</p>}
              {look.state === 'sent' && (
                <p className="emap-what-sent" data-testid="emap-what-sent">
                  {look.already ? 'A helper is already looking into it.' : 'A helper is looking into it.'} It changes nothing and reports back in Threads.
                </p>
              )}
            </div>
          )}
          <details className="emap-what-details">
            <summary>Details</summary>
            <ul>
              {answer.details.map((line) => (
                <li key={line} title={line}>
                  {line}
                </li>
              ))}
            </ul>
          </details>
          <div className="emap-what-foot">
            <span className="muted">{answer.remembered ? 'Remembered from earlier' : 'Answered just now'}</span>
            <button type="button" className="link" onClick={() => ask(true)} data-testid="emap-what-again">
              Ask again
            </button>
          </div>
        </>
      )}
    </div>
  )
}
