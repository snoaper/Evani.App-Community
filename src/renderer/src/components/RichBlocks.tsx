// Richer blocks inside a reply (used by ChatMessages.tsx for every ```fence):
//   - code: coloured, with a Copy button;
//   - ```mermaid: a diagram, drawn by the Mermaid library (loaded only when one appears);
//   - ```svg (or a raw <svg> in the reply): a picture.
//
// Nothing the model writes runs here. Code is only coloured as text. A diagram is drawn
// by Mermaid in 'strict' mode and then shown as a picture (<img>), like an SVG, which is
// only ever given to an <img> as a data: address and never put into the page. When a
// diagram or picture can't be drawn, its source is shown as code instead.
// Logic and rules: src/shared/richBlocks.ts. Look: richblocks.css.

import { Children, isValidElement, memo, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { onDemand } from '../onDemand'
import {
  fenceKindOf,
  languageLabel,
  languageOf,
  mermaidConfig,
  mermaidSourceOf,
  svgDataUrl,
  svgSize,
  highlightLanguageOf,
  MAX_HIGHLIGHT_CHARS,
  type SiteTheme
} from '../../../shared/richBlocks'
import { useTheme } from '../theme'
import '../richblocks.css'

// ---- Copy ----

function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const copy = () => {
    const done = (s: 'copied' | 'failed') => {
      setState(s)
      clearTimeout(timer.current)
      timer.current = setTimeout(() => setState('idle'), 1600)
    }
    navigator.clipboard.writeText(text).then(
      () => done('copied'),
      () => done('failed')
    )
  }
  return (
    <button className="rich-btn" onClick={copy} title="Copy to the clipboard" aria-live="polite">
      {state === 'copied' ? 'Copied' : state === 'failed' ? "Couldn't copy" : label}
    </button>
  )
}

// ---- Code ----

// Show and copy plain text immediately, even when the optional language
// bundle is missing. A plain or oversized block never requests the bundle.
const HighlightedCode = onDemand(() => import('./HighlightedCode').catch(() => ({
  default: ({ code }: { code: string; lang: string }) => <>{code}</>
})), p => p.code)

export const CodeBlock = memo(function CodeBlock({ lang, code, note }: { lang: string; code: string; note?: string }) {
  const highlight = code.length > 0 && code.length <= MAX_HIGHLIGHT_CHARS && highlightLanguageOf(lang)
  const label = languageLabel(lang)
  return (
    <div className="rich-block rich-code">
      <div className="rich-head">
        <span className="rich-label">{label || 'Text'}</span>
        {note && <span className="rich-note">{note}</span>}
        <span className="rich-spacer" />
        <CopyButton text={code} />
      </div>
      <pre>
        <code className={label ? `hljs language-${lang.toLowerCase()}` : 'hljs'}>
          {highlight ? <HighlightedCode code={code} lang={lang} /> : code}
        </code>
      </pre>
    </div>
  )
})

// ---- A picture from a data: address ----

function Picture({ src, width, height, alt }: { src: string; width?: number; height?: number; alt: string }) {
  const [broken, setBroken] = useState(false)
  if (broken) return <div className="rich-broken">This picture couldn't be shown.</div>
  const style = width && height ? { width, aspectRatio: `${width} / ${height}` } : undefined
  return <img className="rich-img" src={src} alt={alt} style={style} draggable={false} onError={() => setBroken(true)} />
}

// ---- SVG ----

const SvgBlock = memo(function SvgBlock({ code }: { code: string }) {
  const [showSource, setShowSource] = useState(false)
  const src = useMemo(() => svgDataUrl(code), [code])
  const size = useMemo(() => svgSize(code), [code])
  if (!src) return <CodeBlock lang="svg" code={code} note="not a finished picture, shown as text" />
  return (
    <div className="rich-block rich-figure">
      <div className="rich-head">
        <span className="rich-label">SVG picture</span>
        <span className="rich-spacer" />
        <button className="rich-btn" onClick={() => setShowSource((s) => !s)}>
          {showSource ? 'Picture' : 'Source'}
        </button>
        <CopyButton text={code} label="Copy source" />
      </div>
      {showSource ? (
        <pre>
          <code className="hljs">{code}</code>
        </pre>
      ) : (
        <div className="rich-stage rich-stage-svg">
          <Picture src={src} width={size?.width} height={size?.height} alt="SVG picture from the reply" />
        </div>
      )}
    </div>
  )
})

// ---- Mermaid ----

type MermaidApi = typeof import('mermaid').default

let mermaidLoad: Promise<MermaidApi> | null = null
const loadMermaid = (): Promise<MermaidApi> => (mermaidLoad ??= import('mermaid').then((m) => m.default))

// One drawing at a time: Mermaid's settings are global, and a theme change must not mix into a drawing in progress.
let queue: Promise<unknown> = Promise.resolve()
let counter = 0
const drawn = new Map<string, { svg: string } | { error: string }>()
const DRAWN_KEPT = 60

function draw(theme: SiteTheme, source: string): Promise<{ svg: string } | { error: string }> {
  const key = `${theme}\n${source}`
  const known = drawn.get(key)
  if (known) return Promise.resolve(known)
  const job = queue.then(async () => {
    let result: { svg: string } | { error: string }
    try {
      const mermaid = await loadMermaid()
      mermaid.initialize({ ...mermaidConfig(theme), securityLevel: 'strict' } as Parameters<MermaidApi['initialize']>[0])
      await mermaid.parse(source)
      const id = `vd-mermaid-${++counter}`
      const out = await mermaid.render(id, source)
      document.getElementById(id)?.remove()
      document.getElementById(`d${id}`)?.remove()
      result = { svg: out.svg }
    } catch (e) {
      result = { error: e instanceof Error ? e.message.split('\n')[0].slice(0, 200) : 'Unreadable diagram' }
    }
    drawn.set(key, result)
    while (drawn.size > DRAWN_KEPT) drawn.delete(drawn.keys().next().value!)
    return result
  })
  queue = job.catch(() => undefined)
  return job
}

const MermaidBlock = memo(function MermaidBlock({ code }: { code: string }) {
  const theme = useTheme()
  const source = useMemo(() => mermaidSourceOf(code), [code])
  const [result, setResult] = useState<{ svg: string } | { error: string } | null>(null)
  const [showSource, setShowSource] = useState(false)

  useEffect(() => {
    if (!source) return
    let live = true
    // A short wait so a diagram still being written isn't drawn at every word.
    const known = drawn.get(`${theme}\n${source}`)
    if (known) {
      setResult(known)
      return
    }
    const t = setTimeout(() => {
      void draw(theme, source).then((r) => live && setResult(r))
    }, 350)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [source, theme])

  const picture = useMemo(() => (result && 'svg' in result ? { src: svgDataUrl(result.svg), size: svgSize(result.svg) } : null), [result])

  if (!source) return <CodeBlock lang="mermaid" code={code} note="too long to draw" />
  if (result && 'error' in result) return <CodeBlock lang="mermaid" code={code} note="couldn't draw this diagram, here is its text" />
  if (result && picture && !picture.src) return <CodeBlock lang="mermaid" code={code} note="couldn't draw this diagram, here is its text" />
  return (
    <div className="rich-block rich-figure rich-mermaid">
      <div className="rich-head">
        <span className="rich-label">Diagram</span>
        <span className="rich-spacer" />
        <button className="rich-btn" onClick={() => setShowSource((s) => !s)} disabled={!result}>
          {showSource ? 'Diagram' : 'Source'}
        </button>
        <CopyButton text={source} label="Copy source" />
      </div>
      {showSource ? (
        <pre>
          <code className="hljs">{source}</code>
        </pre>
      ) : (
        <div className="rich-stage" aria-busy={!result}>
          {picture?.src ? <Picture src={picture.src} width={picture.size?.width} height={picture.size?.height} alt="Diagram from the reply" /> : <div className="rich-loading">Drawing the diagram…</div>}
        </div>
      )}
    </div>
  )
})

// ---- The one entry: a markdown ```fence ----

export const textOf = (node: ReactNode): string =>
  typeof node === 'string' || typeof node === 'number'
    ? String(node)
    : Array.isArray(node)
      ? node.map(textOf).join('')
      : isValidElement(node)
        ? textOf((node.props as { children?: ReactNode }).children)
        : ''

// react-markdown's `pre`: its child is <code class="language-x">.
export function RichPre({ children }: { children?: ReactNode }): ReactElement {
  const code = Children.toArray(children).find(isValidElement) as ReactElement<{ className?: string; children?: ReactNode }> | undefined
  if (!code) return <pre>{children}</pre>
  const lang = languageOf(code.props.className)
  const text = textOf(code.props.children).replace(/\n$/, '')
  switch (fenceKindOf(lang)) {
    case 'mermaid':
      return <MermaidBlock code={text} />
    case 'svg':
      return <SvgBlock code={text} />
    default:
      return <CodeBlock lang={lang} code={text} />
  }
}
