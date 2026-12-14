// Disk clean-up's "Rescued work": commits a working copy alone held (made on no branch, or left when its branch was
// moved), kept in the project before the copy was removed (src/main/copyStrandedCore.ts: hidden refs under
// refs/evani-rescue/, never branches, so the owner's branch list stays clean). Shown in the project's Disk Clean Up
// tab (src/renderer/src/components/DiskRescuedList.tsx), read only: how to get one back is a git command that makes a
// branch of it and moves nothing.

export interface RescuedItem {
  copy: string // the working copy's folder name (as far as a ref name keeps it)
  ref: string // where it is kept
  commit: string
  at: number // when that work was last committed (ms; 0: not known)
  subject: string // its last commit's message, first line
  hidden: boolean // a hidden ref (false: an older rescue branch, made before 21 Nov 2026)
  restore: string // how to get it back: a git command that makes a branch of it (it moves nothing)
}

export interface RescuedList {
  items: RescuedItem[] // newest first
  rebased: number // old copies of rebased commits also kept (none of their changes is lost; not listed one by one)
}

export const RESCUED_SHOWN = 8

// The one-time plain note when the first rescues appear (the brief after the second safety review, 21 Nov 2026: "tell
// the owner once in plain words when the first rescues happen").
export const RESCUED_FIRST_NOTE =
  'New: before tidying a few finished working copies, Evani.App found work in them that was saved on no branch, and kept it safely in this project. Nothing was lost. It is listed below; your branch list is unchanged. To get any of it back, ask a helper, or use the command shown with it.'

export const rescuedCountText = (n: number): string => (n === 1 ? 'One piece of work kept' : `${n.toLocaleString('en-GB')} pieces of work kept`)
