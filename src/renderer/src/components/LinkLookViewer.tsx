// "Look at it": a linked PC's screen inside Evani.App's own window (src/main/linkViewCore.ts createLinkLook serves the
// page on 127.0.0.1; it is the full-screen view's own page, framed here, look only). Opened from Settings › Evani Plus ›
// Evani.Link and screen share and from the Live tab's Screen share. Close (or Esc) stops the watch at once; the main
// side also stops it by itself when no page reads it. The frame takes no input: the other PC's mouse and keyboard stay
// its own, and this PC's stay here. It sizes by its own box: fits a 700 px half window and a 2560 px screen alike.

import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { LOOK_BUTTON, LOOK_CLOSE } from '../../../shared/linkSetup'
import { api, errorText } from '../util'
import '../linkSetup.css'

type LookAnswer = { ok: true; url: string; name: string } | { ok: false; error: string }

export function useLinkLook(): { open: (ask: () => Promise<LookAnswer>) => Promise<void>; error: string; busy: boolean; viewer: ReactElement | null } {
  const [look, setLook] = useState<{ url: string; name: string } | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const close = useCallback(() => {
    setLook(null)
    void (api as Partial<typeof api>).linkSetupLookStop?.().catch(() => {})
  }, [])
  const open = async (ask: () => Promise<LookAnswer>) => {
    setBusy(true)
    setError('')
    try {
      const r = await ask()
      if (r.ok) setLook({ url: r.url, name: r.name })
      else setError(r.error)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return { open, error, busy, viewer: look ? <LinkLookViewer url={look.url} name={look.name} onClose={close} /> : null }
}

export default function LinkLookViewer({ url, name, onClose }: { url: string; name: string; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null)
  const frameRef = useRef<HTMLIFrameElement>(null)
  // The look ended on the main side (that PC was unlinked, or no longer linked): the page says so and the view closes.
  useEffect(() => {
    const ended = (e: MessageEvent) => {
      if (!frameRef.current || e.source !== frameRef.current.contentWindow) return
      if ((e.data as { evaniLinkLook?: unknown } | null)?.evaniLinkLook === 'closed') onClose()
    }
    window.addEventListener('message', ended)
    return () => window.removeEventListener('message', ended)
  }, [onClose])
  useEffect(() => {
    closeRef.current?.focus()
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [onClose])
  // Only our own page server's address (127.0.0.1, the look's random path) is ever framed.
  const safe = /^http:\/\/127\.0\.0\.1:\d{1,5}\/link-view\/[0-9a-f]{64}\/$/.test(url)
  return createPortal(
    <div className="link-look-backdrop" role="dialog" aria-modal="true" aria-label={`${name}’s screen`} data-testid="link-look" onClick={onClose}>
      <div className="link-look" onClick={(e) => e.stopPropagation()}>
        <div className="link-look-head">
          <b className="link-look-title" title={`${name}’s screen`}>
            {name}’s screen
          </b>
          <span className="link-look-sub">Look only: its mouse and keyboard stay its own.</span>
          <button type="button" ref={closeRef} onClick={onClose} data-testid="link-look-close">
            {LOOK_CLOSE}
          </button>
        </div>
        <div className="link-look-body">
          {safe ? <iframe ref={frameRef} title={`${name}’s screen`} src={url} sandbox="allow-scripts allow-same-origin" referrerPolicy="no-referrer" data-testid="link-look-frame" /> : <p className="link-look-msg">Evani.Link couldn’t show it here. Try {LOOK_BUTTON} again.</p>}
        </div>
      </div>
    </div>,
    document.body
  )
}
