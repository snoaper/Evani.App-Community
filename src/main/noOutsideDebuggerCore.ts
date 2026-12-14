// The owner's running app refuses an outside debugger in every Node program it starts (REPO-27). No Electron here,
// so tests run it in Node (tests/noOutsideDebugger.test.mjs).
//
// The Rust shell starts the owner's app engine with --disable-sigusr1 (rust-shell/shell/src/sidecar.rs
// engine_flags): no other program can open a debugger in it (Node's process._debugProcess, or SIGUSR1 off Windows)
// and run code there. Crash report 192495ae (16 Nov 2026, "ReferenceError: require is not defined" from an
// anonymous timer, 3 times) was a helper's probe doing exactly that. The engine's own Node children (the helper
// host, which runs every helper's session, and the utility processes) were started without it, so they could still
// be opened from outside (seen 18 Nov 2026 in the running app's process list). They now get it whenever the engine
// itself has it: the same pinned Node, so the flag is known; a test copy or another Node gets nothing new.
export const NO_OUTSIDE_DEBUGGER = '--disable-sigusr1'

export function noOutsideDebuggerFlags(parentExecArgv: readonly string[]): string[] {
  return parentExecArgv.includes(NO_OUTSIDE_DEBUGGER) ? [NO_OUTSIDE_DEBUGGER] : []
}
