// Where a ready-to-check card's "What to check" really is now, and the card's plain words for it
// (worked out by src/main/cardTargetCore.ts when the card is shown and again on every click;
// drawn by src/renderer/src/components/CardFiles.tsx and AskUser.tsx). No open button is ever a
// silent no-op: it opens the right thing, starts it again, or the card says plainly why not and
// offers one safe way on. Plain data and words: no Electron, no DOM (tests/cardTarget.test.mjs).

// Where one file (or the card's folder) is now:
//   copy     the helper's own copy of the project (its change isn't in the project folder yet)
//   project  the project folder
//   missing  neither (removed, or the helper's copy was tidied away and the project doesn't have it)
export type CardWhere = 'copy' | 'project' | 'missing'

// A page that is one of Evani.App's tabs (its folder's tab.json names it): it only works in its tab.
export interface CardTabPage {
  id: string
  name: string
}

export interface CardFileTarget {
  path: string // as on the card (relative)
  where: CardWhere
  tab?: CardTabPage
}

export interface CardTargets {
  copy: 'none' | 'live' | 'gone' // the helper's own copy: none used, still there, tidied away
  files: CardFileTarget[]
  folder: CardWhere
}

// What a card's page or folder open came back with (the window shows `note` when it is set).
export type CardOpenResult = { ok: true; url?: string; where: CardWhere; note?: string } | { ok: false; state: CardStuck; message: string; tab?: CardTabPage }

// Why an open can't go ahead; each has its own plain line and at most one way on.
export type CardStuck = 'missing' | 'tab-page' | 'stopped' | 'tab-hidden' | 'not-shown' | 'thread-missing' | 'error'

// A preview address on the card: answers, was Evani.App's own page server (it starts again on
// click), or has stopped with nothing here able to start it.
export type CardUrlState = 'up' | 'restartable' | 'stopped' | 'not-local'
export type CardUrlResult = { ok: true; url: string; restarted?: boolean } | { ok: false; state: 'stopped'; message: string; running?: string }

export const CARD_WORDS = {
  copyLive: "These open the helper's working copy. Its change isn't in your project yet.",
  copyGone: "The helper's working copy has been cleared away, so these open your project as it is now.",
  missingOne: "This file isn't there any more (it was removed or moved after the work finished), so it can't be opened. Open the thread to see what it did.",
  missingAll: "These files aren't there any more (they were removed or moved after the work finished), so they can't be opened. Open the thread to see what it did.",
  folderMissing: "This folder isn't there any more, so it can't be opened.",
  tabPage: (name: string) => `This page is Evani.App's ${name} tab. It only works inside its tab, not as a web page in the Browser tab.`,
  tabPageNoTab: (name: string) => `This page is Evani.App's ${name} tab. It only works inside its tab, not as a web page in the Browser tab, and that tab isn't added in this project.`,
  stopped: "The preview this card points at has stopped, so there's nothing to show at its address. Restart tries again; if it stays stopped, ask the thread to start its preview again.",
  stoppedRunning: 'The preview this card points at has stopped. Another preview of this project is running: Open the running one shows that instead.',
  restarting: 'Starting the preview again…',
  restarted: 'The preview had stopped; it was started again.',
  tabHidden: (label: string) => `The ${label} tab is switched off for this project, so it can't open. Show it to turn it back on and open it.`,
  notShown: 'This project could not be brought on screen, so nothing opened. Please try again.',
  threadMissing: "This thread isn't in the Threads list any more (it may have been archived or tidied away)."
} as const

// The one line a card's file list shows above its rows (null: nothing to say).
export function targetsNote(t: CardTargets | null | undefined): string | null {
  if (!t || !t.files.length) return null
  const missing = t.files.filter((f) => f.where === 'missing').length
  if (missing === t.files.length) return missing === 1 ? CARD_WORDS.missingOne : CARD_WORDS.missingAll
  if (t.copy === 'live' && t.files.some((f) => f.where === 'copy')) return CARD_WORDS.copyLive
  if (t.copy === 'gone' && t.files.some((f) => f.where === 'project')) return CARD_WORDS.copyGone
  return null
}

// What the tab names are in the card's words.
export const TAB_LABELS: Record<string, string> = { browser: 'Browser', git: 'Git', threads: 'Threads', viewer: 'Viewer', studio: 'App Studio' }
export const tabLabel = (tab: string): string => TAB_LABELS[tab] ?? 'requested'

export const MORE_WORDS = {
  tabUnknown: (label: string) => `There is no ${label} tab in this project, so it can't open.`,
  tabPageCopy: "Until the helper's change is merged, its tab shows the project's current version; Show in folder finds the changed file.",
  restartFailed: "It still isn't running, so there's nothing to show yet. Restart tries once more; or ask the thread to start its preview again.",
  showFailed: (label: string) => `The ${label} tab couldn't be turned back on. Turn it on in Settings › Tabs, then try again.`
} as const

// What opening a tab came back with, in the card's words (null: it opened). Outcomes: projectTabOpen.ts.
export function tabOutcomeWords(outcome: string, tab: string): string | null {
  const label = tabLabel(tab.startsWith('custom:') ? 'requested' : tab)
  if (outcome === 'opened') return null
  if (outcome === 'hidden') return CARD_WORDS.tabHidden(label)
  if (outcome === 'unknown') return MORE_WORDS.tabUnknown(label)
  if (outcome === 'thread-missing') return CARD_WORDS.threadMissing
  return CARD_WORDS.notShown
}
