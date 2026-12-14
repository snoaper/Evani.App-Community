// The renderer's one shared copy of the built-in Evani.Link's state (src/shared/linkAgentStore.ts): Settings › Evani Plus,
// the sidebar's quick switch and Evani.Live all read it, so they never disagree.

import { useSyncExternalStore } from 'react'
import { createLinkAgentStore } from '../../shared/linkAgentStore'
import { api, errorText } from './util'

export const linkAgentStore = createLinkAgentStore(api, errorText)

export function useLinkAgent() {
  const s = useSyncExternalStore(linkAgentStore.subscribe, linkAgentStore.get)
  return { ...s, setEnabled: linkAgentStore.setEnabled, setDeviceIcon: linkAgentStore.setDeviceIcon, setNote: linkAgentStore.setNote }
}
