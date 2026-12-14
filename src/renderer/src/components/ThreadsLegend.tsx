// The Threads legend (owner's request, 2026-11-08): a small "Legend" button in the Threads header, next to the
// computer queue's, that opens a floating box under it with every shape a thread row uses and what it means.
// Each sample is drawn by the component the rows use (MilestoneBar's Node and HandoverMark, RunStatusChip's
// StatusChipFace); the words and the list come from src/shared/threadLegend.ts, keyed by the rows' own status
// types. Closes on an outside click, Escape, the button again, or when the page scrolls under it.
// Placed by the button's own position (fixed, kept inside the window), so it works at any width.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { lookWords, type MilestoneType, type NodeLook } from '../../../shared/milestones'
import { LEGEND_CHIPS, LEGEND_MARKS, legendSections, type LegendSection } from '../../../shared/threadLegend'
import type { RunStatusKind } from '../../../shared/runStatus'
import { HandoverMark, Node as StepNode } from './MilestoneBar'
import { StatusChipFace } from './RunStatusChip'
import '../milestones.css'
import './threadsLegend.css'

const MARGIN = 8
const GAP = 4

function Sample({ section, rowKey, label }: { section: LegendSection['id']; rowKey: string; label: string }) {
  if (section === 'shapes') return <StepNode node={{ type: rowKey as MilestoneType, label, look: 'done', tip: label }} />
  if (section === 'states') return <StepNode node={{ type: 'build', label, look: rowKey as NodeLook, tip: label }} />
  if (section === 'chips') return <StatusChipFace kind={rowKey as RunStatusKind} text={LEGEND_CHIPS[rowKey as RunStatusKind].text} tip={LEGEND_CHIPS[rowKey as RunStatusKind].meaning} />
  const tip = rowKey === 'review' ? LEGEND_MARKS.review.text : LEGEND_MARKS.handover.text
  return <HandoverMark marker={{ milestone: 0, fraction: 0, tip, ...(rowKey === 'review' ? { review: true } : {}) }} />
}

// The samples sit in a .mplan so they take its node size and theme colours (milestones.css), minus the row layout.
export function LegendList() {
  return (
    <div className="tl-sections">
      {legendSections().map((s) => (
        <section key={s.id} className="tl-section" data-section={s.id}>
          <h3>{s.title}</h3>
          <ul>
            {s.rows.map((r) => (
              <li key={r.key} data-test="threads-legend-row" data-key={r.key}>
                <span className="mplan tl-sample" data-kind={s.id}>
                  <Sample section={s.id} rowKey={r.key} label={s.id === 'states' ? lookWords(r.key as NodeLook) : r.label} />
                </span>
                <span className="tl-words">
                  {s.id !== 'chips' && <strong>{r.label}</strong>}
                  <span>{r.meaning}</span>
                </span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  )
}

export default function ThreadsLegend() {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLSpanElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number; maxHeight: number } | null>(null)

  const place = () => {
    const b = button.current?.getBoundingClientRect()
    const p = panel.current
    if (!b || !p) return
    const vw = document.documentElement.clientWidth
    const vh = document.documentElement.clientHeight
    const left = Math.max(MARGIN, Math.min(b.right - p.offsetWidth, vw - p.offsetWidth - MARGIN))
    const top = b.bottom + GAP
    setPos({ left, top, maxHeight: Math.max(160, vh - top - MARGIN) })
  }
  useLayoutEffect(() => {
    if (open) place()
    else setPos(null)
  }, [open])
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false)
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    const onScroll = (e: Event) => !panel.current?.contains(e.target as Node) && setOpen(false)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [open])

  return (
    <span className="threads-legend" ref={box}>
      <button
        ref={button}
        type="button"
        className={`threads-legend-button${open ? ' open' : ''}`}
        aria-expanded={open}
        aria-controls="threads-legend-panel"
        aria-haspopup="dialog"
        title="What the shapes on the thread rows mean"
        data-test="threads-legend-button"
        onClick={() => setOpen(!open)}
      >
        Legend
      </button>
      {open && (
        <div
          id="threads-legend-panel"
          ref={panel}
          className="threads-legend-panel"
          role="dialog"
          aria-label="What the shapes on thread rows mean"
          data-test="threads-legend-panel"
          style={{ left: pos?.left ?? 0, top: pos?.top ?? 0, maxHeight: pos?.maxHeight, visibility: pos ? 'visible' : 'hidden' }}
        >
          <LegendList />
        </div>
      )}
    </span>
  )
}
