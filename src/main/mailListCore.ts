// Evani.Mail's list helpers, without Electron (mail.ts wires them up; tests/mail-threads.test.mjs):
//   - the conversation book: every row of a list read so far (all its pages), grouped into
//     conversations in the main process (src/shared/mailThreads.ts), so the window only folds rows
//     with the same id together;
//   - merging pages from several places (the unified Inbox: every account's Inbox) newest first.

import { conversationIds, type ThreadInput } from '../shared/mailThreads'
import type { MailListItem } from '../shared/mail'

const MAX_LISTS = 24 // lists remembered at once (an account's folders, searches, the unified Inbox)
const MAX_ROWS = 3000 // rows remembered per list

export const threadInputOf = (key: string, i: Pick<MailListItem, 'messageId' | 'inReplyTo' | 'subject' | 'date'> & { references?: string[]; threadId?: string }): ThreadInput => ({
  key,
  ...(i.messageId ? { messageId: i.messageId } : {}),
  ...(i.inReplyTo ? { inReplyTo: i.inReplyTo } : {}),
  ...(i.references?.length ? { references: i.references } : {}),
  ...(i.threadId ? { threadId: i.threadId } : {}),
  subject: i.subject,
  date: i.date
})

export function createConversationBook(maxLists = MAX_LISTS, maxRows = MAX_ROWS) {
  const books = new Map<string, Map<string, ThreadInput>>()
  return {
    // The rows of one page of a list (listKey: account, folder, search…). A first page starts the list
    // again. Returns row key -> conversation id for every row of the list read so far.
    add(listKey: string, offset: number, rows: ThreadInput[]): Record<string, string> {
      let book = books.get(listKey)
      if (offset === 0 || !book) book = new Map()
      books.delete(listKey)
      books.set(listKey, book) // the latest used last (the oldest list is let go first)
      while (books.size > maxLists) books.delete(books.keys().next().value as string)
      for (const r of rows) {
        book.delete(r.key)
        book.set(r.key, r)
      }
      while (book.size > maxRows) book.delete(book.keys().next().value as string)
      return conversationIds([...book.values()])
    },
    // Rows that left the list (moved, deleted): they no longer hold a conversation together.
    drop(listKey: string, keys: string[]): void {
      const book = books.get(listKey)
      if (book) for (const k of keys) book.delete(k)
    },
    forget(prefix: string): void {
      for (const k of [...books.keys()]) if (k.startsWith(prefix)) books.delete(k)
    }
  }
}

export type ConversationBook = ReturnType<typeof createConversationBook>

// Pages from several places, one list: newest first (a row twice, by its key, is kept once).
export function mergeNewest<T extends { date: number }>(pages: T[][], keyOf: (t: T) => string): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const r of pages.flat().sort((a, b) => b.date - a.date)) {
    const k = keyOf(r)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(r)
  }
  return out
}
