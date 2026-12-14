// Evani.Mail's own marks per account, without Electron (mail.ts wires it up; tests/mail-organize.test.mjs):
// colour categories (the list of them, and which emails have which), Pin to top, Snooze, and the
// account's email signature.
//
// One small file per account, in its own data folder (mail-data/cache/<id>/organize.json, which agents
// can't reach, and which goes when the account is removed). Marks are keyed by Message-ID
// (src/shared/mailOrganize.ts markKey), so they follow an email from folder to folder. Nothing is written
// to the mail server. A missing file is an account that has none yet: nothing older is ever changed,
// and a file from a newer Evani.App keeps what it doesn't know (migrate()).

import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomicSync } from './atomicWriteCore'
import { cleanCategory, DEFAULT_CATEGORIES, MAX_CATEGORIES, type MailCategory, type OrganizeMark } from '../shared/mailOrganize'

export const ORGANIZE_VERSION = 1
const MAX_MARKS = 20_000
const MAX_SIGNATURE = 20_000

export interface OrganizeFile {
  v: number
  categories: MailCategory[]
  marks: Record<string, OrganizeMark>
  signature?: { html: string; onNew: boolean; onReply: boolean }
  [other: string]: unknown // kept as found (a newer Evani.App's fields)
}

export interface OrganizeDeps {
  file: (accountId: string) => string
  now?: () => number
  log?: (line: string) => void
}

const cleanMark = (m: unknown): OrganizeMark | null => {
  const o = (m && typeof m === 'object' ? m : {}) as Record<string, unknown>
  const out: OrganizeMark = {}
  const cats = Array.isArray(o.cats) ? o.cats.filter((c): c is string => typeof c === 'string' && /^[\w-]{1,40}$/.test(c)).slice(0, MAX_CATEGORIES) : []
  if (cats.length) out.cats = [...new Set(cats)]
  if (Number(o.pinned) > 0) out.pinned = Number(o.pinned)
  if (Number(o.snoozeUntil) > 0) out.snoozeUntil = Number(o.snoozeUntil)
  return out.cats || out.pinned || out.snoozeUntil ? out : null
}

// Any saved shape (none, version 1, or damaged) as this version reads it.
export function migrate(saved: unknown): OrganizeFile {
  const o = (saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}) as Record<string, unknown>
  const cats: MailCategory[] = []
  const seen = new Set<string>()
  const list = Array.isArray(o.categories) ? o.categories : DEFAULT_CATEGORIES
  list.forEach((c, i) => {
    const clean = cleanCategory(c, `cat-${i + 1}`)
    if (clean && !seen.has(clean.id) && cats.length < MAX_CATEGORIES) {
      seen.add(clean.id)
      cats.push(clean)
    }
  })
  const marks: Record<string, OrganizeMark> = {}
  if (o.marks && typeof o.marks === 'object')
    for (const [k, m] of Object.entries(o.marks as Record<string, unknown>)) {
      const clean = cleanMark(m)
      if (clean && k.length < 1000) marks[k] = clean
    }
  const out: OrganizeFile = { ...o, v: Math.max(ORGANIZE_VERSION, Number(o.v) || 0), categories: cats, marks }
  const sig = o.signature as Record<string, unknown> | undefined
  if (sig && typeof sig.html === 'string') out.signature = { html: sig.html.slice(0, MAX_SIGNATURE), onNew: sig.onNew !== false, onReply: sig.onReply !== false }
  else delete out.signature
  return out
}

export function createOrganizeStore(d: OrganizeDeps) {
  const now = d.now ?? Date.now
  const files = new Map<string, OrganizeFile>()
  const read = (accountId: string): OrganizeFile => {
    let f = files.get(accountId)
    if (f) return f
    let saved: unknown
    try {
      saved = JSON.parse(fs.readFileSync(d.file(accountId), 'utf8'))
    } catch {
      saved = undefined // none yet (or not readable: starts again, the old file is left as it is until a change)
    }
    f = migrate(saved)
    files.set(accountId, f)
    return f
  }
  const save = (accountId: string): void => {
    const f = read(accountId)
    // The oldest marks go first when there are too many (snoozes and pins are kept over categories).
    const keys = Object.keys(f.marks)
    if (keys.length > MAX_MARKS) for (const k of keys.slice(0, keys.length - MAX_MARKS)) if (!f.marks[k].snoozeUntil && !f.marks[k].pinned) delete f.marks[k]
    try {
      fs.mkdirSync(path.dirname(d.file(accountId)), { recursive: true })
      writeFileAtomicSync(d.file(accountId), JSON.stringify(f))
    } catch (e) {
      d.log?.(`[mail] couldn't save the categories, pins and snoozes: ${(e as Error).message}`)
      throw new Error('Evani.App couldn’t save that on this computer.')
    }
  }
  const change = (accountId: string, keys: string[], fn: (m: OrganizeMark) => void): void => {
    const f = read(accountId)
    for (const k of [...new Set(keys)].slice(0, 5000)) {
      const m: OrganizeMark = { ...(f.marks[k] ?? {}) }
      fn(m)
      const clean = cleanMark(m)
      if (clean) f.marks[k] = clean
      else delete f.marks[k]
    }
    save(accountId)
  }
  return {
    categories: (accountId: string): MailCategory[] => read(accountId).categories.map((c) => ({ ...c })),
    setCategories(accountId: string, list: unknown[]): MailCategory[] {
      const f = read(accountId)
      const out: MailCategory[] = []
      const seen = new Set<string>()
      for (const c of (Array.isArray(list) ? list : []).slice(0, MAX_CATEGORIES)) {
        const clean = cleanCategory(c, `cat-${now().toString(36)}-${out.length}`)
        if (clean && !seen.has(clean.id)) {
          seen.add(clean.id)
          out.push(clean)
        }
      }
      // A category taken away comes off the emails that had it.
      const kept = new Set(out.map((c) => c.id))
      for (const [k, m] of Object.entries(f.marks)) {
        if (!m.cats) continue
        const cats = m.cats.filter((c) => kept.has(c))
        const next = cleanMark({ ...m, cats })
        if (next) f.marks[k] = next
        else delete f.marks[k]
      }
      f.categories = out
      save(accountId)
      return out.map((c) => ({ ...c }))
    },
    marks: (accountId: string): Record<string, OrganizeMark> => read(accountId).marks,
    // Category on (or off) for these emails. A category id that isn't in the list is refused.
    setCategory(accountId: string, keys: string[], category: string, on: boolean): void {
      if (!read(accountId).categories.some((c) => c.id === category)) throw new Error('That category isn’t there any more.')
      change(accountId, keys, (m) => {
        const cats = new Set(m.cats ?? [])
        if (on) cats.add(category)
        else cats.delete(category)
        m.cats = [...cats]
      })
    },
    clearCategories(accountId: string, keys: string[]): void {
      change(accountId, keys, (m) => delete m.cats)
    },
    setPinned(accountId: string, keys: string[], pinned: boolean): void {
      const at = now()
      change(accountId, keys, (m) => {
        if (pinned) m.pinned = at
        else delete m.pinned
      })
    },
    // until: when it comes back (a time in the future), or 0 to bring it back now.
    snooze(accountId: string, keys: string[], until: number): void {
      if (until && until <= now()) throw new Error('Pick a time that hasn’t passed yet.')
      if (until > now() + 400 * 24 * 3600_000) throw new Error('Snooze is for up to a year.')
      change(accountId, keys, (m) => {
        if (until) m.snoozeUntil = until
        else delete m.snoozeUntil
      })
    },
    // Snoozes whose time has come (taken off; the caller marks those emails unread).
    endSnoozes(accountId: string, keys: string[]): void {
      const t = now()
      const due = keys.filter((k) => (read(accountId).marks[k]?.snoozeUntil ?? Infinity) <= t)
      if (due.length) change(accountId, due, (m) => delete m.snoozeUntil)
    },
    // The next snooze to end, of all of them (for the timer that brings mail back while the tab is open).
    nextSnooze(accountId: string): number | undefined {
      let next: number | undefined
      for (const m of Object.values(read(accountId).marks)) if (m.snoozeUntil && (next === undefined || m.snoozeUntil < next)) next = m.snoozeUntil
      return next
    },
    signature: (accountId: string) => {
      const s = read(accountId).signature
      return s ? { ...s } : { html: '', onNew: true, onReply: true }
    },
    setSignature(accountId: string, s: { html?: unknown; onNew?: unknown; onReply?: unknown }): { html: string; onNew: boolean; onReply: boolean } {
      const f = read(accountId)
      const html = String(s?.html ?? '').slice(0, MAX_SIGNATURE)
      f.signature = { html, onNew: s?.onNew !== false, onReply: s?.onReply !== false }
      save(accountId)
      return { ...f.signature }
    },
    // Marks moved with an email whose key changed (a draft saved again has a new place).
    rename(accountId: string, from: string, to: string): void {
      const f = read(accountId)
      if (!f.marks[from] || from === to) return
      f.marks[to] = f.marks[from]
      delete f.marks[from]
      save(accountId)
    },
    forget(accountId: string): void {
      files.delete(accountId)
    }
  }
}

export type OrganizeStore = ReturnType<typeof createOrganizeStore>
