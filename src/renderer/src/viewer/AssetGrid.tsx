// The asset grid (thumbnails) and the review queue (rows). Both only draw
// what's on screen, so projects with tens of thousands of images stay quick,
// and both ask for thumbnails of what's visible.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AssetEntry, ReviewRecord } from '../../../shared/viewer'
import { fileName, flagOf, folderOf, fmtBytes, statusClass, statusText, ago } from './format'
import { thumbUrl } from './urls'
import type { Thumbnailer } from './thumbs'
import { useBriefVersion, type BriefEntry } from './briefs'

interface Common {
  assets: AssetEntry[]
  base: string
  session: Set<string>
  generated: Map<string, string> // path -> thumbnail made this session
  cursor: string | null
  onOpen: (path: string) => void
  thumbnailer: Thumbnailer | null
}

function useBox(ref: React.RefObject<HTMLDivElement | null>) {
  const [box, setBox] = useState({ width: 0, height: 0, top: 0 })
  useLayoutEffect(() => {
    const el = ref.current!
    const update = () => setBox({ width: el.clientWidth, height: el.clientHeight, top: el.scrollTop })
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return [box, setBox] as const
}

function thumbSrc(asset: AssetEntry, base: string, generated: Map<string, string>): string | null {
  if (asset.thumb) return thumbUrl(base, asset.thumbKey)
  const made = generated.get(asset.path)
  return made ? thumbUrl(base, made) : null
}

// Ask for thumbnails of what's on screen; forget the rest.
function useThumbs(thumbnailer: Thumbnailer | null, visible: AssetEntry[], generated: Map<string, string>) {
  const keys = visible.map((a) => a.thumbKey).join('|')
  useEffect(() => {
    if (!thumbnailer) return
    thumbnailer.keepOnly(new Set(visible.map((a) => a.thumbKey)))
    // Last requested goes first: request bottom-up so the top of the screen comes first.
    for (const a of [...visible].reverse()) if (!a.thumb && !generated.has(a.path)) thumbnailer.request(a)
  }, [thumbnailer, keys])
}

function Badges({ asset, session }: { asset: AssetEntry; session: Set<string> }) {
  const flag = flagOf(asset, session)
  return (
    <>
      {flag && <span className={`vflag ${flag}`}>{flag === 'new' ? 'New' : 'Changed'}</span>}
      {asset.scene && <span className="vflag scene">Scene</span>}
      {asset.meta?.animations ? <span className="vflag anim" title={`${asset.meta.animations} animation clip(s)`}>Anim</span> : null}
    </>
  )
}

export function AssetGrid({ assets, base, session, generated, cursor, onOpen, thumbnailer }: Common) {
  const ref = useRef<HTMLDivElement>(null)
  const [box, setBox] = useBox(ref)
  const cols = Math.max(1, Math.floor((box.width - 8) / 132))
  const cellW = Math.floor((box.width - 8) / cols)
  const rowH = cellW + 40
  const rows = Math.ceil(assets.length / cols)
  const first = Math.max(0, Math.floor(box.top / rowH) - 2)
  const last = Math.min(rows, Math.ceil((box.top + box.height) / rowH) + 2)
  const visible = assets.slice(first * cols, last * cols)
  useThumbs(thumbnailer, visible, generated)

  // Keep the keyboard cursor in view.
  useEffect(() => {
    const i = cursor ? assets.findIndex((a) => a.path === cursor) : -1
    const el = ref.current
    if (i < 0 || !el) return
    const top = Math.floor(i / cols) * rowH
    if (top < el.scrollTop) el.scrollTop = top
    else if (top + rowH > el.scrollTop + el.clientHeight) el.scrollTop = top + rowH - el.clientHeight
  }, [cursor, cols])

  return (
    <div className="asset-grid" ref={ref} onScroll={(e) => setBox((b) => ({ ...b, top: (e.target as HTMLDivElement).scrollTop }))}>
      <div style={{ height: rows * rowH, position: 'relative' }}>
        {visible.map((a, k) => {
          const i = first * cols + k
          const src = thumbSrc(a, base, generated)
          return (
            <div
              key={a.path}
              className={a.path === cursor ? 'asset-cell selected' : 'asset-cell'}
              style={{ left: 4 + (i % cols) * cellW, top: Math.floor(i / cols) * rowH, width: cellW - 6, height: rowH - 6 }}
              title={`${a.path}\n${fmtBytes(a.size)} · ${statusText(a.review)}`}
              onClick={() => onOpen(a.path)}
            >
              <div className="asset-thumb" style={{ height: cellW - 14 }}>
                {src ? <img src={src} alt="" draggable={false} /> : <span className="asset-ext">{a.ext}</span>}
                <span className={statusClass(a.review)} />
                <span className="asset-badges">
                  <Badges asset={a} session={session} />
                </span>
              </div>
              <div className="asset-caption ellipsis">{fileName(a.path)}</div>
              <div className="asset-sub ellipsis muted">{folderOf(a.path) || '/'}</div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

const ROW = 62

export function QueueList({
  assets,
  base,
  session,
  generated,
  cursor,
  onOpen,
  thumbnailer,
  reviews,
  briefOf
}: Common & { reviews: Record<string, ReviewRecord>; briefOf?: (asset: AssetEntry) => BriefEntry | undefined }) {
  useBriefVersion() // a note arrived: show it
  const ref = useRef<HTMLDivElement>(null)
  const [box, setBox] = useBox(ref)
  const first = Math.max(0, Math.floor(box.top / ROW) - 4)
  const last = Math.min(assets.length, Math.ceil((box.top + box.height) / ROW) + 4)
  const visible = assets.slice(first, last)
  useThumbs(thumbnailer, visible, generated)

  useEffect(() => {
    const i = cursor ? assets.findIndex((a) => a.path === cursor) : -1
    const el = ref.current
    if (i < 0 || !el) return
    if (i * ROW < el.scrollTop) el.scrollTop = i * ROW
    else if ((i + 1) * ROW > el.scrollTop + el.clientHeight) el.scrollTop = (i + 1) * ROW - el.clientHeight
  }, [cursor])

  return (
    <div className="queue-list" ref={ref} onScroll={(e) => setBox((b) => ({ ...b, top: (e.target as HTMLDivElement).scrollTop }))}>
      <div style={{ height: assets.length * ROW, position: 'relative' }}>
        {visible.map((a, k) => {
          const i = first + k
          const src = thumbSrc(a, base, generated)
          const record = reviews[a.path]
          const decision = record?.history.findLast((e) => !e.auto)
          const note = briefOf?.(a)
          const facts = `${folderOf(a.path) || '/'} · ${fmtBytes(a.size)}${decision ? ` · ${ago(decision.at)}${decision.comment ? `: ${decision.comment}` : ''}` : ''}`
          return (
            <div key={a.path} className={a.path === cursor ? 'queue-row selected' : 'queue-row'} style={{ top: i * ROW, height: ROW - 4 }} onClick={() => onOpen(a.path)}>
              <div className="queue-thumb">{src ? <img src={src} alt="" draggable={false} /> : <span className="asset-ext">{a.ext}</span>}</div>
              <div className="queue-main">
                <div className="row">
                  <span className="ellipsis" title={a.path}>
                    {fileName(a.path)}
                  </span>
                  <Badges asset={a} session={session} />
                  <span className="spacer" />
                  <span className={statusClass(a.review) + ' label'}>{statusText(a.review)}</span>
                </div>
                {/* What it is, in plain words, once a note has been written; else where it is. */}
                {note?.brief ? (
                  <div className="small ellipsis queue-brief" title={`${note.brief.what}\n${note.brief.why}\n\n${facts}`}>
                    {note.brief.what}
                  </div>
                ) : (
                  <div className="muted small ellipsis">
                    {note?.loading ? 'Working out what this is… · ' : ''}
                    {facts}
                  </div>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
