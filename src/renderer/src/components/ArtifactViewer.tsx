// A picture, video or sound, inside Evani.App: the one viewer for the Open buttons under an
// agent's steps (ArtifactBar.tsx) and for pictures in the ready card's file list (CardFiles.tsx).
// What to show comes from the main process (artifact:open), which checks the file first.

import { useEffect, useRef, useState } from 'react'
import { ARTIFACT_MESSAGES } from '../../../shared/artifacts'
import AudioBar from './AudioBar'
import ClearedPicture from './ClearedPicture'
import '../artifacts.css'

// cleared: the picture is gone (Disk clean-up removed it): the note is shown instead of the picture.
export type Viewing = { kind: 'image' | 'video' | 'audio'; src: string; name: string; cleared?: boolean }

// autoPlay: a video opened by clicking its preview starts straight away (with sound); never on page load.
export default function ArtifactViewer({ viewing, onClose, autoPlay }: { viewing: Viewing; onClose: () => void; autoPlay?: boolean }) {
  const [broken, setBroken] = useState(false)
  const closeButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  // Keyboard users land on Close, and go back to what they were on when it shuts.
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeButton.current?.focus()
    return () => {
      if (before?.isConnected) before.focus()
    }
  }, [])
  return (
    // aria-modal: views under it (the thread view) leave Esc to it.
    // preventDefault: a click outside doesn't then move the focus off what the viewer gave it back to.
    <div className="lightbox artifact-viewer" onMouseDown={(e) => { e.preventDefault(); onClose() }}title="Click outside, or press Esc, to close" role="dialog" aria-modal="true" aria-label={viewing.name}>
      <div className="artifact-viewer-frame" onMouseDown={(e) => e.stopPropagation()}>
        <div className="artifact-viewer-head">
          <span className="ellipsis" title={viewing.name}>
            {viewing.name}
          </span>
          <button ref={closeButton} onClick={onClose}>Close</button>
        </div>
        {viewing.cleared ? (
          <div className="artifact-viewer-broken">
            <ClearedPicture missing alt={viewing.name} />
          </div>
        ) : broken ? (
          <div className="artifact-viewer-broken">{viewing.kind === 'video' ? ARTIFACT_MESSAGES.cantPlay : viewing.kind === 'audio' ? ARTIFACT_MESSAGES.cantPlayAudio : ARTIFACT_MESSAGES.failed}</div>
        ) : viewing.kind === 'image' ? (
          <img src={viewing.src} alt={viewing.name} draggable={false} onError={() => setBroken(true)} />
        ) : viewing.kind === 'audio' ? (
          // Never autoplays, whatever autoPlay says: sound plays only on a click on the bar's own Play.
          <AudioBar src={viewing.src} name={viewing.name} onBroken={() => setBroken(true)} />
        ) : (
          <video src={viewing.src} controls preload="metadata" autoPlay={autoPlay} data-test="artifact-viewer-video" onError={() => setBroken(true)} />
        )}
      </div>
    </div>
  )
}
