import { useEffect } from 'react'

export default function LoadingDialog({ title, close }: { title: string; close: () => void }) {
  useEffect(() => {
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [close])
  return (
    <div className="modal-backdrop" onMouseDown={close}>
      <div className="modal" role="dialog" aria-label={title} aria-busy="true" onMouseDown={e => e.stopPropagation()}>
        <p role="status">Loading {title}…</p>
        <button onClick={close}>Cancel</button>
      </div>
    </div>
  )
}
