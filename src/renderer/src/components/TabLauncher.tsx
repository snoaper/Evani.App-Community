// The tab launcher (Ctrl+K, or Cmd+K on a Mac; the lane's search button): a centred window over a dimmed app
// that finds any registered tab, built-in or custom, in a workspace or not. Left: filters (All tabs, Recent,
// Pinned, Custom tabs, Not in a workspace, each workspace). Centre: results with a name, kind, workspaces, a
// short description and the tab's badge. Right: the picked tab's details and only the actions Evani.App has
// (Open, Pin or Unpin, In each workspace on / off, Show in this project, Tab settings). Light metadata only:
// it never loads or draws a tab's contents. Search, ranking and filters: src/shared/tabWorkspaces.ts.
// Keys: type to search, Up / Down to pick, Enter to open (in "add" mode: add to this workspace and open),
// Esc to close; the focus goes back to where it was.

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import Dictate from './Dictate'
import {
  KIND_WORDS,
  isFixedTab,
  isPinned,
  searchTabs,
  workspaceBadgeTotal,
  workspacesOf,
  type LauncherEntry,
  type LauncherFilter,
  type TabWorkspaces
} from '../../../shared/tabWorkspaces'
import GitHubMark from './GitHubMark'

export interface LauncherStart {
  filter?: LauncherFilter
  select?: string
  mode?: 'open' | 'add' // add: Enter adds the tab to the workspace on the bar, then opens it
}

interface Props {
  entries: LauncherEntry[]
  ws: TabWorkspaces
  recent: string[]
  current: string
  start?: LauncherStart
  onOpen: (id: string) => void
  onPin: (id: string, pinned: boolean) => void
  onMember: (workspaceId: string, tabId: string, on: boolean) => void
  onShowHere: (id: string) => void
  onTabSettings: () => void
  onMakeTab: () => void
  onClose: () => void
}

const MAX_ROWS = 200

const STATUS_WORDS: Record<LauncherEntry['status'], string> = {
  shown: '',
  hidden: 'Hidden in this project',
  'not-installed': 'Not installed',
  'labs-off': 'Labs: switched off'
}

export function TabIcon({ entry }: { entry: Pick<LauncherEntry, 'id' | 'label' | 'kind'> }) {
  if (entry.id === 'github') return <span className="tl-icon" aria-hidden="true"><GitHubMark size={13} /></span>
  const letters = entry.label.replace(/^Evani\./i, '').replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2) || '?'
  return (
    <span className="tl-icon" data-kind={entry.kind} aria-hidden="true">
      {letters.charAt(0).toUpperCase() + letters.slice(1, 2).toLowerCase()}
    </span>
  )
}

export default function TabLauncher({ entries, ws, recent, current, start, onOpen, onPin, onMember, onShowHere, onTabSettings, onMakeTab, onClose }: Props) {
  const mode = start?.mode ?? 'open'
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<LauncherFilter>(start?.filter ?? 'all')
  const [picked, setPicked] = useState<string | null>(start?.select ?? null)
  const inputRef = useRef<HTMLInputElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const listId = useId()
  const titleId = useId()
  const active = ws.workspaces.find((w) => w.id === ws.active) ?? ws.workspaces[0]

  const results = useMemo(() => {
    const all = searchTabs(entries, query, filter, ws, recent)
    return mode === 'add' && !query && filter === 'all' ? all.filter((e) => !isFixedTab(e.id) && !active.tabs.includes(e.id)) : all
  }, [entries, query, filter, ws, recent, mode, active])
  const shown = results.slice(0, MAX_ROWS)
  // The picked row follows the results: kept while it is still in them, else the first.
  const current_ = shown.find((e) => e.id === picked) ?? shown[0] ?? null
  const pickedId = current_?.id ?? null

  // Focus the search box on open; give the focus back to where it was on close.
  useLayoutEffect(() => {
    const before = document.activeElement as HTMLElement | null
    inputRef.current?.focus()
    return () => {
      if (before && before.isConnected) before.focus()
    }
  }, [])
  // Keep the picked row in view as the arrows move it.
  useEffect(() => {
    if (!pickedId) return
    listRef.current?.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(pickedId)}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [pickedId])

  const primary = (e: LauncherEntry) => {
    if (e.status !== 'shown') {
      if (e.status === 'hidden') onShowHere(e.id)
      else onTabSettings()
      return
    }
    if (mode === 'add' && !isFixedTab(e.id) && !active.tabs.includes(e.id)) onMember(active.id, e.id, true)
    onOpen(e.id)
  }
  const step = (dir: number) => {
    if (!shown.length) return
    const i = Math.max(0, shown.findIndex((e) => e.id === pickedId))
    setPicked(shown[(i + dir + shown.length) % shown.length].id)
  }
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose()
      return
    }
    // Keep the focus inside the window.
    if (e.key === 'Tab') {
      const items = [...(dialogRef.current?.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled])') ?? [])].filter((x) => x.offsetParent !== null)
      if (!items.length) return
      const first = items[0]
      const last = items[items.length - 1]
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }
  }
  const onInputKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      step(e.key === 'ArrowDown' ? 1 : -1)
    } else if (e.key === 'PageDown' || e.key === 'PageUp') {
      e.preventDefault()
      step(e.key === 'PageDown' ? 8 : -8)
    } else if (e.key === 'Enter' && current_) {
      e.preventDefault()
      primary(current_)
    }
  }

  const countOf = (f: LauncherFilter) => searchTabs(entries, '', f, ws, recent).length
  const unassigned = countOf('unassigned')
  const badges = useMemo(() => Object.fromEntries(entries.map((e) => [e.id, e.badge])), [entries])
  const filters: { f: LauncherFilter; label: string; count: number }[] = [
    { f: 'all', label: 'All tabs', count: entries.length },
    { f: 'recent', label: 'Recent', count: countOf('recent') },
    { f: 'pinned', label: 'Pinned', count: ws.pins.length },
    { f: 'custom', label: 'Custom tabs', count: countOf('custom') },
    ...(unassigned ? [{ f: 'unassigned' as const, label: 'Not in a workspace', count: unassigned }] : [])
  ]

  const detail = current_
  const inWs = detail ? workspacesOf(ws, detail.id) : []
  const statusLine = (e: LauncherEntry) => STATUS_WORDS[e.status]

  return (
    <div className="modal-backdrop tl-backdrop" data-test="tab-launcher" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="tl-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={dialogRef} onKeyDown={onKeyDown}>
        <div className="tl-head">
          <h2 id={titleId} className="tl-title">
            {mode === 'add' ? `Add a tab to ${active.name}` : 'Open a tab'}
          </h2>
          <Dictate>
            <input
              ref={inputRef}
              className="tl-search"
              data-test="tab-launcher-search"
              type="search"
              role="combobox"
              aria-expanded="true"
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={pickedId ? `${listId}-${pickedId}` : undefined}
              aria-label="Search tabs and workspaces"
              placeholder="Search tabs, custom tabs and workspaces…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onInputKey}
            />
          </Dictate>
          <button type="button" className="tl-close" aria-label="Close" title="Close (Esc)" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="tl-body">
          <nav className="tl-filters" aria-label="Filters">
            {filters.map((x) => (
              <button key={x.f} type="button" className="tl-filter" aria-pressed={filter === x.f} data-filter={x.f} onClick={() => setFilter(x.f)}>
                <span className="tl-filter-name">{x.label}</span>
                <span className="tl-filter-count">{x.count}</span>
              </button>
            ))}
            <div className="tl-filters-head">Workspaces</div>
            {ws.workspaces.map((w) => {
              const total = workspaceBadgeTotal(ws, w.id, badges)
              return (
                <button key={w.id} type="button" className="tl-filter" aria-pressed={filter === `ws:${w.id}`} data-filter={`ws:${w.id}`} title={w.name} onClick={() => setFilter(`ws:${w.id}`)}>
                  <span className="tl-filter-name">{w.name}</span>
                  {total > 0 && <span className="tab-count" title={`${total} waiting in this workspace`}>{total}</span>}
                  <span className="tl-filter-count">{w.tabs.length}</span>
                </button>
              )
            })}
          </nav>
          <div className="tl-results">
            <ul className="tl-list" role="listbox" id={listId} ref={listRef} aria-label="Tabs">
              {shown.map((e) => {
                const names = workspacesOf(ws, e.id).map((w) => w.name)
                const where = isFixedTab(e.id) ? 'Always on the bar' : names.length ? names.join(', ') : 'Not in a workspace'
                return (
                  <li
                    key={e.id}
                    id={`${listId}-${e.id}`}
                    role="option"
                    aria-selected={e.id === pickedId}
                    className="tl-row"
                    data-tab-id={e.id}
                    data-current={e.id === current || undefined}
                    onMouseDown={(ev) => ev.preventDefault()}
                    onClick={() => setPicked(e.id)}
                    onDoubleClick={() => primary(e)}
                  >
                    <TabIcon entry={e} />
                    <span className="tl-row-main">
                      <span className="tl-row-name">
                        {e.label}
                        {isPinned(ws, e.id) && <span className="tl-pin" title="Pinned" aria-label="Pinned">★</span>}
                        {e.id === current && <span className="tl-open">open</span>}
                      </span>
                      <span className="tl-row-meta">
                        {KIND_WORDS[e.kind]} · {where}
                        {statusLine(e) && <> · {statusLine(e)}</>}
                      </span>
                      {e.description && <span className="tl-row-desc">{e.description}</span>}
                    </span>
                    {e.badge > 0 && <span className="tab-count">{e.badge}</span>}
                  </li>
                )
              })}
            </ul>
            {!shown.length && (
              <p className="muted tl-empty" role="status">
                {mode === 'add' && !query ? `Every tab is already in ${active.name}.` : 'No tab matches. Try another word, or another filter on the left.'}
              </p>
            )}
            {results.length > MAX_ROWS && (
              <p className="muted small tl-more" role="status">
                Showing {MAX_ROWS} of {results.length}. Type to narrow it down.
              </p>
            )}
          </div>
          <aside className="tl-detail" aria-label="Tab details" data-test="tab-launcher-detail">
            {detail ? (
              <>
                <div className="tl-detail-head">
                  <TabIcon entry={detail} />
                  <div>
                    <div className="tl-detail-name">{detail.label}</div>
                    <div className="muted small">{KIND_WORDS[detail.kind]}</div>
                  </div>
                </div>
                {detail.description && <p className="small tl-detail-desc">{detail.description}</p>}
                {statusLine(detail) && <p className="small tl-detail-status">{statusLine(detail)}</p>}
                <div className="tl-actions">
                  {detail.status === 'shown' && (
                    <button type="button" className="primary" data-test="tab-launcher-open" onClick={() => primary(detail)}>
                      {mode === 'add' && !isFixedTab(detail.id) && !active.tabs.includes(detail.id) ? `Add to ${active.name} and open` : detail.id === current ? 'Go to it' : 'Open'}
                    </button>
                  )}
                  {detail.status === 'hidden' && (
                    <button type="button" className="primary" data-test="tab-launcher-show" title="Turns it on in this project, the same as Settings › Tabs" onClick={() => onShowHere(detail.id)}>
                      Show in this project
                    </button>
                  )}
                  {(detail.status === 'not-installed' || detail.status === 'labs-off') && (
                    <button type="button" className="primary" onClick={onTabSettings}>
                      Open Tab settings
                    </button>
                  )}
                  {!isFixedTab(detail.id) && (
                    <button type="button" data-test="tab-launcher-pin" aria-pressed={isPinned(ws, detail.id)} onClick={() => onPin(detail.id, !isPinned(ws, detail.id))}>
                      {isPinned(ws, detail.id) ? 'Unpin' : 'Pin to the bar'}
                    </button>
                  )}
                </div>
                {isFixedTab(detail.id) ? (
                  <p className="muted small">Always on the bar, first, in every workspace.</p>
                ) : (
                  <fieldset className="tl-member">
                    <legend className="small">In workspaces</legend>
                    {ws.workspaces.map((w) => (
                      <label key={w.id} className="tl-member-row small">
                        <input type="checkbox" data-test={`tab-launcher-member-${w.id}`} checked={inWs.some((x) => x.id === w.id)} onChange={(ev) => onMember(w.id, detail.id, ev.target.checked)} />
                        <span>{w.name}</span>
                      </label>
                    ))}
                    <p className="muted small tl-member-note">Taking a tab out of a workspace only takes it off that bar. Nothing in it is closed, stopped or deleted.</p>
                  </fieldset>
                )}
              </>
            ) : (
              <p className="muted small">Pick a tab to see what it is and what you can do with it.</p>
            )}
          </aside>
        </div>
        <div className="tl-foot muted small">
          <span>
            <kbd>↑</kbd> <kbd>↓</kbd> to pick · <kbd>Enter</kbd> to {mode === 'add' ? 'add and open' : 'open'} · <kbd>Esc</kbd> to close
          </span>
          <button type="button" className="link-button small" data-test="tab-launcher-make" onClick={onMakeTab}>
            Make a new custom tab…
          </button>
        </div>
      </div>
    </div>
  )
}
