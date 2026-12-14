// A stand-in for Electron's `nativeImage`, in plain Node.js, with no packages
// (only node:zlib and node:fs). Evani.App's Rust shell uses it for the code that
// was written against Electron: tray and taskbar icons, small coloured dots,
// screenshots and photos. Everything is synchronous, like Electron.
//
// What it reads:
//   PNG   all colour types, bit depths 1/2/4/8/16, tRNS, all filters, Adam7.
//   JPEG  baseline, extended sequential (8-bit) and progressive Huffman, grey
//         and YCbCr, any sampling factors, restart markers. Not supported
//         (gives an empty image): 4-component CMYK/YCCK, arithmetic coding,
//         12-bit samples and lossless JPEG. They are rare, and Electron's own
//         decoder does not read most of them either.
//   ICO   PNG and BMP entries (1/4/8/24/32-bit, with the AND mask).
//   BMP   uncompressed 1/4/8/16/24/32-bit, bottom-up and top-down. Not
//         supported: RLE-compressed BMPs.
// What it writes: PNG (8-bit, RGB or RGBA) and baseline JPEG (4:2:0).
//
// Like Electron, bad or unknown input never throws: you get an empty image.
// Pixels are kept as RGBA with straight (not premultiplied) alpha.

'use strict'

const fs = require('node:fs')
const zlib = require('node:zlib')

// Refuse absurd sizes from broken headers (64 million pixels is about 8000x8000).
const MAX_PIXELS = 1 << 26

// ---------------------------------------------------------------------------
// PNG
// ---------------------------------------------------------------------------

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

// The Adam7 passes: where each starts and how far apart its pixels are.
const ADAM7_X0 = [0, 4, 0, 2, 0, 1, 0]
const ADAM7_Y0 = [0, 0, 4, 0, 2, 0, 1]
const ADAM7_DX = [8, 8, 4, 4, 2, 2, 1]
const ADAM7_DY = [8, 8, 8, 4, 4, 2, 2]

const PNG_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
const PNG_DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }

// Undo the PNG row filters in place. `off` is where the first row's filter byte is.
function pngUnfilter(raw, off, rowBytes, rows, bpp) {
  const zero = Buffer.alloc(rowBytes)
  for (let y = 0; y < rows; y++) {
    const ft = raw[off]
    const r = off + 1
    const prev = y === 0 ? zero : raw
    const pStart = y === 0 ? 0 : r - rowBytes - 1 // where the previous row's data starts
    if (ft === 1) {
      for (let i = bpp; i < rowBytes; i++) raw[r + i] += raw[r + i - bpp]
    } else if (ft === 2) {
      for (let i = 0; i < rowBytes; i++) raw[r + i] += prev[pStart + i]
    } else if (ft === 3) {
      for (let i = 0; i < bpp && i < rowBytes; i++) raw[r + i] += prev[pStart + i] >> 1
      for (let i = bpp; i < rowBytes; i++) raw[r + i] += (raw[r + i - bpp] + prev[pStart + i]) >> 1
    } else if (ft === 4) {
      for (let i = 0; i < bpp && i < rowBytes; i++) raw[r + i] += prev[pStart + i]
      for (let i = bpp; i < rowBytes; i++) {
        const a = raw[r + i - bpp]
        const b = prev[pStart + i]
        const c = prev[pStart + i - bpp]
        const pa = Math.abs(b - c)
        const pb = Math.abs(a - c)
        const pc = Math.abs(a + b - 2 * c)
        raw[r + i] += pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      }
    }
    off += rowBytes + 1
  }
}

function decodePng(buf) {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) return null
  let pos = 8
  let width = 0
  let height = 0
  let depth = 0
  let ctype = -1
  let interlace = 0
  let plte = null
  let trns = null
  const idat = []
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('latin1', pos + 4, pos + 8)
    const start = pos + 8
    const end = Math.min(start + len, buf.length)
    if (type === 'IHDR' && end - start >= 13) {
      width = buf.readUInt32BE(start)
      height = buf.readUInt32BE(start + 4)
      depth = buf[start + 8]
      ctype = buf[start + 9]
      interlace = buf[start + 12]
    } else if (type === 'PLTE') plte = buf.subarray(start, end)
    else if (type === 'tRNS') trns = buf.subarray(start, end)
    else if (type === 'IDAT') idat.push(buf.subarray(start, end))
    else if (type === 'IEND') break
    pos = start + len + 4 // the CRC is skipped, not checked
  }
  if (!width || !height || width * height > MAX_PIXELS) return null
  if (!PNG_DEPTHS[ctype] || !PNG_DEPTHS[ctype].includes(depth)) return null
  if (ctype === 3 && !plte) return null
  if (!idat.length) return null

  const channels = PNG_CHANNELS[ctype]
  const bitsPP = channels * depth
  const bpp = Math.max(1, bitsPP >> 3)
  const passes = []
  if (interlace === 1) {
    for (let p = 0; p < 7; p++) {
      const pw = width > ADAM7_X0[p] ? Math.ceil((width - ADAM7_X0[p]) / ADAM7_DX[p]) : 0
      const ph = height > ADAM7_Y0[p] ? Math.ceil((height - ADAM7_Y0[p]) / ADAM7_DY[p]) : 0
      if (pw && ph) passes.push({ pw, ph, x0: ADAM7_X0[p], y0: ADAM7_Y0[p], dx: ADAM7_DX[p], dy: ADAM7_DY[p] })
    }
  } else {
    passes.push({ pw: width, ph: height, x0: 0, y0: 0, dx: 1, dy: 1 })
  }
  let expected = 0
  for (const ps of passes) {
    ps.rowBytes = (ps.pw * bitsPP + 7) >> 3
    ps.off = expected
    expected += (ps.rowBytes + 1) * ps.ph
  }

  // A cut-off stream still gives the rows that did arrive.
  let raw
  try {
    raw = zlib.inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { finishFlush: zlib.constants.Z_SYNC_FLUSH })
  } catch (e) {
    return null
  }
  if (raw.length < expected) {
    const padded = Buffer.alloc(expected)
    raw.copy(padded)
    raw = padded
  }

  const out = Buffer.alloc(width * height * 4)
  const pal = plte
  const palCount = pal ? Math.floor(pal.length / 3) : 0
  const mask = (1 << depth) - 1
  const grey8 = depth < 8 ? 255 / mask : 1
  let tGrey = -1
  let tR = -1
  let tG = -1
  let tB = -1
  if (trns) {
    if (ctype === 0 && trns.length >= 2) tGrey = trns.readUInt16BE(0)
    if (ctype === 2 && trns.length >= 6) {
      tR = trns.readUInt16BE(0)
      tG = trns.readUInt16BE(2)
      tB = trns.readUInt16BE(4)
    }
  }

  for (const ps of passes) {
    pngUnfilter(raw, ps.off, ps.rowBytes, ps.ph, bpp)
    for (let py = 0; py < ps.ph; py++) {
      const r = ps.off + py * (ps.rowBytes + 1) + 1
      let d = ((ps.y0 + py * ps.dy) * width + ps.x0) * 4
      const step = ps.dx * 4
      if (ctype === 6 && depth === 8) {
        if (ps.dx === 1) raw.copy(out, d, r, r + ps.pw * 4)
        else {
          for (let px = 0, o = r; px < ps.pw; px++, o += 4, d += step) {
            out[d] = raw[o]
            out[d + 1] = raw[o + 1]
            out[d + 2] = raw[o + 2]
            out[d + 3] = raw[o + 3]
          }
        }
      } else if (ctype === 6) {
        for (let px = 0, o = r; px < ps.pw; px++, o += 8, d += step) {
          out[d] = raw[o]
          out[d + 1] = raw[o + 2]
          out[d + 2] = raw[o + 4]
          out[d + 3] = raw[o + 6]
        }
      } else if (ctype === 2) {
        const w16 = depth === 16
        for (let px = 0, o = r; px < ps.pw; px++, d += step) {
          let cr, cg, cb
          let rr, gg, bb
          if (w16) {
            cr = raw[o]
            cg = raw[o + 2]
            cb = raw[o + 4]
            rr = (raw[o] << 8) | raw[o + 1]
            gg = (raw[o + 2] << 8) | raw[o + 3]
            bb = (raw[o + 4] << 8) | raw[o + 5]
            o += 6
          } else {
            cr = rr = raw[o]
            cg = gg = raw[o + 1]
            cb = bb = raw[o + 2]
            o += 3
          }
          out[d] = cr
          out[d + 1] = cg
          out[d + 2] = cb
          out[d + 3] = rr === tR && gg === tG && bb === tB ? 0 : 255
        }
      } else if (ctype === 4) {
        const w16 = depth === 16
        const sz = w16 ? 4 : 2
        for (let px = 0, o = r; px < ps.pw; px++, o += sz, d += step) {
          const g = raw[o]
          out[d] = g
          out[d + 1] = g
          out[d + 2] = g
          out[d + 3] = w16 ? raw[o + 2] : raw[o + 1]
        }
      } else {
        // Grey (0) or palette (3): one sample per pixel at any depth.
        for (let px = 0; px < ps.pw; px++, d += step) {
          let v
          if (depth === 8) v = raw[r + px]
          else if (depth === 16) v = (raw[r + px * 2] << 8) | raw[r + px * 2 + 1]
          else {
            const bit = px * depth
            v = (raw[r + (bit >> 3)] >> (8 - depth - (bit & 7))) & mask
          }
          if (ctype === 3) {
            if (v < palCount) {
              out[d] = pal[v * 3]
              out[d + 1] = pal[v * 3 + 1]
              out[d + 2] = pal[v * 3 + 2]
            }
            out[d + 3] = trns && v < trns.length ? trns[v] : 255
          } else {
            const g = depth === 16 ? v >> 8 : Math.round(v * grey8)
            out[d] = g
            out[d + 1] = g
            out[d + 2] = g
            out[d + 3] = v === tGrey ? 0 : 255
          }
        }
      }
    }
  }
  return { width, height, data: out }
}

// CRC32 with our own table.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(parts) {
  let c = 0xffffffff
  for (const b of parts) for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 255] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'latin1')
  const tail = Buffer.alloc(4)
  tail.writeUInt32BE(crc32([head.subarray(4), data]), 0)
  return Buffer.concat([head, data, tail])
}

function encodePng(width, height, rgba) {
  // Opaque images are written as RGB (colour type 2): smaller files.
  let opaque = true
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] !== 255) {
      opaque = false
      break
    }
  }
  const bpp = opaque ? 3 : 4
  const rowBytes = width * bpp
  let pix = rgba
  if (opaque) {
    pix = Buffer.allocUnsafe(rowBytes * height)
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
      pix[j] = rgba[i]
      pix[j + 1] = rgba[i + 1]
      pix[j + 2] = rgba[i + 2]
    }
  }
  const raw = Buffer.allocUnsafe((rowBytes + 1) * height)
  const zero = new Uint8Array(rowBytes)
  const cand = [0, 1, 2, 3, 4].map(() => new Uint8Array(rowBytes))
  for (let y = 0; y < height; y++) {
    const cur = pix.subarray(y * rowBytes, (y + 1) * rowBytes)
    const prev = y === 0 ? zero : pix.subarray((y - 1) * rowBytes, y * rowBytes)
    const f1 = cand[1]
    const f2 = cand[2]
    const f3 = cand[3]
    const f4 = cand[4]
    let s0 = 0
    let s1 = 0
    let s2 = 0
    let s3 = 0
    let s4 = 0
    for (let i = 0; i < rowBytes; i++) {
      const x = cur[i]
      const a = i >= bpp ? cur[i - bpp] : 0
      const b = prev[i]
      const c = i >= bpp ? prev[i - bpp] : 0
      const pa = Math.abs(b - c)
      const pb = Math.abs(a - c)
      const pc = Math.abs(a + b - 2 * c)
      const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      const v1 = (x - a) & 255
      const v2 = (x - b) & 255
      const v3 = (x - ((a + b) >> 1)) & 255
      const v4 = (x - pr) & 255
      f1[i] = v1
      f2[i] = v2
      f3[i] = v3
      f4[i] = v4
      s0 += x < 128 ? x : 256 - x
      s1 += v1 < 128 ? v1 : 256 - v1
      s2 += v2 < 128 ? v2 : 256 - v2
      s3 += v3 < 128 ? v3 : 256 - v3
      s4 += v4 < 128 ? v4 : 256 - v4
    }
    let best = 0
    let bestSum = s0
    if (s1 < bestSum) (best = 1), (bestSum = s1)
    if (s2 < bestSum) (best = 2), (bestSum = s2)
    if (s3 < bestSum) (best = 3), (bestSum = s3)
    if (s4 < bestSum) (best = 4), (bestSum = s4)
    const o = y * (rowBytes + 1)
    raw[o] = best
    raw.set(best === 0 ? cur : cand[best], o + 1)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = opaque ? 2 : 6
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

// ---------------------------------------------------------------------------
// JPEG (shared tables)
// ---------------------------------------------------------------------------

// Zig-zag position k -> natural (row-major) position in the 8x8 block.
const ZZ = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29,
  22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63
])

// ---------------------------------------------------------------------------
// JPEG decoder
// ---------------------------------------------------------------------------

// Build a Huffman decoding table from the 16 code-length counts and the symbols.
function buildHuffman(counts, vals) {
  const maxcode = new Int32Array(18).fill(-1)
  const mincode = new Int32Array(18)
  const valptr = new Int32Array(18)
  const fast = new Uint16Array(512) // codes of up to 9 bits: (length << 8) | symbol
  let code = 0
  let k = 0
  for (let l = 1; l <= 16; l++) {
    valptr[l] = k
    mincode[l] = code
    const n = counts[l - 1]
    if (l <= 9) {
      for (let i = 0; i < n; i++) {
        const c = code + i
        const lo = c << (9 - l)
        const hi = (c + 1) << (9 - l)
        for (let j = lo; j < hi && j < 512; j++) fast[j] = (l << 8) | vals[k + i]
      }
    }
    code += n
    k += n
    maxcode[l] = n ? code - 1 : -1
    code <<= 1
  }
  return { maxcode, mincode, valptr, vals, fast }
}

// Inverse DCT of one block (even/odd split, floating point), written as 8-bit
// samples into the plane. The input is dequantised here.
const C1 = Math.cos(Math.PI / 16)
const C2 = Math.cos((2 * Math.PI) / 16)
const C3 = Math.cos((3 * Math.PI) / 16)
const C4 = Math.cos((4 * Math.PI) / 16)
const C5 = Math.cos((5 * Math.PI) / 16)
const C6 = Math.cos((6 * Math.PI) / 16)
const C7 = Math.cos((7 * Math.PI) / 16)

function idctBlock(coef, off, qt, tmp, plane, po, stride) {
  // Columns: dequantise and transform down each column into tmp.
  for (let x = 0; x < 8; x++) {
    const i = off + x
    const x0 = coef[i] * qt[x] * C4
    const x1 = coef[i + 8] * qt[x + 8]
    const x2 = coef[i + 16] * qt[x + 16]
    const x3 = coef[i + 24] * qt[x + 24]
    const x4 = coef[i + 32] * qt[x + 32]
    const x5 = coef[i + 40] * qt[x + 40]
    const x6 = coef[i + 48] * qt[x + 48]
    const x7 = coef[i + 56] * qt[x + 56]
    if (x1 === 0 && x2 === 0 && x3 === 0 && x4 === 0 && x5 === 0 && x6 === 0 && x7 === 0) {
      const v = x0 * 0.5
      for (let y = 0; y < 8; y++) tmp[y * 8 + x] = v
      continue
    }
    const e0 = x0 + C2 * x2 + C4 * x4 + C6 * x6
    const e1 = x0 + C6 * x2 - C4 * x4 - C2 * x6
    const e2 = x0 - C6 * x2 - C4 * x4 + C2 * x6
    const e3 = x0 - C2 * x2 + C4 * x4 - C6 * x6
    const o0 = C1 * x1 + C3 * x3 + C5 * x5 + C7 * x7
    const o1 = C3 * x1 - C7 * x3 - C1 * x5 - C5 * x7
    const o2 = C5 * x1 - C1 * x3 + C7 * x5 + C3 * x7
    const o3 = C7 * x1 - C5 * x3 + C3 * x5 - C1 * x7
    tmp[x] = (e0 + o0) * 0.5
    tmp[56 + x] = (e0 - o0) * 0.5
    tmp[8 + x] = (e1 + o1) * 0.5
    tmp[48 + x] = (e1 - o1) * 0.5
    tmp[16 + x] = (e2 + o2) * 0.5
    tmp[40 + x] = (e2 - o2) * 0.5
    tmp[24 + x] = (e3 + o3) * 0.5
    tmp[32 + x] = (e3 - o3) * 0.5
  }
  // Rows: transform along each row and write the samples (+128). The clamped
  // array rounds and clamps for us.
  for (let y = 0; y < 8; y++) {
    const i = y * 8
    const x0 = tmp[i] * C4
    const x1 = tmp[i + 1]
    const x2 = tmp[i + 2]
    const x3 = tmp[i + 3]
    const x4 = tmp[i + 4]
    const x5 = tmp[i + 5]
    const x6 = tmp[i + 6]
    const x7 = tmp[i + 7]
    const o = po + y * stride
    const e0 = x0 + C2 * x2 + C4 * x4 + C6 * x6
    const e1 = x0 + C6 * x2 - C4 * x4 - C2 * x6
    const e2 = x0 - C6 * x2 - C4 * x4 + C2 * x6
    const e3 = x0 - C2 * x2 + C4 * x4 - C6 * x6
    const o0 = C1 * x1 + C3 * x3 + C5 * x5 + C7 * x7
    const o1 = C3 * x1 - C7 * x3 - C1 * x5 - C5 * x7
    const o2 = C5 * x1 - C1 * x3 + C7 * x5 + C3 * x7
    const o3 = C7 * x1 - C5 * x3 + C3 * x5 - C1 * x7
    plane[o] = (e0 + o0) * 0.5 + 128
    plane[o + 7] = (e0 - o0) * 0.5 + 128
    plane[o + 1] = (e1 + o1) * 0.5 + 128
    plane[o + 6] = (e1 - o1) * 0.5 + 128
    plane[o + 2] = (e2 + o2) * 0.5 + 128
    plane[o + 5] = (e2 - o2) * 0.5 + 128
    plane[o + 3] = (e3 + o3) * 0.5 + 128
    plane[o + 4] = (e3 - o3) * 0.5 + 128
  }
}

// Decode one scan's entropy-coded data into the frame's coefficient arrays.
// Returns the position where the scan's data stopped. The progressive parts
// (spectral selection ss..se, successive approximation ah/al, DC first and
// refine, AC first and refine with end-of-band runs) follow ITU T.81 Annex G
// and libjpeg's jdphuff.c.
function decodeScan(buf, start, frame, scanComps, ss, se, ah, al, restartInterval) {
  const len = buf.length
  let pos = start
  let bitBuf = 0
  let bitCnt = 0
  let hitMarker = false // reached a marker (or the end): feed zeros from here
  let eobrun = 0
  const progressive = frame.progressive

  function fill() {
    while (bitCnt <= 16) {
      let b = 0
      if (!hitMarker && pos < len) {
        b = buf[pos]
        if (b === 0xff) {
          const b2 = pos + 1 < len ? buf[pos + 1] : 0xd9
          if (b2 === 0) pos += 2
          else if (b2 === 0xff) {
            pos++ // a fill byte before a marker
            continue
          } else {
            hitMarker = true
            b = 0
          }
        } else pos++
      } else hitMarker = true
      bitBuf = (bitBuf << 8) | b
      bitCnt += 8
    }
  }
  function readBits(n) {
    if (bitCnt < n) fill()
    bitCnt -= n
    return (bitBuf >>> bitCnt) & ((1 << n) - 1)
  }
  function decodeHuff(t) {
    if (bitCnt < 16) fill()
    const look = (bitBuf >>> (bitCnt - 16)) & 0xffff
    const e = t.fast[look >>> 7]
    if (e) {
      bitCnt -= e >> 8
      return e & 255
    }
    for (let l = 10; l <= 16; l++) {
      const code = look >>> (16 - l)
      if (code <= t.maxcode[l]) {
        bitCnt -= l
        return t.vals[t.valptr[l] + code - t.mincode[l]]
      }
    }
    bitCnt -= 16 // not a valid code: carry on with garbage rather than stall
    return 0
  }
  function receiveExtend(s) {
    if (s === 0) return 0
    const v = readBits(s)
    return v < 1 << (s - 1) ? v - (1 << s) + 1 : v
  }

  function decodeBaseline(c, coef, off) {
    const t = decodeHuff(c.dcTable)
    c.pred += t ? receiveExtend(t) : 0
    coef[off] = c.pred
    let k = 1
    while (k < 64) {
      const rs = decodeHuff(c.acTable)
      const s = rs & 15
      const r = rs >> 4
      if (s === 0) {
        if (r < 15) break
        k += 16
        continue
      }
      k += r
      if (k > 63) break
      coef[off + ZZ[k]] = receiveExtend(s)
      k++
    }
  }
  function decodeDCFirst(c, coef, off) {
    const t = decodeHuff(c.dcTable)
    c.pred += t ? receiveExtend(t) : 0
    coef[off] = c.pred << al
  }
  function decodeDCRefine(c, coef, off) {
    if (readBits(1)) coef[off] |= 1 << al
  }
  function decodeACFirst(c, coef, off) {
    if (eobrun > 0) {
      eobrun--
      return
    }
    let k = ss
    while (k <= se) {
      const rs = decodeHuff(c.acTable)
      const s = rs & 15
      const r = rs >> 4
      if (s === 0) {
        if (r < 15) {
          eobrun = (1 << r) - 1
          if (r) eobrun += readBits(r)
          break
        }
        k += 16
        continue
      }
      k += r
      if (k > 63) break
      coef[off + ZZ[k]] = receiveExtend(s) * (1 << al)
      k++
    }
  }
  function decodeACRefine(c, coef, off) {
    const p1 = 1 << al
    const m1 = -1 << al
    let k = ss
    if (eobrun <= 0) {
      for (; k <= se; k++) {
        const rs = decodeHuff(c.acTable)
        let s = rs & 15
        let r = rs >> 4
        if (s) {
          s = readBits(1) ? p1 : m1
        } else if (r !== 15) {
          eobrun = 1 << r
          if (r) eobrun += readBits(r)
          break
        }
        // Skip over already-nonzero coefficients (refining them) and r zeros.
        while (k <= se) {
          const idx = off + ZZ[k]
          const cur = coef[idx]
          if (cur !== 0) {
            if (readBits(1) && (cur & p1) === 0) coef[idx] = cur >= 0 ? cur + p1 : cur + m1
          } else if (--r < 0) break
          k++
        }
        if (s && k <= se) coef[off + ZZ[k]] = s
      }
    }
    if (eobrun > 0) {
      for (; k <= se; k++) {
        const idx = off + ZZ[k]
        const cur = coef[idx]
        if (cur !== 0 && readBits(1) && (cur & p1) === 0) coef[idx] = cur >= 0 ? cur + p1 : cur + m1
      }
      eobrun--
    }
  }

  let decodeBlock
  if (!progressive) decodeBlock = decodeBaseline
  else if (ss === 0) decodeBlock = ah === 0 ? decodeDCFirst : decodeDCRefine
  else decodeBlock = ah === 0 ? decodeACFirst : decodeACRefine

  function restart() {
    bitBuf = 0
    bitCnt = 0
    eobrun = 0
    for (const c of scanComps) c.pred = 0
    if (hitMarker && pos + 1 < len && buf[pos] === 0xff && buf[pos + 1] >= 0xd0 && buf[pos + 1] <= 0xd7) {
      pos += 2
      hitMarker = false
      return
    }
    if (hitMarker) return // some other marker: nothing more to read
    while (pos + 1 < len) {
      if (buf[pos] === 0xff && buf[pos + 1] !== 0 && buf[pos + 1] !== 0xff) {
        if (buf[pos + 1] >= 0xd0 && buf[pos + 1] <= 0xd7) pos += 2
        else hitMarker = true
        return
      }
      pos++
    }
    hitMarker = true
  }

  for (const c of scanComps) c.pred = 0
  const single = scanComps.length === 1
  let cols
  let total
  if (single) {
    cols = scanComps[0].blocksPerLine
    total = cols * scanComps[0].blocksPerColumn
  } else {
    cols = frame.mcusPerLine
    total = cols * frame.mcusPerColumn
  }
  for (let n = 0; n < total; n++) {
    if (restartInterval && n > 0 && n % restartInterval === 0) restart()
    const row = (n / cols) | 0
    const col = n - row * cols
    if (single) {
      const c = scanComps[0]
      decodeBlock(c, c.coeffs, (row * c.blocksPerLineForMcu + col) * 64)
    } else {
      for (let ci = 0; ci < scanComps.length; ci++) {
        const c = scanComps[ci]
        for (let v = 0; v < c.v; v++) {
          for (let h = 0; h < c.h; h++) {
            decodeBlock(c, c.coeffs, ((row * c.v + v) * c.blocksPerLineForMcu + col * c.h + h) * 64)
          }
        }
      }
    }
    if (hitMarker && bitCnt <= 0 && pos >= len) break // ran out of data
  }
  return pos
}

function decodeJpeg(buf) {
  const len = buf.length
  if (len < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null
  const qts = [null, null, null, null]
  const dcTables = [null, null, null, null]
  const acTables = [null, null, null, null]
  let frame = null
  let restartInterval = 0
  let adobeTransform = -1
  let scans = 0
  let pos = 2
  while (pos < len) {
    if (buf[pos] !== 0xff) {
      pos++
      continue
    }
    while (pos < len && buf[pos] === 0xff) pos++
    const m = buf[pos++]
    if (m === 0 || m === 0x01 || m === 0xd8 || (m >= 0xd0 && m <= 0xd7)) continue
    if (m === 0xd9) break
    if (pos + 2 > len) break
    const segLen = buf.readUInt16BE(pos)
    const s = pos + 2 // start of this segment's data
    const e = Math.min(pos + segLen, len)
    if (m === 0xdb) {
      let p = s
      while (p < e) {
        const pq = buf[p] >> 4
        const tq = buf[p] & 15
        p++
        const t = new Int32Array(64)
        for (let i = 0; i < 64; i++) {
          if (pq) {
            t[ZZ[i]] = buf.readUInt16BE(p)
            p += 2
          } else t[ZZ[i]] = buf[p++]
        }
        if (tq < 4) qts[tq] = t
      }
    } else if (m === 0xc4) {
      let p = s
      while (p + 17 <= e) {
        const tc = buf[p] >> 4
        const th = buf[p] & 15
        const counts = buf.subarray(p + 1, p + 17)
        let n = 0
        for (let i = 0; i < 16; i++) n += counts[i]
        const vals = buf.subarray(p + 17, p + 17 + n)
        p += 17 + n
        if (th < 4 && vals.length === n) (tc === 0 ? dcTables : acTables)[th] = buildHuffman(counts, vals)
      }
    } else if (m === 0xc0 || m === 0xc1 || m === 0xc2) {
      if (frame) return null
      if (buf[s] !== 8) return null // only 8-bit samples
      const height = buf.readUInt16BE(s + 1)
      const width = buf.readUInt16BE(s + 3)
      const nc = buf[s + 5]
      if (!width || !height || width * height > MAX_PIXELS) return null
      if (nc !== 1 && nc !== 3) return null // CMYK/YCCK (4 components) is not supported
      const comps = []
      let hmax = 1
      let vmax = 1
      for (let i = 0; i < nc; i++) {
        const o = s + 6 + i * 3
        const h = buf[o + 1] >> 4
        const v = buf[o + 1] & 15
        if (!h || !v || h > 4 || v > 4) return null
        comps.push({ id: buf[o], h, v, tq: buf[o + 2], qt: null, pred: 0 })
        hmax = Math.max(hmax, h)
        vmax = Math.max(vmax, v)
      }
      frame = { width, height, comps, hmax, vmax, progressive: m === 0xc2 }
      frame.mcusPerLine = Math.ceil(width / (8 * hmax))
      frame.mcusPerColumn = Math.ceil(height / (8 * vmax))
      for (const c of comps) {
        c.blocksPerLine = Math.ceil(Math.ceil((width * c.h) / hmax) / 8)
        c.blocksPerColumn = Math.ceil(Math.ceil((height * c.v) / vmax) / 8)
        c.blocksPerLineForMcu = frame.mcusPerLine * c.h
        c.blocksPerColumnForMcu = frame.mcusPerColumn * c.v
        c.coeffs = new Int16Array(c.blocksPerLineForMcu * c.blocksPerColumnForMcu * 64)
      }
    } else if (m >= 0xc3 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return null // lossless, hierarchical or arithmetic coding: not supported
    } else if (m === 0xdd) {
      restartInterval = buf.readUInt16BE(s)
    } else if (m === 0xee && e - s >= 12 && buf.toString('latin1', s, s + 5) === 'Adobe') {
      adobeTransform = buf[s + 11]
    } else if (m === 0xda) {
      if (!frame) return null
      const ns = buf[s]
      const scanComps = []
      for (let i = 0; i < ns; i++) {
        const cid = buf[s + 1 + i * 2]
        const tt = buf[s + 2 + i * 2]
        const c = frame.comps.find((x) => x.id === cid)
        if (!c) return null
        c.dcTable = dcTables[tt >> 4] || null
        c.acTable = acTables[tt & 15] || null
        if (!c.qt) c.qt = qts[c.tq]
        scanComps.push(c)
      }
      const o = s + 1 + ns * 2
      const ss = buf[o]
      const se = buf[o + 1]
      const ah = buf[o + 2] >> 4
      const al = buf[o + 2] & 15
      const baseline = !frame.progressive
      for (const c of scanComps) {
        const needDc = baseline || (ss === 0 && ah === 0)
        const needAc = baseline || ss > 0
        if ((needDc && !c.dcTable) || (needAc && !c.acTable)) return null
      }
      pos = decodeScan(buf, pos + segLen, frame, scanComps, baseline ? 0 : ss, baseline ? 63 : Math.min(se, 63), ah, al, restartInterval)
      scans++
      continue
    }
    pos += segLen
  }
  if (!frame || !scans) return null

  // Turn the coefficients into one 8-bit plane per component.
  const tmp = new Float32Array(64)
  const planes = frame.comps.map((c) => {
    if (!c.qt) return null
    const pw = c.blocksPerLineForMcu * 8
    const plane = new Uint8ClampedArray(pw * c.blocksPerColumnForMcu * 8)
    const qt = Float32Array.from(c.qt)
    for (let br = 0; br < c.blocksPerColumn; br++) {
      for (let bc = 0; bc < c.blocksPerLine; bc++) {
        idctBlock(c.coeffs, (br * c.blocksPerLineForMcu + bc) * 64, qt, tmp, plane, br * 8 * pw + bc * 8, pw)
      }
    }
    c.coeffs = null
    return { data: plane, stride: pw }
  })
  if (planes.some((p) => !p)) return null

  // Upsample by replication and convert to RGBA.
  const { width, height, hmax, vmax } = frame
  const out = Buffer.alloc(width * height * 4)
  const nc = frame.comps.length
  const xmap = frame.comps.map((c) => {
    const a = new Int32Array(width)
    for (let x = 0; x < width; x++) a[x] = Math.floor((x * c.h) / hmax)
    return a
  })
  const ymap = frame.comps.map((c) => {
    const a = new Int32Array(height)
    for (let y = 0; y < height; y++) a[y] = Math.floor((y * c.v) / vmax)
    return a
  })
  const rgb =
    nc === 3 && (adobeTransform === 0 || (adobeTransform === -1 && frame.comps[0].id === 0x52 && frame.comps[1].id === 0x47 && frame.comps[2].id === 0x42))
  if (nc === 1) {
    const p = planes[0]
    for (let y = 0, d = 0; y < height; y++) {
      const row = ymap[0][y] * p.stride
      for (let x = 0; x < width; x++, d += 4) {
        const g = p.data[row + xmap[0][x]]
        out[d] = g
        out[d + 1] = g
        out[d + 2] = g
        out[d + 3] = 255
      }
    }
  } else {
    const [p0, p1, p2] = planes
    const [xm0, xm1, xm2] = xmap
    const [ym0, ym1, ym2] = ymap
    const o8 = new Uint8ClampedArray(out.buffer, out.byteOffset, out.length)
    for (let y = 0, d = 0; y < height; y++) {
      const r0 = ym0[y] * p0.stride
      const r1 = ym1[y] * p1.stride
      const r2 = ym2[y] * p2.stride
      for (let x = 0; x < width; x++, d += 4) {
        const a = p0.data[r0 + xm0[x]]
        const b = p1.data[r1 + xm1[x]]
        const c = p2.data[r2 + xm2[x]]
        if (rgb) {
          o8[d] = a
          o8[d + 1] = b
          o8[d + 2] = c
        } else {
          const cb = b - 128
          const cr = c - 128
          o8[d] = a + 1.402 * cr
          o8[d + 1] = a - 0.344136 * cb - 0.714136 * cr
          o8[d + 2] = a + 1.772 * cb
        }
        o8[d + 3] = 255
      }
    }
  }
  return { width, height, data: out }
}

// ---------------------------------------------------------------------------
// JPEG encoder (baseline, 4:2:0, standard tables)
// ---------------------------------------------------------------------------

// Annex K quantisation tables, in natural (row-major) order.
const STD_LUMA_Q = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103,
  77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99
]
const STD_CHROMA_Q = [
  17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99
]
// Annex K Huffman tables: code-length counts, then the symbols.
const DC_LUMA = { bits: [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0], vals: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] }
const DC_CHROMA = { bits: [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0], vals: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] }
const AC_LUMA = {
  bits: [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d],
  vals: [
    0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42,
    0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x34, 0x35,
    0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67,
    0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98,
    0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7,
    0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4,
    0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa
  ]
}
const AC_CHROMA = {
  bits: [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77],
  vals: [
    0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1,
    0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26, 0x27, 0x28, 0x29, 0x2a,
    0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66,
    0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96,
    0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
    0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4,
    0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa
  ]
}

// Code and length for each symbol, built the canonical way.
function buildHuffEncoder(t) {
  const code = new Uint16Array(256)
  const size = new Uint8Array(256)
  let c = 0
  let k = 0
  for (let l = 1; l <= 16; l++) {
    for (let i = 0; i < t.bits[l - 1]; i++) {
      code[t.vals[k]] = c++
      size[t.vals[k]] = l
      k++
    }
    c <<= 1
  }
  return { code, size }
}

// The libjpeg way of scaling a quantisation table by quality 1..100.
function scaleQuant(base, quality) {
  let q = Math.round(quality)
  if (!(q >= 1)) q = 1
  if (q > 100) q = 100
  const scale = q < 50 ? 5000 / q : 200 - q * 2
  return base.map((v) => Math.min(255, Math.max(1, Math.floor((v * scale + 50) / 100))))
}

// Forward DCT matrix: D[u*8+n] = 0.5 * c(u) * cos((2n+1)u*pi/16).
const FDCT = (() => {
  const m = new Float64Array(64)
  for (let u = 0; u < 8; u++) {
    for (let n = 0; n < 8; n++) m[u * 8 + n] = 0.5 * (u === 0 ? Math.SQRT1_2 : 1) * Math.cos(((2 * n + 1) * u * Math.PI) / 16)
  }
  return m
})()

function encodeJpeg(width, height, rgba, quality, restartInterval) {
  const ri = Number.isInteger(restartInterval) && restartInterval > 0 && restartInterval < 65536 ? restartInterval : 0
  const q = typeof quality === 'number' && quality === quality ? quality : 90
  const lumaQ = scaleQuant(STD_LUMA_Q, q)
  const chromaQ = scaleQuant(STD_CHROMA_Q, q)
  const mcuW = Math.ceil(width / 16)
  const mcuH = Math.ceil(height / 16)
  const yw = mcuW * 16
  const yh = mcuH * 16
  const cw = mcuW * 8
  const ch = mcuH * 8

  // Colour planes, shifted by -128. Luma is full size; chroma is averaged 2x2.
  // The edges are filled by repeating the last real pixel.
  const Y = new Float32Array(yw * yh)
  for (let y = 0; y < yh; y++) {
    const sy = Math.min(y, height - 1)
    for (let x = 0; x < yw; x++) {
      const i = (sy * width + Math.min(x, width - 1)) * 4
      Y[y * yw + x] = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2] - 128
    }
  }
  const Cb = new Float32Array(cw * ch)
  const Cr = new Float32Array(cw * ch)
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      let sb = 0
      let sr = 0
      for (let dy = 0; dy < 2; dy++) {
        const sy = Math.min(2 * y + dy, height - 1)
        for (let dx = 0; dx < 2; dx++) {
          const i = (sy * width + Math.min(2 * x + dx, width - 1)) * 4
          const r = rgba[i]
          const g = rgba[i + 1]
          const b = rgba[i + 2]
          sb += -0.168736 * r - 0.331264 * g + 0.5 * b
          sr += 0.5 * r - 0.418688 * g - 0.081312 * b
        }
      }
      Cb[y * cw + x] = sb / 4
      Cr[y * cw + x] = sr / 4
    }
  }

  // Output buffer with 0xFF stuffing.
  let out = Buffer.allocUnsafe(Math.max(4096, (width * height) >> 2))
  let n = 0
  let acc = 0
  let accBits = 0
  function ensure(k) {
    if (n + k > out.length) {
      const b = Buffer.allocUnsafe(Math.max(out.length * 2, n + k))
      out.copy(b, 0, 0, n)
      out = b
    }
  }
  function put(code, size) {
    acc = (acc << size) | code
    accBits += size
    while (accBits >= 8) {
      accBits -= 8
      const b = (acc >>> accBits) & 255
      ensure(2)
      out[n++] = b
      if (b === 255) out[n++] = 0
    }
    acc &= (1 << accBits) - 1
  }
  function raw(bytes) {
    ensure(bytes.length)
    for (const b of bytes) out[n++] = b
  }
  function marker(m, data) {
    raw([0xff, m, (data.length + 2) >> 8, (data.length + 2) & 255])
    raw(data)
  }

  const dcL = buildHuffEncoder(DC_LUMA)
  const acL = buildHuffEncoder(AC_LUMA)
  const dcC = buildHuffEncoder(DC_CHROMA)
  const acC = buildHuffEncoder(AC_CHROMA)

  raw([0xff, 0xd8])
  marker(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]) // JFIF
  const dqt = []
  for (const [id, t] of [[0, lumaQ], [1, chromaQ]]) {
    dqt.push(id)
    for (let k = 0; k < 64; k++) dqt.push(t[ZZ[k]])
  }
  marker(0xdb, dqt)
  marker(0xc0, [8, height >> 8, height & 255, width >> 8, width & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1])
  for (const [id, t] of [[0x00, DC_LUMA], [0x10, AC_LUMA], [0x01, DC_CHROMA], [0x11, AC_CHROMA]]) {
    marker(0xc4, [id, ...t.bits, ...t.vals])
  }
  if (ri) marker(0xdd, [ri >> 8, ri & 255])
  marker(0xda, [3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0])

  const tmp = new Float64Array(64)
  const blk = new Int32Array(64)
  const dcPred = [0, 0, 0]
  function encodeBlock(plane, stride, px, py, qt, ci, dcT, acT) {
    // Rows, then columns.
    for (let y = 0; y < 8; y++) {
      const o = (py + y) * stride + px
      for (let u = 0; u < 8; u++) {
        let s = 0
        for (let x = 0; x < 8; x++) s += FDCT[u * 8 + x] * plane[o + x]
        tmp[y * 8 + u] = s
      }
    }
    for (let u = 0; u < 8; u++) {
      for (let v = 0; v < 8; v++) {
        let s = 0
        for (let y = 0; y < 8; y++) s += FDCT[v * 8 + y] * tmp[y * 8 + u]
        const nat = v * 8 + u
        blk[nat] = Math.round(s / qt[nat])
      }
    }
    const diff = blk[0] - dcPred[ci]
    dcPred[ci] = blk[0]
    let a = Math.abs(diff)
    let nb = a ? 32 - Math.clz32(a) : 0
    put(dcT.code[nb], dcT.size[nb])
    if (nb) put(diff < 0 ? (diff - 1) & ((1 << nb) - 1) : diff, nb)
    let run = 0
    for (let k = 1; k < 64; k++) {
      const v = blk[ZZ[k]]
      if (v === 0) {
        run++
        continue
      }
      while (run > 15) {
        put(acT.code[0xf0], acT.size[0xf0])
        run -= 16
      }
      a = Math.abs(v)
      nb = 32 - Math.clz32(a)
      const sym = (run << 4) | nb
      put(acT.code[sym], acT.size[sym])
      put(v < 0 ? (v - 1) & ((1 << nb) - 1) : v, nb)
      run = 0
    }
    if (run > 0) put(acT.code[0], acT.size[0])
  }
  let mcuCount = 0
  let rst = 0
  for (let my = 0; my < mcuH; my++) {
    for (let mx = 0; mx < mcuW; mx++) {
      if (ri && mcuCount > 0 && mcuCount % ri === 0) {
        // Restart: pad to a byte, write RSTn, and start the DC predictions over.
        if (accBits > 0) put((1 << (8 - accBits)) - 1, 8 - accBits)
        raw([0xff, 0xd0 + (rst++ & 7)])
        dcPred[0] = dcPred[1] = dcPred[2] = 0
      }
      mcuCount++
      for (let by = 0; by < 2; by++) {
        for (let bx = 0; bx < 2; bx++) encodeBlock(Y, yw, mx * 16 + bx * 8, my * 16 + by * 8, lumaQ, 0, dcL, acL)
      }
      encodeBlock(Cb, cw, mx * 8, my * 8, chromaQ, 1, dcC, acC)
      encodeBlock(Cr, cw, mx * 8, my * 8, chromaQ, 2, dcC, acC)
    }
  }
  if (accBits > 0) put((1 << (8 - accBits)) - 1, 8 - accBits) // pad with 1 bits
  raw([0xff, 0xd9])
  return Buffer.from(out.subarray(0, n))
}

// ---------------------------------------------------------------------------
// BMP and ICO
// ---------------------------------------------------------------------------

function maskInfo(mask) {
  if (!mask) return null
  let shift = 0
  while (!((mask >>> shift) & 1)) shift++
  let bits = 0
  while ((mask >>> (shift + bits)) & 1) bits++
  return { mask, shift, bits }
}
function maskValue(mi, px) {
  const v = (px & mi.mask) >>> mi.shift
  return mi.bits === 8 ? v : Math.round((v * 255) / ((1 << mi.bits) - 1))
}

// Decode a DIB (a BITMAPINFOHEADER and what follows, no file header).
// In an ICO the height is doubled and an AND mask follows the pixels.
// pixelOff: where the pixels start (BMP files say so; ICO ones follow the palette).
function decodeDib(buf, off, end, isIco, pixelOff) {
  if (off + 12 > buf.length) return null
  const hdr = buf.readUInt32LE(off)
  let width
  let height
  let bits
  let comp = 0
  let colorsUsed = 0
  if (hdr === 12) {
    width = buf.readUInt16LE(off + 4)
    height = buf.readUInt16LE(off + 6)
    bits = buf.readUInt16LE(off + 10)
  } else if (hdr >= 40 && off + hdr <= buf.length) {
    width = buf.readInt32LE(off + 4)
    height = buf.readInt32LE(off + 8)
    bits = buf.readUInt16LE(off + 14)
    comp = buf.readUInt32LE(off + 16)
    colorsUsed = buf.readUInt32LE(off + 32)
  } else return null
  const topDown = height < 0
  height = Math.abs(height)
  if (isIco) height >>= 1
  if (width <= 0 || !height || width * height > MAX_PIXELS) return null
  if (comp !== 0 && comp !== 3) return null // RLE and others are not supported
  if (![1, 4, 8, 16, 24, 32].includes(bits)) return null

  let p = off + hdr
  let masks = null
  if (comp === 3 && (bits === 16 || bits === 32)) {
    // The masks sit inside bigger headers, or right after a 40-byte one.
    const at = off + 40
    if (at + 12 > buf.length) return null
    masks = [buf.readUInt32LE(at), buf.readUInt32LE(at + 4), buf.readUInt32LE(at + 8)]
    const alpha = hdr >= 56 ? buf.readUInt32LE(off + 52) : 0
    masks = [maskInfo(masks[0]), maskInfo(masks[1]), maskInfo(masks[2]), maskInfo(alpha)]
    if (hdr === 40) p += 12
  }
  let pal = null
  if (bits <= 8) {
    const count = colorsUsed || 1 << bits
    const esz = hdr === 12 ? 3 : 4
    if (p + count * esz > buf.length) return null
    pal = []
    for (let i = 0; i < count; i++) pal.push([buf[p + i * esz + 2], buf[p + i * esz + 1], buf[p + i * esz]])
    p += count * esz
  }
  const dataOff = pixelOff === undefined ? p : pixelOff
  const stride = ((width * bits + 31) >> 5) << 2
  if (dataOff + stride * height > Math.min(end, buf.length)) return null

  const out = Buffer.alloc(width * height * 4)
  let anyAlpha = false
  for (let y = 0; y < height; y++) {
    const r = dataOff + (topDown ? y : height - 1 - y) * stride
    let d = y * width * 4
    for (let x = 0; x < width; x++, d += 4) {
      if (bits === 24) {
        const o = r + x * 3
        out[d] = buf[o + 2]
        out[d + 1] = buf[o + 1]
        out[d + 2] = buf[o]
        out[d + 3] = 255
      } else if (bits === 32) {
        const o = r + x * 4
        if (masks) {
          const px = buf.readUInt32LE(o)
          out[d] = masks[0] ? maskValue(masks[0], px) : 0
          out[d + 1] = masks[1] ? maskValue(masks[1], px) : 0
          out[d + 2] = masks[2] ? maskValue(masks[2], px) : 0
          out[d + 3] = masks[3] ? maskValue(masks[3], px) : 255
          if (masks[3]) anyAlpha = anyAlpha || out[d + 3] !== 0
        } else {
          out[d] = buf[o + 2]
          out[d + 1] = buf[o + 1]
          out[d + 2] = buf[o]
          out[d + 3] = buf[o + 3]
          if (buf[o + 3]) anyAlpha = true
        }
      } else if (bits === 16) {
        const px = buf.readUInt16LE(r + x * 2)
        if (masks) {
          out[d] = masks[0] ? maskValue(masks[0], px) : 0
          out[d + 1] = masks[1] ? maskValue(masks[1], px) : 0
          out[d + 2] = masks[2] ? maskValue(masks[2], px) : 0
        } else {
          out[d] = Math.round((((px >> 10) & 31) * 255) / 31)
          out[d + 1] = Math.round((((px >> 5) & 31) * 255) / 31)
          out[d + 2] = Math.round(((px & 31) * 255) / 31)
        }
        out[d + 3] = 255
      } else {
        const bit = x * bits
        const idx = (buf[r + (bit >> 3)] >> (8 - bits - (bit & 7))) & ((1 << bits) - 1)
        const c = pal[idx] || [0, 0, 0]
        out[d] = c[0]
        out[d + 1] = c[1]
        out[d + 2] = c[2]
        out[d + 3] = 255
      }
    }
  }
  if (bits === 32 && !(masks && masks[3])) {
    // No usable alpha: a BMP is opaque; an ICO falls back to its AND mask below.
    if (!anyAlpha && !isIco) for (let i = 3; i < out.length; i += 4) out[i] = 255
  }
  if (isIco && !(bits === 32 && anyAlpha)) {
    const mStride = ((width + 31) >> 5) << 2
    const mOff = dataOff + stride * height
    if (mOff + mStride * height <= Math.min(end, buf.length)) {
      for (let y = 0; y < height; y++) {
        const r = mOff + (topDown ? y : height - 1 - y) * mStride
        for (let x = 0; x < width; x++) {
          const transparent = (buf[r + (x >> 3)] >> (7 - (x & 7))) & 1
          out[(y * width + x) * 4 + 3] = transparent ? 0 : 255
        }
      }
    } else if (bits === 32) {
      for (let i = 3; i < out.length; i += 4) out[i] = 255
    }
  }
  return { width, height, data: out }
}

function decodeBmp(buf) {
  if (buf.length < 26 || buf[0] !== 0x42 || buf[1] !== 0x4d) return null
  return decodeDib(buf, 14, buf.length, false, buf.readUInt32LE(10))
}

// The pictures inside an ICO: [{ width, height, bitCount, image }].
function icoEntries(buf) {
  const list = []
  if (!Buffer.isBuffer(buf) || buf.length < 22) return list
  if (buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) return list
  const count = buf.readUInt16LE(4)
  for (let i = 0; i < count; i++) {
    const e = 6 + i * 16
    if (e + 16 > buf.length) break
    const bytes = buf.readUInt32LE(e + 8)
    const off = buf.readUInt32LE(e + 12)
    if (off >= buf.length) continue
    const end = Math.min(off + bytes, buf.length)
    let img = null
    try {
      if (buf.subarray(off, off + 8).equals(PNG_SIG)) img = decodePng(buf.subarray(off, end))
      else img = decodeDib(buf, off, end, true)
    } catch (err) {
      img = null
    }
    if (!img) continue
    list.push({ width: img.width, height: img.height, bitCount: buf.readUInt16LE(e + 6), image: fromRGBA(img.width, img.height, img.data) })
  }
  return list
}

function decodeIco(buf) {
  const list = icoEntries(buf)
  if (!list.length) return null
  let best = list[0]
  for (const e of list) {
    const a = e.width * e.height
    const b = best.width * best.height
    if (a > b || (a === b && e.bitCount > best.bitCount)) best = e
  }
  return { width: best.width, height: best.height, data: best.image.rgba().data }
}

// Look at the first bytes, decode, and return { width, height, data } or null.
function decodeImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null
  try {
    if (buf[0] === 0x89 && buf[1] === 0x50) return decodePng(buf)
    if (buf[0] === 0xff && buf[1] === 0xd8) return decodeJpeg(buf)
    if (buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0) return decodeIco(buf)
    if (buf[0] === 0x42 && buf[1] === 0x4d) return decodeBmp(buf)
  } catch (e) {
    return null
  }
  return null
}

// ---------------------------------------------------------------------------
// Resize
// ---------------------------------------------------------------------------

// For each output position along one axis: which source pixels count, and how
// much. Shrinking averages the covered area; growing blends the two nearest.
function axisWeights(srcN, dstN) {
  const scale = srcN / dstN
  const starts = new Int32Array(dstN)
  const counts = new Int32Array(dstN)
  const lists = []
  for (let i = 0; i < dstN; i++) {
    const w = []
    if (scale > 1) {
      const a = i * scale
      const b = (i + 1) * scale
      const j0 = Math.floor(a)
      const j1 = Math.min(srcN, Math.ceil(b))
      for (let j = j0; j < j1; j++) w.push((Math.min(b, j + 1) - Math.max(a, j)) / scale)
      starts[i] = j0
    } else {
      const c = (i + 0.5) * scale - 0.5
      const j0 = Math.floor(c)
      const f = c - j0
      const lo = Math.min(Math.max(j0, 0), srcN - 1)
      const hi = Math.min(Math.max(j0 + 1, 0), srcN - 1)
      if (lo === hi) {
        w.push(1)
        starts[i] = lo
      } else {
        w.push(1 - f, f)
        starts[i] = lo
      }
    }
    counts[i] = w.length
    lists.push(w)
  }
  return { starts, counts, lists }
}

function resizeRGBA(src, sw, sh, dw, dh) {
  const ax = axisWeights(sw, dw)
  const ay = axisWeights(sh, dh)
  // Horizontal pass into premultiplied floats (so transparent pixels don't bleed colour).
  const mid = new Float32Array(dw * sh * 4)
  for (let y = 0; y < sh; y++) {
    const row = y * sw * 4
    let o = y * dw * 4
    for (let x = 0; x < dw; x++, o += 4) {
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      const w = ax.lists[x]
      let i = row + ax.starts[x] * 4
      for (let k = 0; k < w.length; k++, i += 4) {
        const al = (src[i + 3] / 255) * w[k]
        r += src[i] * al
        g += src[i + 1] * al
        b += src[i + 2] * al
        a += al
      }
      mid[o] = r
      mid[o + 1] = g
      mid[o + 2] = b
      mid[o + 3] = a
    }
  }
  const out = Buffer.alloc(dw * dh * 4)
  const o8 = new Uint8ClampedArray(out.buffer, out.byteOffset, out.length)
  for (let y = 0; y < dh; y++) {
    const w = ay.lists[y]
    for (let x = 0; x < dw; x++) {
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (let k = 0; k < w.length; k++) {
        const i = ((ay.starts[y] + k) * dw + x) * 4
        r += mid[i] * w[k]
        g += mid[i + 1] * w[k]
        b += mid[i + 2] * w[k]
        a += mid[i + 3] * w[k]
      }
      const o = (y * dw + x) * 4
      if (a > 0) {
        o8[o] = r / a
        o8[o + 1] = g / a
        o8[o + 2] = b / a
      }
      o8[o + 3] = a * 255
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// The image object
// ---------------------------------------------------------------------------

class NativeImage {
  constructor(width, height, data) {
    this._w = width
    this._h = height
    this._data = data // RGBA, straight alpha
    this._template = false
  }

  isEmpty() {
    return this._w === 0 || this._h === 0
  }
  getSize() {
    return { width: this._w, height: this._h }
  }
  getAspectRatio() {
    return this._h ? this._w / this._h : 0
  }
  toPNG() {
    return this.isEmpty() ? Buffer.alloc(0) : encodePng(this._w, this._h, this._data)
  }
  // The second argument (restart interval, in blocks of 16x16) is only for
  // tests; Electron has no such thing.
  toJPEG(quality, restartInterval) {
    return this.isEmpty() ? Buffer.alloc(0) : encodeJpeg(this._w, this._h, this._data, quality, restartInterval)
  }
  // Electron gives PNG data URLs.
  toDataURL() {
    return 'data:image/png;base64,' + this.toPNG().toString('base64')
  }
  // BGRA bytes, as Electron gives on Windows. Straight (not premultiplied) alpha.
  toBitmap() {
    const out = Buffer.allocUnsafe(this._data.length)
    for (let i = 0; i < out.length; i += 4) {
      out[i] = this._data[i + 2]
      out[i + 1] = this._data[i + 1]
      out[i + 2] = this._data[i]
      out[i + 3] = this._data[i + 3]
    }
    return out
  }
  getBitmap() {
    return this.toBitmap()
  }
  // For the shell's own use (tray and taskbar icons). The data is not copied:
  // don't change it.
  rgba() {
    return { width: this._w, height: this._h, data: this._data }
  }
  resize(opts) {
    if (this.isEmpty()) return this
    const o = opts || {}
    let w = Number.isFinite(o.width) && o.width > 0 ? Math.max(1, Math.round(o.width)) : 0
    let h = Number.isFinite(o.height) && o.height > 0 ? Math.max(1, Math.round(o.height)) : 0
    if (!w && !h) return this
    if (!w) w = Math.max(1, Math.round((h * this._w) / this._h))
    if (!h) h = Math.max(1, Math.round((w * this._h) / this._w))
    if (w === this._w && h === this._h) return this
    // 'good', 'better' and 'best' all use the same filter.
    return new NativeImage(w, h, resizeRGBA(this._data, this._w, this._h, w, h))
  }
  // The rectangle is clamped to the image; nothing left gives an empty image.
  crop(rect) {
    if (this.isEmpty() || !rect) return createEmpty()
    const x0 = Math.max(0, Math.round(rect.x || 0))
    const y0 = Math.max(0, Math.round(rect.y || 0))
    const x1 = Math.min(this._w, Math.round((rect.x || 0) + (rect.width || 0)))
    const y1 = Math.min(this._h, Math.round((rect.y || 0) + (rect.height || 0)))
    if (x1 <= x0 || y1 <= y0) return createEmpty()
    const w = x1 - x0
    const h = y1 - y0
    const out = Buffer.alloc(w * h * 4)
    for (let y = 0; y < h; y++) this._data.copy(out, y * w * 4, ((y0 + y) * this._w + x0) * 4, ((y0 + y) * this._w + x1) * 4)
    return new NativeImage(w, h, out)
  }
  setTemplateImage() {}
  isTemplateImage() {
    return false
  }
  addRepresentation() {}
}

function createEmpty() {
  return new NativeImage(0, 0, Buffer.alloc(0))
}

// RGBA pixels with straight alpha. Bad sizes or short data give an empty image.
function fromRGBA(width, height, rgba) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return createEmpty()
  if (width * height > MAX_PIXELS || !Buffer.isBuffer(rgba) || rgba.length < width * height * 4) return createEmpty()
  return new NativeImage(width, height, rgba.length === width * height * 4 ? rgba : rgba.subarray(0, width * height * 4))
}

function isNativeImage(x) {
  return x instanceof NativeImage
}

// BGRA, straight alpha.
function createFromBitmap(buf, opts) {
  if (!Buffer.isBuffer(buf) || !opts) return createEmpty()
  const { width, height } = opts
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return createEmpty()
  if (width * height > MAX_PIXELS || buf.length < width * height * 4) return createEmpty()
  const out = Buffer.allocUnsafe(width * height * 4)
  for (let i = 0; i < out.length; i += 4) {
    out[i] = buf[i + 2]
    out[i + 1] = buf[i + 1]
    out[i + 2] = buf[i]
    out[i + 3] = buf[i + 3]
  }
  return new NativeImage(width, height, out)
}

function createFromBuffer(buf, opts) {
  if (!Buffer.isBuffer(buf)) {
    if (buf instanceof Uint8Array) buf = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
    else return createEmpty()
  }
  const img = decodeImage(buf)
  if (img) return fromRGBA(img.width, img.height, img.data)
  // Not a picture file: raw BGRA pixels if the caller says the size.
  if (opts && Number.isInteger(opts.width) && Number.isInteger(opts.height) && buf.length === opts.width * opts.height * 4) {
    return createFromBitmap(buf, opts)
  }
  return createEmpty()
}

function createFromPath(path) {
  try {
    return createFromBuffer(fs.readFileSync(String(path)))
  } catch (e) {
    return createEmpty()
  }
}

function createFromDataURL(url) {
  const m = /^data:([^,]*?),(.*)$/s.exec(String(url))
  if (!m) return createEmpty()
  try {
    const isB64 = /;base64$/i.test(m[1])
    return createFromBuffer(isB64 ? Buffer.from(m[2], 'base64') : Buffer.from(decodeURIComponent(m[2]), 'latin1'))
  } catch (e) {
    return createEmpty()
  }
}

module.exports = {
  createEmpty,
  createFromPath,
  createFromBuffer,
  createFromBitmap,
  createFromDataURL,
  fromRGBA,
  isNativeImage,
  icoEntries,
  NativeImage
}
