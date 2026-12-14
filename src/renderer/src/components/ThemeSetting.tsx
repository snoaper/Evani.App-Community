// Settings › General › Appearance: follow Windows, or always light, dark or
// Sticker Shop (theme.ts). Saved at once; the switch in the top bar sets it too.

import { useState } from 'react'
import { setTheme, useThemeChoice, type ThemeChoice } from '../theme'
import { errorText } from '../util'
import { SettingRow, controlId } from './SettingRow'

type Choice = 'system' | ThemeChoice

const CHOICES: { value: Choice; label: string }[] = [
  { value: 'system', label: 'Follow Windows' },
  { value: 'dark', label: 'Dark' },
  { value: 'light', label: 'Light' },
  { value: 'sticker', label: 'Sticker Shop (retro)' }
]
const NOW: Record<ThemeChoice, string> = { dark: 'dark', light: 'light', sticker: 'Sticker Shop' }

export default function ThemeSetting({ value }: { value?: ThemeChoice }) {
  const shown = useThemeChoice()
  const [choice, setChoice] = useState<Choice>(value ?? 'system')
  const [error, setError] = useState('')
  const choose = async (next: Choice) => {
    setChoice(next)
    setError('')
    try {
      await setTheme(next)
    } catch (e) {
      setError(errorText(e))
    }
  }
  return (
    <SettingRow id="theme" description={`Now: ${NOW[shown]}${choice === 'system' ? ', as Windows is set' : ''}.`}>
      <select id={controlId('theme')} value={choice} onChange={(e) => void choose(e.target.value as Choice)}>
        {CHOICES.map((c) => (
          <option key={c.value} value={c.value}>
            {c.label}
          </option>
        ))}
      </select>
      {error && <span className="error-line">{error}</span>}
    </SettingRow>
  )
}
