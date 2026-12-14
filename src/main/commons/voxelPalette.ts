// Evani.commons: the Voxel palette guard (tab 1.5.211). A Voxel (WK08) reference picture is checked against the
// Satoshi's Deep palette before it is locked, and made again when it drifts: a bounded number of tries, then one plain
// reason (makeReference.ts). The owner, 10 Dec 2026, 05:49 UTC, typed in Evani.Dev's chat: "Can you also confirm that when
// we create reference images, it uses the stylings that we've got in this Satoshi B so that we don't move away from that
// style." (Evani.App's orchestrator's message msg-1401d58c, its part B.)
//
// The rules are Evani.Dev's own (tools/evani-guide/src/voxel.rs, docs/VOXEL_STYLE.md rules P4 and P5), read every time
// from the blocks' home, never copied here: the bands of catalog/voxel-standard.json and the 60 four-step ramps of
// catalog/materials/voxel_palette.json. voxel.rs checks a game's block table; a reference is a picture, so the same rules
// are put to the picture's colours (sampled on a grid, each cell's average):
//   - on the palette: the share of the picture within NEAR_DE (CIE76 in Lab) of one of the 240 ramp colours;
//   - off the rules: the share of the picture, outside colours near a glowing ramp (glowing kinds are excepted, as in
//     voxel.rs), whose saturation is over P4_body_saturation_max, whose value is over P4_body_value_max, or that is both
//     brighter than P5's value_over and more saturated than its saturation_over.
// It passes when enough of it is on the palette and little of it is off the rules (the numbers below, measured on the
// new WK08 picture, which passes with 98% on the palette and 5% off the rules, and on the old one, 23% off, which fails, as
// do the old lime Short grass and Turf references, 100% and 41% off, made from it; 10 Dec 2026).
// A standard or palette that can't be read is never a pass: no Voxel reference is locked without the check.
//
// No Electron here. Tests: tests/commonsVoxelPalette.test.mjs.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { evaniStyleOf } from '../../../platform/protocol/evaniStyles.ts'

export const VOXEL_STYLE_ID = 'WK08'
export const VOXEL_STANDARD_FILE = 'catalog/voxel-standard.json'
export const VOXEL_PALETTE_FILE = 'catalog/materials/voxel_palette.json'
const PALETTE_FORMAT = 'evani-voxel-blocks/1'
// How many pictures one reference may take: the first and two remakes. Each is one ChatGPT picture on the subscription.
export const PALETTE_TRIES = 3
// A colour this close (CIE76, Lab) to a ramp colour is on the palette: about the step between two neighbouring ramp steps.
export const NEAR_DE = 14
// The picture passes with at least this share on the palette and at most this share off the rules.
export const MIN_ON_PALETTE = 0.7
export const MAX_OFF_RULES = 0.12
// The grid the picture is sampled on (cells across the longer side).
const GRID = 96
const MAX_PIXELS = 40_000_000

// Is this block in the Voxel style ("<asset>@voxel", or any key the style registry gives WK08)?
export function isVoxelBlock(block: unknown): boolean {
  if (typeof block !== 'string' || !block.includes('@')) return false
  return evaniStyleOf(block.slice(block.lastIndexOf('@') + 1))?.id === VOXEL_STYLE_ID
}

// ---- A PNG's pixels (8 bits a channel, not interlaced: what an image generator gives), or null ----
export function decodePng(data: Buffer): { width: number; height: number; rgba: Uint8Array } | null {
  if (!Buffer.isBuffer(data) || data.length < 33 || data.readUInt32BE(0) !== 0x89504e47 || data.readUInt32BE(4) !== 0x0d0a1a0a) return null
  let width = 0
  let height = 0
  let depth = 0
  let type = -1
  let interlace = 0
  let plte: Buffer | null = null
  let trns: Buffer | null = null
  const idat: Buffer[] = []
  for (let at = 8; at + 8 <= data.length; ) {
    const len = data.readUInt32BE(at)
    const kind = data.toString('latin1', at + 4, at + 8)
    const body = data.subarray(at + 8, at + 8 + len)
    if (body.length !== len) return null
    if (kind === 'IHDR') {
      width = body.readUInt32BE(0)
      height = body.readUInt32BE(4)
      depth = body[8]
      type = body[9]
      interlace = body[12]
    } else if (kind === 'PLTE') plte = body
    else if (kind === 'tRNS') trns = body
    else if (kind === 'IDAT') idat.push(body)
    else if (kind === 'IEND') break
    at += 12 + len
  }
  const channels = type === 0 ? 1 : type === 2 ? 3 : type === 3 ? 1 : type === 4 ? 2 : type === 6 ? 4 : 0
  if (depth !== 8 || channels === 0 || interlace !== 0 || width < 1 || height < 1 || width * height > MAX_PIXELS || idat.length === 0 || (type === 3 && plte === null)) return null
  const stride = width * channels
  let raw: Buffer
  try {
    raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: height * (stride + 1) })
  } catch {
    return null
  }
  if (raw.length < height * (stride + 1)) return null
  const out = new Uint8Array(width * height * 4)
  let prev = new Uint8Array(stride)
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)]
    const row = Uint8Array.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)))
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? row[x - channels] : 0
      const b = prev[x]
      const c = x >= channels ? prev[x - channels] : 0
      const p = a + b - c
      const pa = Math.abs(p - a)
      const pb = Math.abs(p - b)
      const pc = Math.abs(p - c)
      const add = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : f === 4 ? (pa <= pb && pa <= pc ? a : pb <= pc ? b : c) : -1
      if (add < 0) return null
      row[x] = (row[x] + add) & 255
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4
      const i = x * channels
      if (type === 0) out.set([row[i], row[i], row[i], 255], o)
      else if (type === 2) out.set([row[i], row[i + 1], row[i + 2], 255], o)
      else if (type === 4) out.set([row[i], row[i], row[i], row[i + 1]], o)
      else if (type === 6) out.set([row[i], row[i + 1], row[i + 2], row[i + 3]], o)
      else {
        const k = row[i]
        const pl = plte as Buffer
        if (k * 3 + 2 >= pl.length) return null
        out.set([pl[k * 3], pl[k * 3 + 1], pl[k * 3 + 2], trns && k < trns.length ? trns[k] : 255], o)
      }
    }
    prev = row
  }
  return { width, height, rgba: out }
}

// ---- Colour ----
// Hue (degrees), saturation and value of an sRGB colour (0..1 a channel): voxel.rs hsv.
export function hsv(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  let h = 0
  if (d > 1e-9) {
    if (max === r) h = 60 * ((((g - b) / d) % 6) + 6) % 360
    else if (max === g) h = 60 * ((b - r) / d + 2)
    else h = 60 * ((r - g) / d + 4)
  }
  return [h, max <= 1e-9 ? 0 : d / max, max]
}
const lin = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
// CIE Lab (D65) of an sRGB colour (0..1 a channel).
export function lab(r: number, g: number, b: number): [number, number, number] {
  const R = lin(r)
  const G = lin(g)
  const B = lin(b)
  const f = (t: number): number => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116)
  const x = f((0.4124564 * R + 0.3575761 * G + 0.1804375 * B) / 0.95047)
  const y = f(0.2126729 * R + 0.7151522 * G + 0.072175 * B)
  const z = f((0.0193339 * R + 0.119192 * G + 0.9503041 * B) / 1.08883)
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)]
}
const hexRgb = (s: unknown): [number, number, number] | null => {
  if (typeof s !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(s)) return null
  return [parseInt(s.slice(1, 3), 16) / 255, parseInt(s.slice(3, 5), 16) / 255, parseInt(s.slice(5, 7), 16) / 255]
}

// ---- The standard, read from the blocks' home ----
export interface VoxelStandard {
  satMax: number // P4_body_saturation_max
  valueMax: number // P4_body_value_max
  strongSat: number // P5_bright_and_strong.saturation_over
  strongValue: number // P5_bright_and_strong.value_over
  colours: { id: string; lab: [number, number, number]; glow: boolean }[]
  // The SHA-256 of the two files, so a verdict names the standard it was made against.
  standard_sha256: string
  palette_sha256: string
}
type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

export function readVoxelStandard(home: string | null): { ok: true; std: VoxelStandard } | { ok: false; why: string } {
  if (typeof home !== 'string' || home === '') return { ok: false, why: 'the blocks’ home isn’t known, so the Voxel palette can’t be read' }
  let sText: Buffer
  let pText: Buffer
  try {
    sText = fs.readFileSync(path.join(home, ...VOXEL_STANDARD_FILE.split('/')))
    pText = fs.readFileSync(path.join(home, ...VOXEL_PALETTE_FILE.split('/')))
  } catch {
    return { ok: false, why: `the Voxel standard (${VOXEL_STANDARD_FILE} and ${VOXEL_PALETTE_FILE}) isn’t in the blocks’ home, so the picture can’t be checked against the Satoshi’s Deep palette` }
  }
  let s: unknown
  let p: unknown
  try {
    s = JSON.parse(sText.toString('utf8'))
    p = JSON.parse(pText.toString('utf8'))
  } catch {
    return { ok: false, why: 'the Voxel standard or palette in the blocks’ home can’t be read (not JSON)' }
  }
  const pal = isObj(s) && isObj(s.palette) ? s.palette : null
  const field = (key: string, f: string): number | null => (pal && isObj(pal[key]) ? num((pal[key] as Obj)[f]) : null)
  const satMax = field('P4_body_saturation_max', 'value')
  const valueMax = field('P4_body_value_max', 'value')
  const strongSat = field('P5_bright_and_strong', 'saturation_over')
  const strongValue = field('P5_bright_and_strong', 'value_over')
  const style = isObj(s) && isObj(s.voxel_style) ? s.voxel_style.style_id : null
  if (satMax === null || valueMax === null || strongSat === null || strongValue === null || style !== VOXEL_STYLE_ID) return { ok: false, why: `the Voxel standard in the blocks’ home lacks its palette bands (P4, P5) for ${VOXEL_STYLE_ID}` }
  if (!isObj(p) || p.format !== PALETTE_FORMAT || p.style !== VOXEL_STYLE_ID || !Array.isArray(p.blocks) || p.blocks.length === 0) return { ok: false, why: `the Voxel palette in the blocks’ home is not ${VOXEL_STYLE_ID}’s block table` }
  const colours: VoxelStandard['colours'] = []
  for (const b of p.blocks) {
    if (!isObj(b) || typeof b.id !== 'string' || !Array.isArray(b.ramp) || b.ramp.length !== 4) return { ok: false, why: 'the Voxel palette in the blocks’ home has a ramp that isn’t four colours' }
    const glow = (num(b.glow) ?? 0) > 0
    for (const c of b.ramp) {
      const rgb = hexRgb(c)
      if (rgb === null) return { ok: false, why: `the Voxel palette in the blocks’ home has a colour that isn’t #rrggbb (${String(b.id).slice(0, 40)})` }
      colours.push({ id: b.id, lab: lab(...rgb), glow })
    }
  }
  const sha = (x: Buffer): string => crypto.createHash('sha256').update(x).digest('hex')
  return { ok: true, std: { satMax, valueMax, strongSat, strongValue, colours, standard_sha256: sha(sText), palette_sha256: sha(pText) } }
}

// ---- The verdict on one picture ----
export interface PaletteMeasures {
  cells: number
  on_palette: number // share 0..1
  off_rules: number // share 0..1
  glowing: number // share 0..1 near a glowing ramp (excepted from P4 and P5)
}
export type PaletteVerdict = { ok: true; measures: PaletteMeasures } | { ok: false; why: string; measures: PaletteMeasures | null }
const pct = (x: number): string => `${Math.round(x * 100)}%`

export function checkVoxelPalette(picture: Buffer, std: VoxelStandard): PaletteVerdict {
  const img = decodePng(picture)
  if (img === null) return { ok: false, why: 'it can’t be read as a PNG picture, so its colours can’t be checked against the Voxel palette', measures: null }
  const { width, height, rgba } = img
  const cell = Math.max(1, Math.ceil(Math.max(width, height) / GRID))
  let cells = 0
  let on = 0
  let off = 0
  let glowing = 0
  for (let y0 = 0; y0 < height; y0 += cell) {
    for (let x0 = 0; x0 < width; x0 += cell) {
      let r = 0
      let g = 0
      let b = 0
      let n = 0
      for (let y = y0; y < Math.min(height, y0 + cell); y++) {
        for (let x = x0; x < Math.min(width, x0 + cell); x++) {
          const o = (y * width + x) * 4
          if (rgba[o + 3] < 128) continue // a see-through background is not the picture
          r += rgba[o]
          g += rgba[o + 1]
          b += rgba[o + 2]
          n++
        }
      }
      if (n === 0) continue
      const R = r / n / 255
      const G = g / n / 255
      const B = b / n / 255
      cells++
      const L = lab(R, G, B)
      let best = Infinity
      let glow = false
      for (const c of std.colours) {
        const d = (L[0] - c.lab[0]) ** 2 + (L[1] - c.lab[1]) ** 2 + (L[2] - c.lab[2]) ** 2
        if (d < best) {
          best = d
          glow = c.glow
        }
      }
      const near = Math.sqrt(best) <= NEAR_DE
      if (near) on++
      if (near && glow) {
        glowing++
        continue
      }
      const [, s, v] = hsv(R, G, B)
      if (s > std.satMax + 1e-9 || v > std.valueMax + 1e-9 || (s > std.strongSat && v > std.strongValue)) off++
    }
  }
  const measures: PaletteMeasures = cells === 0 ? { cells: 0, on_palette: 0, off_rules: 0, glowing: 0 } : { cells, on_palette: on / cells, off_rules: off / cells, glowing: glowing / cells }
  if (cells === 0) return { ok: false, why: 'it has nothing to see (every part of it is see-through)', measures }
  const misses: string[] = []
  if (measures.on_palette < MIN_ON_PALETTE) misses.push(`only ${pct(measures.on_palette)} of it is in the Satoshi’s Deep palette (at least ${pct(MIN_ON_PALETTE)} must be)`)
  if (measures.off_rules > MAX_OFF_RULES) misses.push(`${pct(measures.off_rules)} of it is brighter or more strongly coloured than the palette allows for anything that doesn’t glow (at most ${pct(MAX_OFF_RULES)})`)
  return misses.length === 0 ? { ok: true, measures } : { ok: false, why: misses.join(', and '), measures }
}

// What makeReference.ts and the owner's Make new reference ask of a picture before it is locked: for a Voxel block, the
// check against its home's standard; for any other style, nothing. `final`: trying again can't help (the standard can't be
// read), so no remake is made.
// What a lock records of the check it passed (the safety review's S3, 10 Dec 2026): which standard and palette (their
// files' SHA-256 as read) and the measures, so a later look can tell what the picture was held to.
export interface PaletteCheck {
  standard_sha256: string
  palette_sha256: string
  on_palette: number // 0..1, three decimals
  off_rules: number
}
export type GuardAnswer = { ok: true; note?: string; check?: PaletteCheck } | { ok: false; why: string; final: boolean }
export function voxelGuard(home: string | null, block: string, picture: Buffer): GuardAnswer {
  if (!isVoxelBlock(block)) return { ok: true }
  const s = readVoxelStandard(home)
  if (!s.ok) return { ok: false, why: s.why, final: true }
  const v = checkVoxelPalette(picture, s.std)
  const r3 = (x: number): number => Math.round(x * 1000) / 1000
  if (v.ok) return { ok: true, note: `on the Voxel palette ${pct(v.measures.on_palette)}, off its rules ${pct(v.measures.off_rules)}`, check: { standard_sha256: s.std.standard_sha256, palette_sha256: s.std.palette_sha256, on_palette: r3(v.measures.on_palette), off_rules: r3(v.measures.off_rules) } }
  return { ok: false, why: v.why, final: v.measures === null }
}
