// Core tabs whose own Go is the owner's instruction (TOOL-30): pressing Go (Go all, Run again, Remind, the columns that
// carry on by themselves) starts helpers and makes pictures with no card, no "allow more" and no Allow / Turn off
// control. Only spending asks: an Evani Cloud credit or paid-key account still needs his Yes on Evani.App's card, and
// his own Claude and ChatGPT plans are never charged against a money cap. The Computer queue is the only throttle.
// Electron-free: used by src/main/tabAbilitiesCore.ts, src/main/customTabsCore.ts and the tab page.

import { COMMONS_TAB_ID } from './commons'
import type { AgentBudget, ImageBudget, TabAbilities } from './tabAbilities'

// The limits Evani.commons' helpers and pictures run under. null: none (the owner, 2026-11-12; see TOOL-30). To bring a
// cap back, put a budget here, e.g.
// helpers: { agents: 100, turns: 400, minutes: 1440, parallel: 3 } or pictures: { images: 5, minutes: 180 }.
// The owner's own "helpers at once" choice in the tab's setup always applies (it is his setting, not a cap that asks).
export const COMMONS_LIMITS: { helpers: Omit<AgentBudget, 'usd'> | null; pictures: ImageBudget | null } = { helpers: null, pictures: null }

// The core tabs this applies to, with their limits.
const CORE_GO_TABS: Readonly<Record<string, typeof COMMONS_LIMITS>> = { [COMMONS_TAB_ID]: COMMONS_LIMITS }

// "No limit" in numbers a tab can read (JSON has no Infinity): never reached in practice.
export const NO_LIMIT_COUNT = 1_000_000
// A run with no limit still has a window, only for how long its hidden background copy stays open while nothing
// happens; any start, wake or picture after it opens the next run by itself, with no card.
export const NO_LIMIT_WINDOW_MINUTES = 24 * 60

// Is this one of Evani.App's own core tabs whose Go needs no card? `core`: it ships with Evani.App (customTabsCore.ts
// builtin); a custom tab with the same id never counts.
export function goIsOwnersWord(t: { id: string; core?: boolean }): boolean {
  return t.core === true && Object.prototype.hasOwnProperty.call(CORE_GO_TABS, t.id)
}

// The abilities Evani.App applies to such a tab: its manifest's, with the limits above in place of its budgets (no
// money cap: spending asks on its own card). Anything else is returned as it is.
export function coreGoAbilities(t: { id: string; core?: boolean; abilities?: TabAbilities }): TabAbilities | undefined {
  const a = t.abilities
  if (!a || !goIsOwnersWord(t)) return a
  const limits = CORE_GO_TABS[t.id]
  const out: TabAbilities = { ...a }
  if (a.agents) {
    const { usd: _usd, ...declared } = a.agents.budget
    const h = limits.helpers
    out.agents = {
      ...a.agents,
      budget: h ? { ...h } : { ...declared, agents: NO_LIMIT_COUNT, turns: NO_LIMIT_COUNT, minutes: NO_LIMIT_WINDOW_MINUTES }
    }
  }
  if (a.images) out.images = { ...a.images, budget: limits.pictures ? { ...limits.pictures } : { images: NO_LIMIT_COUNT, minutes: NO_LIMIT_WINDOW_MINUTES } }
  return out
}
