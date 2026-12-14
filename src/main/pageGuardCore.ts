// Calls into a web page's native side that stay safe however late they come. Electron-free
// (tests/browserTeardown.test.mjs).
//
// Why (2026-11-08, @jdholst's Mac: four main-process EXC_BAD_ACCESS crashes in 30 minutes while
// using the Browser tab, signature 3432a0cccb6b6011). Measured in a hidden Electron 44.5.1, each
// sequence in its own process (.evani/tmp/view-crash-probe, the report in docs/releases/0.4.1.md):
//   - debugger.attach() on a page that has been destroyed ends the whole main process natively
//     (no JavaScript error to catch), through a debugger handle kept from before or inside the
//     page's own 'destroyed' event;
//   - reload() on a page that is closing (close() called, not yet destroyed), with a screen-size
//     command in flight, ends the main process too: exactly what browserPages.ts applyEmulation did
//     when a tab closed while a phone or tablet size was being applied (it checked only isDestroyed());
//   - re-attaching inside the debugger's 'detach' event while the page is being destroyed (it
//     still says it isn't destroyed then) loops for ever and freezes the main process;
//   - every other late call (sendCommand, detach, isAttached, capturePage, the view's setBounds
//     and setVisible) only throws or answers nothing, and view.webContents reads undefined.
// On a Mac the Browser tab's pages run inside Evani.App's main process (browserHostCore.ts
// ownProcessWanted), so such a call closes the whole app.

export interface DebuggerLike {
  isAttached(): boolean
  attach(protocolVersion?: string): void
}

export interface PageLike {
  isDestroyed(): boolean
}

// Attach the page's DevTools connection only while the page is there and not on its way out
// (`going`: being closed or ended by us). `dbg`: a handle kept from before; otherwise the page's own
// is read only after the page was checked (reading it from a destroyed page throws). Returns whether
// it is attached now. Never call it from inside a 'detach' or 'destroyed' event: defer it (setTimeout)
// and check again then.
export function attachSafely(wc: PageLike & { debugger?: DebuggerLike }, o: { going?: boolean; dbg?: DebuggerLike } = {}): boolean {
  if (o.going || wc.isDestroyed()) return false
  const dbg = o.dbg ?? wc.debugger
  if (!dbg) return false
  if (!dbg.isAttached()) dbg.attach('1.3')
  return true
}

// Does the page have a page process right now, so a screen-size command (DevTools Emulation.*) is safe?
//
// Why (2026-11-11, @jdholst's Mac, signature 06c7f8d0b506301c: main-process EXC_BAD_ACCESS at 0x0 a
// second after "Browser: screen size Custom 2560×400", the size the Browser tab puts back when it opens).
// Measured in a hidden Electron 44.5.1, one sequence per process (.evani/tmp/mac-browser-crash):
//   - Emulation.setDeviceMetricsOverride on a page with no page process ends the whole main process
//     (exit 0xFFFF7003), at any size, hidden or shown: a new page before its first load starts
//     (getOSProcessId() 0), and a page whose process crashed (isCrashed(), getOSProcessId() 0);
//   - the other Emulation commands sent then never answer;
//   - the same command is fine once a load has started (right after loadURL is called, on
//     did-start-navigation, after a failed load) and after the page's process is back (a reload);
//   - a new page's getOSProcessId() reads 0 until its first page arrives (did-navigate), and again
//     from a crash until the reload's page arrives. So this waits for a process id: a little later
//     than strictly needed, never too early.
// The Browser tab used to send it as each page was made, before its first load (browserPages.ts
// ensureTab -> applyEmulation): with a phone, tablet or custom size kept, opening the tab did it.
// Never throws: a page that can't say is treated as having none.
export function hasPageProcess(wc: (PageLike & { getOSProcessId?(): number; isCrashed?(): boolean }) | null | undefined, going = false): boolean {
  if (!pageUsable(wc, going)) return false
  try {
    if (typeof wc!.isCrashed === 'function' && wc!.isCrashed()) return false
    return typeof wc!.getOSProcessId === 'function' && wc!.getOSProcessId() > 0
  } catch {
    return false
  }
}

// Is the page still usable? false once it is destroyed, being closed by us, or the check itself throws
// (a WebContentsView's webContents reads undefined after it is destroyed).
export function pageUsable(wc: PageLike | null | undefined, going = false): boolean {
  if (going || !wc) return false
  try {
    return !wc.isDestroyed()
  } catch {
    return false
  }
}
