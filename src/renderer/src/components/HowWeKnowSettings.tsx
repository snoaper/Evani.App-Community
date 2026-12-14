// Settings › App & projects › How we'll know (Stage 5 S8, THREADS-072, GOAL-011): the latest weekly report of the seven
// "how we'll know" measures, each count with the jobs behind it. Drawn only while the switch jobs.weekly is on (the
// main process answers jobs:weekly with no report otherwise), so in shadow nothing here shows.
//
// Long titles shorten with "…" and show whole in a tooltip; the card sizes by its own width (settings.css
// .how-we-know, a container), from a half-snapped window to a wide screen.

import { useEffect, useState } from 'react'
import { api } from '../util'
import { weekWords, type JobRef, type Measure, type WeeklyAnswer } from '../../../shared/weeklyReport'
import { SettingGroup, SettingRow } from './SettingRow'

const SHOWN = 5

function jobLabel(a: WeeklyAnswer, j: JobRef): { text: string; tip: string } {
  const title = a.titles[`${j.projectId}|${j.job}`]
  const project = a.names[j.projectId] ?? 'another project'
  const text = `${j.job}${title ? ` · ${title}` : ''}`
  return { text, tip: `${text} (${project})${j.why ? `: ${j.why}` : ''}` }
}

function MeasureRow({ a, m }: { a: WeeklyAnswer; m: Measure }) {
  const on = m.withOn !== null && m.withOn !== m.count ? m.withOn : null
  return (
    <li className={`hwk-measure${m.count === 0 ? ' zero' : ''}`} data-test="how-we-know-measure" data-measure={m.id}>
      <div className="hwk-head">
        <span className="hwk-title" title={m.title}>{m.title}</span>
        <span className="hwk-count" title={on !== null ? `With the new job record: ${on}` : 'Target: 0'}>
          {m.count}
          {on !== null && <span className="hwk-on"> · {on} with the new job record</span>}
        </span>
      </div>
      {m.jobs.length > 0 && (
        <ul className="hwk-jobs">
          {m.jobs.slice(0, SHOWN).map((j) => {
            const l = jobLabel(a, j)
            return (
              <li key={`${j.projectId}|${j.job}`} className="hwk-job" title={l.tip}>
                {l.text}
              </li>
            )
          })}
          {m.jobs.length > SHOWN && <li className="hwk-job more">and {m.jobs.length - SHOWN} more</li>}
        </ul>
      )}
    </li>
  )
}

export default function HowWeKnowSettings() {
  const [a, setA] = useState<WeeklyAnswer | null>(null)
  useEffect(() => {
    let live = true
    api.jobsWeekly?.().then((x) => { if (live) setA(x) }).catch(() => {})
    return () => { live = false }
  }, [])
  if (!a || a.mode !== 'on') return null
  const r = a.report
  return (
    <SettingGroup title="How we’ll know">
      <SettingRow id="howWeKnow" label="This week’s report" description="Counted by Evani.App each Monday from the job records, with no AI. The target for every count is zero." stack labelFor={false}>
        <div className="how-we-know" data-test="how-we-know">
          {r ? (
            <>
              <p className="hwk-week">
                {weekWords(r)}: <b>{r.atZero} of 7</b> at zero{r.atZeroWithOn !== r.atZero ? ` (${r.atZeroWithOn} of 7 with the new job record)` : ''}.
              </p>
              <ol className="hwk-list">
                {r.measures.map((m) => (
                  <MeasureRow key={m.id} a={a} m={m} />
                ))}
              </ol>
            </>
          ) : (
            <p className="muted">The first report is counted after the first full week, on Monday.</p>
          )}
        </div>
      </SettingRow>
    </SettingGroup>
  )
}
