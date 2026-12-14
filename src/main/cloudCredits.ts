// "Credits have been added": the signal that switches Evani Cloud first on for images, video and audio
// (src/shared/cloudMediaPreference.ts). Kept in Settings once seen, so spending the balance down to zero
// later doesn't switch it off. Seen from a cloud status with a balance above zero, or a paid purchase receipt.

import { cloudFirstPromptNote, receiptShowsCredits, statusShowsCredits } from '../shared/cloudMediaPreference'
import type { EvaniCloudStatus } from '../shared/evaniCloud'
import { getState, updateState } from './store'

// The standing "Evani Cloud first for images, video and audio" rule for a prompt, or '' before any credits were added.
export const cloudFirstNote = (role: 'orchestrator' | 'worker'): string => cloudFirstPromptNote(role, cloudCreditsAdded())

export const cloudCreditsAdded = (): boolean => getState().settings.cloudCreditsAdded === true

export function noteCloudRead(read: { status?: EvaniCloudStatus; receipt?: { state?: string } }): void {
  if (cloudCreditsAdded()) return
  if (statusShowsCredits(read.status) || receiptShowsCredits(read.receipt)) updateState((s) => void (s.settings.cloudCreditsAdded = true))
}
