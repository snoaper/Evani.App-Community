// "Save to GitHub, then restart & update" (src/shared/shipPipeline.ts): the step list in the Restart & update window,
// each step ticking off as it finishes, a failed step with its plain reason, and the loose changes left out (how many
// on its face, their names under a closed Details). Sized by its own width (@container in updateSummary.css).

import type { ShipPipelineView, ShipStepView } from '../../../shared/shipPipeline'
import { looseLine } from '../../../shared/shipPipeline'

const MARK: Record<ShipStepView['state'], string> = { pending: '', running: '', done: '✓', skipped: '–', failed: '✕', waiting: '…' }
const STATE_WORD: Record<ShipStepView['state'], string> = { pending: 'to do', running: 'now', done: 'done', skipped: 'not needed', failed: 'stopped', waiting: 'waiting' }

export function LooseChanges({ names }: { names: string[] }) {
  if (!names.length) return null
  return (
    <div className="ship-loose small" data-test="ship-loose">
      <span>{looseLine(names.length)}</span>
      <details>
        <summary>Details</summary>
        <ul className="ship-loose-list">
          {names.slice(0, 200).map((n) => (
            <li key={n} className="ellipsis" title={n}>
              {n}
            </li>
          ))}
          {names.length > 200 && <li className="muted">…and {names.length - 200} more</li>}
        </ul>
      </details>
    </div>
  )
}

export default function ShipSteps({ view }: { view: ShipPipelineView }) {
  return (
    <section className="ship-steps" data-test="ship-steps" data-outcome={view.outcome} aria-label="Save to GitHub, step by step">
      <ol>
        {view.steps.map((s) => (
          <li key={s.stage} className={`ship-step ship-${s.state}`} data-stage={s.stage} data-state={s.state} title={s.line ? `${s.label}: ${s.line}` : s.label}>
            <span className="ship-mark" aria-label={STATE_WORD[s.state]}>
              {s.state === 'running' ? <span className="pause-spinner" /> : MARK[s.state]}
            </span>
            <span className="ship-label">{s.label}</span>
            {s.line && <span className="ship-line muted ellipsis">{s.line}</span>}
          </li>
        ))}
      </ol>
      <LooseChanges names={view.loose} />
    </section>
  )
}
