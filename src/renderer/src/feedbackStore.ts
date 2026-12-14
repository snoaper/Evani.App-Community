// Whether the Feedback form (components/FeedbackDialog.tsx) is open. Kept
// outside React so the sidebar button can open the dialog that App mounts once.
// Also: when the computer is back online, feedback that was waiting to go is
// sent at once rather than at the end of its back-off (src/main/feedback.ts).

import { useSyncExternalStore } from 'react'
import { api } from './util'

let open = false
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

export function openFeedback(): void {
  open = true
  emit()
}
export function closeFeedback(): void {
  open = false
  emit()
}
export const useFeedbackOpen = (): boolean => useSyncExternalStore(subscribe, () => open)

window.addEventListener('online', () => void api.feedbackRetry().catch(() => {}))
