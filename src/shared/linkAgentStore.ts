// One shared copy of the built-in Evani.Link's state for every screen that shows or switches it: Settings › Evani Plus
// (the main switch, LinkAgentSettings.tsx), the quick switch at the top of the sidebar (LinkQuickSwitch.tsx) and the
// Evani.Live screen-share panel. Both switches call setEnabled here, which is the one existing switch
// (linkAgent:setEnabled in src/main/linkAgent.ts), and read the one view, so they always show the same state: the
// answer to a switch and every `linkAgent:changed` from the main side update this copy, and each screen follows it.
// Pure: no Electron, no React (tests/linkQuickSwitch.test.mjs); the renderer wraps it in linkAgentStore.ts.

import type { BuiltInLinkView } from './linkAgent'
import type { LinkIconChoice } from './linkDevice'

export interface LinkAgentApi {
  linkAgentView(): Promise<BuiltInLinkView>
  linkAgentSetEnabled(on: boolean): Promise<BuiltInLinkView>
  onLinkAgent(cb: (v: BuiltInLinkView) => void): () => void
  // the sidebar status box's icon pick for one PC (absent in an older stand-in: the pick is then not offered)
  linkAgentSetDeviceIcon?(key: string, choice: LinkIconChoice): Promise<BuiltInLinkView>
}

export interface LinkAgentState {
  view: BuiltInLinkView | null // null until the main side answers
  busy: boolean // a switch is being turned
  note: string // why the last switch failed ('' when it didn't)
}

const isView = (x: unknown): x is BuiltInLinkView => !!x && typeof (x as BuiltInLinkView).run === 'string'

export function createLinkAgentStore(api: LinkAgentApi, errorText: (e: unknown) => string = (e) => (e instanceof Error ? e.message : String(e))) {
  let state: LinkAgentState = { view: null, busy: false, note: '' }
  const listeners = new Set<() => void>()
  let detach: (() => void) | null = null

  const set = (patch: Partial<LinkAgentState>): void => {
    state = { ...state, ...patch }
    for (const l of [...listeners]) l()
  }

  const attach = (): void => {
    if (detach) return
    let live = true
    const off = api.onLinkAgent((x) => live && isView(x) && set({ view: x }))
    detach = () => {
      live = false
      off()
    }
    api.linkAgentView().then(
      (x) => live && isView(x) && set({ view: x }),
      () => {}
    )
  }

  return {
    get: (): LinkAgentState => state,
    // useSyncExternalStore's subscribe: the first listener starts listening to the main side, the last one stops.
    subscribe(l: () => void): () => void {
      listeners.add(l)
      attach()
      return () => {
        listeners.delete(l)
        if (!listeners.size && detach) {
          detach()
          detach = null
        }
      }
    },
    // The one switch, for both the Settings switch and the sidebar's. Does what the existing switch did: ask the main side.
    async setEnabled(on: boolean): Promise<void> {
      if (state.busy) return
      set({ busy: true, note: '' })
      try {
        const v = await api.linkAgentSetEnabled(on)
        set({ view: isView(v) ? v : state.view, busy: false })
      } catch (e) {
        set({ busy: false, note: errorText(e) })
      }
    },
    // The status box's icon for one PC (shared/linkDevice.ts): the main side keeps it and answers with the new view,
    // so the icon changes at once here and in every other window.
    async setDeviceIcon(key: string, choice: LinkIconChoice): Promise<void> {
      if (!api.linkAgentSetDeviceIcon) return
      try {
        const v = await api.linkAgentSetDeviceIcon(key, choice)
        if (isView(v)) set({ view: v })
      } catch (e) {
        set({ note: errorText(e) })
      }
    },
    setNote: (note: string): void => set({ note })
  }
}

export type LinkAgentStore = ReturnType<typeof createLinkAgentStore>
