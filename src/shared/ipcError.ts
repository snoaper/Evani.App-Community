// Errors from the main process reach the window as "Error invoking remote method 'x': Error: message"
// (Electron's ipcRenderer.invoke, and the Rust shell's bridge, which copies it). People should only
// ever see the message. The preload strips it once for every call (src/preload/index.ts invoke);
// the window's errorText (src/renderer/src/util.ts) does the same for anything that slips past.
// Pure: no Electron (tests/ipcError.test.mjs).

const PREFIX = /^Error invoking remote method '[^']*': (?:\w*Error: )?/

export function ipcErrorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.replace(PREFIX, '')
}

// The same error with only its message (its name and stack stay).
export function plainIpcError(error: unknown): unknown {
  if (!(error instanceof Error) || !PREFIX.test(error.message)) return error
  error.message = ipcErrorText(error)
  return error
}
