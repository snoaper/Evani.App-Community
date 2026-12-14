// The phone's "Helper settings" on a Prompt engineer card (Evani Remote): a fold-out under the summary, closed, with the
// chosen worker on its closed header. Inside: the worker (model and effort) and the card's switches, as the PC's card
// shows them (src/shared/phoneHelper.ts). The PC worked out what may be offered; this only draws it and writes the
// owner's changes into the card's answers, which Confirm & start sends back. Nothing here takes the focus, so no keyboard opens.

import { QQ_MODE_CHOICES, qqModeOf } from '../../../shared/qqMode'
import { QQ_LABEL } from '../../../shared/bible/names'
import { WORKER_AUTO, type EngineerAnswers, type EngineerCard } from '../../../shared/promptEngineer'
import { HELPER_SETTINGS_TITLE, WORKER_AUTO_LABEL, helperAnswersPatch, helperSwitches, helperWorkerLabel, helperWorkerPick, type PhoneHelperView } from '../../../shared/phoneHelper'

interface Props {
  card: Pick<EngineerCard, 'original' | 'result'>
  helper: PhoneHelperView
  answers: EngineerAnswers
  update: (next: EngineerAnswers) => void
}

export default function PhoneHelperSettings({ card, helper, answers, update }: Props) {
  const picked = helperWorkerPick(helper, answers)
  const switches = helperSwitches(card, answers, helper)
  const qqOn = switches.find((s) => s.key === 'qqloop')?.on === true
  const shown = helperWorkerLabel(helper, answers)
  return (
    <details className="pe-section pe-sec pe-calm pe-phone-helper" data-sec="helper" data-test="pe-phone-helper">
      <summary>
        <span className="pe-sec-title">{HELPER_SETTINGS_TITLE}</span>
        <span className="pe-phone-helper-now" data-test="pe-phone-helper-now" title={shown}>{shown}</span>
      </summary>
      <div className="pe-sec-body">
        <label className="pe-phone-field">
          <span className="muted small">Worker</span>
          <select className="bare-select" data-test="pe-phone-worker" value={picked} onChange={(e) => update(helperAnswersPatch(answers, { worker: e.target.value }))}>
            {helper.workers.map((w) => (
              <option key={w.name} value={w.name} disabled={!w.ok}>
                {w.label}
                {w.name === helper.suggested ? ' (suggested)' : ''}
                {!w.ok && w.note ? ` · ${w.note}` : ''}
              </option>
            ))}
            <option value={WORKER_AUTO}>{WORKER_AUTO_LABEL}</option>
          </select>
        </label>
        <div className="pe-phone-ticks">
          {switches.map((s) => (
            <label key={s.key} className={`pe-research pe-qqloop pe-phone-tick${s.suggested ? ' suggested' : ''}`} data-test={`pe-phone-${s.key}`} title={s.title}>
              <input type="checkbox" checked={s.on} onChange={(e) => update(helperAnswersPatch(answers, { switch: s.key, on: e.target.checked }))} /> {s.label}
            </label>
          ))}
        </div>
        {qqOn && helper.visualOffered && (
          <label className="pe-phone-field" data-test="pe-phone-qqmode">
            <span className="muted small">{QQ_LABEL} checks</span>
            <select className="bare-select" value={qqModeOf(answers.qqMode) ?? ''} onChange={(e) => update(helperAnswersPatch(answers, { qqMode: qqModeOf(e.target.value) ?? '' }))}>
              {QQ_MODE_CHOICES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
            </select>
          </label>
        )}
      </div>
    </details>
  )
}
