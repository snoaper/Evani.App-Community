// The top-left PC button (docs/remote.md "Several PCs on one phone"; the owner, 2026-11-18: "at the top left, I have
// like a little monitor, which says like number one in it for PC1 or number two for PC2, and I click it to change
// which PC I'm on"). The phone talks to one PC at a time:
// - a tap moves to the next PC in turn (1, 2, 3, then back to 1); with one PC it opens the list instead;
// - holding it opens the list: every PC with its name, tap one to use it, and "Pair another PC" (today's QR scan);
// - the number is dimmed while the PC in use isn't connected; nothing switches by itself;
// - after a switch the PC's name shows for a moment once it is connected (until then the connecting screen names it).
// Switching reloads the page onto that PC (pcSpace.ts), so it says "Switching…" for the short wait.

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { PC_NAME_SHOW_MS, PC_SWITCHED_KEY, nextPc, pcLabel, pcNumber, readSwitchNote, type PhonePcList } from '../../../shared/phonePcs'
import { APP_SCAN_LINK, appShellVersion } from '../../../shared/remoteUpdate'
import { pcsNow, subscribePcs, switchPc } from './pcSpace'
import { IconMonitor } from './PhoneIcons'

const HOLD_MS = 550

// The switch this page was opened by (once): its PC's name shows for a moment once it is connected.
let noteFor: number | null = (() => {
  try {
    const text = globalThis.sessionStorage?.getItem(PC_SWITCHED_KEY) ?? null
    globalThis.sessionStorage?.removeItem(PC_SWITCHED_KEY)
    return readSwitchNote(text, pcsNow(), Date.now())
  } catch {
    return null
  }
})()
let noteUntil = 0

const usePcs = (): PhonePcList => useSyncExternalStore(subscribePcs, pcsNow)

function lastSeen(at: number | undefined, now: number): string {
  if (!at) return 'Not connected yet'
  const m = Math.max(0, Math.round((now - at) / 60_000))
  if (m < 2) return 'Connected just now'
  if (m < 60) return `Last connected ${m} min ago`
  const h = Math.round(m / 60)
  if (h < 48) return `Last connected ${h} h ago`
  return `Last connected ${Math.round(h / 24)} days ago`
}

function PcMark({ n }: { n: number }) {
  return (
    <span className="remote-pc-screen" aria-hidden="true">
      <IconMonitor />
      <b>{n}</b>
    </span>
  )
}

export function PcSwitch({ connected, top }: { connected: boolean; top?: () => number }) {
  const list = usePcs()
  const [open, setOpen] = useState(false)
  const [sheetTop, setSheetTop] = useState(0)
  const [going, setGoing] = useState<number | null>(null)
  const [, redraw] = useState(0)
  const hold = useRef<{ timer: ReturnType<typeof setTimeout> | null; long: boolean }>({ timer: null, long: false })

  // The name after a switch: for a moment once the PC is connected.
  useEffect(() => {
    if (noteFor === null || !connected) return
    if (!noteUntil) noteUntil = Date.now() + PC_NAME_SHOW_MS
    const t = setTimeout(() => {
      noteFor = null
      redraw((x) => x + 1)
    }, Math.max(0, noteUntil - Date.now()))
    return () => clearTimeout(t)
  }, [connected])

  if (!list.pcs.length) return null
  const n = list.active + 1
  const many = list.pcs.length > 1
  const go = (i: number) => {
    if (i === list.active) return setOpen(false)
    setOpen(false)
    setGoing(i)
    // A moment to show where it is going, then the page reloads onto that PC.
    setTimeout(() => {
      if (!switchPc(i)) setGoing(null)
    }, 180)
  }
  const openList = () => {
    setSheetTop(top?.() ?? 0)
    setOpen(true)
  }
  const down = () => {
    hold.current.long = false
    if (hold.current.timer) clearTimeout(hold.current.timer)
    hold.current.timer = setTimeout(() => {
      hold.current.long = true
      hold.current.timer = null
      openList()
    }, HOLD_MS)
  }
  const up = () => {
    if (hold.current.timer) clearTimeout(hold.current.timer)
    hold.current.timer = null
  }
  const tap = () => {
    if (hold.current.long) {
      hold.current.long = false
      return
    }
    if (open) return setOpen(false)
    if (many) go(nextPc(list))
    else openList()
  }
  const here = list.pcs[list.active]
  const label = `${pcLabel(list, list.active)}${connected ? '' : ', not connected'}. ${many ? `Tap for ${pcNumber(nextPc(list))}; hold to see all PCs.` : 'Tap to pair another PC.'}`
  const inApp = typeof navigator !== 'undefined' && appShellVersion(navigator.userAgent) !== null
  const now = Date.now()
  return (
    <>
      <button
        type="button"
        className="remote-bell remote-pc"
        data-remote="pc-switch"
        data-pc={n}
        data-state={connected ? 'on' : 'off'}
        data-open={open ? '1' : '0'}
        aria-label={label}
        title={pcLabel(list, list.active)}
        onPointerDown={down}
        onPointerUp={up}
        onPointerLeave={up}
        onPointerCancel={up}
        onClick={tap}
      >
        <PcMark n={n} />
      </button>
      {going !== null ? (
        <div className="remote-pc-note" role="status" data-remote="pc-switching">
          Switching to {pcLabel(list, going)}…
        </div>
      ) : noteFor !== null && here && connected ? (
        <div className="remote-pc-note" role="status" data-remote="pc-name">
          {pcLabel(list, list.active)}
        </div>
      ) : null}
      {open && (
        <div className="remote-notices remote-pcs" data-remote="pc-list" role="dialog" aria-label="Your PCs" style={{ top: sheetTop }}>
          <div className="remote-notices-head">
            <span className="remote-notices-title">Your PCs</span>
            <span className="remote-spacer" />
            <button type="button" className="text-button small" data-remote="pc-list-close" onClick={() => setOpen(false)}>
              Close
            </button>
          </div>
          <div className="remote-notices-list">
            {list.pcs.map((p, i) => (
              <button key={p.pk} type="button" className={`remote-notice remote-pc-row${i === list.active ? ' on' : ''}`} data-remote="pc-row" data-pc={i + 1} aria-current={i === list.active ? 'true' : undefined} onClick={() => go(i)}>
                <PcMark n={i + 1} />
                <span className="remote-notice-text">
                  <span className="remote-notice-where">{p.name ?? pcNumber(i)}</span>
                  <span className="muted small"> · {i === list.active ? (connected ? 'In use, connected' : 'In use, not connected') : lastSeen(p.seen, now)}</span>
                </span>
              </button>
            ))}
            <div className="remote-pc-add" data-remote="pc-add">
              <p className="muted small">On the other PC, open Evani.App, then Settings › Evani Remote, and scan the code there{inApp ? '' : ' with this phone’s camera'}. The PCs you have stay paired.</p>
              {inApp && (
                <a className="remote-gate-button primary" data-remote="pc-add-scan" href={APP_SCAN_LINK}>
                  Pair another PC
                </a>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  )
}
