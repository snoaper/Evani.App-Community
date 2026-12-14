// The phone's notification list: a bell at the top of the screen with a count of new items, and the same rows the
// computer's sidebar shows above its usage meter ("Project · Thread · ready to check"), newest first
// (src/shared/noticeList.ts). The list is the computer's own open requests (asks.list, kept live by ask:update, over
// the home network and the relay alike); nothing is stored here but, on a phone that may only look, which rows it has
// opened. Opening a row opens that thread; the computer keeps the "opened" mark, so its sidebar and every phone agree.
// The "I'm away" switch and Settings stay on the computer.

import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { newNoticeCount, noticeRows, type NoticeRow } from '../../../shared/noticeList'
import { markNoticed, useAsks } from '../askStore'

// ---- What this phone has opened, when the computer can't keep it (view only, or an older computer) ----

const SEEN_KEY = 'evani.remote.noticeSeen'
const SEEN_MAX = 300

const readSeen = (): string[] => {
  try {
    const v = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(-SEEN_MAX) : []
  } catch {
    return []
  }
}
let seenHere: ReadonlySet<string> = new Set(readSeen())
const seenListeners = new Set<() => void>()
const subscribeSeen = (cb: () => void) => {
  seenListeners.add(cb)
  return () => void seenListeners.delete(cb)
}
function addSeenHere(ids: string[]): void {
  seenHere = new Set([...seenHere, ...ids].slice(-SEEN_MAX))
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify([...seenHere]))
  } catch {
    // Private mode: forgotten when the page closes.
  }
  seenListeners.forEach((l) => l())
}
const useSeenHere = (): ReadonlySet<string> => useSyncExternalStore(subscribeSeen, () => seenHere)

// ---- The list ----

export interface Notices {
  rows: NoticeRow[]
  count: number // new ones
  see: (ids: string[]) => void // mark opened (the computer keeps it when it can)
}

export function useNotices(names: Record<string, string>): Notices {
  const asks = useAsks()
  const here = useSeenHere()
  const rows = useMemo(() => noticeRows(asks, names, here), [asks, names, here])
  const see = useCallback((ids: string[]) => {
    if (!ids.length) return
    void markNoticed(ids).then((kept) => {
      if (!kept) addSeenHere(ids)
    })
  }, [])
  return { rows, count: newNoticeCount(rows), see }
}

// ---- The button ----

export function NoticeBell({ count, open, onClick }: { count: number; open: boolean; onClick: () => void }) {
  return (
    <button type="button" className="remote-bell" data-remote="bell" data-open={open ? '1' : '0'} aria-expanded={open} aria-label={count ? `Notifications, ${count} new` : 'Notifications'} onClick={onClick}>
      <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
        <path d="M10 2.5a4.5 4.5 0 0 0-4.5 4.5v2.6c0 .8-.3 1.6-.8 2.2L3.6 13.2h12.8l-1.1-1.4a3.5 3.5 0 0 1-.8-2.2V7A4.5 4.5 0 0 0 10 2.5zM8 15.5a2 2 0 0 0 4 0" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {count > 0 && (
        <span className="remote-bell-count" data-remote="bell-count">
          {count > 99 ? '99+' : count}
        </span>
      )}
    </button>
  )
}

// ---- The sheet ----

interface SheetProps {
  notices: Notices
  top: number // where the panes start (px from the top of the screen)
  viewOnly: boolean
  onOpen: (row: NoticeRow) => void
  onClose: () => void
}

export function NoticeSheet({ notices, top, viewOnly, onOpen, onClose }: SheetProps) {
  const { rows, count, see } = notices
  return (
    <div className="remote-notices" data-remote="notices" role="dialog" aria-label="Notifications" style={{ top }}>
      <div className="remote-notices-head">
        <span className="remote-notices-title">Notifications{count ? ` · ${count} new` : ''}</span>
        <span className="remote-spacer" />
        {count > 0 && (
          <button type="button" className="text-button small" data-remote="notices-seen" onClick={() => see(rows.filter((r) => !r.seen).map((r) => r.id))}>
            Mark all as seen
          </button>
        )}
        <button type="button" className="text-button small" data-remote="notices-close" onClick={onClose}>
          Close
        </button>
      </div>
      {viewOnly && rows.length > 0 && <div className="remote-notices-note muted small">This phone can view only, so what you have seen is remembered on this phone, not on your PC.</div>}
      <div className="remote-notices-list">
        {rows.length === 0 ? (
          <p className="remote-empty muted" data-remote="notices-empty">
            Nothing is waiting for you.
          </p>
        ) : (
          rows.map((r) => (
            <button key={r.id} type="button" className={`remote-notice${r.seen ? ' seen' : ''}`} data-remote="notice" data-id={r.id} data-new={r.seen ? '0' : '1'} onClick={() => onOpen(r)}>
              <span className="remote-notice-dot" aria-hidden="true" />
              <span className="remote-notice-text">
                <span className="remote-notice-where">{r.where}</span> · {r.status}
              </span>
            </button>
          ))
        )}
      </div>
    </div>
  )
}
