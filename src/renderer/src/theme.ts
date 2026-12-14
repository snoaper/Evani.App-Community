// Light, dark or Sticker Shop. The window follows its prefers-color-scheme, which
// the main process sets from your choice (Settings: theme) or, with none, from
// Windows (src/main/index.ts: nativeTheme.themeSource). Sticker Shop (retro, the
// evani.app website's look; sticker.css) is light underneath: data-theme stays
// 'light' and data-skin='sticker' adds its own colours, outlines and shadows, so
// light and dark never change because of it. The switch (components/ThemeToggle.tsx)
// changes it at once, with a short cross-fade, then saves the choice. Embedded
// pages (the Browser tab, app previews) keep their own colours: only Evani.App's
// own style sheets change.

import { useSyncExternalStore } from 'react'
import { api } from './util'
import { baseOf, type ThemeChoice } from '../../shared/themeChoice'

export type Theme = 'dark' | 'light'
export type { ThemeChoice }

const query = () => window.matchMedia('(prefers-color-scheme: dark)')
const systemTheme = (): Theme => (query().matches ? 'dark' : 'light')
// Remembered here too, so Sticker Shop is there before the first paint (no flash);
// the saved setting (main process) is the truth and corrects it once read.
const SKIN_KEY = 'evani.skin'

let current: Theme = 'dark'
let sticker = false
const listeners = new Set<() => void>()

function apply(theme: Theme, skin = sticker): void {
  current = theme
  sticker = skin
  const root = document.documentElement
  root.dataset.theme = theme
  if (skin) root.dataset.skin = 'sticker'
  else delete root.dataset.skin
  root.style.colorScheme = theme
  try {
    if (skin) localStorage.setItem(SKIN_KEY, 'sticker')
    else localStorage.removeItem(SKIN_KEY)
  } catch {
    /* storage off: the setting still applies once read */
  }
  listeners.forEach((l) => l())
}

// Before the first render: no flash of the other theme.
export function startTheme(): void {
  let remembered = false
  try {
    remembered = localStorage.getItem(SKIN_KEY) === 'sticker'
  } catch {
    /* none */
  }
  apply(remembered ? 'light' : systemTheme(), remembered)
  query().addEventListener('change', () => apply(sticker ? 'light' : systemTheme()))
  void api
    .getState()
    .then((s) => {
      const skin = s.settings.theme === 'sticker'
      if (skin !== sticker) apply(skin ? 'light' : systemTheme(), skin)
    })
    .catch(() => {})
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

// Light or dark (Sticker Shop counts as light: it is drawn on top of it).
export const useTheme = (): Theme => useSyncExternalStore(subscribe, () => current)

// What is shown: dark, light or Sticker Shop.
export const useThemeChoice = (): ThemeChoice => useSyncExternalStore(subscribe, () => (sticker ? 'sticker' : current))

// Draw this look now (a quick cross-fade where the page can), saving nothing:
// Evani Remote's phone page keeps its own choice (remote/RemoteApp.tsx).
export function applyLook(theme: Theme, skin: boolean, fade = true): void {
  if (theme === current && skin === sticker && document.documentElement.dataset.theme === theme) return
  const doc = document as Document & { startViewTransition?: (cb: () => void) => unknown }
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (fade && doc.startViewTransition && !reduced) doc.startViewTransition(() => apply(theme, skin))
  else apply(theme, skin)
}

// Switch now (a quick cross-fade where the window can), then remember it.
export async function setTheme(theme: ThemeChoice | 'system'): Promise<void> {
  const skin = theme === 'sticker'
  const base = baseOf(theme)
  if ((base && base !== current) || skin !== sticker) {
    const next = base ?? current
    const doc = document as Document & { startViewTransition?: (cb: () => void) => unknown }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (doc.startViewTransition && !reduced) doc.startViewTransition(() => apply(next, skin))
    else apply(next, skin)
  }
  // 'system' (not a theme) is saved as none: follow Windows (src/main/index.ts).
  await api.setSettings({ theme: (theme === 'system' ? 'system' : theme) as ThemeChoice })
  // Settings (if open later) shows the new choice.
  window.dispatchEvent(new Event('vibedeck:reload-state'))
}
