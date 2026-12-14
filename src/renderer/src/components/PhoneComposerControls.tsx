import { useEffect, useRef, useState } from 'react'
import { api, errorText } from '../util'
import type { PhoneComposerApi, PhoneComposerChange, PhoneComposerView } from '../../../shared/remoteComposer'
import { PHONE_FILE_ACCEPT, phoneOldApp, phonePickProblem } from '../../../shared/remoteComposer'
import type { ImageAttach } from '../useImageAttach'

// The phone's message box (docs/remote.md, "The phone composer"). Both pieces stay folded so the chat keeps the
// screen: a round + beside the words opens Choose file / Choose photo / Take photo, and one quiet line under the
// box ("Model · Effort · Prompt engineer") opens the account, model and effort choices.
// A tap that can't open the picker (an Evani Remote app older than 1.4, a choice still being added) says why
// instead of doing nothing (shared/remoteComposer.ts, phonePickProblem).
export function PhoneAttachmentPicker({ attach }: { attach: ImageAttach }) {
  const oldApp = phoneOldApp(navigator.userAgent)
  const [open, setOpen] = useState(false)
  const blocked = (e: { preventDefault(): void }) => {
    const why = phonePickProblem(navigator.userAgent, attach.adding)
    if (why) { e.preventDefault(); attach.setError(why) }
  }
  return <>
    <button type="button" className="phone-attach-toggle" data-test="phone-attach-toggle" aria-expanded={open} aria-label={open ? 'Close attachments' : 'Attach a file or photo'} onClick={() => setOpen(v => !v)}>
      <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d={open ? 'M4 4l8 8M12 4l-8 8' : 'M8 3v10M3 8h10'} stroke="currentColor" strokeWidth="1.9" fill="none" strokeLinecap="round" /></svg>
    </button>
    {open && <div className="phone-attachment-actions" data-test="phone-attachment-actions">
      {(['Choose file', 'Choose photo', 'Take photo'] as const).map((label, index) => <label key={label} className="phone-pick" data-old-app={oldApp ? '1' : undefined} onClick={blocked}>
        {label}<input type="file" hidden accept={index === 0 ? PHONE_FILE_ACCEPT : 'image/png,image/jpeg,image/gif,image/webp'}
          capture={index === 2 ? 'environment' : undefined} multiple={index !== 2}
          onChange={e => { const files = Array.from(e.target.files || []); e.target.value = ''; setOpen(false); void attach.add(files) }} />
      </label>)}
      <small>Up to 5 pictures and 10 text, source or PDF files (10 MB each).</small>
      {oldApp && <small role="status">Update the Evani Remote app to attach files and photos here, or use your phone’s browser.</small>}
    </div>}
  </>
}

export default function PhoneComposerControls({ projectId, onBusy }: { projectId: string; onBusy: (busy: boolean) => void }) {
  const [view, setView] = useState<PhoneComposerView>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(false)
  const pending = useRef(false)
  const phone = api as unknown as PhoneComposerApi
  useEffect(() => {
    let live = true
    const refresh = () => { if (!pending.current) void phone.phoneComposer(projectId).then(v => { if (live) setView(v) }, e => { if (live) setError(errorText(e)) }) }
    refresh()
    const off = api.onStateChanged(refresh)
    window.addEventListener('focus', refresh)
    return () => { live = false; off(); window.removeEventListener('focus', refresh) }
  }, [projectId])
  const change = async (change: PhoneComposerChange) => {
    if (pending.current) return
    pending.current = true; onBusy(true); setBusy(true); setError('')
    try { setView(await phone.phoneComposer(projectId, change)) }
    catch (e) { setError(errorText(e)) }
    finally { pending.current = false; onBusy(false); setBusy(false) }
  }
  const model = view?.models.find(m => m.id === view.model)
  const summary = view ? [model?.name ?? 'Choose a model', model?.efforts.length && view.effort ? view.effort : '', view.engineer ? 'Prompt engineer on' : 'Prompt engineer off'].filter(Boolean).join(' · ') : 'Chat controls'
  return <div className="phone-composer-controls" data-open={open ? '1' : undefined} aria-label="Chat controls">
    <button type="button" className="phone-controls-toggle" data-test="phone-controls-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
      <span className="phone-controls-summary">{summary}</span>
      <span className="phone-controls-chevron" aria-hidden="true">{open ? '▴' : '▾'}</span>
    </button>
    {view && open && <>
      <label>Account<select aria-label="Chat account" value={view.account} disabled={busy} onChange={e => void change({ kind: 'account', value: e.target.value })}>
        {!view.accounts.some(a => a.id === view.account) && <option value={view.account}>Selected account unavailable</option>}
        {view.accounts.map(a => <option key={a.id} value={a.id} disabled={!!a.unavailable}>{a.label}{a.unavailable ? ` — ${a.unavailable}` : ''}</option>)}
      </select></label>
      <label>Chat model<select aria-label="Chat model" value={view.model} disabled={busy} onChange={e => void change({ kind: 'model', value: e.target.value })}>
        {!view.model && <option value="">Choose an available model</option>}
        {view.models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
      </select></label>
      {!!model?.efforts.length && <label>Effort<select aria-label="Chat effort" value={view.effort || ''} disabled={busy} onChange={e => void change({ kind: 'effort', value: e.target.value })}>
        {model.efforts.map(e => <option key={e} value={e}>{e}</option>)}
      </select></label>}
      <label className="phone-pe-toggle"><input type="checkbox" checked={view.engineer} disabled={busy} onChange={e => void change({ kind: 'engineer', value: e.target.checked })} />Prompt engineer</label>
      <small>Prompt engineer follows this chat model.</small>
    </>}
    {(error || view?.error) && <div className="error-line" role="alert">{error || view?.error}</div>}
  </div>
}
