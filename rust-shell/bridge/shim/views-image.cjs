// Electron's NativeImage for web views' captures (capturePage), in plain
// JavaScript: PNG in (8-bit, any colour type, not interlaced), RGBA in
// memory, then resize (box filter down, bilinear up), crop, PNG and baseline
// JPEG out, data URLs. Owner: the web views worker (views.cjs). native.cjs's
// nativeImage module is a different owner's; this is only what capturePage
// returns.

'use strict'
const zlib = require('node:zlib')

// ---- PNG ----

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

/** PNG bytes -> {width, height, data: RGBA Buffer}, or null. */
function decodePng(bytes) {
  const b = Buffer.from(bytes.buffer ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : bytes)
  if (b.length < 8 || !b.subarray(0, 8).equals(PNG_SIG)) return null
  let pos = 8
  let w = 0
  let h = 0
  let depth = 0
  let type = 0
  let interlace = 0
  let palette = null
  let trns = null
  const idat = []
  while (pos + 8 <= b.length) {
    const len = b.readUInt32BE(pos)
    const kind = b.toString('latin1', pos + 4, pos + 8)
    const data = b.subarray(pos + 8, pos + 8 + len)
    pos += 12 + len
    if (kind === 'IHDR') {
      w = data.readUInt32BE(0)
      h = data.readUInt32BE(4)
      depth = data[8]
      type = data[9]
      interlace = data[12]
    } else if (kind === 'PLTE') palette = data
    else if (kind === 'tRNS') trns = data
    else if (kind === 'IDAT') idat.push(data)
    else if (kind === 'IEND') break
  }
  if (!w || !h || depth !== 8 || interlace !== 0) return null
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type]
  if (!channels) return null
  let raw
  try {
    raw = zlib.inflateSync(Buffer.concat(idat))
  } catch {
    return null
  }
  const stride = w * channels
  if (raw.length < h * (stride + 1)) return null
  const px = Buffer.alloc(h * stride)
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)]
    const src = y * (stride + 1) + 1
    const dst = y * stride
    const up = dst - stride
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? px[dst + x - channels] : 0
      const u = y > 0 ? px[up + x] : 0
      const c = x >= channels && y > 0 ? px[up + x - channels] : 0
      let v = raw[src + x]
      if (f === 1) v += a
      else if (f === 2) v += u
      else if (f === 3) v += (a + u) >> 1
      else if (f === 4) {
        const p = a + u - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - u)
        const pc = Math.abs(p - c)
        v += pa <= pb && pa <= pc ? a : pb <= pc ? u : c
      }
      px[dst + x] = v & 0xff
    }
  }
  const out = Buffer.alloc(w * h * 4)
  for (let i = 0, j = 0; i < w * h; i++, j += channels) {
    const o = i * 4
    if (type === 6) {
      out[o] = px[j]
      out[o + 1] = px[j + 1]
      out[o + 2] = px[j + 2]
      out[o + 3] = px[j + 3]
    } else if (type === 2) {
      out[o] = px[j]
      out[o + 1] = px[j + 1]
      out[o + 2] = px[j + 2]
      out[o + 3] = 255
    } else if (type === 0) {
      out[o] = out[o + 1] = out[o + 2] = px[j]
      out[o + 3] = 255
    } else if (type === 4) {
      out[o] = out[o + 1] = out[o + 2] = px[j]
      out[o + 3] = px[j + 1]
    } else {
      const k = px[j]
      if (!palette || k * 3 + 2 >= palette.length) return null
      out[o] = palette[k * 3]
      out[o + 1] = palette[k * 3 + 1]
      out[o + 2] = palette[k * 3 + 2]
      out[o + 3] = trns && k < trns.length ? trns[k] : 255
    }
  }
  return { width: w, height: h, data: out }
}

function chunk(kind, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const kd = Buffer.concat([Buffer.from(kind, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(kd))
  return Buffer.concat([len, kd, crc])
}

/** RGBA -> PNG bytes (colour type 6, filter: none/sub/up chosen per row). */
function encodePng({ width, height, data }) {
  const stride = width * 4
  const raw = Buffer.alloc(height * (stride + 1))
  for (let y = 0; y < height; y++) {
    const row = data.subarray(y * stride, y * stride + stride)
    // Up filter for rows after the first: screenshots compress much better.
    const o = y * (stride + 1)
    if (y === 0) {
      raw[o] = 1
      for (let x = 0; x < stride; x++) raw[o + 1 + x] = (row[x] - (x >= 4 ? row[x - 4] : 0)) & 0xff
    } else {
      raw[o] = 2
      const prev = data.subarray((y - 1) * stride, y * stride)
      for (let x = 0; x < stride; x++) raw[o + 1 + x] = (row[x] - prev[x]) & 0xff
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([PNG_SIG, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))])
}

// ---- Resize and crop ----

function resizeRgba(src, w, h) {
  const { width: sw, height: sh, data: s } = src
  const out = Buffer.alloc(w * h * 4)
  if (w <= sw && h <= sh) {
    // Box filter: each output pixel is the average of the source pixels it covers.
    const fx = sw / w
    const fy = sh / h
    for (let y = 0; y < h; y++) {
      const y0 = Math.floor(y * fy)
      const y1 = Math.max(y0 + 1, Math.min(sh, Math.floor((y + 1) * fy)))
      for (let x = 0; x < w; x++) {
        const x0 = Math.floor(x * fx)
        const x1 = Math.max(x0 + 1, Math.min(sw, Math.floor((x + 1) * fx)))
        let r = 0
        let g = 0
        let b = 0
        let a = 0
        const n = (y1 - y0) * (x1 - x0)
        for (let yy = y0; yy < y1; yy++) {
          let i = (yy * sw + x0) * 4
          for (let xx = x0; xx < x1; xx++, i += 4) {
            r += s[i]
            g += s[i + 1]
            b += s[i + 2]
            a += s[i + 3]
          }
        }
        const o = (y * w + x) * 4
        out[o] = Math.round(r / n)
        out[o + 1] = Math.round(g / n)
        out[o + 2] = Math.round(b / n)
        out[o + 3] = Math.round(a / n)
      }
    }
    return { width: w, height: h, data: out }
  }
  // Bilinear (bigger in at least one direction).
  for (let y = 0; y < h; y++) {
    const sy = Math.min(sh - 1, Math.max(0, ((y + 0.5) * sh) / h - 0.5))
    const y0 = Math.floor(sy)
    const y1 = Math.min(sh - 1, y0 + 1)
    const ty = sy - y0
    for (let x = 0; x < w; x++) {
      const sx = Math.min(sw - 1, Math.max(0, ((x + 0.5) * sw) / w - 0.5))
      const x0 = Math.floor(sx)
      const x1 = Math.min(sw - 1, x0 + 1)
      const tx = sx - x0
      const o = (y * w + x) * 4
      for (let c = 0; c < 4; c++) {
        const p00 = s[(y0 * sw + x0) * 4 + c]
        const p10 = s[(y0 * sw + x1) * 4 + c]
        const p01 = s[(y1 * sw + x0) * 4 + c]
        const p11 = s[(y1 * sw + x1) * 4 + c]
        out[o + c] = Math.round((p00 * (1 - tx) + p10 * tx) * (1 - ty) + (p01 * (1 - tx) + p11 * tx) * ty)
      }
    }
  }
  return { width: w, height: h, data: out }
}

function cropRgba(src, rect) {
  const x = Math.max(0, Math.min(src.width, Math.round(rect.x ?? 0)))
  const y = Math.max(0, Math.min(src.height, Math.round(rect.y ?? 0)))
  const w = Math.max(0, Math.min(src.width - x, Math.round(rect.width ?? 0)))
  const h = Math.max(0, Math.min(src.height - y, Math.round(rect.height ?? 0)))
  const out = Buffer.alloc(w * h * 4)
  for (let r = 0; r < h; r++) src.data.copy(out, r * w * 4, ((y + r) * src.width + x) * 4, ((y + r) * src.width + x + w) * 4)
  return { width: w, height: h, data: out }
}

// ---- Baseline JPEG (4:4:4, standard tables) ----

const ZIGZAG = [0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63]
const Q_LUMA = [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99]
const Q_CHROMA = [17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99]
const DC_LUMA_BITS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0]
const DC_CHROMA_BITS = [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0]
const DC_VALUES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
const AC_LUMA_BITS = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d]
const AC_LUMA_VALUES = [
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72,
  0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
  0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a,
  0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9,
  0xda, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa
]
const AC_CHROMA_BITS = [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77]
const AC_CHROMA_VALUES = [
  0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15, 0x62, 0x72, 0xd1,
  0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57,
  0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98,
  0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7,
  0xd8, 0xd9, 0xda, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa
]

/** Huffman codes from a table's bit counts: value -> [code, length]. */
function huffman(bits, values) {
  const out = new Map()
  let code = 0
  let k = 0
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < bits[len - 1]; i++) out.set(values[k++], [code++, len])
    code <<= 1
  }
  return out
}
const H = {
  dcL: huffman(DC_LUMA_BITS, DC_VALUES),
  dcC: huffman(DC_CHROMA_BITS, DC_VALUES),
  acL: huffman(AC_LUMA_BITS, AC_LUMA_VALUES),
  acC: huffman(AC_CHROMA_BITS, AC_CHROMA_VALUES)
}

function scaledTable(base, quality) {
  const q = Math.max(1, Math.min(100, Math.round(quality)))
  const s = q < 50 ? 5000 / q : 200 - q * 2
  return base.map((v) => Math.max(1, Math.min(255, Math.floor((v * s + 50) / 100))))
}

// The 8x8 DCT (separable, straightforward; the images here are small).
const COS = (() => {
  const t = new Float64Array(64)
  for (let x = 0; x < 8; x++) for (let u = 0; u < 8; u++) t[x * 8 + u] = Math.cos(((2 * x + 1) * u * Math.PI) / 16)
  return t
})()
function fdct(block, out) {
  const tmp = new Float64Array(64)
  for (let y = 0; y < 8; y++)
    for (let u = 0; u < 8; u++) {
      let s = 0
      for (let x = 0; x < 8; x++) s += block[y * 8 + x] * COS[x * 8 + u]
      tmp[y * 8 + u] = s * (u === 0 ? Math.SQRT1_2 : 1) * 0.5
    }
  for (let u = 0; u < 8; u++)
    for (let v = 0; v < 8; v++) {
      let s = 0
      for (let y = 0; y < 8; y++) s += tmp[y * 8 + u] * COS[y * 8 + v]
      out[v * 8 + u] = s * (v === 0 ? Math.SQRT1_2 : 1) * 0.5
    }
}

function encodeJpeg({ width, height, data }, quality = 90) {
  const qL = scaledTable(Q_LUMA, quality)
  const qC = scaledTable(Q_CHROMA, quality)
  const bytes = []
  const put = (...b) => bytes.push(...b)
  const put16 = (v) => put((v >> 8) & 0xff, v & 0xff)
  // Headers: SOI, APP0 (JFIF), DQT x2, SOF0, DHT x4, SOS.
  put(0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0)
  for (const [id, t] of [
    [0, qL],
    [1, qC]
  ]) {
    put(0xff, 0xdb, 0, 67, id)
    for (let i = 0; i < 64; i++) put(t[ZIGZAG[i]])
  }
  put(0xff, 0xc0, 0, 17, 8)
  put16(height)
  put16(width)
  put(3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1)
  for (const [cls, bits, values] of [
    [0x00, DC_LUMA_BITS, DC_VALUES],
    [0x10, AC_LUMA_BITS, AC_LUMA_VALUES],
    [0x01, DC_CHROMA_BITS, DC_VALUES],
    [0x11, AC_CHROMA_BITS, AC_CHROMA_VALUES]
  ]) {
    put(0xff, 0xc4)
    put16(3 + 16 + values.length)
    put(cls, ...bits, ...values)
  }
  put(0xff, 0xda, 0, 12, 3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0)

  // Entropy-coded data.
  let acc = 0
  let n = 0
  const writeBits = (code, len) => {
    for (let i = len - 1; i >= 0; i--) {
      acc = (acc << 1) | ((code >> i) & 1)
      if (++n === 8) {
        bytes.push(acc)
        if (acc === 0xff) bytes.push(0)
        acc = 0
        n = 0
      }
    }
  }
  const category = (v) => {
    let a = Math.abs(v)
    let c = 0
    while (a) {
      c++
      a >>= 1
    }
    return c
  }
  const bitsOf = (v, c) => (v < 0 ? v + (1 << c) - 1 : v)
  const block = new Float64Array(64)
  const coef = new Float64Array(64)
  const pred = [0, 0, 0]
  for (let by = 0; by < height; by += 8)
    for (let bx = 0; bx < width; bx += 8)
      for (let comp = 0; comp < 3; comp++) {
        for (let y = 0; y < 8; y++)
          for (let x = 0; x < 8; x++) {
            const px = Math.min(width - 1, bx + x)
            const py = Math.min(height - 1, by + y)
            const i = (py * width + px) * 4
            // Transparent pixels over white, as Chromium's encoder does.
            const a = data[i + 3] / 255
            const r = data[i] * a + 255 * (1 - a)
            const g = data[i + 1] * a + 255 * (1 - a)
            const b = data[i + 2] * a + 255 * (1 - a)
            const v = comp === 0 ? 0.299 * r + 0.587 * g + 0.114 * b : comp === 1 ? -0.168736 * r - 0.331264 * g + 0.5 * b + 128 : 0.5 * r - 0.418688 * g - 0.081312 * b + 128
            block[y * 8 + x] = v - 128
          }
        fdct(block, coef)
        const q = comp === 0 ? qL : qC
        const dcT = comp === 0 ? H.dcL : H.dcC
        const acT = comp === 0 ? H.acL : H.acC
        const z = new Int32Array(64)
        for (let i = 0; i < 64; i++) z[i] = Math.round(coef[ZIGZAG[i]] / q[ZIGZAG[i]])
        const diff = z[0] - pred[comp]
        pred[comp] = z[0]
        const dc = category(diff)
        const [dcCode, dcLen] = dcT.get(dc)
        writeBits(dcCode, dcLen)
        if (dc) writeBits(bitsOf(diff, dc), dc)
        let run = 0
        for (let i = 1; i < 64; i++) {
          if (z[i] === 0) {
            run++
            continue
          }
          while (run > 15) {
            const [c, l] = acT.get(0xf0)
            writeBits(c, l)
            run -= 16
          }
          const cat = category(z[i])
          const [c, l] = acT.get((run << 4) | cat)
          writeBits(c, l)
          writeBits(bitsOf(z[i], cat), cat)
          run = 0
        }
        if (run) {
          const [c, l] = acT.get(0x00)
          writeBits(c, l)
        }
      }
  if (n) writeBits((1 << (8 - n)) - 1, 8 - n)
  put(0xff, 0xd9)
  return Buffer.from(bytes)
}

// ---- NativeImage ----

class NativeImage {
  constructor(rgba) {
    this._img = rgba && rgba.width > 0 && rgba.height > 0 ? rgba : null
  }
  isEmpty() {
    return !this._img
  }
  getSize() {
    return this._img ? { width: this._img.width, height: this._img.height } : { width: 0, height: 0 }
  }
  getAspectRatio() {
    return this._img ? this._img.width / this._img.height : 1
  }
  getScaleFactors() {
    return [1]
  }
  toPNG() {
    return this._img ? encodePng(this._img) : Buffer.alloc(0)
  }
  toJPEG(quality = 90) {
    return this._img ? encodeJpeg(this._img, quality) : Buffer.alloc(0)
  }
  toBitmap() {
    // BGRA, as Electron's on Windows.
    if (!this._img) return Buffer.alloc(0)
    const d = Buffer.from(this._img.data)
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i]
      d[i] = d[i + 2]
      d[i + 2] = r
    }
    return d
  }
  getBitmap() {
    return this.toBitmap()
  }
  toDataURL() {
    return this._img ? `data:image/png;base64,${this.toPNG().toString('base64')}` : 'data:image/png;base64,'
  }
  resize(opts = {}) {
    if (!this._img) return new NativeImage(null)
    const { width: w0, height: h0 } = this._img
    let w = opts.width
    let h = opts.height
    if (w && !h) h = Math.round((h0 * w) / w0)
    else if (h && !w) w = Math.round((w0 * h) / h0)
    w = Math.max(1, Math.round(w ?? w0))
    h = Math.max(1, Math.round(h ?? h0))
    if (w === w0 && h === h0) return new NativeImage(this._img)
    return new NativeImage(resizeRgba(this._img, w, h))
  }
  crop(rect) {
    return this._img ? new NativeImage(cropRgba(this._img, rect ?? {})) : new NativeImage(null)
  }
  isTemplateImage() {
    return false
  }
  setTemplateImage() {}
  addRepresentation() {}
}

function fromPng(bytes) {
  return new NativeImage(bytes && bytes.length ? decodePng(bytes) : null)
}

module.exports = { NativeImage, fromPng, decodePng, encodePng, encodeJpeg, empty: () => new NativeImage(null) }
