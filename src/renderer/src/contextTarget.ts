// What a right-click landed on, for the window's right-click menu (the Rust
// shell builds it: rust-shell/shell/src/native/page_menu.rs). The shell asks
// window.__evaniContextTarget() just after the page's own contextmenu event:
//   zone      'editor' in the code editor (Monaco keeps its own menu),
//             'composer' in a message box that takes attachments, else 'page'
//   message   the chat message's full text, for "Copy message"
//   canAttach the box's picker can be used now
// and window.__evaniContextAttach() opens that box's own picker ("Attach a
// file…"), the same + button path. Nothing here reads or writes the clipboard.

// A chat message's element -> its whole text (ChatMessages.tsx sets it with messageCopyRef).
const messageTexts = new WeakMap<Element, string>()

/** A ref for a chat message's element: right-click > Copy message copies `text`. */
export function messageCopyRef(text: string): (el: HTMLElement | null) => void {
  return (el) => {
    if (el) messageTexts.set(el, text)
  }
}

const FRESH_MS = 3000
const PICKER = '[data-test="image-pick"] input[type="file"]'
// How far up from a text box to look for the box's own picker.
const BOX_DEPTH = 4

let last: { at: number; target: Element } | null = null

function messageOf(el: Element | null): string | undefined {
  for (let e = el; e; e = e.parentElement) {
    const text = messageTexts.get(e)
    if (text !== undefined) return text
  }
  return undefined
}

// The text box's own picker: the nearest one, and only if it is the only one
// that close (so a box without its own never borrows a neighbour's).
function pickerFor(el: Element): HTMLInputElement | null {
  let e: Element | null = el
  for (let i = 0; e && i < BOX_DEPTH; i++, e = e.parentElement) {
    const found = e.querySelectorAll<HTMLInputElement>(PICKER)
    if (found.length) return found.length === 1 ? found[0] : null
  }
  return null
}

function editable(el: Element): boolean {
  return el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !el.readOnly) || (el instanceof HTMLElement && el.isContentEditable)
}

export interface ContextTarget {
  zone: 'page' | 'composer' | 'editor'
  message?: string
  canAttach: boolean
}

export function describeTarget(target: Element): ContextTarget {
  if (target.closest('.monaco-editor')) return { zone: 'editor', canAttach: false }
  const box = editable(target) ? pickerFor(target) : null
  if (box) return { zone: 'composer', canAttach: !box.disabled }
  const message = messageOf(target)
  return message !== undefined ? { zone: 'page', message, canAttach: false } : { zone: 'page', canAttach: false }
}

declare global {
  interface Window {
    __evaniContextTarget?: () => ContextTarget | null
    __evaniContextAttach?: () => boolean
  }
}

export function startContextTarget(): void {
  window.addEventListener(
    'contextmenu',
    (e) => {
      last = e.target instanceof Element ? { at: Date.now(), target: e.target } : null
    },
    { capture: true, passive: true }
  )
  window.__evaniContextTarget = () => (last && Date.now() - last.at < FRESH_MS && last.target.isConnected ? describeTarget(last.target) : null)
  window.__evaniContextAttach = () => {
    const box = last && last.target.isConnected ? pickerFor(last.target) : null
    if (!box || box.disabled) return false
    box.click()
    return true
  }
}
