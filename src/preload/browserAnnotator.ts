// The Browser tab's page script: marking up a web page. It runs in the page's
// isolated world (the guest preload's world, browserGuest.ts), never in the
// page's own: page scripts can't see or call it, and it exposes nothing.
//
//   Element  hover highlights what's under the pointer; click marks it
//   Area     drag a box around anything
//   Text     select words with the mouse (or double-click a word)
//
// While Element or Area is on, a transparent "glass" covers the page and our
// window listeners (registered before any page script) swallow the pointer
// events, so the page never sees the clicks. In Text mode the page gets
// mouse-downs for selecting, but no clicks (links don't open). Off: the page is
// fully interactive again; the marks stay drawn.
//
// The marks are drawn inside the page, in a closed shadow root over everything
// (inline styles only, so a page's Content Security Policy can't block them):
// a numbered badge and an outline per mark, kept on their element (or words,
// or the area's container) as the page scrolls, resizes or changes. Before a
// screenshot the overlay is hidden and each mark's position reported, so the
// window draws clean markers on the captured image (browserComposite.ts).
//
// Everything sent out is checked again in the main process (browserCore.ts).

import {
  clip,
  MAX_SNIPPET,
  MAX_TEXT,
  scrubHtml,
  scrubText,
  type CaptureGeometry,
  type GuestCommand,
  type GuestEvent,
  type GuestMark,
  type MarkKind,
  type MarkupMode,
  type PageBox
} from '../shared/browser'
import { buildSelector, describeElement } from '../shared/browserSelector'

const ACCENT = '#e8663f'
const HOVER = '#3d8bfd'
const TOP = '2147483647'
const MIN_AREA = 6 // px: smaller drags are ignored
const MAX_SELECTOR = 900
const BADGE = 22

interface Item {
  id: string
  kind: MarkKind
  n: number
  el: Element | null // element: itself; area: its container; text: the words' element
  range: Range | null // text
  offset: PageBox | null // area: the box relative to its container
  page: PageBox | null // where it was on the page when made (used if the element goes)
  created: number
  confirmed: boolean // the window has it (seen in a 'marks' list)
  badge: HTMLElement
  boxes: HTMLElement[]
}

export interface Annotator {
  command(cmd: GuestCommand): void
  mode(): MarkupMode
  destroy(): void
}

type Win = Window & typeof globalThis

export function createAnnotator(send: (event: GuestEvent) => void, win: Win = window): Annotator {
  const doc = win.document
  let mode: MarkupMode = 'off'
  let items: Item[] = []
  let host: HTMLElement | null = null
  let glass: HTMLElement | null = null
  let layer: HTMLElement | null = null
  let hoverBox: HTMLElement | null = null
  let hoverLabel: HTMLElement | null = null
  let dragBox: HTMLElement | null = null
  let pointer: { x: number; y: number } | null = null
  let hovered: Element | null = null
  let hoverDirty = false
  let drag: { x0: number; y0: number; x1: number; y1: number } | null = null
  let raf = 0
  let capturing = false
  let restoreTimer: ReturnType<typeof setTimeout> | undefined
  const placed = new WeakMap<HTMLElement, string>()

  // ---- Drawing ----

  const css = (el: HTMLElement, props: Record<string, string>) => {
    for (const [k, v] of Object.entries(props)) el.style.setProperty(k, v, 'important')
  }

  const make = (props: Record<string, string>): HTMLElement => {
    const el = doc.createElement('div')
    css(el, { position: 'fixed', 'box-sizing': 'border-box', display: 'none', margin: '0', padding: '0', ...props })
    return el
  }

  function ensureHost(): void {
    if (host) {
      if (!host.isConnected) (doc.documentElement ?? doc).appendChild(host)
      return
    }
    host = doc.createElement('vibedeck-markup')
    css(host, {
      all: 'initial',
      display: 'block',
      position: 'fixed',
      top: '0',
      left: '0',
      width: '0',
      height: '0',
      overflow: 'visible',
      'z-index': TOP,
      'pointer-events': 'none'
    })
    const root = host.attachShadow({ mode: 'closed' })
    glass = make({ inset: '0', display: 'block', 'pointer-events': 'none', background: 'transparent' })
    layer = make({ left: '0', top: '0', display: 'block' })
    hoverBox = make({ border: `2px solid ${HOVER}`, background: 'rgba(61, 139, 253, 0.12)', 'border-radius': '2px' })
    hoverLabel = make({
      background: '#1d2433',
      color: '#fff',
      font: '12px/1.4 system-ui, sans-serif',
      padding: '1px 6px',
      'border-radius': '4px',
      'white-space': 'nowrap',
      'max-width': '60vw',
      overflow: 'hidden',
      'text-overflow': 'ellipsis'
    })
    dragBox = make({ border: `2px dashed ${ACCENT}`, background: 'rgba(232, 102, 63, 0.12)' })
    root.append(glass, layer, hoverBox, hoverLabel, dragBox)
    ;(doc.documentElement ?? doc).appendChild(host)
  }

  // Position an overlay piece (viewport pixels); only touches the style when it moved.
  function place(el: HTMLElement, r: PageBox | null): void {
    const key = r ? `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)},${Math.round(r.height)}` : 'none'
    if (placed.get(el) === key) return
    placed.set(el, key)
    if (!r) return css(el, { display: 'none' })
    css(el, { display: 'block', left: `${Math.round(r.x)}px`, top: `${Math.round(r.y)}px`, width: `${Math.max(2, Math.round(r.width))}px`, height: `${Math.max(2, Math.round(r.height))}px` })
  }

  const boxOf = (r: DOMRect | DOMRectReadOnly): PageBox => ({ x: r.left, y: r.top, width: r.width, height: r.height })
  const toPage = (r: PageBox): PageBox => ({ x: Math.round(r.x + win.scrollX), y: Math.round(r.y + win.scrollY), width: Math.round(r.width), height: Math.round(r.height) })

  // Where a mark is now, in viewport pixels.
  function rectsOf(it: Item): PageBox[] {
    if (it.kind === 'text' && it.range) {
      const list = Array.from(it.range.getClientRects())
        .filter((r) => r.width > 0.5 && r.height > 0.5)
        .slice(0, 30)
      if (list.length) return list.map(boxOf)
    } else if (it.kind === 'area' && it.el?.isConnected && it.offset) {
      const b = it.el.getBoundingClientRect()
      return [{ x: b.left + it.offset.x, y: b.top + it.offset.y, width: it.offset.width, height: it.offset.height }]
    } else if (it.kind === 'element' && it.el?.isConnected) {
      const b = it.el.getBoundingClientRect()
      if (b.width || b.height) return [boxOf(b)]
    }
    return it.page ? [{ x: it.page.x - win.scrollX, y: it.page.y - win.scrollY, width: it.page.width, height: it.page.height }] : []
  }

  function markStyle(kind: MarkKind): Record<string, string> {
    if (kind === 'text') return { background: 'rgba(255, 196, 0, 0.35)', 'border-bottom': `2px solid ${ACCENT}` }
    if (kind === 'area') return { border: `2px solid ${ACCENT}`, background: 'rgba(232, 102, 63, 0.08)', 'border-radius': '3px' }
    return { border: `2px dashed ${ACCENT}`, 'border-radius': '3px', 'box-shadow': '0 0 0 1px rgba(255, 255, 255, 0.7)' }
  }

  function draw(it: Item): void {
    const rects = capturing ? [] : rectsOf(it)
    while (it.boxes.length < rects.length) {
      const b = make(markStyle(it.kind))
      layer!.insertBefore(b, layer!.firstChild)
      it.boxes.push(b)
    }
    while (it.boxes.length > rects.length) it.boxes.pop()!.remove()
    rects.forEach((r, i) => place(it.boxes[i], r))
    if (!rects.length) return place(it.badge, null)
    const left = Math.min(...rects.map((r) => r.x))
    const top = Math.min(...rects.map((r) => r.y))
    const bottom = Math.max(...rects.map((r) => r.y + r.height))
    const x = Math.min(Math.max(left - BADGE / 2, 2), win.innerWidth - BADGE - 2)
    // Partly in view: keep the badge on screen; scrolled away: it goes with the mark.
    const y = top - BADGE / 2 < 2 && bottom > 0 ? 2 : top - BADGE / 2
    place(it.badge, { x, y, width: BADGE, height: BADGE })
  }

  function drawHover(): void {
    if (!hoverBox || !hoverLabel) return
    if (mode !== 'element' || !pointer || capturing) {
      hovered = null
      place(hoverBox, null)
      place(hoverLabel, null)
      return
    }
    if (hoverDirty || !hovered?.isConnected) {
      hovered = pageElementAt(pointer.x, pointer.y)
      hoverDirty = false
      if (hovered) hoverLabel.textContent = describeElement(hovered)
    }
    if (!hovered) {
      place(hoverBox, null)
      place(hoverLabel, null)
      return
    }
    const r = boxOf(hovered.getBoundingClientRect())
    place(hoverBox, r)
    // The label sits just above the element (below it at the top of the page).
    const x = Math.round(Math.min(Math.max(r.x, 2), Math.max(2, win.innerWidth - 220)))
    const y = Math.round(r.y >= 22 ? r.y - 21 : Math.min(r.y + r.height + 3, win.innerHeight - 22))
    const key = `label:${x},${y}`
    if (placed.get(hoverLabel) !== key) {
      placed.set(hoverLabel, key)
      css(hoverLabel, { display: 'block', left: `${x}px`, top: `${y}px` })
    }
  }

  function drawDrag(): void {
    if (!dragBox) return
    if (mode !== 'area' || !drag || capturing) return place(dragBox, null)
    place(dragBox, norm(drag))
  }

  function frame(): void {
    raf = 0
    if (!host) return
    if (!host.isConnected) (doc.documentElement ?? doc).appendChild(host)
    drawHover()
    drawDrag()
    for (const it of items) draw(it)
    if (mode !== 'off' || items.length) schedule()
  }

  function schedule(): void {
    if (!raf && host) raf = win.requestAnimationFrame(frame)
  }

  // ---- What's on the page ----

  // The page's topmost element at a point (never our overlay, never <html>).
  function pageElementAt(x: number, y: number): Element | null {
    for (const el of doc.elementsFromPoint(x, y)) {
      if (el === host || el === doc.documentElement) continue
      return el
    }
    return doc.body
  }

  const norm = (d: { x0: number; y0: number; x1: number; y1: number }): PageBox => ({
    x: Math.min(d.x0, d.x1),
    y: Math.min(d.y0, d.y1),
    width: Math.abs(d.x1 - d.x0),
    height: Math.abs(d.y1 - d.y0)
  })

  // The smallest element around a box you drew: its "container".
  function containerFor(r: PageBox): Element {
    let el = pageElementAt(r.x + r.width / 2, r.y + r.height / 2)
    while (el && el !== doc.body && el !== doc.documentElement) {
      const b = el.getBoundingClientRect()
      if (b.left <= r.x + 1 && b.top <= r.y + 1 && b.right >= r.x + r.width - 1 && b.bottom >= r.y + r.height - 1) return el
      el = el.parentElement
    }
    return doc.body ?? doc.documentElement
  }

  function selectorFor(el: Element): string {
    const selector = buildSelector(el, (s, node) => {
      try {
        const found = doc.querySelectorAll(s)
        return found.length === 1 && found[0] === node
      } catch {
        return false
      }
    })
    if (selector.length <= MAX_SELECTOR) return selector
    // A very deep path: keep its end (not unique on its own, but still points the way).
    const parts = selector.split(' > ')
    let tail = parts.pop()!
    while (parts.length && `${parts[parts.length - 1]} > ${tail}`.length <= MAX_SELECTOR) tail = `${parts.pop()} > ${tail}`
    return tail.slice(0, MAX_SELECTOR)
  }

  // The element's HTML, trimmed, with secrets hidden. Copied into an inert
  // document, so nothing in the page runs (no custom element code, no loads).
  function snippetOf(el: Element, openingTagOnly = false): string {
    let html: string
    try {
      const outer = el.outerHTML
      const deep = !openingTagOnly && outer.length <= 6000
      const inert = doc.implementation.createHTMLDocument('')
      const clone = inert.importNode(el, deep) as Element
      for (const n of [clone, ...Array.from(clone.querySelectorAll('*'))]) {
        const tag = n.tagName.toLowerCase()
        if (tag === 'input' && /^(password|hidden)$/i.test(n.getAttribute('type') ?? '') && n.hasAttribute('value')) n.setAttribute('value', '[hidden]')
        if (tag === 'script' || tag === 'style' || tag === 'template' || tag === 'noscript') while (n.firstChild) n.removeChild(n.firstChild)
      }
      html = clone.outerHTML
      const close = `</${clone.tagName.toLowerCase()}>`
      if (!deep && html.endsWith(close)) html = `${html.slice(0, -close.length)}${openingTagOnly ? '' : '…'}`
    } catch {
      html = `<${el.tagName.toLowerCase()}>`
    }
    html = html
      .replace(/\s+/g, ' ')
      .replace(/(\s[\w:-]+=")([^"]{150,})"/g, (_m, attr: string, value: string) => `${attr}${value.slice(0, 120)}…"`)
      .trim()
    return clip(scrubHtml(html), MAX_SNIPPET)
  }

  const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

  function addMark(kind: MarkKind, el: Element, extra: { range?: Range; area?: PageBox; text?: string }): void {
    ensureHost()
    const id = newId()
    const badge = make({
      width: `${BADGE}px`,
      height: `${BADGE}px`,
      'border-radius': '50%',
      background: ACCENT,
      color: '#fff',
      font: `700 12px/${BADGE}px system-ui, sans-serif`,
      'text-align': 'center',
      'box-shadow': '0 0 0 2px #fff, 0 1px 4px rgba(0, 0, 0, 0.5)'
    })
    const item: Item = { id, kind, n: items.length + 1, el, range: extra.range ?? null, offset: null, page: null, created: Date.now(), confirmed: false, badge, boxes: [] }
    badge.textContent = String(item.n)
    layer!.appendChild(badge)
    if (kind === 'area' && extra.area) {
      const b = el.getBoundingClientRect()
      item.offset = { x: extra.area.x - b.left, y: extra.area.y - b.top, width: extra.area.width, height: extra.area.height }
    }
    const now = kind === 'area' ? extra.area ?? null : rectsOf(item)[0] ?? null
    const box = kind === 'text' && extra.range ? boxOf(extra.range.getBoundingClientRect()) : now
    item.page = box ? toPage(box) : null
    items.push(item)
    const mark: GuestMark = {
      id,
      kind,
      selector: selectorFor(el),
      ...(kind === 'text' ? { text: clip(scrubText((extra.text ?? '').replace(/\s+/g, ' ').trim()), MAX_TEXT) } : {}),
      ...(kind !== 'text' ? { snippet: snippetOf(el, kind === 'area') } : {}),
      ...(item.page ? { box: item.page } : {})
    }
    send({ type: 'mark', mark })
    schedule()
  }

  // The words you selected in Text mode become a mark (and the selection goes).
  function takeSelection(): void {
    const sel = win.getSelection()
    if (!sel || sel.isCollapsed || !sel.rangeCount) return
    const text = sel.toString().replace(/\s+/g, ' ').trim()
    if (!text) return
    const range = sel.getRangeAt(0).cloneRange()
    const node = range.commonAncestorContainer
    const el = node.nodeType === 1 ? (node as Element) : node.parentElement
    if (!el || el === host) return
    sel.removeAllRanges()
    addMark('text', el, { range, text })
  }

  // ---- Pointer and keys ----

  function onBlock(e: Event): void {
    if (mode === 'off' || !e.isTrusted) return
    const me = e as MouseEvent
    if (mode === 'text') {
      // Selecting works as usual; the page just doesn't see clicks (links stay put).
      if (e.type === 'click' || e.type === 'auxclick' || e.type === 'dblclick' || e.type === 'contextmenu') {
        e.preventDefault()
        e.stopImmediatePropagation()
      } else if (e.type === 'mouseup' || e.type === 'pointerup') {
        // Take it now, and once more just after in case the selection settles late.
        // Both events, in case one doesn't come (pens, touch); later calls find it taken.
        // The later call doesn't re-check the mode: Esc straight after selecting keeps the mark.
        e.stopImmediatePropagation()
        takeSelection()
        setTimeout(takeSelection, 0)
      } else if (e.type !== 'dragstart') e.stopImmediatePropagation()
      return
    }
    // Element and Area: nothing reaches the page.
    e.preventDefault()
    e.stopImmediatePropagation()
    if (mode === 'element' && e.type === 'click' && me.button === 0) {
      const el = pageElementAt(me.clientX, me.clientY)
      if (el) addMark('element', el, {})
    } else if (mode === 'area' && e.type === 'pointerdown' && me.button === 0) {
      drag = { x0: me.clientX, y0: me.clientY, x1: me.clientX, y1: me.clientY }
      try {
        glass?.setPointerCapture((e as PointerEvent).pointerId)
      } catch {
        // Not capturable; moves over the page still arrive.
      }
      schedule()
    } else if (mode === 'area' && (e.type === 'pointerup' || e.type === 'pointercancel') && drag) {
      drag.x1 = me.clientX
      drag.y1 = me.clientY
      const r = norm(drag)
      drag = null
      schedule()
      if (e.type === 'pointerup' && r.width >= MIN_AREA && r.height >= MIN_AREA) addMark('area', containerFor(r), { area: r })
    }
  }

  function onMove(e: Event): void {
    if (!e.isTrusted || mode === 'off') return
    const me = e as PointerEvent
    pointer = { x: me.clientX, y: me.clientY }
    hoverDirty = true
    if (drag) {
      drag.x1 = me.clientX
      drag.y1 = me.clientY
    }
    schedule()
  }

  function onLeave(e: Event): void {
    if ((e as PointerEvent).relatedTarget === null) {
      pointer = null
      schedule()
    }
  }

  // Wheel over the glass: scroll what's under the pointer (an inner panel, or the page).
  function onWheel(e: Event): void {
    if (!e.isTrusted || (mode !== 'element' && mode !== 'area')) return
    const we = e as WheelEvent
    let el = pageElementAt(we.clientX, we.clientY)
    const unit = we.deltaMode === 1 ? 16 : we.deltaMode === 2 ? win.innerHeight : 1
    while (el && el !== doc.body && el !== doc.documentElement) {
      const style = win.getComputedStyle(el)
      const canY = /(auto|scroll|overlay)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 1
      const canX = /(auto|scroll|overlay)/.test(style.overflowX) && el.scrollWidth > el.clientWidth + 1
      if ((canY && we.deltaY) || (canX && we.deltaX)) {
        e.preventDefault()
        el.scrollBy({ left: we.deltaX * unit, top: we.deltaY * unit })
        return
      }
      el = el.parentElement
    }
    // Otherwise the page itself scrolls as usual.
  }

  function onKey(e: Event): void {
    const ke = e as KeyboardEvent
    if (mode === 'off' || !e.isTrusted || ke.key !== 'Escape') return
    e.preventDefault()
    e.stopImmediatePropagation()
    setMode('off')
    send({ type: 'escape' })
  }

  function onScroll(): void {
    if (mode === 'off' && !items.length) return
    hoverDirty = true
    schedule()
  }

  const BLOCKED = ['pointerdown', 'mousedown', 'pointerup', 'pointercancel', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'touchstart', 'touchend', 'dragstart']
  for (const type of BLOCKED) win.addEventListener(type, onBlock, { capture: true, passive: false })
  win.addEventListener('pointermove', onMove, { capture: true, passive: true })
  win.addEventListener('pointerout', onLeave, { capture: true, passive: true })
  win.addEventListener('wheel', onWheel, { capture: true, passive: false })
  win.addEventListener('keydown', onKey, true)
  win.addEventListener('scroll', onScroll, { capture: true, passive: true })
  win.addEventListener('resize', onScroll, { passive: true })

  // ---- Commands from the main process ----

  function setMode(next: MarkupMode): void {
    if (!['off', 'element', 'area', 'text'].includes(next)) return
    mode = next
    drag = null
    hovered = null
    hoverDirty = true
    if (mode !== 'off') ensureHost()
    if (glass) {
      const covering = mode === 'element' || mode === 'area'
      css(glass, { 'pointer-events': covering ? 'auto' : 'none', cursor: mode === 'area' ? 'crosshair' : mode === 'element' ? 'pointer' : 'auto' })
    }
    schedule()
  }

  // The marks the window still has, in order. A brand-new mark the window
  // hasn't listed yet is kept for a moment (its list may be on the way).
  function syncMarks(ids: string[]): void {
    const now = Date.now()
    const keep = new Set(ids)
    items = items.filter((it) => {
      if (keep.has(it.id)) {
        it.confirmed = true
        return true
      }
      if (!it.confirmed && now - it.created < 3000) return true
      it.badge.remove()
      for (const b of it.boxes) b.remove()
      return false
    })
    items.sort((a, b) => (keep.has(a.id) ? ids.indexOf(a.id) : 1e9) - (keep.has(b.id) ? ids.indexOf(b.id) : 1e9))
    items.forEach((it, i) => {
      it.n = i + 1
      it.badge.textContent = String(it.n)
    })
    schedule()
  }

  function reveal(id: string): void {
    const it = items.find((x) => x.id === id)
    if (!it) return
    const r = rectsOf(it)[0]
    if (it.kind === 'element' && it.el?.isConnected) it.el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' })
    else if (it.kind === 'text' && it.range) {
      const node = it.range.startContainer
      const el = node.nodeType === 1 ? (node as Element) : node.parentElement
      el?.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' })
    } else if (r) win.scrollBy({ top: r.y + r.height / 2 - win.innerHeight / 2, left: 0, behavior: 'smooth' })
    try {
      it.badge.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.8)' }, { transform: 'scale(1)' }], { duration: 450, iterations: 3 })
      for (const b of it.boxes) b.animate([{ opacity: 1 }, { opacity: 0.2 }, { opacity: 1 }], { duration: 450, iterations: 3 })
    } catch {
      // No animations: it still scrolled there.
    }
  }

  function beginCapture(requestId: string): void {
    const geometry: CaptureGeometry = {
      viewport: { width: win.innerWidth, height: win.innerHeight },
      items: items.map((it) => ({
        id: it.id,
        rects: rectsOf(it).map((r) => ({ x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10, width: Math.round(r.width * 10) / 10, height: Math.round(r.height * 10) / 10 }))
      }))
    }
    capturing = true
    if (host) css(host, { display: 'none' })
    clearTimeout(restoreTimer)
    restoreTimer = setTimeout(endCapture, 5000)
    // Answer once a frame without the overlay has been drawn.
    let answered = false
    const answer = () => {
      if (answered) return
      answered = true
      send({ type: 'geometry', requestId, geometry })
    }
    win.requestAnimationFrame(() => win.requestAnimationFrame(answer))
    setTimeout(answer, 250)
  }

  function endCapture(): void {
    clearTimeout(restoreTimer)
    capturing = false
    if (host) css(host, { display: 'block' })
    schedule()
  }

  return {
    command(cmd: GuestCommand): void {
      if (!cmd || typeof cmd !== 'object') return
      if (cmd.type === 'mode') setMode(cmd.mode)
      else if (cmd.type === 'marks' && Array.isArray(cmd.ids)) syncMarks(cmd.ids.filter((x) => typeof x === 'string'))
      else if (cmd.type === 'reveal') reveal(String(cmd.id))
      else if (cmd.type === 'capture' && cmd.phase === 'begin') beginCapture(String(cmd.requestId))
      else if (cmd.type === 'capture') endCapture()
    },
    mode: () => mode,
    destroy(): void {
      for (const type of BLOCKED) win.removeEventListener(type, onBlock, { capture: true })
      win.removeEventListener('pointermove', onMove, { capture: true })
      win.removeEventListener('pointerout', onLeave, { capture: true })
      win.removeEventListener('wheel', onWheel, { capture: true })
      win.removeEventListener('keydown', onKey, true)
      win.removeEventListener('scroll', onScroll, { capture: true })
      win.removeEventListener('resize', onScroll)
      if (raf) win.cancelAnimationFrame(raf)
      host?.remove()
      host = null
      items = []
    }
  }
}
