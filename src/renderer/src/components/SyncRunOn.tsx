// In the message box of a project that is synced with other PCs (docs/sync-with.md section 5), in the bottom row next to
// "Bypass permissions": a small ⇄ icon that says "Synced with …" in its tooltip (it was a bar above the box), and
// "Run on", the PC the next prompts run on: Automatic, this PC, or a synced PC by name. Nothing shows for a project that
// isn't synced. The PC is named by its number in the list; the choice is the same one "Sync with…" shows. Whether both
// PCs' saved versions (git) are the same (SAFE-42) is in the icon's name and tooltip; it turns amber when they aren't.

import { useState } from 'react'
import { IF_PICKED_OFF, type RunOnChoice } from '../../../shared/projectSync'
import { syncIconWords } from '../../../shared/syncBadge'
import { api } from '../util'
import { useSyncView } from '../projectSyncStore'
import { useFloatTip } from './FloatTip'
import '../projectSync.css'

export default function SyncRunOn({ projectId }: { projectId: string }) {
  const { view, setView } = useSyncView(projectId, { quick: true })
  const [busy, setBusy] = useState(false)
  const words = view?.synced ? syncIconWords(view) : null
  const tip = useFloatTip(words?.tip ?? '', 'pc-tip')
  if (!view?.synced || !words) return null
  const on = view.pcs.filter((p) => p.state === 'on')

  const pick = async (raw: string) => {
    const choice: RunOnChoice = raw === 'auto' || raw === 'here' ? raw : Number(raw)
    setBusy(true)
    try {
      setView(await api.projectSyncRunOn(projectId, choice))
    } catch {
      // The choice stays as it was; "Sync with…" says why.
    } finally {
      setBusy(false)
    }
  }

  return (
    <span className="sync-run-on" data-test="sync-run-on" role="group" aria-label="Project sync">
      <span className="sync-chip" role="img" tabIndex={0} aria-label={words.label} data-test="sync-chip" data-state={words.trouble ? 'trouble' : 'ok'} data-step={words.stepTone || undefined} data-tip={words.tip} {...tip.bind}>
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
          <path d="M17 2l4 4-4 4" />
          <path d="M3 11V9a3 3 0 0 1 3-3h15" />
          <path d="M7 22l-4-4 4-4" />
          <path d="M21 13v2a3 3 0 0 1-3 3H3" />
        </svg>
      </span>
      {tip.node}
      <label className="sync-run-on-pick" title={IF_PICKED_OFF}>
        <span className="sync-run-on-word">Run on</span>
        <select className="bare-select" value={String(view.runOn)} disabled={busy} aria-label="Run on" onChange={(e) => void pick(e.target.value)} data-test="sync-run-on-select">
          <option value="auto">Automatic</option>
          <option value="here">This PC</option>
          {on.map((p) => (
            <option key={p.n} value={String(p.n)}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
    </span>
  )
}
