// Small line icons for the Workflows tab (WorkflowsPanel.tsx), hand-drawn on a 16x16 grid in currentColor (the app
// draws its own icons; see ChatIcons.tsx). The handshake is Lucide's, shared from MilestoneBar.tsx (ISC licence).

import type { ReactNode } from 'react'
import type { NodeLook } from '../../../shared/milestones'
import { HANDSHAKE } from './MilestoneBar'

const S = ({ children, size = 14, className = '' }: { children: ReactNode; size?: number; className?: string }) => (
  <svg className={`wf-ic ${className}`} viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    {children}
  </svg>
)

export const IconSearch = () => <S><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5L14 14" /></S>
export const IconFilter = () => <S><path d="M2 3h12L9.5 8.5V13l-3-1.5V8.5Z" /></S>
export const IconMore = () => <S><circle cx="3.5" cy="8" r="0.6" fill="currentColor" /><circle cx="8" cy="8" r="0.6" fill="currentColor" /><circle cx="12.5" cy="8" r="0.6" fill="currentColor" /></S>
export const IconLock = ({ size = 14 }: { size?: number }) => <S size={size}><rect x="3" y="7" width="10" height="7" rx="1.5" /><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" /></S>
export const IconCheckCircle = ({ size = 14 }: { size?: number }) => (
  <svg className="wf-ic wf-ic-ok" viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
    <circle cx="8" cy="8" r="7" fill="currentColor" />
    <path d="M4.8 8.2l2.1 2.1 4.3-4.5" fill="none" stroke="var(--bg-raised)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)
export const IconSparkle = ({ size = 14 }: { size?: number }) => <S size={size}><path d="M8 1.5l1.4 4.1L13.5 7 9.4 8.4 8 12.5 6.6 8.4 2.5 7l4.1-1.4Z" /><path d="M13 11.5l.5 1.5 1.5.5-1.5.5-.5 1.5-.5-1.5-1.5-.5 1.5-.5Z" /></S>
export const IconBranch = () => <S><circle cx="4" cy="3.5" r="1.6" /><circle cx="4" cy="12.5" r="1.6" /><circle cx="12" cy="6" r="1.6" /><path d="M4 5.1v5.8M12 7.6c0 2.4-3 2.6-6.6 4" /></S>
export const IconCalendar = () => <S><rect x="2.5" y="3.5" width="11" height="10" rx="1.5" /><path d="M2.5 6.5h11M5.5 2v3M10.5 2v3" /></S>
export const IconClock = () => <S><circle cx="8" cy="8" r="6" /><path d="M8 4.5V8l2.5 1.5" /></S>
export const IconPlay = ({ size = 14 }: { size?: number }) => (
  <svg className="wf-ic" viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false"><path d="M4.5 2.8v10.4L13 8Z" fill="currentColor" /></svg>
)
export const IconCopy = () => <S><rect x="5" y="5" width="8.5" height="8.5" rx="1.5" /><path d="M10.5 5V3.5A1.5 1.5 0 0 0 9 2H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5H5" /></S>
export const IconNoEdit = () => <S><circle cx="8" cy="8" r="6" /><path d="M3.8 12.2l8.4-8.4" /></S>
export const IconPointer = () => <S><path d="M3.5 2.5l9 5-4 1.2 2.3 4.3-1.6.8-2.3-4.3-3.4 2.6Z" /></S>
export const IconHand = () => <S><path d="M5.5 8V3.8a1.1 1.1 0 0 1 2.2 0V7.5M7.7 7V2.9a1.1 1.1 0 0 1 2.2 0V7.5M9.9 7.2V4a1.1 1.1 0 0 1 2.2 0v5.5c0 2.6-1.8 4.5-4.4 4.5-1.9 0-2.9-.9-3.9-2.4L2.5 9a1.1 1.1 0 0 1 1.8-1.2L5.5 9.5" /></S>
export const IconMinus = () => <S><path d="M3.5 8h9" /></S>
export const IconPlus = () => <S><path d="M3.5 8h9M8 3.5v9" /></S>
export const IconExpand = () => <S><path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" /></S>
export const IconShrink = () => <S><path d="M6 2.5V6H2.5M13.5 6H10V2.5M10 13.5V10h3.5M2.5 10H6v3.5" /></S>
export const IconChevron = () => <S><path d="M4 6l4 4 4-4" /></S>
export const IconInfo = () => <S><circle cx="8" cy="8" r="6" /><path d="M8 7.2v4M8 4.9v.1" /></S>
export const IconLayers = () => <S><path d="M8 2l6 3-6 3-6-3Z" /><path d="M2 8l6 3 6-3M2 11l6 3 6-3" /></S>
export const IconProgress = () => <S><circle cx="8" cy="8" r="6" /><path d="M8 2a6 6 0 0 1 6 6H8Z" fill="currentColor" stroke="none" /></S>
export const IconDoc = () => <S><path d="M4 1.8h5.5L12.5 5v9.2H4Z" /><path d="M9.5 1.8V5h3M6 8h4.5M6 10.5h4.5" /></S>
export const IconFlag = () => <S><path d="M3.5 14V2.5M3.5 3h8l-1.6 2.7 1.6 2.8h-8" /></S>
export const IconRobot = ({ size = 14 }: { size?: number }) => <S size={size}><rect x="2.5" y="5" width="11" height="8" rx="2.5" /><path d="M8 2.5V5M6 9h.01M10 9h.01M1 9v1.5M15 9v1.5" /><circle cx="8" cy="2.2" r="0.7" fill="currentColor" /></S>
export const IconBadge = ({ size = 14 }: { size?: number }) => (
  <svg className="wf-ic" viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
    <path d="M8 .8l1.9 1.4 2.3-.1.7 2.2 1.9 1.3-.7 2.2.7 2.2-1.9 1.3-.7 2.2-2.3-.1L8 14.8l-1.9-1.4-2.3.1-.7-2.2-1.9-1.3.7-2.2-.7-2.2 1.9-1.3.7-2.2 2.3.1Z" fill="currentColor" />
    <path d="M8 4.6l1 2.1 2.3.3-1.7 1.6.4 2.3L8 9.8l-2 1.1.4-2.3L4.7 7l2.3-.3Z" fill="var(--bg-raised)" />
  </svg>
)
export const IconHandshake = ({ size = 14 }: { size?: number }) => (
  <svg className="wf-ic" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={HANDSHAKE} /></svg>
)
// The Evani.Workflows mark: three step blocks in the step colours.
export const WorkflowsMark = () => (
  <svg className="wf-mark" viewBox="0 0 32 32" width="34" height="34" aria-hidden="true" focusable="false">
    <rect x="11" y="2" width="11" height="11" rx="2" className="wf-mark-a" />
    <rect x="3" y="15" width="11" height="11" rx="2" className="wf-mark-b" />
    <rect x="17" y="17" width="12" height="12" rx="2" className="wf-mark-c" />
  </svg>
)

// A step status as the legend draws it: Not started an empty outline, In progress a ring, Done a filled tick, Waiting
// for you a dashed ring, Blocked a cross in a box, Stopped a pause, Skipped a dotted ring.
export function StatusIcon({ look, size = 14 }: { look: NodeLook; size?: number }) {
  const p = { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': true as const, focusable: 'false' as const, className: `wf-st wf-st-${look}` }
  switch (look) {
    case 'todo': return <svg {...p}><rect x="2.5" y="2.5" width="11" height="11" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" /></svg>
    case 'current': return <svg {...p}><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.6" /><circle cx="8" cy="8" r="3" fill="currentColor" /></svg>
    case 'done': return <svg {...p}><circle cx="8" cy="8" r="7" fill="currentColor" /><path d="M4.8 8.2l2.1 2.1 4.3-4.5" fill="none" stroke="var(--bg-raised)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>
    case 'waiting': return <svg {...p}><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeDasharray="2.4 1.8" /></svg>
    case 'blocked': return <svg {...p}><rect x="1.8" y="1.8" width="12.4" height="12.4" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M5.2 5.2l5.6 5.6M10.8 5.2l-5.6 5.6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
    case 'stopped': return <svg {...p}><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M6.5 5.5v5M9.5 5.5v5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
    default: return <svg {...p}><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="0.1 2.4" strokeLinecap="round" /></svg>
  }
}
