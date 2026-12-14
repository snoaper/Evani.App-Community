// Manage workspaces (the workspace menu's Manage workspaces…): a compact window to make, rename, reorder and
// delete workspaces, choose the default one (where new tabs go), and tick which tabs each one shows.
// Deleting a workspace deletes only the grouping: its tabs stay, in the launcher and their other workspaces.
// Model: src/shared/tabWorkspaces.ts. Every change is saved at once (the caller saves to Settings).

import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import Dictate from './Dictate'
import {
  MAX_NAME,
  MAX_WORKSPACES,
  addTabTo,
  addWorkspace,
  canDeleteWorkspace,
  deleteWorkspace,
  isFixedTab,
  moveWorkspace,
  removeTabFrom,
  renameWorkspace,
  setDefaultWorkspace,
  type LauncherEntry,
  type TabWorkspaces
} from '../../../shared/tabWorkspaces'
import { TabIcon } from './TabLauncher'

interface Props {
  ws: TabWorkspaces
  entries: LauncherEntry[]
  start?: { select?: string; creating?: boolean }
  onChange: (next: TabWorkspaces) => void
  onClose: () => void
}

export default function WorkspaceManager({ ws, entries, start, onChange, onClose }: Props) {
  const [sel, setSel] = useState(start?.select ?? ws.active)
  const selected = ws.workspaces.find((w) => w.id === sel) ?? ws.workspaces[0]
  const [renaming, setRenaming] = useState<string | null>(null)
  const [renameText, setRenameText] = useState('')
  const [deleting, setDeleting] = useState<string | null>(null)
  const [newName, setNewName] = useState('')
  const [q, setQ] = useState('')
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const newRef = useRef<HTMLInputElement>(null)

  useLayoutEffect(() => {
    const before = document.activeElement as HTMLElement | null
    if (start?.creating) newRef.current?.focus()
    else dialogRef.current?.querySelector<HTMLElement>('[aria-current=true]')?.focus()
    return () => {
      if (before && before.isConnected) before.focus()
    }
  }, [])
  useEffect(() => setDeleting(null), [sel])

  const create = () => {
    const made = addWorkspace(ws, newName)
    if (!made.id) return
    onChange(made.ws)
    setSel(made.id)
    setNewName('')
  }
  const tabs = entries.filter((e) => !isFixedTab(e.id) && (!q.trim() || e.label.toLowerCase().includes(q.trim().toLowerCase())))
  const inSel = new Set(selected.tabs)
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      if (renaming) setRenaming(null)
      else onClose()
    } else if (e.key === 'Tab') {
      const items = [...(dialogRef.current?.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])') ?? [])].filter((x) => x.offsetParent !== null)
      if (!items.length) return
      if (e.shiftKey && document.activeElement === items[0]) {
        e.preventDefault()
        items[items.length - 1].focus()
      } else if (!e.shiftKey && document.activeElement === items[items.length - 1]) {
        e.preventDefault()
        items[0].focus()
      }
    }
  }

  return (
    <div className="modal-backdrop tl-backdrop" data-test="workspace-manager" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="tl-dialog wm-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={dialogRef} onKeyDown={onKeyDown}>
        <div className="tl-head">
          <h2 id={titleId} className="tl-title">
            Workspaces
          </h2>
          <span className="muted small wm-hint">A workspace is a set of tabs for the bar. Threads and Evani.Mail are always there.</span>
          <button type="button" className="tl-close" aria-label="Close" title="Close (Esc)" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="wm-body">
          <section className="wm-list" aria-label="Your workspaces">
            <ul>
              {ws.workspaces.map((w, i) => (
                <li key={w.id} className="wm-item" data-selected={w.id === selected.id || undefined} data-test={`workspace-row-${w.id}`}>
                  {renaming === w.id ? (
                    <form
                      className="wm-rename"
                      onSubmit={(e) => {
                        e.preventDefault()
                        onChange(renameWorkspace(ws, w.id, renameText))
                        setRenaming(null)
                      }}
                    >
                      <Dictate>
                        <input autoFocus maxLength={MAX_NAME} aria-label={`New name for ${w.name}`} value={renameText} onChange={(e) => setRenameText(e.target.value)} />
                      </Dictate>
                      <button type="submit" className="primary" disabled={!renameText.trim()}>
                        Save
                      </button>
                    </form>
                  ) : (
                    <button type="button" className="wm-name" aria-current={w.id === selected.id} title={w.name} onClick={() => setSel(w.id)}>
                      <span className="lane-menu-name">{w.name}</span>
                      <span className="muted small">{w.tabs.length}</span>
                      {w.id === ws.defaultId && <span className="wm-default">default</span>}
                    </button>
                  )}
                  {w.id === selected.id && renaming !== w.id && (
                    <div className="wm-row-actions">
                      <button type="button" aria-label={`Move ${w.name} up`} title="Move up" disabled={i === 0} onClick={() => onChange(moveWorkspace(ws, w.id, -1))}>
                        ↑
                      </button>
                      <button type="button" aria-label={`Move ${w.name} down`} title="Move down" disabled={i === ws.workspaces.length - 1} onClick={() => onChange(moveWorkspace(ws, w.id, 1))}>
                        ↓
                      </button>
                      <button type="button" onClick={() => (setRenaming(w.id), setRenameText(w.name))}>
                        Rename
                      </button>
                      <button type="button" disabled={w.id === ws.defaultId} title="New tabs join the default workspace" onClick={() => onChange(setDefaultWorkspace(ws, w.id))}>
                        Make default
                      </button>
                      {canDeleteWorkspace(ws, w.id) && deleting !== w.id && (
                        <button type="button" data-test="workspace-delete" onClick={() => setDeleting(w.id)}>
                          Delete…
                        </button>
                      )}
                    </div>
                  )}
                  {deleting === w.id && (
                    <div className="wm-confirm" role="alert">
                      <p className="small">Delete the workspace “{w.name}”? Only the grouping goes: its tabs stay, with their pages and data, in the launcher and any other workspace.</p>
                      <button
                        type="button"
                        className="danger"
                        data-test="workspace-delete-confirm"
                        onClick={() => {
                          onChange(deleteWorkspace(ws, w.id))
                          setDeleting(null)
                        }}
                      >
                        Delete workspace
                      </button>
                      <button type="button" onClick={() => setDeleting(null)}>
                        Keep it
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
            <form
              className="wm-new"
              onSubmit={(e) => {
                e.preventDefault()
                create()
              }}
            >
              <Dictate>
                <input ref={newRef} data-test="workspace-new-name" maxLength={MAX_NAME} placeholder="New workspace name" aria-label="New workspace name" value={newName} onChange={(e) => setNewName(e.target.value)} disabled={ws.workspaces.length >= MAX_WORKSPACES} />
              </Dictate>
              <button type="submit" data-test="workspace-create" disabled={!newName.trim() || ws.workspaces.length >= MAX_WORKSPACES}>
                Add
              </button>
            </form>
          </section>
          <section className="wm-tabs" aria-label={`Tabs in ${selected.name}`}>
            <div className="wm-tabs-head">
              <strong className="lane-menu-name" title={selected.name}>
                Tabs in {selected.name}
              </strong>
              <Dictate>
                <input type="search" className="wm-filter" placeholder="Filter tabs…" aria-label="Filter tabs" value={q} onChange={(e) => setQ(e.target.value)} />
              </Dictate>
            </div>
            <ul className="wm-tab-list">
              {tabs.map((e) => (
                <li key={e.id}>
                  <label className="wm-tab">
                    <input type="checkbox" data-test={`workspace-tab-${e.id}`} checked={inSel.has(e.id)} onChange={(ev) => onChange(ev.target.checked ? addTabTo(ws, selected.id, e.id) : removeTabFrom(ws, selected.id, e.id))} />
                    <TabIcon entry={e} />
                    <span className="lane-menu-name">{e.label}</span>
                    <span className="muted small">{e.kind === 'custom' ? 'Custom' : ''}</span>
                  </label>
                </li>
              ))}
              {!tabs.length && <li className="muted small">No tab matches.</li>}
            </ul>
            <p className="muted small">Unticking takes a tab off this workspace’s bar only. Drag tabs on the bar to change their order.</p>
          </section>
        </div>
      </div>
    </div>
  )
}
