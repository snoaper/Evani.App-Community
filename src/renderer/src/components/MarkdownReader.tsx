// A .md file an agent wrote, read in Evani.App as formatted text (opened from the
// "Open" button in ArtifactBar.tsx). The text comes from the main process, which has
// already checked the file. It is drawn as words only: code is coloured and diagrams
// and pictures are shown as pictures (RichBlocks.tsx), and nothing in it runs.
//
// Comments (docs/spec/doc-comments.md): select words and a small "Comment" button appears beside them;
// the comment box opens there (Enter adds it, Esc cancels). Comments stay highlighted in the text (the
// browser's own highlight layer, no wrapping of the text, so what React drew is never touched) and are
// listed in a slim list beside the text (under it in a narrow window). One button sends them all as ONE
// message to where the file was opened from: the helper it came from, or the main chat, queued so it never
// interrupts a running step. The message and the pinning of a comment to its words are in src/shared
// (docComments.ts, docAnchor.ts); the flow follows Plannotator (backnotprop/plannotator, Apache-2.0 or MIT).

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import Markdown, { type Options } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { selectorFor, shortenQuote, trimSelection } from '../../../shared/docAnchor'
import { buildCommentsMessage, countWords, headingPathAt, headingsOf, locateComments, type DocComment } from '../../../shared/docComments'
import { liftRawSvg } from '../../../shared/richBlocks'
import rehypeLines from '../../../shared/rehypeLines'
import { api, errorText } from '../util'
import { highlightsSupported, linesOfRange, offsetsOfRange, rangeAt, setHighlight } from '../docCommentsDom'
import BrowserLink from './BrowserLink'
import Dictate from './Dictate'
import { artifactUrlTransform, LocalArtifactPicture } from './LocalArtifact'
import { RichPre } from './RichBlocks'
import '../richblocks.css'
import '../docComments.css'

export type Reading = { name: string; text: string; clipped: boolean; path?: string }

// Where the file was opened from: its project, and the helper it came from (none: the main chat).
export type ReaderTarget = { projectId: string; agentId?: string }

// A code block carries its source lines on a wrapper that takes no room of its own.
const components = {
  img: LocalArtifactPicture,
  a: ({ href, children }: { href?: string; children?: ReactNode }) => <BrowserLink href={href}>{children}</BrowserLink>,
  pre: ({ node, children }: { node?: { position?: { start?: { line?: number }; end?: { line?: number } } }; children?: ReactNode }) => (
    <div className="dc-lines" data-line-start={node?.position?.start?.line} data-line-end={node?.position?.end?.line}>
      <RichPre>{children}</RichPre>
    </div>
  )
}
const REHYPE = [rehypeLines] as Options['rehypePlugins']
const REMARK = [remarkGfm]

interface Picked {
  start: number
  end: number
  lineStart?: number
  lineEnd?: number
  headingPath: string[]
}
interface Composer {
  editId?: string
  whole?: boolean
  picked?: Picked
  draft: string
}
const newId = (): string => `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
const COMPOSER_H = 190

export default function MarkdownReader({ reading, onClose, target }: { reading: Reading; onClose: () => void; target?: ReaderTarget }) {
  const canComment = !!target?.projectId
  const [text, setText] = useState(reading.text)
  useEffect(() => setText(reading.text), [reading.text])
  const shown = useMemo(() => liftRawSvg(text), [text])
  // Line numbers are the file's own; a raw <svg> lifted into a fence moves them, so then none are given.
  const linesKnown = shown === text
  const headings = useMemo(() => headingsOf(shown), [shown])

  const frame = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const [comments, setComments] = useState<DocComment[]>([])
  const commentsRef = useRef(comments)
  commentsRef.current = comments
  const [picked, setPicked] = useState<Picked | null>(null) // the selection the Comment button is for
  const [composer, setComposer] = useState<Composer | null>(null)
  const composerRef = useRef(composer)
  composerRef.current = composer
  const [asking, setAskingState] = useState(false) // "You have 2 comments not sent…"
  const askingRef = useRef(false)
  const setAsking = (on: boolean) => {
    askingRef.current = on
    setAskingState(on)
  }
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [sentNote, setSentNote] = useState('')
  const [who, setWho] = useState(target?.agentId ? 'the helper' : 'the main chat')
  const [, bump] = useState(0) // the page moved: draw the floating parts again
  const mouseDown = useRef(false)
  const places = useRef(new Map<string, Range>())

  // The helper's name, for "Sent 3 comments to …".
  useEffect(() => {
    if (!target?.agentId) return setWho('the main chat')
    let live = true
    void api
      .getActivity(target.projectId)
      .then((a) => {
        const run = a?.runs?.find((r) => r.id === target.agentId)
        if (live && run?.task) setWho(`the helper "${shortenQuote(run.task, 48)}"`)
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [target?.projectId, target?.agentId])

  // The file may change while the window is open (the helper is editing it): read it again now and then.
  const lastText = useRef(reading.text)
  lastText.current = text
  useEffect(() => {
    if (!target?.projectId || !reading.path) return
    let stop = false
    const timer = setInterval(() => {
      void api
        .artifactOpen(target.projectId, { path: reading.path, ...(target.agentId ? { worker: target.agentId } : {}) })
        .then((r) => {
          if (!stop && r.action === 'markdown' && r.text !== lastText.current) setText(r.text)
        })
        .catch(() => undefined)
    }, 4000)
    return () => {
      stop = true
      clearInterval(timer)
    }
  }, [target?.projectId, target?.agentId, reading.path])

  // ---- Highlights and finding each comment's words again ----

  const sync = useCallback(() => {
    const root = body.current
    if (!root) return
    const now = root.textContent ?? ''
    const located = locateComments(now, commentsRef.current)
    if (located.comments.some((c, i) => c !== commentsRef.current[i])) setComments(located.comments)
    places.current.clear()
    const ranges: Range[] = []
    for (const [id, w] of located.where) {
      const r = rangeAt(root, w.start, w.end)
      if (r) {
        places.current.set(id, r)
        ranges.push(r)
      }
    }
    setHighlight('doc-comments', ranges)
    const c = composerRef.current
    const r = c?.picked ? rangeAt(root, c.picked.start, c.picked.end) : null
    setHighlight('doc-comment-draft', r ? [r] : [])
  }, [])
  useLayoutEffect(sync, [sync, comments.length, shown, composer?.picked?.start, composer?.picked?.end, composer === null])
  useEffect(() => {
    const root = body.current
    if (!root) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const mo = new MutationObserver(() => {
      clearTimeout(timer)
      timer = setTimeout(sync, 120)
    })
    mo.observe(root, { childList: true, subtree: true, characterData: true })
    return () => {
      mo.disconnect()
      clearTimeout(timer)
    }
  }, [sync])
  useEffect(
    () => () => {
      setHighlight('doc-comments', [])
      setHighlight('doc-comment-draft', [])
      setHighlight('doc-comment-active', [])
    },
    []
  )

  // ---- Selecting ----

  const readSelection = useCallback(() => {
    if (composerRef.current || mouseDown.current) return
    const root = body.current
    const sel = window.getSelection()
    if (!root || !sel || sel.rangeCount === 0 || sel.isCollapsed) return setPicked(null)
    const offs = offsetsOfRange(root, sel.getRangeAt(0))
    const t = offs && trimSelection(root.textContent ?? '', offs.start, offs.end)
    const r = t && rangeAt(root, t.start, t.end)
    if (!t || !r) return setPicked(null)
    const found = linesOfRange(r)
    setPicked({ start: t.start, end: t.end, ...(linesKnown ? found : {}), headingPath: found.lineStart ? headingPathAt(headings, found.lineStart) : [] })
  }, [headings, linesKnown])
  useEffect(() => {
    if (!canComment) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const onChange = () => {
      clearTimeout(timer)
      timer = setTimeout(readSelection, 90)
    }
    const onUp = () => {
      if (!mouseDown.current) return
      mouseDown.current = false
      readSelection()
    }
    document.addEventListener('selectionchange', onChange)
    window.addEventListener('mouseup', onUp)
    return () => {
      document.removeEventListener('selectionchange', onChange)
      window.removeEventListener('mouseup', onUp)
      clearTimeout(timer)
    }
  }, [canComment, readSelection])
  // The floating parts follow the words when the text scrolls or the window changes size.
  useEffect(() => {
    const root = body.current
    const again = () => bump((n) => n + 1)
    root?.addEventListener('scroll', again, { passive: true })
    const ro = new ResizeObserver(again)
    if (frame.current) ro.observe(frame.current)
    return () => {
      root?.removeEventListener('scroll', again)
      ro.disconnect()
    }
  }, [])

  // Where a floating part goes: under the words (over them when there is no room), inside the frame.
  const place = (start: number, end: number, width: number, height: number): { top: number; left: number } | null => {
    const root = body.current
    const f = frame.current
    const r = root && f ? rangeAt(root, start, end) : null
    if (!root || !f || !r) return null
    const rects = r.getClientRects()
    const rect = rects.length ? rects[rects.length - 1] : r.getBoundingClientRect()
    const fr = f.getBoundingClientRect()
    const br = root.getBoundingClientRect()
    if (rect.bottom < br.top || rect.top > br.bottom) return null // scrolled out of view
    const left = Math.max(8, Math.min(rect.right - fr.left - width / 2, fr.width - width - 8))
    let top = rect.bottom - fr.top + 8
    if (top + height > fr.height - 8) top = Math.max(8, rect.top - fr.top - height - 8)
    return { top, left }
  }

  // ---- Comments ----

  const openComposer = (c: Composer) => {
    setSentNote('')
    setError('')
    setPicked(null)
    setComposer(c)
  }
  const startFromSelection = () => picked && openComposer({ picked, draft: '' })
  const startWhole = () => openComposer({ whole: true, draft: '' })
  const edit = (c: DocComment) => openComposer({ editId: c.id, whole: c.whole, draft: c.comment })
  const cancelComposer = () => {
    setComposer(null)
    window.getSelection()?.removeAllRanges()
  }

  // The list with the box's words added (or changed); what a Send or a close then looks at.
  const withDraft = (list: DocComment[], c: Composer | null): DocComment[] => {
    const words = c?.draft.trim()
    if (!c || !words) return list
    if (c.editId) return list.map((x) => (x.id === c.editId ? { ...x, comment: words } : x))
    const root = body.current
    if (c.whole) return [...list, { id: newId(), whole: true, exact: '', prefix: '', suffix: '', hint: 0, comment: words, headingPath: [] }]
    if (!c.picked || !root) return list
    const sel = selectorFor(root.textContent ?? '', c.picked.start, c.picked.end)
    return [...list, { id: newId(), ...sel, comment: words, lineStart: c.picked.lineStart, lineEnd: c.picked.lineEnd, headingPath: c.picked.headingPath }]
  }
  const saveComposer = () => {
    const c = composerRef.current
    if (!c?.draft.trim()) return
    setComments(withDraft(commentsRef.current, c))
    setComposer(null)
    window.getSelection()?.removeAllRanges()
  }
  const remove = (id: string) => setComments((list) => list.filter((c) => c.id !== id))
  const jump = (c: DocComment) => {
    const r = places.current.get(c.id)
    if (!r) return
    ;(r.startContainer.parentElement ?? body.current)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    setHighlight('doc-comment-active', [r])
    setTimeout(() => setHighlight('doc-comment-active', []), 1800)
  }

  // ---- Sending ----

  const unsent = comments.length + (composer && !composer.editId && composer.draft.trim() ? 1 : 0)
  const send = async (): Promise<boolean> => {
    if (!target || busy) return false
    const list = withDraft(commentsRef.current, composerRef.current)
    if (!list.length) return false
    setBusy(true)
    setError('')
    const message = buildCommentsMessage(reading.path || reading.name, list)
    let where = who
    try {
      let sent = false
      if (target.agentId) {
        try {
          await api.sendToThread(target.projectId, target.agentId, message, 'queue', [], true)
          sent = true
        } catch {
          // The helper can't take a message any more: the main chat gets it, and the note says so.
        }
      }
      if (!sent) {
        await api.sendChat(target.projectId, message, [], 'queue', true)
        where = target.agentId ? 'the main chat, because that helper has finished and can no longer take a message' : 'the main chat'
      }
      setComments([])
      setComposer(null)
      setPicked(null)
      setAsking(false)
      setSentNote(`Sent ${countWords(list.length)} to ${where}.`)
      return true
    } catch (e) {
      setError(errorText(e))
      return false
    } finally {
      setBusy(false)
    }
  }

  // ---- Closing ----

  const requestClose = () => {
    if (unsent > 0) setAsking(true)
    else onClose()
  }
  const closeRef = useRef(requestClose)
  closeRef.current = requestClose
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (composerRef.current) {
        e.preventDefault()
        cancelComposer()
      } else if (askingRef.current) setAsking(false)
      else closeRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const noText = !shown.trim()
  const composerPos = composer
    ? composer.picked
      ? place(composer.picked.start, composer.picked.end, 320, COMPOSER_H)
      : composer.editId
        ? (() => {
            const r = places.current.get(composer.editId)
            const root = body.current
            if (!r || !root) return null
            const o = offsetsOfRange(root, r)
            return o ? place(o.start, o.end, 320, COMPOSER_H) : null
          })()
        : null
    : null
  const buttonPos = picked && !composer ? place(picked.start, picked.end, 96, 30) : null
  const textarea = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (composer) textarea.current?.focus()
  }, [composer?.editId, composer?.whole, composer?.picked?.start])

  return (
    <div className="md-reader" onMouseDown={requestClose} role="dialog" aria-modal="true" aria-label={reading.name} title="Click outside, or press Esc, to close">
      <div ref={frame} className="md-reader-frame" onMouseDown={(e) => e.stopPropagation()} title="">
        <div className="md-reader-head">
          <span className="md-reader-title ellipsis" title={reading.path || reading.name}>
            {reading.name}
          </span>
          {reading.clipped && <span className="md-reader-note ellipsis">Only the start of this long file is shown</span>}
          {canComment && !noText && (
            <button className="dc-whole" onClick={startWhole} title="Write a comment about the whole document, with no words selected">
              <span className="dc-long">Comment on the whole document</span>
              <span className="dc-short">Whole document</span>
            </button>
          )}
          <button onClick={requestClose}>Close</button>
        </div>
        <div className="md-reader-main">
          <div
            ref={body}
            className="md-reader-body markdown"
            tabIndex={0}
            onMouseDown={() => {
              mouseDown.current = true
            }}
          >
            {!noText ? (
              <Markdown remarkPlugins={REMARK} rehypePlugins={REHYPE} urlTransform={artifactUrlTransform} components={components}>
                {shown}
              </Markdown>
            ) : (
              <div className="md-reader-empty">This file is empty.</div>
            )}
          </div>
          {canComment && !noText && (
            <aside className="dc-panel" aria-label="Your comments">
              <div className="dc-panel-head">
                <span className="dc-panel-title">{comments.length ? `Your comments (${comments.length})` : 'Comments'}</span>
                {comments.length > 0 && (
                  <button
                    className="primary dc-send"
                    disabled={busy}
                    onClick={() => void send()}
                    title={`Send all ${countWords(comments.length)} as one message to ${who}. It waits its turn and never interrupts a running step.`}
                  >
                    {busy ? 'Sending…' : `Send ${countWords(comments.length)} to the AI`}
                  </button>
                )}
              </div>
              {comments.length === 0 ? (
                <p className="dc-hint" role={sentNote ? 'status' : undefined}>
                  {sentNote || 'Select some words and press Comment. Your comments gather here, then go to the AI together in one message.'}
                  {!sentNote && !highlightsSupported() ? ' (This version of the window cannot keep the words highlighted; the list still works.)' : ''}
                </p>
              ) : (
                <ul className="dc-list">
                  {comments.map((c) => (
                    <li key={c.id} className={c.changed ? 'dc-item changed' : 'dc-item'}>
                      <button className="dc-quote" onClick={() => jump(c)} disabled={!!c.changed || !!c.whole} title={c.whole ? 'About the whole document' : c.exact}>
                        <span className="ellipsis">{c.whole ? 'The whole document' : `“${shortenQuote(c.exact, 90)}”`}</span>
                      </button>
                      {c.changed && (
                        <span className="dc-changed" title="The words you selected are no longer in the text. The comment is still sent, with the words as they were.">
                          text changed
                        </span>
                      )}
                      <div className="dc-text">{c.comment}</div>
                      <div className="dc-actions">
                        <button className="text-button" onClick={() => edit(c)} title="Change this comment">
                          Edit
                        </button>
                        <button className="text-button" onClick={() => remove(c.id)} title="Remove this comment">
                          Remove
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {error && (
                <div className="error-line" role="alert">
                  {error}
                </div>
              )}
            </aside>
          )}
        </div>

        {canComment && buttonPos && picked && (
          <button
            className="dc-float"
            style={{ top: buttonPos.top, left: buttonPos.left }}
            onMouseDown={(e) => e.preventDefault()}
            onClick={startFromSelection}
            title="Write a comment on the words you selected"
          >
            Comment
          </button>
        )}

        {composer && (
          <div
            className={composerPos ? 'dc-box' : 'dc-box centered'}
            style={composerPos ? { top: composerPos.top, left: composerPos.left } : undefined}
            role="group"
            aria-label={composer.editId ? 'Change your comment' : 'Write a comment'}
          >
            <div className="dc-box-quote ellipsis" title={composer.whole ? 'About the whole document' : undefined}>
              {composer.whole ? 'About the whole document' : composer.editId ? (comments.find((c) => c.id === composer.editId)?.exact ? `“${shortenQuote(comments.find((c) => c.id === composer.editId)!.exact, 60)}”` : 'Your comment') : composer.picked && body.current ? `“${shortenQuote((body.current.textContent ?? '').slice(composer.picked.start, composer.picked.end), 60)}”` : ''}
            </div>
            <Dictate projectId={target?.projectId}>
              <textarea
                ref={textarea}
                rows={3}
                value={composer.draft}
                placeholder="What should change, or what do you want to know?"
                aria-label="Your comment"
                onChange={(e) => setComposer((c) => (c ? { ...c, draft: e.target.value } : c))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    saveComposer()
                  }
                }}
              />
            </Dictate>
            <div className="dc-box-actions">
              <span className="dc-box-note small">Enter adds it, Shift+Enter adds a line, Esc cancels</span>
              <button className="text-button" onClick={cancelComposer}>
                Cancel
              </button>
              <button className="primary" disabled={!composer.draft.trim()} onClick={saveComposer}>
                {composer.editId ? 'Save' : 'Add comment'}
              </button>
            </div>
          </div>
        )}

        {asking && (
          <div className="dc-ask" role="alertdialog" aria-label="Comments not sent">
            <div className="dc-ask-card">
              <p>
                You have {countWords(unsent)} not sent. Send {unsent === 1 ? 'it' : 'them'}, keep writing, or discard?
              </p>
              {error && <p className="error-line">{error}</p>}
              <div className="dc-ask-actions">
                <button className="primary" disabled={busy} onClick={() => void send()}>
                  {busy ? 'Sending…' : `Send ${unsent === 1 ? 'it' : 'them'}`}
                </button>
                <button onClick={() => setAsking(false)}>Keep writing</button>
                <button className="text-button" onClick={onClose}>
                  Discard and close
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
