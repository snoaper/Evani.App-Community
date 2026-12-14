// Keeping conversations short (src/shared/autoTidy.ts) and the project map
// (src/shared/projectMap.ts), in two small header menus:
//   ChatMenu        the chat header's "⋯": when to tidy this project's chat, and
//                   "New conversation with handoff…" (opens HandoffSheet above the message box, which asks first and then
//                   works in the background: src/shared/handoffSheet.ts), and "Restart chat" (the orchestrator starts
//                   again on the same conversation with the current MCP servers and plugins: src/shared/chatRestart.ts)
//   ProjectMenu     the Threads header's "⋯": the folder (Copy path, Open folder),
//                   usage, the goal (Edit goal), Create / Refresh project map

import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { AppState, ChatState, Project, Settings } from '../../../shared/types'
import { TIDY_CHOICES, normalizeTidyPercent, tidyLabel, tidyPercentOf } from '../../../shared/autoTidy'
import { MAP_REL } from '../../../shared/projectMap'
import { goalOf } from '../../../shared/projectGoal'
import { SHORT_TTL_TEXT, keepWarmLine, type KeepWarmStatus } from '../../../shared/cacheWarmth'
import { EDIT_GOAL_EVENT } from './ProjectGoal'
import { api, errorText } from '../util'
import { openHandoff, useHandoff } from '../handoffStore'
import { handoffBusy } from '../../../shared/handoffSheet'
import { RESTART_CHAT_LABEL, RESTART_CHAT_TIP, restartChatBlock, type ChatRestartFacts } from '../../../shared/chatRestart'
import { openChat } from '../chatStore'
import './conversation.css'

// A "⋯" button with a dropdown that closes on a click elsewhere or Escape.
function HeaderMenu({ title, children, open, setOpen, 'data-tour': tour }: { title: string; children: ReactNode; open: boolean; setOpen: (open: boolean) => void; 'data-tour'?: string }) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false)
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
  return (
    <div className="header-menu" ref={box}>
      <button className="icon-button" data-tour={tour} title={title} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        ⋯
      </button>
      {open && (
        <div className="header-menu-list" role="menu">
          {children}
        </div>
      )}
    </div>
  )
}

// What the window knows of the chat, for "Restart chat" (main checks again before it restarts: chat.ts restartChatForAddons).
export function chatRestartFacts(chat: ChatState | undefined, project: Project): ChatRestartFacts | null {
  if (!chat) return null
  return {
    connected: !!chat.connected,
    busy: !!chat.busy,
    starting: chat.readiness?.state === 'starting',
    compacting: !!chat.compacting,
    inChatTasks: chat.inChatTasks ?? 0,
    openai: !!project.chatAccount
  }
}

// Restart the orchestrator's session on the same conversation (it picks up the current add-ons), then show the chat again.
export async function restartChatNow(projectId: string): Promise<void> {
  await api.restartChatForAddons(projectId)
  await openChat(projectId)
}

interface ChatMenuProps {
  project: Project
  chat: ChatState | undefined
  settings?: Settings
  onStateChange: (state: AppState) => void
  onError: (text: string) => void
  warmth?: KeepWarmStatus | null // keep-warm pings (ContextMeter's useKeepWarm)
}

export function ChatMenu({ project, chat, settings, onStateChange, onError, warmth }: ChatMenuProps) {
  const [open, setOpen] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const handoff = useHandoff(project.id)
  const restartBlock = restarting ? 'Restarting…' : handoffBusy(handoff) ? 'A new conversation is being started' : restartChatBlock(chatRestartFacts(chat, project))
  const restart = async () => {
    setOpen(false)
    setRestarting(true)
    try {
      await restartChatNow(project.id)
    } catch (e) {
      onError(errorText(e))
    } finally {
      setRestarting(false)
    }
  }
  const own = normalizeTidyPercent(project.tidyPercent)
  const fallback = tidyPercentOf(settings, null)

  const setTidy = async (value: string) => {
    try {
      onStateChange(await api.setProjectTidyPercent(project.id, value === 'default' ? null : Number(value)))
    } catch (e) {
      onError(errorText(e))
    }
  }

  return (
    <>
      <HeaderMenu title="More for this conversation" open={open} setOpen={setOpen}>
        <label className="header-menu-row" title={project.chatAccount
          ? 'Choose when Evani asks Codex to compact after a turn. By default Codex manages its own context. Automatic requests use plan allowance only.'
          : 'When the conversation is this full, Evani.App tidies it (compacts it, keeping the goal, open threads, decisions and plan) at the end of a turn, while its cache is still warm.'}>
          <span>Tidy when it's</span>
          <select value={own === undefined ? 'default' : String(own)} onChange={(e) => void setTidy(e.target.value)}>
            <option value="default">{project.chatAccount ? 'Codex default' : `Default (${tidyLabel(fallback)})`}</option>
            {TIDY_CHOICES.map((p) => (
              <option key={p} value={String(p)}>
                {tidyLabel(p)}
              </option>
            ))}
          </select>
        </label>
        {!project.chatAccount && <KeepWarmRow project={project} warmth={warmth ?? null} onStateChange={onStateChange} onError={onError} />}
        <button
          className="header-menu-item"
          role="menuitem"
          disabled={!chat?.connected || !!chat?.busy || handoffBusy(handoff)}
          title={
            handoffBusy(handoff)
              ? 'A new conversation is being started'
              : !chat?.connected
                ? 'Start the orchestrator first'
                : chat?.busy
                  ? 'The agent is working; try once this turn has finished'
                  : 'The orchestrator writes a handoff note, then a fresh conversation starts from it. The old one stays in the Transcript.'
          }
          onClick={() => {
            setOpen(false)
            openHandoff(project.id)
          }}
        >
          New conversation with handoff…
        </button>
        <button className="header-menu-item" role="menuitem" data-test="restart-chat" disabled={!!restartBlock} title={restartBlock ?? RESTART_CHAT_TIP} onClick={() => void restart()}>
          {restarting ? 'Restarting…' : RESTART_CHAT_LABEL}
        </button>
      </HeaderMenu>
    </>
  )
}

// "Keep saved context warm": off by default, per project (src/main/keepWarm.ts).
// Only offered on a 1-hour cache; on a 5-minute one it says why not.
function KeepWarmRow({ project, warmth, onStateChange, onError }: { project: Project; warmth: KeepWarmStatus | null; onStateChange: (state: AppState) => void; onError: (text: string) => void }) {
  const on = !!project.keepWarm
  const short = warmth?.offer === 'short'
  const plan = warmth?.billing === 'subscription'
  const tip = short
    ? SHORT_TTL_TEXT
    : 'While you’re away, a small hidden ping a few minutes before this chat’s saved context expires keeps it saved, so your next message doesn’t pay to re-read the whole conversation. ' +
      'Each ping re-reads it from the saved copy (about a twentieth of the full price) and uses ' +
      (plan ? 'a little of your plan usage.' : 'a little money.') +
      ' It stops 3 hours after your last message, and by itself if a ping doesn’t reuse the saved context.'
  const toggle = async (value: boolean) => {
    try {
      onStateChange(await api.setProjectKeepWarm(project.id, value))
    } catch (e) {
      onError(errorText(e))
    }
  }
  return (
    <div className="header-menu-row keep-warm-row" title={tip}>
      <label>
        <input type="checkbox" checked={on} disabled={short && !on} onChange={(e) => void toggle(e.target.checked)} data-test="keep-warm-toggle" /> Keep saved context warm
      </label>
      {(on || short) && warmth && <span className="muted small">{short ? 'Not on a 5-minute cache' : keepWarmLine(warmth, Date.now()).replace(/^Keep warm: /, '')}</span>}
    </div>
  )
}

// The Threads header's "⋯": everything the slim header line leaves out. The
// project's folder (Copy path, Open folder), this conversation's usage, the
// goal in full (Edit goal), and Create / Refresh project map.
export function ProjectMenu({ project, usage }: { project: Project; usage?: ReactNode }) {
  const [open, setOpen] = useState(false)
  const [has, setHas] = useState<boolean | null>(null)
  const [state, setState] = useState<{ working?: boolean; done?: string; error?: string }>({})
  const [copied, setCopied] = useState(false)
  const goal = goalOf(project)
  useEffect(() => {
    setState({})
    setHas(null)
  }, [project.id])
  useEffect(() => {
    if (open) api.hasProjectMap(project.id).then(setHas).catch(() => setHas(null))
    else setCopied(false)
  }, [open, project.id])

  const create = async () => {
    setOpen(false)
    setState({ working: true })
    try {
      const r = await api.createProjectMap(project.id)
      setHas(true)
      setState({
        done: `${r.refreshed ? 'Refreshed' : 'Made'} the project map (${r.words} words) in ${MAP_REL}${r.claudeMdUpdated ? ', and CLAUDE.md now points to it' : ''}. The orchestrator and its agents use it from their next start.`
      })
    } catch (e) {
      setState({ error: errorText(e) })
    }
  }
  const copy = () => {
    navigator.clipboard.writeText(project.path).then(
      () => setCopied(true),
      () => {}
    )
  }
  const openFolder = () => {
    setOpen(false)
    api.openProjectFolder(project.id).catch((e) => setState({ error: errorText(e) }))
  }
  const editGoal = () => {
    setOpen(false)
    window.dispatchEvent(new CustomEvent(EDIT_GOAL_EVENT, { detail: { projectId: project.id } }))
  }

  return (
    <div className="project-map-menu">
      <HeaderMenu title="Folder, usage, goal and project map" data-tour="threads-menu" open={open} setOpen={setOpen}>
        <div className="header-menu-label">Folder</div>
        <div className="header-menu-text mono" data-test="project-menu-path">
          {project.path}
        </div>
        <div className="header-menu-buttons">
          <button className="header-menu-item" role="menuitem" onClick={copy}>
            {copied ? 'Copied ✓' : 'Copy path'}
          </button>
          <button className="header-menu-item" role="menuitem" onClick={openFolder}>
            Open folder
          </button>
        </div>
        {usage && (
          <>
            <div className="header-menu-sep" />
            <div className="header-menu-label">Usage</div>
            <div className="header-menu-text">{usage}</div>
          </>
        )}
        <div className="header-menu-sep" />
        <div className="header-menu-label">Goal</div>
        {goal && <div className="header-menu-text goal">{goal}</div>}
        <button className="header-menu-item" role="menuitem" title="What this project is for and what done looks like. The agent uses it to plan and rank next steps." onClick={editGoal}>
          {goal ? 'Edit goal…' : 'Add a goal (optional)…'}
        </button>
        <div className="header-menu-sep" />
        <button
          className="header-menu-item"
          role="menuitem"
          disabled={!!state.working}
          title={`One quick, cheap Claude run (Sonnet, low effort, read-only) writes a short map of where things live and how to run, test and build. Saved in ${MAP_REL}; agents read it first.`}
          onClick={() => void create()}
        >
          {has ? 'Refresh project map' : 'Create project map'}
        </button>
      </HeaderMenu>
      {(state.working || state.done || state.error) && (
        <div className="project-map-note">
          {state.working && <span className="muted small">Making the project map…</span>}
          {state.done && <span className="muted small">{state.done}</span>}
          {state.error && <span className="error-line small">{state.error}</span>}
        </div>
      )}
    </div>
  )
}
