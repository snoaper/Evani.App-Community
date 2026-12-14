// "Send to <project>": when a project's orchestrator judges that your message
// belongs to another Evani.App project, it calls offer_handoff and a card shows
// under its reply with [Send to <project>] and [Dismiss]. Nothing moves until
// you click Send: then your words and pictures go to that project's
// orchestrator (or into its message box, Settings > General), with a short
// note saying where they came from. See src/main/handoffCore.ts.
//
// Shared by the main process (the tool, the forwarding) and the window (the
// card, the bubble that says "Forwarded from …", the setting).

import type { Settings } from './types'

export type HandoffState = 'offered' | 'sent' | 'dismissed'

// Settings > General: "When I send a message to another project".
//   start  start (or open) that project's orchestrator and send it now; queued if it's busy
//   draft  put it in that project's message box with its pictures, for you to send
export type HandoffSendMode = 'start' | 'draft'
export const DEFAULT_HANDOFF_SEND: HandoffSendMode = 'start'

export const HANDOFF_SEND_OPTIONS: { value: HandoffSendMode; label: string }[] = [
  { value: 'start', label: 'Start straight away (default)' },
  { value: 'draft', label: 'Wait for me to press send' }
]

export function handoffSendModeOf(settings: Pick<Settings, 'handoffSend'> | undefined): HandoffSendMode {
  return settings?.handoffSend === 'draft' ? 'draft' : DEFAULT_HANDOFF_SEND
}

// What the chat card shows (the stored offer without its pictures' data).
export interface HandoffCard {
  id: string
  sourceProjectId: string
  targetProjectId: string
  targetName: string
  reason: string
  text: string // your message as you wrote it
  images: number
  state: HandoffState
  createdAt: number
  sentAt?: number
  sentAs?: HandoffSendMode // how it went: sent now, or put in the message box
  queued?: boolean // sent while that orchestrator was busy or starting: it waits its turn
  error?: string // the last Send failed (the card stays offered)
}

// ---- The forwarded message ----
// The target orchestrator gets your words after one plain line saying where
// they came from. The chat reads it back to show your words with a
// "Forwarded from …" head (and the prompt engineer leaves it alone).

const HEAD = 'Forwarded from '
const TAIL = ': the user sent this there by mistake.'

export function forwardText(sourceName: string, text: string): string {
  const name = sourceName.replace(/[\r\n:]+/g, ' ').trim() || 'another project'
  return `${HEAD}${name}${TAIL}${text.trim() ? `\n\n${text}` : ''}`
}

export function parseForwarded(text: string): { from: string; text: string } | null {
  if (!text.startsWith(HEAD)) return null
  const end = text.indexOf(TAIL)
  const firstLine = text.indexOf('\n')
  if (end < 0 || (firstLine >= 0 && end > firstLine)) return null
  return { from: text.slice(HEAD.length, end), text: text.slice(end + TAIL.length).replace(/^\n\n?/, '') }
}
