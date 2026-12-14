// The lane's two small menus (ProjectPanel.tsx): the workspace picker (which workspace is on the bar, each
// with its waiting total, plus Manage workspaces…) and More (the tabs that don't fit, with their badges, plus
// Search all tabs…). Both are menus under their button: Up / Down / Home / End move, Enter picks, Esc closes
// and gives the focus back to the button. Model: src/shared/tabWorkspaces.ts.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import Dictate from './Dictate'
import EvaniTabLabel from './EvaniTabLabel'
import type { TabWorkspaces } from '../../../shared/tabWorkspaces'
import { workspaceBadgeTotal } from '../../../shared/tabWorkspaces'

// The launcher's key as people press it here: Cmd+K on a Mac, Ctrl+K elsewhere.
export const LAUNCHER_KEY = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform) ? '⌘K' : 'Ctrl+K'

// A menu under a button: placed in the window, closed by a click outside, Esc or the window losing focus.
function useMenu(anchor: HTMLElement | null, onClose: () => void) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number; maxHeight: number } | null>(null)
  useLayoutEffect(() => {
    if (!anchor) return
    const r = anchor.getBoundingClientRect()
    const width = Math.min(320, window.innerWidth - 16)
    setPos({ left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)), top: r.bottom + 4, maxHeight: Math.max(160, window.innerHeight - r.bottom - 16) })
    // The first item gets the focus, so the keys work at once.
    requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>('[role^=menuitem]:not([disabled]), input')?.focus())
  }, [anchor])
  useEffect(() => {
    const close = (e: Event) => {
      if (e.type === 'blur' || !ref.current?.contains(e.target as Node)) {
        if (e.type === 'mousedown' && anchor?.contains(e.target as Node)) return // the button toggles it itself
        onClose()
      }
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('blur', close)
    }
  }, [anchor, onClose])
  const onKeyDown = (e: React.KeyboardEvent) => {
    const items = [...(ref.current?.querySelectorAll<HTMLElement>('[role^=menuitem]:not([disabled])') ?? [])]
    const i = items.indexOf(document.activeElement as HTMLElement)
    const go = (n: number) => {
      e.preventDefault()
      items[(n + items.length) % items.length]?.focus()
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose()
      anchor?.focus()
    } else if (e.key === 'ArrowDown') go(i + 1)
    else if (e.key === 'ArrowUp') go(i < 0 ? items.length - 1 : i - 1)
    else if (e.key === 'Home' && (e.target as HTMLElement).tagName !== 'INPUT') go(0)
    else if (e.key === 'End' && (e.target as HTMLElement).tagName !== 'INPUT') go(items.length - 1)
    else if (e.key === 'Tab') onClose()
  }
  return { ref, pos, onKeyDown }
}

export function WorkspaceMenu({ anchor, ws, badges, available, onPick, onManage, onNew, onClose }: {
  anchor: HTMLElement | null
  ws: TabWorkspaces
  badges: Record<string, number>
  available: readonly string[]
  onPick: (id: string) => void
  onManage: () => void
  onNew: () => void
  onClose: () => void
}) {
  const { ref, pos, onKeyDown } = useMenu(anchor, onClose)
  if (!pos) return null
  return (
    <div className="context-menu lane-menu" ref={ref} role="menu" aria-label="Workspaces" data-test="workspace-menu" style={{ left: pos.left, top: pos.top, maxHeight: pos.maxHeight }} onKeyDown={onKeyDown}>
      <div className="context-menu-title muted small">Workspaces</div>
      {ws.workspaces.map((w) => {
        const total = workspaceBadgeTotal(ws, w.id, badges, available)
        return (
          <button key={w.id} type="button" role="menuitemradio" aria-checked={w.id === ws.active} data-test={`workspace-pick-${w.id}`} title={w.name} onClick={() => onPick(w.id)}>
            <span className="lane-menu-check" aria-hidden="true">{w.id === ws.active ? '✓' : ''}</span>
            <span className="lane-menu-name">{w.name}</span>
            {w.id === ws.defaultId && <span className="muted small">default</span>}
            {total > 0 && <span className="tab-count" title={`${total} waiting on this workspace’s tabs`}>{total}</span>}
          </button>
        )
      })}
      <div className="context-menu-sep" />
      <button type="button" role="menuitem" data-test="workspace-new" onClick={onNew}>
        New workspace…
      </button>
      <button type="button" role="menuitem" data-test="workspace-manage" onClick={onManage}>
        Manage workspaces…
      </button>
    </div>
  )
}

export interface MoreItem {
  id: string
  label: string
  badge: number
  pinned: boolean
}

export function MoreMenu({ anchor, items, onPick, onSearch, onClose }: { anchor: HTMLElement | null; items: MoreItem[]; onPick: (id: string) => void; onSearch: () => void; onClose: () => void }) {
  const { ref, pos, onKeyDown } = useMenu(anchor, onClose)
  const [q, setQ] = useState('')
  // A long list gets a filter box at the top.
  const long = items.length > 12
  const list = q ? items.filter((i) => i.label.toLowerCase().includes(q.trim().toLowerCase())) : items
  if (!pos) return null
  return (
    <div className="context-menu lane-menu lane-more-menu" ref={ref} role="menu" aria-label="More tabs" data-test="more-tabs-menu" style={{ left: pos.left, top: pos.top, maxHeight: pos.maxHeight }} onKeyDown={onKeyDown}>
      {long && (
        <Dictate>
          <input
            className="lane-menu-filter"
            type="search"
            placeholder="Filter these tabs…"
            aria-label="Filter these tabs"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && list[0]) onPick(list[0].id)
            }}
          />
        </Dictate>
      )}
      <div className="lane-menu-scroll">
        {list.map((i) => (
          <button key={i.id} type="button" role="menuitem" data-tab-id={i.id} title={i.label} onClick={() => onPick(i.id)}>
            <span className="lane-menu-check" aria-hidden="true">{i.pinned ? '★' : ''}</span>
            <span className="lane-menu-name"><EvaniTabLabel label={i.label} /></span>
            {i.badge > 0 && <span className="tab-count">{i.badge}</span>}
          </button>
        ))}
        {!list.length && <div className="context-menu-path">No tab matches.</div>}
      </div>
      <div className="context-menu-sep" />
      <button type="button" role="menuitem" data-test="more-search" onClick={onSearch}>
        Search all tabs… <span className="muted small lane-kbd">{LAUNCHER_KEY}</span>
      </button>
    </div>
  )
}
