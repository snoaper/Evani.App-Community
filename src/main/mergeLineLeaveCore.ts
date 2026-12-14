// Whether Evani.App is closing for a Restart & update (the merge line's check keeps running through it) or for a real Quit
// (the check ends). One flag with no imports, so pauseControl.ts can set it at the moment the app really closes without
// loading the merge line (src/main/mergeLine.ts mergeLineOnQuit; docs/merge-line.md "Through a restart").
let leaving = false
/** Restart & update is closing Evani.App now: the merge line's running check parts are left running. */
export function mergeLineLeaveRunning(): void {
  leaving = true
}
export const mergeLineLeftRunning = (): boolean => leaving

// The merge check under way now, for Restart & update's confirm (src/shared/restartDialog.ts mergeCheckLine): mergeLine.ts
// tells how to read it; pauseControl.ts asks without loading the merge line.
let checkNow: () => { branch: string; startedAt: number } | null = () => null
export function setMergeCheckNow(fn: () => { branch: string; startedAt: number } | null): void {
  checkNow = fn
}
export function mergeCheckNow(): { branch: string; startedAt: number } | null {
  try { return checkNow() } catch { return null }
}
