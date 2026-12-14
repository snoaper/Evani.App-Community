// The phone page and the on-screen keyboard (docs/remote.md). Chrome on Android shrinks the page itself
// (the viewport meta says interactive-widget=resizes-content); an iPhone only shrinks the visual viewport.
// This sets --remote-kb to what the keyboard covers there, so the message box and a Prompt engineer card's
// buttons (phone.css: .remote-app height) stay above it. Rule in shared/remotePhoneChat.ts keyboardInset.
// It also marks the page while a keyboard is up (<html data-keyboard="open">, with an `evani-remote-keyboard`
// event on each change), so a Prompt engineer card being typed in can let its blue header scroll away
// (shared/phoneTyping.ts). Rule: shared/remotePhoneChat.ts keyboardOpen.
import { KEYBOARD_EVENT, caretAtEnd, keyboardInset, keyboardOpen } from '../../../shared/remotePhoneChat'

// The page shrinking for the keyboard also shrinks a box that has the focus (its max-height is a share of the
// screen), and the browser leaves the box scrolled where it was: the line being typed can end up out of sight
// (owner, 21 Nov 2026: "you can't see what you're editing"). Typing at the end of the words, as you nearly always
// are, the box scrolls back to its end once the page has its new size. A caret elsewhere is left to the browser.
function keepTypingInView(): void {
  const el = document.activeElement
  if (!(el instanceof HTMLTextAreaElement) || !caretAtEnd(el.selectionStart, el.selectionEnd, el.value.length)) return
  requestAnimationFrame(() => {
    if (document.activeElement === el && el.scrollHeight > el.clientHeight) el.scrollTop = el.scrollHeight
  })
}

export function watchKeyboard(): void {
  const vv = window.visualViewport
  if (!vv) return
  // The tallest the page has been at this width: shorter than that by a keyboard's worth means a keyboard is up.
  let width = window.innerWidth
  let tallest = window.innerHeight
  const apply = () => {
    keepTypingInView()
    const inset = keyboardInset(window.innerHeight, vv.height, vv.offsetTop)
    document.documentElement.style.setProperty('--remote-kb', `${inset}px`)
    if (window.innerWidth !== width) {
      width = window.innerWidth
      tallest = window.innerHeight
    }
    tallest = Math.max(tallest, window.innerHeight)
    const open = keyboardOpen(tallest, window.innerHeight, inset)
    const root = document.documentElement
    if (open === (root.dataset.keyboard === 'open')) return
    if (open) root.dataset.keyboard = 'open'
    else delete root.dataset.keyboard
    window.dispatchEvent(new Event(KEYBOARD_EVENT))
  }
  vv.addEventListener('resize', apply)
  vv.addEventListener('scroll', apply)
  // The window can change size after the visual viewport did (the Android app shrinking the page for its
  // keyboard, a rotation): a stale inset would leave the page cut short or, once it's gone, too tall.
  window.addEventListener('resize', apply)
  window.addEventListener('orientationchange', apply)
  apply()
}
