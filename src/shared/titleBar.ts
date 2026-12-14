// The window's top bar. On Windows the app draws it itself (renderer/src/components/
// TitleBar.tsx) and Windows only draws the three buttons on top (Electron's
// titleBarStyle 'hidden' + titleBarOverlay), so the bar can be coloured: in Sticker
// Shop it is neon pink, blue, green and more, with a glow. In dark and light it
// looks like a plain bar in the page's own colour. Other systems keep their own bar.

export const TITLE_BAR_HEIGHT = 32

// Windows only: elsewhere the system's own title bar stays.
export const customTitleBarOn = (platform: string): boolean => platform === 'win32'

export type TitleBarOverlay = { color: string; symbolColor: string; height: number }

// The buttons' own colour (a single colour: the system paints them). In Sticker Shop
// this is the lime at the right-hand end of the neon stripe (sticker.css), with ink
// symbols; the three buttons sit on that end, so they read as part of the bar.
export function titleBarOverlayOf(theme: unknown, systemDark: boolean): TitleBarOverlay {
  if (theme === 'sticker') return { color: '#b6f23a', symbolColor: '#111111', height: TITLE_BAR_HEIGHT }
  const dark = theme === 'dark' || (theme !== 'light' && systemDark)
  return dark
    ? { color: '#0a0a0a', symbolColor: '#f2f2f2', height: TITLE_BAR_HEIGHT }
    : { color: '#ffffff', symbolColor: '#0d0d0d', height: TITLE_BAR_HEIGHT }
}
