import { useRef, useState } from 'react'
import type { SentEditDraft, SentMessageView } from '../../../shared/sentMessageEdits'
import { api, errorText } from '../util'
import '../sentMessageEdits.css'
import Dictate from './Dictate'

interface Props {
  draft: SentEditDraft
  view?: SentMessageView
  onChange(draft: SentEditDraft): void
  onClose(): void
  onError(text: string): void
}
export default function SentMessageEditor({ draft, view, onChange, onClose, onError }: Props) {
  const pending = useRef(false)
  const [saving, setSaving] = useState(false)
  const expired = !view?.eligible || view.revision !== draft.revision
  const save = async () => {
    if (pending.current || expired) return
    pending.current = true; setSaving(true)
    try {
      await api.saveSentMessageEdit(draft.projectId, { token: draft.token, revision: draft.revision, text: draft.text, assignment: draft.selection })
      onClose()
    } catch (e) { onError(errorText(e)) }
    finally { pending.current = false; setSaving(false) }
  }
  // The edited words and their kept pictures go through the prompt engineer; its card (the same one a new
  // message gets) then relaunches the agent from this message when confirmed. Nothing changes before that.
  const engineer = async () => {
    if (pending.current || expired) return
    pending.current = true; setSaving(true)
    try {
      await api.editSentMessageWithEngineer(draft.projectId, { token: draft.token, revision: draft.revision, text: draft.text, assignment: draft.selection })
      onClose()
    } catch (e) { onError(errorText(e)) }
    finally { pending.current = false; setSaving(false) }
  }
  const cancel = async () => {
    if (pending.current) return
    try { await api.cancelSentMessageEdit(draft.projectId, draft.token); onClose() } catch (e) { onError(errorText(e)) }
  }
  return <div className="composer sent-editor" aria-label="Edit submitted message">
    <div className="sent-edit-heading">Editing an earlier message · your unsent draft stays below</div>
    <Dictate projectId={draft.projectId}><textarea data-slash={draft.projectId} aria-label="Revised message" disabled={saving} value={draft.text} onChange={(e) => onChange({ ...draft, text: e.target.value })} onKeyDown={(e) => {
      if (e.nativeEvent.isComposing) return
      if (e.key === 'Escape') { e.preventDefault(); void cancel() }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void (e.shiftKey ? engineer() : save()) }
    }} /></Dictate>
    {draft.images.length > 0 && <div className="muted small">{draft.images.length} original image attachment{draft.images.length === 1 ? '' : 's'} kept</div>}
    {expired && <div role="status">This reply finished or changed while you were editing. Your corrections are kept here. Copy them into the new-message box below to send as new work.</div>}
    <div className="sent-edit-actions">
      {draft.assignments.length > 0 && <label>Agent <select aria-label="Agent for this edited task" value={JSON.stringify(draft.selection ?? draft.assignment ?? null)} disabled={saving || expired} onChange={(e) => onChange({ ...draft, selection: e.target.value === JSON.stringify(draft.assignment ?? null) ? undefined : JSON.parse(e.target.value) ?? undefined })}>
        <option value={JSON.stringify(draft.assignment ?? null)}>Keep current agent</option>
        {draft.assignments.map((a) => <option key={JSON.stringify(a)} value={JSON.stringify(a)}>{a.label || `${a.worker} · ${a.model} · ${a.account}`}</option>)}
      </select></label>}
      <span className="sent-edit-buttons"><button className="text-button" disabled={saving} onClick={cancel}>Cancel edit</button>
      <button className="primary" disabled={saving || expired || !draft.text.trim()} onClick={engineer} title="Run the edited message through the prompt engineer, then relaunch the agent from it (Ctrl+Shift+Enter)">{saving ? 'Working…' : 'Relaunch with prompt engineer'}</button>
      <button disabled={saving || expired || !draft.text.trim()} onClick={save} title="Save the edited words as they are (Ctrl+Enter)">Save edit</button></span>
    </div>
  </div>
}
