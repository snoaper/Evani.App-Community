// Is the chat ready to take a message? (src/main/chat.ts readiness, in words from shared/aiReady.ts
// that fit the accounts this person has: with Claude, the words it always had; with only ChatGPT,
// "needs a Claude account" and a Connect Claude button; a project on a model of your own names it.)
//   ChatStatusBadge   the chat header: Working / Ready / Starting… / Not signed in / Needs Claude / Stopped
//   ReadinessBanner   under the chat header when it can't start: the reason and Try again
//   ChatRetryLine     while it retries an engine that didn't answer (REPO-46): cause, try count, countdown and Stop
//   ClaudeReadyLine   the sidebar: the selected project's chat, at a glance
//   ShortcutSettings  Settings > General: the taskbar shortcut (src/main/shortcut.ts)

import { useEffect, useState } from 'react'
import type { AppState, ChatState, Project, ShortcutStatus } from '../../../shared/types'
import { retryLine, type ChatRetryView } from '../../../shared/chatRetry'
import { bannerReason, chatBadge, needsClaude, readyLine } from '../../../shared/aiReady'
import { api, errorText } from '../util'
import { openChat, useChat } from '../chatStore'
import { openAccountChooser, openConnectAi, useAiSetup } from '../aiSetup'
import {useAiAccounts} from '../aiAccountStore'
import {AccountReconnect,reconnectAccount} from './AccountReconnect'
import '../launcher.css'

// Start the orchestrator again (same conversation): "Try again".
async function tryAgain(projectId: string, onError: (text: string) => void): Promise<void> {
  try {
    await api.restartChat(projectId)
    await openChat(projectId)
  } catch (e) {
    onError(errorText(e))
  }
}

export function ChatStatusBadge({ project, chat, onError }: { project: Project; chat: ChatState | undefined; onError: (text: string) => void }) {
  const ai = useAiSetup(project)
  const reconnect=reconnectAccount(project,chat?.readiness,useAiAccounts())
  const { text, tone, title } = chatBadge(!!chat?.busy, chat?.readiness, !!chat?.connected, ai)
  const failed = chat?.readiness?.state === 'error'
  const connect = needsClaude(ai, chat?.readiness, !!chat?.connected)
  if(reconnect)return <><span className="status bad">{reconnect.provider==='claude'?'Claude':'ChatGPT'} sign-in required</span><AccountReconnect project={project} account={reconnect}/></>
  // Needs Claude: the banner under the bar says why, with the Connect Claude button, so the bar
  // adds nothing (the project's name keeps its room in a narrow chat). Before the chat has tried
  // to start there is no banner yet: the badge itself is the button.
  if (connect) {
    if (bannerReason(chat?.readiness, !!chat?.connected, ai)) return null
    return (
      <button type="button" className={`status ${tone} status-button`} data-test="chat-connect-claude" onClick={() => ai.openAiKeyOnly ? openConnectAi() : openAccountChooser(project.id)} title={title}>
        {text}
      </button>
    )
  }
  return (
    <>
      <span className={`status${tone ? ` ${tone}` : ''}`} title={title}>
        {text}
      </span>
      {chat && (!chat.connected || failed) && (
        <button className="primary" onClick={() => tryAgain(project.id, onError)} title="Start the orchestrator again; it continues the same conversation">
          {failed ? 'Try again' : 'Start again'}
        </button>
      )}
    </>
  )
}

export function ReadinessBanner({ chat, project, projectId }: { chat: ChatState | undefined; project?: Pick<Project, 'id' | 'accountId' | 'chatProvider' | 'chatAccount'> | null; projectId?: string }) {
  const ai = useAiSetup(project)
  const reconnect=reconnectAccount(project,chat?.readiness,useAiAccounts())
  const id = project?.id ?? projectId
  if (chat?.readiness?.state === 'starting' && chat.readiness.retry && id) return <ChatRetryLine projectId={id} view={chat.readiness.retry} />
  // After the owner's Stop the retry box is gone and the message itself says "Not answered: you stopped the retries"
  // with its own Try again: no second box above it saying the same (REPO-46). Without such a message the banner stays.
  if (chat?.readiness?.retryStopped && chat.items.some((i) => i.kind === 'user' && i.unanswered)) return null
  if(reconnect&&project)return <div className="readiness-banner" role="status"><span>{reconnect.provider==='claude'?'Claude':'ChatGPT'} sign-in needs reconnecting for {reconnect.label}. Your Evani sign-in is separate.</span><AccountReconnect project={project} account={reconnect}/></div>
  const reason = bannerReason(chat?.readiness, !!chat?.connected, ai)
  if (!reason) return null
  return (
    <div className="readiness-banner" role="status">
      <span>⚠ {reason}</span>
      {needsClaude(ai, chat?.readiness, !!chat?.connected) && (
        <button className="primary" data-test="banner-connect-claude" onClick={() => !ai.openAiKeyOnly && project ? openAccountChooser(project.id) : openConnectAi()} title={reason}>
          {ai.openAiKeyOnly ? 'Connect Claude' : 'Choose account'}
        </button>
      )}
    </div>
  )
}

// The engine didn’t answer and Evani.App is trying again by itself (REPO-46): what is wrong, the try count, the
// countdown to the next try, and Stop. It clears by itself once the engine answers. Long words shorten with "…" and
// a tooltip; the count, countdown and Stop never shrink (OWN-06).
export function ChatRetryLine({ projectId, view }: { projectId: string; view: ChatRetryView }) {
  const [now, setNow] = useState(() => Date.now())
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const line = retryLine(view, now)
  const stop = async () => {
    setStopping(true)
    setError('')
    try {
      await api.stopChatRetry(projectId)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setStopping(false)
    }
  }
  return (
    <div className={`readiness-banner chat-retry`} role="status" aria-live="polite" data-test="chat-retry" data-cause={view.cause} title={line.text}>
      <span className="chat-retry-dot" aria-hidden="true" />
      <span className="chat-retry-text" data-test="chat-retry-text">{line.head}</span>
      <span className="chat-retry-count" data-test="chat-retry-count">{line.tries}</span>
      {line.next && <span className="chat-retry-next" data-test="chat-retry-next">{line.next}</span>}
      {error && <span className="error-line chat-retry-error" title={error}>{error}</span>}
      <button type="button" className="chat-retry-stop" data-test="chat-retry-stop" disabled={stopping} onClick={stop} title="Stop trying. Your message stays in the chat, marked not answered; Try again sends it.">
        {stopping ? 'Stopping…' : 'Stop'}
      </button>
    </div>
  )
}

export function ClaudeReadyLine({ state }: { state: AppState }) {
  const project = state.projects.find((p) => p.id === state.selectedProjectId) ?? null
  const chat = useChat(project?.id)
  const ai = useAiSetup(project)
  const reconnect=reconnectAccount(project,chat?.readiness,useAiAccounts())
  const [error, setError] = useState('')
  if (!project) return null
  const line = readyLine(project.name, chat?.readiness, !!chat?.connected, ai)
  return (
    <div className={`claude-ready ${line.tone}`} data-tour="claude-status" data-ai-mix={ai.mix} title={line.title}>
      <span className="claude-ready-dot" />
      <span className="ellipsis">{reconnect?`${reconnect.provider==='claude'?'Claude':'ChatGPT'} sign-in required · ${reconnect.label}`:line.text}</span>
      {reconnect?<AccountReconnect project={project} account={reconnect}/>:line.action && (
        <button className="text-button" data-test="claude-ready-action" onClick={() => (line.action === 'choose-account' ? openAccountChooser(project.id) : line.action === 'connect' ? openConnectAi() : tryAgain(project.id, setError))}>
          {line.actionLabel}
        </button>
      )}
      {error && <span className="error-line">{error}</span>}
    </div>
  )
}

export function ShortcutSettings() {
  const [status, setStatus] = useState<ShortcutStatus | null>(null)
  const [desktop, setDesktop] = useState(false)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    api.shortcutStatus().then((s) => {
      setStatus(s)
      setDesktop(!!s.desktop)
    }, (e) => setError(errorText(e)))
  }, [])

  const create = async () => {
    setWorking(true)
    setError('')
    try {
      setStatus(await api.createShortcut(desktop))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setWorking(false)
    }
  }

  const start = status?.startMenu
  const fine = !!start?.exists && !start.problem
  return (
    <div className="shortcut-settings">
      <div className="row">
        <button onClick={create} disabled={working || !status || !!status.unavailable}>
          {working ? 'Creating…' : fine ? 'Re-create Evani.App shortcut' : 'Create Evani.App shortcut'}
        </button>
        <label className="checkbox">
          <input type="checkbox" checked={desktop} onChange={(e) => setDesktop(e.target.checked)} />
          <span>Also on the desktop</span>
        </label>
      </div>
      <p className="muted small">
        {!status
          ? 'Checking for the shortcut…'
          : status.unavailable
            ? status.unavailable
            : fine
              ? 'Shortcut exists ✓ — right-click Evani.App in Start and choose Pin to taskbar. One click then opens Evani.App (or brings it forward) with the chat ready.'
              : start?.exists
                ? `The shortcut in Start needs fixing: ${start.problem}. Create it again.`
                : 'Adds Evani.App to the Start menu. Then right-click it in Start and choose Pin to taskbar (Windows doesn’t let apps pin themselves).'}
      </p>
      {error && <div className="error-line">{error}</div>}
    </div>
  )
}
