// The sidebar's "AI Capacity" strip (formerly the "Usage" panel): one line with how many AI accounts are
// available ("3/4 available"), a small mark per account and the small ⤢ at its end. One click on the line
// or on the ⤢ opens the "AI Usage & Capacity"
// window (CapacityDashboard.tsx, mounted once in App): every account with the limits it really reports,
// its unused resets, which one is in use, when more capacity comes back, Evani Cloud's credits with Buy
// credits, and today's All accounts AI reading estimate (its own box). Nothing unfolds in the sidebar any more (the owner, 2026-11-13).
//
// The strip and the window read one store (capacityStore.ts) and one count (shared/capacityView.ts
// availabilityCounts), so they always agree. Nothing here picks or moves an account. Nothing here is
// saved either: no folded or open flag is kept anywhere, so a restart can't bring an inline panel back.
//
// On Evani Remote's phone page the PC's window isn't there: the phone draws the same line with its own AI usage panel
// under it, the main bars with their reset times, and the line opens its full details (remote/PhoneUsage.tsx, loaded
// on the phone only; the owner, 2026-11-21).

import { lazy, Suspense } from 'react'
import { openCapacityDashboard, useCapacityView } from '../capacityStore'
import { CapacityStrip } from './Capacity'
import { onPhone } from '../onPhone'

const PhoneUsage = lazy(() => import('../remote/PhoneUsage'))

export default function UsageMeter() {
  const { view } = useCapacityView()
  if (onPhone()) {
    return (
      <Suspense fallback={<CapacityStrip view={view} onOpen={() => {}} />}>
        <PhoneUsage />
      </Suspense>
    )
  }
  return <CapacityStrip view={view} onOpen={openCapacityDashboard} />
}
