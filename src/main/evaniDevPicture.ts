// A picture of the Evani.dev panel for the evani_dev_tab_status tool: the window's page (the
// toolbar, the Look Lab, the chat strip) with the game's own picture drawn into the game's slot,
// because the game is a separate view drawn over the window and a plain window capture has a hole
// there. Both come from the app's own views (webContents.capturePage, the paths the Screenshot
// button and the feedback picture use), offscreen: no screen grab, no mouse, no keyboard, nothing
// on the tab changes. The two are joined by a canvas in the window's own page.

import type { WebContents } from 'electron'
import type { DevPicture } from './evaniDevStatusCore'

const MAX_SIDE = 1568 // the longest side a model looks at in full

export interface PictureSources {
  panel: WebContents | null // the app window's page
  game: WebContents | null // the game's view (null: not up)
  bounds: { x: number; y: number; width: number; height: number } | null // where the game sits in the window, in the window's own units
}

// Pure: the script the window's page runs to join the two pictures (given as data URLs).
export function composeScript(panelUrl: string, gameUrl: string | null, b: PictureSources['bounds']): string {
  return `(async () => {
    const load = (u) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('picture')); i.src = u })
    const p = await load(${JSON.stringify(panelUrl)})
    const g = ${gameUrl ? `await load(${JSON.stringify(gameUrl)})` : 'null'}
    const b = ${JSON.stringify(b)}
    const k = p.naturalWidth / Math.max(1, window.innerWidth)
    const s = Math.min(1, ${MAX_SIDE} / Math.max(p.naturalWidth, p.naturalHeight))
    const c = document.createElement('canvas')
    c.width = Math.max(1, Math.round(p.naturalWidth * s)); c.height = Math.max(1, Math.round(p.naturalHeight * s))
    const x = c.getContext('2d')
    x.drawImage(p, 0, 0, c.width, c.height)
    if (g && b && b.width > 0 && b.height > 0) x.drawImage(g, b.x * k * s, b.y * k * s, b.width * k * s, b.height * k * s)
    return c.toDataURL('image/png')
  })()`
}

const dataUrl = (png: Buffer): string => `data:image/png;base64,${png.toString('base64')}`

export async function panelPicture(src: PictureSources): Promise<DevPicture> {
  const dead = (w: WebContents | null) => !w || w.isDestroyed()
  let panelPng: Buffer | null = null
  let gamePng: Buffer | null = null
  try {
    if (!dead(src.panel)) {
      const img = await src.panel!.capturePage()
      if (!img.isEmpty()) panelPng = img.toPNG()
    }
  } catch {
    panelPng = null
  }
  try {
    if (!dead(src.game)) {
      const img = await src.game!.capturePage()
      if (!img.isEmpty()) gamePng = img.toPNG()
    }
  } catch {
    gamePng = null
  }
  if (panelPng) {
    try {
      const out = await src.panel!.executeJavaScript(composeScript(dataUrl(panelPng), gamePng ? dataUrl(gamePng) : null, gamePng ? src.bounds : null))
      const m = typeof out === 'string' ? /^data:image\/png;base64,(.+)$/.exec(out) : null
      if (m) return { ok: true, png: m[1], what: gamePng ? 'The Evani.dev panel with the game drawn into it.' : 'The Evani.dev panel; the game itself could not be captured, so its slot is empty.' }
    } catch {
      // Falls back to the panel alone.
    }
    return { ok: true, png: panelPng.toString('base64'), what: 'The Evani.dev panel as the window draws it; the game is a separate view and is not in this picture.' }
  }
  if (gamePng) return { ok: true, png: gamePng.toString('base64'), what: 'Only the game view; the window around it could not be captured.' }
  return { ok: false, reason: 'the window gave no picture just now (it may be minimised or hidden). Try again when it is visible.' }
}
