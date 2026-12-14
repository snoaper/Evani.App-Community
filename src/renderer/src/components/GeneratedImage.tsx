// A picture ChatGPT made, shown in the thread (the main chat's `generated-image` item, a Claude thread's
// generate_image step, and a worker thread's "Pictures made"): as wide as the thread allows, up to a fixed height,
// with its request and file name under it; click (or Enter) to see it full size (ArtifactViewer: Esc, Close or a
// click outside shuts it). The file is asked for by its path inside the project from the main process
// (artifact:threadMedia, threadMediaCore.ts), which decides whether it may load; nothing here reads a file. It loads
// only once it scrolls near the screen, and a picture that's gone since says so plainly.

import { memo, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api } from '../util'
import { imageCaption } from '../../../shared/generatedImages'
import type { ThreadMediaResult } from '../../../shared/threadMedia'
import ArtifactViewer, { type Viewing } from './ArtifactViewer'
import { CardDismissSlot } from './CardDismissSlot'

const KEEP = 12 // pictures kept loaded in the window (each up to a few MB)
const cache = new Map<string, ThreadMediaResult>()

async function load(projectId: string, path: string): Promise<ThreadMediaResult> {
  const key = `${projectId}|${path}`
  const known = cache.get(key)
  if (known) return known
  const name = path.split('/').pop() || 'picture'
  let r: ThreadMediaResult
  try {
    r = await api.threadMediaResolve(projectId, path)
  } catch {
    r = { action: 'unavailable', name }
  }
  // A missing file is asked again next time (it may be put back); a loaded one is kept for a while.
  if (r.action === 'image') {
    cache.set(key, r)
    while (cache.size > KEEP) cache.delete(cache.keys().next().value!)
  }
  return r
}

export default memo(function GeneratedImage({ projectId, path, prompt, where }: { projectId: string; path: string; prompt?: string; where: string }) {
  const box = useRef<HTMLDivElement>(null)
  const [result, setResult] = useState<ThreadMediaResult | null>(() => cache.get(`${projectId}|${path}`) ?? null)
  const [viewing, setViewing] = useState<Viewing | null>(null)
  const [broken, setBroken] = useState(false)
  const name = path.split('/').pop() || 'picture'
  const caption = imageCaption(prompt)

  useEffect(() => {
    if (result) return
    const el = box.current
    if (!el) return
    let live = true
    const seen = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return
        seen.disconnect()
        void load(projectId, path).then((r) => live && setResult(r))
      },
      { rootMargin: '300px' }
    )
    seen.observe(el)
    return () => {
      live = false
      seen.disconnect()
    }
  }, [projectId, path, result])

  const src = result?.action === 'image' && !broken ? result.src : null
  const gone = result?.action === 'missing'
  const hidden = broken || result?.action === 'unavailable' || result?.action === 'video'
  return (
    <div ref={box} className="gen-image" data-test="generated-image" data-where={where} data-path={path}>
      {src ? (
        <button className="gen-image-frame" title={`${name}. Click to see it full size.`} aria-label={`See ${caption || name} full size`} onClick={() => setViewing({ kind: 'image', src, name })}>
          <img src={src} alt={caption || name} draggable={false} decoding="async" onError={() => setBroken(true)} />
        </button>
      ) : (
        <div className={gone || hidden ? 'gen-image-frame empty note' : 'gen-image-frame empty'} role={gone || hidden ? 'note' : undefined}>
          {gone ? `The picture ${name} is no longer in the project.` : hidden ? `The picture ${name} can’t be shown here.` : 'Loading the picture…'}
        </div>
      )}
      <div className="gen-image-caption">
        <CardDismissSlot />
        <span className="gen-image-badge">Picture from ChatGPT</span>
        {caption && (
          <span className="gen-image-prompt" title={prompt}>
            {caption}
          </span>
        )}
        <span className="gen-image-path" title={path}>
          {path}
        </span>
      </div>
      {viewing && createPortal(<ArtifactViewer viewing={viewing} onClose={() => setViewing(null)} />, document.body)}
    </div>
  )
})
