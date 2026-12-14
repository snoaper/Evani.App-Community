// The Evani.dev tab's asset view, as the main process keeps it (evaniDev.ts wires it up):
// what the engine's asset view can do, the asset shown on its own now, the last list, and the
// screenshots taken in the asset view. It talks to the engine through the Look Lab's control
// client (`asset.list`, `asset.focus`, `asset.clear`; docs/evani-dev-asset-view.md).
//
// Electron-free, so tests drive it against a fake engine.

import { createHash } from 'node:crypto'
import { ASSET_NOT_CONNECTED, ASSET_VIEW_NEEDS_UPDATE, assetErrorText, focusFromReply, parseAssetList, parseViewMode, type AssetSupport, type DevAsset, type DevAssetFocus } from '../shared/evaniDevAssets'
import { notBuiltYet, tabNote, type LabReply } from '../shared/evaniDevLab'

type Call = (cmd: string, params?: Record<string, unknown>, opts?: { note?: string }) => Promise<LabReply>

export interface AssetViewDeps {
  call: () => Call | null // the control client's call while the game is up, else null
  onChange: () => void // support or focus changed: show it
}

export type AssetFail = { ok: false; error: string; stale?: boolean }

export const pictureHash = (data: string): string => createHash('sha1').update(data).digest('hex')
const MAX_SHOTS = 20

export function createAssetView(d: AssetViewDeps) {
  let support: AssetSupport = 'unknown'
  let focus: DevAssetFocus | null = null
  let known: DevAsset[] = [] // the last asset.list, to fill in what asset.focus doesn't repeat
  const shots = new Map<string, string>() // screenshots taken in the asset view: picture hash -> asset id

  const setSupport = (next: AssetSupport) => {
    if (support === next) return
    support = next
    d.onChange()
  }
  const setFocus = (next: DevAssetFocus | null) => {
    if (focus === next || (!focus && !next)) return
    focus = next
    d.onChange()
  }

  // An engine answer that isn't a result: a missing command means an older engine (said plainly).
  function fail(r: Extract<LabReply, { ok: false }>, what: string): AssetFail {
    if (notBuiltYet(r.error)) {
      setSupport('needs-update')
      setFocus(null)
      return { ok: false, error: ASSET_VIEW_NEEDS_UPDATE }
    }
    const t = assetErrorText(r.error, what)
    return { ok: false, error: t.text, ...(t.stale ? { stale: true } : {}) }
  }

  async function list(): Promise<{ ok: true; assets: DevAsset[]; focused: string | null } | AssetFail> {
    const call = d.call()
    if (!call) return { ok: false, error: ASSET_NOT_CONNECTED }
    const r = await call('asset.list', { limit: 1000 })
    if (!r.ok) return fail(r, 'The asset list')
    setSupport('yes')
    const got = parseAssetList(r.result)
    known = got.assets
    // The engine is the judge of what is focused (a reload, another client or an AI over MCP may
    // have changed it): the tab follows, so Back to game is there whenever an asset is alone.
    if (!got.focused) setFocus(null)
    else if (focus?.id !== got.focused) {
      const a = known.find((x) => x.id === got.focused)
      setFocus({ ...(a ?? { id: got.focused, name: got.focused, kind: '', path: '' }), view: 'turntable' })
    }
    return { ok: true, ...got }
  }

  async function show(rawId: unknown, rawView: unknown): Promise<{ ok: true; focus: DevAssetFocus } | AssetFail> {
    const id = typeof rawId === 'string' ? rawId.trim().slice(0, 200) : ''
    if (!id) return { ok: false, error: 'Pick an asset first.' }
    const call = d.call()
    if (!call) return { ok: false, error: ASSET_NOT_CONNECTED }
    const mode = parseViewMode(rawView)
    const a = known.find((x) => x.id === id)
    const r = await call('asset.focus', { id, view: mode }, { note: tabNote(`asset view of ${a?.name ?? id}`) })
    if (!r.ok) return fail(r, 'Showing that asset')
    setSupport('yes')
    const next = focusFromReply(r.result, id, mode, a)
    setFocus(next)
    return { ok: true, focus: next }
  }

  async function clear(): Promise<{ ok: true } | AssetFail> {
    const call = d.call()
    if (!call) {
      setFocus(null)
      return { ok: true }
    }
    const r = await call('asset.clear', {}, { note: tabNote('back to the game') })
    // Back to the game in the tab either way when the engine never had the view: nothing to clear.
    if (!r.ok && !notBuiltYet(r.error)) return fail(r, 'Going back to the game')
    setFocus(null)
    return { ok: true }
  }

  return {
    support: () => support,
    focus: () => focus,
    list,
    show,
    clear,
    // Another engine, game or run: ask its asset view again; nothing is focused there.
    reset() {
      known = []
      shots.clear()
      const changed = support !== 'unknown' || !!focus
      support = 'unknown'
      focus = null
      if (changed) d.onChange()
    },
    // A full page load starts on the whole game (the engine forgets the asset view on a load).
    pageLoaded: () => setFocus(null),
    // A screenshot taken now: remembered as a picture of the focused asset (if any).
    noteShot(data: string): void {
      if (!focus) return
      shots.set(pictureHash(data), focus.id)
      while (shots.size > MAX_SHOTS) shots.delete(shots.keys().next().value as string)
    },
    // Does a message with these pictures already carry a picture of the focused asset?
    hasAssetShot(images: { data: string }[]): boolean {
      return !!focus && images.some((i) => shots.get(pictureHash(i.data)) === focus!.id)
    }
  }
}

export type AssetView = ReturnType<typeof createAssetView>
