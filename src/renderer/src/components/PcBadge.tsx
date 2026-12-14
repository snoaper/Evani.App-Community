// A tiny PC glyph beside a message of a project synced with other PCs: which PC it was typed on, or which PC a reply
// came from. It sits in the chat's side margin (your messages on the right, answers on the left), so the messages
// themselves look exactly as they always do. Its tooltip (the app's own hover label, also shown on keyboard focus) says
// where it was typed or ran and how far the job is, then what the icon, its colour and its dot mean (badgeTooltip in
// src/shared/syncBadge.ts). The small dot on it is running, waiting, done or a problem. The same glyph on every message,
// only its colour (one per PC) and dot change, so the chat reads as one conversation with one person wherever it is
// looked at.

import type { CSSProperties } from 'react'
import { badgeTooltip, pcHue, type BadgeTone } from '../../../shared/syncBadge'
import { useFloatTip } from './FloatTip'
import '../projectSync.css'

// `title`: what it says now ("Done on this PC (Desk PC)."); `part`: a message typed on a PC, or an answer from one.
// `tip`: the whole tooltip, for a badge that isn't on a message (a job's row in the Threads tab, JobOriginBadge.tsx).
export default function PcBadge({ pc, title, part, tone, test, tip: tipWords }: { pc: string; title: string; part: 'typed' | 'ran'; tone?: BadgeTone; test: string; tip?: string }) {
  const style = { '--pc-hue': pcHue(pc) } as CSSProperties
  const words = tipWords ?? badgeTooltip(title, part, tone)
  const tip = useFloatTip(words, 'pc-tip')
  return (
    <>
      <span className="pc-badge" style={style} role="img" tabIndex={0} aria-label={title} data-test={test} data-tone={tone} data-tip={words} {...tip.bind}>
        <span className="pc-badge-mark">
          <svg className="pc-badge-glyph" viewBox="0 0 16 16" width="12" height="12" aria-hidden focusable="false">
            <rect x="2" y="2.5" width="12" height="8" rx="1.4" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="M5.5 13.5h5M8 10.5v3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          {tone && <span className="pc-badge-dot" aria-hidden />}
        </span>
      </span>
      {tip.node}
    </>
  )
}
