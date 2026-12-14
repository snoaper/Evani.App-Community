// The three looks side by side, each a little picture of Evani.App drawn in it (tours.css
// .tour-looks). Picking one switches to it at once and saves it (theme.ts setTheme). First-time
// setup's first step uses it big (FirstRun.tsx LookStep).

import { setTheme, useThemeChoice } from '../theme'
import type { ThemeChoice } from '../../../shared/themeChoice'
import '../tours.css'

export const LOOKS: { id: ThemeChoice; name: string; line: string }[] = [
  { id: 'light', name: 'Light', line: 'Clean and bright' },
  { id: 'dark', name: 'Dark', line: 'Easy on the eyes' },
  { id: 'sticker', name: 'Sticker Shop', line: 'Retro and playful' }
]

// `big`: larger pictures and names. `marked`: show the tick on the look shown now (false while
// following Windows, so no look looks chosen). `onPick`: after a look is applied.
export default function LookPicker({ big = false, marked = true, onPick }: { big?: boolean; marked?: boolean; onPick?: (id: ThemeChoice) => void }) {
  const shown = useThemeChoice()
  return (
    <div className={`tour-looks${big ? ' big' : ''}`} role="radiogroup" aria-label="Look" data-test="tour-looks">
      {LOOKS.map((l) => {
        const on = marked && shown === l.id
        return (
          <button
            key={l.id}
            type="button"
            role="radio"
            aria-checked={on}
            className={`tour-look look-${l.id}${on ? ' on' : ''}`}
            data-test={`tour-look-${l.id}`}
            onClick={() => {
              void setTheme(l.id)
              onPick?.(l.id)
            }}
          >
            <span className="look-pic" aria-hidden="true">
              <span className="lp-side">
                <i />
                <i />
                <i />
              </span>
              <span className="lp-main">
                <span className="lp-bubble" />
                <span className="lp-bubble me" />
                <span className="lp-box" />
              </span>
            </span>
            <span className="look-name">
              {l.name}
              {on && <span className="look-tick"> ✓</span>}
            </span>
            <span className="look-line">{l.line}</span>
          </button>
        )
      })}
    </div>
  )
}
