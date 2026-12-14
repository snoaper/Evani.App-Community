// Should a click or key press on a whole card open its thread? One decision, kept pure so it can be tested.
// `onControl`: the target is (inside) a button, link, input, menu or [data-no-open] element, which keeps its own action.
// `inChild`: the target is inside a nested row that opens a thread by itself (it must not open twice).
export interface OpenTarget {
  onControl: boolean
  inChild?: boolean
  onSelf?: boolean // for keys: the card itself has focus, not something inside it
}

export const OPEN_CONTROL_SELECTOR = 'button, a, input, textarea, select, summary, dialog, [role="button"], [role="menu"], [data-no-open]'

export function shouldOpenOnClick(t: OpenTarget, selectionText = ''): boolean {
  if (t.onControl || t.inChild) return false
  return !selectionText.trim()
}

export function shouldOpenOnKey(t: OpenTarget, key: string): boolean {
  return !!t.onSelf && !t.onControl && !t.inChild && (key === 'Enter' || key === ' ')
}
