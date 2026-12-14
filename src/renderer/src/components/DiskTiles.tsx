// The stat cards of EVANI AI's Disk clean-up (DiskAllProjectsPanel.tsx, also inline in her chat, and
// DiskParts.tsx' three groups). Every figure counts up to its new value (src/renderer/src/countUp.ts) instead of jumping,
// and while a check is going the card carries a quiet shimmer (`scanning`); a card whose figure is not known yet says
// "Counting…" (`pending`). When the check is over the cards show its result, which is what counts.

import { countOf } from '../../../shared/diskAll'
import { bytesText } from '../../../shared/diskRetention'
import { useCountUp } from '../countUp'
import type { KeyboardEvent } from 'react'

// A size in words that counts up: "3.2 GB".
export function Bytes({ value }: { value: number }) {
  return <>{bytesText(Math.round(useCountUp(value)))}</>
}

// A count in words that counts up: "41,230 files".
export function Counted({ value, one, many }: { value: number; one: string; many?: string }) {
  return <>{countOf(useCountUp(value), one, many)}</>
}

export interface TileProps {
  label: string
  title?: string
  main?: boolean
  scanning?: boolean // a check is going: the shimmer
  pending?: boolean // this card's figure is not known yet
  bytes: number
  // Up to three more figures for the line under the size; each counts up too.
  count?: number
  reclaim?: number
  extra?: number
  note: (n: { count: number; reclaim: number; extra: number }) => string
  className?: string
  testId?: string
  data?: Record<string, string>
  // A card that opens its items in the list below (the three groups: DiskParts.tsx GroupTiles); `pressed`: it is open.
  onClick?: () => void
  pressed?: boolean
}

export function Tile({ label, title, main, scanning, pending, bytes, count = 0, reclaim = 0, extra = 0, note, className = '', testId, data, onClick, pressed }: TileProps) {
  const shownBytes = useCountUp(bytes)
  const n = { count: Math.round(useCountUp(count)), reclaim: Math.round(useCountUp(reclaim)), extra: Math.round(useCountUp(extra)) }
  const attrs: Record<string, string> = {}
  for (const [k, v] of Object.entries(data ?? {})) attrs[`data-${k}`] = v
  const press = onClick
    ? {
        role: 'button',
        tabIndex: 0,
        'aria-pressed': !!pressed,
        onClick,
        onKeyDown: (e: KeyboardEvent) => {
          if (e.key !== 'Enter' && e.key !== ' ') return
          e.preventDefault()
          onClick()
        }
      }
    : {}
  return (
    <div
      className={`disk-tile${main ? ' main' : ''}${scanning ? ' scanning' : ''}${pending ? ' pending' : ''}${onClick ? ' pickable' : ''}${pressed ? ' picked' : ''}${className ? ` ${className}` : ''}`}
      title={title}
      aria-busy={scanning || undefined}
      data-testid={testId}
      {...attrs}
      {...press}
    >
      <span className="disk-tile-label">{label}</span>
      <strong>{pending ? '…' : bytesText(Math.round(shownBytes))}</strong>
      <span className="muted">{pending ? 'Counting…' : note(n)}</span>
    </div>
  )
}
