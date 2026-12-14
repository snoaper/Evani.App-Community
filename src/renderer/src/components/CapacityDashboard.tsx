// The "AI Usage & Capacity" dashboard (Capacity.tsx CapacityDashboardBody): every AI account with its
// limits and unused resets, Evani Cloud's credits with Buy credits, and, in its own All accounts box, today's AI
// reading estimate across every account (never taken from Evani credits). Opened by
// one click on the sidebar's AI Capacity line (UsageMeter.tsx) and mounted once in App. A window over
// the app, like What's New: opening or closing it stops nothing and loses nothing (work, chats and the
// sidebar carry on underneath). Esc, ✕ or a click outside closes it. It reads the same store as the
// sidebar's line (capacityStore.ts), so the two always show the same figures.

import { useEffect, useState } from 'react'
import { closeCapacityDashboard, refreshCapacity, useCapacityDashboardOpen, useCapacityView } from '../capacityStore'
import { CapacityDashboardBody } from './Capacity'
import { useCapacityActions } from './capacityActions'
import CloudCreditsLine from './CloudCreditsLine'
import AllAccountsCost from './CacheLine'
import { GoogleUsage } from './GoogleSetup'

export default function CapacityDashboard() {
  return useCapacityDashboardOpen() ? <Dashboard /> : null
}

function Dashboard() {
  const { view, now } = useCapacityView()
  const actions = useCapacityActions()
  const [refreshing, setRefreshing] = useState(false)
  const [buying, setBuying] = useState(false)
  useEffect(() => {
    // Esc closes it, unless the Buy credits window is open over it (that one closes first).
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !buying && closeCapacityDashboard()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [buying])
  const refresh = () => {
    setRefreshing(true)
    // The owner's Refresh takes a new reading now, not the last one again (a reset just used shows at once).
    void refreshCapacity(true).finally(() => setRefreshing(false))
  }
  return (
    <div className="modal-backdrop cap-backdrop" onMouseDown={() => !buying && closeCapacityDashboard()}>
      <div className="modal cap-modal" role="dialog" aria-label="AI Usage & Capacity" data-test="cap-dashboard-dialog" onMouseDown={(e) => e.stopPropagation()}>
        <CapacityDashboardBody
          view={view}
          now={now}
          actions={actions}
          onRefresh={refresh}
          refreshing={refreshing}
          onClose={closeCapacityDashboard}
          cloud={<CloudCreditsLine onBuyingChange={setBuying} />}
          google={<GoogleUsage now={now} />}
          costs={<AllAccountsCost accounts={view.accounts} />}
        />
      </div>
    </div>
  )
}
