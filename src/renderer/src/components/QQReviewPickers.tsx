// QQ review's reviewer pickers (src/shared/qqReviewKinds.ts): from the accounts already connected, nothing else.
// Settings has an account and a model; the brief card has one list with what each choice is, best kind first.

import { useMemo } from 'react'
import { modelAllowed } from '../../../shared/modelToggles'
import {
  QQ_KIND_LABEL,
  cleanReviewerPick,
  qqChoiceLabel,
  qqGivesUpLine,
  qqPickerEntries,
  qqReviewerChoices,
  qqSendsLine,
  reviewerPickKey,
  reviewerPickOfKey,
  type QQBuilderIdentity,
  type QQReviewKind,
  type QQReviewerChoice,
  type QQReviewerPick
} from '../../../shared/qqReviewKinds'
import { useAiAccounts } from '../aiAccountStore'
import { useEnabledCatalog } from '../modelCatalogStore'

export function useQQReviewerChoices(): QQReviewerChoice[] {
  const accounts = useAiAccounts()
  const catalog = useEnabledCatalog()
  return useMemo(
    () =>
      qqReviewerChoices({
        claude: accounts.flatMap((a) => (a.provider === 'claude' ? [a.account] : [])),
        openai: accounts.flatMap((a) => (a.provider === 'openai' ? [a.account] : [])),
        claudeModels: catalog.models,
        allowed: (id) => modelAllowed(id, true) // the owner's own pick may be a model set to Manual; never one switched off
      }),
    [accounts, catalog]
  )
}

// ---- Settings: an account, then a model of that account ----

export function QQSettingsPicker({ kind, value, choices, onChange, id }: { kind: QQReviewKind; value: QQReviewerPick | undefined; choices: readonly QQReviewerChoice[]; onChange: (pick: QQReviewerPick | undefined) => void; id: string }) {
  const accounts = useMemo(() => {
    const seen = new Map<string, QQReviewerChoice>()
    for (const c of choices) if (!seen.has(`${c.engine}:${c.account}`)) seen.set(`${c.engine}:${c.account}`, c)
    return [...seen.values()]
  }, [choices])
  const accountKey = value ? `${value.engine}:${value.account}` : ''
  const models = choices.filter((c) => `${c.engine}:${c.account}` === accountKey)
  const gone = value && !choices.some((c) => c.key === reviewerPickKey(value))
  return (
    <span className="qq-picker" data-test={`qq-settings-picker-${kind}`}>
      <select
        id={id}
        className="bare-select"
        aria-label={`${QQ_KIND_LABEL[kind]}: account`}
        value={accountKey}
        onChange={(e) => {
          const first = choices.find((c) => `${c.engine}:${c.account}` === e.target.value)
          onChange(first ? { engine: first.engine, account: first.account, model: first.model } : undefined)
        }}
      >
        <option value="">{kind === 'code' ? 'Automatic' : 'Automatic: another of your Claude models or accounts'}</option>
        {accounts.map((c) => (
          <option key={`${c.engine}:${c.account}`} value={`${c.engine}:${c.account}`} disabled={!c.usable} title={c.why}>
            {c.engine === 'codex' ? `${c.accountLabel} (OpenAI)` : c.accountLabel}
            {!c.usable ? ' · not connected' : ''}
          </option>
        ))}
      </select>
      {value && (
        <select
          className="bare-select"
          aria-label={`${QQ_KIND_LABEL[kind]}: model`}
          value={value.model}
          onChange={(e) => onChange({ engine: value.engine, account: value.account, model: e.target.value })}
        >
          {gone && <option value={value.model}>{value.model}: no longer available</option>}
          {models.map((c) => (
            <option key={c.key} value={c.model}>
              {c.modelName}
            </option>
          ))}
        </select>
      )}
    </span>
  )
}

// ---- The brief card: one list per ticked review, with the plain statement of what goes where ----

// autoPick: who Automatic means for Visual review on this card (qqAutoVisualPick); Code review's Automatic is decided later.
export function QQCardPicker({ kind, value, auto, autoPick, choices, builder, onChange }: { kind: QQReviewKind; value: QQReviewerPick | undefined; auto?: boolean; autoPick?: QQReviewerPick; choices: readonly QQReviewerChoice[]; builder: QQBuilderIdentity; onChange: (key: string) => void }) {
  const entries = useMemo(() => qqPickerEntries(choices, builder, kind), [choices, builder, kind])
  const key = value ? reviewerPickKey(value) : ''
  const entry = entries.find((e) => e.key === key)
  const autoEntry = autoPick ? entries.find((e) => e.key === reviewerPickKey(autoPick)) : undefined
  const autoLabel = kind === 'code' ? 'Automatic, as it always chose' : autoEntry ? `Automatic: ${qqChoiceLabel(autoEntry)}` : 'Automatic: no signed-in Claude account'
  const blocked = entry?.blocked ?? (value && !entry ? 'That reviewer isn’t available any more: its account or model has gone. Pick another.' : auto && kind === 'visual' && !autoEntry && !value ? 'There’s no signed-in Claude account to review it. Pick another reviewer, or choose code review only.' : undefined)
  return (
    <div className="pe-review-row" data-test={`pe-review-${kind}`}>
      <label className="pe-review-pick">
        <span className="muted small">{QQ_KIND_LABEL[kind]} by</span>
        <select className="bare-select" value={key || (auto ? 'auto' : '')} data-test={`pe-reviewer-${kind}`} onChange={(e) => onChange(e.target.value)} title={entry ? `${qqChoiceLabel(entry)}. ${entry.secondLabel}` : undefined}>
          {auto ? <option value="auto">{autoLabel}</option> : <option value="" disabled>Choose who reviews it…</option>}
          {value && !entry && <option value={key}>{value.model}: no longer available</option>}
          {entries.map((e) => (
            <option key={e.key} value={e.key} disabled={!!e.blocked && e.key !== key} title={e.blocked}>
              {qqChoiceLabel(e)} · {e.secondLabel}
              {e.suggested ? ' · Suggested' : ''}
              {e.blocked ? ' · can’t be chosen' : ''}
            </option>
          ))}
        </select>
      </label>
      {blocked && <div className="pe-review-warn small" role="alert" data-test={`pe-review-refused-${kind}`}>{blocked}</div>}
      {(value || (auto && (kind === 'code' || autoEntry))) && <div className="muted small pe-review-line" data-test={`pe-review-sends-${kind}`}>{qqSendsLine(kind, value ?? (kind === 'visual' ? autoPick : undefined))}</div>}
    </div>
  )
}

export function QQCardGivesUp({ code, visual }: { code: boolean; visual: boolean }) {
  const line = qqGivesUpLine({ code, visual })
  return line ? <div className="muted small pe-review-line" data-test="pe-review-gives-up">{line}</div> : null
}

export const qqCardPickFrom = (key: string): QQReviewerPick | undefined => cleanReviewerPick(reviewerPickOfKey(key))
