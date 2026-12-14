// The window's theme: dark, light, or "Sticker Shop" (retro: cream paper, ink
// outlines, hard offset shadows, bright sticker colours; the evani.app website's
// look). Sticker Shop is drawn on top of light (the window, title bar, menus and
// scrollbars are light underneath), so every light-mode colour still applies and
// only its own style sheet (renderer/src/sticker.css) changes things.

export type ThemeChoice = 'dark' | 'light' | 'sticker'

// What the saved setting may hold; anything else (or none) follows Windows.
export const isThemeChoice = (v: unknown): v is ThemeChoice => v === 'dark' || v === 'light' || v === 'sticker'

// What Electron's nativeTheme.themeSource gets: Sticker Shop sits on light.
export const themeSourceOf = (theme: unknown): 'dark' | 'light' | 'system' =>
  theme === 'dark' ? 'dark' : theme === 'light' || theme === 'sticker' ? 'light' : 'system'

// The light or dark underneath a choice (null: follow Windows).
export const baseOf = (theme: unknown): 'dark' | 'light' | null => (theme === 'dark' ? 'dark' : theme === 'light' || theme === 'sticker' ? 'light' : null)

// The switch in the top bar steps through them: dark, light, Sticker Shop, dark …
export const nextTheme = (shown: ThemeChoice): ThemeChoice => (shown === 'dark' ? 'light' : shown === 'light' ? 'sticker' : 'dark')

// The window's background before the page draws (no white or black flash).
export const windowBackgroundOf = (theme: unknown, systemDark: boolean): string =>
  theme === 'sticker' ? '#fff4d6' : (baseOf(theme) ?? (systemDark ? 'dark' : 'light')) === 'dark' ? '#0a0a0a' : '#ffffff'
