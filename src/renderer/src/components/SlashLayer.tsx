// "/" in a message box (src/shared/slashPicker.ts), for every box in the app, from ONE place. A box opts in with a
// `data-slash` attribute on its textarea (its value may be the project the box belongs to; empty means the project on
// screen). Type / at the start of the box or after a space and a list of the MCP servers and plugins switched on in the
// MCP & plugins tab (plus Claude Code's own commands) comes up above the box; keep typing to narrow it; Up/Down, Enter
// or Tab, or a click, picks one; Esc closes it. A pick is written into the box as plain text ("/name").
//
// How it stays out of the boxes' way: it listens on the whole document (capture phase), so no box needs handlers of its
// own, and a pick goes in through the browser's own value setter plus an `input` event, so the box's onChange runs as if
// the words were typed (the same way dictation types). The dictation mic is not touched. The list is read from the
// MCP & plugins tab's own views each time a "/" starts (main/slashRegistry.ts), so what the tab shows is what is offered,
// with no restart needed. Styles: the "@" list's (mention.css).

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { filterSlashItems, insertSlash, slashItemsFrom, slashTrigger, SLASH_KIND_LABEL, type SlashItem, type SlashTrigger } from '../../../shared/slashPicker'
import { api } from '../util'
import '../mention.css'

interface View {
  el: HTMLTextAreaElement
  trigger: SlashTrigger
  matches: SlashItem[]
  index: number
  rect: { left: number; top: number; bottom: number; width: number }
}

const FRESH_MS = 1500
const SELECTOR = 'textarea[data-slash]'

// The textarea's value, written the way a person's typing would be seen by React (its onChange runs).
function writeValue(el: HTMLTextAreaElement, text: string, caret: number): void {
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  if (set) set.call(el, text)
  else el.value = text
  el.setSelectionRange(caret, caret)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.setSelectionRange(caret, caret)
}

const describe = (it: SlashItem): string => `${SLASH_KIND_LABEL[it.kind]} ${it.name}. ${it.description}`

export default function SlashLayer() {
  const listId = useId()
  const [view, setView] = useState<View | null>(null)
  const viewRef = useRef<View | null>(null)
  const items = useRef<SlashItem[]>([])
  const loaded = useRef<{ pid: string; at: number } | null>(null)
  const loading = useRef<string | null>(null)
  const closed = useRef<{ el: Element; start: number } | null>(null)
  const selected = useRef<{ id: string; at: number } | null>(null)

  const show = useCallback((v: View | null) => {
    viewRef.current = v
    setView(v)
  }, [])

  // The project a box belongs to: its data-slash, else the project on screen.
  const projectOf = useCallback(async (el: HTMLElement): Promise<string> => {
    const own = el.getAttribute('data-slash')
    if (own) return own
    const now = Date.now()
    if (selected.current && now - selected.current.at < 3000) return selected.current.id
    const id = (await api.getState().catch(() => null))?.selectedProjectId ?? ''
    selected.current = { id, at: now }
    return id
  }, [])

  const refresh = useCallback(
    (el: Element | null) => {
      if (!(el instanceof HTMLTextAreaElement) || !el.matches(SELECTOR) || el.readOnly || el.disabled || el.selectionStart !== el.selectionEnd) return show(null)
      const trigger = slashTrigger(el.value, el.selectionStart ?? 0)
      if (!trigger) {
        closed.current = null
        return show(null)
      }
      if (closed.current && closed.current.el === el && closed.current.start === trigger.start) return show(null)
      const matches = filterSlashItems(items.current, trigger.query)
      if (!matches.length) return show(null)
      const r = el.getBoundingClientRect()
      const before = viewRef.current
      const same = before && before.el === el && before.trigger.start === trigger.start && before.trigger.query === trigger.query
      show({ el, trigger, matches, index: same ? Math.min(before.index, matches.length - 1) : 0, rect: { left: r.left, top: r.top, bottom: r.bottom, width: r.width } })
    },
    [show]
  )

  // The list is read fresh when a "/" starts (and at most every 1.5 s while one stays open), so a server or plugin switched on,
  // off, added or removed in the tab is reflected without a restart.
  const load = useCallback(
    async (el: HTMLTextAreaElement) => {
      const pid = await projectOf(el)
      const at = loaded.current
      if (at && at.pid === pid && Date.now() - at.at < FRESH_MS) return
      if (loading.current === pid) return
      loading.current = pid
      try {
        const reg = await api.slashRegistry?.(pid)
        if (reg) {
          items.current = slashItemsFrom(reg)
          loaded.current = { pid, at: Date.now() }
        }
      } catch {
        // Keep what was there; the box works as before.
      } finally {
        loading.current = null
      }
      if (document.activeElement === el) refresh(el)
    },
    [projectOf, refresh]
  )

  const pick = useCallback(
    (item: SlashItem) => {
      const v = viewRef.current
      if (!v) return
      const r = insertSlash(v.el.value, v.trigger, item.tag)
      closed.current = { el: v.el, start: v.trigger.start }
      show(null)
      writeValue(v.el, r.text, r.caret)
      v.el.focus()
    },
    [show]
  )

  useEffect(() => {
    let lastStart: { el: Element; start: number } | null = null
    const check = (el: Element | null) => {
      refresh(el)
      // A new "/" (another box, or another place in this one): read the list again.
      const v = viewRef.current
      const trig = el instanceof HTMLTextAreaElement && el.matches(SELECTOR) ? slashTrigger(el.value, el.selectionStart ?? 0) : null
      if (!trig) {
        lastStart = null
        return
      }
      if (!lastStart || lastStart.el !== el || lastStart.start !== trig.start || !v) {
        lastStart = { el: el!, start: trig.start }
        void load(el as HTMLTextAreaElement)
      } else if (Date.now() - (loaded.current?.at ?? 0) > FRESH_MS) void load(el as HTMLTextAreaElement)
    }
    const onInput = (e: Event) => check(e.target as Element)
    // A click on a row of the list is a pick (its own handler), not a reason to look at the box again.
    const onCaret = (e: Event) => {
      if ((e.target as Element | null)?.closest?.('.slash-menu')) return
      check(e.target as Element)
    }
    const onFocusOut = () => show(null)
    const onReposition = () => {
      if (viewRef.current) refresh(viewRef.current.el)
    }
    const onKey = (e: KeyboardEvent) => {
      const v = viewRef.current
      if (!v || e.target !== v.el || e.isComposing) return
      const stop = () => {
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        stop()
        const next = (v.index + (e.key === 'ArrowDown' ? 1 : v.matches.length - 1)) % v.matches.length
        show({ ...v, index: next })
      } else if ((e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) || (e.key === 'Tab' && !e.shiftKey)) {
        stop()
        pick(v.matches[v.index])
      } else if (e.key === 'Escape') {
        // Closes the list only: the message stays, and nothing else hears this Esc.
        stop()
        closed.current = { el: v.el, start: v.trigger.start }
        show(null)
      }
    }
    const onKeyUp = (e: KeyboardEvent) => {
      // Moving the caret (arrows sideways, Home, End) can move it into or out of a "/tag".
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) onCaret(e)
    }
    document.addEventListener('input', onInput, true)
    document.addEventListener('click', onCaret, true)
    document.addEventListener('keyup', onKeyUp, true)
    document.addEventListener('focusin', onCaret, true)
    document.addEventListener('focusout', onFocusOut, true)
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('scroll', onReposition, true)
    window.addEventListener('resize', onReposition)
    return () => {
      document.removeEventListener('input', onInput, true)
      document.removeEventListener('click', onCaret, true)
      document.removeEventListener('keyup', onKeyUp, true)
      document.removeEventListener('focusin', onCaret, true)
      document.removeEventListener('focusout', onFocusOut, true)
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('scroll', onReposition, true)
      window.removeEventListener('resize', onReposition)
    }
  }, [refresh, load, pick, show])

  // Keep the row the arrows are on in view.
  useEffect(() => {
    if (view) document.getElementById(`${listId}-o${view.index}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [view?.index, view?.trigger.query, listId]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!view) return null
  const width = Math.min(420, Math.max(240, window.innerWidth - 16))
  const left = Math.max(8, Math.min(view.rect.left, window.innerWidth - width - 8))
  const above = view.rect.top > 200
  const style = above ? { left, width, bottom: window.innerHeight - view.rect.top + 8 } : { left, width, top: view.rect.bottom + 8 }
  const active = view.matches[view.index]
  return createPortal(
    <>
      <div className="mention-menu slash-menu" id={listId} role="listbox" aria-label="MCP servers and plugins you can use" data-test="slash-menu" style={style} onMouseDown={(e) => e.preventDefault()}>
        {view.matches.map((it, i) => (
          <div
            key={`${it.kind}:${it.tag}`}
            id={`${listId}-o${i}`}
            role="option"
            aria-selected={i === view.index}
            className={i === view.index ? 'mention-option active' : 'mention-option'}
            data-test="slash-option"
            data-kind={it.kind}
            title={it.description}
            onMouseMove={() => i !== view.index && show({ ...view, index: i })}
            onClick={() => pick(it)}
          >
            <span className="mention-name">/{it.tag}</span>
            <span className={`mention-status slash-kind is-${it.kind}`} data-test="slash-kind">{SLASH_KIND_LABEL[it.kind]}</span>
            <span className="mention-path">{it.description}</span>
          </div>
        ))}
      </div>
      <span className="mention-live" role="status" aria-live="polite">
        {`${describe(active)}, ${view.index + 1} of ${view.matches.length}.`}
      </span>
    </>,
    document.body
  )
}
