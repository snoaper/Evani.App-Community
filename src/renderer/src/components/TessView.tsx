// EVANI AI's own view (her entry at the top of the sidebar). She is a project of her
// own (src/shared/assistant.ts), so her view is a project's: her orchestrator's chat
// in the centre (ChatPanel, with her face and name) and the project side with every
// tab on the right (ProjectPanel, plus her "Every project" list; App.tsx). What you
// type goes to her orchestrator, with a project orchestrator's tools and workers plus
// her tools across every project (src/main/assistant.ts).
//
// "Hey Evani" (voice) is still her own continuous conversation (src/main/tessHome.ts).
// It and everything said to her before she was an orchestrator show in "Earlier
// conversation" above her chat. A "Do it?" card left there still works: Allow does
// it, Decline leaves it (what you type is your permission; src/shared/tessOrigin.ts).

import { useState } from 'react'
import type { AppState, Project } from '../../../shared/types'
import type { TessAction } from '../../../shared/tessTools'
import { voiceSettings } from '../../../shared/voice'
import { api, errorText } from '../util'
import { runTessAction, type TessActionContext } from '../voice/tessActions'
import { useTess, waitingActions } from '../tessStore'
import EvaniMascot from '../mascot/EvaniMascot'
import { useMascotState } from '../mascot/mascotStore'
import ChatMessages from './ChatMessages'
import ChatPanel from './ChatPanel'
import '../tess.css'
import '../ask.css' // the "Recommended" mark

let seq = 0
const nextId = (kind: string) => `tess-${kind}-${Date.now().toString(36)}-${(seq++).toString(36)}`

// EVANI AI's face: the mascot (mascot/EvaniMascot.tsx), showing what the voice
// assistant is doing, or thinking while this conversation works.
export function TessOrb({ busy = false, size = 'large' }: { busy?: boolean; size?: 'small' | 'large' | number }) {
  const state = useMascotState(busy)
  return <EvaniMascot state={state} size={typeof size === 'number' ? size : size === 'small' ? 22 : 30} className="tess-face" />
}

// What the window does for her: the same calls as the buttons; work she sends to a
// project goes there without taking you away from her.
export function assistantActionContext(state: () => AppState, onStateChange: (s: AppState) => void): TessActionContext {
  const voice = voiceSettings(state().settings)
  return {
    state,
    onStateChange,
    busyMode: voice.busyMode,
    pauseListening: () => {},
    setSpeak: async (on) => onStateChange(await api.setSettings({ voice: { ...voice, speak: on } })),
    stay: true
  }
}

// Her conversation from before she was an orchestrator, and what you say to her by voice.
function EarlierConversation({ state, onStateChange, replyKey }: { state: AppState; onStateChange: (s: AppState) => void; replyKey: string }) {
  const tess = useTess()
  const [open, setOpen] = useState(false)
  if (!tess.items.length && !tess.status.busy) return null
  const note = (text: string, tone: 'info' | 'error' = 'info') => api.tessHomeNote({ kind: 'notice', id: nextId('did'), text, tone }).catch(() => {})
  const run = async (a: TessAction) => {
    try {
      const r = await runTessAction(a, assistantActionContext(() => state, onStateChange))
      await note(r.message, r.action === 'failed' ? 'error' : 'info')
    } catch (e) {
      await note(`Couldn’t ${a.summary ? a.summary[0].toLowerCase() + a.summary.slice(1) : 'do that'}: ${errorText(e)}`, 'error')
    }
  }
  // A "Do it?" card: Allow runs it, Decline leaves it.
  const decide = async (cardId: string, go: boolean) => {
    const a = waitingActions.get(cardId)
    waitingActions.delete(cardId)
    await api.tessHomeDecide(cardId, go).catch(() => {})
    if (!a) return note('That can’t be done from here any more: ask me again.', 'error')
    if (go) await run(a)
    else await note('Cancelled. Nothing was done.')
  }
  const waiting = tess.items.filter((i) => i.kind === 'permission' && !i.decided && waitingActions.has(i.id)).length
  return (
    <div className={`tess-earlier${open ? ' open' : ''}`} data-test="tess-earlier">
      <div className="tess-earlier-head">
        <button className="text-button" aria-expanded={open} onClick={() => setOpen(!open)} title="What you said to EVANI AI before, and what you say to her by voice (“Hey Evani”)">
          <span className="chevron">{open ? '▾' : '▸'}</span> Earlier conversation <span className="muted">{tess.items.length}</span>
          {tess.status.busy && <span className="muted"> · answering</span>}
          {waiting > 0 && <span className="tab-count">{waiting}</span>}
        </button>
        {open && (
          <button
            className="text-button small"
            disabled={tess.status.busy || tess.items.length === 0}
            title="Clear this earlier conversation. Her chat below and every project stay as they are."
            onClick={() => {
              if (confirm('Clear the earlier conversation with EVANI AI? Her chat below stays.')) void api.tessHomeNew()
            }}
          >
            Clear
          </button>
        )}
      </div>
      {open && (
        <div className="tess-earlier-body">
          <ChatMessages items={tess.items} busySince={tess.status.busy ? (tess.status.busySince ?? Date.now()) : undefined} emptyText="" onPermission={(id, allow) => void decide(id, allow !== false)} memoryKey="chat:tess" replyKey={replyKey} onDismiss={(id) => api.tessHomeDismiss(id)} />
        </div>
      )}
    </div>
  )
}

export default function TessView({ assistant, state, onStateChange, working }: { assistant: Project; state: AppState; onStateChange: (s: AppState) => void; working: boolean }) {
  return (
    <ChatPanel
      project={assistant}
      effort={state.settings.orchestratorEffort}
      settings={state.settings}
      projects={state.projects}
      onStateChange={onStateChange}
      working={working}
      assistant
      above={<EarlierConversation state={state} onStateChange={onStateChange} replyKey={assistant.id} />}
    />
  )
}
