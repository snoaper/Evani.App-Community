// The Evani.Link status box at the very top of the left sidebar, above the EVANI AI row (Sidebar.tsx). Shown only once
// Evani.Link has been set up on this PC (shared/linkAgent.ts quickSwitchShown); its switch is the same switch as Settings ›
// Evani Plus › Evani.Link and screen share (both call the one store: shared/linkAgentStore.ts), so both always show the
// same state. In the narrow rail only the switch shows, with the name and state in its tooltip and label.
//
// Hidden unless Evani.Link is on and a paired PC is connected right now (the owner, 22 Nov 2026: "if no PC is connected then
// nothing of Evani.link should show in the left bar"; shared/linkAgent.ts linkSidebarShown): then neither the box, nor the
// pair prompt, nor the resources card show. It appears the moment a PC connects and goes when it disconnects or Link is
// switched off (the view is live). Switching it on and pairing stay in Settings › Evani Plus › Evani.Link.
//
// The box (the owner, 18 Nov 2026): this PC's icon on the left and the linked PC's on the right (Windows or Mac, laptop
// or desktop: shared/linkDevice.ts), the link between them, the live line ("Connected to EXAMPLE-LAPTOP"), the link's
// speed and response while Evani.Link reports them, and the switch. Click a computer's icon to choose it yourself.
// The sidebar keeps a minimum width for it (linkLane.ts); in a window too narrow for that the box shrinks by its own
// width (sidebarRail.css): the icons become dots, then the line goes, then only the speed and the connected name stay.
//
// The rest of the owner's card (20 Nov 2026, his picture again: "why am i still waiting on this to be implemented top
// left"; shared/linkPanel.ts): in the wide sidebar, "Use Remote Computer's Resources" and "View Screen Share" always
// show under the box (LinkResourcesRow.tsx), with "Not connected" and Pair a PC while no PC is paired. The drop-down
// that held them (LinkQuickPanel.tsx) now opens only from the narrow rail's dot.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { linkSidebarShown, quickSwitchWords } from '../../../shared/linkAgent'
import { RESOURCES_LABEL, SCREEN_SHARE_BUTTON } from '../../../shared/linkResources'
import { linkPanelCalm, linkPanelConn, PAIR_BUTTON, PAIR_SETTINGS } from '../../../shared/linkPanel'
import { ICON_CHOICE_LABEL, LINK_ICON_CHOICES, THIS_PC_KEY, UNKNOWN_DEVICE, deviceWords, linkSpeedWords, type LinkDeviceView, type LinkIconChoice } from '../../../shared/linkDevice'
import { useLinkAgent } from '../linkAgentStore'
import { LINK_DEVICE_ICONS } from '../linkDeviceIcons'
import { setLinkLane } from '../linkLane'
import { setLinkPanelHidden, useLinkPanelHidden } from '../linkPanelHiddenStore'
import { HIDE_BUTTON_LABEL, HIDE_BUTTON_TITLE } from '../../../shared/linkPanelHidden'
import { linkLaneShort } from '../../../shared/sidebarLayout'
import { api } from '../util'
import { Toggle } from './SettingRow'
import LinkQuickPanel from './LinkQuickPanel'
import LinkResourcesRow from './LinkResourcesRow'
import LinkPeerHealth from './LinkPeerHealth'
import { useLinkLook } from './LinkLookViewer'

// The icon menu under a computer's icon: Automatic and the four kinds. It is drawn on the page itself (the box sizes
// by its own width, which would otherwise hold the menu inside it), closed by a click outside, Esc or the window
// losing focus; Up, Down, Home and End move, and the focus goes back to the icon.
function IconMenu({ anchor, device, onPick, onClose }: { anchor: HTMLElement; device: LinkDeviceView; onPick: (c: LinkIconChoice) => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  useLayoutEffect(() => {
    const r = anchor.getBoundingClientRect()
    const width = 210
    const height = 190
    const below = r.bottom + 4 + height <= window.innerHeight
    setPos({ left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)), top: below ? r.bottom + 4 : Math.max(8, r.top - 4 - height) })
    requestAnimationFrame(() => (ref.current?.querySelector<HTMLElement>('[aria-checked="true"]') ?? ref.current?.querySelector<HTMLElement>('[role=menuitemradio]'))?.focus())
  }, [anchor])
  useEffect(() => {
    const close = (e: Event) => {
      if (e.type === 'mousedown' && (ref.current?.contains(e.target as Node) || anchor.contains(e.target as Node))) return
      onClose()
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
  const onKeyDown = (e: React.KeyboardEvent) => {
    const items = [...(ref.current?.querySelectorAll<HTMLElement>('[role=menuitemradio]') ?? [])]
    const i = items.indexOf(document.activeElement as HTMLElement)
    const go = (n: number) => {
      e.preventDefault()
      items[(n + items.length) % items.length]?.focus()
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose()
      anchor.focus()
    } else if (e.key === 'ArrowDown') go(i + 1)
    else if (e.key === 'ArrowUp') go(i < 0 ? items.length - 1 : i - 1)
    else if (e.key === 'Home') go(0)
    else if (e.key === 'End') go(items.length - 1)
    else if (e.key === 'Tab') onClose()
  }
  if (!pos) return null
  return createPortal(
    <div className="context-menu link-icon-menu" ref={ref} role="menu" aria-label="This computer’s icon" data-test="link-icon-menu" style={{ left: pos.left, top: pos.top }} onKeyDown={onKeyDown}>
      <div className="context-menu-title muted small">Show it as</div>
      {LINK_ICON_CHOICES.map((choice) => (
        <button key={choice} type="button" role="menuitemradio" aria-checked={device.choice === choice} data-test={`link-icon-${choice}`} onClick={() => onPick(choice)}>
          <span className="lane-menu-check" aria-hidden="true">
            {device.choice === choice ? '✓' : ''}
          </span>
          {choice === 'auto' ? <span className="link-icon-menu-auto" aria-hidden="true" /> : <img className="link-icon-menu-img" src={LINK_DEVICE_ICONS[choice]} alt="" draggable={false} />}
          <span className="lane-menu-name">{ICON_CHOICE_LABEL[choice]}</span>
        </button>
      ))}
    </div>,
    document.body
  )
}

// One computer in the box: its icon (a dot when the box is narrow), which opens the icon menu. `pickKey` null: there is
// no computer to pick for (not paired yet), so it is only a picture.
function Device({ side, name, device, pickKey, onPick }: { side: 'mine' | 'theirs'; name: string; device: LinkDeviceView; pickKey: string | null; onPick: (key: string, c: LinkIconChoice) => void }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const words = pickKey ? deviceWords(name, device, side === 'mine') : 'No other PC is paired yet.'
  return (
    <>
      <button
        type="button"
        className={`link-dev ${side}`}
        data-test={`link-dev-${side}`}
        data-icon={device.icon}
        data-from={device.from}
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        aria-label={words}
        title={words}
        disabled={!pickKey}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        <img className="link-dev-img" src={LINK_DEVICE_ICONS[device.icon]} alt="" draggable={false} />
        <span className="link-dev-dot" aria-hidden="true" />
      </button>
      {anchor && pickKey && (
        <IconMenu
          anchor={anchor}
          device={device}
          onClose={() => setAnchor(null)}
          onPick={(c) => {
            setAnchor(null)
            onPick(pickKey, c)
            anchor.focus()
          }}
        />
      )}
    </>
  )
}

// Whether the sidebar around `el` is too short for the whole box (shared/sidebarLayout.ts linkLaneShort): measured on the
// sidebar itself, so a taller or shorter window, or a dragged line, changes it at once.
function useSidebarShort(el: React.RefObject<HTMLElement | null>, active: boolean): boolean {
  const [short, setShort] = useState(false)
  useLayoutEffect(() => {
    const sidebar = el.current?.closest<HTMLElement>('.sidebar')
    if (!active || !sidebar) {
      setShort(false)
      return
    }
    const read = () => setShort(linkLaneShort(sidebar.clientHeight))
    read()
    const ro = new ResizeObserver(read)
    ro.observe(sidebar)
    return () => ro.disconnect()
  }, [el, active])
  return short
}

export default function LinkQuickSwitch({ compact = false }: { compact?: boolean }) {
  const { view, busy, setEnabled, setDeviceIcon } = useLinkAgent()
  // The drop-down (LinkQuickPanel.tsx; the owner, 19 Nov 2026): the dot in the narrow rail opens it beside the rail.
  // Its "View Screen Share" opens the Settings card's own viewer, which stays open after it.
  const laneRef = useRef<HTMLDivElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const openerRef = useRef<HTMLButtonElement>(null)
  const [panel, setPanel] = useState<HTMLElement | null>(null)
  const look = useLinkLook()
  const closePanel = useCallback((refocus: boolean) => {
    setPanel(null)
    if (refocus) openerRef.current?.focus()
  }, [])
  // Anchored on the whole lane, so a click on its "More" button (short sidebar) counts as inside, and the panel opens below it.
  const togglePanel = () => setPanel(panel ? null : laneRef.current)
  // "Reconnecting in N s" counts down between the main side's looks (every 10 s): a tick only while it is shown
  const counting = !!view?.peers.some((p) => !p.linked && p.nextAttemptAt)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    setNow(Date.now())
    if (!counting) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [counting, view])
  // The wide sidebar keeps room for the box while it shows (linkLane.ts, App.tsx)
  // The owner can hide the whole area with the small button on the box (shared/linkPanelHidden.ts); Evani.Link itself keeps running.
  const hidden = useLinkPanelHidden()
  const shown = linkSidebarShown(view) && !hidden
  // A short sidebar (a small window, a 13-inch laptop at 150%): the box without the rest of the card, which is behind "More".
  const short = useSidebarShort(laneRef, shown && !compact)
  useEffect(() => {
    setLinkLane(shown && !compact)
    return () => setLinkLane(false)
  }, [shown, compact])
  if (!view || !shown) return null
  const w = quickSwitchWords(view)
  const c = linkPanelConn(view, now)
  const calm = linkPanelCalm(view)
  // the tooltip: the switch, the live line itself, then its details (the path, when it last linked, why not)
  const title = c ? `${w.title}\n${c.text}\n${c.title}` : w.title
  // the PC on the right: the linked one, else the first paired one
  const peer = view.peers.find((p) => p.linked) ?? view.peers[0] ?? null
  const connected = !!peer?.linked && c?.tone === 'good'
  const speed = connected ? linkSpeedWords(peer?.speed) : null
  const pick = (key: string, choice: LinkIconChoice) => void setDeviceIcon(key, choice)
  // View Screen Share (the row under the box, or the rail's drop-down): Settings' own "Look at it" in its own viewer.
  const onLook = (h: string) => {
    const a = api as Partial<typeof api>
    if (a.linkSetupLook) void look.open(() => a.linkSetupLook!(h))
  }
  return (
    <div ref={laneRef} className={`link-quick-lane${compact ? ' compact' : ''}`} data-short={short ? 'true' : 'false'}>
      <div
        ref={boxRef}
        className={`link-quick${compact ? ' compact' : ''}`}
        role="group"
        aria-label={`${w.label}: ${w.state}${c ? `, ${c.text}` : ''}${speed ? `, ${[speed.speed, speed.response].filter(Boolean).join(', ')}` : ''}`}
        data-test="link-quick-switch"
        data-on={view.enabled ? 'true' : 'false'}
        data-tone={c?.tone ?? 'off'}
        data-connected={connected ? 'true' : 'false'}
        title={title}
      >
        {compact && (
          <button type="button" ref={openerRef} className="link-quick-dotbtn" aria-haspopup="dialog" aria-expanded={!!panel} aria-label={`${w.label}: more`} title={title} onClick={togglePanel} data-test="link-quick-open">
            <span className="link-quick-dot" data-tone={c?.tone ?? 'off'} aria-hidden="true" />
          </button>
        )}
        {!compact && <Device side="mine" name={view.device} device={view.thisDevice ?? UNKNOWN_DEVICE} pickKey={THIS_PC_KEY} onPick={pick} />}
        {!compact && (
          <span className="link-quick-text" data-test="link-quick-words">
            <span className="link-quick-top">
              <span className="link-quick-name">{w.label}</span>
              <span className="link-quick-state" data-test="link-quick-state">
                {w.state}
              </span>
            </span>
            {c && (
              <span className="link-quick-conn" data-tone={c.tone} data-test="link-quick-conn">
                <span className="link-quick-dot" data-tone={c.tone} aria-hidden="true" />
                <span className="link-quick-conn-text">{c.text}</span>
              </span>
            )}
            {/* The narrowest box: only the connected PC's name (the state itself when it isn't connected) */}
            <span className="link-quick-peer" data-test="link-quick-peer">
              {c && <span className="link-quick-dot" data-tone={c.tone} aria-hidden="true" />}
              <span className="link-quick-conn-text">{connected && peer ? peer.name : c ? c.text : `${w.label} ${w.state.toLowerCase()}`}</span>
            </span>
          </span>
        )}
        <Toggle id="linkQuick" checked={view.enabled} disabled={busy} title={title} onChange={(on) => void setEnabled(on)} />
        {!compact && (
          <span className="link-quick-line" aria-hidden="true">
            <i />
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M17 2l4 4-4 4" />
              <path d="M3 11V9a3 3 0 0 1 3-3h15" />
              <path d="M7 22l-4-4 4-4" />
              <path d="M21 13v2a3 3 0 0 1-3 3H3" />
            </svg>
            <i />
          </span>
        )}
        {!compact && speed && (
          <span className="link-quick-speed" data-test="link-quick-speed" title={speed.title}>
            {speed.speed && (
              <span className="link-quick-speed-part">
                <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M4 18a8 8 0 1 1 16 0" />
                  <path d="M12 18l4-6" />
                </svg>
                {speed.speed}
              </span>
            )}
            {speed.speed && speed.response && <span className="link-quick-speed-sep" aria-hidden="true" />}
            {speed.response && (
              <span className="link-quick-speed-part">
                <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true">
                  <rect x="3" y="15" width="3.5" height="6" rx="1" />
                  <rect x="8.5" y="11" width="3.5" height="10" rx="1" />
                  <rect x="14" y="7" width="3.5" height="14" rx="1" />
                  <rect x="19.5" y="3" width="3.5" height="18" rx="1" opacity={speed.response === 'Low latency' ? 1 : 0.3} />
                </svg>
                {speed.response}
              </span>
            )}
          </span>
        )}
        {!compact && <Device side="theirs" name={peer?.name ?? ''} device={peer?.device ?? UNKNOWN_DEVICE} pickKey={peer?.id ?? null} onPick={pick} />}
      </div>
      {!compact && (
        <button type="button" className="link-quick-hide" data-test="link-quick-hide" aria-label={HIDE_BUTTON_LABEL} title={HIDE_BUTTON_TITLE} onClick={() => setLinkPanelHidden(true)}>
          <svg viewBox="0 0 16 16" width="8" height="8" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" />
          </svg>
        </button>
      )}
      {/* The wide sidebar: the rest of the owner's card under the box, always (shared/linkPanel.ts): how to pair while
          no PC is paired, then Use Remote Computer's Resources and View Screen Share (LinkResourcesRow.tsx). */}
      {!compact && short && (
        <button
          type="button"
          className="link-quick-morebtn"
          ref={openerRef}
          aria-haspopup={calm ? undefined : 'dialog'}
          aria-expanded={calm ? undefined : !!panel}
          data-test="link-quick-more-button"
          data-calm={calm ? 'true' : 'false'}
          title={calm ? `${calm.hint}
${PAIR_BUTTON}` : `${RESOURCES_LABEL} and ${SCREEN_SHARE_BUTTON}`}
          onClick={() => (calm ? window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: PAIR_SETTINGS })) : togglePanel())}
        >
          <span className="link-quick-morebtn-text">{calm ? PAIR_BUTTON : 'Resources and screen share'}</span>
          {!calm && (
            <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d={panel ? 'm4 10 4-4 4 4' : 'm4 6 4 4 4-4'} />
            </svg>
          )}
        </button>
      )}
      {!compact && !short && (
        <div className="link-quick-more" data-test="link-quick-more" data-calm={calm ? 'true' : 'false'}>
          {calm && (
            <div className="link-quick-calm" data-test="link-quick-calm">
              <span className="link-quick-calm-text" title={calm.hint}>
                {calm.hint}
              </span>
              <button type="button" className="link-quick-pair" data-test="link-quick-pair" onClick={() => window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: PAIR_SETTINGS }))}>
                {PAIR_BUTTON}
              </button>
            </div>
          )}
          <LinkPeerHealth peer={peer} />
          <LinkResourcesRow toggleId="linkResourcesSide" onLook={onLook} />
        </div>
      )}
      {panel && (compact || short) && (
        <LinkQuickPanel
          anchor={panel}
          onClose={closePanel}
          onLook={(h) => {
            setPanel(null)
            onLook(h)
          }}
        />
      )}
      {look.viewer}
      {look.error && (
        <p className="link-quick-look-failed" role="alert" title={look.error}>
          {look.error}
        </p>
      )}
    </div>
  )
}
