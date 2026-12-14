// Settings › AI & replies › QQloop: its visual review and code review, each with its own account and model (or
// Automatic) from the accounts already connected (src/shared/qqReviewKinds.ts). Nothing is sent by choosing here: a review only happens on a
// task where its tick is on, and the card says what goes where first.

import type { Settings } from '../../../shared/types'
import { qqAutoVisualPick, qqPickerEntries, qqReviewSettingsOf, qqSendsLine, type QQReviewSettings } from '../../../shared/qqReviewKinds'
import { SettingRow, controlId } from './SettingRow'
import { QQSettingsPicker, useQQReviewerChoices } from './QQReviewPickers'

interface RowProps {
  settings: Settings
  save: (next: QQReviewSettings) => void
}

// Shown only with no Claude account to look at pictures: any signed-in one will do, the helper's own included (QQ-10).
const NO_CLAUDE = 'There’s no signed-in Claude account to look at the pictures. Sign one in under Settings › Accounts, or pick a reviewer here.'

export function QQVisualReviewRow({ settings, save }: RowProps) {
  const review = qqReviewSettingsOf(settings)
  const choices = useQQReviewerChoices()
  const usable = choices.filter((c) => c.usable)
  // A suggestion only, with nothing chosen for you: another maker reviewing Claude's work.
  const suggested = qqPickerEntries(usable, { engine: 'claude' }, 'visual').find((e) => e.suggested)
  // Automatic, as far as Settings can tell (the card checks again against who builds each task).
  const auto = review.visual ? undefined : qqAutoVisualPick(usable, { engine: 'claude' })
  return (
    <SettingRow
      id="qqVisualReview"
      stack
      more="QQloop visual review looks at pictures of the work. It runs on a task with QQloop ticked when the reviewer and the helper agree the task needs it (pictures, 3D models, animations, videos, textures, how a screen looks), or when you choose it on the brief card. Choosing here sends nothing: a review only happens on a task with QQloop on, and the card says first what goes where. Left on Automatic it uses another of your Claude models or accounts, never another company's AI. The reviewer sees only pictures, measured numbers such as frame time, frame rate, memory and load time, and your own words: never your code. It can't judge how things move or feel, or sound."
    >
      <span className="qq-setting" data-test="qq-visual-setting">
        <QQSettingsPicker kind="visual" id={controlId('qqVisualReviewer')} value={review.visual} choices={choices} onChange={(pick) => { const { visual: _gone, visualOn: _old, ...rest } = review; save(pick ? { ...rest, visual: pick } : rest) }} />
        {!review.visual && !auto && <span className="muted small" data-test="qq-needs-second">{NO_CLAUDE}</span>}
        {!review.visual && suggested && <span className="muted small" data-test="qq-suggested">Suggested for work Claude built: {suggested.accountLabel} (OpenAI). You choose; nothing is picked for you.</span>}
        {(review.visual || auto) && <span className="muted small" data-test="qq-sends">{qqSendsLine('visual', review.visual ?? auto)}</span>}
      </span>
    </SettingRow>
  )
}

export function QQCodeReviewerRow({ settings, save }: RowProps) {
  const review = qqReviewSettingsOf(settings)
  const choices = useQQReviewerChoices()
  return (
    <SettingRow
      id="qqCodeReviewer"
      stack
      more="QQloop code review reads the code changes and test results and checks the work against what you asked, with the same analytical checks as always. Left on Automatic it chooses exactly as it always has. A reviewer you choose here is used as it is: if it can't run, you get a card, and it is never swapped for another by itself."
    >
      <span className="qq-setting" data-test="qq-code-setting">
        <QQSettingsPicker kind="code" id={controlId('qqCodeReviewer')} value={review.code} choices={choices} onChange={(pick) => { const { code: _gone, ...rest } = review; save(pick ? { ...rest, code: pick } : rest) }} />
        {review.code && <span className="muted small" data-test="qq-code-sends">{qqSendsLine('code', review.code)}</span>}
      </span>
    </SettingRow>
  )
}
