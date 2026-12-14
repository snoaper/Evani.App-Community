// Pictures, videos and links in a worker's thread view (ThreadView.tsx), where the agent looked at,
// made or opened them (src/shared/threadMedia.ts works out which go where).
//
//   - a picture: a small preview, fetched only when it scrolls into view, with the other tiles in view in one call
//     (chatThumbsCore.ts previewBatch); drawn once and kept (chatPreview.ts), so a thread opened again paints at once;
//     click (or Enter) to see the full picture in the viewer (ArtifactViewer.tsx: Esc, Close or a click outside shuts it);
//   - a video: a small player that loads only its first frame, and Open for the big viewer;
//   - a sound: a compact player bar (AudioBar.tsx) that plays only when its Play is clicked;
//   - a link: a chip that opens the page in your normal browser (http and https only);
//   - a file that's gone, or one this view may not show: a plain note in its place.
//
// Every file is asked for by path from the main process (artifact:threadMedia, threadMediaCore.ts),
// which decides what may load; a screenshot with no file comes back from its transcript line
// (transcript:image). Nothing here reads a file or builds a file address itself.

import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { createPortal } from 'react-dom'
import { api } from '../util'
import { drawPreview, keepPreview, knownPreview } from '../chatPreview'
import type { PreviewRequest, PreviewResult } from '../../../shared/chatPreview'
import { VERDICT_WORDS, mediaGoneText, mediaHiddenText, mediaUncapturedText, pictureVerdict, safeWebUrl, type ThreadMediaResult, type ThreadMediaShown } from '../../../shared/threadMedia'
import ArtifactViewer, { type Viewing } from './ArtifactViewer'
import AudioBar from './AudioBar'

const KEEP = 24 // pictures kept loaded in the window (each up to a few MB)
const cache = new Map<string, ThreadMediaResult>()

function remember(id: string, r: ThreadMediaResult): ThreadMediaResult {
  cache.delete(id)
  cache.set(id, r)
  while (cache.size > KEEP) cache.delete(cache.keys().next().value!)
  return r
}

// A helper's picture is its own entry's (each entry keeps its own copy: a later file of the same name is another one).
const mediaId = (projectId: string, transcriptKey: string | undefined, item: ThreadMediaShown): string =>
  item.inline !== undefined ? `${transcriptKey}|${item.entry}|${item.inline}` : transcriptKey ? `${transcriptKey}|${item.entry}|${item.path}` : `${projectId}|${item.path}`

// The full picture (the viewer's, and a tile's when no preview can be had).
async function load(projectId: string, transcriptKey: string | undefined, item: ThreadMediaShown): Promise<ThreadMediaResult> {
  const id = mediaId(projectId, transcriptKey, item)
  const known = cache.get(id)
  if (known) return known
  // A name with a blank still in it ($OUT, {f}) was never a file.
  if (item.placeholder) return { action: 'uncaptured', name: item.label }
  try {
    if (item.inline !== undefined) {
      const r = transcriptKey ? await api.transcriptImage(transcriptKey, item.entry, item.inline) : null
      return remember(id, r ? { action: 'image', name: item.label, src: r.src } : { action: 'missing', name: item.label })
    }
    if (!item.path) return { action: 'unavailable', name: item.label }
    // Named by its transcript entry: a helper's own picture also loads from its work folder, or the copy kept with
    // the conversation once that is gone (threadMediaCore.ts resolveHelperPicture).
    const r = await api.threadMediaResolve(projectId, item.path, transcriptKey ? { key: transcriptKey, entry: item.entry } : undefined)
    if (r.action !== 'image' && item.alsoInline !== undefined && transcriptKey) {
      // A picture it read is inside the transcript too: shown from there once the file and its copy are gone.
      const inline = await api.transcriptImage(transcriptKey, item.entry, item.alsoInline).catch(() => null)
      if (inline) return remember(id, { action: 'image', name: item.label, src: inline.src })
    }
    return remember(id, r)
  } catch {
    return { action: 'unavailable', name: item.label }
  }
}

// ---- Previews: the tiles in view asked for together, in one call ----

type Pending = { req: PreviewRequest; done: (r: PreviewResult) => void }
const queued = new Map<string, Pending[]>() // project + transcript -> tiles waiting for the next call

function askPreview(projectId: string, transcriptKey: string, req: PreviewRequest): Promise<PreviewResult> {
  const group = `${projectId}\n${transcriptKey}`
  return new Promise((done) => {
    const list = queued.get(group)
    if (list) return void list.push({ req, done })
    queued.set(group, [{ req, done }])
    // Tiles that come into view together go in one call.
    setTimeout(() => {
      const all = queued.get(group) ?? []
      queued.delete(group)
      for (let i = 0; i < all.length; i += 48) {
        const part = all.slice(i, i + 48)
        api
          .threadMediaPreviews(projectId, transcriptKey, part.map((p) => p.req))
          .then((rs) => part.forEach((p, n) => p.done(rs[n] ?? { action: 'unavailable', name: p.req.label })))
          .catch(() => part.forEach((p) => p.done({ action: 'unavailable', name: p.req.label })))
      }
    }, 0)
  })
}

// A tile's picture: its preview when there is one (kept, or drawn now from the full picture and handed back to keep),
// else the full picture. A picture that can't be shown answers as before (missing, unavailable, uncaptured).
async function loadPreview(projectId: string, transcriptKey: string | undefined, item: ThreadMediaShown): Promise<ThreadMediaResult> {
  const id = mediaId(projectId, transcriptKey, item)
  const kept = knownPreview(id)
  if (kept) return { action: 'image', name: item.label, src: kept }
  // The phone's window, a tile with no transcript, or a name that was never a file: the full picture, as before.
  if (!transcriptKey || item.placeholder || typeof api.threadMediaPreviews !== 'function') return load(projectId, transcriptKey, item)
  const r = await askPreview(projectId, transcriptKey, {
    entry: item.entry,
    label: item.label,
    ...(item.path ? { path: item.path } : {}),
    ...(item.inline !== undefined ? { inline: item.inline } : {}),
    ...(item.alsoInline !== undefined ? { alsoInline: item.alsoInline } : {})
  })
  if (r.action !== 'image') return r
  if (r.thumb) {
    keepPreview(id, r.thumb)
    return { action: 'image', name: r.name, src: r.thumb }
  }
  // No preview yet: the full picture paints now, and its preview is drawn after, off the way, for next time.
  const full: ThreadMediaResult = { action: 'image', name: r.name, src: r.src }
  remember(id, full) // for the viewer
  const thumbKey = r.thumbKey
  setTimeout(() => {
    void drawPreview(r.src)
      .then((drawn) => {
        if (!drawn) return
        keepPreview(id, drawn.url)
        if (drawn.bytes && thumbKey) void api.saveThreadThumb(thumbKey, drawn.bytes).catch(() => undefined)
      })
      .catch(() => undefined)
  }, 250)
  return full
}

// Loads once it's on screen (or near it). `preview`: a picture tile (its small preview, see loadPreview).
function useWhenSeen(item: ThreadMediaShown, projectId: string, transcriptKey: string | undefined, preview = false) {
  const box = useRef<HTMLDivElement>(null)
  // A preview this window already has paints with the tile itself, no wait.
  const now = (): ThreadMediaResult | null => {
    const src = preview ? knownPreview(mediaId(projectId, transcriptKey, item)) : undefined
    return src ? { action: 'image', name: item.label, src } : null
  }
  const [result, setResult] = useState<ThreadMediaResult | null>(now)
  const id = `${projectId}|${transcriptKey}|${item.entry}|${item.key}`
  useEffect(() => {
    const ready = now()
    setResult(ready)
    if (ready) return
    const el = box.current
    if (!el) return
    let live = true
    const seen = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return
        seen.disconnect()
        void (preview ? loadPreview : load)(projectId, transcriptKey, item).then((r) => live && setResult(r))
      },
      { rootMargin: '200px' }
    )
    seen.observe(el)
    return () => {
      live = false
      seen.disconnect()
    }
  }, [id]) // eslint-disable-line react-hooks/exhaustive-deps
  return { box, result }
}

const VIDEO_ICON = (
  <svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true">
    <path d="M5 3.5v9l7-4.5z" />
  </svg>
)

const LINK_ICON = (
  <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
    <path d="M6.5 9.5l3-3M7 4.5l1-1a2.5 2.5 0 013.5 3.5l-1 1M9 11.5l-1 1A2.5 2.5 0 014.5 9l1-1" />
  </svg>
)

function Placeholder({ projectId, item, result }: { projectId: string; item: ThreadMediaShown; result: ThreadMediaResult }) {
  const kind = item.kind === 'video' ? 'video' : item.kind === 'audio' ? 'audio' : 'image'
  const [note, setNote] = useState<string | null>(null)
  const text =
    result.action === 'missing' ? mediaGoneText(kind, item.label) : result.action === 'uncaptured' ? mediaUncapturedText(kind, item.label) : mediaHiddenText(kind, item.label)
  // A file this view may not show, that is still there: Open hands it to the usual opener (it decides).
  const openable = result.action === 'unavailable' && !!item.path
  const open = async () => {
    try {
      const r = await api.artifactOpen(projectId, { path: item.path })
      setNote(r.action === 'error' ? r.message : r.action === 'system' ? `Opened ${r.name} with the app on your computer.` : r.action === 'folder' ? `Showed ${r.name} in File Explorer.` : null)
    } catch {
      setNote('That could not be opened.')
    }
  }
  return (
    <div className="tv-media-gone" role="note" data-test="thread-media-placeholder" title={item.path ?? item.label}>
      <span>{text}</span>
      {openable && (
        <button className="text-button" onClick={() => void open()}>
          Open
        </button>
      )}
      {note && <span className="tv-media-note">{note}</span>}
    </div>
  )
}

function Picture({ projectId, transcriptKey, item, onView }: { projectId: string; transcriptKey?: string; item: ThreadMediaShown; onView: Dispatch<SetStateAction<Viewing | null>> }) {
  const { box, result } = useWhenSeen(item, projectId, transcriptKey, true)
  const [broken, setBroken] = useState(false)
  // A name only seen in printed text (a listing, a script) that Evani.App never found: not a picture of this job.
  if (result?.action === 'uncaptured' && item.guessed && !item.placeholder) return null
  if (result && (result.action === 'missing' || result.action === 'unavailable' || result.action === 'uncaptured' || broken)) {
    return (
      <div ref={box} className={item.markdown ? 'tv-media-cell posted' : 'tv-media-cell'}>
        <Placeholder projectId={projectId} item={item} result={broken ? { action: 'unavailable', name: item.label } : result} />
        {item.markdown && <PictureCaption item={item} />}
      </div>
    )
  }
  const src = result && (result.action === 'image' || result.action === 'video') ? result.src : null
  // The viewer opens at once on the tile's preview and shows the full picture as soon as it is here.
  const view = (shown: string) => {
    onView({ kind: 'image', src: shown, name: item.label })
    void load(projectId, transcriptKey, item).then((full) => {
      if (full.action === 'image' && full.src !== shown) onView((v) => (v && v.kind === 'image' && v.src === shown ? { ...v, src: full.src } : v))
    })
  }
  // A picture the helper showed in its update is drawn bigger than the ones its tools touched.
  return (
    <div ref={box} className={item.markdown ? 'tv-media-cell posted' : 'tv-media-cell'}>
      <button
        className="tv-media-thumb"
        data-test="thread-media-image"
        title={`${item.label}. Click to enlarge.`}
        aria-label={`Enlarge ${item.label}`}
        disabled={!src}
        onClick={() => src && view(src)}
      >
        {src ? <img src={src} alt={item.label} draggable={false} decoding="async" onError={() => setBroken(true)} /> : <span className="tv-media-wait">…</span>}
      </button>
      <PictureCaption item={item} />
    </div>
  )
}

// Under a picture: its progress note (WORK-18: "Progressing", "Regressed" or "No change", and the helper's few words),
// or its name.
function PictureCaption({ item }: { item: ThreadMediaShown }) {
  const v = item.markdown ? pictureVerdict(item.label) : null
  if (!v) {
    return (
      <span className="tv-media-label" title={item.path ?? item.label}>
        {item.label}
      </span>
    )
  }
  const text = `${VERDICT_WORDS[v.verdict]}${v.note ? `: ${v.note}` : ''}`
  return (
    <span className="tv-media-label tv-media-progress" data-test="thread-media-verdict" data-verdict={v.verdict} title={text}>
      <span className={`tv-verdict ${v.verdict}`}>{VERDICT_WORDS[v.verdict]}</span>
      {v.note && <span className="tv-verdict-note">{v.note}</span>}
    </span>
  )
}

function Video({ projectId, item, onView }: { projectId: string; item: ThreadMediaShown; onView: (v: Viewing) => void }) {
  const { box, result } = useWhenSeen(item, projectId, undefined)
  const [broken, setBroken] = useState(false)
  if (result && (result.action === 'missing' || result.action === 'unavailable' || result.action === 'uncaptured' || broken)) {
    return (
      <div ref={box} className="tv-media-cell">
        <Placeholder projectId={projectId} item={item} result={broken ? { action: 'unavailable', name: item.label } : result} />
      </div>
    )
  }
  const src = result?.action === 'video' ? result.src : null
  return (
    <div ref={box} className="tv-media-cell video">
      <div className="tv-media-video" data-test="thread-media-video">
        {src ? <video src={src} preload="metadata" controls muted playsInline aria-label={item.label} onError={() => setBroken(true)} /> : <span className="tv-media-wait">…</span>}
      </div>
      <span className="tv-media-label" title={item.path ?? item.label}>
        {VIDEO_ICON} {item.label}
        <button className="text-button tv-media-open" data-test="thread-media-video-open" disabled={!src} onClick={() => src && onView({ kind: 'video', src, name: item.label })}>
          Open
        </button>
      </span>
    </div>
  )
}

// A sound: a compact player bar (play, seek, time, volume); it plays only on the owner's click, never by itself.
function Audio({ projectId, item }: { projectId: string; item: ThreadMediaShown }) {
  const { box, result } = useWhenSeen(item, projectId, undefined)
  const [broken, setBroken] = useState(false)
  if (result && (result.action === 'missing' || result.action === 'unavailable' || result.action === 'uncaptured' || broken)) {
    // A name only seen in printed text that Evani.App never found isn't a sound of this job (as for pictures).
    if (result.action === 'uncaptured' && item.guessed && !item.placeholder) return null
    return (
      <div ref={box} className="tv-media-cell">
        <Placeholder projectId={projectId} item={item} result={broken ? { action: 'unavailable', name: item.label } : result} />
      </div>
    )
  }
  const src = result?.action === 'audio' ? result.src : null
  return (
    <div ref={box} className="tv-media-cell audio" data-test="thread-media-audio">
      {src ? <AudioBar src={src} name={item.label} onBroken={() => setBroken(true)} /> : <span className="tv-media-wait">…</span>}
    </div>
  )
}

export default function ThreadMedia({ projectId, transcriptKey, items, where }: { projectId: string; transcriptKey?: string; items: ThreadMediaShown[]; where: string }) {
  const [viewing, setViewing] = useState<Viewing | null>(null)
  if (!items.length) return null
  const visual = items.filter((i) => i.kind !== 'link')
  const links = items.flatMap((i) => {
    const url = i.kind === 'link' ? safeWebUrl(i.url) : null
    return url ? [{ ...i, url }] : []
  })
  return (
    <div className="tv-media" data-test="thread-media" data-where={where}>
      {visual.length > 0 && (
        <div className="tv-media-row" aria-label="Pictures, videos and sound">
          {visual.map((item) =>
            item.kind === 'video' ? (
              <Video key={`${item.entry}:${item.key}`} projectId={projectId} item={item} onView={setViewing} />
            ) : item.kind === 'audio' ? (
              <Audio key={`${item.entry}:${item.key}`} projectId={projectId} item={item} />
            ) : (
              <Picture key={`${item.entry}:${item.key}`} projectId={projectId} transcriptKey={transcriptKey} item={item} onView={setViewing} />
            )
          )}
        </div>
      )}
      {links.length > 0 && (
        <div className="tv-media-links" aria-label="Links">
          {links.map((link) => (
            // Opens in your normal browser through the app's safe link handler (http and https only).
            <a key={`${link.entry}:${link.key}`} className="tv-link-chip" data-test="thread-media-link" href={link.url} target="_blank" rel="noreferrer" title={link.url}>
              {LINK_ICON}
              <span className="tv-link-text">{link.label}</span>
            </a>
          ))}
        </div>
      )}
      {viewing && createPortal(<ArtifactViewer viewing={viewing} onClose={() => setViewing(null)} />, document.body)}
    </div>
  )
}
