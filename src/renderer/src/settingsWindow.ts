// Scoped keyboard handling for Settings. Nested dialogs own their own keys.
export function bindSettingsWindow(root: HTMLElement, search: HTMLInputElement, read: () => { query: string; onClose: () => void }, clearSearch: () => void): () => void {
  const doc = root.ownerDocument
  const view = doc.defaultView!
  const opener = doc.activeElement as HTMLElement | null
  search.focus()
  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented) return
    const top = [...doc.querySelectorAll('.modal-backdrop')].at(-1)
    if (top && top !== root.closest('.modal-backdrop')) return
    if (e.key === 'Tab') {
      const controls = [...root.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])')]
        .filter(el => el.tabIndex >= 0 && !el.closest('[inert]') && el.getClientRects().length)
      const first = controls[0], last = controls.at(-1)
      if (first && ((!e.shiftKey && doc.activeElement === last) || (e.shiftKey && doc.activeElement === first) || !root.contains(doc.activeElement))) {
        e.preventDefault(); (e.shiftKey ? last : first)?.focus()
      }
      return
    }
    if (e.key !== 'Escape') return
    e.preventDefault()
    if (read().query && doc.activeElement === search) clearSearch()
    else read().onClose()
  }
  view.addEventListener('keydown', onKey)
  return () => {
    view.removeEventListener('keydown', onKey)
    if (opener?.isConnected) opener.focus()
  }
}
