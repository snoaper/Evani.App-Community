// The drop-down the narrow rail's Evani.Link dot opens (LinkQuickSwitch.tsx); in the wide sidebar the same card shows at
// the top left without a click (the owner, 20 Nov 2026; shared/linkPanel.ts). The owner, 19 Nov 2026: "I
// want to update the Evani link at the very top left in the border to allow me to turn on and off computer sharing and
// also to allow me to view screen share"; his card: "Yes, copy this card into the drop-down". His picture:
//   - the EvaniLink card: this PC, the title, Evani.Link's own on/off switch, "Connected to <PC>" with the link line,
//     and the other PC (the same switch as the box's and Settings', one store: linkAgentStore.ts);
//   - "Use Remote Computer's Resources — Run tasks on <PC> (GPU, CPU, RAM, etc.)" with its switch
//     (src/shared/linkResources.ts; one store: linkResourcesStore.ts), and "View Screen Share" (Settings' "Look at it":
//     the same request, linkSetup:look, and the same viewer, LinkLookViewer.tsx): one row for both places, LinkResourcesRow.tsx.
//
// Drawn on the page itself, under the box (or above it when there is no room), at most the window's width less a margin:
// it fits a 700 px half window and a 2560 px screen alike, and sizes its rows by its own width (@container). Closed by a
// click outside, Esc (focus goes back to the box), the window losing focus or changing size.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { linkConnectionWords, quickSwitchWords } from '../../../shared/linkAgent'
import { UNKNOWN_DEVICE } from '../../../shared/linkDevice'
import { isInsideBox } from '../../../shared/domTarget'
import { useLinkAgent } from '../linkAgentStore'
import { LINK_DEVICE_ICONS } from '../linkDeviceIcons'
import { controlId, Toggle } from './SettingRow'
import LinkResourcesRow from './LinkResourcesRow'
import LinkPeerHealth from './LinkPeerHealth'

const PANEL_MAX = 640
const MARGIN = 8

export default function LinkQuickPanel({ anchor, onClose, onLook }: { anchor: HTMLElement; onClose: (refocus: boolean) => void; onLook: (h: string) => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number; width: number; maxHeight: number } | null>(null)
  const { view: v, busy, setEnabled } = useLinkAgent()
  const [now, setNow] = useState(() => Date.now())

  // Under the box, inside the window; above it when there is no room below.
  useLayoutEffect(() => {
    const r = anchor.getBoundingClientRect()
    const width = Math.max(240, Math.min(PANEL_MAX, window.innerWidth - 2 * MARGIN))
    const left = Math.max(MARGIN, Math.min(r.left, window.innerWidth - width - MARGIN))
    const below = window.innerHeight - r.bottom - 4 - MARGIN
    const above = r.top - 4 - MARGIN
    const down = below >= 260 || below >= above
    setPos({ left, width, top: down ? r.bottom + 4 : MARGIN, maxHeight: Math.max(160, down ? below : above) })
    requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>('input, button:not(:disabled)')?.focus())
  }, [anchor])

  useEffect(() => {
    const close = (e: Event) => {
      if (e.type === 'mousedown' && (isInsideBox(ref.current, e.target) || isInsideBox(anchor, e.target))) return
      onClose(false)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('blur', close)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('blur', close)
      window.removeEventListener('resize', close)
    }
  }, [anchor, onClose])

  // "Reconnecting in N s" counts down while it shows.
  const counting = !!v?.peers.some((p) => !p.linked && p.nextAttemptAt)
  useEffect(() => {
    if (!counting) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [counting])

  if (!pos || !v) return null
  const w = quickSwitchWords(v)
  const c = linkConnectionWords(v, now)
  const peer = v.peers.find((p) => p.linked) ?? v.peers[0] ?? null
  const connected = !!peer?.linked && c?.tone === 'good'
  const peerName = peer?.name ?? ''

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose(true)
    }
  }

  return createPortal(
    <div
      className="link-quick-panel"
      ref={ref}
      role="dialog"
      aria-label="Evani.Link"
      data-test="link-quick-panel"
      style={{ left: pos.left, top: pos.top, width: pos.width, maxHeight: pos.maxHeight }}
      onKeyDown={onKeyDown}
    >
      {/* The EvaniLink card: Evani.Link's own switch, the live line and the two PCs (the same switch as the box's). */}
      <div className="lqp-card" data-on={v.enabled ? 'true' : 'false'} data-tone={c?.tone ?? 'off'} data-connected={connected ? 'true' : 'false'}>
        <img className="lqp-dev mine" src={LINK_DEVICE_ICONS[(v.thisDevice ?? UNKNOWN_DEVICE).icon]} alt="" draggable={false} />
        <div className="lqp-head">
          <label className="lqp-title" htmlFor={controlId('linkQuickPanel')}>
            <span>{w.label}</span>
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
              <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
            </svg>
          </label>
          <span className="lqp-conn" data-tone={c?.tone ?? 'off'} title={c ? `${c.text}\n${c.title}` : w.title} data-test="link-quick-panel-conn">
            <span className="link-quick-dot" data-tone={c?.tone ?? 'off'} aria-hidden="true" />
            <span className="lqp-conn-text">{c ? c.text : `${w.label} ${w.state.toLowerCase()}`}</span>
          </span>
        </div>
        <Toggle id="linkQuickPanel" checked={v.enabled} disabled={busy} title={w.title} onChange={(on) => void setEnabled(on)} />
        <img className="lqp-dev theirs" src={LINK_DEVICE_ICONS[(peer?.device ?? UNKNOWN_DEVICE).icon]} alt="" draggable={false} title={peerName || undefined} />
        <span className="lqp-line" aria-hidden="true">
          <i />
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
            <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
          </svg>
          <i />
        </span>
      </div>

      {/* Use Remote Computer’s Resources, and View Screen Share (the same row as under the sidebar box). */}
      {/* The other PC's health: up or down, load, last unexpected close (shared/pcHealth.ts). */}
      <LinkPeerHealth peer={peer} />
      <LinkResourcesRow toggleId="linkResources" onLook={onLook} />
    </div>,
    document.body
  )
}
