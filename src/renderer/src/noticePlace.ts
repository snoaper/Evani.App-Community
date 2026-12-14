// Where a floating "OK" card (CustomTabsNotice.tsx, RelayPageNotice.tsx, WhatsNewVideo.tsx) sits: below the
// project's tab bar and below any other update card that is showing (never over their buttons), centred on the
// project side (the column with the project's tabs, right of the chat) and never wider than it, so at any
// window width it stays inside the content it belongs to. The card keeps its translateX(-50%).
//
// Cards that place themselves with this carry NOTICE_STACK (data-notice-stack) and stack in page order: one sits
// under the fixed update cards and under the placed cards before it, never under the ones after it. Without that
// order two placed cards each moved below the other every half second and slid off the screen together.

export interface NoticePlace {
  top: number
  left: number
  maxWidth: number
}

/** The attribute every card placed by noticePlace carries. */
export const NOTICE_STACK = 'data-notice-stack'

const GAP = 8
const EDGE = 12
// Node.DOCUMENT_POSITION_PRECEDING (as a number, so the rule runs in tests without a DOM).
const PRECEDING = 2

/** Whether `self` should stack under `other`: always under a fixed card; under a placed card only if it comes first. */
export function stacksUnder(self: Element | null, other: Element): boolean {
  if (other === self) return false
  if (!other.hasAttribute(NOTICE_STACK)) return true
  // Not drawn yet (no element): below everything for now; once drawn, the order decides.
  if (!self) return true
  return (self.compareDocumentPosition(other) & PRECEDING) !== 0
}

export function noticePlace(self: Element | null): NoticePlace {
  const bar = document.querySelector('.project-panel > .tabs')?.getBoundingClientRect()
  let top = bar && bar.height > 0 ? Math.round(bar.bottom) + GAP : EDGE
  for (const el of document.querySelectorAll('.update-notice')) {
    if (!stacksUnder(self, el)) continue
    const r = el.getBoundingClientRect()
    if (r.height > 0) top = Math.max(top, Math.round(r.bottom) + GAP)
  }
  const side = document.querySelector('.project-side')?.getBoundingClientRect()
  const area = side && side.width > 0 ? { left: side.left, width: side.width } : { left: 0, width: window.innerWidth }
  return {
    top,
    left: Math.round(area.left + area.width / 2),
    maxWidth: Math.max(160, Math.min(560, Math.round(area.width - 2 * EDGE)))
  }
}

export const samePlace = (a: NoticePlace, b: NoticePlace) =>
  a.top === b.top && a.left === b.left && a.maxWidth === b.maxWidth
