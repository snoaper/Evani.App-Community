// Hiding the Evani.Link panel at the top left of the sidebar (the owner, 24 Nov 2026: "add a small button to hide Evani
// link on the top left area"). A small button on the box hides it; Settings › Evani Plus › Evani.Link has a switch,
// "Show Evani.Link in the left bar", to bring it back. It is a local window preference like the split layout: kept in
// the window's saved UI state (localStorage), so it stays hidden after a restart. Hiding only hides the area: Evani.Link
// itself keeps running and connecting (nothing here touches linkAgentStore or the agent). Pure and Electron-free, so
// tests/linkPanelHidden.test.mjs checks it.

export const LINK_PANEL_HIDDEN_KEY = 'linkPanelHidden'

export const HIDE_BUTTON_LABEL = 'Hide Evani.Link'
export const HIDE_BUTTON_TITLE = 'Hide Evani.Link from the left bar. It keeps running; bring it back in Settings › Evani Plus › Evani.Link.'
export const SHOW_SWITCH_LABEL = 'Show Evani.Link in the left bar'
export const SHOW_SWITCH_HELP = 'The box at the top left that shows the linked PC, its speed and its resources. Hiding it doesn’t switch Evani.Link off.'

/** What is saved, read back: only an explicit "1" hides; anything else (nothing saved, junk) shows the panel. */
export function parseLinkPanelHidden(raw: string | null | undefined): boolean {
  return raw === '1'
}

/** What to save: "1" while hidden; shown is the default, so nothing is kept for it (null: remove the key). */
export function serializeLinkPanelHidden(hidden: boolean): string | null {
  return hidden ? '1' : null
}

export interface LinkPanelHiddenStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** The kept choice as a tiny store: read once from the saved UI state, written on every change, and every listener (the
 *  sidebar's box, Settings' switch) told at once. No DOM and no React, so the test can restart it over the same storage. */
export function createLinkPanelHiddenStore(storage: LinkPanelHiddenStorage | null) {
  let current = false
  try {
    current = parseLinkPanelHidden(storage?.getItem(LINK_PANEL_HIDDEN_KEY))
  } catch {
    current = false
  }
  const listeners = new Set<() => void>()
  return {
    get: (): boolean => current,
    set(hidden: boolean): void {
      if (hidden === current) return
      current = hidden
      try {
        const raw = serializeLinkPanelHidden(hidden)
        if (raw === null) storage?.removeItem(LINK_PANEL_HIDDEN_KEY)
        else storage?.setItem(LINK_PANEL_HIDDEN_KEY, raw)
      } catch {
        /* Still usable without storage. */
      }
      for (const l of [...listeners]) l()
    },
    subscribe(l: () => void): () => void {
      listeners.add(l)
      return () => listeners.delete(l)
    }
  }
}
