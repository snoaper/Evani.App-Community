// "Skip for now" on first-time setup's AI step lets you in without an AI account. Until
// one is connected, this small reminder sits at the bottom of the main window; Connect
// opens the same AI panel as setup (FirstRun.tsx AiPanel), which installs Claude Code or
// Codex when needed and opens the provider's own sign-in. The same panel opens from "Connect
// Claude" on the sidebar's ready line and the chat header (aiSetup.ts openConnectAi), for someone
// who has only ChatGPT, even when this reminder isn't showing.

import { useEffect, useState } from 'react'
import { aiReminder } from '../../../shared/firstRun'
import { AI_REMINDER } from '../../../shared/aiReady'
import { CONNECT_AI_EVENT } from '../aiSetup'
import { refreshFirstRun, useFirstRun } from '../firstRunStore'
import { AiPanel } from './FirstRun'
import EvaniWordmark from './EvaniWordmark'
import '../accountGate.css'
import '../firstRun.css'

export default function FirstRunReminder({ hidden }: { hidden: boolean }) {
  const v = useFirstRun()
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const onConnect = () => {
      setOpen(true)
      void refreshFirstRun(true)
    }
    window.addEventListener(CONNECT_AI_EVENT, onConnect)
    return () => window.removeEventListener(CONNECT_AI_EVENT, onConnect)
  }, [])
  if (!v || hidden) return null
  if (open) {
    return (
      <div className="account-gate first-run fr-modal" role="dialog" aria-modal="true" aria-labelledby="fr-title" data-test="fr-reminder-dialog">
        <div className="ag-card fr-card">
          <button className="ag-btn small fr-close" onClick={() => setOpen(false)} aria-label="Close" data-test="fr-reminder-close">
            ✕
          </button>
          <EvaniWordmark className="ag-mark fr-mark" />
          <AiPanel
            view={v}
            continueLabel="Done"
            onContinue={() => {
              setOpen(false)
              void refreshFirstRun(true)
            }}
          />
        </div>
      </div>
    )
  }
  if (!aiReminder(v.state, v.facts.linked)) return null
  return (
    <div className="fr-reminder" role="status" data-test="fr-reminder">
      <span>{AI_REMINDER}</span>
      <button className="primary small" onClick={() => setOpen(true)} data-test="fr-reminder-connect">
        Connect
      </button>
    </div>
  )
}
