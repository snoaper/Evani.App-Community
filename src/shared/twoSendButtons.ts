// "Two send buttons" (owner's request, 2026-11-10: "I keep forgetting to hit this via prompt thing.
// I shouldn't need to"): an option in Settings > AI & replies > Replies, off by default. On, the chat's
// message box shows two round send buttons where it shows the ✨ prompt-engineer switch today:
//
//   pink  (the one it always had)  sends straight to the orchestrator, whatever the ✨ switch says
//   blue  (same size, same icon)   sends the message through the prompt engineer (a brief card first)
//
// Whichever one is pressed decides for that message only; nothing is stored. The ✨ switch is hidden while
// the option is on (the buttons replace it) and keeps its value for when the option goes off again.
// Off, the message box is exactly as it was.
//
// Keyboard: Enter and Ctrl/Alt/Cmd+Enter keep their meaning (a straight send; queue while the agent works:
// QueuedMessages.tsx sendModeFor). The blue button's own shortcut is Ctrl+Shift+Enter (Cmd+Shift+Enter on a
// Mac); add Alt/Option for queueing (agent busy). Shift+Enter stays "new line" in sendModeFor, and
// Ctrl+Shift+Enter did nothing before, so nothing clashes.
//
// While the agent works, the blue button shows only when there is something to send (like Queue) and
// steers it via the prompt engineer (the card then carries mode "steer"); Ctrl+Alt+Shift+Enter queues
// it via the prompt engineer. Stop, Pause and the pink steer are untouched.
//
// Pure: tests/twoSendButtons.test.mjs checks it without Electron or React.

import type { SendMode } from './types'

// Which way one message goes (the IPC's `via`): undefined = as the ✨ switch says (every other caller).
export type SendVia = 'engineer' | 'straight'

export const twoSendButtonsOn = (settings: { twoSendButtons?: boolean } | null | undefined): boolean => settings?.twoSendButtons === true

export const SETTING_LABEL = 'Two send buttons'
export const SETTING_DESCRIPTION = 'The message box gets a pink button that sends straight and a blue one that sends via the prompt engineer.'

export const PINK_LABEL = 'Send straight to orchestrator'
export const PINK_LABEL_OTHER = 'Send straight' // a chat that is not a project's orchestrator
export const BLUE_LABEL = 'Send via prompt engineer'

// "Ctrl+Shift+Enter", or "⌘⇧Enter" on a Mac.
export function blueShortcutText(mac: boolean, queue = false): string {
  return mac ? `${queue ? '⌥' : ''}⌘⇧Enter` : `Ctrl+${queue ? 'Alt+' : ''}Shift+Enter`
}

export function pinkTitle(o: { orchestrator: boolean }): string {
  return `${o.orchestrator ? PINK_LABEL : PINK_LABEL_OTHER} (Enter)`
}

export function blueTitle(o: { mac: boolean; busy: boolean }): string {
  return `${BLUE_LABEL} (${blueShortcutText(o.mac)}${o.busy ? `; ${blueShortcutText(o.mac, true)} queues it` : ''})`
}

interface KeyLike {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  altKey: boolean
  isComposing?: boolean
}

// The blue shortcut: Ctrl (or Cmd) + Shift + Enter. With Alt too: queue (only meaningful while the agent works;
// idle, both send). null: not this shortcut.
export function blueModeFor(e: KeyLike): SendMode | null {
  if (e.key !== 'Enter' || e.isComposing) return null
  if (!e.shiftKey || !(e.ctrlKey || e.metaKey)) return null
  return e.altKey ? 'queue' : 'steer'
}
