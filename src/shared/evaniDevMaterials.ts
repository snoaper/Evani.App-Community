// The Evani.dev tab's material library (src/main/evaniDevMaterials.ts): Evani.Dev's material
// viewer (the engine's material-view app, built for the web), opened in the game's place by the
// toolbar's "Open material library" and fully unloaded by "Close material library". It never
// loads by itself: only that button opens it. Electron-free, so the window and tests can read it.
//
// What it shows (design: .evani/tmp/evani-library/design.md 2.7, part 4): the Evani Library downloaded
// from the website into the one copy every project shares (src/main/evaniLibrary.ts); a developer build
// of the viewer on this PC only when no library is saved yet. The small status line by the button
// (libraryStatus) says the library's state in plain words from part 3's view; no model is ever asked.

import type { LibraryView } from './evaniLibrary'

// unavailable: Open found nothing to show (nothing saved yet, offline, or no library on the website yet):
// a calm note, never an error.
export type MaterialsState = 'closed' | 'opening' | 'open' | 'error' | 'unavailable'

export interface MaterialsView {
  state: MaterialsState
  error?: string // 'error': what went wrong, in plain words
  note?: string // 'unavailable': why there is nothing to show yet, in plain words
  folder?: string // what is being shown (its tooltip): "the Evani Library (rev 8)" or a developer build's folder
  source?: 'library' | 'developer' | 'commons' // the shared downloaded library, a developer build on this PC, or an Evani.commons preview (Load in Evani.dev)
  preparing?: boolean // 'opening': the library downloads first (the slot shows the status line meanwhile)
}

export const MATERIALS_CLOSED: MaterialsView = { state: 'closed' }

export const OPEN_MATERIALS_LABEL = 'Open material library'
export const CLOSE_MATERIALS_LABEL = 'Close material library'
export const OPENING_MATERIALS_TEXT = 'Opening the material library… The first load prepares every material and can take 10–20 seconds.'
export const PREPARING_MATERIALS_TEXT = 'Downloading the Evani Library… It opens by itself when it’s ready.'
export const MATERIALS_NOT_FOUND =
  'The material library isn’t available on this computer yet. It will arrive in a future update.'

// Is the library holding the tab's page slot now (opening or open)?
export const materialsOn = (m: MaterialsView | undefined | null): boolean => !!m && (m.state === 'opening' || m.state === 'open')

export interface MaterialsButton {
  label: string
  title: string
  on: boolean // pressed look, aria-pressed
  disabled: boolean
}

// The toolbar's one toggle: Open while closed (or after an error), Close while opening or open
// (Close also cancels a load that is still starting). status: the library's own words
// (libraryStatus().title), added to the tooltip.
export function materialsButton(m: MaterialsView | undefined | null, busy: string, status?: string): MaterialsButton {
  const on = materialsOn(m)
  const more = status ? `\n${status}` : ''
  if (on)
    return {
      label: CLOSE_MATERIALS_LABEL,
      title: `Close the material library and free the memory and graphics it uses. The game comes back.${m?.folder ? `\nShowing ${m.folder}` : ''}${more}`,
      on: true,
      disabled: busy === 'materials'
    }
  return {
    label: OPEN_MATERIALS_LABEL,
    title: `Open the Evani Library’s materials here, in place of the game. It uses memory and graphics while open; Close material library frees them.${more}`,
    on: false,
    disabled: busy === 'materials'
  }
}

// ---- The library's status line by the button ----

export type LibraryTone = 'ok' | 'busy' | 'calm'

export interface LibraryStatus {
  line: string // short, by the button ("Library up to date"); shortens with "…" when there is no room
  title: string // its tooltip: the full plain words
  tone: LibraryTone
}

// For a library the website doesn't offer yet (none) or one Evani.App can't take yet (unsigned: until the
// builder's key exists every library is refused). Calm, matching the button's own message: never "not signed".
export const LIBRARY_LATER_LINE = 'Library arrives in a future update'
const NEWER_LATER = 'A newer library will arrive in a future update.'
const USING_SAVED = 'Using the saved library'

export const onItsWay = (n: number): string => `${n} approved update${n === 1 ? ' is' : 's are'} on its way`

// refreshing: the user's own Refresh is running.
export function libraryStatus(v: LibraryView | null | undefined, refreshing = false): LibraryStatus {
  if (!v) return { line: 'Checking the library…', title: 'Evani.App is reading the library saved on this computer.', tone: 'busy' }
  const arriving = v.arrivingCount > 0 && v.arriving ? `\n${v.arriving}` : ''
  const refresh = '\nRefresh checks evani.app now.'
  const p = v.progress
  if (p && (v.state === 'updating' || v.state === 'preparing'))
    return { line: `Downloading library… ${p.files} of ${p.totalFiles}`, title: `${v.words}${arriving}`, tone: 'busy' }
  // Between two batches a running download can briefly have no numbers: it is still downloading (part 6 saw "Library
  // not downloaded yet" flash up mid-download).
  if (!v.ready && v.busy && (v.state === 'updating' || v.state === 'preparing')) return { line: 'Downloading library…', title: `${v.words}${arriving}`, tone: 'busy' }
  if (refreshing) return { line: 'Checking for library updates…', title: 'Evani.App is asking evani.app for the newest library.', tone: 'busy' }
  const calm = (line: string, title: string): LibraryStatus => ({ line, title: `${title}${arriving}${refresh}`, tone: 'calm' })
  switch (v.state) {
    case 'ready':
      return { line: v.arrivingCount > 0 ? onItsWay(v.arrivingCount) : 'Library up to date', title: `${v.words}${arriving}${refresh}`, tone: 'ok' }
    case 'updating':
    case 'preparing':
      return v.ready
        ? { line: 'Library up to date', title: `${v.words}${arriving}${refresh}`, tone: 'ok' }
        : calm('Library not downloaded yet', 'The library downloads in the background. Open material library or Refresh gets it now.')
    case 'offline':
      return calm('Offline: using the saved library', v.words)
    case 'offline-empty':
      return calm('Offline: library not downloaded yet', v.words)
    case 'unsigned':
      return v.ready ? calm(USING_SAVED, NEWER_LATER) : calm(LIBRARY_LATER_LINE, MATERIALS_NOT_FOUND)
    case 'none':
      return calm(LIBRARY_LATER_LINE, MATERIALS_NOT_FOUND)
    case 'server-error':
      return calm(v.ready ? USING_SAVED : 'evani.app didn’t answer', v.words)
    case 'mismatch':
      return calm(v.ready ? USING_SAVED : 'Library download will try again', v.words)
    case 'disk-full':
      return calm(v.ready ? USING_SAVED : 'Not enough free space for the library', v.words)
    case 'too-new':
      return calm(v.ready ? USING_SAVED : 'The library needs a newer Evani.App', v.words)
  }
}

// What Open says when it has nothing to show (no saved library, no developer build): part 3's plain line, except for a
// library the website doesn't offer yet or can't be taken yet, which gets the calm "future update" words.
export function libraryOpenNote(v: LibraryView | null | undefined): string {
  if (!v || v.state === 'unsigned' || v.state === 'none' || v.state === 'preparing' || v.state === 'updating' || v.state === 'ready') return MATERIALS_NOT_FOUND
  return v.words
}

// Where to look for a developer build of the viewer, best first (src/main/evaniDevMaterialsCore.ts findMaterials):
//   1. the engine folders Evani.App knows (the tab's engine, then C:\VibeArea\Evani.Dev): the copy the
//      engine serves itself (.evani/serve/material-view), then its own build (apps/material-view/dist);
//   2. otherwise the newest built copy in a side checkout of the engine next to it (Evani.Dev-*), where
//      the viewer is built until it joins the engine's main checkout.
export const MATERIALS_APP = 'material-view'
export const materialsSubdirs = (): string[][] => [
  ['.evani', 'serve', MATERIALS_APP],
  ['apps', MATERIALS_APP, 'dist']
]
