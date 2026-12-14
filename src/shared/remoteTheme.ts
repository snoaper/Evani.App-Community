// Evani Remote's phone page (docs/remote.md): the desktop's looks, light and dark.
// Auto follows the PC: its Sticker Shop skin (the evani.app website's look) or
// its plain light or dark. When the PC is on Sticker or follows Windows, light or
// dark follows the phone's own setting; Sticker is the default look then too.
// The manual choices: Sticker, Sticker dark, Light and Dark. Sticker dark (the
// website's night sheet: deep purple paper, cream outlines) exists on the phone
// only (remote/phone.css). Remembered on the phone itself (each phone its own);
// pure, so it can be tested.

export type RemoteThemeChoice = 'system' | 'sticker' | 'sticker-dark' | 'light' | 'dark'

export const REMOTE_THEME_CHOICES: readonly RemoteThemeChoice[] = ['system', 'sticker', 'sticker-dark', 'light', 'dark']

export const REMOTE_THEME_LABEL: Record<RemoteThemeChoice, string> = { system: 'Auto', sticker: 'Sticker', 'sticker-dark': 'Sticker dark', light: 'Light', dark: 'Dark' }

export const REMOTE_THEME_KEY = 'evani.remote.theme'
// The PC's own theme as last heard, so Auto draws it before the first paint.
export const REMOTE_PC_THEME_KEY = 'evani.remote.pcTheme'

export interface RemoteLook {
  theme: 'dark' | 'light'
  skin: 'sticker' | null
}

// The PC's saved theme (Settings: theme), as the phone hears it: anything else follows Windows.
export type PcTheme = 'dark' | 'light' | 'sticker' | null

export const parseThemeChoice = (v: unknown): RemoteThemeChoice => (REMOTE_THEME_CHOICES.includes(v as RemoteThemeChoice) ? (v as RemoteThemeChoice) : 'system')
export const parsePcTheme = (v: unknown): PcTheme => (v === 'dark' || v === 'light' || v === 'sticker' ? v : null)

// What to draw for a choice, given whether the phone is set to dark and the PC's theme.
export function lookFor(choice: unknown, systemDark: boolean, pcTheme: unknown = null): RemoteLook {
  const c = parseThemeChoice(choice)
  const phone = systemDark ? 'dark' : 'light'
  if (c === 'sticker') return { theme: 'light', skin: 'sticker' }
  if (c === 'sticker-dark') return { theme: 'dark', skin: 'sticker' }
  if (c === 'light' || c === 'dark') return { theme: c, skin: null }
  const pc = parsePcTheme(pcTheme)
  // Auto: a plain light or dark PC as it is; Sticker (or Windows' own) in the phone's light or dark.
  if (pc === 'light' || pc === 'dark') return { theme: pc, skin: null }
  return { theme: phone, skin: 'sticker' }
}

// The theme button: Auto, Sticker, Sticker dark, Light, Dark, then Auto again.
export function nextThemeChoice(choice: unknown): RemoteThemeChoice {
  const c = parseThemeChoice(choice)
  return REMOTE_THEME_CHOICES[(REMOTE_THEME_CHOICES.indexOf(c) + 1) % REMOTE_THEME_CHOICES.length]
}

// The phone's status bar colour (meta theme-color) for a look: the page's own top.
export function statusBarColour(look: RemoteLook): string {
  if (look.skin === 'sticker') return look.theme === 'dark' ? '#17112a' : '#fff4d6'
  return look.theme === 'dark' ? '#0a0a0a' : '#ffffff'
}
