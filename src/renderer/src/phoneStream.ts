// The window's end of the phones' message port (src/main/androidStreamProcess.ts):
// pictures in, the frames' sizes and your touches and keys out. The port comes
// from the main process through the preload as a window message
// ({ vibedeckPhonePort: projectId } with the port); see src/preload/index.ts.

import type { PhoneSide, StreamToWindow, WindowToStream } from '../../shared/androidPreview'
import { api } from './util'

type Listener = (m: StreamToWindow) => void

let port: MessagePort | null = null
let portProject: string | null = null
const listeners = new Set<Listener>()
// The frames' last sizes: sent again on a new port (the phones' process may have restarted).
const lastView: Partial<Record<PhoneSide, WindowToStream>> = {}

window.addEventListener('message', (e: MessageEvent) => {
  if (e.source !== window || !e.data || typeof e.data.vibedeckPhonePort !== 'string' || !e.ports[0]) return
  port?.close()
  port = e.ports[0]
  portProject = e.data.vibedeckPhonePort
  port.onmessage = (ev: MessageEvent) => {
    for (const l of listeners) l(ev.data as StreamToWindow)
  }
  port.start()
  for (const v of Object.values(lastView)) if (v) port.postMessage(v)
})

// Ask for a port for this project (again after the phones' process restarted).
export function connectPhoneStream(projectId: string): void {
  void api.studioPhoneConnect(projectId).catch(() => {})
}

export function disconnectPhoneStream(projectId: string): void {
  if (portProject !== projectId) return
  port?.close()
  port = null
  portProject = null
  delete lastView.before
  delete lastView.after
}

export function sendToPhones(m: WindowToStream): void {
  if (m.type === 'view') lastView[m.side] = m
  port?.postMessage(m)
}

export function onPhoneStream(l: Listener): () => void {
  listeners.add(l)
  return () => listeners.delete(l)
}
