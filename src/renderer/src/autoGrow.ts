// Grow a message box with its text, up to a limit (the composers in the orchestrator, thread and web chats share this).
// A textarea is overflow-y:auto by default; on macOS (classic scrollbars) a sub-pixel scrollHeight/clientHeight
// rounding difference then shows a scrollbar thumb on an empty or one-line box. So the box is overflow-y:hidden while the
// text fits, and scrolls (a normal system scrollbar, only when needed) once it reaches the limit.
export const COMPOSER_MAX_HEIGHT = 240

type GrowBox = { style: { height: string; overflowY: string }; scrollHeight: number }

export function autoGrow(el: GrowBox, max: number = COMPOSER_MAX_HEIGHT): void {
  el.style.overflowY = 'hidden'
  el.style.height = 'auto'
  const wanted = el.scrollHeight
  const over = wanted > max
  el.style.height = `${over ? max : wanted}px`
  el.style.overflowY = over ? 'auto' : 'hidden'
}
