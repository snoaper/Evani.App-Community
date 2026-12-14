// Evani.Collaborate's network helper: an Electron utility process (in the Rust shell, a plain Node
// child with process.parentPort: rust-shell/bridge/shim/utility.cjs) that loads iroh's official Node
// binding and runs the endpoint (irohHostCore.ts). Started by share/irohTransport.ts through
// src/main/collab.ts only when a workspace needs the internet connection.
//
// If the binding can't be loaded (missing, the wrong build for this PC, blocked by antivirus), this
// process says so ('load-failed') and stays idle: the Collaborate tab shows the reason in plain words,
// and nothing else in Evani.App is affected because the binding never loads in the main process.

import { createIrohHost, type FromNet, type IrohBinding, type ToNet } from './irohHostCore'

const port = (process as unknown as { parentPort?: { on(e: 'message', cb: (ev: { data: unknown }) => void): void; postMessage(m: unknown): void } }).parentPort
const post = (m: FromNet) => port?.postMessage(m)

async function main(): Promise<void> {
  let iroh: IrohBinding
  try {
    const mod = (await import('@number0/iroh')) as unknown as { default?: IrohBinding } & IrohBinding
    iroh = (mod.default ?? mod) as IrohBinding
    if (typeof iroh?.Endpoint?.builder !== 'function') throw new Error('the iroh library loaded without its endpoint')
  } catch (e) {
    post({ t: 'load-failed', why: (e instanceof Error ? e.message : String(e)).split('\n')[0].slice(0, 300) })
    return
  }
  const host = createIrohHost({ iroh, post })
  port?.on('message', (ev) => {
    try {
      void Promise.resolve(host.handle(ev.data as ToNet)).catch(() => {})
    } catch {
      /* one bad message never stops the helper */
    }
  })
  post({ t: 'ready' })
}

void main()
