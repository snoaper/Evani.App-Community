// The parts of earlier messages you are replying to, by thread: shown as chips above
// that thread's message box (components/ReplyChips.tsx) and put in front of the next
// message you send there. Kept while the window is open, so switching tabs or projects
// and coming back finds them still there.
//
// The thread key says which message box they belong to: a project's id for its chat
// (the orchestrator, and EVANI AI), "web:<id>" for a web chat, "thread:<run id>" for a
// worker thread's message box.

import { useEffect, useSyncExternalStore, type RefObject } from 'react'
import { addQuote, MAX_QUOTES, type ReplyDraft, type ReplyQuote } from '../../shared/replyQuote'

const NONE: ReplyQuote[] = []
const lists = new Map<string, ReplyQuote[]>()
const listeners = new Set<() => void>()
let seq = 0

function set(key: string, list: ReplyQuote[]): void {
  if (list.length) lists.set(key, list)
  else lists.delete(key)
  for (const l of listeners) l()
}

export const replyQuotes = (key: string): ReplyQuote[] => lists.get(key) ?? NONE

// Adds a quote to a thread's message box and tells it to take focus.
export function addReplyQuote(key: string, draft: ReplyDraft): 'added' | 'duplicate' | 'full' {
  const r = addQuote(replyQuotes(key), draft, `rq${++seq}`)
  if (r.added) set(key, r.list)
  window.dispatchEvent(new CustomEvent('vibedeck:reply-added', { detail: { key } }))
  return r.added ? 'added' : r.full ? 'full' : 'duplicate'
}

export function removeReplyQuote(key: string, id: string): void {
  set(key, replyQuotes(key).filter((q) => q.id !== id))
}

// Takes them out for sending (the box is empty afterwards).
export function takeReplyQuotes(key: string): ReplyQuote[] {
  const list = replyQuotes(key)
  if (list.length) set(key, NONE)
  return list
}

// Puts them back (a send that failed).
export function restoreReplyQuotes(key: string, quotes: ReplyQuote[]): void {
  if (quotes.length) set(key, [...quotes, ...replyQuotes(key)].slice(0, MAX_QUOTES))
}

export function useReplyQuotes(key: string | undefined): ReplyQuote[] {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    },
    () => (key ? replyQuotes(key) : NONE)
  )
}

// The message box takes focus when something is quoted for it.
export function useFocusOnReply(key: string | undefined, box: RefObject<HTMLTextAreaElement | null>): void {
  useEffect(() => {
    if (!key) return
    const on = (e: Event) => {
      if ((e as CustomEvent<{ key: string }>).detail?.key === key) box.current?.focus()
    }
    window.addEventListener('vibedeck:reply-added', on)
    return () => window.removeEventListener('vibedeck:reply-added', on)
  }, [key, box])
}
