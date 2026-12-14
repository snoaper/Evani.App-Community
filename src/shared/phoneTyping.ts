// Typing in a Prompt engineer card on a phone with the keyboard up (owner, 21 Nov 2026: "that blue area needs to
// scroll up above the screen, and then what you're editing needs to be the text box, which is visible").
//
// Normally the card keeps its blue header, jump row and buttons in place and only its middle scrolls; with half the
// screen gone to the keyboard that middle is left a sliver. So while a box in the card has the focus AND a keyboard
// is up (the phone page marks <html data-keyboard="open">, renderer/src/remote/keyboard.ts), the card gets data-typing: it fills
// the room left above the keyboard (the message box stays above it too) and scrolls as one page (phone.css), the
// blue header and the jump row scroll away, the buttons wait below, and the box being edited is scrolled into view (shared/remotePhoneChat.ts
// typingScrollTop). When the keyboard goes or the box loses the focus, the card is exactly as before.
// The PC never sets data-keyboard, so the desktop card never changes.
// A plain function (no React here): the card starts it from its own useEffect, so the tests that render the card
// with a stand-in React and stand-ins for its components still work.
import { KEYBOARD_EVENT, typingScrollTop } from './remotePhoneChat'

const TEXT_INPUTS = new Set(['text', 'search', 'url', 'email', 'tel', 'number', 'password', ''])

function isTextEntry(el: Element | null): el is HTMLElement {
  if (el instanceof HTMLTextAreaElement) return !el.readOnly && !el.disabled
  if (el instanceof HTMLInputElement) return TEXT_INPUTS.has(el.type) && !el.readOnly && !el.disabled
  return el instanceof HTMLElement && el.isContentEditable
}

// Starts watching one card; returns the stop function (the card's effect clean-up).
export function watchPhoneTyping(card: HTMLElement): () => void {
  const focused = (): HTMLElement | null => {
    const el = document.activeElement
    return el && card.contains(el) && isTextEntry(el) ? (el as HTMLElement) : null
  }
  // The card's height: from where it starts down to the top of the keyboard (a little gap). Measured again until
  // it stops moving (the card growing can push the list above it up).
  const fit = () => {
    const vv = window.visualViewport
    const bottom = vv ? vv.offsetTop + vv.height : window.innerHeight
    for (let i = 0; i < 3; i++) {
      const room = `${Math.max(120, Math.floor(bottom - card.getBoundingClientRect().top - 6))}px`
      if (card.style.getPropertyValue('--pe-room') === room) break
      card.style.setProperty('--pe-room', room)
    }
  }
  const scroll = (field: HTMLElement, mode: 'focus' | 'keep') => {
    const c = card.getBoundingClientRect()
    const f = field.getBoundingClientRect()
    const pinned = card.querySelector<HTMLElement>('.pe-jump')
    const cs = getComputedStyle(field)
    const line = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4 || 20
    const top = card.scrollTop + f.top - c.top - card.clientTop
    card.scrollTop = typingScrollTop(
      {
        scrollTop: card.scrollTop,
        scrollMax: card.scrollHeight - card.clientHeight,
        view: card.clientHeight,
        stickyTop: pinned && getComputedStyle(pinned).position === 'sticky' ? pinned.offsetHeight : 0,
        fieldTop: top,
        fieldBottom: top + f.height,
        line
      },
      mode
    )
  }
  const update = (mode: 'focus' | 'keep') => {
    const field = focused()
    const typing = !!field && document.documentElement.dataset.keyboard === 'open'
    if (!typing) {
      if (card.dataset.typing === undefined) return
      delete card.dataset.typing
      card.style.removeProperty('--pe-room')
      card.scrollTop = 0
      return
    }
    const entering = card.dataset.typing === undefined
    card.dataset.typing = '1'
    fit()
    scroll(field, entering ? 'focus' : mode)
    // The browser may scroll the focused box itself once the page has resized: settle after it.
    requestAnimationFrame(() => {
      if (card.dataset.typing === undefined || focused() !== field) return
      fit()
      scroll(field, entering ? 'focus' : 'keep')
    })
  }
  const onFocusIn = () => update('focus')
  // Focus moving from one box in the card to another fires focusin there; leaving the card is seen after it moved.
  const onFocusOut = () => setTimeout(() => update('keep'), 0)
  const onKeyboard = () => update('focus')
  const onResize = () => update('keep')
  card.addEventListener('focusin', onFocusIn)
  card.addEventListener('focusout', onFocusOut)
  window.addEventListener(KEYBOARD_EVENT, onKeyboard)
  window.addEventListener('resize', onResize)
  window.visualViewport?.addEventListener('resize', onResize)
  update('focus')
  return () => {
    card.removeEventListener('focusin', onFocusIn)
    card.removeEventListener('focusout', onFocusOut)
    window.removeEventListener(KEYBOARD_EVENT, onKeyboard)
    window.removeEventListener('resize', onResize)
    window.visualViewport?.removeEventListener('resize', onResize)
    delete card.dataset.typing
    card.style.removeProperty('--pe-room')
  }
}
