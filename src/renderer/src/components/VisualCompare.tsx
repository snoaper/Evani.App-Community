// "Compare before & after": a thread's changed web pages side by side, opened
// from its "ready to check" card (src/shared/visualReview.ts). Mounted once, in App.
//
//   the pages      a list on the left, each with a short line on what changed
//   the two sides  before and after of the chosen page, at desktop, tablet or
//                  phone width, scrolled together. Changed words are highlighted
//                  (added: green on the after side; removed: red, struck through,
//                  on the before side), worked out from each side's own words
//                  (the pages tell this view their words: visualCompareScript.ts)
//   your verdict   Looks good / Needs changes, as on the card: your words (and,
//                  if you like, a marked-up picture of both sides) go to the thread
//
// The pages come from small local servers (src/main/visualReview.ts) that read
// the two versions straight from git or the working copy; they stop on close.

import { useEffect, useRef, useState } from 'react'
import { COMPARE_WIDTHS, MAX_PAGE_WORDS, diffWords, type CompareWidth, type VisualPage, type VisualSession, type VisualStatus } from '../../../shared/visualReview'
import { firstWords } from '../../../shared/askUser'
import { api, errorText } from '../util'
import { closeCompare, openCompare, useCompareTarget, type CompareTarget } from '../visualCompareStore'
import { checkAsk, useAsk } from '../askStore'
import { showStudioReview } from './StudioReviewCard'
import { openCardStudioReview, type CardNotice } from '../cardOpen'
import Annotator from '../viewer/Annotator'
import Dictate from './Dictate'
import { useImageAttach } from '../useImageAttach'
import { ImageBox, ImagePickButton } from './ImageAttach'
import '../appStudio.css'
import '../visualCompare.css'

type Side = 'before' | 'after'
const KEY = '__vibedeckCompare'
const SIDES: Side[] = ['before', 'after']
const other = (s: Side): Side => (s === 'before' ? 'after' : 'before')
const HEAD_H = 30

// What pressing "Compare before & after" came to: it opened (maybe with a note, e.g. App Studio switched off), or
// there is nothing to compare any more (`missing`: the main process's reason; the card greys the button out).
export type CompareOutcome = { opened: true; notice: CardNotice | null } | { opened: false; missing: string }

// From a ready card: checked again first (the card's check may be old), then the pages open; an app App Studio
// reviews opens there (same scope). Never a silent no-op. `show`: where the pages open; the ready card passes its own
// place in the chat (the owner's default: it opens inside the chat, like the chat's other viewers, ORCH-35); without
// it, the full-window view.
export async function startCompare(
  r: { id: string; projectId: string; agentId: string; thread: string; visual?: { review: 'pages' | 'studio' } },
  show: (t: CompareTarget) => void = openCompare
): Promise<CompareOutcome> {
  const status = await api.visualStatus(r.projectId, r.agentId)
  const pages = () => show({ projectId: r.projectId, agentId: r.agentId, askId: r.id, title: r.thread, opened: Date.now() })
  if (!status.ok) return { opened: false, missing: status.why }
  if (status.review === 'pages') {
    pages()
    return { opened: true, notice: null }
  }
  const res = await api.visualOpen(r.projectId, r.agentId)
  if (res.kind === 'studio') return { opened: true, notice: await openCardStudioReview(r.projectId, res.appId) }
  if (res.kind === 'pages') {
    void api.visualClose(res.id).catch(() => {})
    pages()
    return { opened: true, notice: null }
  }
  return { opened: false, missing: res.why }
}

// The card's check when it is shown: null while it asks (or when there is nothing to ask about), else the answer.
export function useCompareStatus(projectId: string, agentId: string, on: boolean): VisualStatus | null {
  const [status, setStatus] = useState<VisualStatus | null>(null)
  useEffect(() => {
    if (!on) return
    let live = true
    api
      .visualStatus(projectId, agentId)
      .then((s) => live && setStatus(s))
      .catch(() => {}) // a failed check leaves the button on: the click checks again
    return () => {
      live = false
    }
  }, [projectId, agentId, on])
  return status
}

export default function VisualCompare() {
  const target = useCompareTarget()
  if (!target) return null
  return <CompareView key={target.opened} target={target} />
}

// Inside the chat, right under the ready card: the same view at the chat's width. The card's own Looks good / Needs
// changes sit just above it, so it has none of its own; Open full window moves it to the full-window view. Scrolled
// fully out of view it closes (its page servers stop) and opens again only on a click, as the chat's viewers do.
export function InlineCompare({ target, onClose }: { target: CompareTarget; onClose: () => void }) {
  return <CompareView key={target.opened} target={target} inline onClose={onClose} />
}

function pageName(p: VisualPage): { name: string; where: string } {
  const parts = p.path.split('/')
  const file = parts.pop() ?? p.path
  const folder = parts.join('/')
  if (/^index\.html?$/i.test(file) && parts.length) return { name: parts[parts.length - 1], where: parts.slice(0, -1).join('/') || 'the project folder' }
  return { name: file, where: folder || 'the project folder' }
}

const STATUS: Record<VisualPage['status'], string> = { changed: 'Changed', added: 'New', removed: 'Removed' }

function CompareView({ target, inline = false, onClose = closeCompare }: { target: CompareTarget; inline?: boolean; onClose?: () => void }) {
  const close = onClose
  const [session, setSession] = useState<VisualSession | null>(null)
  const [error, setError] = useState('')
  const [index, setIndex] = useState(0)
  const [width, setWidth] = useState<CompareWidth>(() => {
    const w = localStorage.getItem('compare:width')
    return w === 'tablet' || w === 'phone' ? w : 'desktop'
  })
  const [sync, setSync] = useState(() => localStorage.getItem('compare:sync') !== 'off')
  const [highlight, setHighlight] = useState(true)
  const [found, setFound] = useState<{ added: number; removed: number } | null>(null)
  const [at, setAt] = useState<{ index: number; count: number } | null>(null)
  const [elsewhere, setElsewhere] = useState(false)
  const [box, setBox] = useState({ w: 900, h: 600 })
  const frames = { before: useRef<HTMLIFrameElement | null>(null), after: useRef<HTMLIFrameElement | null>(null) }
  const stage = useRef<HTMLDivElement | null>(null)
  const words = useRef<Partial<Record<Side, { path: string; words: string[] }>>>({})
  const page = session?.pages[index] ?? null
  const live = useRef({ page, sync, highlight })
  live.current = { page, sync, highlight }

  useEffect(() => localStorage.setItem('compare:width', width), [width])
  useEffect(() => localStorage.setItem('compare:sync', sync ? 'on' : 'off'), [sync])

  // ---- Open (and close: its servers stop) ----
  useEffect(() => {
    let alive = true
    let id = ''
    api
      .visualOpen(target.projectId, target.agentId)
      .then((r) => {
        if (!alive) {
          if (r.kind === 'pages') void api.visualClose(r.id).catch(() => {})
          return
        }
        if (r.kind === 'pages') {
          id = r.id
          setSession(r)
        } else if (r.kind === 'studio') {
          close()
          void showStudioReview(target.projectId, r.appId)
        } else setError(r.why)
      })
      .catch((e) => alive && setError(errorText(e)))
    return () => {
      alive = false
      if (id) void api.visualClose(id).catch(() => {})
    }
  }, [])

  // ---- The stage's size: each side gets half, the page scaled to fit ----
  useEffect(() => {
    const el = stage.current
    if (!el) return
    const measure = () => setBox({ w: el.clientWidth, h: el.clientHeight })
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [!!session])

  const post = (side: Side, msg: Record<string, unknown>) => {
    const p = live.current.page
    const src = p?.[side]
    const win = frames[side].current?.contentWindow
    if (!src || !win) return
    try {
      win.postMessage({ ...msg, [KEY]: 1 }, new URL(src).origin)
    } catch {
      // It went somewhere else.
    }
  }

  const compare = () => {
    const p = live.current.page
    const b = words.current.before
    const a = words.current.after
    if (!p) return
    if (p.status === 'added') {
      if (a) setFound({ added: a.words.length, removed: 0 })
      return
    }
    if (p.status === 'removed') {
      if (b) setFound({ added: 0, removed: b.words.length })
      return
    }
    if (!a || !b) return
    if (a.path !== b.path) {
      setElsewhere(true)
      setFound(null)
      return
    }
    setElsewhere(false)
    const diff = diffWords(b.words, a.words)
    post('before', { type: 'mark', kind: 'removed', indices: diff.removed })
    post('after', { type: 'mark', kind: 'added', indices: diff.added })
    for (const s of SIDES) post(s, { type: 'highlight', on: live.current.highlight })
    setFound({ added: diff.added.length, removed: diff.removed.length })
    setAt(null)
  }

  // ---- What the pages say ----
  useEffect(() => {
    const on = (e: MessageEvent) => {
      const d = e.data
      if (!d || typeof d !== 'object' || !d[KEY] || !e.source) return
      const side: Side | null = e.source === frames.before.current?.contentWindow ? 'before' : e.source === frames.after.current?.contentWindow ? 'after' : null
      if (!side) return
      if (d.type === 'ready' && Array.isArray(d.words)) {
        const path = typeof d.path === 'string' ? d.path.slice(0, 2000) : ''
        words.current[side] = { path, words: d.words.slice(0, MAX_PAGE_WORDS).map((w: unknown) => String(w)) }
        // You followed a link on one side: the other goes there too.
        const there = words.current[other(side)]
        const otherSrc = live.current.page?.[other(side)]
        const otherFrame = frames[other(side)].current
        if (live.current.sync && there && there.path !== path && otherSrc && otherFrame) {
          try {
            otherFrame.src = new URL(path, otherSrc).toString()
            delete words.current[other(side)]
          } catch {
            // Not one of ours.
          }
        }
        compare()
      } else if (d.type === 'scroll' && typeof d.ratio === 'number' && live.current.sync) {
        post(other(side), { type: 'scrollTo', ratio: d.ratio })
      } else if (d.type === 'at') {
        setAt({ index: Number(d.index) || 0, count: Number(d.count) || 0 })
      }
    }
    window.addEventListener('message', on)
    return () => window.removeEventListener('message', on)
  }, [])

  // A new page: start afresh.
  useEffect(() => {
    words.current = {}
    setFound(null)
    setAt(null)
    setElsewhere(false)
  }, [index, session?.id])

  useEffect(() => {
    for (const s of SIDES) post(s, { type: 'highlight', on: highlight })
  }, [highlight])

  const next = (dir: 1 | -1) => post(found?.added ? 'after' : 'before', { type: 'next', dir })

  // ---- Keys: Esc closes, arrows step through the pages ----
  const [busyOverlay, setBusyOverlay] = useState(false) // the mark-up window is open
  useEffect(() => {
    if (inline) return // in the chat the keys stay the chat's own
    const key = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)
      if (busyOverlay || typing) return
      if (e.key === 'Escape') close()
      else if (e.key === 'ArrowDown' && session) setIndex((i) => Math.min(session.pages.length - 1, i + 1))
      else if (e.key === 'ArrowUp') setIndex((i) => Math.max(0, i - 1))
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [busyOverlay, session])

  // In the chat: fully out of view, it closes.
  const shell = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const el = shell.current
    if (!inline || !el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver((entries) => {
      if (!entries[entries.length - 1].isIntersecting) close()
    })
    io.observe(el)
    return () => io.disconnect()
  }, [inline])

  const dev = COMPARE_WIDTHS[width].width
  const colW = Math.max(120, (box.w - 12) / 2)
  const scale = Math.min(1, colW / dev)
  const frameH = Math.max(100, box.h - HEAD_H)

  const frame = (side: Side) => {
    const src = page?.[side]
    const count = found ? (side === 'before' ? found.removed : found.added) : null
    return (
      <div className="vc-side" key={side} style={{ width: colW }}>
        <div className="vc-side-head" style={{ height: HEAD_H }}>
          <strong>{side === 'before' ? 'Before' : 'After'}</strong>
          <span className="muted small ellipsis">{page ? (side === 'before' ? page.beforeLabel : page.afterLabel) : ''}</span>
          <span className="spacer" />
          {count !== null && page?.status === 'changed' && (
            <span className={`vc-count ${side}`}>
              {side === 'before' ? `${count} word${count === 1 ? '' : 's'} removed` : `${count} word${count === 1 ? '' : 's'} added`}
            </span>
          )}
        </div>
        <div className="vc-frame-wrap" style={{ width: colW, height: frameH }}>
          {src ? (
            <iframe
              key={`${session?.id}:${page?.path}:${side}`}
              ref={frames[side]}
              src={src}
              title={`${side === 'before' ? 'Before' : 'After'}: ${page?.path}`}
              sandbox="allow-scripts allow-same-origin"
              referrerPolicy="no-referrer"
              style={{ width: dev, height: frameH / scale, transform: `scale(${scale})` }}
            />
          ) : (
            <div className="vc-missing muted">
              {side === 'before' ? 'This page is new: there was no earlier version of it in git.' : 'This change removed the page.'}
            </div>
          )}
        </div>
      </div>
    )
  }

  const view = (
      <div className={`visual-compare studio-review${inline ? ' inline' : ''}`} role={inline ? 'region' : 'dialog'} aria-label="Compare before and after">
        <div className="vc-toolbar">
          <strong>Compare before &amp; after</strong>
          <span className="muted ellipsis vc-title" title={target.title}>
            {target.title}
          </span>
          <span className="spacer" />
          <span className="seg-group" title="How wide the pages are shown">
            {(Object.keys(COMPARE_WIDTHS) as CompareWidth[]).map((w) => (
              <button key={w} className={width === w ? 'seg active' : 'seg'} onClick={() => setWidth(w)}>
                {COMPARE_WIDTHS[w].label}
              </button>
            ))}
          </span>
          <label className="checkbox small" title="Scroll both sides together, and follow a link on both">
            <input type="checkbox" checked={sync} onChange={(e) => setSync(e.target.checked)} />
            Together
          </label>
          <label className="checkbox small" title="Highlight the words that changed">
            <input type="checkbox" checked={highlight} onChange={(e) => setHighlight(e.target.checked)} />
            Highlight changes
          </label>
          <button disabled={!found || (!found.added && !found.removed)} onClick={() => next(-1)} title="The previous change on this page">
            ‹ Previous
          </button>
          <button disabled={!found || (!found.added && !found.removed)} onClick={() => next(1)} title="The next change on this page">
            Next change ›
          </button>
          {at && (
            <span className="muted small">
              {at.index + 1} of {at.count}
            </span>
          )}
          {inline && (
            <button
              data-test="ready-compare-full"
              title="Open it full window"
              onClick={() => {
                const { opened: _o, ...t } = target
                openCompare(t)
                close()
              }}
            >
              Open full window
            </button>
          )}
          <button data-test="ready-compare-close" onClick={close} title={inline ? 'Close it here (Compare before & after brings it back)' : 'Close (Esc)'}>
            Close
          </button>
        </div>
        {!!session?.notes.length && (
          <div className="vc-notes">
            {session.notes.map((n, i) => (
              <div key={i}>{n}</div>
            ))}
          </div>
        )}
        {error ? (
          <div className="vc-empty">
            <p className="error-line">{error}</p>
            <button onClick={close}>Close</button>
          </div>
        ) : !session ? (
          <div className="vc-empty muted">Getting both versions of its pages ready…</div>
        ) : (
          <div className="vc-body">
            <aside className="vc-pages">
              <div className="vc-pages-title muted small">
                {session.pages.length} page{session.pages.length === 1 ? '' : 's'} changed
              </div>
              <div className="vc-page-list">
                {session.pages.map((p, i) => {
                  const n = pageName(p)
                  return (
                    <button key={p.path} className={i === index ? 'vc-page active' : 'vc-page'} title={p.path} onClick={() => setIndex(i)}>
                      <span className="vc-page-name">
                        <span className="ellipsis">{n.name}</span>
                        <span className={`vc-status ${p.status}`}>{STATUS[p.status]}</span>
                      </span>
                      <span className="vc-page-where muted small ellipsis">in {n.where}</span>
                      <span className="vc-page-summary small">{p.summary}</span>
                    </button>
                  )
                })}
              </div>
              {target.askId && !inline && <Verdict askId={target.askId} stage={stage} onBusy={setBusyOverlay} />}
            </aside>
            <div className="vc-stage" ref={stage}>
              {elsewhere && <div className="vc-elsewhere small">The two sides show different pages, so nothing is highlighted. Pick the page again on the left.</div>}
              {SIDES.map(frame)}
            </div>
          </div>
        )}
      </div>
  )
  if (inline)
    return (
      <div ref={shell} className="chat-embed open vc-inline" data-test="ready-compare-inline">
        {view}
      </div>
    )
  return <div className="modal-backdrop visual-compare-backdrop">{view}</div>
}

// ---- Looks good / Needs changes (the ready card's own answer) ----

function Verdict({ askId, stage, onBusy }: { askId: string; stage: React.MutableRefObject<HTMLDivElement | null>; onBusy: (on: boolean) => void }) {
  const r = useAsk(askId)
  const [changing, setChanging] = useState(false)
  const [text, setText] = useState('')
  const [shot, setShot] = useState<string | null>(null)
  const [attach, setAttach] = useState(true)
  const [annotating, setAnnotating] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pics = useImageAttach() // your own pictures, after the screenshot

  useEffect(() => onBusy(annotating), [annotating])

  if (!r) return null
  if (r.state !== 'pending') {
    return (
      <div className="vc-verdict muted small">
        {r.check?.verdict === 'good'
          ? 'You said it looks good.'
          : r.check?.verdict === 'changes'
            ? `You asked for changes: ${firstWords(r.check.feedback ?? '', 12)}`
            : 'This card is closed.'}
      </div>
    )
  }

  const act = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      await fn()
      closeCompare()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const take = async () => {
    setError('')
    const el = stage.current
    if (!el) return
    const b = el.getBoundingClientRect()
    try {
      const png = await api.viewerCapture({ x: b.left, y: b.top, width: b.width, height: b.height })
      setShot(png || null)
      setAttach(!!png)
    } catch (e) {
      setError(errorText(e))
    }
  }

  return (
    <div className="vc-verdict">
      {!changing ? (
        <div className="row">
          <button disabled={busy} onClick={() => setChanging(true)} title="It needs more work: tell the thread what to change">
            Needs changes
          </button>
          <button
            className="primary"
            disabled={busy}
            title="You've checked it and it's right: marks it verified and tells the thread"
            onClick={() =>
              void act(async () => {
                await checkAsk(askId, { verdict: 'good' })
                window.dispatchEvent(new CustomEvent('vibedeck:thread-marked'))
              })
            }
          >
            Looks good
          </button>
        </div>
      ) : (
        <form
          className="vc-changes"
          onSubmit={(e) => {
            e.preventDefault()
            if (text.trim() && !pics.adding)
              void act(() => checkAsk(askId, { verdict: 'changes', feedback: text, ...(shot && attach ? { png: shot } : {}), ...(pics.images.length ? { images: pics.payload() } : {}) }))
          }}
        >
          <ImageBox attach={pics}>
            <Dictate projectId={r.projectId}>
              <textarea data-slash="" rows={4} value={text} autoFocus placeholder="What doesn't look right, or what should change?" onPaste={pics.onPaste} onChange={(e) => setText(e.target.value)} />
            </Dictate>
          </ImageBox>
          <div className="row wrap">
            <ImagePickButton attach={pics} />
            {shot ? (
              <>
                <img className="vc-shot" src={`data:image/png;base64,${shot}`} alt="" />
                <label className="checkbox small">
                  <input type="checkbox" checked={attach} onChange={(e) => setAttach(e.target.checked)} />
                  Attach
                </label>
                <button type="button" onClick={() => setAnnotating(true)}>
                  Mark up…
                </button>
                <button type="button" onClick={() => void take()}>
                  Retake
                </button>
              </>
            ) : (
              <button type="button" onClick={() => void take()} title="A picture of both sides as they are now, to mark up and send with your words">
                Take a screenshot
              </button>
            )}
          </div>
          <div className="row">
            <span className="spacer" />
            <button type="button" disabled={busy} onClick={() => setChanging(false)}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={busy || !text.trim() || pics.adding} title="Sent to the thread word for word, with any pictures; it picks the work up again">
              Send
            </button>
          </div>
        </form>
      )}
      {error && <div className="error-line">{error}</div>}
      {annotating && shot && (
        <Annotator
          image={shot}
          onCancel={() => setAnnotating(false)}
          onDone={(png) => {
            setShot(png)
            setAttach(true)
            setAnnotating(false)
          }}
        />
      )}
    </div>
  )
}
