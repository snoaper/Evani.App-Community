// The renderer's one shared copy of "Use Remote Computer's Resources" (src/shared/linkResources.ts): every place that
// shows the switch reads it, so they never disagree, and every window follows the main side's `linkResources:changed`.

import { useSyncExternalStore } from 'react'
import { createLinkResourcesStore, type LinkResourcesApi } from '../../shared/linkResources'
import { api, errorText } from './util'

export const linkResourcesStore = createLinkResourcesStore(api as unknown as LinkResourcesApi, errorText)

export function useLinkResources() {
  const s = useSyncExternalStore(linkResourcesStore.subscribe, linkResourcesStore.get)
  return { ...s, set: linkResourcesStore.set }
}
