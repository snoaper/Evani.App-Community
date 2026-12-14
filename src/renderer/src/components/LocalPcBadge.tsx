// The same small PC badge on the messages of a synced project that were typed and answered on this PC, so every message
// of the chat carries one, wherever it ran (PcBadge.tsx, src/shared/syncBadge.ts). LocalPcScope tells the chat which PC
// this is (nothing for a project that isn't synced, the paired phone, or a chat that has no sync: no badge then).

import { createContext, type ReactNode } from 'react'
import { useSyncView } from '../projectSyncStore'

export const LocalPcContext = createContext('')

export function LocalPcScope({ projectId, off, children }: { projectId: string; off?: boolean; children: ReactNode }) {
  const { view } = useSyncView(projectId, { quick: true })
  return <LocalPcContext.Provider value={!off && view?.synced ? view.thisPc : ''}>{children}</LocalPcContext.Provider>
}
