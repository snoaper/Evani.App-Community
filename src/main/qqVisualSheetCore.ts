// Visual review's KPI sheets (src/shared/qqVisualSheet.ts builds the page): written into the round's folder next to
// its pictures (.vibedeck/qqloop/<builder>/round-N/, where collectVisualPacket copied them) and photographed by the
// render it is given: the app's own hidden capture in the app (qqVisualSheet.ts), a test browser in tests. A sheet
// that can't be made is left out and said in the log: it never holds up or changes the review. Electron-free
// (tests/qqVisualSheet.test.mjs).

import fs from 'node:fs'
import path from 'node:path'
import { qqSheetPlans, type SheetPicture } from '../shared/qqVisualSheet'
import type { QQVisualPacket, QQVisualPart } from '../shared/qqVisual'
import { pngFacts } from './qqVisualPacketCore'

export type SheetRender = (htmlFile: string, size: { width: number; height: number }) => Promise<Buffer>

// A picture's width and height from its header: PNG, JPEG or WebP. Unknown: null (the sheet then assumes 16:9).
export function pictureSize(data: Buffer): { width: number; height: number } | null {
  if (data.length > 24 && data.readUInt32BE(0) === 0x89504e47) {
    const f = pngFacts(data)
    return f ? { width: f.width, height: f.height } : { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
  }
  if (data.length > 4 && data[0] === 0xff && data[1] === 0xd8) {
    for (let at = 2; at + 9 < data.length; ) {
      if (data[at] !== 0xff) { at++; continue }
      const marker = data[at + 1]
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue }
      const len = data.readUInt16BE(at + 2)
      // Start of frame (not DHT, JPG or DAC): height then width.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { width: data.readUInt16BE(at + 7), height: data.readUInt16BE(at + 5) }
      at += 2 + len
    }
    return null
  }
  if (data.length > 30 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') {
    const kind = data.toString('latin1', 12, 16)
    if (kind === 'VP8X') return { width: 1 + data.readUIntLE(24, 3), height: 1 + data.readUIntLE(27, 3) }
    if (kind === 'VP8 ') return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff }
    if (kind === 'VP8L') { const b = data.readUInt32LE(21); return { width: 1 + (b & 0x3fff), height: 1 + ((b >> 14) & 0x3fff) } }
  }
  return null
}

// The sheets for a round whose pictures are already in `dir`: their full paths, in view order.
export async function makeVisualSheets(o: { packet: QQVisualPacket; dir: string; render: SheetRender; log?: (line: string) => void }): Promise<string[]> {
  const sizeOf = (part: QQVisualPart): SheetPicture => {
    let size: { width: number; height: number } | null = null
    try { size = pictureSize(fs.readFileSync(part.file)) } catch { /* left at 16:9 */ }
    return { file: path.basename(part.file), width: size?.width ?? 16, height: size?.height ?? 9 }
  }
  // Only pictures already in the round's folder: the page is served from there and nothing else.
  const inDir = (part: QQVisualPart) => path.resolve(path.dirname(part.file)) === path.resolve(o.dir)
  if (!o.packet.views.every((v) => v.parts.every(inDir))) {
    o.log?.('KPI sheets skipped: the pictures are not in the round\'s folder')
    return []
  }
  const out: string[] = []
  for (const [i, plan] of qqSheetPlans(o.packet, sizeOf).entries()) {
    const base = path.join(o.dir, `sheet-${i + 1}`)
    try {
      fs.writeFileSync(`${base}.html`, plan.html)
      const png = await o.render(`${base}.html`, { width: plan.width, height: plan.height })
      if (!pictureSize(png)) throw new Error('the capture is not a picture')
      fs.writeFileSync(`${base}.png`, png)
      out.push(`${base}.png`)
    } catch (e) {
      o.log?.(`KPI sheet ${i + 1} ("${plan.name}") couldn't be made: ${(e as Error).message.slice(0, 160)}`)
    }
  }
  return out
}
