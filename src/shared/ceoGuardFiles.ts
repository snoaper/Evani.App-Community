// CEO mode (OWN-13) and Restart & update: an update retried while it is on hold waits for the owner's click again when
// the build it would install isn't the one he clicked for. Restart & update installs every change in the folder, so the
// whole build is compared (the fifth review's S5: src/main/ceoBuildPrint.ts fingerprints the commit, every tracked and
// untracked change, ignored source files and the installed packages), not a fixed list of CEO mode's own files (the
// fourth review's S6 compared 33 files, and changes anywhere else went in unseen). Pure, so the tests check it.

/**
 * Whether a held update may be retried without his click: not in CEO mode, or the whole build is as it was at his click
 * (`atClick`). A click not recorded, or a build that couldn't be read either time (undefined), counts as changed (fail
 * closed).
 */
export const heldRetryNeedsOwner = (ceoOn: boolean, atClick: string | undefined, now: string | undefined): boolean =>
  ceoOn && (!atClick || !now || atClick !== now)
