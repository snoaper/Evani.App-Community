// Our own animated GIF encoder and decoder for the Motion tab's GIF export
// (src/renderer/src/motion/). Each frame gets its own 256-colour palette from a median cut over
// every pixel of that frame (a local colour table), our own LZW, GIF89a with the NETSCAPE2.0 loop.
// Same frames in, same bytes out: nothing random, ties broken by position. decodeGif reads GIFs
// back (ours and the usual kinds) for tests and frame comparisons. Pure: no DOM, no Electron.
// tests/motionGif.test.mjs.

// Frame delays in centiseconds. GIF delays are whole hundredths, so each delay is the rounded
// cumulative time minus the one before: the total stays frames / fps to the hundredth. Browsers
// stretch delays under 2 cs to 10 cs, so keep GIF exports at 50 fps or less.
export function gifDelays(frames: number, fps: number): number[] {
  const out: number[] = []
  const f = fps > 0 ? fps : 30
  for (let i = 0; i < frames; i++) out.push(Math.round(((i + 1) * 100) / f) - Math.round((i * 100) / f))
  return out
}

// ---- palette: median cut over an 18-bit colour histogram (6 bits per channel)

const BINS = 1 << 18
const MAX_COLOURS = 256

class Quantizer {
  private count = new Uint32Array(BINS)
  private sumR = new Float64Array(BINS)
  private sumG = new Float64Array(BINS)
  private sumB = new Float64Array(BINS)
  // Palette index for every bin of the current frame.
  readonly map = new Uint8Array(BINS)
  private used = new Int32Array(BINS)
  private keys = new Uint32Array(BINS)
  private bins: Uint32Array = new Uint32Array(0)

  // Fills `out` with one palette index per pixel; returns the palette (r, g, b per entry).
  quantize(rgba: Uint8ClampedArray | Uint8Array, out: Uint8Array): Uint8Array {
    const n = out.length
    if (this.bins.length < n) this.bins = new Uint32Array(n)
    const bins = this.bins
    const { count, sumR, sumG, sumB, used } = this
    let nUsed = 0
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2]
      const bin = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2)
      bins[i] = bin
      if (count[bin]++ === 0) used[nUsed++] = bin
      sumR[bin] += r
      sumG[bin] += g
      sumB[bin] += b
    }
    const palette = this.cut(nUsed)
    const map = this.map
    for (let i = 0; i < n; i++) out[i] = map[bins[i]]
    for (let i = 0; i < nUsed; i++) {
      const bin = used[i]
      count[bin] = 0
      sumR[bin] = 0
      sumG[bin] = 0
      sumB[bin] = 0
    }
    return palette
  }

  private cut(nUsed: number): Uint8Array {
    const { used, count, keys } = this
    // A box is a range of `used`, with its pixel count and channel extents (in 6-bit steps).
    interface Box { lo: number; hi: number; pixels: number; ext: number[] }
    const measure = (lo: number, hi: number): Box => {
      let r0 = 63, g0 = 63, b0 = 63, r1 = 0, g1 = 0, b1 = 0
      let pixels = 0
      for (let i = lo; i < hi; i++) {
        const bin = used[i]
        const r = bin >> 12, g = (bin >> 6) & 63, b = bin & 63
        if (r < r0) r0 = r
        if (r > r1) r1 = r
        if (g < g0) g0 = g
        if (g > g1) g1 = g
        if (b < b0) b0 = b
        if (b > b1) b1 = b
        pixels += count[bin]
      }
      return { lo, hi, pixels, ext: [r1 - r0, g1 - g0, b1 - b0] }
    }
    const boxes: Box[] = [measure(0, nUsed)]
    while (boxes.length < MAX_COLOURS) {
      // Split the box with the most error to win back: pixels x (longest side)^2.
      let best = -1, bestScore = 0
      for (let i = 0; i < boxes.length; i++) {
        const b = boxes[i]
        if (b.hi - b.lo < 2) continue
        const e = Math.max(b.ext[0], b.ext[1], b.ext[2])
        const score = b.pixels * e * e
        if (score > bestScore) { bestScore = score; best = i }
      }
      if (best < 0) break
      const b = boxes[best]
      const ch = b.ext[0] >= b.ext[1] && b.ext[0] >= b.ext[2] ? 0 : b.ext[1] >= b.ext[2] ? 1 : 2
      const shift = ch === 0 ? 12 : ch === 1 ? 6 : 0
      for (let i = b.lo; i < b.hi; i++) keys[i] = (((used[i] >> shift) & 63) << 18) | used[i]
      const part = keys.subarray(b.lo, b.hi)
      part.sort()
      for (let i = b.lo; i < b.hi; i++) used[i] = keys[i] & (BINS - 1)
      // Split at the pixel-weighted median, never leaving a side empty.
      let acc = 0, at = b.lo + 1
      const half = b.pixels / 2
      for (let i = b.lo; i < b.hi - 1; i++) {
        acc += count[used[i]]
        at = i + 1
        if (acc >= half) break
      }
      boxes.splice(best, 1, measure(b.lo, at), measure(at, b.hi))
    }
    const palette = new Uint8Array(boxes.length * 3)
    boxes.forEach((b, idx) => {
      let r = 0, g = 0, bl = 0
      for (let i = b.lo; i < b.hi; i++) {
        const bin = used[i]
        r += this.sumR[bin]
        g += this.sumG[bin]
        bl += this.sumB[bin]
        this.map[bin] = idx
      }
      palette[idx * 3] = Math.round(r / b.pixels)
      palette[idx * 3 + 1] = Math.round(g / b.pixels)
      palette[idx * 3 + 2] = Math.round(bl / b.pixels)
    })
    return palette.length ? palette : new Uint8Array(3)
  }
}

// ---- LZW (GIF variant: variable code width up to 12 bits, clear code when the table is full)

class ByteOut {
  buf = new Uint8Array(1 << 16)
  n = 0
  push(b: number): void {
    if (this.n === this.buf.length) {
      const next = new Uint8Array(this.buf.length * 2)
      next.set(this.buf)
      this.buf = next
    }
    this.buf[this.n++] = b
  }
  bytes(src: Uint8Array): void {
    for (let i = 0; i < src.length; i++) this.push(src[i])
  }
}

class Lzw {
  // Next code for (prefix code, colour index) is at prefix * 256 + index, stored as code + 1.
  private table = new Uint16Array(4096 * 256)
  private set = new Int32Array(4096)

  encode(idx: Uint8Array, minCode: number, out: ByteOut): void {
    const clear = 1 << minCode
    const eoi = clear + 1
    const table = this.table
    const set = this.set
    let nSet = 0
    let next = clear + 2 // the encoder's next free code
    let avail = clear + 2 // the decoder's, one step behind
    let first = true
    // Bits go out into 255-byte sub-blocks.
    const block = new Uint8Array(255)
    let bn = 0
    let acc = 0
    let accBits = 0
    const flushByte = (b: number): void => {
      block[bn++] = b
      if (bn === 255) {
        out.push(255)
        out.bytes(block)
        bn = 0
      }
    }
    const emit = (code: number): void => {
      const width = avail >= 4096 ? 12 : 32 - Math.clz32(avail)
      acc |= code << accBits
      accBits += width
      while (accBits >= 8) {
        flushByte(acc & 0xff)
        acc >>>= 8
        accBits -= 8
      }
      if (code === clear) {
        avail = clear + 2
        first = true
      } else if (first) first = false
      else if (avail < 4096) avail++
    }
    const reset = (): void => {
      for (let i = 0; i < nSet; i++) table[set[i]] = 0
      nSet = 0
      next = clear + 2
    }
    out.push(minCode)
    emit(clear)
    let prefix = idx[0]
    for (let i = 1; i < idx.length; i++) {
      const k = idx[i]
      const key = prefix * 256 + k
      const hit = table[key]
      if (hit) {
        prefix = hit - 1
        continue
      }
      emit(prefix)
      if (next < 4096) {
        table[key] = next + 1
        set[nSet++] = key
        next++
      } else {
        emit(clear)
        reset()
      }
      prefix = k
    }
    emit(prefix)
    emit(eoi)
    if (accBits > 0) flushByte(acc & 0xff)
    if (bn > 0) {
      out.push(bn)
      out.bytes(block.subarray(0, bn))
    }
    out.push(0)
    reset()
  }
}

export interface GifEncoder { addFrame(rgba: Uint8ClampedArray | Uint8Array, delayCs: number): void; finish(): Uint8Array }
export interface GifFrameEncoder { encode(rgba: Uint8ClampedArray | Uint8Array, delayCs: number): Uint8Array }

const gifSide = (v: number): number => Math.max(1, Math.min(65535, Math.round(v)))

// The start of a GIF: header, screen, the loop. Every frame after it stands alone (its own
// palette), so frames made by different encoders, even at the same time, join into one GIF.
export function gifHead(o: { width: number; height: number; loop?: number /* 0 = forever */ }): Uint8Array {
  const out = new ByteOut()
  const u16 = (v: number): void => { out.push(v & 0xff); out.push((v >> 8) & 0xff) }
  for (const c of 'GIF89a') out.push(c.charCodeAt(0))
  u16(gifSide(o.width))
  u16(gifSide(o.height))
  out.push(0x70) // no global colour table, 8-bit colour resolution
  out.push(0)
  out.push(0)
  if (o.loop !== undefined && o.loop >= 0) {
    out.push(0x21); out.push(0xff); out.push(11)
    for (const c of 'NETSCAPE2.0') out.push(c.charCodeAt(0))
    out.push(3); out.push(1); u16(Math.min(65535, Math.round(o.loop))); out.push(0)
  }
  return out.buf.slice(0, out.n)
}

export const GIF_TRAILER = 0x3b

// One frame's bytes (graphic control, image descriptor, its palette, LZW data).
export function createGifFrameEncoder(o: { width: number; height: number }): GifFrameEncoder {
  const width = gifSide(o.width)
  const height = gifSide(o.height)
  const q = new Quantizer()
  const lzw = new Lzw()
  const idx = new Uint8Array(width * height)
  return {
    encode(rgba, delayCs) {
      if (rgba.length < width * height * 4) throw new Error(`A GIF frame needs ${width} x ${height} pixels.`)
      const out = new ByteOut()
      const u16 = (v: number): void => { out.push(v & 0xff); out.push((v >> 8) & 0xff) }
      const palette = q.quantize(rgba, idx)
      const colours = palette.length / 3
      let bits = 1
      while (1 << bits < colours) bits++
      // Graphic control: keep the frame when the next one is drawn (disposal 1), no transparency.
      out.push(0x21); out.push(0xf9); out.push(4); out.push(0x04)
      u16(Math.max(0, Math.min(65535, Math.round(delayCs))))
      out.push(0); out.push(0)
      out.push(0x2c)
      u16(0); u16(0); u16(width); u16(height)
      out.push(0x80 | (bits - 1))
      for (let i = 0; i < 1 << bits; i++) {
        const j = i < colours ? i * 3 : 0
        out.push(i < colours ? palette[j] : 0)
        out.push(i < colours ? palette[j + 1] : 0)
        out.push(i < colours ? palette[j + 2] : 0)
      }
      lzw.encode(idx, Math.max(2, bits), out)
      return out.buf.slice(0, out.n)
    },
  }
}

// A whole GIF from its head and its frames in order.
export function joinGif(head: Uint8Array, frames: readonly Uint8Array[]): Uint8Array {
  let n = head.length + 1
  for (const f of frames) n += f.length
  const out = new Uint8Array(n)
  out.set(head, 0)
  let at = head.length
  for (const f of frames) {
    out.set(f, at)
    at += f.length
  }
  out[at] = GIF_TRAILER
  return out
}

export function createGifEncoder(o: { width: number; height: number; loop?: number /* 0 = forever */ }): GifEncoder {
  const head = gifHead(o)
  const frame = createGifFrameEncoder(o)
  const frames: Uint8Array[] = []
  let finished = false
  return {
    addFrame(rgba, delayCs) {
      if (finished) throw new Error('This GIF is already finished.')
      frames.push(frame.encode(rgba, delayCs))
    },
    finish() {
      finished = true
      return joinGif(head, frames)
    },
  }
}

// ---- decoder

export interface GifFrame { rgba: Uint8ClampedArray; delayCs: number }
export interface DecodedGif { width: number; height: number; loop: number | null; frames: GifFrame[] }

export function decodeGif(bytes: Uint8Array): DecodedGif {
  const b = bytes
  const sig = String.fromCharCode(...b.subarray(0, 6))
  if (sig !== 'GIF89a' && sig !== 'GIF87a') throw new Error('Not a GIF file')
  let at = 6
  const u16 = (): number => { const v = b[at] | (b[at + 1] << 8); at += 2; return v }
  const width = u16()
  const height = u16()
  const flags = b[at++]
  at += 2 // background colour index, aspect ratio
  let gct: Uint8Array | null = null
  if (flags & 0x80) {
    const n = 3 * (1 << ((flags & 7) + 1))
    gct = b.subarray(at, at + n)
    at += n
  }
  const canvas = new Uint8ClampedArray(width * height * 4)
  const frames: GifFrame[] = []
  let loop: number | null = null
  let delay = 0, disposal = 0, transparent = -1
  let prevDisposal = 0
  let prevRect = [0, 0, 0, 0]
  let saved: Uint8ClampedArray | null = null
  const readBlocks = (): Uint8Array => {
    const parts: Uint8Array[] = []
    let total = 0
    while (at < b.length) {
      const n = b[at++]
      if (!n) break
      parts.push(b.subarray(at, at + n))
      total += n
      at += n
    }
    const outB = new Uint8Array(total)
    let o = 0
    for (const p of parts) { outB.set(p, o); o += p.length }
    return outB
  }
  while (at < b.length) {
    const kind = b[at++]
    if (kind === 0x3b) break
    if (kind === 0x21) {
      const label = b[at++]
      const data = readBlocks()
      if (label === 0xf9 && data.length >= 4) {
        disposal = (data[0] >> 2) & 7
        delay = data[1] | (data[2] << 8)
        transparent = data[0] & 1 ? data[3] : -1
      } else if (label === 0xff && data.length >= 14 && String.fromCharCode(...data.subarray(0, 11)) === 'NETSCAPE2.0' && data[11] === 1) {
        loop = data[12] | (data[13] << 8)
      }
      continue
    }
    if (kind !== 0x2c) throw new Error(`Bad GIF block 0x${kind.toString(16)} at ${at - 1}`)
    // Undo the previous frame as its disposal asks before drawing this one.
    if (prevDisposal === 2) {
      const [x0, y0, w0, h0] = prevRect
      for (let y = y0; y < Math.min(height, y0 + h0); y++) canvas.fill(0, (y * width + x0) * 4, (y * width + Math.min(width, x0 + w0)) * 4)
    } else if (prevDisposal === 3 && saved) canvas.set(saved)
    const x = u16(), y = u16(), fw = u16(), fh = u16()
    const f = b[at++]
    let table = gct
    if (f & 0x80) {
      const n = 3 * (1 << ((f & 7) + 1))
      table = b.subarray(at, at + n)
      at += n
    }
    const interlaced = !!(f & 0x40)
    const minCode = b[at++]
    const data = readBlocks()
    const pixels = lzwDecode(data, minCode, fw * fh)
    if (disposal === 3) saved = canvas.slice()
    const rows: number[] = []
    if (interlaced) {
      for (const [start, step] of [[0, 8], [4, 8], [2, 4], [1, 2]]) for (let r = start; r < fh; r += step) rows.push(r)
    } else for (let r = 0; r < fh; r++) rows.push(r)
    for (let r = 0; r < fh; r++) {
      const cy = y + rows[r]
      if (cy >= height) continue
      for (let c = 0; c < fw; c++) {
        const cx = x + c
        if (cx >= width) continue
        const ci = pixels[r * fw + c]
        if (ci === transparent || !table || ci * 3 + 2 >= table.length) continue
        const p = (cy * width + cx) * 4
        canvas[p] = table[ci * 3]
        canvas[p + 1] = table[ci * 3 + 1]
        canvas[p + 2] = table[ci * 3 + 2]
        canvas[p + 3] = 255
      }
    }
    frames.push({ rgba: canvas.slice(), delayCs: delay })
    prevDisposal = disposal
    prevRect = [x, y, fw, fh]
    delay = 0
    disposal = 0
    transparent = -1
  }
  return { width, height, loop, frames }
}

function lzwDecode(data: Uint8Array, minCode: number, n: number): Uint8Array {
  const out = new Uint8Array(n)
  const clear = 1 << minCode
  const eoi = clear + 1
  const prefix = new Int16Array(4096)
  const suffix = new Uint8Array(4096)
  const firstOf = new Uint8Array(4096)
  const stack = new Uint8Array(4097)
  for (let i = 0; i < clear; i++) { prefix[i] = -1; suffix[i] = i; firstOf[i] = i }
  let width = minCode + 1
  let avail = clear + 2
  let old = -1
  let acc = 0, accBits = 0, pos = 0, o = 0
  while (o < n) {
    while (accBits < width && pos < data.length) {
      acc |= data[pos++] << accBits
      accBits += 8
    }
    if (accBits < width) break
    const code = acc & ((1 << width) - 1)
    acc >>>= width
    accBits -= width
    if (code === clear) {
      width = minCode + 1
      avail = clear + 2
      old = -1
      continue
    }
    if (code === eoi) break
    if (old < 0) {
      if (code >= clear) break
      out[o++] = code
      old = code
      continue
    }
    let c = code
    let sp = 0
    if (code >= avail) {
      // The code just being defined: old string plus its own first colour.
      stack[sp++] = firstOf[old]
      c = old
    }
    while (c >= clear) {
      stack[sp++] = suffix[c]
      c = prefix[c]
    }
    stack[sp++] = c
    const head = c
    while (sp > 0 && o < n) out[o++] = stack[--sp]
    if (avail < 4096) {
      prefix[avail] = old
      suffix[avail] = head
      firstOf[avail] = firstOf[old]
      avail++
      if (avail === 1 << width && width < 12) width++
    }
    old = code
  }
  return out
}
