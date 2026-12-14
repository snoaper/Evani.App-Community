// Restart & update leaves E.Mesh running (the Evani Bible's TOOL-47): pauseControl.ts calls this beside Evani.Link's, and
// emeshService.ts registers what it does. A module of its own with no imports, so pauseControl.ts never pulls the E.Mesh
// service (and through it the custom tabs and the chat) into its own load.
let leave: () => void = () => {}

export function setEmeshLeaveRunning(fn: () => void): void {
  leave = fn
}

export function emeshServiceLeaveRunning(): void {
  try {
    leave()
  } catch {
    // the restart goes on
  }
}
