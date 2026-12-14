// Visual review's KPI sheets in the app: the page qqVisualSheetCore.ts wrote is served from the round's folder only
// (the same local page server and hidden, muted capture window as html_preview: htmlServeCore.ts, htmlPreviewHost.ts)
// and photographed at its own size. Never the Browser tab, never the owner's screen.

import path from 'node:path'
import { captureHtmlPreview } from './htmlPreviewHost'
import { createHtmlServers } from './htmlServeCore'
import { makeVisualSheets } from './qqVisualSheetCore'
import type { QQVisualPacket } from '../shared/qqVisual'

const SERVED = /\.(html|png|jpe?g|webp)$/i
const BUSY_TRIES = 3

async function renderSheet(htmlFile: string, size: { width: number; height: number }): Promise<Buffer> {
  const dir = path.resolve(path.dirname(htmlFile))
  const servers = createHtmlServers({ capability: true, idleMs: 60_000, authorize: (f) => path.resolve(path.dirname(f)) === dir && SERVED.test(f) })
  try {
    const served = await servers.open(htmlFile)
    for (let attempt = 1; ; attempt++) {
      try {
        const shot = await captureHtmlPreview(served.url, AbortSignal.timeout(20_000), size)
        return Buffer.from(shot.png, 'base64')
      } catch (e) {
        // One capture at a time across the app (an agent's html_preview may be running): wait a little and try again.
        if (attempt >= BUSY_TRIES || !/in progress/i.test((e as Error).message)) throw e
        await new Promise((r) => setTimeout(r, 1500 * attempt))
      }
    }
  } finally {
    await servers.stopAll().catch(() => {})
  }
}

export function makeSheets(packet: QQVisualPacket, dir: string, log?: (line: string) => void): Promise<string[]> {
  return makeVisualSheets({ packet, dir, render: renderSheet, log })
}
