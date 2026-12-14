// Reply to one part of a message. Each paragraph, list item, heading, quote, code
// block, table, picture and link of a message gets a small Reply button at its top
// right (shown on hover or keyboard focus; it sits on top of the block, so nothing
// moves). Clicking it quotes that part above the thread's message box
// (replyStore.ts, ReplyChips.tsx); what is sent is built in src/shared/replyQuote.ts.
//
// A message surface turns this on by giving ReplyKey the thread's key (see
// replyStore.ts); without a key the same blocks render exactly as plain ones.

import { Children, createContext, createElement, isValidElement, useContext, useRef, type ComponentType, type ReactElement, type ReactNode } from 'react'
import type { Components } from 'react-markdown'
import { codeQuote, imageQuote, linkQuote, tableQuote, textQuote, type ReplyDraft } from '../../../shared/replyQuote'
import { localArtifactPath } from '../../../shared/localArtifactUrl'
import { addReplyQuote } from '../replyStore'
import BrowserLink from './BrowserLink'
import { LocalArtifactPicture } from './LocalArtifact'
import { RichPre, textOf } from './RichBlocks'
import '../reply.css'

export const ReplyKey = createContext<string | null>(null)
// Inside a list item or a quote: the paragraphs in there are part of it, not parts of their own.
const Nested = createContext(false)

// While text is selected, the buttons keep out of the way (the CSS hides them).
if (typeof document !== 'undefined') {
  document.addEventListener('selectionchange', () => {
    const s = document.getSelection()
    document.documentElement.classList.toggle('reply-selecting', !!s && !s.isCollapsed && s.toString().trim() !== '')
  })
}

type Draft = ReplyDraft | null | ((el: HTMLElement) => ReplyDraft | null)

// The words of a block, without the Reply buttons (and, for a list item, without its sub-lists).
export function plainText(el: HTMLElement, dropLists = false): string {
  const c = el.cloneNode(true) as HTMLElement
  c.querySelectorAll('.reply-btn').forEach((n) => n.remove())
  if (dropLists) c.querySelectorAll('ul, ol').forEach((n) => n.remove())
  c.querySelectorAll('br').forEach((b) => b.replaceWith('\n'))
  return c.textContent ?? ''
}

function ReplyButton({ noun, onReply }: { noun: string; onReply: () => void }) {
  return (
    <button
      type="button"
      className="reply-btn"
      data-test="reply-button"
      aria-label={`Reply to this ${noun}`}
      title={`Reply to this ${noun}: quote it above the message box`}
      // Pressing it doesn't clear a text selection or move focus away.
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onReply()
      }}
    >
      <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true">
        <path d="M6.5 3 2.5 7l4 4M2.5 7h6.5a4 4 0 0 1 4 4v1.5" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      Reply
    </button>
  )
}

interface BlockProps {
  tag: string
  noun: string // "paragraph", "list item"...: the Reply button's label
  draft: Draft // what a click quotes (null: nothing to quote, no button)
  className?: string
  props?: Record<string, unknown> // what the element had already (links, ids...)
  children?: ReactNode
}

export function ReplyBlock({ tag, noun, draft, className, props, children }: BlockProps) {
  const key = useContext(ReplyKey)
  const ref = useRef<HTMLElement>(null)
  const merged = (extra?: string) => [(props?.className as string | undefined) || '', className || '', extra || ''].filter(Boolean).join(' ') || undefined
  if (!key || draft === null) return createElement(tag, { ...props, className: merged() }, children)
  const reply = () => {
    const el = ref.current
    const d = typeof draft === 'function' ? (el ? draft(el) : null) : draft
    if (d) addReplyQuote(key, d)
  }
  return createElement(tag, { ...props, ref, className: merged('reply-block') }, children, <ReplyButton key="reply" noun={noun} onReply={reply} />)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rest = { node?: any; children?: ReactNode } & Record<string, any>
const withoutNode = ({ node: _node, children: _children, ...rest }: Rest) => rest

function heading(tag: string): ComponentType<Rest> {
  return function Heading(p: Rest) {
    return (
      <ReplyBlock tag={tag} noun="heading" props={withoutNode(p)} draft={(el) => textQuote('heading', plainText(el))}>
        {p.children}
      </ReplyBlock>
    )
  }
}

function Paragraph(p: Rest) {
  const nested = useContext(Nested)
  return (
    <ReplyBlock tag="p" noun="paragraph" props={withoutNode(p)} draft={nested ? null : (el) => textQuote('text', plainText(el))}>
      {p.children}
    </ReplyBlock>
  )
}

function ListItem(p: Rest) {
  return (
    <ReplyBlock tag="li" noun="list item" props={withoutNode(p)} draft={(el) => textQuote('list', plainText(el, true))}>
      <Nested.Provider value={true}>{p.children}</Nested.Provider>
    </ReplyBlock>
  )
}

function Quote(p: Rest) {
  return (
    <ReplyBlock
      tag="blockquote"
      noun="quote"
      props={withoutNode(p)}
      draft={(el) => textQuote('quote', Array.from(el.children).filter((c) => !c.classList.contains('reply-btn')).map((c) => plainText(c as HTMLElement)).join('\n\n') || plainText(el))}
    >
      <Nested.Provider value={true}>{p.children}</Nested.Provider>
    </ReplyBlock>
  )
}

function Table(p: Rest) {
  const rows = (el: HTMLElement) => Array.from(el.querySelectorAll('tr')).map((tr) => Array.from(tr.children).map((c) => c.textContent ?? ''))
  return (
    <ReplyBlock tag="div" noun="table" className="reply-table" draft={(el) => tableQuote(rows(el))}>
      <table {...(withoutNode(p) as object)}>{p.children}</table>
    </ReplyBlock>
  )
}

function Image(p: Rest & { src?: unknown; alt?: unknown }) {
  const src = typeof p.src === 'string' ? p.src : ''
  const alt = typeof p.alt === 'string' ? p.alt : ''
  const { src: _s, alt: _a, ...rest } = withoutNode(p)
  return (
    <ReplyBlock tag="span" noun="image" className="reply-image" draft={imageQuote(localArtifactPath(src) ?? src, alt)}>
      <LocalArtifactPicture {...(rest as object)} src={src || undefined} alt={alt} />
    </ReplyBlock>
  )
}

function Link({ href, children }: { href?: string; children?: ReactNode }) {
  return (
    <ReplyBlock tag="span" noun="link" className="reply-link" draft={(el) => linkQuote(el.querySelector('a')?.textContent ?? '', localArtifactPath(href) ?? href)}>
      <BrowserLink href={href}>{children}</BrowserLink>
    </ReplyBlock>
  )
}

// A fenced block: `Inner` draws it (colours and Copy in chat, a plain block elsewhere).
function codeBlock(Inner: ComponentType<{ children?: ReactNode }>): ComponentType<{ children?: ReactNode }> {
  return function Code({ children }) {
    const code = Children.toArray(children).find(isValidElement) as ReactElement<{ className?: string; children?: ReactNode }> | undefined
    const lang = /language-(\S+)/.exec(code?.props.className ?? '')?.[1] ?? ''
    const text = code ? textOf(code.props.children).replace(/\n$/, '') : ''
    return (
      <ReplyBlock tag="div" noun="code block" className="reply-code" draft={codeQuote(lang, text)}>
        <Inner>{children}</Inner>
      </ReplyBlock>
    )
  }
}

const PlainPre = ({ children }: { children?: ReactNode }) => <pre>{children}</pre>

function components(pre: ComponentType<{ children?: ReactNode }>): Components {
  return {
    p: Paragraph,
    li: ListItem,
    blockquote: Quote,
    table: Table,
    img: Image,
    a: Link,
    pre: codeBlock(pre),
    h1: heading('h1'),
    h2: heading('h2'),
    h3: heading('h3'),
    h4: heading('h4'),
    h5: heading('h5'),
    h6: heading('h6')
  }
}

// For react-markdown's `components`: the chat's replies (code with colours and Copy)...
export const replyComponents = components(RichPre)
// ...and plainer places (a thread's report).
export const replyComponentsPlain = components(PlainPre)
