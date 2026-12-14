// The readings behind the sidebar's "AI Capacity" panel and the "AI Usage & Capacity" dashboard
// (components/CapacityPanel.tsx, components/CapacityDashboard.tsx): one store, so both always show
// the same data (shared/capacityView.ts turns it into accounts). Kept outside React. It only calls what
// the usage panel called before: the accounts' usage, the ChatGPT sign-ins' usage (re-read only when
// stale), the forecast and the usage pauses, every 2 minutes and when the window regains focus while
// something is showing. Nothing new is fetched from any provider.
//
// Also whether the dashboard is open (mounted once in App, opened from the sidebar panel).

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { AccountUsage } from '../../shared/types'
import type { AccountForecast } from '../../shared/usageForecast'
import type { UsagePauseView } from '../../shared/usagePause'
import { api } from './util'
import { setProviderAccounts } from './providerStore'
import { useAiAccounts } from './aiAccountStore'
import { capacityView, type CapacityView } from '../../shared/capacityView'
import { useCapacityWork } from './capacityWorkStore'

const REFRESH_MS = 2 * 60 * 1000

export interface CapacityReadings {
  usage: AccountUsage[] | null
  forecast: AccountForecast[]
  pauses: UsagePauseView[]
  /** When this PC last asked for the readings (the readings' own times are inside them). */
  loadedAt: number
  loading: boolean
}

let readings: CapacityReadings = { usage: null, forecast: [], pauses: [], loadedAt: 0, loading: false }
let dashboardOpen = false
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}
const set = (next: Partial<CapacityReadings>) => {
  readings = { ...readings, ...next }
  emit()
}

let users = 0
let timer: ReturnType<typeof setInterval> | null = null
let stops: Array<() => void> = []

/**
 * Read everything again (the timer, focus, and with `now` the Refresh button). now: the owner asked, so each
 * Claude account is read again even when its last reading is still recent (main/accounts.ts accountsUsage
 * fresh): a reset just used on claude.ai shows at once instead of after the regular interval (2026-11-20).
 */
export function refreshCapacity(now = false): Promise<void> {
  set({ loading: true })
  const usage = api.getAccountsUsage(now).then((u) => set({ usage: u })).catch(() => {})
  // ChatGPT sign-ins' Codex usage (read again only when stale; no quota used).
  const codex = api.refreshProviderUsage().then(setProviderAccounts).catch(() => {})
  const forecast = api.getUsageForecast().then((f) => set({ forecast: f })).catch(() => {})
  const pauses = api.getUsagePauses().then((p) => set({ pauses: p })).catch(() => {})
  return Promise.all([usage, codex, forecast, pauses]).then(() => set({ loading: false, loadedAt: Date.now() }))
}

function start(): void {
  void refreshCapacity()
  timer = setInterval(() => void refreshCapacity(), REFRESH_MS)
  const focus = () => void refreshCapacity()
  window.addEventListener('focus', focus)
  stops = [
    () => window.removeEventListener('focus', focus),
    // A new Claude limit reading (a Fable 5-hour limit reached mid-job): shown at once.
    api.onUsageChanged(() => api.getAccountsUsage().then((u) => set({ usage: u })).catch(() => {})),
    api.onUsageForecast((f) => set({ forecast: f })),
    api.onUsagePauses((p) => set({ pauses: p }))
  ]
  // Evani Remote's phone page only (remote/remoteApi.ts; the PC's window has no such event): each time the link to the PC
  // comes back, read again, so the phone's usage panel is current without a reload.
  const offReady = (api as { onRemoteReady?: (cb: () => void) => () => void }).onRemoteReady?.(() => void refreshCapacity())
  if (offReady) stops.push(offReady)
}

function stop(): void {
  if (timer) clearInterval(timer)
  timer = null
  stops.forEach((s) => s())
  stops = []
}

/** The readings, kept live while any panel shows them. */
export function useCapacityReadings(): CapacityReadings {
  useEffect(() => {
    if (users++ === 0) start()
    return () => {
      if (--users === 0) stop()
    }
  }, [])
  return useSyncExternalStore(subscribe, () => readings, () => readings)
}

/** Agents running on each account now, from the usage forecast's parts (account id -> how many). */
export function agentsByAccount(forecast: readonly AccountForecast[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const f of forecast) {
    const parts = [...(f.week?.parts ?? []), ...(f.session?.parts ?? [])].filter((p) => p.kind === 'agent' || p.kind === 'orchestrator')
    const ids = new Set(parts.map((p) => p.label))
    if (ids.size) out[f.account] = ids.size
  }
  return out
}

export function openCapacityDashboard(): void {
  dashboardOpen = true
  emit()
}
export function closeCapacityDashboard(): void {
  dashboardOpen = false
  emit()
}
export const useCapacityDashboardOpen = (): boolean => useSyncExternalStore(subscribe, () => dashboardOpen, () => dashboardOpen)

/** The clock the relative times ("Resets in 2h 03m", "Updated 3 minutes ago") are drawn against, ticking every 30 s. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])
  return now
}

/** The one view both the sidebar panel and the dashboard draw (shared/capacityView.ts). */
export function useCapacityView(): { view: CapacityView; readings: CapacityReadings; now: number } {
  const readings = useCapacityReadings()
  const accounts = useAiAccounts()
  const work = useCapacityWork()
  const now = useNow()
  const view = useMemo(() => {
    const claude = accounts.flatMap((a) => (a.provider === 'claude' ? [a.account] : []))
    const openai = accounts.flatMap((a) => (a.provider === 'openai' ? [a.account] : []))
    return capacityView({ claude, openai, usage: readings.usage, pauses: readings.pauses, inUse: { ...work, agents: agentsByAccount(readings.forecast) }, now })
  }, [accounts, readings, work, now])
  return { view, readings, now }
}
