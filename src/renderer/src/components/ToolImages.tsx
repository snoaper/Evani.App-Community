// Pictures from tool results (e.g. Chrome screenshots) as small thumbnails in
// the chat; click one to see it full size. Each picture is fetched from the
// main process only when its thumbnail scrolls into view, and only a few are
// kept here, so a long browser session doesn't fill memory. A small preview of
// each (chatPreview.ts) is kept for longer, so a chat opened again paints its
// thumbnails at once; the full picture is fetched again for the big view.

import { memo, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ChatImage } from '../../../shared/types'
import { api } from '../util'
import { ReplyBlock } from './ReplyBlocks'
import { imageQuote } from '../../../shared/replyQuote'
import { drawPreview, keepPreview, knownPreview } from '../chatPreview'

const KEEP = 24 // pictures kept in the window
const cache = new Map<string, string | null>() // id -> data: URL (null: no longer kept)

async function load(id: string): Promise<string | null> {
  if (cache.has(id)) return cache.get(id)!
  const url = await api.getChatImage(id).catch(() => null)
  cache.set(id, url)
  while (cache.size > KEEP) cache.delete(cache.keys().next().value!)
  // Its preview, drawn after the picture paints, for the next time this chat is opened.
  if (url && !knownPreview(previewId(id)))
    setTimeout(() => void drawPreview(url).then((d) => d && keepPreview(previewId(id), d.url)).catch(() => undefined), 250)
  return url
}
const previewId = (id: string) => `chat-image|${id}`

function Thumbnail({ image, onOpen }: { image: ChatImage; onOpen: (url: string) => void }) {
  const box = useRef<HTMLButtonElement>(null)
  const [url, setUrl] = useState<string | null | undefined>(() => (cache.has(image.id) ? cache.get(image.id) : knownPreview(previewId(image.id))))

  useEffect(() => {
    if (url !== undefined || image.tooLarge) return
    const el = box.current
    if (!el) return
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return
      seen.disconnect()
      load(image.id).then(setUrl)
    })
    seen.observe(el)
    return () => seen.disconnect()
  }, [image.id, url, image.tooLarge])

  const gone = image.tooLarge || url === null
  // A reply quotes the full picture (sent along with the message), never a preview of it.
  const full = url && !url.startsWith('blob:') ? url : cache.get(image.id)
  return (
    // Reply quotes the picture above the message box (as a picture that goes along when it's one Claude takes).
    <ReplyBlock tag="span" noun="image" className="reply-image reply-thumb" draft={full ? imageQuote(full, 'Screenshot') : null}>
      <button
        ref={box}
        className={gone ? 'tool-thumb gone' : 'tool-thumb'}
        title={
          image.tooLarge
            ? `Picture not kept (${image.kb} KB is over the limit)`
            : url === null
              ? 'No longer kept: only the newest pictures are'
              : `Screenshot (${image.kb} KB). Click to enlarge.`
        }
        disabled={!url}
        onClick={(e) => {
          e.stopPropagation()
          if (!url) return
          // A preview opens the full picture (fetched again if it is no longer kept here).
          if (url.startsWith('blob:')) void load(image.id).then((full) => onOpen(full ?? url))
          else onOpen(url)
        }}
      >
        {/* Decoded off the main thread, so a screenshot coming on screen doesn't stall scrolling. */}
        {url ? <img src={url} alt="Screenshot" draggable={false} decoding="async" /> :<span className="muted small">{gone ? 'Not kept' : '…'}</span>}
      </button>
    </ReplyBlock>
  )
}

export default memo(function ToolImages({ images, more = 0 }: { images: ChatImage[]; more?: number }) {
  const [open, setOpen] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(null)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  return (
    <div className="tool-thumbs">
      {images.map((image) => (
        <Thumbnail key={image.id} image={image} onOpen={setOpen} />
      ))}
      {more > 0 && <span className="muted small">+{more} more (open the steps)</span>}
      {open &&
        createPortal(
          <div className="lightbox" onMouseDown={() => setOpen(null)} title="Click or press Esc to close">
            <img src={open} alt="Screenshot" onMouseDown={(e) => e.stopPropagation()} />
          </div>,
          document.body
        )}
    </div>
  )
})
