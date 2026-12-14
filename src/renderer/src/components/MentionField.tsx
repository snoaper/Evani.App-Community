// The chat's message box with "@" mentions (src/shared/mentions.ts): type @ and this project's threads (by title,
// with a short status) and the project names come up in a list above the box; keep typing to narrow it;
// Up/Down, Enter or Tab, or a click, picks one; Esc closes it.
// A picked mention stays as plain text (@Name) in the box, highlighted. Nothing here gives a project any
// access: it only writes a name; the message carries the folder (or the thread's id and report) as a note when sent (ChatPanel.tsx).

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ClipboardEvent, MutableRefObject, RefObject } from 'react'
import { insertMention, mentionMenu, mentionTrigger, resolveMentions, threadStatusLabel, type MentionItem, type MentionPick, type MentionProject, type MentionThread } from '../../../shared/mentions'
import '../mention.css'

interface Props {
  inputRef: RefObject<HTMLTextAreaElement | null>
  value: string
  onValueChange: (text: string) => void
  projects: MentionProject[] // every project Evani.App knows
  threads?: MentionThread[] // this project's threads, offered above the projects (shared/mentions.ts)
  currentId?: string // the project this chat belongs to (marked in the list)
  placeholder?: string
  onKeyDown?: (e: KeyboardEvent<HTMLTextAreaElement>) => void
  onPaste?: (e: ClipboardEvent<HTMLTextAreaElement>) => void
  // The threads picked from the list in this message, by id (shared/mentions.ts MentionPick): the sender passes them to
  // withMentionNotes, so a picked thread is found by its id, never by its words. Emptied when the box is.
  picksRef?: MutableRefObject<MentionPick[]>
}

const NO_THREADS: MentionThread[] = []

// What a screen reader hears for the row the arrows are on.
const describe = (item: MentionItem): string => (item.kind === 'thread' ? `Thread ${item.thread.title}, ${threadStatusLabel(item.thread)}` : `Project ${item.project.name}`)

export default function MentionField({ inputRef, value, onValueChange, projects, threads = NO_THREADS, currentId, placeholder, onKeyDown, onPaste, picksRef }: Props) {
  const listId = useId()
  const [caret, setCaret] = useState(0)
  const [focused, setFocused] = useState(false)
  const [index, setIndex] = useState(0)
  // The "@" you picked or closed with Esc: its list stays shut until you start another one.
  const [closedAt, setClosedAt] = useState<number | null>(null)
  const nextCaret = useRef<number | null>(null)
  const mirror = useRef<HTMLDivElement>(null)

  const trigger = useMemo(() => mentionTrigger(value, caret), [value, caret])
  const menu = useMemo(() => (trigger && closedAt !== trigger.start ? mentionMenu(projects, threads, trigger.query) : { items: [] as MentionItem[], groups: [] }), [trigger, closedAt, projects, threads])
  const matches = menu.items
  const open = focused && matches.length > 0
  const active = Math.min(index, Math.max(0, matches.length - 1))
  const optionId = (i: number) => `${listId}-o${i}`

  useEffect(() => {
    if (closedAt !== null && trigger?.start !== closedAt) setClosedAt(null)
  }, [trigger?.start, closedAt])
  useEffect(() => setIndex(0), [trigger?.start, trigger?.query])
  // The list scrolls (threads, then projects): keep the row the arrows are on in view.
  useEffect(() => {
    if (open) document.getElementById(optionId(active))?.scrollIntoView?.({ block: 'nearest' })
  }, [active, open]) // eslint-disable-line react-hooks/exhaustive-deps

  // After a pick the caret goes behind the inserted name (once the new text is in the box).
  useLayoutEffect(() => {
    const el = inputRef.current
    if (el && nextCaret.current !== null) {
      el.setSelectionRange(nextCaret.current, nextCaret.current)
      nextCaret.current = null
    }
  }, [value, inputRef])

  // The highlight sits behind the box: keep it lined up when the text scrolls or a scrollbar appears.
  const sync = () => {
    const ta = inputRef.current
    const m = mirror.current
    if (!ta || !m) return
    m.scrollTop = ta.scrollTop
    m.style.right = `${Math.max(0, ta.offsetWidth - ta.clientWidth)}px`
  }
  useLayoutEffect(sync, [value])

  const parts = useMemo(() => {
    if (picksRef && !value.trim()) picksRef.current = []
    const found = resolveMentions(value, projects, threads, picksRef?.current).ranges
    const out: { text: string; mention: boolean }[] = []
    let at = 0
    for (const f of found) {
      if (f.start < at) continue
      if (f.start > at) out.push({ text: value.slice(at, f.start), mention: false })
      out.push({ text: value.slice(f.start, f.end), mention: true })
      at = f.end
    }
    out.push({ text: value.slice(at), mention: false })
    return out
  }, [value, projects, threads])

  const pick = (item: MentionItem) => {
    if (!trigger) return
    const r = insertMention(value, trigger, item.kind === 'thread' ? item.thread.label : item.project.name)
    if (item.kind === 'thread' && picksRef) picksRef.current = [{ label: item.thread.label, id: item.thread.id }, ...picksRef.current.filter((p) => p.label.toLowerCase() !== item.thread.label.toLowerCase())]
    nextCaret.current = r.caret
    setClosedAt(trigger.start)
    setCaret(r.caret)
    onValueChange(r.text)
    inputRef.current?.focus()
  }

  const keys = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (open && !e.nativeEvent.isComposing) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        setIndex((active + (e.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length)
        return
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault()
        pick(matches[active])
        return
      }
      if (e.key === 'Escape') {
        // Closes the list only: the message stays, and nothing else hears this Esc.
        e.preventDefault()
        e.stopPropagation()
        e.nativeEvent.stopImmediatePropagation()
        if (trigger) setClosedAt(trigger.start)
        return
      }
    }
    onKeyDown?.(e)
  }

  return (
    <div className="mention-field" data-test="mention-field">
      <div className="mention-mirror" ref={mirror} aria-hidden="true">
        {parts.map((p, i) => (p.mention ? <mark key={i}>{p.text}</mark> : <span key={i}>{p.text}</span>))}
        {'​'}
      </div>
      <textarea
        ref={inputRef}
        data-dictation
        data-slash={currentId ?? ''}
        rows={1}
        placeholder={placeholder}
        value={value}
        aria-autocomplete="list"
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? optionId(active) : undefined}
        onChange={(e) => {
          setCaret(e.target.selectionStart ?? e.target.value.length)
          onValueChange(e.target.value)
        }}
        onSelect={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onScroll={sync}
        onKeyDown={keys}
        onPaste={onPaste}
      />
      {open && (
        <div className="mention-menu" id={listId} role="listbox" aria-label={threads.length ? 'Threads and projects you can mention' : 'Projects you can mention'} data-test="mention-menu" onMouseDown={(e) => e.preventDefault()}>
          {menu.groups.map((g) => (
            <div key={g.label} role="group" aria-label={g.label}>
              {threads.length > 0 && <div className="mention-group" data-test="mention-group">{g.label}</div>}
              {matches.slice(g.start, g.start + g.count).map((item, k) => {
                const i = g.start + k
                const thread = item.kind === 'thread' ? item.thread : null
                const p = item.kind === 'project' ? item.project : null
                return (
                  <div
                    key={thread ? `t:${thread.id}` : `p:${p!.id}`}
                    id={optionId(i)}
                    role="option"
                    aria-selected={i === active}
                    className={i === active ? 'mention-option active' : 'mention-option'}
                    data-test={thread ? 'mention-option-thread' : 'mention-option'}
                    title={thread ? thread.title : p!.path}
                    onMouseMove={() => i !== active && setIndex(i)}
                    onClick={() => pick(item)}
                  >
                    <span className="mention-name">{thread ? thread.title : p!.name}</span>
                    {thread ? (
                      <span className={`mention-status is-${thread.status}`} data-test="mention-status">{threadStatusLabel(thread)}</span>
                    ) : (
                      p!.id === currentId && <span className="mention-here">this project</span>
                    )}
                    {p && <span className="mention-path">{p.path}</span>}
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      )}
      <span className="mention-live" role="status" aria-live="polite">
        {open ? `${describe(matches[active])}, ${active + 1} of ${matches.length}.` : ''}
      </span>
    </div>
  )
}
