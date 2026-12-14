// Each agent's estimated share of the plan limits, for the Threads tab:
// fetched from the main process (agentUsage.ts) when the tab opens, then every 30 seconds while the window is on screen
// (shownEvery.ts).

import { useEffect, useState } from 'react'
import type { AgentUsage, CalibrationFit, ProjectUsage, UsageCalibration } from '../../shared/usageCost'
import { api } from './util'
import { READOUT_MS, everyWhileShown } from './shownEvery'

const REFRESH_MS = READOUT_MS

export function useProjectUsage(projectId: string): ProjectUsage | null {
  const [usage, setUsage] = useState<ProjectUsage | null>(null)
  useEffect(() => {
    let live = true
    setUsage(null)
    const load = () =>
      api
        .getAgentUsage(projectId)
        .then((u) => live && setUsage(u))
        .catch(() => {})
    load()
    const stop = everyWhileShown(load, REFRESH_MS)
    return () => {
      live = false
      stop()
    }
  }, [projectId])
  return usage
}

export const percent = (p: number) => (p > 0 && p < 0.005 ? '<0.01%' : `${p.toFixed(2)}%`)

export function tokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e8 ? 0 : n >= 1e7 ? 1 : 2)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`
  return String(n)
}

const tokenSum = (u: AgentUsage) => Object.values(u.tokens).reduce((a, b) => a + b, 0)

function fitLine(name: string, fit: CalibrationFit | null): string {
  if (!fit) return ''
  return `${name}: based on ${fit.windows} window${fit.windows > 1 ? 's' : ''} (${Math.round(fit.percent)}% used against $${fit.cost.toFixed(2)} of local usage), about ±${Math.round(fit.error * 100)}%`
}

// The Threads header line: the orchestrator's conversation, workers included.
export function ConversationUsage({ usage }: { usage: ProjectUsage }) {
  if (usage.unavailable) return <div className="threads-usage muted">{usage.unavailable}</div>
  const conv = usage.conversation
  if (!conv) return null
  const cal = usage.calibration
  const orch = usage.orchestrator
  const title = `${usageText(conv, cal).title}${orch ? `\n\nOrchestrator alone: ${usageText(orch, cal).text}` : ''}`
  const text =
    conv.session !== undefined
      ? `This conversation: ${percent(conv.session)} of session` +
        (conv.week !== undefined ? ` · ${percent(conv.week)} of week` : '') +
        (orch?.session !== undefined ? ` (orchestrator ${percent(orch.session)})` : '')
      : `This conversation: ${tokens(tokenSum(conv))} tokens, ≈ $${conv.cost.toFixed(2)} at API prices · plan % calibrating`
  return (
    <div className="threads-usage muted" title={title}>
      {text}
    </div>
  )
}

// The short text shown on a row, and the details for its tooltip.
export function usageText(u: AgentUsage | null | undefined, cal: UsageCalibration | undefined): { text: string; title: string; calibrating: boolean } {
  if (!u || !cal) return { text: '', title: '', calibrating: false }
  const t = u.tokens
  const lines = [
    u.session !== undefined ? 'Estimated plan usage' : `Plan usage: calibrating${cal.note ? ` (${cal.note})` : ''}`,
    u.session !== undefined ? `  Session (5-hour) limit: ${percent(u.session)}` : '',
    u.week !== undefined ? `  Week limit: ${percent(u.week)}` : '',
    '',
    `${tokens(tokenSum(u))} tokens in ${u.messages} API call${u.messages === 1 ? '' : 's'}:`,
    `  output ${tokens(t.output)} · cache reads ${tokens(t.cacheRead)} · cache writes ${tokens(t.cacheWrite5m + t.cacheWrite1h)} · input ${tokens(t.input)}`,
    `≈ $${u.cost.toFixed(2)} at API prices${u.models.length ? ` (${u.models.join(', ')})` : ''}`,
    '',
    'How: each agent\'s tokens are priced at API rates; that is turned into % by',
    'comparing your plan usage readings with all Claude Code use on this computer.',
    fitLine('Session', cal.session),
    fitLine('Week', cal.week),
    'Use elsewhere (claude.ai, phone, another computer) makes these read high.'
  ]
  const title = lines.filter((l, i) => l || (i > 0 && lines[i - 1])).join('\n')
  if (u.session !== undefined) return { text: percent(u.session), title, calibrating: false }
  return { text: `${tokens(tokenSum(u))} tok`, title, calibrating: true }
}
