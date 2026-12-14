// The little magnifier left of a thread's title: one click silently asks the orchestrator to check on the
// thread (a prompt with child threads: on all of them) and fix what it finds. src/shared/threadCheckIn.ts
// builds the words; they go through the composer's own path (api.sendChat, 'queue', owner true: your own
// deliberate click here). No chat bubble shows for it. It never opens, archives, stops or pauses anything.

import { useEffect, useRef, useState } from 'react'
import {
  CHECKING_TITLE,
  CHECK_PENDING_MS,
  CHECK_TITLE,
  NO_ORCHESTRATOR_CHECK_TITLE,
  checkInMessage,
  idleCheck,
  isChecking,
  isolate,
  requestCheck,
  safeId,
  type CheckState,
  type CheckTarget
} from '../../../shared/threadCheckIn'
import { api } from '../util'

interface Props {
  projectId: string
  target: CheckTarget
  orchestratorRunning: boolean
  testId?: string
}

export default function ThreadCheckButton({ projectId, target, orchestratorRunning, testId = 'thread-check' }: Props) {
  const state = useRef<CheckState>(idleCheck)
  const [, bump] = useState(0)
  const [failed, setFailed] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), [])

  const click = async () => {
    setFailed(false)
    const result = await requestCheck(
      () => state.current,
      (s) => {
        state.current = s
        bump((n) => n + 1)
        if (s.phase === 'sent') {
          if (timer.current) clearTimeout(timer.current)
          timer.current = setTimeout(() => bump((n) => n + 1), CHECK_PENDING_MS + 20)
        }
      },
      { orchestrator: orchestratorRunning, now: Date.now, text: checkInMessage(target), send: (text) => api.sendChat(projectId, text, [], 'queue', true) }
    )
    if (result === 'failed') setFailed(true)
  }

  const checking = isChecking(state.current, Date.now())
  return (
    <button
      type="button"
      className={`icon-button small thread-check${checking ? ' checking' : ''}`}
      data-test={testId}
      data-check-id={safeId(target.id)}
      data-no-open=""
      aria-label={CHECK_TITLE}
      aria-disabled={checking || undefined}
      disabled={!orchestratorRunning}
      title={!orchestratorRunning ? NO_ORCHESTRATOR_CHECK_TITLE : failed ? "It didn't send. Try again." : checking ? CHECKING_TITLE : CHECK_TITLE}
      onClick={(e) => {
        isolate(e)
        void click()
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
        <circle cx="6.5" cy="6.5" r="4.25" />
        <path d="M10 10l4 4" />
      </svg>
    </button>
  )
}
