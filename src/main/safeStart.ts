// "Start without restoring the last session": the recovery screen's option
// (rust-shell/shell/src/recovery.rs) starts Evani.App again with --safe-start,
// which the shell passes on to this code (sidecar.rs sidecar_args). For that
// one run, start-up doesn't pick up where the last one left off:
//   - the last project's orchestrator and the web chats aren't started (index.ts)
//   - the saved usage-limit pauses aren't read (usagePauseControl.ts)
// Nothing is deleted or rewritten: the saved files stay as they are, and the
// next normal start reads them again. No Electron here (tests load it).

export const SAFE_START_ARG = '--safe-start'

export function isSafeStart(argv: readonly string[] = process.argv): boolean {
  return argv.includes(SAFE_START_ARG)
}
