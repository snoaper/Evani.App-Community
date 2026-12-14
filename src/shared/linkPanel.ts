// The Evani.Link panel at the top left of the sidebar (LinkQuickSwitch.tsx; the owner, 20 Nov 2026, with his picture
// again: "why am i still waiting on this to be implemented top left"). His card from 19 Nov was built as a drop-down
// that opened only on a click on the box's words, so it never showed where he looks. Now, in the wide sidebar, the box
// is the card and the row under it ("Use Remote Computer's Resources" and "View Screen Share") always shows; the
// drop-down stays only for the narrow rail.
//
// What the panel says when no PC is linked: a calm "Not connected" and how to pair, never an empty box. Pure and
// Electron-free, so tests/linkPanel.test.mjs checks every state.

import { linkConnectionWords, type BuiltInLinkView, type LinkConnectionWords } from './linkAgent'

export const PAIR_BUTTON = 'Pair a PC'
export const NOT_CONNECTED = 'Not connected'
// Where "Pair a PC" goes: Settings › Evani Plus › Evani.Link, the card with the pairing steps (settingsSections.ts
// 'evani-link'). The same event every other "open this setting" link in the app sends.
export const PAIR_SETTINGS = { tab: 'plus', setting: 'evaniLink' } as const

export interface LinkPanelCalm {
  hint: string // one plain line on how to get linked
  action: 'pair' // the button under it: Pair a PC (opens the Evani.Link card in Settings)
}

// The box's live line: Evani.Link's own words while it runs (linkConnectionWords), and "Not connected" while it is
// switched off, so the box never shows a bare "Off" with nothing under it.
export type LinkPanelConn = Omit<LinkConnectionWords, 'tone'> & { tone: LinkConnectionWords['tone'] | 'off' }
export function linkPanelConn(v: BuiltInLinkView | null | undefined, nowMs: number): LinkPanelConn | null {
  if (!v) return null
  const c = linkConnectionWords(v, nowMs)
  if (c) return c
  if (!v.enabled) return { text: NOT_CONNECTED, tone: 'off', title: 'Evani.Link is off on this PC. Switch it on, then pair your other PC in Settings › Evani Plus › Evani.Link.' }
  return null
}

// The calm line under the box when no other PC can be used: switched off, or on with no PC paired. null while a PC is
// paired (linked or reconnecting): then the box's own line says how the link is.
export function linkPanelCalm(v: BuiltInLinkView | null | undefined): LinkPanelCalm | null {
  if (!v) return null
  if (!v.enabled) return { hint: 'Switch Evani.Link on and pair your other PC to use its power and see its screen.', action: 'pair' }
  if (v.run === 'running' && !v.peers.length) return { hint: 'Pair your other PC to use its power and see its screen.', action: 'pair' }
  return null
}
