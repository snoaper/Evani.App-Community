// "Pick a content-growth concept" (the Evani.app tab's strip): a full-screen overlay
// showing the animated page of the concepts for how library items mature and branch
// (docs/evani-content-growth-concepts.md, served by scripts/concepts-serve.mjs).
// Picking one puts "I pick concept <n>: <title> ..." in this project's orchestrator
// message box (never sent) and saves it in Settings; then the button goes.
// role="dialog", so pages drawn over the window (the Evani site) hide meanwhile (viewSlot.ts).

import { useCallback, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Settings } from '../../../shared/types'
import { CONCEPTS_PAGE_URL, pickLine, readConceptMessage } from '../../../shared/contentGrowth'
import { api } from '../util'
import '../contentGrowth.css'

type Pick = NonNullable<Settings['contentGrowthPick']>

function ConceptsOverlay({ projectId, onPicked, onClose }: { projectId: string; onPicked: (p: Pick) => void; onClose: () => void }) {
  const [ready, setReady] = useState(false)
  const [slow, setSlow] = useState(false)
  const [picked, setPicked] = useState<Pick | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      onClose()
    }
    const onMessage = (e: MessageEvent) => {
      const m = readConceptMessage(e.origin, e.data)
      if (!m) return
      if (m.type === 'close') onClose()
      else if (m.type === 'ready') setReady(true)
      else {
        const p = { n: m.n, title: m.title, at: new Date().toISOString() }
        setPicked(p)
        window.dispatchEvent(new CustomEvent('vibedeck:compose', { detail: { projectId, text: pickLine(p.n, p.title) } }))
        void api.setSettings({ contentGrowthPick: p }).catch(() => {})
        onPicked(p)
      }
    }
    // No answer from the page: its little server isn't running.
    const t = window.setTimeout(() => setSlow(true), 4000)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('message', onMessage)
    return () => {
      window.clearTimeout(t)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('message', onMessage)
    }
  }, [projectId, onClose, onPicked])

  return createPortal(
    <div className="cg-overlay" role="dialog" aria-modal="true" aria-label="Pick a content-growth concept">
      <div className="cg-bar">
        <strong>Pick a content-growth concept</strong>
        <span className="cg-note">
          {picked ? `You picked: ${picked.title}. It's in the orchestrator's message box; send it when you're ready.` : 'Watch each one, then press “Pick this one”.'}
        </span>
        <button className="icon-button" title="Close (Esc)" aria-label="Close" onClick={onClose}>
          ×
        </button>
      </div>
      <iframe className="cg-frame" src={CONCEPTS_PAGE_URL} title="Concepts for how library items grow" />
      {!ready && slow && (
        <div className="cg-down">
          <p>The concepts page isn’t running right now.</p>
          <p className="muted">Ask the orchestrator to start it, then open this again.</p>
        </div>
      )}
    </div>,
    document.body
  )
}

export default function ContentGrowthConcepts({ projectId }: { projectId: string }) {
  const [picked, setPicked] = useState<Pick | null | undefined>(undefined)
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])

  useEffect(() => {
    const load = () =>
      void api
        .getState()
        .then((s) => setPicked(s.settings.contentGrowthPick ?? null))
        .catch(() => {})
    load()
    return api.onStateChanged(load)
  }, [])

  if (picked === undefined || (picked && !open)) return null
  return (
    <>
      {!picked && (
        <button className="website-howto cg-open" onClick={() => setOpen(true)} title="Short animations of how library items could mature and branch; pick one">
          Pick a content-growth concept
        </button>
      )}
      {open && <ConceptsOverlay projectId={projectId} onPicked={setPicked} onClose={close} />}
    </>
  )
}
