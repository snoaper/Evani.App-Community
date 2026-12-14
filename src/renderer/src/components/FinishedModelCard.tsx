// A finished job's 3D model (an Evani.commons column, or any other job: src/shared/finishedModels.ts; the owner, 19 Nov 2026)
// in the orchestrator chat:
// the chat's own 3D viewer (InlineModel.tsx, the one show_in_chat uses), circling the whole model by itself until it is
// clicked or dragged. Columns that finished within 10 minutes of each other are one card: the newest model shown, the rest
// listed to click. It has the chat viewer's Full screen and drag-to-resize (ChatEmbedView.tsx), Load in Evani.dev (the
// item's built Evani.dev view in the project's Evani.dev tab) and Open in Viewer tab.
//
//   - It shows by itself when it comes into view (Settings › AI & replies › Open things in chat automatically), once.
//   - It never takes the keyboard: nothing here moves the focus, and the 3D view can't be tabbed into.
//   - Untouched for MODEL_IDLE_CLOSE_MS (never while full screen) it closes: the 3D view is unmounted (its WebGL context
//     lost, its model's memory let go) and Show again takes its place. Scrolled out of view, or past the chat's cap of live
//     viewers (chatEmbedStore.ts), it closes the same way.

import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { MODEL_AUTO_SHOW_MS, MODEL_IDLE_CLOSE_MS, MODEL_WORDS, cardEndWords, cardHeadline, idleExpired, modelRowId, modelShowsByItself, shownOf, stackKindWords, type FinishedModelCard } from '../../../shared/finishedModels'
import type { EmbedOpen } from '../../../shared/chatEmbeds'
import { EMBED_WORDS } from '../../../shared/chatEmbeds'
import { api } from '../util'
import { chatOpenInlineNow, noteClosed, noteOpened, rememberClosed, useChatEmbeds, wasClosed } from '../chatEmbedStore'
import { loadModelInDev } from '../finishedModelsStore'
import { openModelInViewer } from '../viewer/openRequest'
import { useDragSize, useEmbedFullscreen } from './ChatEmbedView'
import '../chatEmbeds.css'

const InlineModel = lazy(() => import('./InlineModel'))

type Why = 'idle' | 'hand' | 'scrolled' | 'cap' | null
// A check page may shorten the idle time (scripts/finished-model-live.mjs); everyone else gets MODEL_IDLE_CLOSE_MS.
const idleMs = (): number => {
  const t = (globalThis as { __finishedModelIdleMs?: unknown }).__finishedModelIdleMs
  return typeof t === 'number' && t > 0 ? t : MODEL_IDLE_CLOSE_MS
}
const IDLE_LOOK_MS = 2000

export function FinishedModelStack({ stack, projectId }: { stack: FinishedModelCard[]; projectId?: string }) {
  useChatEmbeds() // the setting and the live set
  const rowId = modelRowId(stack)
  const [picked, setPicked] = useState<string | null>(null)
  const shown = shownOf(stack, picked) ?? stack[stack.length - 1]
  const others = stack.filter((c) => c.id !== shown.id).reverse()
  const ready = shown.state === 'ready' && !!shown.embedId
  const [open, setOpen] = useState(false)
  const [why, setWhy] = useState<Why>(() => (wasClosed(rowId) ? 'hand' : null))
  const [turn, setTurn] = useState(0) // each showing starts the circling afresh
  const [opened, setOpened] = useState<EmbedOpen | null>(null)
  const [note, setNote] = useState('')
  const box = useRef<HTMLDivElement>(null)
  const itemBox = useRef<HTMLDivElement>(null)
  const wrap = useRef<HTMLDivElement>(null)
  const frameBox = useRef<HTMLDivElement>(null)
  const inView = useRef(false)
  const openRef = useRef(false)
  const lastUse = useRef(Date.now())
  const { fs, toggle } = useEmbedFullscreen(itemBox, open && ready)
  const fsRef = useRef(fs)
  fsRef.current = fs
  const { size, dragging, startDrag } = useDragSize(frameBox, wrap)
  const used = useCallback(() => void (lastUse.current = Date.now()), [])

  const show = useCallback(() => {
    openRef.current = true
    lastUse.current = Date.now()
    setOpen(true)
    setWhy(null)
    setTurn((n) => n + 1)
    noteOpened(rowId, () => {
      openRef.current = false
      setOpen(false)
      setWhy('cap')
    })
  }, [rowId])
  const hide = useCallback(
    (reason: Exclude<Why, null>) => {
      if (!openRef.current) return
      openRef.current = false
      setOpen(false)
      noteClosed(rowId)
      setWhy(reason)
      rememberClosed(rowId)
    },
    [rowId]
  )
  const maybeShowByItself = useCallback(() => {
    if (openRef.current || !inView.current || !ready) return
    if (modelShowsByItself({ setting: chatOpenInlineNow(), closedBefore: wasClosed(rowId), at: shown.at, now: Date.now() })) show()
  }, [ready, rowId, shown.at, show])

  // In view: shows by itself when it may; fully out of view (and not full screen): closes, and waits for a click.
  useEffect(() => {
    const el = box.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(
      (entries) => {
        const e = entries[entries.length - 1]
        inView.current = e.isIntersecting
        if (e.isIntersecting) maybeShowByItself()
        else if (!fsRef.current) hide('scrolled')
      },
      { threshold: 0 }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [maybeShowByItself, hide])
  // Its model became ready while it was in view.
  useEffect(() => {
    if (ready) maybeShowByItself()
  }, [ready, maybeShowByItself])
  // Another job finished and joined this card: its model (the newest) shows by itself, even after an idle or scrolled close.
  // Only a close by hand keeps it closed (the owner said no), and only while it is in view and new enough.
  const newest = stack[stack.length - 1]
  const newestReady = newest.state === 'ready' && !!newest.embedId
  const firstNewest = useRef(newest.id)
  const shownFor = useRef<string | null>(null)
  const whyRef = useRef<Why>(why)
  whyRef.current = why
  useEffect(() => {
    if (newest.id === firstNewest.current || shownFor.current === newest.id || !newestReady) return
    shownFor.current = newest.id
    setPicked(null)
    if (whyRef.current === 'hand' || !inView.current || !chatOpenInlineNow() || Date.now() - newest.at >= MODEL_AUTO_SHOW_MS) return
    if (openRef.current) {
      lastUse.current = Date.now()
      setTurn((n) => n + 1)
    } else show()
  }, [newest.id, newest.at, newestReady, show])
  // Its row leaves the page (another project, the chat let it go): the viewer goes, and it stays closed until a click.
  useEffect(
    () => () => {
      if (openRef.current) {
        noteClosed(rowId)
        rememberClosed(rowId)
      }
    },
    [rowId]
  )
  // Untouched for the idle time (never while full screen): closed, its graphics memory let go.
  useEffect(() => {
    if (!open) return
    const t = setInterval(() => {
      if (idleExpired({ lastUse: lastUse.current, now: Date.now(), fullScreen: !!fsRef.current, idleMs: idleMs() })) hide('idle')
    }, Math.min(IDLE_LOOK_MS, idleMs()))
    return () => clearInterval(t)
  }, [open, hide])
  // Going in or out of full screen counts as use.
  useEffect(() => {
    lastUse.current = Date.now()
  }, [fs])
  // What the viewer opens: the chat's kept copy of the model.
  useEffect(() => {
    if (!open || !ready || !projectId || !shown.embedId) return setOpened(null)
    let live = true
    setOpened(null)
    api.chatEmbedOpen(projectId, shown.embedId, 'i0').then(
      (r) => live && setOpened(r),
      () => live && setOpened({ action: 'error', message: EMBED_WORDS.failed })
    )
    return () => {
      live = false
    }
  }, [open, ready, projectId, shown.embedId])

  const pick = (c: FinishedModelCard) => {
    setPicked(c.id)
    setNote('')
    lastUse.current = Date.now()
    setTurn((n) => n + 1)
    if (!openRef.current && c.state === 'ready') show()
  }
  const loadInDev = () => {
    if (!projectId) return
    used()
    setNote('')
    void loadModelInDev(projectId, shown.id).then((r) => setNote(r.ok ? '' : r.reason))
  }
  // The same model the preview shows: its file where it is in the project (a code-built one is in .evani/tmp, which the
  // Viewer's own list skips), else the chat's kept copy. Listed in the Viewer first, then opened (src/shared/viewerPin.ts).
  const canView = opened?.action === 'model' && !!shown.embedId
  const openInViewer = () => {
    if (!projectId || !canView || opened?.action !== 'model' || !shown.embedId) return
    used()
    setNote('')
    void openModelInViewer(projectId, { ...(opened.rel ? { rel: opened.rel } : {}), embed: { id: shown.embedId, key: 'i0' } }).then((why) => setNote(why ?? ''))
  }

  return (
    <div ref={box} className={`chat-embed finished-model${open ? ' open' : ''}`} data-test="finished-model" data-open={open ? 'yes' : 'no'} data-card={shown.id} data-state={shown.state} data-why={why ?? ''}>
      <div className="chat-embed-head">
        <span className="chat-embed-icon" aria-hidden>
          ◆
        </span>
        <span className="chat-embed-title ellipsis" title={cardHeadline(shown)}>
          {cardHeadline(shown)}
        </span>
        <span className="chat-embed-kind muted small">{stackKindWords(stack)}</span>
        <span className="chat-embed-spacer" />
        {open && (
          <button type="button" className="chat-embed-btn" data-test="finished-model-close" onClick={() => hide('hand')} title="Close it here (it opens again on a click)">
            {MODEL_WORDS.close}
          </button>
        )}
      </div>
      {shown.state === 'making' ? (
        <div className="embed-note muted" role="status" data-test="finished-model-making">
          {MODEL_WORDS.making}
        </div>
      ) : shown.state === 'failed' ? (
        <div className="embed-note error-line" role="status" data-test="finished-model-failed">
          {shown.why || 'Its 3D model couldn’t be made.'}
        </div>
      ) : open ? (
        <div className="chat-embed-body">
          <div ref={itemBox} className={`embed-item${fs ? ' embed-fs' : ''}${fs === 'window' ? ' embed-fs-window' : ''}`} data-kind="model" data-fullscreen={fs || 'no'}>
            <div className="embed-item-head">
              <span className="chat-embed-spacer" />
              <button type="button" className="chat-embed-btn" data-test="finished-model-dev" disabled={!shown.devView} title={shown.devView ? 'Open its Evani.dev view in the project’s Evani.dev tab' : MODEL_WORDS.noDevView} onClick={loadInDev}>
                {MODEL_WORDS.loadInDev}
              </button>
              {canView && (
                <button type="button" className="chat-embed-btn" data-test="finished-model-viewer" title="Open it in the project’s Viewer tab" onClick={openInViewer}>
                  Open in Viewer tab
                </button>
              )}
              <button type="button" className="chat-embed-btn" data-test="finished-model-fullscreen" title={fs ? 'Leave full screen (Esc)' : 'Show it full screen'} aria-pressed={!!fs} onClick={toggle}>
                {fs ? MODEL_WORDS.exitFullScreen : MODEL_WORDS.fullScreen}
              </button>
            </div>
            <div className="embed-item-stage">
              <div ref={wrap} className={`embed-frame-wrap${dragging ? ' dragging' : ''}`} style={size.w ? { width: size.w } : undefined}>
                <div ref={frameBox} className="embed-frame-box finished-model-box" style={size.h ? { height: size.h } : undefined}>
                  {!opened ? (
                    <div className="embed-note muted" role="status">
                      {EMBED_WORDS.loading}
                    </div>
                  ) : opened.action === 'model' ? (
                    <Suspense fallback={<div className="embed-note muted">{EMBED_WORDS.loading}</div>}>
                      <InlineModel key={`${shown.id}:${turn}`} src={opened.src} ext={opened.ext} name={shown.asset} orbit onUse={used} />
                    </Suspense>
                  ) : (
                    <div className="embed-note embed-gone" role="status">
                      {'message' in opened ? opened.message : EMBED_WORDS.failed}
                    </div>
                  )}
                  <div className="embed-resize-edge" data-test="embed-resize-edge" onPointerDown={(e) => (used(), startDrag('y')(e))} title="Drag to make it taller" />
                  <div className="embed-resize-corner" data-test="embed-resize-corner" onPointerDown={(e) => (used(), startDrag('both')(e))} title="Drag to resize" />
                </div>
                <div className="embed-frame-foot muted small">
                  <span className="ellipsis" title={MODEL_WORDS.orbitHint}>
                    {MODEL_WORDS.orbitHint}
                  </span>
                </div>
              </div>
            </div>
            {note && (
              <div className="embed-note error-line" role="alert" data-test="finished-model-note">
                {note}
              </div>
            )}
          </div>
        </div>
      ) : (
        <button type="button" className="chat-embed-closed" data-test="finished-model-show" onClick={show}>
          <span className="chat-embed-closed-label">{why ? MODEL_WORDS.showAgain : EMBED_WORDS.open}</span>
          <span className="muted small ellipsis">{why === 'idle' ? MODEL_WORDS.idleClosed : why === 'scrolled' || why === 'cap' ? EMBED_WORDS.closedHint : why === 'hand' ? MODEL_WORDS.closedByHand : `${shown.asset} · 3D model`}</span>
        </button>
      )}
      {others.length > 0 && (
        <div className="finished-model-others" data-test="finished-model-others">
          <span className="muted small">{MODEL_WORDS.alsoFinished}</span>
          {others.map((c) => (
            <button type="button" key={c.id} className="chat-embed-btn finished-model-pick" data-test="finished-model-pick" data-card={c.id} title={cardHeadline(c)} onClick={() => pick(c)}>
              <span className="ellipsis">{c.asset || (c.column ? `Column ${c.column}` : 'A job')}</span>
              <span className="muted small">{' · '}{c.state === 'making' ? 'making…' : c.state === 'failed' ? 'no model' : cardEndWords(c)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
