// Something the orchestrator showed in its chat (show_in_chat; the Evani Bible ORCH-35; src/shared/chatEmbeds.ts), drawn
// full width under its step with a capped height: a picture, a video, a 3D model, a web page, a note, text or code, a
// PDF or a plain file, or up to four of them side by side to compare.
//
//   - Opens by itself when it comes into view, with the setting on (Settings › AI & replies › Open things in chat
//     automatically), if it is among the chat's newest few and never closed; otherwise it waits behind its button.
//   - Scrolled fully out of view it closes: its viewer is unmounted (the 3D view's WebGL context lost, the page's frame
//     and the video removed), its button shows, and it opens again only on a click (remembered across restarts).
//   - At most MAX_LIVE_EMBEDS are open at once: opening another closes the one opened longest ago.
//   - Pages are in a locked-down frame (no access to Evani.App, no pop-ups, no camera or microphone, nothing plays by
//     itself until Sound on) and never take the keyboard when they open by themselves.
//   - Each has an Open in tab action (the Browser tab, the Viewer tab, the reader, or the computer's own app).

import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { EMBED_WORDS, bytesWords, closeIsRemembered, embedFileButtons, opensByItself, type ChatEmbed, type ChatEmbedItem, type EmbedKind, type EmbedOpen, type EmbedPlaceInfo } from '../../../shared/chatEmbeds'
import { api } from '../util'
import { onPhone } from '../onPhone'
import { openInBrowserTab } from '../browserStore'
import { openModelInViewer } from '../viewer/openRequest'
import { chatOpenInlineNow, newestRank, noteClosed, noteOpened, rememberClosed, useChatEmbeds, wasClosed } from '../chatEmbedStore'
import { RichPre } from './RichBlocks'
import ArtifactViewer from './ArtifactViewer'
import AudioBar from './AudioBar'
import MarkdownReader from './MarkdownReader'
import '../chatEmbeds.css'
import PhoneMedia from './PhoneMedia'

const InlineModel = lazy(() => import('./InlineModel'))

const ICONS: Record<EmbedKind, string> = { image: '▣', video: '▶', audio: '♪', model: '◆', page: '◎', markdown: '▤', text: '≡', pdf: '▤', file: '▢' }
const KIND_WORDS: Record<EmbedKind, string> = { image: 'Picture', video: 'Video', audio: 'Sound', model: '3D model', page: 'Web page', markdown: 'Note', text: 'Text', pdf: 'PDF', file: 'File' }

// Permissions the page's frame never gets; with sound on, only autoplay changes.
const DENIED = "camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; clipboard-read 'none'; usb 'none'; serial 'none'; hid 'none'; bluetooth 'none'; midi 'none'; payment 'none'; fullscreen 'none'"
export const FRAME_ALLOW_MUTED = `autoplay 'none'; ${DENIED}`
export const FRAME_ALLOW_SOUND = `autoplay *; ${DENIED}`
export const FRAME_SANDBOX = 'allow-scripts allow-same-origin allow-forms'

const FRAME_MIN_W = 240
const FRAME_MIN_H = 160

type Why = 'scrolled' | 'cap' | 'hand' | null

export default memo(function ChatEmbedView({ projectId, embed }: { projectId: string; embed: ChatEmbed }) {
  useChatEmbeds() // the setting and the live set
  const [open, setOpenState] = useState(false)
  const [auto, setAuto] = useState(false) // opened by itself (its page mustn't take the keyboard)
  const [why, setWhy] = useState<Why>(() => (wasClosed(embed.id) ? 'scrolled' : null))
  const box = useRef<HTMLDivElement>(null)
  const openRef = useRef(false)
  const opened = useRef({ auto: false, at: 0, scrolled: false }) // how and when it last opened; whether the chat scrolled since
  const id = embed.id
  const remembered = () => closeIsRemembered({ auto: opened.current.auto, openMs: Date.now() - opened.current.at, scrolled: opened.current.scrolled })

  // The chat (or the page) holding it scrolled while it was open: a scroll event on any of its scrolling ancestors.
  useEffect(() => {
    const onScroll = (e: Event) => {
      const t = e.target
      const el = box.current
      if (openRef.current && el && (t === document || (t instanceof Node && t.contains(el)))) opened.current.scrolled = true
    }
    document.addEventListener('scroll', onScroll, { capture: true, passive: true })
    return () => document.removeEventListener('scroll', onScroll, { capture: true })
  }, [])

  const show = useCallback(
    (by: 'auto' | 'click') => {
      openRef.current = true
      opened.current = { auto: by === 'auto', at: Date.now(), scrolled: false }
      setOpenState(true)
      setAuto(by === 'auto')
      setWhy(null)
      noteOpened(id, () => {
        openRef.current = false
        setOpenState(false)
        setWhy('cap')
      })
    },
    [id]
  )
  const hide = useCallback(
    (reason: Exclude<Why, null>) => {
      if (!openRef.current) return
      openRef.current = false
      setOpenState(false)
      noteClosed(id)
      // Pushed out of view before it was ever seen: closed and released, but free to open by itself again.
      if (reason === 'scrolled' && !remembered()) return setWhy(null)
      setWhy(reason)
      rememberClosed(id)
    },
    [id]
  )

  // In view: opens by itself when it may; fully out of view: closes, and stays closed until a click.
  useEffect(() => {
    const el = box.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(
      (entries) => {
        const e = entries[entries.length - 1]
        if (e.isIntersecting) {
          if (!openRef.current && opensByItself({ setting: chatOpenInlineNow(), closedBefore: wasClosed(id), newestRank: newestRank(id) })) show('auto')
        } else if (!el.querySelector('.embed-fs')) hide('scrolled') // a page shown full screen is on screen, wherever the chat scrolled
      },
      { threshold: 0 }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [id, show, hide])
  // Its row leaves the page (the chat draws only what is near the screen): a live viewer counts as scrolled away.
  useEffect(() => () => {
    if (openRef.current) {
      noteClosed(id)
      if (remembered()) rememberClosed(id)
    }
  }, [id])

  const single = embed.items.length === 1
  const first = embed.items[0]
  return (
    <div ref={box} className={`chat-embed${open ? ' open' : ''}`} data-test="chat-embed" data-embed={id} data-open={open ? 'yes' : 'no'}>
      <div className="chat-embed-head">
        <span className="chat-embed-icon" aria-hidden>
          {single ? ICONS[first.kind] : '▦'}
        </span>
        <span className="chat-embed-title ellipsis" title={embed.title}>
          {embed.title}
        </span>
        <span className="chat-embed-kind muted small">{single ? KIND_WORDS[first.kind] : `${embed.items.length} side by side`}</span>
        <span className="chat-embed-spacer" />
        {/* Closed, the full-width row below is its Open button (one, not two). */}
        {open && (
          <button type="button" className="chat-embed-btn" data-test="chat-embed-close" onClick={() => hide('hand')} title="Close it here (it opens again on a click)">
            {EMBED_WORDS.close}
          </button>
        )}
      </div>
      {open ? (
        <div className={single ? 'chat-embed-body' : 'chat-embed-body chat-embed-grid'}>
          {embed.items.map((item) => (
            <EmbedItem key={item.key} projectId={projectId} embedId={id} item={item} auto={auto} showTitle={!single} />
          ))}
        </div>
      ) : (
        <button type="button" className="chat-embed-closed" data-test="chat-embed-button" onClick={() => show('click')}>
          <span className="chat-embed-closed-label">{EMBED_WORDS.open}</span>
          <span className="muted small ellipsis">{why === 'scrolled' || why === 'cap' ? EMBED_WORDS.closedHint : embed.items.map((i) => i.title).join(' · ')}</span>
        </button>
      )}
    </div>
  )
})

// ---- Full screen and drag size (a page here; a finished model's 3D view too: FinishedModelCard.tsx) ----

export type EmbedFs = '' | 'screen' | 'window'

// Full screen for a live viewer: the whole monitor (HTML fullscreen on this stable box, so what it shows never reloads),
// or, if the window refuses that, this box covering the app window. Esc or the button leaves it. `enabled` false: it
// leaves full screen (the page stopped being shown).
export function useEmbedFullscreen(itemBox: React.RefObject<HTMLDivElement | null>, enabled: boolean): { fs: EmbedFs; toggle: () => void } {
  const [fs, setFs] = useState<EmbedFs>('')
  // The box that asked for full screen (a viewer that opens later than its card mounts has no box at first).
  const asked = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const boxNow = () => asked.current ?? itemBox.current
    const onChange = () => {
      const el = boxNow()
      setFs((f) => (el && document.fullscreenElement === el ? 'screen' : f === 'screen' ? '' : f))
    }
    document.addEventListener('fullscreenchange', onChange)
    return () => {
      document.removeEventListener('fullscreenchange', onChange)
      // Closed while full screen (Close, or the chat let it go): the screen comes back too.
      const el = boxNow()
      if (el && document.fullscreenElement === el) void document.exitFullscreen?.().catch(() => undefined)
    }
  }, [itemBox])
  // The page full screen only fills the app's own window (Evani.App's WebView2 window doesn't follow it by itself):
  // the window goes full screen with it, and back as it was after (chatEmbed:fullscreen, src/main/chatEmbeds.ts).
  useEffect(() => {
    if (fs !== 'screen') return
    void api.chatEmbedFullscreen(true).catch(() => undefined)
    return () => void api.chatEmbedFullscreen(false).catch(() => undefined)
  }, [fs])
  // Esc leaves it (also when the window, not the page, has the keyboard).
  useEffect(() => {
    if (!fs) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (fs === 'window') return setFs('')
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => setFs(''))
      else setFs('')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [fs])
  useEffect(() => {
    if (enabled) return
    const el = asked.current ?? itemBox.current
    if (el && document.fullscreenElement === el) void document.exitFullscreen().catch(() => undefined)
    setFs('')
  }, [enabled, itemBox])
  const toggle = () => {
    if (fs === 'screen') return void document.exitFullscreen?.().catch(() => setFs(''))
    if (fs === 'window') return setFs('')
    const el = itemBox.current
    asked.current = el
    // Its place in the chat is held while it is full screen: the chat doesn't shift, and it comes back where it was.
    const slot = el?.parentElement
    if (slot) slot.style.minHeight = `${Math.ceil(slot.getBoundingClientRect().height)}px`
    if (el?.requestFullscreen) el.requestFullscreen().catch(() => setFs('window'))
    else setFs('window')
  }
  useEffect(() => {
    const slot = itemBox.current?.parentElement
    if (!fs && slot) slot.style.minHeight = ''
  }, [fs, itemBox])
  return { fs, toggle }
}

// Drag to resize a viewer's box (the corner: both ways; the bottom edge: taller). The size is kept only while it is open.
export function useDragSize(box: React.RefObject<HTMLDivElement | null>, wrap: React.RefObject<HTMLDivElement | null>) {
  const [size, setSize] = useState<{ w: number | null; h: number | null }>({ w: null, h: null })
  const [dragging, setDragging] = useState(false)
  const startDrag = (axis: 'both' | 'y') => (e: React.PointerEvent<HTMLDivElement>) => {
    const b = box.current
    const w = wrap.current
    if (!b || !w || e.button !== 0) return
    e.preventDefault()
    const target = e.currentTarget
    target.setPointerCapture(e.pointerId)
    setDragging(true)
    // Nothing in the window gets selected while the pointer sweeps over it.
    window.getSelection()?.removeAllRanges()
    const html = document.documentElement
    const selectBefore = html.style.userSelect
    html.style.userSelect = 'none'
    const x0 = e.clientX
    const y0 = e.clientY
    const r = b.getBoundingClientRect()
    const maxW = w.parentElement?.clientWidth ?? r.width
    const move = (m: PointerEvent) => {
      const h = Math.round(Math.min(Math.max(r.height + m.clientY - y0, FRAME_MIN_H), window.innerHeight))
      const nw = Math.round(Math.min(Math.max(r.width + m.clientX - x0, FRAME_MIN_W), maxW))
      setSize((s) => ({ w: axis === 'both' ? nw : s.w, h }))
    }
    const end = () => {
      setDragging(false)
      html.style.userSelect = selectBefore
      target.removeEventListener('pointermove', move)
      target.removeEventListener('pointerup', end)
      target.removeEventListener('pointercancel', end)
    }
    target.addEventListener('pointermove', move)
    target.addEventListener('pointerup', end)
    target.addEventListener('pointercancel', end)
  }
  return { size, dragging, startDrag }
}

// ---- One item ----

function EmbedItem({ projectId, embedId, item, auto, showTitle }: { projectId: string; embedId: string; item: ChatEmbedItem; auto: boolean; showTitle: boolean }) {
  const [shown, setShown] = useState<EmbedOpen | null>(null)
  const [overlay, setOverlay] = useState<ReactNode>(null)
  const [note, setNote] = useState('')
  const [noteInfo, setNoteInfo] = useState(false) // the note is plain information (a fallback), not an error
  const [copied, setCopied] = useState(false)
  const [where, setWhere] = useState<EmbedPlaceInfo | null>(null) // its full path (or address), for the buttons' tooltips
  const [tries, setTries] = useState(0)
  useEffect(() => {
    let live = true
    setShown(null)
    api.chatEmbedOpen(projectId, embedId, item.key).then(
      (r) => live && setShown(r),
      () => live && setShown({ action: 'error', message: EMBED_WORDS.failed })
    )
    return () => {
      live = false
    }
  }, [projectId, embedId, item.key, tries])

  // Every item that comes from a file always has Open folder and Copy path (a url item: Copy link). The phone has no
  // folder to open: Copy path only.
  const phone = onPhone()
  const buttons = embedFileButtons(item, phone)
  useEffect(() => {
    let live = true
    setWhere(null)
    Promise.resolve()
      .then(() => api.chatEmbedPlace(projectId, embedId, item.key))
      .then(
      (r) => live && setWhere(r),
      () => undefined
    )
    return () => {
      live = false
    }
  }, [projectId, embedId, item.key])
  const tellNote = (words: string, info = false) => {
    setNote(words)
    setNoteInfo(info)
  }
  const system = (how: 'open' | 'folder') =>
    void api.chatEmbedSystem(projectId, embedId, item.key, how).then(
      (r) => tellNote(r.message ?? (r.ok ? '' : EMBED_WORDS.failed), r.ok),
      () => tellNote(EMBED_WORDS.failed)
    )
  const copy = () => {
    tellNote('')
    void (async () => {
      try {
        const r = await api.chatEmbedPlace(projectId, embedId, item.key).catch(() => ({ ok: false } as EmbedPlaceInfo))
        // The record can't say (the phone never learns a PC path): what the card itself carries, else plain words.
        const text = buttons.copy === 'link' ? (r.url ?? item.url) : (r.path ?? item.path)
        if (!text) return tellNote(r.message ?? EMBED_WORDS.noPathHere)
        await navigator.clipboard.writeText(text)
        setCopied(true)
        setTimeout(() => setCopied(false), 1800)
      } catch {
        tellNote(EMBED_WORDS.copyFailed)
      }
    })()
  }
  const fileWhere = buttons.copy === 'link' ? (where?.url ?? item.url ?? '') : (where?.path ?? '')
  const tab = tabAction(shown, projectId, embedId, item, setOverlay, system, (words) => tellNote(words))

  const itemBox = useRef<HTMLDivElement>(null)
  const framed = shown?.action === 'page' && shown.reach !== 'refuses' && shown.reach !== 'down'
  const { fs, toggle: toggleFs } = useEmbedFullscreen(itemBox, framed)

  return (
    <div ref={itemBox} className={`embed-item${fs ? ' embed-fs' : ''}${fs === 'window' ? ' embed-fs-window' : ''}`} data-kind={item.kind} data-fullscreen={fs || 'no'}>
      <div className="embed-item-head" data-test="embed-item-head">
        {showTitle && (
          <span className="embed-item-title ellipsis" title={item.title}>
            {ICONS[item.kind]} {item.title}
          </span>
        )}
        <span className="chat-embed-spacer" />
        {tab && (
          <button type="button" className="chat-embed-btn" data-test="chat-embed-tab" title={tab.hint} onClick={tab.run}>
            {tab.label}
          </button>
        )}
        {buttons.openFolder && (
          <button type="button" className="chat-embed-btn" data-test="embed-open-folder" title={fileWhere ? `${EMBED_WORDS.openFolderHint}: ${fileWhere}` : EMBED_WORDS.openFolderHint} onClick={() => system('folder')}>
            {EMBED_WORDS.openFolder}
          </button>
        )}
        {buttons.copy && (
          <button
            type="button"
            className="chat-embed-btn"
            data-test="embed-copy"
            data-copy={buttons.copy}
            title={fileWhere ? `${buttons.copy === 'link' ? EMBED_WORDS.copyLinkHint : EMBED_WORDS.copyPathHint}: ${fileWhere}` : buttons.copy === 'link' ? EMBED_WORDS.copyLinkHint : EMBED_WORDS.copyPathHint}
            onClick={copy}
          >
            {copied ? EMBED_WORDS.copied : buttons.copy === 'link' ? EMBED_WORDS.copyLink : EMBED_WORDS.copyPath}
          </button>
        )}
        {framed && (
          <button type="button" className="chat-embed-btn" data-test="embed-fullscreen" title={fs ? 'Leave full screen (Esc)' : 'Show this page full screen'} aria-pressed={!!fs} onClick={toggleFs}>
            {fs ? 'Exit full screen' : 'Full screen'}
          </button>
        )}
      </div>
      <div className="embed-item-stage">
        {!shown ? (
          <div className="embed-note muted" role="status">
            {EMBED_WORDS.loading}
          </div>
        ) : (
          <EmbedShown
            shown={shown}
            title={item.title}
            auto={auto}
            onRetry={() => setTries((n) => n + 1)}
            onSystem={system}
            onZoom={shown.action === 'image' ? () => setOverlay(<ArtifactViewer viewing={{ kind: 'image', src: shown.src, name: item.title || shown.name }} onClose={() => setOverlay(null)} />) : undefined}
          />
        )}
      </div>
      {note && (
        <div className={noteInfo ? 'embed-note muted' : 'embed-note error-line'} role={noteInfo ? 'status' : 'alert'} data-test="embed-item-note">
          {note}
        </div>
      )}
      {overlay && typeof document !== 'undefined' ? createPortal(overlay, document.body) : null}
    </div>
  )
}

// What Open in tab does for it, and its words; null: nothing more to open it in.
function tabAction(
  shown: EmbedOpen | null,
  projectId: string,
  embedId: string,
  item: ChatEmbedItem,
  setOverlay: (n: ReactNode) => void,
  system: (how: 'open' | 'folder') => void,
  setNote: (words: string) => void
): { label: string; hint: string; run: () => void } | null {
  if (!shown) return null
  const close = () => setOverlay(null)
  switch (shown.action) {
    case 'page':
      return { label: 'Open in Browser tab', hint: 'Open this page in the project’s Browser tab', run: () => openInBrowserTab(shown.url, projectId) }
    case 'model':
    case 'image':
      // Listed in the Viewer where it is first (its own list skips scratch and gitignored folders), else the chat's
      // kept copy of a model the project's folder doesn't hold (src/shared/viewerPin.ts).
      if (shown.rel || shown.action === 'model') {
        const target = { ...(shown.rel ? { rel: shown.rel } : {}), embed: { id: embedId, key: item.key } }
        return {
          label: 'Open in Viewer tab',
          hint: 'Open it in the project’s Viewer tab',
          run: () => {
            setNote('')
            void openModelInViewer(projectId, target).then((why) => setNote(why ?? ''))
          }
        }
      }
      if (shown.action === 'image') return { label: 'Open full size', hint: 'Look at it full size', run: () => setOverlay(<ArtifactViewer viewing={{ kind: 'image', src: shown.src, name: shown.name }} onClose={close} />) }
      return null
    case 'video':
      return { label: 'Open full size', hint: 'Play it full size', run: () => setOverlay(<ArtifactViewer viewing={{ kind: 'video', src: shown.src, name: shown.name }} onClose={close} />) }
    case 'markdown':
    case 'text':
      return {
        label: 'Open in reader',
        hint: 'Read it in Evani.App’s reader',
        run: () => setOverlay(<MarkdownReader reading={{ name: shown.name, text: shown.action === 'text' ? '```' + shown.ext + '\n' + shown.text + '\n```' : shown.text, clipped: shown.clipped }} target={{ projectId }} onClose={close} />)
      }
    case 'pdf':
      return { label: EMBED_WORDS.openWithApp, hint: 'Open it with this computer’s own PDF app', run: () => system('open') }
    default:
      return null // Open folder and Copy path are on every item (EmbedItem), not here
  }
}

// The viewer itself for one opened item (also a decision card's reading, opened under its Open button: CardReadingButton.tsx).
// onZoom: a click on a picture opens it full screen (ArtifactViewer: Esc, Close or a click outside shuts it).
export function EmbedShown({ shown, title, auto, onRetry, onSystem, onZoom }: { shown: EmbedOpen; title: string; auto: boolean; onRetry: () => void; onSystem: (how: 'open' | 'folder') => void; onZoom?: () => void }) {
  switch (shown.action) {
    case 'image': {
      const img = <img className="embed-image" src={shown.src} alt={title} draggable={false} data-test="embed-image" />
      if (!onZoom) return img
      return (
        <button type="button" className="embed-image-zoom" data-test="embed-image-zoom" title="Click to see it full screen" aria-label={`See ${title} full screen`} onClick={onZoom}>
          {img}
        </button>
      )
    }
    case 'video':
      return <EmbedVideo src={shown.src} name={title} />
    case 'audio':
      // A compact bar; it plays only on the owner's click (never autoplay), and the item's own gone/failed notes cover a missing file.
      return (
        <div className="embed-audio" data-test="embed-audio">
          <AudioBar src={shown.src} name={title} />
        </div>
      )
    case 'model':
      return (
        <Suspense fallback={<div className="embed-note muted">{EMBED_WORDS.loading}</div>}>
          <InlineModel src={shown.src} ext={shown.ext} name={title} />
        </Suspense>
      )
    case 'pdf':
      return <iframe className="embed-pdf" src={shown.src} title={title} referrerPolicy="no-referrer" tabIndex={auto ? -1 : 0} data-test="embed-pdf" />
    case 'page':
      if (shown.reach === 'refuses' || shown.reach === 'down')
        return (
          <div className="embed-note" role="status" data-test="embed-page-unavailable">
            {shown.reach === 'refuses' ? 'This site doesn’t allow being shown inside another app. Open it in the Browser tab.' : EMBED_WORDS.pageDown}{' '}
            <button type="button" className="text-button" onClick={onRetry}>
              Try again
            </button>
          </div>
        )
      return <EmbedFrame url={shown.url} name={title} auto={auto} />
    case 'markdown':
      return (
        <div className="embed-doc markdown" data-test="embed-markdown">
          <Markdown remarkPlugins={[remarkGfm]}>{shown.text}</Markdown>
          {shown.clipped && <p className="muted small">Only the start of a long file is shown.</p>}
        </div>
      )
    case 'text':
      return (
        <div className="embed-doc embed-text" data-test="embed-text">
          <RichPre>
            <code className={`language-${shown.ext}`}>{shown.text}</code>
          </RichPre>
          {shown.clipped && <p className="muted small">Only the start of a long file is shown.</p>}
        </div>
      )
    case 'file':
      return (
        <div className="embed-file" data-test="embed-file">
          <span className="embed-file-icon" aria-hidden>
            ▢
          </span>
          <span className="embed-file-name ellipsis" title={shown.name}>
            {shown.name}
          </span>
          {shown.bytes !== undefined && <span className="muted small">{bytesWords(shown.bytes)}</span>}
          <span className="chat-embed-spacer" />
          {shown.canOpen && (
            <button type="button" className="chat-embed-btn" onClick={() => onSystem('open')}>
              {EMBED_WORDS.openWithApp}
            </button>
          )}
        </div>
      )
    case 'html':
      // On the phone: a page's own HTML (src/main/phoneCardsCore.ts), with no scripts, forms or pop-ups.
      return <iframe className="embed-frame embed-html" srcDoc={shown.html} title={title} sandbox="" referrerPolicy="no-referrer" tabIndex={auto ? -1 : 0} data-test="embed-html" />
    case 'stream':
    case 'pdf-pages':
      // On the phone: a PDF page by page, or a picture or video over 4 MB fetched in pieces (src/shared/phoneMedia.ts).
      return <PhoneMedia shown={shown} title={title} />
    case 'link':
      // On the phone: a public page, opened in the phone's own browser.
      return (
        <div className="embed-note" data-test="embed-link">
          <a href={shown.url} target="_blank" rel="noopener noreferrer">
            Open {shown.name || 'the page'}
          </a>
        </div>
      )
    case 'gone':
      return (
        <div className="embed-note embed-gone" role="status" data-test="embed-gone">
          {shown.message}
        </div>
      )
    default:
      return (
        <div className="embed-note error-line" role="alert">
          {shown.message}{' '}
          <button type="button" className="text-button" onClick={onRetry}>
            Try again
          </button>
        </div>
      )
  }
}

// A video: never plays by itself. Unmounted, it lets go of its file and decoder at once.
function EmbedVideo({ src, name }: { src: string; name: string }) {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const v = ref.current
    return () => {
      if (!v) return
      v.pause()
      v.removeAttribute('src')
      v.load()
    }
  }, [src])
  return <video ref={ref} className="embed-video" src={src} controls preload="metadata" aria-label={name} data-test="embed-video" />
}

// A web page in a locked-down frame. Muted: nothing plays by itself until Sound on (which loads it again with autoplay
// allowed) or a click inside it. Opened by itself, it never takes the keyboard: focus it grabs while the pointer isn't
// over it goes straight back.
function EmbedFrame({ url, name, auto }: { url: string; name: string; auto: boolean }) {
  const [sound, setSound] = useState(false)
  const frame = useRef<HTMLIFrameElement>(null)
  const wrap = useRef<HTMLDivElement>(null)
  const box = useRef<HTMLDivElement>(null)
  // Drag size in px (null: the default). Kept only while this preview is open: never remembered.
  const { size, dragging, startDrag } = useDragSize(box, wrap)
  useEffect(() => {
    if (!auto) return
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null
    let over = false
    const w = wrap.current
    const enter = () => (over = true)
    const leave = () => (over = false)
    w?.addEventListener('pointerenter', enter)
    w?.addEventListener('pointerleave', leave)
    const onBlur = () =>
      setTimeout(() => {
        if (!over && document.activeElement === frame.current) {
          frame.current?.blur()
          if (before?.isConnected) before.focus({ preventScroll: true })
        }
      }, 0)
    window.addEventListener('blur', onBlur)
    return () => {
      w?.removeEventListener('pointerenter', enter)
      w?.removeEventListener('pointerleave', leave)
      window.removeEventListener('blur', onBlur)
    }
  }, [auto])
  return (
    <div ref={wrap} className={`embed-frame-wrap${dragging ? ' dragging' : ''}`} style={size.w ? { width: size.w } : undefined}>
      <div ref={box} className="embed-frame-box" style={size.h ? { height: size.h } : undefined}>
      <iframe
        key={sound ? 'sound' : 'muted'}
        ref={frame}
        className="embed-frame"
        src={url}
        title={name}
        sandbox={FRAME_SANDBOX}
        allow={sound ? FRAME_ALLOW_SOUND : FRAME_ALLOW_MUTED}
        referrerPolicy="no-referrer"
        tabIndex={auto ? -1 : 0}
        data-test="embed-frame"
      />
      <div className="embed-resize-edge" data-test="embed-resize-edge" onPointerDown={startDrag('y')} title="Drag to make it taller" />
      <div className="embed-resize-corner" data-test="embed-resize-corner" onPointerDown={startDrag('both')} title="Drag to resize" />
      </div>
      <div className="embed-frame-foot muted small">
        <span className="ellipsis" title={EMBED_WORDS.framed}>
          {sound ? EMBED_WORDS.framed : EMBED_WORDS.muted}
        </span>
        <span className="chat-embed-spacer" />
        <button type="button" className="text-button" data-test="embed-sound" onClick={() => setSound((s) => !s)} title={sound ? 'Mute it (the page loads again)' : 'Let it play sound (the page loads again)'}>
          {sound ? EMBED_WORDS.soundOff : EMBED_WORDS.soundOn}
        </button>
      </div>
    </div>
  )
}
