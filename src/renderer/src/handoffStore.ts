// "Start a new conversation" (src/shared/handoffSheet.ts): its sheet and its running handoff, kept outside the chat
// view so the handoff note and the new conversation keep going when you switch tabs or projects, and the sheet or the
// status line is still there when you come back. Main's call never blocked (autoTidy.newConversationWithHandoff);
// this just no longer holds a pop-up open while it runs.

import { useSyncExternalStore } from 'react'
import type { AppState } from '../../shared/types'
import { afterHandoff, handoffAsking, handoffWorking, blockUi, type HandoffUi } from '../../shared/handoffSheet'
import type { HandoffBlock } from '../../shared/handoffReasons'
import { setChatState } from './chatStore'
import { api, errorText } from './util'

const sheets = new Map<string, HandoffUi>()
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}
const put = (id: string, ui: HandoffUi | null) => {
  if (ui) sheets.set(id, ui)
  else sheets.delete(id)
  emit()
}

export function useHandoff(projectId: string | undefined): HandoffUi | undefined {
  return useSyncExternalStore(subscribe, () => (projectId ? sheets.get(projectId) : undefined))
}

// The chat menu's "New conversation with handoff…" and the note's "Start fresh with a summary": open the sheet.
export function openHandoff(projectId: string): void {
  if (sheets.has(projectId)) return
  put(projectId, handoffAsking())
}

// Cancel / Escape. A handoff that is running can't be taken back, so it stays.
export function closeHandoff(projectId: string): void {
  if (sheets.get(projectId)?.phase === 'asking') put(projectId, null)
}

// The check as the sheet opens (and when the orchestrator's questions change): why it can't go ahead, if it can't.
export function setHandoffBlock(projectId: string, block: HandoffBlock | null): void {
  const ui = sheets.get(projectId)
  if (!ui || ui.phase !== 'asking') return
  if (!block && ui.fromRun) return // a failed start's reason stays until it is read (Cancel, or Start again)
  const next = blockUi(block)
  if (next.error === ui.error && next.questions.length === ui.questions.length && next.questions.every((q, i) => q.id === ui.questions[i]?.id)) return
  put(projectId, { ...ui, ...next, fromRun: false })
}

// Start it, in the background. `onStateChange`: the window's app state, replaced when the new conversation is in.
export async function startHandoff(projectId: string, carryOver: boolean, onStateChange: (state: AppState) => void): Promise<void> {
  if (sheets.get(projectId)?.phase === 'working') return
  put(projectId, handoffWorking())
  let outcome
  try {
    const result = await api.newConversationWithHandoff(projectId, carryOver ? { carryOver: true } : undefined)
    outcome = afterHandoff(result)
    if (result.ok) {
      setChatState(projectId, result.chat)
      onStateChange(result.state)
    }
  } catch (e) {
    outcome = afterHandoff({ error: errorText(e) })
  }
  put(projectId, outcome.started ? null : outcome.ui)
}
