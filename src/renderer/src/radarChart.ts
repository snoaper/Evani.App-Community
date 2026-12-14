// The Evani.commons radar (evaniRadar.js, copied from Evani.Dev under MIT) for the finished cards in the chat
// (FinishedCards.tsx). It returns an SVG string whose text it escapes itself; null when the card has no radar
// (payload.radar null: a classic, pre-radar column) or the chart couldn't load.

import './evaniRadar.js'
import type { FinishedRadar } from '../../shared/finishedCards'

interface RadarApi {
  radarSVG(d: unknown, o?: { size?: number; big?: boolean; id?: string; title?: string }): string
}
const radar = (): RadarApi | null => {
  const r = (globalThis as { EvaniRadar?: RadarApi }).EvaniRadar
  return r && typeof r.radarSVG === 'function' ? r : null
}

export function radarSvg(data: FinishedRadar | null, id: string, label?: string): string | null {
  const r = radar()
  if (!data || !r) return null
  try {
    return r.radarSVG({ scores: data.scores, reasons: data.reasons, total: data.total ?? undefined, label: label || data.label || undefined }, { id: id.replace(/[^\w-]/g, ''), size: 300 })
  } catch {
    return null
  }
}
