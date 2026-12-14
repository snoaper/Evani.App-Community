// The theme switch in the top bar: dark, light, Sticker Shop, at once (theme.ts).
// It shows the theme you're in: a moon, a sun, or a little star sticker.

import { setTheme, useThemeChoice } from '../theme'
import { nextTheme } from '../../../shared/themeChoice'

const NEXT_LABEL = { dark: 'Switch to light mode', light: 'Switch to Sticker Shop (retro)', sticker: 'Switch to dark mode' } as const

export default function ThemeToggle() {
  const shown = useThemeChoice()
  const label = NEXT_LABEL[shown]
  return (
    <button type="button" className={`theme-toggle is-${shown}`} data-test="theme-toggle" title={label} aria-label={label} onClick={() => void setTheme(nextTheme(shown))}>
      <svg className="tt-sun" viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
        <circle cx="8" cy="8" r="3.1" fill="currentColor" />
        <g stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
          <path d="M8 1.2v1.6M8 13.2v1.6M1.2 8h1.6M13.2 8h1.6M3.2 3.2l1.1 1.1M11.7 11.7l1.1 1.1M3.2 12.8l1.1-1.1M11.7 4.3l1.1-1.1" />
        </g>
      </svg>
      <svg className="tt-moon" viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
        <path d="M13.4 10.2A5.6 5.6 0 0 1 5.8 2.6a5.6 5.6 0 1 0 7.6 7.6Z" fill="currentColor" />
      </svg>
      <svg className="tt-sticker" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
        <path d="M8 1.4l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.2l-3.8 2 .7-4.3-3.1-3 4.3-.6Z" fill="#ffd43b" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      </svg>
    </button>
  )
}
