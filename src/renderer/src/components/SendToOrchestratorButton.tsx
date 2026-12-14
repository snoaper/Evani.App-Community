// "Send to orchestrator" beside "Open and check" on a Needs-help card (ThreadsPanel.tsx, ThreadView.tsx).
// One click sends a standard message (src/shared/helpToOrchestrator.ts) through the composer's queue
// path (api.sendChat, 'queue': now if the orchestrator is free, else after its turn). It never accepts
// the work. Disabled with no running orchestrator, while sending, and for a minute after a send.

import { useEffect, useRef, useState } from 'react'
import type { AgentRun } from '../../../shared/types'
import type { HelpCard } from '../../../shared/threadRecovery'
import { NO_ORCHESTRATOR_TITLE, RESEND_AFTER_MS, SENDING_LABEL, SENT_LABEL, SEND_LABEL, SEND_TITLE, helpToOrchestratorMessage, idleSend, sendOnce, type SendState } from '../../../shared/helpToOrchestrator'
import { api } from '../util'

interface Props {
  projectId: string
  run: Pick<AgentRun, 'id' | 'task' | 'plan' | 'summary'>
  card: Pick<HelpCard, 'stuck' | 'help' | 'details'>
  report?: string | null
  orchestratorRunning: boolean
  testId: string
}

export default function SendToOrchestratorButton({ projectId, run, card, report, orchestratorRunning, testId }: Props) {
  const state = useRef<SendState>(idleSend)
  const [phase, setPhase] = useState<SendState['phase']>('idle')
  const [failed, setFailed] = useState(false)
  const key = `${run.id}:${card.stuck}`
  // A sent state re-enables after RESEND_AFTER_MS, or at once when the card's content changes.
  useEffect(() => {
    if (state.current.phase === 'sent' && state.current.key !== key) {
      state.current = idleSend
      setPhase('idle')
    }
  }, [key])
  useEffect(() => {
    if (phase !== 'sent') return
    const t = setTimeout(() => {
      state.current = idleSend
      setPhase('idle')
    }, RESEND_AFTER_MS)
    return () => clearTimeout(t)
  }, [phase])

  const click = async () => {
    setFailed(false)
    const result = await sendOnce(
      () => state.current,
      (s) => {
        state.current = s
        setPhase(s.phase)
      },
      { orchestrator: orchestratorRunning, key, now: Date.now, text: helpToOrchestratorMessage(run, card, report), send: (text) => api.sendChat(projectId, text, [], 'queue') }
    )
    if (result === 'failed') setFailed(true)
  }

  const label = phase === 'sending' ? SENDING_LABEL : phase === 'sent' ? SENT_LABEL : SEND_LABEL
  return (
    <button
      className="text-button thread-action"
      data-test={testId}
      disabled={!orchestratorRunning || phase !== 'idle'}
      title={!orchestratorRunning ? NO_ORCHESTRATOR_TITLE : failed ? "It didn't send. Try again." : SEND_TITLE}
      onClick={(e) => {
        e.stopPropagation()
        void click()
      }}
    >
      {label}
    </button>
  )
}
