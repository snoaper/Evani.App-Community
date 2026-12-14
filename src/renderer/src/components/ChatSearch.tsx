// The search box in the chat's header: finds words in the orchestrator chat,
// shows "n of m", and moves between matches (Enter / Shift+Enter, or ↑ ↓).
// Nothing is hidden or changed: ChatMessages.tsx highlights the matches in the
// drawn messages and brings the active one on screen (scrolling to messages not
// drawn yet). Ctrl+F puts the cursor here while the chat is shown; Esc or ×
// clears it. Which words count: src/shared/chatSearch.ts.
//
// `compact` (the header is short of room, src/shared/chatHeaderFit.ts): a search icon button
// instead. Clicking it, or Ctrl+F, opens the box across the whole header; Esc or clicking
// away closes it again (a search still on keeps its highlights, and the icon shows it's on).

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ChatItem } from '../../../shared/types'
import { findHits, firstSpot, searchCounter, searchableText, stepSpot } from '../../../shared/chatSearch'
import Dictate from './Dictate'
import { isShownInFull, setChatSearch, useChatSearch, useShownInFullVersion } from '../chatSearchStore'

// Each jump asks for its own scroll, even two in the same moment.
let revealSeq = 0

const SearchIcon = ({ size = 12 }: { size?: number }) => (
  <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true">
    <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.6" fill="none" />
    <path d="M10.5 10.5 14 14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
  </svg>
)

export default function ChatSearch({ projectId, items, compact = false }: { projectId: string; items: ChatItem[]; compact?: boolean }) {
  const box = useRef<HTMLInputElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  // Compact only: the box is open over the header.
  const [open, setOpen] = useState(false)
  // Roomy again: nothing to close.
  useEffect(() => {
    if (!compact) setOpen(false)
  }, [compact])
  // Opened: the cursor goes in the box.
  const focusSoon = useRef(false)
  useEffect(() => {
    if (open && focusSoon.current) {
      focusSoon.current = false
      box.current?.focus()
      box.current?.select()
    }
  }, [open])
  const openBox = () => {
    focusSoon.current = true
    setOpen(true)
  }
  const closeBox = (refocus: boolean) => {
    setOpen(false)
    if (refocus) requestAnimationFrame(() => toggle.current?.focus())
  }
  const { query, spot } = useChatSearch(projectId)
  const fullVersion = useShownInFullVersion()
  // Only while there's a search: a long chat isn't read through on every streamed word otherwise.
  const { hits, total } = useMemo(
    () => findHits(query ? items.map((item) => ({ key: item.id, text: searchableText(item, isShownInFull(item.id)) })) : [], query),
    [items, query, fullVersion]
  )
  const counter = searchCounter(query, hits, spot)

  // A new search starts on the newest match; while it's open, the active match keeps its place.
  const lastQuery = useRef(query)
  useEffect(() => {
    const changed = lastQuery.current !== query
    lastQuery.current = query
    if (!query) return
    const stillThere = spot && hits.some((h) => h.key === spot.key)
    if (changed || !stillThere) {
      const first = firstSpot(hits)
      if (first || spot) setChatSearch(projectId, { spot: first, reveal: ++revealSeq })
    }
  }, [query, hits])

  const step = (direction: 1 | -1) => {
    if (!total) return
    setChatSearch(projectId, { spot: stepSpot(hits, spot, direction), reveal: ++revealSeq })
  }
  const clear = () => setChatSearch(projectId, { query: '', spot: null, reveal: 0 })

  // Ctrl+F: here, while the chat is shown and nothing over it (the Transcript has its own).
  const shown = useRef({ compact, open })
  shown.current = { compact, open }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'f') return
      if (document.querySelector('.modal-backdrop')) return
      const { compact: small, open: isOpen } = shown.current
      if (small && !isOpen) {
        if (!toggle.current?.offsetParent) return
        e.preventDefault()
        openBox()
        return
      }
      const el = box.current
      if (!el || !el.offsetParent) return
      e.preventDefault()
      el.focus()
      el.select()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  if (compact && !open) {
    return (
      <button
        ref={toggle}
        type="button"
        className={`chat-search-toggle${query ? ' active' : ''}`}
        aria-label="Search this chat"
        title={query ? `Searching this chat for “${query}”${total ? ` (${counter})` : ''}. Click to change it (Ctrl+F)` : 'Search this chat (Ctrl+F)'}
        onClick={openBox}
        data-test="chat-search-toggle"
      >
        <SearchIcon size={14} />
      </button>
    )
  }

  return (
    <div
      className={`chat-search${query ? ' active' : ''}${compact ? ' overlay' : ''}`}
      role="search"
      data-test="chat-search"
      // Compact: clicking anywhere outside the box closes it (its own buttons and mic don't).
      onBlur={compact ? (e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) closeBox(false) } : undefined}
    >
      <span className="chat-search-icon" aria-hidden="true">
        <SearchIcon />
      </span>
      <Dictate>
        <input
          ref={box}
          type="text"
          value={query}
          placeholder="Search this chat"
          aria-label="Search this chat"
          title="Search this chat (Ctrl+F). Enter: next match · Shift+Enter: previous · Esc: clear"
          spellCheck={false}
          onChange={(e) => setChatSearch(projectId, { query: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              step(e.shiftKey ? -1 : 1)
            } else if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              if (compact) {
                // One Esc clears the search and closes the box.
                if (query) clear()
                closeBox(true)
              } else if (query) clear()
              else box.current?.blur()
            }
          }}
          data-test="chat-search-input"
        />
      </Dictate>
      {query && (
        <>
          <span className={`chat-search-count${total ? '' : ' none'}`} role="status" data-test="chat-search-count">
            {counter}
          </span>
          <button className="chat-search-btn" title="Previous match (Shift+Enter)" aria-label="Previous match" disabled={!total} onClick={() => step(-1)}>
            <svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true">
              <path d="M3.5 10 8 5.5 12.5 10" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          <button className="chat-search-btn" title="Next match (Enter)" aria-label="Next match" disabled={!total} onClick={() => step(1)}>
            <svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true">
              <path d="M3.5 6 8 10.5 12.5 6" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          <button className="chat-search-btn" title="Clear the search (Esc)" aria-label="Clear the search" onClick={() => { clear(); box.current?.focus() }} data-test="chat-search-clear">
            ×
          </button>
        </>
      )}
    </div>
  )
}
