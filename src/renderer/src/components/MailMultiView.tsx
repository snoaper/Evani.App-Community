// Evani.Mail: a list made from several places, with its own reading pane (MailPanel.tsx shows it in
// place of the usual list):
//   - the unified Inbox ("All inboxes"): every account's Inbox in this Mail tab, newest first;
//   - a search of every folder of one account (All folders in the search filters).
// Each row says where it is (account, folder, the folder's edition: src/shared/mailIdentity.ts), and
// everything done to it goes to that place, as it would from its own folder. The email shows in the
// same locked frame as everywhere else (no scripts; pictures only through the app's proxy), and its
// attachments get the same virus check before they open. Reply, Reply all and Forward open the email
// in its own folder to answer it there (MailPanel's composer).

import { useEffect, useRef, useState } from 'react'
import { api, errorText } from '../util'
import {
  displayName,
  emailCount,
  formatAddressList,
  needsConfirm,
  placeKey,
  type MailAccountView,
  type MailComposeMode,
  type MailListItem,
  type MailMessageView,
  type MailMultiPage
} from '../../../shared/mail'
import { isPendingAnswer } from '../../../shared/mailOutbox'
import { isMailGone, MAIL_GONE_LINE } from '../../../shared/mailOpen'
import { isMailRebuilt } from '../../../shared/mailIdentity'
import { isBlocked, type ScanResult } from '../../../shared/mailScan'
import { filterSummary, type MailSearchFilter } from '../../../shared/mailFilter'
import { foldConversations, type FoldedRow } from '../../../shared/mailThreads'
import { pinnedFirst, snoozeChoices, snoozeLabel, type MailCategory } from '../../../shared/mailOrganize'
import { LAYOUT_LIMITS, type MailLayout } from '../../../shared/mailLayout'
import { CategoryChips, MailSplit } from './MailParts'

type Mode = { kind: 'unified' } | { kind: 'search'; accountId: string; query: string; filter: MailSearchFilter }

interface Props {
  projectId: string
  accounts: MailAccountView[]
  mode: Mode
  layout: MailLayout
  categories: Record<string, MailCategory[]>
  canSend: (accountId: string) => boolean
  onLayout: (patch: Partial<MailLayout>) => void
  onClose: () => void
  onOpenFolder: (accountId: string, folder: string, uid?: number) => void
  onReply: (accountId: string, folder: string, uid: number, mode: MailComposeMode) => void
  onLoadCategories: (accountId: string) => void
}

const keyOf = (i: MailListItem): string => placeKey(i.accountId ?? '', i.folder ?? '', i.uid)

const dateText = (ms: number): string => {
  if (!ms) return ''
  const d = new Date(ms)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', ...(d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) })
}
const sizeText = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)

export default function MailMultiView({ projectId: pid, accounts, mode, layout, categories, canSend, onLayout, onClose, onOpenFolder, onReply, onLoadCategories }: Props) {
  const [items, setItems] = useState<MailListItem[]>([])
  const [next, setNext] = useState<Record<string, number>>({})
  const [hasMore, setHasMore] = useState(false)
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [problems, setProblems] = useState<string[]>([])
  const [convs, setConvs] = useState<Record<string, string>>({})
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [checked, setChecked] = useState<Set<string>>(() => new Set())
  const [selected, setSelected] = useState<string | null>(null)
  const [message, setMessage] = useState<MailMessageView | null>(null)
  const [msgLoading, setMsgLoading] = useState(false)
  const [msgError, setMsgError] = useState('')
  const [scans, setScans] = useState<Record<string, ScanResult>>({})
  const [note, setNote] = useState('')
  const [error, setError] = useState('')
  const [menu, setMenu] = useState<{ kind: 'cats' | 'snooze'; keys: string[]; x: number; y: number } | null>(null)
  const menuBox = useRef<HTMLDivElement>(null)
  const req = useRef(0)
  const msgReq = useRef(0)
  const offset = useRef(0)

  const accountOf = (id: string | undefined) => accounts.find((a) => a.id === id)
  const title = mode.kind === 'unified' ? 'All inboxes' : `Search all folders: ${filterSummary({ ...mode.filter, words: mode.query || undefined, scope: undefined })}`
  const many = new Set(items.map((i) => i.accountId)).size > 1 || mode.kind === 'unified'

  const load = async (start: boolean) => {
    const n = ++req.current
    setLoading(true)
    setError('')
    try {
      let page: MailMultiPage
      if (mode.kind === 'unified') page = await api.mailListUnified(pid, start ? null : next)
      else {
        if (start) offset.current = 0
        page = await api.mailSearchAll(pid, mode.accountId, mode.query, mode.filter, offset.current)
        offset.current += 50
      }
      if (n !== req.current) return
      setItems((prev) => {
        if (start) return page.items
        const have = new Set(prev.map(keyOf))
        return [...prev, ...page.items.filter((i) => !have.has(keyOf(i)))].sort((a, b) => b.date - a.date)
      })
      setConvs(page.convs ?? {})
      setNext(page.next)
      setHasMore(page.hasMore)
      setTotal(page.total)
      setProblems(page.problems)
      for (const id of new Set(page.items.map((i) => i.accountId ?? ''))) if (id) onLoadCategories(id)
    } catch (e) {
      if (n === req.current) setError(errorText(e))
    } finally {
      if (n === req.current) setLoading(false)
    }
  }
  useEffect(() => {
    void load(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Menus close on a click elsewhere or Esc.
  useEffect(() => {
    if (!menu) return
    const down = (e: MouseEvent) => !menuBox.current?.contains(e.target as Node) && setMenu(null)
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(null)
    window.addEventListener('mousedown', down)
    window.addEventListener('keydown', key, true)
    return () => {
      window.removeEventListener('mousedown', down)
      window.removeEventListener('keydown', key, true)
    }
  }, [menu])

  const row = (k: string) => items.find((i) => keyOf(i) === k)
  const open = async (k: string, withImages = false) => {
    const it = row(k)
    if (!it?.accountId || !it.folder) return
    const n = ++msgReq.current
    setSelected(k)
    setMsgError('')
    setMsgLoading(true)
    if (!withImages) setMessage(null)
    try {
      const m = await api.mailMessage(pid, it.accountId, it.folder, it.uid, withImages, it.edition)
      if (n !== msgReq.current) return
      if (isMailGone(m) || isMailRebuilt(m)) {
        setItems((list) => list.filter((i) => keyOf(i) !== k))
        setSelected(null)
        setNote(isMailGone(m) ? MAIL_GONE_LINE : 'That folder changed on the mail server. The list was read again.')
        if (isMailRebuilt(m)) void load(true)
        return
      }
      setMessage(m)
      setItems((list) => list.map((i) => (keyOf(i) === k ? { ...i, seen: true } : i)))
    } catch (e) {
      if (n === msgReq.current) setMsgError(errorText(e))
    } finally {
      if (n === msgReq.current) setMsgLoading(false)
    }
  }
  const close = () => {
    msgReq.current++
    setSelected(null)
    setMessage(null)
    setMsgError('')
  }

  // Each place's rows: one call per account and folder, with that folder's edition.
  const byPlace = (keys: string[]) => {
    const out = new Map<string, { accountId: string; folder: string; edition?: number; rows: MailListItem[] }>()
    for (const k of keys) {
      const it = row(k)
      if (!it?.accountId || !it.folder) continue
      const p = `${it.accountId}\0${it.folder}`
      if (!out.has(p)) out.set(p, { accountId: it.accountId, folder: it.folder, edition: it.edition, rows: [] })
      out.get(p)!.rows.push(it)
    }
    return [...out.values()]
  }
  const run = async (fn: () => Promise<void>) => {
    setError('')
    setMenu(null)
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    }
  }
  const targets = (): string[] => (checked.size ? items.filter((i) => checked.has(keyOf(i))).map(keyOf) : selected ? [selected] : [])

  // Archive or delete (to Trash): the rows leave at once; one that would be deleted for good is left to its folder.
  const leave = (keys: string[], how: 'archive' | 'trash') =>
    run(async () => {
      const gone: string[] = []
      let kept = 0
      for (const g of byPlace(keys)) {
        const uids = g.rows.map((r) => r.uid)
        const r = how === 'archive' ? await api.mailArchive(pid, g.accountId, g.folder, uids, g.edition) : await api.mailTrash(pid, g.accountId, g.folder, uids, false, g.edition)
        if (!isPendingAnswer(r) && needsConfirm(r)) {
          kept += uids.length
          continue
        }
        gone.push(...g.rows.map(keyOf))
      }
      const out = new Set(gone)
      setItems((list) => list.filter((i) => !out.has(keyOf(i))))
      setChecked(new Set())
      if (selected && out.has(selected)) close()
      const did = `${how === 'archive' ? 'Archived' : 'Moved'} ${gone.length === 1 ? 'it' : emailCount(gone.length)}${how === 'trash' ? ' to Trash' : ''}.`
      setNote(kept ? `${gone.length ? `${did} ` : ''}${kept === 1 ? 'One is' : `${kept} are`} in Trash already: open its folder to delete it for good.` : did)
    })

  const mark = (keys: string[], change: { seen?: boolean; flagged?: boolean }) =>
    run(async () => {
      for (const g of byPlace(keys)) {
        const uids = g.rows.map((r) => r.uid)
        if (change.seen !== undefined) await api.mailSetSeen(pid, g.accountId, g.folder, uids, change.seen, g.edition)
        if (change.flagged !== undefined) await api.mailSetFlagged(pid, g.accountId, g.folder, uids, change.flagged, g.edition)
      }
      const set = new Set(keys)
      setItems((list) => list.map((i) => (set.has(keyOf(i)) ? { ...i, ...change } : i)))
    })

  const refs = (rows: MailListItem[]) => rows.map((r) => ({ uid: r.uid, ...(r.messageId ? { messageId: r.messageId } : {}) }))
  const categorize = (keys: string[], cat: string | null, on: boolean) =>
    run(async () => {
      for (const g of byPlace(keys)) await api.mailCategorize(pid, g.accountId, g.folder, refs(g.rows), cat, on)
      const set = new Set(keys)
      setItems((list) =>
        list.map((i) => (set.has(keyOf(i)) ? { ...i, cats: cat === null ? [] : on ? [...new Set([...(i.cats ?? []), cat])] : (i.cats ?? []).filter((c) => c !== cat) } : i))
      )
    })
  const pin = (keys: string[], pinned: boolean) =>
    run(async () => {
      for (const g of byPlace(keys)) await api.mailPinTop(pid, g.accountId, g.folder, refs(g.rows), pinned)
      const set = new Set(keys)
      const at = Date.now()
      setItems((list) => list.map((i) => (set.has(keyOf(i)) ? { ...i, pinned: pinned ? at : undefined } : i)))
    })
  const snooze = (keys: string[], until: number) =>
    run(async () => {
      for (const g of byPlace(keys)) await api.mailSnooze(pid, g.accountId, g.folder, refs(g.rows), until)
      const set = new Set(keys)
      if (until) {
        setItems((list) => list.filter((i) => !set.has(keyOf(i))))
        if (selected && set.has(selected)) close()
        setNote(`Snoozed ${keys.length === 1 ? 'it' : emailCount(keys.length)} until ${snoozeLabel(until, Date.now())}.`)
      } else setItems((list) => list.map((i) => (set.has(keyOf(i)) ? { ...i, snoozedUntil: undefined } : i)))
    })

  // The open email's attachments: checked for viruses as it opens (the badge), as in its own folder.
  const openRow = selected ? row(selected) : undefined
  useEffect(() => {
    setScans({})
    if (!message || !openRow?.accountId || !openRow.folder || !message.attachments.length) return
    let live = true
    for (const a of message.attachments)
      api
        .mailScanAttachment(pid, openRow.accountId, openRow.folder, message.uid, a.id)
        .then((r) => live && setScans((s) => ({ ...s, [a.id]: r })))
        .catch(() => live && setScans((s) => ({ ...s, [a.id]: { status: 'unavailable', method: 'none', label: 'Couldn’t scan', detail: 'The check could not run, so this file is not known to be safe.' } })))
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [message?.uid, selected])

  // Rows as shown: conversations folded, pinned ones first.
  const folded: FoldedRow<MailListItem>[] = layout.conversations
    ? foldConversations(items, keyOf, (i) => convs[keyOf(i)], expanded)
    : items.map((i) => ({ item: i, conv: '', size: 1, depth: 0 as const, head: true, members: [i] }))
  const blocks: FoldedRow<MailListItem>[][] = []
  for (const r of folded) {
    if (r.head || !blocks.length) blocks.push([r])
    else blocks[blocks.length - 1].push(r)
  }
  const shown = pinnedFirst(blocks, (b) => Math.max(0, ...b[0].members.map((m) => m.pinned ?? 0)) || undefined).flat()
  const membersOf = (r: FoldedRow<MailListItem>) => (r.head && r.size > 1 && !expanded.has(r.conv) ? r.members : [r.item])
  const menuAt = (kind: 'cats' | 'snooze', keys: string[], el: HTMLElement) => {
    const r = el.getBoundingClientRect()
    setMenu({ kind, keys, x: Math.max(8, Math.min(r.left, window.innerWidth - 260)), y: Math.min(r.bottom + 2, window.innerHeight - 260) })
  }
  const ticked = checked.size
  const openAccount = accountOf(openRow?.accountId)

  return (
    <div className={`mail-main mail-multi${selected ? ' reading' : ''}`} data-test="mail-multi" data-kind={mode.kind}>
      <section className="mail-list-pane">
        <div className="mail-list-head">
          <button className="icon-button" title="Back to the folder" aria-label="Back to the folder" data-test="mail-multi-back" onClick={onClose}>
            ←
          </button>
          <strong className="ellipsis" title={title} data-test="mail-multi-title">
            {title}
          </strong>
          <span className="muted small" data-test="mail-multi-count">
            {loading && !items.length ? '' : `${total} ${total === 1 ? 'email' : 'emails'}`}
          </span>
          <span className="spacer" />
          <button className="text-button" disabled={loading} data-test="mail-multi-refresh" onClick={() => void load(true)}>
            Refresh
          </button>
        </div>
        {ticked > 0 && (
          <div className="mail-list-head selecting" data-test="mail-multi-selbar">
            <strong className="ellipsis">{ticked} selected</strong>
            <span className="spacer" />
            <button className="mail-act" onClick={() => void leave(targets(), 'archive')} data-test="mail-multi-archive">
              Archive
            </button>
            <button className="mail-act" onClick={() => void leave(targets(), 'trash')} data-test="mail-multi-delete">
              Delete
            </button>
            <button className="mail-act" onClick={() => void mark(targets(), { seen: true })}>
              Read
            </button>
            <button className="mail-act" onClick={() => void mark(targets(), { seen: false })}>
              Unread
            </button>
            <button className="mail-act" onClick={() => void mark(targets(), { flagged: !items.filter((i) => checked.has(keyOf(i))).every((i) => i.flagged) })}>
              Flag
            </button>
            <button className="mail-act" onMouseDown={(e) => e.stopPropagation()} onClick={(e) => menuAt('cats', targets(), e.currentTarget)}>
              Categorize ▾
            </button>
            <button className="mail-act" onMouseDown={(e) => e.stopPropagation()} onClick={(e) => menuAt('snooze', targets(), e.currentTarget)}>
              Snooze ▾
            </button>
            <button className="text-button" onClick={() => setChecked(new Set())}>
              Clear
            </button>
          </div>
        )}
        {problems.length > 0 && <div className="mail-sync-line problem ellipsis" title={problems.join('\n')}>{`Couldn’t read: ${problems.join('; ')}`}</div>}
        {error && <div className="error-line">{error}</div>}
        {note && (
          <div className="mail-note" data-test="mail-multi-note">
            <span>{note}</span>
            <button className="icon-button small" title="Hide" onClick={() => setNote('')}>
              ×
            </button>
          </div>
        )}
        <div className="mail-list" data-test="mail-multi-list">
          {shown.map((r) => {
            const m = r.item
            const k = keyOf(m)
            const all = membersOf(r)
            const isConv = r.head && r.size > 1
            const isOpen = isConv && expanded.has(r.conv)
            const acc = accountOf(m.accountId)
            const cats = categories[m.accountId ?? '']
            const allTicked = all.every((x) => checked.has(keyOf(x)))
            const toggle = () =>
              setChecked((c) => {
                const n = new Set(c)
                for (const x of all) if (allTicked) n.delete(keyOf(x))
                else n.add(keyOf(x))
                return n
              })
            return (
              <div
                key={k}
                className={`mail-row${all.some((x) => !x.seen) ? ' unread' : ''}${all.some((x) => keyOf(x) === selected) ? ' selected' : ''}${allTicked ? ' ticked' : ''}${r.depth ? ' in-conv' : ''}`}
                onClick={(e) => (e.ctrlKey || e.metaKey || e.shiftKey ? toggle() : void open(k))}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return
                  if (e.key === 'Enter') void open(k)
                  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault()
                    const el = (e.key === 'ArrowDown' ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling) as HTMLElement | null
                    if (el?.classList.contains('mail-row')) el.focus()
                  } else if (e.key === 'Delete') void leave(targets().length ? targets() : [k], 'trash')
                }}
                tabIndex={0}
                data-test="mail-multi-row"
                data-key={k}
                data-account={m.accountId}
                data-folder={m.folder}
              >
                <input
                  type="checkbox"
                  className="mail-check"
                  checked={allTicked}
                  aria-label={`Tick ${m.subject || 'this email'}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    toggle()
                  }}
                  onChange={() => {}}
                />
                {isConv ? (
                  <button
                    type="button"
                    className={`mail-conv-toggle${isOpen ? ' open' : ''}`}
                    aria-label={isOpen ? 'Close the conversation' : `Show all ${r.size} emails`}
                    onClick={(e) => {
                      e.stopPropagation()
                      setExpanded((s) => {
                        const n = new Set(s)
                        if (n.has(r.conv)) n.delete(r.conv)
                        else n.add(r.conv)
                        return n
                      })
                    }}
                  >
                    ›
                  </button>
                ) : (
                  layout.conversations && <span className="mail-conv-space" aria-hidden="true" />
                )}
                <div className="mail-row-main">
                  <div className="mail-row-top">
                    <span className="mail-from ellipsis">{m.from.map(displayName).join(', ') || '(unknown)'}</span>
                    {isConv && <span className="mail-conv-count">{r.size}</span>}
                    {layout.density === 'compact' && <span className="mail-subject mail-subject-inline ellipsis">{m.subject || '(no subject)'}</span>}
                    {all.some((x) => x.pinned) && <span className="mail-pin-mark" title="Pinned to the top">📌</span>}
                    {all.some((x) => x.flagged) && <span className="mail-flag" title="Flagged">⚑</span>}
                    {all.some((x) => x.hasAttachments) && <span className="mail-clip" title="Has attachments">📎</span>}
                    <span className="mail-date">{dateText(m.date)}</span>
                  </div>
                  {layout.density !== 'compact' && (
                    <div className="mail-subject-line">
                      <span className="mail-subject ellipsis">{m.subject || '(no subject)'}</span>
                      <CategoryChips ids={[...new Set(all.flatMap((x) => x.cats ?? []))]} categories={cats} max={2} />
                    </div>
                  )}
                  {(many || mode.kind === 'search') && (
                    <div className="mail-row-place muted small ellipsis" data-test="mail-row-place">
                      {mode.kind === 'unified' ? acc?.name || acc?.address : m.folder}
                    </div>
                  )}
                </div>
              </div>
            )
          })}
          {loading && <div className="muted small mail-list-more">{items.length ? 'Loading more…' : 'Loading…'}</div>}
          {!loading && hasMore && (
            <button className="text-button mail-list-more" onClick={() => void load(false)}>
              Load more
            </button>
          )}
          {!loading && !items.length && !error && <p className="muted padded">{mode.kind === 'unified' ? 'No email in your inboxes.' : 'Nothing matches that search.'}</p>}
        </div>
      </section>
      {layout.readingPane !== 'off' && (
        <MailSplit
          dir={layout.readingPane === 'bottom' ? 'row' : 'col'}
          value={layout.readingPane === 'bottom' ? layout.listHeight : layout.listWidth}
          min={layout.readingPane === 'bottom' ? LAYOUT_LIMITS.listHeight[0] : LAYOUT_LIMITS.listWidth[0]}
          max={layout.readingPane === 'bottom' ? LAYOUT_LIMITS.listHeight[1] : LAYOUT_LIMITS.listWidth[1]}
          onChange={(v) => onLayout(layout.readingPane === 'bottom' ? { listHeight: v } : { listWidth: v })}
          label={layout.readingPane === 'bottom' ? 'Message list height' : 'Message list width'}
          test="mail-split-list"
        />
      )}
      <section className="mail-read-pane">
        {!selected ? (
          <div className="mail-read-empty muted">
            <span aria-hidden="true">✉</span>
            <p>Pick an email to read it.</p>
          </div>
        ) : msgError ? (
          <div className="padded mail-open-problem">
            <div className="error-line">{msgError}</div>
            <div className="mail-open-problem-actions">
              <button className="primary" onClick={() => void open(selected)}>
                Try again
              </button>
              <button onClick={close}>Back</button>
            </div>
          </div>
        ) : !message || !openRow ? (
          <p className="muted padded">Opening…</p>
        ) : (
          <div className="mail-message" data-test="mail-multi-message">
            <div className="mail-actions">
              <button className="icon-button mail-back" title="Back to the list" onClick={close}>
                ←
              </button>
              {openRow.accountId && canSend(openRow.accountId) && (
                <>
                  <button onClick={() => onReply(openRow.accountId!, openRow.folder!, openRow.uid, 'reply')} data-test="mail-multi-reply">
                    Reply
                  </button>
                  <button onClick={() => onReply(openRow.accountId!, openRow.folder!, openRow.uid, 'replyAll')}>Reply all</button>
                  <button onClick={() => onReply(openRow.accountId!, openRow.folder!, openRow.uid, 'forward')}>Forward</button>
                </>
              )}
              <button className="text-button" title="Open it in its own folder" data-test="mail-multi-show" onClick={() => onOpenFolder(openRow.accountId!, openRow.folder!, openRow.uid)}>
                Show in folder
              </button>
              <span className="spacer" />
              <button className="mail-act" onClick={() => void leave([selected], 'archive')}>
                Archive
              </button>
              <button className="mail-act" onClick={() => void leave([selected], 'trash')} data-test="mail-multi-delete-one">
                Delete
              </button>
              <button className={`mail-act${openRow.flagged ? ' on' : ''}`} onClick={() => void mark([selected], { flagged: !openRow.flagged })}>
                {openRow.flagged ? 'Flagged' : 'Flag'}
              </button>
              <button className="mail-act" onMouseDown={(e) => e.stopPropagation()} onClick={(e) => menuAt('cats', [selected], e.currentTarget)}>
                Categorize ▾
              </button>
              <button className={`mail-act${openRow.pinned ? ' on' : ''}`} onClick={() => void pin([selected], !openRow.pinned)}>
                {openRow.pinned ? 'Unpin' : 'Pin'}
              </button>
              <button className="mail-act" onMouseDown={(e) => e.stopPropagation()} onClick={(e) => menuAt('snooze', [selected], e.currentTarget)}>
                Snooze ▾
              </button>
              <button
                className="text-button"
                onClick={() => {
                  void mark([selected], { seen: false })
                  close()
                }}
              >
                Mark unread
              </button>
            </div>
            <div className="mail-headers">
              <h2 className="mail-title">{message.subject || '(no subject)'}</h2>
              <div className="mail-meta">
                <span>
                  <strong>{message.from.map(displayName).join(', ') || '(unknown)'}</strong> <span className="muted small">{message.from.map((a) => `<${a.address}>`).join(' ')}</span>
                </span>
                <span className="muted small mail-meta-date">{new Date(message.date).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</span>
              </div>
              <div className="muted small ellipsis" title={formatAddressList([...message.to, ...message.cc])}>
                To {formatAddressList(message.to) || '(nobody)'}
                {message.cc.length > 0 && <> · Cc {formatAddressList(message.cc)}</>}
                {openAccount && <> · in {openAccount.name || openAccount.address}, {openRow.folder}</>}
              </div>
              <CategoryChips ids={openRow.cats} categories={categories[openRow.accountId ?? '']} max={8} />
            </div>
            {message.scam && message.scam.level !== 'safe' && (
              <div className={`mail-scam-banner ${message.scam.level === 'likely scam' ? 'scam' : 'caution'}`} role="alert">
                <strong>{message.scam.level === 'likely scam' ? 'This looks like a scam' : 'Be careful with this email'}</strong>
                <ul>
                  {message.scam.reasons.slice(0, 8).map((r, i) => (
                    <li key={i}>{r}</li>
                  ))}
                </ul>
              </div>
            )}
            {message.blockedImages > 0 && !message.imagesLoaded && (
              <div className="mail-images-note">
                <span>{message.blockedImages === 1 ? '1 picture from the internet is' : `${message.blockedImages} pictures from the internet are`} blocked. They can tell the sender you opened this.</span>
                <button disabled={msgLoading} onClick={() => void open(selected, true)}>
                  {msgLoading ? 'Loading…' : 'Load images'}
                </button>
              </div>
            )}
            {/* The same locked frame as everywhere else: no scripts, no same-origin, no referrer. */}
            <iframe className="mail-frame" title="Email" sandbox="" srcDoc={message.html} referrerPolicy="no-referrer" data-test="mail-frame" />
            {message.attachments.length > 0 && (
              <div className="mail-attachments">
                {message.attachments.map((a) => {
                  const scan = scans[a.id]
                  const blocked = isBlocked(scan)
                  return (
                    <div key={a.id} className={`mail-file-box${blocked ? ' blocked' : ''}`}>
                      <span aria-hidden="true">📎</span>
                      <span className="ellipsis mail-file-name" title={a.name}>
                        {a.name}
                      </span>
                      <span className="muted small">{sizeText(a.size)}</span>
                      <span className={`mail-scan-badge ${scan ? scan.status : 'checking'}`} title={scan ? scan.detail : 'Checking this file for viruses…'}>
                        {scan ? scan.label : 'Checking…'}
                      </span>
                      <button
                        className="mail-file"
                        disabled={blocked}
                        onClick={() =>
                          void run(async () => {
                            const where = await api.mailSaveAttachment(pid, openRow.accountId!, openRow.folder!, message.uid, a.id)
                            if (where) setNote(`Saved to ${where}`)
                          })
                        }
                      >
                        Save
                      </button>
                      <button
                        className="mail-file"
                        disabled={blocked || !scan}
                        title="Open it in its own folder to open it (it asks first when it couldn’t be checked)"
                        onClick={() =>
                          void run(async () => {
                            const r = await api.mailOpenAttachment(pid, openRow.accountId!, openRow.folder!, message.uid, a.id, false)
                            if (r.needsConfirm) setNote(`${r.message ?? 'This file could not be checked.'} Use “Show in folder” to open it from there, where it asks you first.`)
                            else if (!r.opened && r.message) setError(r.message)
                            else if (r.opened) setNote('Opened.')
                          })
                        }
                      >
                        Open
                      </button>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </section>
      {menu && (
        <div className="context-menu mail-act-pop" role="menu" ref={menuBox} style={{ left: menu.x, top: menu.y }} data-test={menu.kind === 'cats' ? 'mail-cats-pop' : 'mail-snooze-pop'}>
          {menu.kind === 'cats' ? (
            (() => {
              const rows = menu.keys.map(row).filter((x): x is MailListItem => !!x)
              const accs = [...new Set(rows.map((r) => r.accountId ?? ''))]
              // Categories belong to an account: one account's emails at a time.
              if (accs.length !== 1) return <div className="context-menu-path">Pick emails of one account to categorize them.</div>
              return (
                <>
                  {(categories[accs[0]] ?? []).map((c) => {
                    const has = rows.every((r) => r.cats?.includes(c.id))
                    return (
                      <button key={c.id} role="menuitemcheckbox" aria-checked={has} className="mail-menu-cat" onClick={() => void categorize(menu.keys, c.id, !has)}>
                        <span className={`mail-cat-dot cat-${c.color}`} aria-hidden="true" />
                        <span className="ellipsis">{c.name}</span>
                        {has && <span className="mail-menu-key">✓</span>}
                      </button>
                    )
                  })}
                  <div className="context-menu-sep" />
                  <button role="menuitem" onClick={() => void categorize(menu.keys, null, false)}>
                    Clear categories
                  </button>
                </>
              )
            })()
          ) : (
            snoozeChoices(Date.now()).map((c) => (
              <button key={c.id} role="menuitem" onClick={() => void snooze(menu.keys, c.at)}>
                {c.label}
              </button>
            ))
          )}
        </div>
      )}
    </div>
  )
}
