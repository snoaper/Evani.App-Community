import { useEffect, useId, useRef, useState } from 'react'

// The probe has the same text metrics as the visible copy, without the clamp.
// Observing it also catches font changes which leave the clamped height unchanged.
export default function CompletedRequest({ text }: { text?: string }) {
  const id = useId()
  const probe = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [overflow, setOverflow] = useState(false)
  useEffect(() => {
    setExpanded(false)
    const node = probe.current
    if (!node) { setOverflow(false); return }
    let live = true
    const measure = () => {
      if (!live) return
      const line = parseFloat(getComputedStyle(node).lineHeight)
      setOverflow(node.getBoundingClientRect().height > line * 3 + 0.5)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    document.fonts?.addEventListener('loadingdone', measure)
    void document.fonts?.ready.then(measure)
    return () => { live = false; observer.disconnect(); document.fonts?.removeEventListener('loadingdone', measure) }
  }, [text])
  return <div className="ask-card-request">
    <div className="ask-card-ready-label">You asked us to</div>
    {text === undefined ? <div className="ask-card-summary">Original message unavailable for this task.</div> :
      <div className="ask-card-request-body">
        {/* The probe sits in a clipped box of no height: laid out in full it still measures true, but it never
            adds to the chat's scroll length (a long request near the end left a big blank space to scroll into). */}
        <div className="ask-card-request-probe-box" aria-hidden="true">
          <div ref={probe} className="ask-card-request-text ask-card-request-probe">{text}</div>
        </div>
        <div id={id} className={`ask-card-request-text${expanded ? '' : ' clamped'}`}>{text}</div>
        {overflow && <button type="button" className={`ask-card-request-more${expanded ? ' expanded' : ''}`} aria-controls={id} aria-expanded={expanded} aria-label={expanded ? 'Show less of your original request' : 'Show more of your original request'} onClick={() => setExpanded((value) => !value)}>{expanded ? 'Less' : 'More'}</button>}
      </div>}
  </div>
}
