// Evani-branded tab labels on the tab bar: "Evani.Link" is drawn as the Evani "E" logomark followed by ".Link"
// (owner, 2026-11-16: "instead of using the word Evani. on the evani tabs use the E logo and make it match the
// colour switch for dark mode, light modes etc."; colour: "Same colour as the tab's writing: light on dark, dark on
// light"). The label itself stays "Evani.Link": it is the tab's accessible name, tooltip, Settings list entry and
// what agents search by; only the bar draws the mark. Pure: no React. tests/evaniTabLabel.test.mjs.

// The E of resources/icon.svg (the app icon's own "E" outline, one closed path; nothing redrawn), cropped to its
// own box: x 290..702, y 210..770 of the 1024 icon, moved to the origin.
export const EVANI_E_PATH = 'M0 0H400V108H176V228H360V332H176V452H412V560H0Z'
export const EVANI_E_VIEWBOX = '0 0 412 560'
// The mark's size in em of the label's font: as tall as a capital letter (about 0.72 em), so it sits on the baseline.
export const EVANI_E_HEIGHT_EM = 0.72
export const EVANI_E_WIDTH_EM = (EVANI_E_HEIGHT_EM * 412) / 560
export const EVANI_E_GAP_EM = 0.03 // a hair of air between the mark and the dot

// "Evani.Link" → ".Link"; a label that doesn't start with "Evani." (any case of the word, a real name after it) → null.
export function evaniTabRest(label: string): string | null {
  const m = /^Evani(\.[^\s.].*)$/i.exec(String(label ?? ''))
  return m ? m[1] : null
}

// The width the mark takes, in px, at a font size.
export const evaniMarkWidthPx = (fontPx: number): number => (EVANI_E_WIDTH_EM + EVANI_E_GAP_EM) * fontPx

// A tab's width on the bar needs the text only after the mark.
export function evaniTabMeasure(label: string, fontPx: number, textWidth: (s: string) => number): number {
  const rest = evaniTabRest(label)
  return rest === null ? textWidth(label) : textWidth(rest) + evaniMarkWidthPx(fontPx)
}
