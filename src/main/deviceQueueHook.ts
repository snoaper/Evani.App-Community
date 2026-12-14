// Stage 5 S4 (S2's carry-over): a helper waiting in a test device's queue is a wait, "Waiting for <the device>", that ends
// by itself when the lease is granted, and its job carries on (the wait desk, jobWaits.ts; the resume engine when its
// session ended meanwhile). A device request is per project; the helper that asked is the one whose request_device
// answered "queued" (its PostToolUse), until the project is granted the device or its request is taken off the queue.
// Tiny on purpose: devices.ts and the wait desk import it, nothing else.

const waiting = new Map<string, { runId: string; device: string; at: number }>()
const listeners: ((projectId: string) => void)[] = []

export function noteDeviceQueued(projectId: string, runId: string, device: string, at = Date.now()): void {
  waiting.set(projectId, { runId, device: device.trim().slice(0, 60) || 'the test device', at })
  for (const fn of listeners) { try { fn(projectId) } catch { /* the desk looks again on the next change */ } }
}
// A device notice to a project (devices.ts notify): granted, or its request taken off the queue, ends the wait.
export function deviceNoticed(n: { projectId: string; kind: string }): void {
  if (n.kind !== 'granted' && n.kind !== 'removed-by-user' && n.kind !== 'released-by-user') return
  if (!waiting.delete(n.projectId)) return
  for (const fn of listeners) { try { fn(n.projectId) } catch { /* the desk looks again on the next change */ } }
}
// The device this helper waits for in its project's queue, or null.
export function deviceWaitOf(projectId: string, runId: string): string | null {
  const w = waiting.get(projectId)
  return w && w.runId === runId ? w.device : null
}
export function onDeviceQueue(fn: (projectId: string) => void): void { listeners.push(fn) }
// request_device's answer when the project joined (or stays in) the queue (deviceLeaseCore.ts requestText).
export const saysQueued = (text: string): boolean => /\bqueued as your project's next turn\b|\bis in use by\b.*\bin line\b.*\buntil you are told it's yours\b/is.test(text)
