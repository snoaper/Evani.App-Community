// The chat side for a web chat (src/main/webChats.ts): a plain chat that's also
// at claude.ai/code and in the Claude phone app. Messages typed there show here
// too, marked "From the web". Smaller than the orchestrator's ChatPanel: no
// queue, prompt engineer, schedules or account controls.

import { useEffect, useRef, useState } from 'react'
import ThemeToggle from './ThemeToggle'
import { autoGrow } from '../autoGrow'
import type { PermissionModeName, Project, WebChat } from '../../../shared/types'
import { MODEL_LABEL } from '../../../shared/workers'
import { api, errorText } from '../util'
import { openWebChat, useChat } from '../chatStore'
import { ReadinessBanner } from './ClaudeStatus'
import ChatMessages from './ChatMessages'
import { WebIcon } from './ChatIcons'
import Dictate from './Dictate'
import ReplyChips from './ReplyChips'
import { takeReplyQuotes, useFocusOnReply } from '../replyStore'
import { quoteImages, withQuotes } from '../../../shared/replyQuote'
import { useImageAttach } from '../useImageAttach'
import { AttachError, DropHint, ImagePickButton, ImageThumbs } from './ImageAttach'

// Unsent text per web chat (apart from the orchestrators' drafts).
const DRAFTS_KEY = 'vibedeck:webDrafts'

const MODES: { value: PermissionModeName; label: string }[] = [
  { value: 'default', label: 'Ask permissions' },
  { value: 'acceptEdits', label: 'Accept edits' },
  { value: 'plan', label: 'Plan mode' },
  { value: 'bypassPermissions', label: 'Bypass permissions' }
]

// Where it stands on claude.ai, from Remote Control's state.
function remoteLabel(connected: boolean, state: string | undefined): { text: string; tone: string; title: string } {
  if (!connected) return { text: 'Stopped', tone: '', title: 'Not running: start it to chat here and on claude.ai' }
  if (state === 'connected') return { text: 'On claude.ai', tone: 'ok', title: 'Open at claude.ai/code or in the Claude phone app; messages go both ways' }
  if (state === 'failed') return { text: 'Not on claude.ai', tone: 'bad', title: "Couldn't connect to claude.ai; it still works here" }
  if (state === 'reconnecting') return { text: 'Reconnecting…', tone: '', title: 'Reconnecting to claude.ai' }
  return { text: 'Connecting…', tone: '', title: 'Putting this chat on claude.ai' }
}

interface Props {
  web: WebChat
  project: Project | null // its project; null for an earlier one with no project (see LobbyPanel.tsx)
}

export default function WebChatPanel({ web, project }: Props) {
  const chat = useChat(web.id)
  const [drafts, setDrafts] = useState<Record<string, string>>(() => {
    try {
      return JSON.parse(localStorage.getItem(DRAFTS_KEY) || '{}')
    } catch {
      return {}
    }
  })
  useEffect(() => {
    try {
      localStorage.setItem(DRAFTS_KEY, JSON.stringify(Object.fromEntries(Object.entries(drafts).filter(([, t]) => t.trim()))))
    } catch {
      // Drafts are a convenience.
    }
  }, [drafts])
  const attach = useImageAttach()
  const [error, setError] = useState('')
  const input = useRef<HTMLTextAreaElement>(null)
  const replyKey = `web:${web.id}`
  useFocusOnReply(replyKey, input)
  const draft = drafts[web.id] ?? ''
  const setDraft = (text: string) => setDrafts((d) => ({ ...d, [web.id]: text }))

  // Open (and if needed start) this web chat.
  useEffect(() => {
    setError('')
    openWebChat(web.id).catch((e) => setError(errorText(e)))
    input.current?.focus()
  }, [web.id])

  useEffect(() => {
    const el = input.current
    if (!el) return
    autoGrow(el)
  }, [draft])

  const send = async () => {
    if (attach.adding || (!draft.trim() && !attach.images.length)) return
    const quotes = takeReplyQuotes(replyKey)
    const text = withQuotes(quotes, draft)
    const mine = attach.payload()
    const images = [...mine, ...quoteImages(quotes)]
    setDraft('')
    attach.clear()
    setError('')
    try {
      await api.sendWebChat(web.id, text, images)
    } catch (e) {
      // Nothing was sent: put the message and its pictures back.
      setError(errorText(e))
      setDraft(draft)
      attach.addAttachments(mine)
    }
  }

  const busy = !!chat?.busy
  const connected = !!chat?.connected
  const remote = remoteLabel(connected, chat?.remoteState)
  const url = chat?.remoteUrl ?? web.remote?.url
  const hasDraft = !!draft.trim() || attach.images.length > 0

  return (
    <div className={`chat img-drop${attach.drop.over ? ' drop-over' : ''}`} {...attach.drop.props}>
      <DropHint attach={attach} />
      <div className="toolbar">
        <div className="toolbar-title">
          <WebIcon />
          <strong className="ellipsis">{web.title}</strong>
          <span className="muted">Web chat · {project ? project.name : 'Earlier chat'}</span>
        </div>
        <span className={`status remote${remote.tone ? ` ${remote.tone}` : ''}`} title={remote.title}>
          {remote.text}
        </span>
        {url && (
          <a className="text-button" href={url} target="_blank" rel="noreferrer" title={url}>
            Open on claude.ai
          </a>
        )}
        {connected && <span className={`status${busy ? ' busy' : ''}`}>{busy ? 'Working…' : 'Ready'}</span>}
        {!connected && chat && (
          <button
            className="primary"
            title="Start it again: it continues the same conversation, on claude.ai too"
            onClick={() => api.restartWebChat(web.id).then(() => openWebChat(web.id)).catch((e) => setError(errorText(e)))}
          >
            Start
          </button>
        )}
        <ThemeToggle />
      </div>
      <ReadinessBanner chat={chat} projectId={web.id} />

      <ChatMessages
        items={chat?.items ?? []}
        busySince={busy ? chat?.busySince : undefined}
        emptyText={`Chat about anything${project ? ` in ${project.name}` : ''}. This chat is also at claude.ai/code and in the Claude app on your phone: carry on from either while Evani.App is running, and their messages show here.`}
        onPermission={(id, allow) => (allow === 'freely' || allow === 'once' || allow === 'app-wide' ? api.answerKeyChoice(web.id, id, allow) : api.answerPermission(web.id, id, allow !== false))}
        memoryKey={`webchat:${web.id}`}
        projectId={project?.id}
        projectRoot={project?.path}
        replyKey={replyKey}
      />

      <div className="composer-wrap">
        {error && <div className="error-line">{error}</div>}
        <AttachError attach={attach} />
        <div className="composer">
          <ReplyChips threadKey={replyKey} />
          <ImageThumbs attach={attach} />
          <Dictate>
            <textarea
              ref={input}
              data-slash=""
              rows={1}
              placeholder={busy ? 'Steer Claude now (Enter)…' : 'Message this web chat…'}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  send()
                }
              }}
              onPaste={attach.onPaste}
            />
          </Dictate>
          <div className="composer-bar">
            <ImagePickButton attach={attach} />
            <select
              className="bare-select"
              value={chat?.permissionMode ?? 'default'}
              onChange={(e) => api.setPermissionMode(web.id, e.target.value as PermissionModeName)}
              title="How this chat asks before using tools"
            >
              {MODES.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
            <span className="spacer" />
            <span className="muted small">{MODEL_LABEL}</span>
            {(!busy || hasDraft) && (
              <button className="send" title={busy ? 'Steer: send now; Claude reads it at its next step (Enter)' : 'Send (Enter)'} disabled={!hasDraft || attach.adding} onClick={send}>
                ↑
              </button>
            )}
            {busy && (
              <button className="send stop" title="Stop the current reply" onClick={() => api.interrupt(web.id)}>
                ■
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
