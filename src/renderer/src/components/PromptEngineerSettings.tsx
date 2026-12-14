// Settings > AI & replies: the Vibe prompt engineer's default, what its calls
// have cost, and each project's glossary (casual words -> terms). The model,
// account and effort follow the chat (said in the switch's More text). Glossary edits save straight away;
// the on/off default waits for Save.

import { useEffect, useState } from 'react'
import type { Project } from '../../../shared/types'
import type { GlossaryEntry } from '../../../shared/promptEngineer'
import { api, errorText } from '../util'
import { SettingRow, Toggle } from './SettingRow'
import '../promptEngineer.css'
import Dictate from './Dictate'

// The parts shown (all by default; the settings search shows just the ones that matched).
export type EngineerPart = 'toggle' | 'glossary'

interface Props {
  enabled: boolean
  onEnabled: (on: boolean) => void
  parts?: EngineerPart[]
}

export default function PromptEngineerSettings({ enabled, onEnabled, parts }: Props) {
  const [projects, setProjects] = useState<Project[]>([])
  const [projectId, setProjectId] = useState('')
  const [glossaries, setGlossaries] = useState<Record<string, GlossaryEntry[]>>({})
  const [rows, setRows] = useState<GlossaryEntry[]>([])
  const [calls, setCalls] = useState<{ calls: number; costUsd: number; tokens: number; unpricedCalls?: number } | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    Promise.all([api.getState(), api.getGlossaries(), api.getEngineerCalls()])
      .then(([state, g, c]) => {
        setProjects(state.projects)
        setGlossaries(g)
        setCalls(c)
        setProjectId(state.selectedProjectId ?? state.projects[0]?.id ?? '')
      })
      .catch((e) => setError(errorText(e)))
  }, [])

  useEffect(() => setRows(glossaries[projectId] ?? []), [projectId, glossaries])

  const save = async (next: GlossaryEntry[]) => {
    setRows(next)
    if (!projectId) return
    try {
      setGlossaries(await api.setGlossary(projectId, next.filter((r) => r.casual.trim() && r.term.trim())))
    } catch (e) {
      setError(errorText(e))
    }
  }
  const edit = (i: number, change: Partial<GlossaryEntry>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...change } : r)))

  const show = (part: EngineerPart) => !parts || parts.includes(part)
  return (
    <>
      {show('toggle') && (
        <SettingRow
          id="promptEngineer"
          more={
            <>
              Describe work casually (or by voice) and the AI first turns it into an engineering brief: what it thinks you want, the scope,
              acceptance criteria, its assumptions and a few questions. You confirm it (or answer, edit and ask again) before the
              orchestrator starts agents. Questions, chit-chat, steers to running work and scheduled runs go straight through. This is the
              default; the ✨ button by each project's message box overrides it for that project. It follows the chat's orchestrator: the same model, effort and active account, so usage depends on that model
              {calls && calls.calls > 0 ? ` (so far: ${calls.calls} calls, ${calls.unpricedCalls === calls.calls ? 'cost unavailable' : `$${calls.costUsd.toFixed(2)}${calls.unpricedCalls ? ' recorded; other cost unavailable' : ''}`})` : ''}.
            </>
          }
        >
          <Toggle id="promptEngineer" checked={enabled} onChange={onEnabled} />
        </SettingRow>
      )}


      {show('glossary') && projects.length > 0 && (
        <SettingRow
          id="glossary"
          stack
          labelFor={false}
          more="Learnt from the briefs you confirm, so translations stay consistent (e.g. “bounce” → suspension jitter)."
        >
          <div className="pe-section">
            <div className="row">
              <span className="small muted">For</span>
              <select value={projectId} onChange={(e) => setProjectId(e.target.value)} aria-label="Glossary for project">
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <button className="text-button small" onClick={() => setRows([...rows, { casual: '', term: '' }])}>
                + Add
              </button>
            </div>
            <div className="pe-glossary">
              {!rows.length && <span className="muted small">Nothing learnt yet.</span>}
              {rows.map((r, i) => (
                <div key={i} className="pe-glossary-row">
                  <Dictate>
                    <input value={r.casual} placeholder="Your words" onChange={(e) => edit(i, { casual: e.target.value })} onBlur={() => save(rows)} />
                  </Dictate>
                  <Dictate>
                    <input value={r.term} placeholder="Engineering term" onChange={(e) => edit(i, { term: e.target.value })} onBlur={() => save(rows)} />
                  </Dictate>
                  <button className="icon-button small" title="Remove" onClick={() => save(rows.filter((_, j) => j !== i))}>
                    ×
                  </button>
                </div>
              ))}
            </div>
          </div>
        </SettingRow>
      )}
      {error && <div className="error-line">{error}</div>}
    </>
  )
}
