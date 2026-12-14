// Reading imported mail (MailPanel.tsx shows this instead of the live list and
// reading pane while an "Archive (imported)" folder is picked): its own search
// over the local archive, pages of 50, and the email in the same sandboxed
// frame as live mail. Read only: nothing here touches the mailbox on the server.

import { useEffect, useRef, useState } from 'react'
import { api, errorText } from '../util'
import { displayName, formatAddressList, type MailAccountView } from '../../../shared/mail'
import { ARCHIVE_TREE_NAME, type ArchiveListItem, type ArchiveMessageView } from '../../../shared/mailArchive'
import Dictate from './Dictate'

const sizeText = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)

function dateText(ms: number): string {
  if (!ms) return ''
  const d = new Date(ms)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  if (d.getFullYear() === now.getFullYear()) return d.toLocaleDateString([], { day: 'numeric', month: 'short' })
  return d.toLocaleDateString([], {
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  })
}

const fullDate = (ms: number): string =>
  ms
    ? new Date(ms).toLocaleString([], {
        dateStyle: 'medium',
        timeStyle: 'short'
      })
    : ''

interface Props {
  projectId: string
  account: MailAccountView
  folder: string // '' for all of the archive
  onClose: () => void
}

export default function MailArchiveView({ projectId, account, folder, onClose }: Props) {
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  const [items, setItems] = useState<ArchiveListItem[]>([])
  const [total, setTotal] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(false)
  const [listError, setListError] = useState('')
  const [selected, setSelected] = useState<number | null>(null)
  const [message, setMessage] = useState<ArchiveMessageView | null>(null)
  const [msgError, setMsgError] = useState('')
  const [note, setNote] = useState('')
  const listReq = useRef(0)
  const msgReq = useRef(0)
  const listBox = useRef<HTMLDivElement>(null)

  const folderName = folder ? folder.split('/').pop() || folder : ARCHIVE_TREE_NAME

  const load = async (offset: number) => {
    const req = ++listReq.current
    setLoading(true)
    setListError('')
    try {
      const page = await api.mailArchiveList(projectId, account.id, folder, query, offset)
      if (req !== listReq.current) return
      setItems((had) => (offset ? [...had, ...page.items] : page.items))
      setTotal(page.total)
      setHasMore(page.hasMore)
    } catch (e) {
      if (req === listReq.current) setListError(errorText(e))
    } finally {
      if (req === listReq.current) setLoading(false)
    }
  }

  const closeMessage = () => {
    msgReq.current++
    setSelected(null)
    setMessage(null)
    setMsgError('')
  }

  useEffect(() => {
    closeMessage()
    setItems([])
    setTotal(0)
    setHasMore(false)
    if (listBox.current) listBox.current.scrollTop = 0
    void load(0)
  }, [projectId, account.id, folder, query])

  // A new folder: a fresh search box.
  useEffect(() => {
    setSearch('')
    setQuery('')
    setNote('')
  }, [account.id, folder])

  const open = async (id: number) => {
    const req = ++msgReq.current
    setSelected(id)
    setMessage(null)
    setMsgError('')
    try {
      const m = await api.mailArchiveMessage(projectId, account.id, id)
      if (req === msgReq.current) setMessage(m)
    } catch (e) {
      if (req === msgReq.current) setMsgError(errorText(e))
    }
  }

  const save = async (attachmentId: string, name: string) => {
    if (!message) return
    try {
      const where = await api.mailArchiveSaveAttachment(projectId, account.id, message.id, attachmentId)
      if (where) setNote(`Saved ${name}.`)
    } catch (e) {
      setNote(errorText(e))
    }
  }

  const openCls = selected !== null ? ' is-open' : ''
  const multiFolder = !folder || !!query

  return (
    <>
      <section className={`mail-list-pane mail-archive-list${openCls}`} data-test="mail-archive-list-pane">
        <div className="mail-toolbar">
          <form
            className="mail-search"
            onSubmit={(e) => {
              e.preventDefault()
              setQuery(search.trim())
            }}
          >
            <Dictate>
              <input
                value={search}
                placeholder={`Search ${folder ? folderName : 'the archive'}`}
                aria-label="Search imported mail"
                data-test="mail-archive-search"
                onChange={(e) => {
                  setSearch(e.target.value)
                  if (!e.target.value && query) setQuery('')
                }}
              />
            </Dictate>
          </form>
          <button className="text-button" title="Back to the mail on the server" onClick={onClose} data-test="mail-archive-close">
            Live mail
          </button>
        </div>
        <div className="mail-list-head">
          <span className="mail-archive-tag" title="Kept on this computer">
            Imported
          </span>
          <strong className="ellipsis" title={folder || ARCHIVE_TREE_NAME}>
            {query ? `Search: “${query}”` : folderName}
          </strong>
          <span className="muted small" data-test="mail-archive-count">
            {loading && !items.length ? '' : query ? `${total.toLocaleString('en-GB')} found` : `${total.toLocaleString('en-GB')} ${total === 1 ? 'email' : 'emails'}`}
          </span>
        </div>
        {listError && <div className="error-line">{listError}</div>}
        {note && (
          <div className="mail-note">
            <span>{note}</span>
            <button className="icon-button small" title="Hide" onClick={() => setNote('')}>
              ×
            </button>
          </div>
        )}
        <div className="mail-list" ref={listBox} data-test="mail-archive-list">
          {items.map((m) => (
            <div key={m.id} className={`mail-row${m.seen ? '' : ' unread'}${m.id === selected ? ' selected' : ''}`} onClick={() => void open(m.id)} data-test="mail-archive-row">
              <div className="mail-row-top">
                <span className="mail-from ellipsis">{m.from.map(displayName).join(', ') || '(unknown)'}</span>
                {m.focusBox === 'other' && (
                  <span className="mail-other-tag" title={`In Other: ${m.focusReason ?? ''}`} data-test="mail-other-tag">
                    Other
                  </span>
                )}
                {m.hasAttachments && (
                  <span className="mail-clip" title="Has attachments" aria-label="Has attachments">
                    📎
                  </span>
                )}
                <span className="mail-date">{dateText(m.date)}</span>
              </div>
              <div className="mail-subject ellipsis">{m.subject || '(no subject)'}</div>
              {(m.snippet || multiFolder) && (
                <div className="mail-archive-snippet muted small ellipsis">
                  {multiFolder && m.folders.length > 0 && <span className="mail-archive-where">{m.folders.join(', ')}</span>}
                  {m.snippet}
                </div>
              )}
            </div>
          ))}
          {loading && <div className="muted small mail-list-more">{items.length ? 'Loading the next 50…' : 'Loading…'}</div>}
          {!loading && hasMore && (
            <button className="text-button mail-list-more" onClick={() => void load(items.length)} data-test="mail-archive-more">
              Load the next 50
            </button>
          )}
          {!loading && !items.length && !listError && (
            <p className="muted padded">{query ? 'Nothing in the archive matches that search.' : 'Nothing imported in this folder yet.'}</p>
          )}
        </div>
      </section>

      <section className={`mail-read-pane mail-archive-read${openCls}`} data-test="mail-archive-read-pane">
        {selected === null ? (
          <div className="mail-read-empty muted">
            <span aria-hidden="true">🗄</span>
            <p>Pick an imported email to read it.</p>
          </div>
        ) : msgError ? (
          <div className="padded">
            <div className="error-line">{msgError}</div>
            <button onClick={closeMessage}>Back</button>
          </div>
        ) : !message ? (
          <p className="muted padded">Opening…</p>
        ) : (
          <div className="mail-message" data-test="mail-archive-message">
            <div className="mail-actions">
              <button className="icon-button mail-back" title="Back to the list" onClick={closeMessage}>
                ←
              </button>
              <span className="muted small ellipsis">
                Imported copy
                {message.folders.length ? ` · ${message.folders.join(', ')}` : ''}
                {message.labels.length ? ` · ${message.labels.join(', ')}` : ''}
              </span>
            </div>
            <div className="mail-headers">
              <h2 className="mail-title">{message.subject || '(no subject)'}</h2>
              <div className="mail-meta">
                <span>
                  <strong>{message.from.map(displayName).join(', ') || '(unknown)'}</strong>{' '}
                  <span className="muted small">{message.from.map((a) => `<${a.address}>`).join(' ')}</span>
                </span>
                <span className="muted small mail-meta-date">{fullDate(message.date)}</span>
              </div>
              <div className="muted small ellipsis" title={formatAddressList([...message.to, ...message.cc])}>
                To {formatAddressList(message.to) || '(nobody)'}
                {message.cc.length > 0 && <> · Cc {formatAddressList(message.cc)}</>}
              </div>
            </div>
            {!!message.trackersRemoved && (
              <div className="mail-images-note">
                <span>
                  {message.trackersRemoved === 1 ? '1 tracking picture was' : `${message.trackersRemoved} tracking pictures were`} taken out, so the sender can’t tell you opened
                  this.
                </span>
              </div>
            )}
            <iframe className="mail-frame" title="Imported email" sandbox="" srcDoc={message.html} referrerPolicy="no-referrer" data-test="mail-archive-frame" />
            {message.attachments.length > 0 && (
              <div className="mail-attachments">
                {message.attachments.map((a) => (
                  <button key={a.id} className="mail-file" title={`Save ${a.name}`} onClick={() => void save(a.id, a.name)}>
                    <span aria-hidden="true">📎</span>
                    <span className="ellipsis">{a.name}</span>
                    <span className="muted small">{sizeText(a.size)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </section>
    </>
  )
}
