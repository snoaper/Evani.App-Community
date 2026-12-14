// The Browser tab's page: loading, stopped, crashed or killed, and how heavy it
// is right now. Pure (no Electron, no React): the window and the main process
// both use it, and the tests load it directly.
//
//   pageStatus     what the tab shows for a page state
//   reloadButton   the toolbar's reload button turns into Stop while loading
//   killedPage     the page state after the axe: no page any more, the address kept
//   heaviness      calm / busy / heavy from the page's CPU, memory and graphics
//   loadLabel      the indicator's text and tooltip
//   isKillKey      Ctrl+Shift+K (the axe from the keyboard)

import type { BrowserPageState } from './browser'

export type PageStatus = 'empty' | 'loading' | 'ready' | 'error' | 'crashed' | 'killed'

export function pageStatus(p: BrowserPageState): PageStatus {
  if (!p.url) return 'empty'
  if (p.killed) return 'killed'
  if (p.crashed) return 'crashed'
  if (p.loading) return 'loading'
  if (p.error) return 'error'
  return 'ready'
}

// While a page loads, the reload button is a Stop button (like any browser).
export const reloadButton = (p: BrowserPageState): 'stop' | 'reload' => (pageStatus(p) === 'loading' ? 'stop' : 'reload')

export const KILLED_TEXT = 'Page stopped. It was using a lot of memory or graphics.'

// After the axe: the page is gone (its process ended), its address stays so
// Reload can open it again in a fresh one.
export function killedPage(p: BrowserPageState): BrowserPageState {
  return { ...p, loading: false, crashed: false, killed: true, error: undefined }
}

// ---- How heavy the page is ----

// One sample: the page's own process (CPU % of one core, memory in MB) and,
// when the page has a graphics process of its own (the browser host), that
// one too. stuck: the page's process didn't answer in time.
export interface PageLoad {
  cpu: number
  mb: number
  gpuCpu: number | null
  gpuMb: number | null
  stuck?: boolean
}

export type Heaviness = 'calm' | 'busy' | 'heavy'

export const HEAVY = { cpu: 85, mb: 2000, gpuCpu: 60 }
export const BUSY = { cpu: 40, mb: 1000, gpuCpu: 25 }

export function heaviness(load: PageLoad | null): Heaviness {
  if (!load) return 'calm'
  if (load.stuck) return 'heavy'
  const gpu = load.gpuCpu ?? 0
  if (load.cpu >= HEAVY.cpu || load.mb >= HEAVY.mb || gpu >= HEAVY.gpuCpu) return 'heavy'
  if (load.cpu >= BUSY.cpu || load.mb >= BUSY.mb || gpu >= BUSY.gpuCpu) return 'busy'
  return 'calm'
}

const size = (mb: number) => (mb >= 1000 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`)

export function loadLabel(load: PageLoad | null): { text: string; title: string } {
  if (!load) return { text: '', title: '' }
  if (load.stuck) return { text: 'Not responding', title: 'The page isn’t answering. The axe stops it now.' }
  const parts = [`Page: ${Math.round(load.cpu)}% CPU, ${size(load.mb)} memory`]
  if (load.gpuCpu !== null) parts.push(`Graphics: ${Math.round(load.gpuCpu)}% CPU${load.gpuMb !== null ? `, ${size(load.gpuMb)} memory` : ''}`)
  const level = heaviness(load)
  const advice = level === 'heavy' ? 'It’s heavy: the axe stops it and frees its memory and graphics.' : level === 'busy' ? 'It’s busy.' : 'It’s light.'
  return { text: `${Math.round(Math.max(load.cpu, load.gpuCpu ?? 0))}% · ${size(load.mb)}`, title: `${parts.join('\n')}\n${advice}` }
}

// Ctrl+Shift+K (Cmd on a Mac): the axe.
export const isKillKey = (e: { key: string; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean }): boolean =>
  !!(e.ctrlKey || e.metaKey) && !!e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k'
