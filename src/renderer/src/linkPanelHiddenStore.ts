// Whether the owner hid the Evani.Link panel at the top left (shared/linkPanelHidden.ts says why and how it is kept).
// A local window preference in the saved UI state (localStorage), like splitLayoutStore.ts; the sidebar's box and the
// switch in Settings › Evani Plus › Evani.Link both read it, so they never disagree. It touches nothing of Evani.Link
// itself: the agent keeps running and connecting while the panel is hidden.
import { useSyncExternalStore } from 'react'
import { createLinkPanelHiddenStore } from '../../shared/linkPanelHidden'

const store = createLinkPanelHiddenStore(typeof localStorage === 'undefined' ? null : localStorage)

export const getLinkPanelHidden = store.get
export const setLinkPanelHidden = store.set

export function useLinkPanelHidden(): boolean {
  return useSyncExternalStore(store.subscribe, store.get)
}
