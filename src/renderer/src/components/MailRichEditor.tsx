// Evani.Mail's rich-text composer: Squire (src/renderer/src/vendor/squire, Fastmail's email
// composer, MIT; see THIRD_PARTY_NOTICES.md) with a small toolbar in Evani's own style.
//
// What you write (and anything pasted or dropped in) goes through DOMPurify with the rules in
// src/shared/mailCompose.ts: no scripts or forms, links only to web pages and addresses, pictures
// only from inside the email (a picture you add or paste is kept as a data: URL here and sent as a
// cid: part). Dropped files that aren't pictures are handed to onFiles, to attach.

import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import DOMPurify from 'dompurify'
import Squire from '../vendor/squire/Squire'
import DictationButton from './DictationButton'
import Dictate from './Dictate'
import { COMPOSE_PURIFY, cleanComposeNode } from '../../../shared/mailCompose'

export interface MailRichEditorHandle {
  html(): string // what's written, cleaned
  focusStart(): void
  insertText(text: string): void
}

const PICTURE_TYPES = /^image\/(png|jpe?g|gif|webp)$/i
const MAX_PICTURE = 5 * 1024 * 1024

// One HTML string, cleaned: DOMPurify, then the composer's own rules.
export function cleanComposeHtml(html: string): string {
  const frag = DOMPurify.sanitize(html, { ...COMPOSE_PURIFY, RETURN_DOM_FRAGMENT: true }) as DocumentFragment
  cleanComposeNode(frag)
  const box = document.createElement('div')
  box.appendChild(frag)
  return box.innerHTML
}

const readAsDataUrl = (f: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(r.error ?? new Error('That picture couldn’t be read.'))
    r.readAsDataURL(f)
  })

interface Props {
  initialHtml: string
  startAtTop?: boolean // a reply: the caret above the quoted email
  autoFocus?: boolean
  projectId?: string
  onDirty(): void // something changed (the parent saves a draft a moment later)
  onFiles(files: File[]): void // dropped or pasted files that aren't pictures for the text
  onError(message: string): void
  onSubmit?(): void // Ctrl+Enter
  onLeave?(html: string): void // the composer is closing: what's written, one last time
}

type Format = 'B' | 'I' | 'U' | 'S' | 'UL' | 'OL' | 'BLOCKQUOTE' | 'A'

const MailRichEditor = forwardRef<MailRichEditorHandle, Props>(function MailRichEditor({ initialHtml, startAtTop, autoFocus, projectId, onDirty, onFiles, onError, onSubmit, onLeave }, ref) {
  const root = useRef<HTMLDivElement>(null)
  const ed = useRef<Squire | null>(null)
  const picker = useRef<HTMLInputElement>(null)
  const noField = useRef<HTMLTextAreaElement>(null)
  const linkBox = useRef<HTMLInputElement>(null)
  const [active, setActive] = useState<Set<Format>>(new Set())
  const [canUndo, setCanUndo] = useState(false)
  const [canRedo, setCanRedo] = useState(false)
  const [link, setLink] = useState<string | null>(null)
  const cbs = useRef({ onDirty, onFiles, onError, onSubmit, onLeave })
  cbs.current = { onDirty, onFiles, onError, onSubmit, onLeave }

  const addPictures = async (files: File[]): Promise<void> => {
    const e = ed.current
    if (!e) return
    for (const f of files) {
      if (f.size > MAX_PICTURE) {
        cbs.current.onError(`“${f.name}” is too big to put in the email (5 MB at most). Attach it instead.`)
        continue
      }
      try {
        const url = await readAsDataUrl(f)
        if (PICTURE_TYPES.test(f.type)) e.insertImage(url, { alt: f.name || 'picture', style: 'max-width:100%' })
      } catch (err) {
        cbs.current.onError((err as Error).message)
      }
    }
  }

  useEffect(() => {
    const el = root.current
    if (!el) return
    const e = new Squire(el, {
      blockTag: 'DIV',
      sanitizeToDOMFragment: (html: string) => {
        const frag = DOMPurify.sanitize(html, { ...COMPOSE_PURIFY, RETURN_DOM_FRAGMENT: true }) as DocumentFragment
        cleanComposeNode(frag)
        return document.importNode(frag, true) as DocumentFragment
      },
      didError: () => undefined
    })
    ed.current = e
    e.setHTML(cleanComposeHtml(initialHtml))
    const path = () => {
      const want: [Format, string][] = [
        ['B', 'B'],
        ['I', 'I'],
        ['U', 'U'],
        ['S', 'S'],
        ['UL', 'UL'],
        ['OL', 'OL'],
        ['BLOCKQUOTE', 'BLOCKQUOTE'],
        ['A', 'A']
      ]
      setActive(new Set(want.filter(([, tag]) => e.hasFormat(tag)).map(([f]) => f)))
    }
    const input = () => cbs.current.onDirty()
    const undo = (ev: Event) => {
      const d = (ev as CustomEvent<{ canUndo: boolean; canRedo: boolean }>).detail
      setCanUndo(!!d?.canUndo)
      setCanRedo(!!d?.canRedo)
    }
    const pasteImage = (ev: Event) => {
      const data = (ev as CustomEvent<{ clipboardData: DataTransfer }>).detail?.clipboardData
      const files = [...(data?.items ?? [])].filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter((f): f is File => !!f)
      void addPictures(files.filter((f) => PICTURE_TYPES.test(f.type)))
      const others = files.filter((f) => !PICTURE_TYPES.test(f.type))
      if (others.length) cbs.current.onFiles(others)
    }
    e.addEventListener('pathChange', path)
    e.addEventListener('select', path)
    e.addEventListener('input', input)
    e.addEventListener('undoStateChange', undo)
    e.addEventListener('pasteImage', pasteImage)
    // Files dropped on the text: pictures go into the email, other files are attached.
    const over = (ev: DragEvent) => {
      if (ev.dataTransfer?.types.includes('Files')) ev.preventDefault()
    }
    const drop = (ev: DragEvent) => {
      const files = [...(ev.dataTransfer?.files ?? [])]
      if (!files.length) return
      ev.preventDefault()
      ev.stopPropagation()
      void addPictures(files.filter((f) => PICTURE_TYPES.test(f.type) && f.size <= MAX_PICTURE))
      const others = files.filter((f) => !PICTURE_TYPES.test(f.type) || f.size > MAX_PICTURE)
      if (others.length) cbs.current.onFiles(others)
    }
    el.addEventListener('dragover', over)
    el.addEventListener('drop', drop, true)
    const keys = (ev: KeyboardEvent) => {
      if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey) && cbs.current.onSubmit) {
        ev.preventDefault()
        cbs.current.onSubmit()
      }
    }
    el.addEventListener('keydown', keys)
    if (autoFocus || startAtTop) {
      e.focus()
      e.moveCursorToStart()
      el.scrollTop = 0
    }
    return () => {
      el.removeEventListener('dragover', over)
      el.removeEventListener('drop', drop, true)
      el.removeEventListener('keydown', keys)
      cbs.current.onLeave?.(cleanComposeHtml(e.getHTML()))
      e.destroy()
      ed.current = null
    }
    // Built once per composer; initialHtml is only the starting text.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useImperativeHandle(ref, () => ({
    html: () => (ed.current ? cleanComposeHtml(ed.current.getHTML()) : ''),
    focusStart: () => {
      ed.current?.focus()
      ed.current?.moveCursorToStart()
    },
    insertText: (text: string) => {
      const e = ed.current
      if (!e) return
      e.focus()
      e.insertPlainText(text, false)
      cbs.current.onDirty()
    }
  }))

  const run = (fn: (e: Squire) => void) => () => {
    const e = ed.current
    if (!e) return
    fn(e)
    e.focus()
    cbs.current.onDirty()
  }
  const toggle = (f: Format, on: (e: Squire) => void, off: (e: Squire) => void) => run((e) => (active.has(f) ? off(e) : on(e)))
  const btn = (label: string, title: string, onClick: () => void, opts: { pressed?: boolean; test?: string; disabled?: boolean; cls?: string } = {}) => (
    <button
      type="button"
      className={`mail-rich-btn${opts.cls ? ` ${opts.cls}` : ''}${opts.pressed ? ' on' : ''}`}
      title={title}
      aria-label={title}
      aria-pressed={opts.pressed === undefined ? undefined : opts.pressed}
      disabled={opts.disabled}
      data-test={opts.test}
      onMouseDown={(ev) => ev.preventDefault() /* keep the text's selection */}
      onClick={onClick}
    >
      {label}
    </button>
  )

  const applyLink = () => {
    const url = (link ?? '').trim()
    const e = ed.current
    setLink(null)
    if (!e) return
    if (!url) return void e.focus()
    const href = /^(https?:|mailto:)/i.test(url) ? url : /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(url) ? `mailto:${url}` : `https://${url}`
    e.makeLink(href)
    e.focus()
    cbs.current.onDirty()
  }

  return (
    <div className="mail-rich" data-test="mail-rich-wrap">
      <div className="mail-rich-bar" role="toolbar" aria-label="Formatting" data-test="mail-rich-bar">
        {btn('B', 'Bold (Ctrl+B)', toggle('B', (e) => e.bold(), (e) => e.removeBold()), { pressed: active.has('B'), test: 'mail-rich-bold', cls: 'b' })}
        {btn('I', 'Italic (Ctrl+I)', toggle('I', (e) => e.italic(), (e) => e.removeItalic()), { pressed: active.has('I'), test: 'mail-rich-italic', cls: 'i' })}
        {btn('U', 'Underline (Ctrl+U)', toggle('U', (e) => e.underline(), (e) => e.removeUnderline()), { pressed: active.has('U'), test: 'mail-rich-underline', cls: 'u' })}
        {btn('S', 'Strikethrough', toggle('S', (e) => e.strikethrough(), (e) => e.removeStrikethrough()), { pressed: active.has('S'), cls: 's' })}
        <span className="mail-rich-sep" aria-hidden="true" />
        {btn('• List', 'Bulleted list', toggle('UL', (e) => e.makeUnorderedList(), (e) => e.removeList()), { pressed: active.has('UL'), test: 'mail-rich-bullets' })}
        {btn('1. List', 'Numbered list', toggle('OL', (e) => e.makeOrderedList(), (e) => e.removeList()), { pressed: active.has('OL') })}
        {btn('Quote', 'Quote (indent as a quote)', toggle('BLOCKQUOTE', (e) => e.increaseQuoteLevel(), (e) => e.decreaseQuoteLevel()), { pressed: active.has('BLOCKQUOTE') })}
        <span className="mail-rich-sep" aria-hidden="true" />
        {btn('Link', active.has('A') ? 'Remove the link' : 'Make a link', () => {
          if (active.has('A')) return run((e) => e.removeLink())()
          setLink('')
          requestAnimationFrame(() => linkBox.current?.focus())
        }, { pressed: active.has('A'), test: 'mail-rich-link' })}
        {btn('Picture', 'Put a picture in the email', () => picker.current?.click(), { test: 'mail-rich-picture' })}
        {btn('Clear', 'Clear formatting', run((e) => e.removeAllFormatting()))}
        <span className="mail-rich-sep" aria-hidden="true" />
        {btn('↶', 'Undo (Ctrl+Z)', run((e) => e.undo()), { disabled: !canUndo })}
        {btn('↷', 'Redo (Ctrl+Y)', run((e) => e.redo()), { disabled: !canRedo })}
        <span className="spacer" />
        <DictationButton
          target={noField}
          editable={root}
          projectId={projectId}
          className="mail-rich-mic"
          onInsertText={(t) => {
            const e = ed.current
            if (!e) return
            e.focus()
            e.insertPlainText(`${t} `, false)
            cbs.current.onDirty()
          }}
        />
        <input
          ref={picker}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          multiple
          hidden
          onChange={(ev) => {
            const files = [...(ev.target.files ?? [])]
            ev.target.value = ''
            void addPictures(files)
            cbs.current.onDirty()
          }}
        />
      </div>
      {link !== null && (
        <form
          className="mail-rich-linkbar"
          data-test="mail-rich-linkbar"
          onSubmit={(ev) => {
            ev.preventDefault()
            ev.stopPropagation()
            applyLink()
          }}
        >
          <span className="muted small">Link to</span>
          <Dictate>
            <input
              ref={linkBox}
              value={link}
              placeholder="https://… or name@example.com"
              aria-label="Link address"
              data-test="mail-rich-link-input"
              onChange={(ev) => setLink(ev.target.value)}
              onKeyDown={(ev) => {
                if (ev.key === 'Escape') {
                  ev.preventDefault()
                  setLink(null)
                  ed.current?.focus()
                }
                if (ev.key === 'Enter') {
                  ev.preventDefault()
                  applyLink()
                }
              }}
            />
          </Dictate>
          <button type="button" className="primary small" onClick={applyLink} data-test="mail-rich-link-ok">
            Add link
          </button>
          <button type="button" className="text-button" onClick={() => setLink(null)}>
            Cancel
          </button>
        </form>
      )}
      <div ref={root} className="mail-rich-body" data-test="mail-rich" aria-label="Email text" role="textbox" aria-multiline="true" spellCheck />
    </div>
  )
})

export default MailRichEditor
