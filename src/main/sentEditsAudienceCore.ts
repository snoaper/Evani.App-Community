// Who a project's sent-message list (promptEngineer.ts emitSentEdits) is built and sent for. Electron-free.
//
// CPU in front (22 Nov 2026): the list was rebuilt and sent to the window after every change in any project, ~0.5 s of
// the main process each time for a busy project (health.log "sent-message views": 659 times, 424 s in 3 hours), although
// the window only shows the open project's list (and each pop-out its own) and asks for a project's list itself when it
// opens it (sentMessageEditsStore.ts). So it is built only for a project on screen, or for every project while a phone
// is connected (phones get the window's events: remote.ts remoteForward).

export interface SentEditsAudience {
  /** The main window's project. */
  selected: string | null | undefined
  /** On screen in some window (popoutWindows.ts isProjectShown). */
  shown: boolean
  /** A paired phone is online. */
  phones: boolean
}

export function sentEditsWanted(projectId: string, a: SentEditsAudience): boolean {
  return a.phones || a.shown || (!!projectId && a.selected === projectId)
}
