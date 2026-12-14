// Costs tab: the Project Cost Tracker. What everything that ran in this project
// has cost, as an estimate worked out from token counts and list prices (the
// numbers come from src/main/projectCosts.ts; nothing is asked of a model here).

import { useEffect, useState } from 'react'
import type { CostReport, DayFigures, Share } from '../../../shared/projectCosts'
import type { Project } from '../../../shared/types'
import { api, errorText } from '../util'
import { isAssistant } from '../../../shared/assistant'
import { WhereTimeGoesPage } from './WhereTimeGoes'
import '../costs.css'
import { useAiAccounts } from '../aiAccountStore'
import { CODEX_COST_UNAVAILABLE } from '../../../shared/aiAccounts'

const money = (n: number): string => {
  if (n >= 1000) return `$${Math.round(n).toLocaleString()}`
  if (n >= 100) return `$${n.toFixed(0)}`
  if (n > 0 && n < 0.01) return '<$0.01'
  return `$${n.toFixed(2)}`
}
const tokensText = (n: number): string => {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`
  return String(Math.round(n))
}
const percent = (share: number): string => (share > 0 && share < 0.01 ? '<1%' : `${Math.round(share * 100)}%`)
const dateText = (t: number): string => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
const dayText = (d: DayFigures): string => new Date(d.start).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })

function startLine(r: CostReport): string {
  return r.kind === 'backfill'
    ? `Counted from ${dateText(r.from)}, the earliest past work Claude Code still has saved. Live tracking began ${dateText(r.startedAt)}. Anything older was already deleted and can't be counted.`
    : `Tracking since ${dateText(r.startedAt)}. Nothing earlier was saved to count.`
}

function Chart({ days }: { days: DayFigures[] }) {
  const [hover, setHover] = useState<number | null>(null)
  const W = 420
  const H = 140
  const left = 4
  const bottom = 18
  const top = 8
  const max = Math.max(...days.map((d) => d.cost), 0.01)
  const slot = (W - left) / Math.max(days.length, 1)
  const bar = Math.max(2, slot - Math.min(4, slot * 0.25))
  const shown = hover != null ? days[hover] : null
  return (
    <div className="costs-chart-wrap">
      <svg className="costs-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Estimated cost by day" onMouseLeave={() => setHover(null)}>
        <line className="costs-axis" x1={left} x2={W} y1={H - bottom} y2={H - bottom} />
        <text className="costs-axis-label" x={left} y={top + 6}>
          {money(max)}
        </text>
        {days.map((d, i) => {
          const h = d.cost > 0 ? Math.max(2, (d.cost / max) * (H - bottom - top - 8)) : 0
          const x = left + i * slot + (slot - bar) / 2
          return (
            <g key={d.day} onMouseEnter={() => setHover(i)}>
              <rect className="costs-hit" x={left + i * slot} y={0} width={slot} height={H - bottom} />
              <rect className={i === hover ? 'costs-bar hot' : 'costs-bar'} x={x} y={H - bottom - h} width={bar} height={h} rx={1.5}>
                <title>{`${dayText(d)}: ${money(d.cost)}, ${tokensText(d.tokens)} tokens`}</title>
              </rect>
            </g>
          )
        })}
        <text className="costs-axis-label" x={left} y={H - 3}>
          {days.length ? dayText(days[0]) : ''}
        </text>
        <text className="costs-axis-label end" x={W} y={H - 3}>
          {days.length ? 'Today' : ''}
        </text>
      </svg>
      <div className="costs-readout" aria-live="polite">
        {shown ? (
          <>
            <strong>{dayText(shown)}</strong>: {money(shown.cost)} · {tokensText(shown.tokens)} tokens ({tokensText(shown.input)} in, {tokensText(shown.output)} out,{' '}
            {tokensText(shown.cacheRead)} from cache) · {shown.messages} replies
          </>
        ) : (
          <span className="muted">Point at a day to see its cost and tokens.</span>
        )}
      </div>
    </div>
  )
}

function Rows({ rows, empty, detail }: { rows: Share[]; empty: string; detail?: (s: Share) => string }) {
  if (!rows.length) return <p className="muted costs-empty">{empty}</p>
  return (
    <ul className="costs-rows">
      {rows.map((s) => (
        <li key={s.key} className="costs-row">
          <div className="costs-row-head">
            <span className="costs-row-name" title={s.label}>
              {s.label}
            </span>
            <span className="costs-row-cost">{money(s.cost)}</span>
            <span className="costs-row-share">{percent(s.share)}</span>
          </div>
          <div className="costs-meter" aria-hidden="true">
            <span style={{ width: `${Math.max(1, Math.round(s.share * 100))}%` }} />
          </div>
          {detail && <div className="costs-row-detail muted">{detail(s)}</div>}
        </li>
      ))}
    </ul>
  )
}

export default function CostsPanel({ project, visible }: { project: Project; visible: boolean }) {
  const accounts = useAiAccounts()
  const codex = !!project.chatAccount || accounts.some((a) => a.provider === 'openai' && a.id === project.workerAccount)
  const [report, setReport] = useState<CostReport | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!visible) return
    let active = true
    let running = false
    let refresh = false
    const load = () => {
      if (running) { refresh = true; return }
      running = true
      void api.getProjectCosts(project.id).then((r) => {
        if (!active) return
        setReport(r)
        setError('')
      }).catch((e) => {
        if (active) setError(errorText(e))
      }).finally(() => {
        running = false
        if (active && refresh) { refresh = false; load() }
      })
    }
    load()
    const unsubscribe = api.onProjectCosts((id) => id === project.id && load())
    return () => { active = false; unsubscribe() }
  }, [project.id, visible])

  return (
    <div className="costs-panel" data-testid="costs-panel">
      <header className="costs-head">
        <h2>Project Cost Tracker</h2>
        <p className="costs-sub">
          Estimated cost: token counts × list prices. Not your bill. On a subscription plan, this is what the same work would cost on the pay-as-you-go API.
        </p>
        {report && <p className="costs-start">{startLine(report)}</p>}
      </header>
      {codex && <p className="muted small" role="status">{CODEX_COST_UNAVAILABLE}</p>}
      {error && <p className="costs-error">{error}</p>}
      {!report && !error && <p className="muted">Reading usage…</p>}
      {report && (
        <>
          <section className="costs-tiles">
            <div className="costs-tile main">
              <span className="costs-tile-label">Total so far</span>
              <strong>{money(report.total.cost)}</strong>
              <span className="muted">
                {tokensText(report.total.tokens)} tokens · {report.total.messages.toLocaleString()} replies
              </span>
            </div>
            <div className="costs-tile">
              <span className="costs-tile-label">Today</span>
              <strong>{money(report.today.cost)}</strong>
              <span className="muted">{tokensText(report.today.tokens)} tokens</span>
            </div>
            <div className="costs-tile">
              <span className="costs-tile-label">Last 7 days</span>
              <strong>{money(report.last7.cost)}</strong>
              <span className="muted">{tokensText(report.last7.tokens)} tokens</span>
            </div>
            <div className="costs-tile">
              <span className="costs-tile-label">Last 30 days</span>
              <strong>{money(report.last30.cost)}</strong>
              <span className="muted">{tokensText(report.last30.tokens)} tokens</span>
            </div>
          </section>

          <section className="costs-section">
            <h3>Cost by day</h3>
            <Chart days={report.days} />
          </section>

          <div className="costs-two">
            <section className="costs-section">
              <h3>By model</h3>
              <Rows rows={report.models} empty="No usage yet." detail={(s) => `${tokensText(s.tokens)} tokens`} />
            </section>
            <section className="costs-section">
              <h3>By who</h3>
              <Rows rows={report.who} empty="No usage yet." detail={(s) => `${s.messages.toLocaleString()} replies`} />
            </section>
          </div>

          <section className="costs-section">
            <h3>Most expensive threads</h3>
            <Rows
              rows={report.top}
              empty="No usage yet."
              detail={(s) => {
                const t = report.top.find((x) => x.key === s.key)
                if (!t) return ''
                // A thread carried on by fresh workers: each worker's part, oldest first.
                const who = t.segments && t.segments.length > 1 ? `${t.who}: ${t.segments.map((p) => `${p.who} ${money(p.cost)}`).join(' → ')}` : t.who
                return `${who} · ${tokensText(t.tokens)} tokens · last active ${dateText(t.last)}`
              }}
            />
          </section>

          <section className="costs-section">
            <h3>Cache</h3>
            <p className="costs-cache">
              <strong>{percent(report.cache.readShare)}</strong> of what was sent in came from the cache ({tokensText(report.cache.readTokens)} of{' '}
              {tokensText(report.cache.inputTokens)} tokens).{' '}
              {report.cache.saving > 0 ? (
                <>
                  That saved about <strong>{money(report.cache.saving)}</strong>: it would have cost {money(report.cache.noCacheCost)} with no caching, against{' '}
                  {money(report.cache.cost)}.
                </>
              ) : (
                <>Caching isn't saving anything yet.</>
              )}
            </p>
          </section>

          <footer className="costs-notes muted">
            {report.notes.map((n) => (
              <p key={n}>{n}</p>
            ))}
            <p>Prices are a built-in list (one table in the app), so a price change corrects the whole history.</p>
          </footer>
        </>
      )}
      {/* Where time goes, the last 7 or 30 days: this project, or every project in EVANI AI's view (WhereTimeGoes.tsx). */}
      <WhereTimeGoesPage projectId={isAssistant(project) ? null : project.id} visible={visible} />
    </div>
  )
}
