// Settings > Usage value: are you getting the same value for your plan each
// week? The headline is what 1% of the weekly limit buys, as the API-price
// cost of the tokens Claude Code used (also as output tokens and all tokens),
// week over week. Data from src/main/usageHistory.ts.

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { Family, Kpi, UsageValueReport, WeekReport } from '../../../shared/usageHistory'
import { api, errorText } from '../util'
import { useAiAccounts } from '../aiAccountStore'
import { CODEX_VALUE_UNAVAILABLE, selectedAiAccount } from '../../../shared/aiAccounts'

// Categorical slots (dark steps, validated against the dialog surface), in a
// fixed order per model family so a family keeps its colour in every week.
const FAMILY_COLOR: Record<Family, string> = {
  Opus: '#3987e5',
  Sonnet: '#d95926',
  Haiku: '#199e70',
  Fable: '#c98500',
  Other: '#d55181'
}
const SERIES = '#3987e5'
const CHART_WEEKS = 12

// ---- Formatting ----

const usd = (n: number) => (n >= 1000 ? `$${Math.round(n).toLocaleString('en-US')}` : `$${n.toFixed(2)}`)
const compact = (n: number) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n))
const signed = (x: number) => `${x >= 0 ? '+' : '−'}${Math.abs(x * 100).toFixed(1)}%`
const plusMinus = (rel: number) => `±${(rel * 100).toFixed(rel < 0.1 ? 1 : 0)}%`
const day = (t: number) => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
const dateTime = (t: number) =>
  new Date(t).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const weekLabel = (w: WeekReport) => `${day(w.start)} – ${day(w.end - 1)}`
const SOURCE: Record<string, string> = { sdk: 'Claude Agent SDK', endpoint: 'plan usage endpoint', headers: 'response headers' }

// ---- KPI tiles ----

function Tile({ label, kpi, extra }: { label: string; kpi: Kpi | null; extra?: string }) {
  return (
    <div className="uv-tile">
      <div className="uv-tile-label">{label}</div>
      {kpi ? (
        <>
          <div className="uv-tile-value">{usd(kpi.per.cost)}</div>
          <div className="uv-tile-sub">
            {compact(kpi.per.output)} output · {compact(kpi.per.tokens)} tokens
          </div>
          <div className="uv-tile-sub muted">
            {plusMinus(kpi.error)}
            {extra ? ` · ${extra}` : ''}
          </div>
        </>
      ) : (
        <>
          <div className="uv-tile-value muted">—</div>
          <div className="uv-tile-sub muted">No plan reading</div>
        </>
      )}
    </div>
  )
}

function Delta({ label, value }: { label: string; value: number | null }) {
  if (value == null) return <div className="uv-delta muted">{label}: —</div>
  const tone = Math.abs(value) < 0.03 ? '' : value > 0 ? 'good' : 'bad'
  const arrow = Math.abs(value) < 0.03 ? '→' : value > 0 ? '↑' : '↓'
  return (
    <div className={`uv-delta ${tone}`}>
      <span aria-hidden>{arrow}</span> {signed(value)} <span className="muted">{label}</span>
    </div>
  )
}

function TrendTile({ report }: { report: UsageValueReport }) {
  const k = report.kpi
  const arrow = k.trend === 'up' ? '↑' : k.trend === 'down' ? '↓' : k.trend === 'flat' ? '→' : '·'
  const words =
    k.trend === 'up' ? 'More value' : k.trend === 'down' ? 'Less value' : k.trend === 'flat' ? 'About the same' : 'Not enough readings'
  return (
    <div className="uv-tile">
      <div className="uv-tile-label">Trend</div>
      <div className={`uv-tile-value ${k.trend === 'up' ? 'good' : k.trend === 'down' ? 'bad' : ''}`}>
        <span aria-hidden>{arrow}</span> <span className="uv-trend-words">{words}</span>
      </div>
      <Delta label="vs last week" value={k.vsLast} />
      <Delta label={`vs ${k.avg4?.weeks ?? 4}-week avg`} value={k.vsAvg} />
    </div>
  )
}

// ---- Weekly chart: value per 1% ----

function useWidth<T extends HTMLElement>(): [RefObject<T | null>, number] {
  const ref = useRef<T | null>(null)
  const [width, setWidth] = useState(600)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(() => setWidth(el.clientWidth))
    ro.observe(el)
    setWidth(el.clientWidth)
    return () => ro.disconnect()
  }, [])
  return [ref, width]
}

function niceMax(v: number): number {
  if (v <= 0) return 1
  const mag = 10 ** Math.floor(Math.log10(v))
  for (const s of [1, 2, 2.5, 5, 10]) if (s * mag >= v) return s * mag
  return 10 * mag
}

function ValueChart({ weeks, avg, selected, onSelect }: { weeks: WeekReport[]; avg: Kpi | null; selected: number | null; onSelect: (start: number) => void }) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const [hover, setHover] = useState<number | null>(null)
  const shown = weeks.slice(0, CHART_WEEKS).reverse() // oldest on the left
  const H = 170
  const pad = { top: 14, right: 12, bottom: 34, left: 52 }
  const plotW = Math.max(100, width - pad.left - pad.right)
  const plotH = H - pad.top - pad.bottom
  const top = Math.max(...shown.map((w) => (w.value ? w.value.per.cost * (1 + w.value.error) : 0)), avg?.per.cost ?? 0)
  const max = niceMax(top * 1.1)
  const y = (v: number) => pad.top + plotH - (v / max) * plotH
  const band = plotW / Math.max(shown.length, 1)
  const barW = Math.min(24, band * 0.6)
  const ticks = [0, max / 2, max]
  const hovered = hover != null ? shown[hover] : null

  return (
    <div className="uv-chart" ref={ref}>
      <svg width={width} height={H} role="img" aria-label="Value per 1% of the weekly limit, by week">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.left} x2={pad.left + plotW} y1={y(t)} y2={y(t)} className={t === 0 ? 'uv-axis' : 'uv-grid'} />
            <text x={pad.left - 8} y={y(t)} dy="0.32em" textAnchor="end" className="uv-tick">
              {max >= 10 ? `$${Math.round(t)}` : usd(t)}
            </text>
          </g>
        ))}
        {avg && (
          <g>
            <line x1={pad.left} x2={pad.left + plotW} y1={y(avg.per.cost)} y2={y(avg.per.cost)} className="uv-ref" />
            <text x={pad.left + plotW} y={y(avg.per.cost) - 4} textAnchor="end" className="uv-tick">
              {avg.weeks}-week avg {usd(avg.per.cost)}
            </text>
          </g>
        )}
        {shown.map((w, i) => {
          const cx = pad.left + band * i + band / 2
          const v = w.value
          const h = v ? Math.max(1, plotH - (y(v.per.cost) - pad.top)) : 0
          const r = Math.min(4, barW / 2, h)
          const x0 = cx - barW / 2
          const yTop = pad.top + plotH - h
          return (
            <g key={w.start}>
              {v && (
                <>
                  {/* 4px rounded data end, square at the baseline */}
                  <path
                    d={`M${x0},${pad.top + plotH} V${yTop + r} Q${x0},${yTop} ${x0 + r},${yTop} H${x0 + barW - r} Q${x0 + barW},${yTop} ${x0 + barW},${yTop + r} V${pad.top + plotH} Z`}
                    fill={SERIES}
                    opacity={hover == null || hover === i ? 1 : 0.55}
                  />
                  {/* error bar: the reading's precision */}
                  <line x1={cx} x2={cx} y1={y(v.per.cost * (1 + v.error))} y2={y(v.per.cost * (1 - v.error))} className="uv-whisker" />
                  <line x1={cx - 4} x2={cx + 4} y1={y(v.per.cost * (1 + v.error))} y2={y(v.per.cost * (1 + v.error))} className="uv-whisker" />
                  <line x1={cx - 4} x2={cx + 4} y1={y(v.per.cost * (1 - v.error))} y2={y(v.per.cost * (1 - v.error))} className="uv-whisker" />
                </>
              )}
              {!v && (
                <text x={cx} y={pad.top + plotH - 6} textAnchor="middle" className="uv-tick">
                  no reading
                </text>
              )}
              <text x={cx} y={H - pad.bottom + 16} textAnchor="middle" className={`uv-tick ${selected === w.start ? 'uv-tick-strong' : ''}`}>
                {day(w.start)}
              </text>
              {w.current && (
                <text x={cx} y={H - pad.bottom + 28} textAnchor="middle" className="uv-tick">
                  so far
                </text>
              )}
              {/* hit target: the whole band */}
              <rect
                x={pad.left + band * i}
                y={pad.top}
                width={band}
                height={plotH + 30}
                fill="transparent"
                tabIndex={0}
                onPointerEnter={() => setHover(i)}
                onPointerLeave={() => setHover(null)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
                onClick={() => onSelect(w.start)}
                style={{ cursor: 'pointer', outline: 'none' }}
              />
            </g>
          )
        })}
      </svg>
      {hovered && (
        <div
          className="uv-tooltip"
          style={{ left: Math.min(width - 210, Math.max(0, pad.left + band * hover! + band / 2 - 100)), top: 0 }}
        >
          {hovered.value ? (
            <>
              <div className="uv-tooltip-value">
                {usd(hovered.value.per.cost)} <span className="muted">{plusMinus(hovered.value.error)}</span>
              </div>
              <div>{compact(hovered.value.per.output)} output tokens per 1%</div>
            </>
          ) : (
            <div className="uv-tooltip-value muted">No plan reading</div>
          )}
          <div className="muted">
            {weekLabel(hovered)}
            {hovered.plan ? ` · ${hovered.plan.percent}% of the limit` : ''}
          </div>
        </div>
      )}
    </div>
  )
}

// ---- Model mix ----

function MixBar({ week }: { week: WeekReport }) {
  const W = 80
  const gap = 2
  const parts = week.mix.filter((m) => m.share > 0.002)
  const usable = W - gap * Math.max(0, parts.length - 1)
  let x = 0
  return (
    <svg width={W} height={8} className="uv-mix" aria-label={parts.map((m) => `${m.family} ${Math.round(m.share * 100)}%`).join(', ')}>
      <title>{parts.map((m) => `${m.family} ${Math.round(m.share * 100)}%`).join(' · ')}</title>
      {parts.map((m) => {
        const w = Math.max(1, m.share * usable)
        const rect = <rect key={m.family} x={x} y={0} width={w} height={8} rx={2} fill={FAMILY_COLOR[m.family]} />
        x += w + gap
        return rect
      })}
    </svg>
  )
}

// ---- The panel ----

export default function UsageValuePanel() {
  const [report, setReport] = useState<UsageValueReport | null>(null)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<number | null>(null)
  const [exported, setExported] = useState('')
  const accounts = useAiAccounts()
  const [selection, setSelection] = useState(() => {
    try { return sessionStorage.getItem('usage-value-account') || 'default' } catch { return 'default' }
  })
  const selectedAccount = selectedAiAccount(accounts, selection)
  const account = selectedAccount?.id
  const available = !!selectedAccount?.capabilities.usageValue

  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout>
    setReport(null)
    setError('')
    setExported('')
    setSelected(null)
    if (!account || !available) return
    const load = () =>
      api
        .getUsageValue(account)
        .then((r) => {
          if (!alive) return
          setReport(r)
          setError('')
          timer = setTimeout(load, r?.status?.scanning ? 1500 : 60 * 1000)
        })
        .catch((e) => {
          if (!alive) return
          setError(errorText(e))
          timer = setTimeout(load, 15 * 1000)
        })
    load()
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [account, available])

  const exportCsv = async () => {
    setExported('')
    try {
      const file = await api.exportUsageCsv(account)
      if (file) setExported(`Saved ${file}`)
    } catch (e) {
      setExported(errorText(e))
    }
  }

  const picker =
    accounts.length > 1 ? (
      <div className="row">
        <span className="muted small">Account</span>
        <select aria-label="Usage value account" value={account ?? ''} onChange={(e) => {
          setSelection(e.target.value)
          try { sessionStorage.setItem('usage-value-account', e.target.value) } catch { /* storage can be disabled */ }
        }}>
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.label}
              {a.provider === 'claude' && a.account.email ? ` (${a.account.email})` : ''}
            </option>
          ))}
        </select>
      </div>
    ) : null
  let body: React.ReactNode
  if (selectedAccount && !available) body = <p className="muted small" role="status">{CODEX_VALUE_UNAVAILABLE}</p>
  else if (error && !report) body = <p className="muted small">Usage history unavailable: {error}</p>
  else if (!report) body = <p className="muted small">Loading…</p>
  // An answer without its status (an older main process, a test page's stand-in): unavailable, never a crash.
  else if (!report.status) body = <p className="muted small">Usage history unavailable right now.</p>
  else if (report.status.scanning) {
    const s = report.status
    const done = s.totalBytes ? Math.min(1, s.scannedBytes / s.totalBytes) : 0
    body = (
      <p className="muted small">
        Reading your Claude Code transcripts for the first time… {Math.round(done * 100)}% ({(s.scannedBytes / 1e9).toFixed(1)} of{' '}
        {(s.totalBytes / 1e9).toFixed(1)} GB)
      </p>
    )
  } else body = <UsageValueView report={report} selected={selected} onSelect={setSelected} onExport={exportCsv} exported={exported} />
  return (
    <>
      {picker}
      {body}
    </>
  )
}

interface ViewProps {
  report: UsageValueReport
  selected: number | null
  onSelect: (weekStart: number) => void
  onExport: () => void
  exported: string
}

export function UsageValueView({ report, selected, onSelect: setSelected, onExport: exportCsv, exported }: ViewProps) {
  const s = report.status
  const k = report.kpi
  const current = report.weeks[0]
  const week = report.weeks.find((w) => w.start === selected) ?? current
  const families = [...new Set(report.weeks.slice(0, CHART_WEEKS).flatMap((w) => w.mix.map((m) => m.family)))]
  const firstReading = report.weeks
    .filter((w) => w.plan)
    .map((w) => w.plan!.at)
    .sort((a, b) => a - b)[0]

  return (
    <div className="uv">
      <div className="row uv-head">
        <div>
          <div className="uv-title">Value per 1% of your weekly limit</div>
          <div className="muted small">What each 1% of the weekly limit bought, priced at API list prices. Higher is better.</div>
        </div>
        <button onClick={exportCsv}>Export CSV</button>
      </div>
      {exported && <div className="muted small ellipsis">{exported}</div>}

      <div className="uv-tiles">
        <Tile label="This week so far" kpi={k.thisWeek} extra={current?.plan ? `${current.plan.percent}% used` : undefined} />
        <Tile label="Last week" kpi={k.lastWeek} />
        <Tile label={`${k.avg4?.weeks ?? 4}-week average`} kpi={k.avg4} extra={k.avg4 ? `${k.avg4.weeks} week${k.avg4.weeks === 1 ? '' : 's'}` : undefined} />
        <TrendTile report={report} />
      </div>
      {k.flag && (
        <div className="uv-flag" role="status">
          <span aria-hidden>⚠</span> <strong>Value dropped.</strong> {k.flag}
        </div>
      )}
      {k.note && <div className="muted small">{k.note}</div>}

      <ValueChart weeks={report.weeks} avg={k.avg4} selected={week?.start ?? null} onSelect={setSelected} />

      <div className="uv-section-title">Weeks</div>
      <div className="uv-legend small muted">
        Model mix (share of cost):
        {families.map((f) => (
          <span key={f} className="uv-legend-item">
            <span className="uv-swatch" style={{ background: FAMILY_COLOR[f] }} /> {f}
          </span>
        ))}
      </div>
      <div className="uv-table-wrap">
        <table className="uv-table">
          <thead>
            <tr>
              <th>Week</th>
              <th>Limit used</th>
              <th title="Share of the weekly limit used outside Claude Code (claude.ai, the apps, Cowork)">Not Claude Code</th>
              <th>$ per 1%</th>
              <th>Output per 1%</th>
              <th title="Tokens per 1% of the 5-hour session limit, over the sessions that reset this week">Tokens per 1% session</th>
              <th>Cost</th>
              <th>Model mix</th>
            </tr>
          </thead>
          <tbody>
            {report.weeks.map((w) => (
              <tr key={w.start} className={w.start === week?.start ? 'selected' : ''} onClick={() => setSelected(w.start)}>
                <td title={`${dateTime(w.start)} → ${dateTime(w.end)}`}>
                  {weekLabel(w)}
                  {w.current ? <span className="muted"> · now</span> : ''}
                </td>
                <td>
                  {w.plan ? (
                    <span title={`Read ${dateTime(w.plan.at)} from the ${SOURCE[w.plan.src]}`}>
                      {w.plan.percent}%{w.plan.complete || w.current ? '' : <span className="muted"> (early)</span>}
                    </span>
                  ) : (
                    <span className="muted">no plan reading</span>
                  )}
                </td>
                <td>{w.plan?.share != null ? `${Math.round((1 - w.plan.share) * 100)}%` : <span className="muted">—</span>}</td>
                <td>
                  {w.value ? (
                    <>
                      {usd(w.value.per.cost)} <span className="muted">{plusMinus(w.value.error)}</span>
                    </>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
                <td>{w.value ? compact(w.value.per.output) : <span className="muted">—</span>}</td>
                <td>
                  {w.sessions ? (
                    <span title={`${w.sessions.count} session${w.sessions.count === 1 ? '' : 's'}, ${w.sessions.percent.toFixed(0)}% in all, ${plusMinus(w.sessions.error)}`}>
                      {compact(w.sessions.perPercent.tokens)}
                    </span>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
                <td>{usd(w.total.cost)}</td>
                <td>
                  <MixBar week={w} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {week && (
        <>
          <div className="uv-section-title">
            By model · {weekLabel(week)}
            {week.current ? ' (so far)' : ''}
          </div>
          <div className="uv-table-wrap">
            <table className="uv-table">
              <thead>
                <tr>
                  <th>Model</th>
                  <th>Responses</th>
                  <th>Input</th>
                  <th>Output</th>
                  <th>Cache write 5m</th>
                  <th>Cache write 1h</th>
                  <th>Cache read</th>
                  <th>Cost-equivalent</th>
                </tr>
              </thead>
              <tbody>
                {[...week.models, week.total].map((m) => (
                  <tr key={m.model} className={m.model === 'all' ? 'total' : ''}>
                    <td title={m.model === 'all' ? undefined : m.model}>
                      {m.model !== 'all' && <span className="uv-swatch" style={{ background: FAMILY_COLOR[m.family as Family] }} />} {m.label}
                    </td>
                    <td>{m.messages.toLocaleString('en-US')}</td>
                    <td>{compact(m.input)}</td>
                    <td>{compact(m.output)}</td>
                    <td>{compact(m.cacheWrite5m)}</td>
                    <td>{compact(m.cacheWrite1h)}</td>
                    <td>{compact(m.cacheRead)}</td>
                    <td>{usd(m.cost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      <div className="uv-notes muted small">
        <p>
          <strong>How it's worked out.</strong> Cost-equivalent is what the same tokens would cost at API list prices, per model.
          Value per 1% = the cost-equivalent of Claude Code's use up to the latest reading ÷ (weekly limit used × Claude Code's
          share of it). Weeks run from one weekly reset to the next
          {report.weekBasis === 'plan' && report.reset ? ` (${dateTime(report.reset)})` : ' (ISO weeks until the first plan reading)'}.
        </p>
        <p>
          <strong>Precision.</strong> Plan readings are whole percents (±0.5 of a point; ±1 from response headers), and Claude
          Code's share is too, so a week at 70% is good to about ±1%, but early in a week the error is larger. Changes within the
          error bars aren't flagged. A heavier Opus or Fable mix costs more per token, so compare the mix when the value moves.
        </p>
        <p>
          History from {s.firstMessage ? dateTime(s.firstMessage) : '—'}, the oldest transcript Claude Code still has on this
          computer ({s.files} files, {(s.totalBytes / 1e9).toFixed(2)} GB); Evani.App keeps the totals after Claude Code deletes
          old transcripts. Plan readings{firstReading ? ` since ${dateTime(firstReading)}` : ': none yet'}
          {s.lastReading ? `; latest ${dateTime(s.lastReading.at)} from the ${SOURCE[s.lastReading.src]}` : ''}. Weeks before that
          say "no plan reading".
          {s.readingError ? ` ${s.readingError}` : ''}
        </p>
      </div>
    </div>
  )
}
