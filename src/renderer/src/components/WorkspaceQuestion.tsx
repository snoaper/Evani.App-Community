import { useEffect, useRef, useState } from 'react'
import { api, errorText } from '../util'
import type { ChatItem } from '../../../shared/types'
import { branchText } from '../../../shared/workspaceQuestion'
import Dictate from './Dictate'
import './workspaceQuestion.css'

interface Props {
  projectId: string
  projectName: string
  mode: 'read' | 'text'
  initialText: string
  history?: readonly ChatItem[]
  hasAttachments: boolean
  onClose(): void
}

export function WorkspaceQuestion({ projectId, projectName, mode, initialText, history, hasAttachments, onClose }: Props) {
  const [question, setQuestion] = useState(initialText)
  const [snapshot] = useState(() => mode === 'text' ? branchText(history ?? []) : '')
  const [context, setContext] = useState('')
  const prompt = context ? 'Earlier conversation, for reference only:\n' + context + '\n\nCurrent question:\n' + question : question
  const [busy, setBusy] = useState(false)
  const [answer, setAnswer] = useState('')
  const [error, setError] = useState('')
  const active = useRef<string | null>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const reading = mode === 'read'

  useEffect(() => {
    const sheet = dialog.current!
    sheet.showModal()
    sheet.querySelector('textarea')?.focus()
    return () => {
      sheet.close()
      const requestId = active.current
      active.current = null
      if (requestId) void api.cancelWorkspaceQuestion(projectId, requestId).catch(() => {})
    }
  }, [projectId])

  async function ask() {
    if (active.current || !question.trim() || prompt.length > 32000) return
    const id = crypto.randomUUID()
    active.current = id
    setBusy(true)
    setError('')
    setAnswer('')
    try {
      const result = await api.askWorkspaceQuestion(projectId, id, mode, prompt)
      if (active.current === id) setAnswer(result)
    } catch (e) {
      if (active.current === id) setError(errorText(e))
    } finally {
      if (active.current === id) {
        active.current = null
        setBusy(false)
      }
    }
  }

  return (
    <dialog ref={dialog} className="modal workspace-question" data-test="workspace-question" aria-labelledby="question-title"
      onCancel={e => { e.preventDefault(); onClose() }} onKeyDown={e => e.stopPropagation()}>
      <h2 id="question-title">{reading ? 'Investigate only' : 'Temporary question'}</h2>
      <p>{reading ? `Read and search files in ${projectName}. File changes, other workers and connected apps are blocked.` :
        'Ask the project’s model using just the text below. File access and tools are off.'}</p>
      {snapshot && !context && !answer && <button type="button" className="text-button" disabled={busy}
        onClick={() => setContext(snapshot)}>Branch from recent chat</button>}
      {context && <details className="workspace-context">
        <summary>Recent text included with this question</summary>
        <div className="workspace-answer">{context}</div>
        <button type="button" disabled={busy} onClick={() => setContext('')}>Remove context</button>
      </details>}
      <label htmlFor="temporary-question">Question</label>
      <Dictate projectId={projectId}>
        <textarea id="temporary-question" rows={4} maxLength={32000} value={question} disabled={busy}
          placeholder={reading ? 'What is causing this issue?' : 'What would you like to know?'}
          onChange={e => { setQuestion(e.target.value); setAnswer(''); setError('') }}
          onKeyDown={e => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void ask()
            }
          }} />
      </Dictate>
      <p className="small muted">Evani discards this exchange when you close. Your chat draft stays separate.</p>
      {hasAttachments && <p className="context-warn small">Attachments stay in your chat draft.</p>}
      {prompt.length > 32000 && <p className="context-warn small">Shorten the question or remove context to stay within 32,000 characters.</p>}
      {answer && <div className="workspace-answer" role="status" tabIndex={0}>{answer}</div>}
      {error && <div className="error-line" role="alert">{error}</div>}
      <div className="row end">
        {answer && <button type="button" onClick={() => {
          setContext((context + '\n\nUser: ' + question + '\n\nAssistant: ' + answer).trim().slice(-16000))
          setQuestion('')
          setAnswer('')
          dialog.current?.querySelector('textarea')?.focus()
        }}>Ask a follow-up</button>}
        <button onClick={onClose}>{busy ? 'Stop and close' : 'Close'}</button>
        <button className="primary" disabled={busy || !question.trim() || prompt.length > 32000} onClick={() => void ask()}>
          {busy ? 'Working…' : reading ? 'Investigate' : 'Ask'}
        </button>
      </div>
    </dialog>
  )
}
