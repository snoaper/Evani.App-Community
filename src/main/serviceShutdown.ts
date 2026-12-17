import { app } from 'electron'

// Service disposal runs in registration order. These callbacks cannot cancel
// quit. Electron does not await them, so required durable flushes stay in
// before-quit. One failing cleanup must not prevent the others from starting.
export function createServiceShutdown(listen: (run: () => void) => void, failed: (service: string) => void) {
  const cleanups = new Map<string, () => unknown>()

  function run(): void {
    for (const [service, cleanup] of [...cleanups]) {
      const report = () => {
        try { failed(service) } catch { /* diagnostics must not interrupt shutdown */ }
      }
      try {
        const result = cleanup()
        if (result) void Promise.resolve(result).catch(report)
      } catch {
        report()
      }
    }
  }

  return (service: string, cleanup: () => unknown): void => {
    if (!cleanups.size) listen(run)
    cleanups.set(service, cleanup)
  }
}

export const onServiceQuit = createServiceShutdown(
  run => app.on('will-quit', run),
  service => console.warn(`[shutdown] Could not stop ${service} cleanly.`)
)
