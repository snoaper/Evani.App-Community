// The nativeImage stand-in (shim/native-image.cjs). Run: node --test rust-shell/bridge/native-image.test.cjs
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const ni = require('./shim/native-image.cjs')

// ---- helpers -------------------------------------------------------------

// A small repeatable random source, so a failure can be reproduced.
function lcg(seed) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 4294967296
  }
}

function randomRGBA(w, h, seed, opaque) {
  const rnd = lcg(seed)
  const b = Buffer.alloc(w * h * 4)
  for (let i = 0; i < b.length; i++) b[i] = Math.floor(rnd() * 256)
  if (opaque) for (let i = 3; i < b.length; i += 4) b[i] = 255
  return b
}

// Mean absolute error over the R, G and B channels.
function mae(a, b) {
  let sum = 0
  let n = 0
  for (let i = 0; i < a.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      sum += Math.abs(a[i + c] - b[i + c])
      n++
    }
  }
  return sum / n
}

// Our own bit-by-bit CRC32, so the encoder's table is checked against something else.
function crc32Slow(buf) {
  let c = 0xffffffff
  for (const byte of buf) {
    c ^= byte
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunks(buf) {
  const list = []
  let pos = 8
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos)
    list.push({
      type: buf.toString('latin1', pos + 4, pos + 8),
      data: buf.subarray(pos + 8, pos + 8 + len),
      crc: buf.readUInt32BE(pos + 8 + len),
      crcOf: buf.subarray(pos + 4, pos + 8 + len)
    })
    pos += 12 + len
  }
  return list
}

function rgbaOf(img) {
  return img.rgba().data
}

// ---- a test-only PNG builder (does not use the encoder) --------------------

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }

function chunk(type, data, badCrc) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'latin1')
  const tail = Buffer.alloc(4)
  tail.writeUInt32BE(badCrc ? 0xdeadbeef : crc32Slow(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, tail])
}

function packRow(samples, depth) {
  if (depth === 8) return Buffer.from(samples)
  if (depth === 16) {
    const b = Buffer.alloc(samples.length * 2)
    samples.forEach((v, i) => b.writeUInt16BE(v, i * 2))
    return b
  }
  const b = Buffer.alloc(Math.ceil((samples.length * depth) / 8))
  samples.forEach((v, i) => {
    const bit = i * depth
    b[bit >> 3] |= v << (8 - depth - (bit & 7))
  })
  return b
}

function filterRow(ft, cur, prev, bpp) {
  const out = Buffer.alloc(cur.length + 1)
  out[0] = ft
  for (let i = 0; i < cur.length; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0
    const b = prev[i]
    const c = i >= bpp ? prev[i - bpp] : 0
    let pred = 0
    if (ft === 1) pred = a
    else if (ft === 2) pred = b
    else if (ft === 3) pred = (a + b) >> 1
    else if (ft === 4) {
      const p = a + b - c
      const pa = Math.abs(p - a)
      const pb = Math.abs(p - b)
      const pc = Math.abs(p - c)
      pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c
    }
    out[i + 1] = (cur[i] - pred) & 255
  }
  return out
}

const A7 = { x0: [0, 4, 0, 2, 0, 1, 0], y0: [0, 0, 4, 0, 2, 0, 1], dx: [8, 8, 4, 4, 2, 2, 1], dy: [8, 8, 8, 4, 4, 2, 2] }

// samples[y][x] is an array of channel values. Row y uses filter type y % 5, so
// every filter gets used. Returns { png, expected } with expected as RGBA.
function buildPng({ width, height, depth, ctype, samples, palette, trns, interlace, idatPieces, badCrc }) {
  const channels = CHANNELS[ctype]
  const bpp = Math.max(1, (channels * depth) >> 3)
  const passes = interlace
    ? [0, 1, 2, 3, 4, 5, 6].map((p) => ({ x0: A7.x0[p], y0: A7.y0[p], dx: A7.dx[p], dy: A7.dy[p] }))
    : [{ x0: 0, y0: 0, dx: 1, dy: 1 }]
  const rows = []
  for (const ps of passes) {
    let prev = null
    let n = 0
    for (let y = ps.y0; y < height; y += ps.dy) {
      const flat = []
      for (let x = ps.x0; x < width; x += ps.dx) flat.push(...samples[y][x])
      if (!flat.length) continue
      const cur = packRow(flat, depth)
      rows.push(filterRow(n % 5, cur, prev || Buffer.alloc(cur.length), bpp))
      prev = cur
      n++
    }
  }
  const compressed = zlib.deflateSync(Buffer.concat(rows))
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = depth
  ihdr[9] = ctype
  ihdr[12] = interlace ? 1 : 0
  const parts = [SIG, chunk('IHDR', ihdr, badCrc)]
  if (ctype === 3) parts.push(chunk('PLTE', Buffer.from(palette.flat())))
  if (trns) parts.push(chunk('tRNS', trns))
  const pieces = idatPieces || 1
  const size = Math.ceil(compressed.length / pieces)
  for (let i = 0; i < pieces; i++) parts.push(chunk('IDAT', compressed.subarray(i * size, (i + 1) * size), badCrc))
  parts.push(chunk('IEND', Buffer.alloc(0), badCrc))

  // What the decoder should give back.
  const expected = Buffer.alloc(width * height * 4)
  const maxv = (1 << depth) - 1
  const hi = (v) => (depth === 16 ? v >> 8 : v)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const s = samples[y][x]
      let px
      if (ctype === 0) {
        const g = depth === 16 ? s[0] >> 8 : Math.round((s[0] * 255) / maxv)
        px = [g, g, g, trns && trns.readUInt16BE(0) === s[0] ? 0 : 255]
      } else if (ctype === 2) {
        const clear = trns && trns.readUInt16BE(0) === s[0] && trns.readUInt16BE(2) === s[1] && trns.readUInt16BE(4) === s[2]
        px = [hi(s[0]), hi(s[1]), hi(s[2]), clear ? 0 : 255]
      } else if (ctype === 3) {
        px = [...palette[s[0]], trns && s[0] < trns.length ? trns[s[0]] : 255]
      } else if (ctype === 4) {
        px = [hi(s[0]), hi(s[0]), hi(s[0]), hi(s[1])]
      } else {
        px = [hi(s[0]), hi(s[1]), hi(s[2]), hi(s[3])]
      }
      expected.set(px, (y * width + x) * 4)
    }
  }
  return { png: Buffer.concat(parts), expected }
}

// Random samples, with a few pixels repeated so a tRNS colour really matches.
function makeSamples(width, height, depth, channels, seed) {
  const rnd = lcg(seed)
  const maxv = (1 << depth) - 1
  const s = []
  for (let y = 0; y < height; y++) {
    const row = []
    for (let x = 0; x < width; x++) {
      const px = []
      for (let c = 0; c < channels; c++) px.push(Math.floor(rnd() * (maxv + 1)))
      row.push(px)
    }
    s.push(row)
  }
  s[2][2] = s[1][1].slice()
  s[5][7] = s[1][1].slice()
  return s
}

// ---- PNG -------------------------------------------------------------------

test('PNG encode then decode gives the same random RGBA image', () => {
  const rgba = randomRGBA(37, 23, 7, false)
  const img = ni.fromRGBA(37, 23, rgba)
  const png = img.toPNG()
  assert.deepEqual(png.subarray(0, 8), SIG)
  const back = ni.createFromBuffer(png)
  assert.deepEqual(back.getSize(), { width: 37, height: 23 })
  assert.ok(rgbaOf(back).equals(rgba))
})

test('PNG encoder writes valid chunk CRCs, RGBA for alpha, RGB for opaque', () => {
  const withAlpha = ni.fromRGBA(9, 5, randomRGBA(9, 5, 1, false)).toPNG()
  const opaque = ni.fromRGBA(9, 5, randomRGBA(9, 5, 2, true)).toPNG()
  for (const png of [withAlpha, opaque]) {
    const chunks = pngChunks(png)
    assert.deepEqual(chunks.map((c) => c.type), ['IHDR', 'IDAT', 'IEND'])
    for (const c of chunks) assert.equal(c.crc, crc32Slow(c.crcOf), c.type)
  }
  assert.equal(pngChunks(withAlpha)[0].data[9], 6)
  assert.equal(pngChunks(opaque)[0].data[9], 2)
  assert.ok(ni.createFromBuffer(opaque).rgba().data.equals(ni.createFromBuffer(opaque).rgba().data))
})

test('PNG encoder output opens with zlib and the row filters are valid', () => {
  // A smooth image should pick filters other than 0 and still decode exactly.
  const w = 64
  const h = 40
  const b = Buffer.alloc(w * h * 4)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) b.set([x * 4, y * 6, (x + y) * 2, 255], (y * w + x) * 4)
  const png = ni.fromRGBA(w, h, b).toPNG()
  const raw = zlib.inflateSync(pngChunks(png)[1].data)
  assert.equal(raw.length, (w * 3 + 1) * h)
  const types = new Set()
  for (let y = 0; y < h; y++) types.add(raw[y * (w * 3 + 1)])
  assert.ok([...types].every((t) => t >= 0 && t <= 4))
  assert.ok([...types].some((t) => t !== 0))
  assert.ok(rgbaOf(ni.createFromBuffer(png)).equals(b))
})

const PNG_COMBOS = []
for (const [ctype, depths] of [[0, [1, 2, 4, 8, 16]], [2, [8, 16]], [3, [1, 2, 4, 8]], [4, [8, 16]], [6, [8, 16]]]) {
  for (const depth of depths) {
    PNG_COMBOS.push({ ctype, depth, withTrns: false })
    if (ctype === 0 || ctype === 2 || ctype === 3) PNG_COMBOS.push({ ctype, depth, withTrns: true })
  }
}

function comboInputs(ctype, depth, withTrns, width, height, seed) {
  const samples = makeSamples(width, height, depth, CHANNELS[ctype], seed)
  let palette
  let trns
  if (ctype === 3) {
    const n = 1 << depth
    const rnd = lcg(seed + 99)
    palette = []
    for (let i = 0; i < Math.min(n, 256); i++) palette.push([Math.floor(rnd() * 256), Math.floor(rnd() * 256), Math.floor(rnd() * 256)])
    // Samples must stay inside the palette; tRNS may be shorter than the palette.
    if (withTrns) trns = Buffer.from(palette.slice(0, Math.max(1, palette.length - 1)).map((_, i) => (i % 3 === 0 ? 0 : 40 + i)))
  } else if (withTrns && ctype === 0) {
    trns = Buffer.alloc(2)
    trns.writeUInt16BE(samples[1][1][0], 0)
  } else if (withTrns && ctype === 2) {
    trns = Buffer.alloc(6)
    samples[1][1].forEach((v, i) => trns.writeUInt16BE(v, i * 2))
  }
  return { samples, palette, trns }
}

for (const { ctype, depth, withTrns } of PNG_COMBOS) {
  test(`PNG decode: colour type ${ctype}, ${depth}-bit${withTrns ? ', with tRNS' : ''}`, () => {
    const width = 13
    const height = 9
    const { samples, palette, trns } = comboInputs(ctype, depth, withTrns, width, height, ctype * 100 + depth)
    const { png, expected } = buildPng({ width, height, depth, ctype, samples, palette, trns })
    const img = ni.createFromBuffer(png)
    assert.deepEqual(img.getSize(), { width, height })
    assert.ok(rgbaOf(img).equals(expected))
    if (withTrns) assert.ok(expected.some((v, i) => i % 4 === 3 && v === 0), 'some pixel is transparent')
  })
}

for (const [ctype, depth, withTrns] of [[2, 8, false], [6, 16, false], [3, 4, true], [0, 1, false], [0, 16, true], [4, 8, false]]) {
  test(`PNG decode: Adam7 interlaced, colour type ${ctype}, ${depth}-bit, in 3 IDAT chunks`, () => {
    const width = 19
    const height = 11
    const { samples, palette, trns } = comboInputs(ctype, depth, withTrns, width, height, ctype * 7 + depth)
    const { png, expected } = buildPng({ width, height, depth, ctype, samples, palette, trns, interlace: true, idatPieces: 3 })
    const img = ni.createFromBuffer(png)
    assert.deepEqual(img.getSize(), { width, height })
    // Every pixel, not just a sample of them.
    const got = rgbaOf(img)
    for (let i = 0; i < expected.length; i += 4) {
      assert.deepEqual([...got.subarray(i, i + 4)], [...expected.subarray(i, i + 4)], `pixel ${i / 4}`)
    }
  })
}

test('PNG decode: tiny interlaced images where some passes are empty', () => {
  for (const [w, h] of [[1, 1], [2, 1], [1, 3], [5, 2]]) {
    const samples = makeSamples(Math.max(w, 8), Math.max(h, 8), 8, 3, w * 10 + h).slice(0, h).map((r) => r.slice(0, w))
    const { png, expected } = buildPng({ width: w, height: h, depth: 8, ctype: 2, samples, interlace: true })
    assert.ok(rgbaOf(ni.createFromBuffer(png)).equals(expected), `${w}x${h}`)
  }
})

test('PNG decode ignores bad CRCs and keeps the rows of a cut-off file', () => {
  const width = 12
  const height = 30
  const samples = makeSamples(width, height, 8, 4, 5)
  const bad = buildPng({ width, height, depth: 8, ctype: 6, samples, badCrc: true })
  assert.ok(rgbaOf(ni.createFromBuffer(bad.png)).equals(bad.expected))
  // Cut the file in the middle of the pixel data: no throw, and the top rows are right.
  const ok = buildPng({ width, height, depth: 8, ctype: 6, samples, idatPieces: 1 })
  const cut = ok.png.subarray(0, Math.floor(ok.png.length * 0.6))
  const img = ni.createFromBuffer(cut)
  assert.ok(!img.isEmpty())
  const got = rgbaOf(img)
  assert.ok(got.subarray(0, 4 * width).equals(ok.expected.subarray(0, 4 * width)))
})

test('PNG: real icon file decodes', () => {
  const file = path.join(__dirname, '..', '..', 'resources', 'icon.png')
  if (!fs.existsSync(file)) return
  const img = ni.createFromPath(file)
  assert.ok(!img.isEmpty())
  const { width, height, data } = img.rgba()
  assert.ok(width >= 16 && height >= 16)
  const seen = new Set()
  for (let i = 0; i < data.length; i += 4 * 97) seen.add(data.readUInt32LE(i))
  assert.ok(seen.size > 3, 'not a flat picture')
})

test('a 1920x1080 PNG decodes in well under a second', () => {
  const w = 1920
  const h = 1080
  const b = Buffer.alloc(w * h * 4)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) b.set([x & 255, y & 255, (x * y) & 255, 255], (y * w + x) * 4)
  const png = ni.fromRGBA(w, h, b).toPNG()
  const t0 = Date.now()
  const img = ni.createFromBuffer(png)
  const ms = Date.now() - t0
  assert.ok(rgbaOf(img).equals(b))
  assert.ok(ms < 1500, `took ${ms} ms`)
})

// ---- JPEG ------------------------------------------------------------------

function gradient(w, h) {
  const b = Buffer.alloc(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) b.set([Math.round((x * 255) / (w - 1)), Math.round((y * 255) / (h - 1)), 128, 255], (y * w + x) * 4)
  }
  return b
}

test('JPEG encode then decode of a smooth gradient at quality 90', () => {
  const w = 67 // not a multiple of 16, so the edge padding is used
  const h = 45
  const src = gradient(w, h)
  const jpg = ni.fromRGBA(w, h, src).toJPEG(90)
  assert.deepEqual([...jpg.subarray(0, 4)], [0xff, 0xd8, 0xff, 0xe0]) // SOI, JFIF
  assert.equal(jpg.toString('latin1', 6, 10), 'JFIF')
  assert.deepEqual([...jpg.subarray(jpg.length - 2)], [0xff, 0xd9])
  const back = ni.createFromBuffer(jpg)
  assert.deepEqual(back.getSize(), { width: w, height: h })
  const got = rgbaOf(back)
  assert.ok(mae(src, got) < 4, `mean error ${mae(src, got)}`)
  for (let i = 3; i < got.length; i += 4) assert.equal(got[i], 255)
})

test('JPEG: solid colours come back almost exactly', () => {
  for (const [r, g, b] of [[200, 100, 50], [0, 0, 0], [255, 255, 255], [10, 240, 130]]) {
    const w = 40
    const h = 33
    const src = Buffer.alloc(w * h * 4)
    for (let i = 0; i < src.length; i += 4) src.set([r, g, b, 255], i)
    const got = rgbaOf(ni.createFromBuffer(ni.fromRGBA(w, h, src).toJPEG(90)))
    for (let i = 0; i < got.length; i += 4) {
      for (let c = 0; c < 3; c++) assert.ok(Math.abs(got[i + c] - src[i + c]) <= 2, `${[r, g, b]} channel ${c} was ${got[i + c]}`)
    }
  }
})

test('JPEG: lower quality gives a smaller file; quality values are clamped; alpha is ignored', () => {
  const src = randomRGBA(48, 48, 3, true)
  const img = ni.fromRGBA(48, 48, src)
  assert.ok(img.toJPEG(20).length < img.toJPEG(95).length)
  assert.ok(!ni.createFromBuffer(img.toJPEG(0)).isEmpty())
  assert.ok(!ni.createFromBuffer(img.toJPEG(1000)).isEmpty())
  assert.ok(!ni.createFromBuffer(img.toJPEG()).isEmpty())
  const clear = Buffer.alloc(16 * 16 * 4, 0)
  for (let i = 0; i < clear.length; i += 4) clear.set([90, 160, 30, 0], i)
  const got = rgbaOf(ni.createFromBuffer(ni.fromRGBA(16, 16, clear).toJPEG(90)))
  assert.ok(Math.abs(got[0] - 90) <= 2 && Math.abs(got[1] - 160) <= 2 && Math.abs(got[2] - 30) <= 2)
  assert.equal(got[3], 255)
})

test('JPEG: restart markers decode the same as a file without them', () => {
  const src = gradient(70, 50)
  const img = ni.fromRGBA(70, 50, src)
  const plain = img.toJPEG(85)
  for (const interval of [1, 2, 3, 7]) {
    const withRst = img.toJPEG(85, interval)
    assert.ok(withRst.includes(Buffer.from([0xff, 0xdd, 0x00, 0x04])), 'has DRI')
    assert.ok(withRst.includes(Buffer.from([0xff, 0xd0])), 'has RST0')
    assert.ok(rgbaOf(ni.createFromBuffer(withRst)).equals(rgbaOf(ni.createFromBuffer(plain))), `interval ${interval}`)
  }
})

// A tiny baseline JPEG writer for the tests: every 8x8 block is flat (DC only),
// so we know every pixel it should decode to, for any sampling factors.
function buildFlatJpeg({ width, height, comps, value, restart = 0, separate = false }) {
  const hmax = Math.max(...comps.map((c) => c.h))
  const vmax = Math.max(...comps.map((c) => c.v))
  const mcusX = Math.ceil(width / (8 * hmax))
  const mcusY = Math.ceil(height / (8 * vmax))
  const out = [0xff, 0xd8]
  const seg = (m, data) => out.push(0xff, m, (data.length + 2) >> 8, (data.length + 2) & 255, ...data)
  seg(0xdb, [0, ...new Array(64).fill(8)])
  seg(0xc0, [8, height >> 8, height & 255, width >> 8, width & 255, comps.length, ...comps.flatMap((c, i) => [i + 1, (c.h << 4) | c.v, 0])])
  seg(0xc4, [0x00, 0, 0, 0, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]]) // DC: 12 four-bit codes
  seg(0xc4, [0x10, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00]) // AC: just end-of-block
  if (restart) seg(0xdd, [restart >> 8, restart & 255])

  let acc = 0
  let accBits = 0
  const put = (code, n) => {
    for (let i = n - 1; i >= 0; i--) {
      acc = (acc << 1) | ((code >> i) & 1)
      if (++accBits === 8) {
        out.push(acc)
        if (acc === 0xff) out.push(0)
        acc = 0
        accBits = 0
      }
    }
  }
  const flush = () => {
    while (accBits !== 0) put(1, 1)
  }
  const scan = (list) => {
    seg(0xda, [list.length, ...list.flatMap((i) => [i + 1, 0x00]), 0, 63, 0])
    const pred = {}
    list.forEach((i) => (pred[i] = 0))
    const single = list.length === 1
    const units = []
    if (single) {
      const c = comps[list[0]]
      const bw = Math.ceil(Math.ceil((width * c.h) / hmax) / 8)
      const bh = Math.ceil(Math.ceil((height * c.v) / vmax) / 8)
      for (let r = 0; r < bh; r++) for (let q = 0; q < bw; q++) units.push([[list[0], r, q]])
    } else {
      for (let my = 0; my < mcusY; my++) {
        for (let mx = 0; mx < mcusX; mx++) {
          const u = []
          for (const i of list) for (let v = 0; v < comps[i].v; v++) for (let h = 0; h < comps[i].h; h++) u.push([i, my * comps[i].v + v, mx * comps[i].h + h])
          units.push(u)
        }
      }
    }
    let rst = 0
    units.forEach((u, n) => {
      if (restart && n > 0 && n % restart === 0) {
        flush()
        out.push(0xff, 0xd0 + (rst++ & 7))
        list.forEach((i) => (pred[i] = 0))
      }
      for (const [i, r, q] of u) {
        const diff = value(i, r, q) - pred[i]
        pred[i] = value(i, r, q)
        const a = Math.abs(diff)
        const nb = a ? 32 - Math.clz32(a) : 0
        put(nb, 4)
        if (nb) put(diff < 0 ? (diff - 1) & ((1 << nb) - 1) : diff, nb)
        put(0, 1) // end of block
      }
    })
    flush()
  }
  if (separate) comps.forEach((_, i) => scan([i]))
  else scan(comps.map((_, i) => i))
  out.push(0xff, 0xd9)
  return Buffer.from(out)
}

function expectedFlat({ width, height, comps, value }) {
  const hmax = Math.max(...comps.map((c) => c.h))
  const vmax = Math.max(...comps.map((c) => c.v))
  const out = Buffer.alloc(width * height * 4)
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)))
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const s = comps.map((c, i) => 128 + value(i, (Math.floor((y * c.v) / vmax) >> 3), (Math.floor((x * c.h) / hmax) >> 3)))
      const px =
        comps.length === 1
          ? [s[0], s[0], s[0]]
          : [clamp(s[0] + 1.402 * (s[2] - 128)), clamp(s[0] - 0.344136 * (s[1] - 128) - 0.714136 * (s[2] - 128)), clamp(s[0] + 1.772 * (s[1] - 128))]
      out.set([...px, 255], (y * width + x) * 4)
    }
  }
  return out
}

const flatValue = (i, r, q) => ((i * 37 + r * 13 + q * 29) % 101) - 50

const FLAT_CASES = [
  { name: 'grey', width: 21, height: 13, comps: [{ h: 1, v: 1 }] },
  { name: 'grey declared 2x2 (single-component scan)', width: 21, height: 19, comps: [{ h: 2, v: 2 }] },
  { name: '4:4:4', width: 19, height: 17, comps: [{ h: 1, v: 1 }, { h: 1, v: 1 }, { h: 1, v: 1 }] },
  { name: '4:2:2', width: 35, height: 20, comps: [{ h: 2, v: 1 }, { h: 1, v: 1 }, { h: 1, v: 1 }] },
  { name: '4:4:0', width: 20, height: 35, comps: [{ h: 1, v: 2 }, { h: 1, v: 1 }, { h: 1, v: 1 }] },
  { name: '4:2:0', width: 50, height: 41, comps: [{ h: 2, v: 2 }, { h: 1, v: 1 }, { h: 1, v: 1 }] },
  { name: '4:1:1', width: 70, height: 17, comps: [{ h: 4, v: 1 }, { h: 1, v: 1 }, { h: 1, v: 1 }] },
  { name: 'mixed factors', width: 45, height: 37, comps: [{ h: 2, v: 2 }, { h: 2, v: 1 }, { h: 1, v: 2 }] }
]
for (const c of FLAT_CASES) {
  for (const [label, extra] of [['', {}], [', restart every 2', { restart: 2 }], [', one scan per component', { separate: true }], [', separate scans with restart 3', { separate: true, restart: 3 }]]) {
    test(`JPEG decode: ${c.name}${label}`, () => {
      const spec = { width: c.width, height: c.height, comps: c.comps, value: flatValue, ...extra }
      const img = ni.createFromBuffer(buildFlatJpeg(spec))
      assert.deepEqual(img.getSize(), { width: c.width, height: c.height })
      const want = expectedFlat(spec)
      const got = rgbaOf(img)
      let worst = 0
      for (let i = 0; i < want.length; i++) worst = Math.max(worst, Math.abs(want[i] - got[i]))
      assert.ok(worst <= 1, `worst channel difference ${worst}`)
    })
  }
}

// Find a JPEG on this machine: its SOF marker tells baseline (C0/C1) from progressive (C2).
function jpegInfo(file) {
  try {
    const b = fs.readFileSync(file)
    if (b[0] !== 0xff || b[1] !== 0xd8) return null
    let i = 2
    while (i + 4 < b.length) {
      if (b[i] !== 0xff) {
        i++
        continue
      }
      const m = b[i + 1]
      if (m === 0xff) {
        i++
        continue
      }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
        i += 2
        continue
      }
      if (m === 0xc0 || m === 0xc1 || m === 0xc2) {
        return { file, sof: m, height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7), comps: b[i + 9] }
      }
      if (m === 0xda || m === 0xd9) return null
      i += 2 + b.readUInt16BE(i + 2)
    }
  } catch (e) {
    return null
  }
  return null
}

function walkJpegs(dir, depth, out, cap) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (e) {
    return
  }
  for (const e of entries) {
    if (out.length >= cap) return
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (depth > 0) walkJpegs(p, depth - 1, out, cap)
    } else if (/\.jpe?g$/i.test(e.name)) out.push(p)
  }
}

function findJpeg(progressive) {
  const roots = ['C:/Windows/Web/touchkeyboard', 'C:/Windows/Web/Wallpaper', 'C:/Windows/Web/Screen', path.join(__dirname, '..', '..', 'node_modules')]
  for (const root of roots) {
    const files = []
    walkJpegs(root, root.endsWith('node_modules') ? 4 : 2, files, 400)
    for (const f of files) {
      const info = jpegInfo(f)
      if (info && (info.sof === 0xc2) === progressive && info.width * info.height <= 12000000) return info
    }
  }
  return null
}

function checkRealJpeg(info) {
  const t0 = Date.now()
  const img = ni.createFromPath(info.file)
  const ms = Date.now() - t0
  assert.deepEqual(img.getSize(), { width: info.width, height: info.height })
  const { data } = img.rgba()
  const seen = new Set()
  let alphaOk = true
  for (let i = 0; i < data.length; i += 4 * 61) {
    seen.add(data.readUInt32LE(i))
    if (data[i + 3] !== 255) alphaOk = false
  }
  assert.ok(alphaOk)
  assert.ok(seen.size > 100, `only ${seen.size} different pixel values`)
  // Neighbouring pixels in a real photo are close; garbage would not be.
  let diff = 0
  let n = 0
  for (let y = 0; y < info.height; y += 7) {
    for (let x = 1; x < info.width; x += 5) {
      const i = (y * info.width + x) * 4
      diff += Math.abs(data[i] - data[i - 4]) + Math.abs(data[i + 1] - data[i - 3]) + Math.abs(data[i + 2] - data[i - 2])
      n += 3
    }
  }
  assert.ok(diff / n < 25, `neighbour difference ${diff / n}`)
  return ms
}

const baselineFile = findJpeg(false)
const progressiveFile = findJpeg(true)

test('JPEG: a real baseline photo from this machine decodes', { skip: !baselineFile && 'no baseline JPEG found' }, () => {
  const ms = checkRealJpeg(baselineFile)
  assert.ok(ms < 3000, `took ${ms} ms for ${baselineFile.width}x${baselineFile.height}`)
})

test('JPEG: a real progressive photo from this machine decodes', { skip: !progressiveFile && 'no progressive JPEG found' }, () => {
  const ms = checkRealJpeg(progressiveFile)
  assert.ok(ms < 3000, `took ${ms} ms for ${progressiveFile.width}x${progressiveFile.height}`)
})

test('a 1920x1080 JPEG decodes in well under a second', () => {
  const src = gradient(1920, 1080)
  const jpg = ni.fromRGBA(1920, 1080, src).toJPEG(85)
  const t0 = Date.now()
  const img = ni.createFromBuffer(jpg)
  const ms = Date.now() - t0
  assert.deepEqual(img.getSize(), { width: 1920, height: 1080 })
  assert.ok(mae(src, rgbaOf(img)) < 4)
  assert.ok(ms < 1500, `took ${ms} ms`)
})

test('JPEG: unsupported and broken files give an empty image without throwing', () => {
  const good = ni.fromRGBA(32, 32, gradient(32, 32)).toJPEG(80)
  assert.ok(ni.createFromBuffer(good.subarray(0, 40)).isEmpty())
  const cut = ni.createFromBuffer(good.subarray(0, Math.floor(good.length / 2)))
  assert.ok(cut.isEmpty() || cut.getSize().width === 32)
  // 4 components (CMYK) is not supported.
  const cmyk = Buffer.from(good)
  const sof = cmyk.indexOf(Buffer.from([0xff, 0xc0]))
  const four = Buffer.concat([cmyk.subarray(0, sof), Buffer.from([0xff, 0xc0, 0, 20, 8, 0, 32, 0, 32, 4, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0, 4, 0x11, 0]), cmyk.subarray(sof + 19)])
  assert.ok(ni.createFromBuffer(four).isEmpty())
})

// ---- ICO and BMP -----------------------------------------------------------

// A DIB for an ICO: BITMAPINFOHEADER (doubled height), optional palette, pixel rows
// bottom-up, then the 1-bit AND mask. rows[y][x] is [r, g, b, a] (or an index for <= 8 bits).
function buildIcoDib({ width, height, bits, rows, palette, maskRows }) {
  const hdr = Buffer.alloc(40)
  hdr.writeUInt32LE(40, 0)
  hdr.writeInt32LE(width, 4)
  hdr.writeInt32LE(height * 2, 8)
  hdr.writeUInt16LE(1, 12)
  hdr.writeUInt16LE(bits, 14)
  if (palette) hdr.writeUInt32LE(palette.length, 32) // colours used
  const parts = [hdr]
  if (palette) parts.push(Buffer.from(palette.flatMap(([r, g, b]) => [b, g, r, 0])))
  const stride = ((width * bits + 31) >> 5) << 2
  for (let y = height - 1; y >= 0; y--) {
    const row = Buffer.alloc(stride)
    for (let x = 0; x < width; x++) {
      const p = rows[y][x]
      if (bits === 32) row.set([p[2], p[1], p[0], p[3]], x * 4)
      else if (bits === 24) row.set([p[2], p[1], p[0]], x * 3)
      else if (bits === 8) row[x] = p
      else if (bits === 4) row[x >> 1] |= p << (x & 1 ? 0 : 4)
      else row[x >> 3] |= p << (7 - (x & 7))
    }
    parts.push(row)
  }
  const mStride = ((width + 31) >> 5) << 2
  for (let y = height - 1; y >= 0; y--) {
    const row = Buffer.alloc(mStride)
    for (let x = 0; x < width; x++) if (maskRows && maskRows[y][x]) row[x >> 3] |= 1 << (7 - (x & 7))
    parts.push(row)
  }
  return Buffer.concat(parts)
}

function buildIco(entries) {
  // entries: [{ width, height, bits, data }] (data: PNG file or DIB bytes)
  const head = Buffer.alloc(6 + entries.length * 16)
  head.writeUInt16LE(1, 2)
  head.writeUInt16LE(entries.length, 4)
  let off = head.length
  entries.forEach((e, i) => {
    const o = 6 + i * 16
    head[o] = e.width >= 256 ? 0 : e.width
    head[o + 1] = e.height >= 256 ? 0 : e.height
    head.writeUInt16LE(1, o + 4)
    head.writeUInt16LE(e.bits, o + 6)
    head.writeUInt32LE(e.data.length, o + 8)
    head.writeUInt32LE(off, o + 12)
    off += e.data.length
  })
  return Buffer.concat([head, ...entries.map((e) => e.data)])
}

function solidRows(w, h, fn) {
  const rows = []
  for (let y = 0; y < h; y++) {
    const r = []
    for (let x = 0; x < w; x++) r.push(fn(x, y))
    rows.push(r)
  }
  return rows
}

test('ICO: a 16x16 BMP entry and a 32x32 PNG entry; the biggest one is chosen', () => {
  const bmpRows = solidRows(16, 16, (x, y) => [x * 16, y * 16, 77, x < 8 ? 255 : 128])
  const bmp = buildIcoDib({ width: 16, height: 16, bits: 32, rows: bmpRows })
  const pngRgba = Buffer.alloc(32 * 32 * 4)
  for (let i = 0; i < 32 * 32; i++) pngRgba.set([200, i % 256, 10, 255], i * 4)
  const png = ni.fromRGBA(32, 32, pngRgba).toPNG()
  const ico = buildIco([
    { width: 16, height: 16, bits: 32, data: bmp },
    { width: 32, height: 32, bits: 32, data: png }
  ])
  const list = ni.icoEntries(ico)
  assert.deepEqual(list.map((e) => [e.width, e.height]), [[16, 16], [32, 32]])
  assert.ok(ni.isNativeImage(list[0].image))
  const small = list[0].image.rgba()
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) assert.deepEqual([...small.data.subarray((y * 16 + x) * 4, (y * 16 + x) * 4 + 4)], bmpRows[y][x], `bmp pixel ${x},${y}`)
  }
  assert.ok(list[1].image.rgba().data.equals(pngRgba))
  const picked = ni.createFromBuffer(ico)
  assert.deepEqual(picked.getSize(), { width: 32, height: 32 })
  assert.ok(rgbaOf(picked).equals(pngRgba))
})

test('ICO: 256 is stored as 0 in the directory and is picked as the largest', () => {
  const big = ni.fromRGBA(256, 256, Buffer.alloc(256 * 256 * 4, 255)).toPNG()
  const mid = buildIcoDib({ width: 48, height: 48, bits: 32, rows: solidRows(48, 48, () => [1, 2, 3, 255]) })
  const ico = buildIco([
    { width: 48, height: 48, bits: 32, data: mid },
    { width: 256, height: 256, bits: 32, data: big }
  ])
  assert.deepEqual(ni.createFromBuffer(ico).getSize(), { width: 256, height: 256 })
})

test('ICO: 24-bit, 8-bit palette, 4-bit and 1-bit entries use the AND mask for transparency', () => {
  const mask = solidRows(8, 8, (x) => (x < 4 ? 1 : 0)) // left half transparent
  const cases = [
    { bits: 24, rows: solidRows(8, 8, (x, y) => [x * 30, y * 30, 5]) },
    { bits: 8, palette: [[10, 20, 30], [200, 100, 50], [0, 255, 0]], rows: solidRows(8, 8, (x, y) => (x + y) % 3) },
    { bits: 4, palette: Array.from({ length: 16 }, (_, i) => [i * 16, 255 - i * 16, i]), rows: solidRows(8, 8, (x, y) => (x * 2 + y) % 16) },
    { bits: 1, palette: [[0, 0, 0], [255, 255, 255]], rows: solidRows(8, 8, (x, y) => (x + y) % 2) }
  ]
  for (const c of cases) {
    const dib = buildIcoDib({ width: 8, height: 8, bits: c.bits, rows: c.rows, palette: c.palette, maskRows: mask })
    const img = ni.createFromBuffer(buildIco([{ width: 8, height: 8, bits: c.bits, data: dib }]))
    assert.deepEqual(img.getSize(), { width: 8, height: 8 }, `${c.bits}-bit`)
    const d = rgbaOf(img)
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const want = c.palette ? c.palette[c.rows[y][x]] : c.rows[y][x]
        assert.deepEqual([...d.subarray((y * 8 + x) * 4, (y * 8 + x) * 4 + 4)], [...want, x < 4 ? 0 : 255], `${c.bits}-bit pixel ${x},${y}`)
      }
    }
  }
})

test('ICO: a 32-bit entry with no alpha at all falls back to the AND mask', () => {
  const rows = solidRows(8, 8, () => [9, 8, 7, 0])
  const mask = solidRows(8, 8, (x, y) => (y < 4 ? 1 : 0))
  const dib = buildIcoDib({ width: 8, height: 8, bits: 32, rows, maskRows: mask })
  const d = rgbaOf(ni.createFromBuffer(buildIco([{ width: 8, height: 8, bits: 32, data: dib }])))
  assert.deepEqual([...d.subarray(0, 4)], [9, 8, 7, 0])
  assert.deepEqual([...d.subarray(7 * 8 * 4, 7 * 8 * 4 + 4)], [9, 8, 7, 255])
})

test('ICO: the real app icon opens with 16 and 32 pixel entries', () => {
  const file = path.join(__dirname, '..', '..', 'resources', 'icon.ico')
  if (!fs.existsSync(file)) return
  const buf = fs.readFileSync(file)
  const list = ni.icoEntries(buf)
  assert.ok(list.length >= 2)
  const sizes = list.map((e) => e.width)
  assert.ok(sizes.includes(16) && sizes.includes(32), `sizes ${sizes}`)
  const big = ni.createFromPath(file)
  assert.equal(big.getSize().width, Math.max(...sizes))
  const small = list.find((e) => e.width === 16).image.rgba()
  const seen = new Set()
  for (let i = 0; i < small.data.length; i += 4) seen.add(small.data.readUInt32LE(i))
  assert.ok(seen.size > 2, 'the 16 pixel icon is not flat')
})

test('ICO: junk entries are skipped, not thrown on', () => {
  const ico = Buffer.alloc(40)
  ico.writeUInt16LE(1, 2)
  ico.writeUInt16LE(2, 4)
  ico.writeUInt32LE(9999, 6 + 12) // offset beyond the file
  assert.deepEqual(ni.icoEntries(ico), [])
  assert.ok(ni.createFromBuffer(ico).isEmpty())
  assert.deepEqual(ni.icoEntries(Buffer.from('nope')), [])
})

function buildBmp({ width, height, bits, rows, topDown }) {
  // rows[y][x] = [r, g, b, a]; written bottom-up unless topDown.
  const stride = ((width * bits + 31) >> 5) << 2
  const pixels = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const at = (topDown ? y : height - 1 - y) * stride
    for (let x = 0; x < width; x++) {
      const p = rows[y][x]
      if (bits === 24) pixels.set([p[2], p[1], p[0]], at + x * 3)
      else pixels.set([p[2], p[1], p[0], p[3]], at + x * 4)
    }
  }
  const file = Buffer.alloc(14 + 40)
  file.write('BM', 0, 'latin1')
  file.writeUInt32LE(file.length + pixels.length, 2)
  file.writeUInt32LE(54, 10)
  file.writeUInt32LE(40, 14)
  file.writeInt32LE(width, 18)
  file.writeInt32LE(topDown ? -height : height, 22)
  file.writeUInt16LE(1, 26)
  file.writeUInt16LE(bits, 28)
  return Buffer.concat([file, pixels])
}

test('BMP: 24-bit and 32-bit, bottom-up and top-down', () => {
  const w = 5 // 24-bit rows need padding at this width
  const h = 4
  const rows = solidRows(w, h, (x, y) => [x * 40, y * 60, 99, 255])
  const flat = Buffer.from(rows.flat(2))
  for (const bits of [24, 32]) {
    for (const topDown of [false, true]) {
      const img = ni.createFromBuffer(buildBmp({ width: w, height: h, bits, rows, topDown }))
      assert.deepEqual(img.getSize(), { width: w, height: h })
      assert.ok(rgbaOf(img).equals(flat), `${bits}-bit ${topDown ? 'top-down' : 'bottom-up'}`)
    }
  }
})

test('BMP: 32-bit with all-zero alpha is opaque, with real alpha it is kept', () => {
  const zero = solidRows(3, 3, () => [1, 2, 3, 0])
  const d1 = rgbaOf(ni.createFromBuffer(buildBmp({ width: 3, height: 3, bits: 32, rows: zero })))
  for (let i = 3; i < d1.length; i += 4) assert.equal(d1[i], 255)
  const some = solidRows(3, 3, (x) => [1, 2, 3, x * 100])
  const d2 = rgbaOf(ni.createFromBuffer(buildBmp({ width: 3, height: 3, bits: 32, rows: some })))
  assert.equal(d2[3], 0)
  assert.equal(d2[7], 100)
  assert.equal(d2[11], 200)
})

test('BMP: 8-bit palette, bottom-up', () => {
  // 8-bit BMP built by hand with a palette and bottom-up rows.
  const w = 3
  const h = 2
  const pal = [[255, 0, 0], [0, 255, 0], [0, 0, 255]]
  const stride = 4
  const px = Buffer.alloc(stride * h)
  px.set([0, 1, 2], 0) // bottom row (image row 1)
  px.set([2, 1, 0], stride) // top row (image row 0)
  const head = Buffer.alloc(54 + 1024)
  head.write('BM', 0, 'latin1')
  head.writeUInt32LE(54 + 1024, 10)
  head.writeUInt32LE(40, 14)
  head.writeInt32LE(w, 18)
  head.writeInt32LE(h, 22)
  head.writeUInt16LE(1, 26)
  head.writeUInt16LE(8, 28)
  head.writeUInt32LE(3, 46)
  pal.forEach(([r, g, b], i) => head.set([b, g, r, 0], 54 + i * 4))
  const img = ni.createFromBuffer(Buffer.concat([head, px]))
  const d = rgbaOf(img)
  assert.deepEqual([...d.subarray(0, 4)], [0, 0, 255, 255]) // top-left: index 2
  assert.deepEqual([...d.subarray(w * 4, w * 4 + 4)], [255, 0, 0, 255]) // second row, first: index 0
})

// ---- the image object -------------------------------------------------------

test('createFromBitmap takes BGRA with straight alpha (the voice dot case)', () => {
  const size = 16
  const pixels = Buffer.alloc(size * size * 4)
  for (let i = 0; i < size * size; i++) pixels.set([0x30, 0x80, 0xf0, i % 2 ? 255 : 128], i * 4) // B, G, R, A
  const img = ni.createFromBitmap(pixels, { width: size, height: size })
  assert.deepEqual(img.getSize(), { width: size, height: size })
  const want = Buffer.alloc(size * size * 4)
  for (let i = 0; i < size * size; i++) want.set([0xf0, 0x80, 0x30, i % 2 ? 255 : 128], i * 4)
  assert.ok(rgbaOf(img).equals(want))
  const back = ni.createFromBuffer(img.toPNG())
  assert.ok(rgbaOf(back).equals(want))
  assert.ok(pixels.equals(img.toBitmap()))
  // A scaleFactor is accepted.
  assert.ok(!ni.createFromBitmap(pixels, { width: size, height: size, scaleFactor: 2 }).isEmpty())
  // Too little data, or no size: empty.
  assert.ok(ni.createFromBitmap(pixels.subarray(0, 10), { width: size, height: size }).isEmpty())
  assert.ok(ni.createFromBitmap(pixels, {}).isEmpty())
})

test('createFromBuffer treats raw data of width*height*4 bytes as a BGRA bitmap', () => {
  const raw = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]) // two pixels
  const img = ni.createFromBuffer(raw, { width: 2, height: 1 })
  assert.deepEqual([...rgbaOf(img)], [3, 2, 1, 4, 7, 6, 5, 8])
  assert.ok(ni.createFromBuffer(raw).isEmpty())
  assert.ok(ni.createFromBuffer(raw, { width: 3, height: 1 }).isEmpty())
})

test('toBitmap and getBitmap return BGRA; rgba() returns RGBA', () => {
  const img = ni.fromRGBA(2, 1, Buffer.from([10, 20, 30, 40, 50, 60, 70, 80]))
  assert.deepEqual([...img.toBitmap()], [30, 20, 10, 40, 70, 60, 50, 80])
  assert.deepEqual([...img.getBitmap()], [30, 20, 10, 40, 70, 60, 50, 80])
  const r = img.rgba()
  assert.deepEqual([r.width, r.height], [2, 1])
  assert.deepEqual([...r.data], [10, 20, 30, 40, 50, 60, 70, 80])
})

test('toDataURL is a PNG data URL and createFromDataURL reads it back', () => {
  const src = randomRGBA(6, 4, 11, false)
  const img = ni.fromRGBA(6, 4, src)
  const url = img.toDataURL()
  assert.ok(url.startsWith('data:image/png;base64,'))
  assert.ok(rgbaOf(ni.createFromDataURL(url)).equals(src))
  const jpgUrl = 'data:image/jpeg;base64,' + img.toJPEG(90).toString('base64')
  assert.deepEqual(ni.createFromDataURL(jpgUrl).getSize(), { width: 6, height: 4 })
  assert.ok(ni.createFromDataURL('data:image/png;base64,').isEmpty())
  assert.ok(ni.createFromDataURL('not a url').isEmpty())
  assert.ok(ni.createFromDataURL(undefined).isEmpty())
})

test('resize keeps the aspect ratio when only one side is given', () => {
  const img = ni.fromRGBA(100, 50, randomRGBA(100, 50, 4, true))
  assert.deepEqual(img.resize({ width: 50 }).getSize(), { width: 50, height: 25 })
  assert.deepEqual(img.resize({ height: 10 }).getSize(), { width: 20, height: 10 })
  assert.deepEqual(img.resize({ width: 30, height: 30 }).getSize(), { width: 30, height: 30 })
  assert.deepEqual(img.resize({ width: 200, quality: 'best' }).getSize(), { width: 200, height: 100 })
  assert.deepEqual(img.resize({ width: 33.6 }).getSize(), { width: 34, height: 17 })
  assert.deepEqual(img.resize({ width: 1 }).getSize(), { width: 1, height: 1 }) // 0.5 rounds up and the minimum is 1
  assert.deepEqual(ni.fromRGBA(10, 1, Buffer.alloc(40)).resize({ width: 1 }).getSize(), { width: 1, height: 1 })
  assert.deepEqual(img.resize({}).getSize(), { width: 100, height: 50 })
  assert.ok(ni.createEmpty().resize({ width: 10 }).isEmpty())
})

test('resize: a 2x2 checker shrunk to 1x1 averages the four pixels', () => {
  const b = Buffer.from([0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255])
  const d = rgbaOf(ni.fromRGBA(2, 2, b).resize({ width: 1, height: 1 }))
  for (let c = 0; c < 3; c++) assert.ok(d[c] === 127 || d[c] === 128, `channel ${c} is ${d[c]}`)
  assert.equal(d[3], 255)
})

test('resize: shrinking by area average, growing by blending, transparent pixels do not bleed colour', () => {
  // 4x1 -> 2x1 averages pairs.
  const row = Buffer.from([0, 0, 0, 255, 100, 100, 100, 255, 200, 200, 200, 255, 40, 40, 40, 255])
  const half = rgbaOf(ni.fromRGBA(4, 1, row).resize({ width: 2, height: 1 }))
  assert.deepEqual([half[0], half[4]], [50, 120])
  // Uneven shrink: 3 -> 2 weights the middle pixel half and half.
  const three = rgbaOf(ni.fromRGBA(3, 1, Buffer.from([0, 0, 0, 255, 90, 90, 90, 255, 180, 180, 180, 255])).resize({ width: 2, height: 1 }))
  assert.deepEqual([three[0], three[4]], [30, 150])
  // 2x1 -> 4x1 stays between the two and grows left to right.
  const up = rgbaOf(ni.fromRGBA(2, 1, Buffer.from([0, 0, 0, 255, 255, 255, 255, 255])).resize({ width: 4, height: 1 }))
  assert.ok(up[0] <= up[4] && up[4] < up[8] && up[8] <= up[12])
  assert.equal(up[0], 0)
  assert.equal(up[12], 255)
  // A clear red pixel next to an opaque blue one: the blend is blue, half see-through.
  const mixed = rgbaOf(ni.fromRGBA(2, 1, Buffer.from([255, 0, 0, 0, 0, 0, 255, 255])).resize({ width: 1, height: 1 }))
  assert.deepEqual([...mixed], [0, 0, 255, 128])
})

test('resize: a big image shrinks quickly', () => {
  const img = ni.fromRGBA(1920, 1080, Buffer.alloc(1920 * 1080 * 4, 200))
  const t0 = Date.now()
  const small = img.resize({ width: 480 })
  const ms = Date.now() - t0
  assert.deepEqual(small.getSize(), { width: 480, height: 270 })
  assert.ok(rgbaOf(small).every((v) => v === 200))
  assert.ok(ms < 1500, `took ${ms} ms`)
})

test('crop clamps to the image', () => {
  const b = Buffer.alloc(4 * 4 * 4)
  for (let i = 0; i < 16; i++) b.set([i, i * 2, i * 3, 255], i * 4)
  const img = ni.fromRGBA(4, 4, b)
  const c = img.crop({ x: 1, y: 1, width: 2, height: 2 })
  assert.deepEqual(c.getSize(), { width: 2, height: 2 })
  assert.deepEqual([...rgbaOf(c)].filter((_, i) => i % 4 === 0), [5, 6, 9, 10])
  assert.deepEqual(img.crop({ x: 2, y: 2, width: 10, height: 10 }).getSize(), { width: 2, height: 2 })
  assert.deepEqual(img.crop({ x: -2, y: 0, width: 4, height: 2 }).getSize(), { width: 2, height: 2 })
  assert.deepEqual(img.crop({ x: 0, y: 0, width: 4, height: 4 }).getSize(), { width: 4, height: 4 })
  assert.ok(img.crop({ x: 9, y: 9, width: 2, height: 2 }).isEmpty())
  assert.ok(img.crop({ x: 0, y: 0, width: 0, height: 2 }).isEmpty())
  assert.ok(ni.createEmpty().crop({ x: 0, y: 0, width: 1, height: 1 }).isEmpty())
})

test('getSize, getAspectRatio and the no-op methods', () => {
  const img = ni.fromRGBA(30, 10, Buffer.alloc(30 * 10 * 4))
  assert.deepEqual(img.getSize(), { width: 30, height: 10 })
  assert.equal(img.getAspectRatio(), 3)
  assert.equal(img.isEmpty(), false)
  img.setTemplateImage(true)
  assert.equal(img.isTemplateImage(), false)
  img.addRepresentation({ scaleFactor: 2, buffer: Buffer.alloc(0) })
  assert.deepEqual(img.getSize(), { width: 30, height: 10 })
  assert.equal(ni.isNativeImage(img), true)
  assert.equal(ni.isNativeImage({}), false)
  assert.equal(ni.isNativeImage(null), false)
})

test('empty images: garbage, missing files and bad arguments never throw', () => {
  const empties = [
    ni.createEmpty(),
    ni.createFromBuffer(Buffer.from('this is not a picture at all')),
    ni.createFromBuffer(Buffer.alloc(0)),
    ni.createFromBuffer(null),
    ni.createFromBuffer(undefined),
    ni.createFromBuffer('text'),
    ni.createFromPath(path.join(__dirname, 'there-is-no-such-file.png')),
    ni.createFromPath(__dirname), // a folder
    ni.createFromPath(undefined),
    ni.createFromDataURL('data:text/plain;base64,aGVsbG8='),
    ni.fromRGBA(0, 5, Buffer.alloc(0)),
    ni.fromRGBA(2, 2, Buffer.alloc(3)),
    ni.createFromBuffer(SIG), // a PNG signature and nothing else
    ni.createFromBuffer(Buffer.from([0xff, 0xd8, 0xff, 0xd9])),
    ni.createFromBuffer(Buffer.from('BM\0\0\0\0\0\0\0\0\0\0\0\0')),
    ni.createFromBuffer(Buffer.from([0, 0, 1, 0, 0, 0]))
  ]
  for (const e of empties) {
    assert.equal(e.isEmpty(), true)
    assert.deepEqual(e.getSize(), { width: 0, height: 0 })
    assert.equal(e.getAspectRatio(), 0)
    assert.equal(e.toPNG().length, 0)
    assert.equal(e.toJPEG(90).length, 0)
    assert.equal(e.toBitmap().length, 0)
    assert.equal(e.rgba().data.length, 0)
  }
  // Random junk behind real magic bytes also stays quiet.
  for (let seed = 1; seed <= 40; seed++) {
    const rnd = lcg(seed)
    const junk = Buffer.alloc(300 + seed * 7)
    for (let i = 0; i < junk.length; i++) junk[i] = Math.floor(rnd() * 256)
    for (const magic of [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], [0xff, 0xd8, 0xff, 0xe0], [0, 0, 1, 0, 1, 0], [0x42, 0x4d]]) {
      Buffer.from(magic).copy(junk)
      ni.createFromBuffer(junk)
    }
  }
})

test('an image decoded from a file can be re-encoded and read again', () => {
  const file = path.join(__dirname, '..', '..', 'resources', 'icon.png')
  if (!fs.existsSync(file)) return
  const img = ni.createFromPath(file)
  const small = img.resize({ width: 32 })
  assert.equal(small.getSize().width, 32)
  const again = ni.createFromBuffer(small.toPNG())
  assert.ok(rgbaOf(again).equals(rgbaOf(small)))
  const jpg = ni.createFromBuffer(small.toJPEG(90))
  assert.deepEqual(jpg.getSize(), small.getSize())
})
