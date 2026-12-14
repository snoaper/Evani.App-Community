// A tab's name on the bar. An Evani-branded tab ("Evani.Link") shows the Evani "E" logomark in place of "Evani",
// then the rest (".Link"); the mark is vector and filled with currentColor, so it takes the tab's own writing colour
// (muted, text on hover and when active) in every theme and recolours with the theme, no reload.
// The full name stays as the accessible name (aria-label) and, with the tab's tooltip, as the title.
// src/shared/evaniTabLabel.ts.

import { EVANI_E_GAP_EM, EVANI_E_HEIGHT_EM, EVANI_E_PATH, EVANI_E_VIEWBOX, EVANI_E_WIDTH_EM, evaniTabRest } from '../../../shared/evaniTabLabel'

export default function EvaniTabLabel({ label }: { label: string }) {
  const rest = evaniTabRest(label)
  if (rest === null) return <>{label}</>
  return (
    <span className="evani-tab-label" aria-label={label} role="img">
      <svg
        className="evani-mark"
        aria-hidden="true"
        focusable="false"
        viewBox={EVANI_E_VIEWBOX}
        style={{ width: `${EVANI_E_WIDTH_EM}em`, height: `${EVANI_E_HEIGHT_EM}em`, marginRight: `${EVANI_E_GAP_EM}em` }}
        fill="currentColor"
      >
        <path d={EVANI_E_PATH} />
      </svg>
      <span aria-hidden="true">{rest}</span>
    </span>
  )
}
