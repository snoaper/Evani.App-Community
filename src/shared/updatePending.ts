// Is there anything for Restart & update to install? Pure rules, shared by the
// main process (src/main/updatePending.ts gathers the facts), the window and
// the tests. The facts come from scripts/buildFingerprint.mjs: a hash of the
// files the build is made from (src/, scripts/, resources/, the root build
// files; not docs, tests or gitignored folders).
//
// Something to update means either:
//   - the working tree's fingerprint differs from the running build's (newer
//     code, committed or not), or
//   - out/ was rebuilt after this Evani.App started (a newer build is waiting).
// When Evani.App can't tell (a build from before fingerprints, git missing), it
// counts as pending, so there's always a way to update.

export interface UpdatePendingState {
  pending: boolean
  reason: string // plain words, for tooltips and Settings
  checkedAt: number // ms; 0 = not checked yet
  unavailable?: string // Restart & update can't run here at all (dev, packaged)
  // Pending for a sure reason (newer code or a newer build was seen), not just
  // 'could not tell, offered to be safe'. The start-up "Update now" notice
  // (startupGateCore.ts) shows only for a sure one.
  certain?: boolean
  // When pending: what the update changes, and whether it can be applied
  // without pausing (only the window changed; src/shared/updateKind.ts).
  kind?: import('./updateKind').UpdateKind
  // When the running Evani.App was built (ms; unset: not known). A "ready to check" card
  // raised before it is running already (src/shared/readyState.ts).
  runningBuiltAt?: number
  // When this Evani.App started (ms; unset: not known). A ready card set to wait for Restart &
  // update before that still waits after a start that didn't bring its change (restartFold.ts).
  startedAt?: number
  // An installed copy (Windows or Mac installer): updates come as downloads
  // (src/main/appUpdateCore.ts), not from this folder's code.
  packaged?: boolean
  // A Mac copy that can't install updates itself: the new version to download.
  download?: { version: string; url: string }
  // An installed copy: the downloaded version Restart & update installs (the
  // "Update ready" card, src/shared/updateReadyCard.ts).
  ready?: { version: string }
  // A disruptive update (src/shared/disruptiveUpdate.ts, set by hand per release): the one-off exception where running
  // work pauses (and may finish first) instead of carrying on through the restart. Unset: a normal update.
  disruptive?: import('./disruptiveUpdate').DisruptiveFlag
}

export interface PendingFacts {
  unavailable?: string
  running: string | null // the running build's fingerprint (null: unknown)
  current: string | null // the working tree's fingerprint now (null: couldn't tell)
  outRebuilt: boolean
}

export const UPDATE_READY_TIP = 'Changes are ready to install. Evani.App will pause work, update and reopen.'
export const UP_TO_DATE = 'Evani.App is already up to date.'

export function decideUpdatePending(f: PendingFacts, now = Date.now()): UpdatePendingState {
  const state = (pending: boolean, reason: string): UpdatePendingState => ({ pending, reason, checkedAt: now, ...(f.unavailable ? { unavailable: f.unavailable } : {}) })
  if (f.unavailable) return state(false, f.unavailable)
  if (f.outRebuilt) return { ...state(true, 'A newer build of Evani.App is ready to start.'), certain: true }
  if (!f.running) return state(true, "Evani.App can't tell which version of its code is running, so it offers the update to be safe.")
  if (!f.current) return state(true, "Evani.App couldn't check its folder for changes, so it offers the update to be safe.")
  if (f.running !== f.current) return { ...state(true, 'Changes to Evani.App are ready to install.'), certain: true }
  return state(false, UP_TO_DATE)
}

// Has out/ been rebuilt since this Evani.App started? Either its main file is
// newer than the start (a second of slack for clocks), or the build stamp
// there names a different build than the one that started.
export function outRebuiltSince(o: {
  startedAt: number
  outMainMtime: number | null // out/main/index.js now (null: missing)
  startBuiltAt: string | null // the stamp's builtAt when Evani.App started
  nowBuiltAt: string | null // the stamp's builtAt now
}): boolean {
  if (o.outMainMtime !== null && o.outMainMtime > o.startedAt + 1000) return true
  return !!o.nowBuiltAt && o.nowBuiltAt !== o.startBuiltAt
}

// A build recorded before fingerprints existed (an old updater wrote it): its
// fingerprint can be taken from the working tree at startup only when no build
// file has changed since it was built. Otherwise it stays unknown (pending).
export function canAdoptFingerprint(o: { builtAt: string | null | undefined; newestInputMtime: number }): boolean {
  const built = o.builtAt ? Date.parse(o.builtAt) : NaN
  return Number.isFinite(built) && o.newestInputMtime > 0 && o.newestInputMtime <= built
}
