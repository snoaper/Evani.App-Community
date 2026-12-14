// A small read-only LevelDB reader: enough to read a browser extension's
// storage (Chrome and Edge keep each extension's chrome.storage.local in a
// LevelDB folder, "Local Extension Settings/<extension id>"). It reads the
// write-ahead log (*.log) and the sorted tables (*.ldb, *.sst, Snappy or
// uncompressed blocks) and keeps the newest value of each key, so a key the
// browser deleted reads as gone. It never writes, and never needs the
// browser's lock: it works on the bytes the caller read.
//
// No Electron or Node imports: tests load it directly.

export interface LevelEntry {
  key: string
  value: string | null // null: deleted
  seq: number // LevelDB sequence number (higher is newer)
}

const decoder = new TextDecoder('utf-8', { fatal: false })
const text = (b: Uint8Array) => decoder.decode(b)

// ---- Varints ----

function varint(buf: Uint8Array, pos: number): [number, number] {
  let result = 0
  let shift = 0
  for (let i = 0; i < 10; i++) {
    if (pos >= buf.length) throw new Error('truncated varint')
    const b = buf[pos++]
    result += (b & 0x7f) * 2 ** shift
    if (!(b & 0x80)) return [result, pos]
    shift += 7
  }
  throw new Error('bad varint')
}

const u32 = (b: Uint8Array, p: number) => (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16)) + b[p + 3] * 0x1000000
const u64 = (b: Uint8Array, p: number) => u32(b, p) + u32(b, p + 4) * 0x100000000

// ---- Snappy (block format) ----

export function snappyDecompress(src: Uint8Array): Uint8Array {
  let [length, pos] = varint(src, 0)
  const out = new Uint8Array(length)
  let o = 0
  while (pos < src.length) {
    const tag = src[pos++]
    const kind = tag & 3
    if (kind === 0) {
      let len = tag >> 2
      if (len >= 60) {
        const bytes = len - 59
        len = 0
        for (let i = 0; i < bytes; i++) len += src[pos + i] * 2 ** (8 * i)
        pos += bytes
      }
      len += 1
      if (pos + len > src.length || o + len > length) throw new Error('bad snappy literal')
      out.set(src.subarray(pos, pos + len), o)
      pos += len
      o += len
      continue
    }
    let len: number
    let offset: number
    if (kind === 1) {
      len = ((tag >> 2) & 7) + 4
      offset = ((tag >> 5) << 8) | src[pos++]
    } else if (kind === 2) {
      len = (tag >> 2) + 1
      offset = src[pos] | (src[pos + 1] << 8)
      pos += 2
    } else {
      len = (tag >> 2) + 1
      offset = u32(src, pos)
      pos += 4
    }
    if (!offset || offset > o || o + len > length) throw new Error('bad snappy copy')
    for (let i = 0; i < len; i++, o++) out[o] = out[o - offset]
  }
  if (o !== length) throw new Error('short snappy block')
  return out
}

// ---- The log (*.log): 32 KB blocks of records, each record a WriteBatch ----

const BLOCK = 32768

export function readLogFile(buf: Uint8Array): LevelEntry[] {
  const entries: LevelEntry[] = []
  let pending: Uint8Array[] = []
  let pos = 0
  while (pos + 7 <= buf.length) {
    const left = BLOCK - (pos % BLOCK)
    if (left < 7) {
      pos += left
      continue
    }
    const len = buf[pos + 4] | (buf[pos + 5] << 8)
    const type = buf[pos + 6]
    if (type === 0 || pos + 7 + len > buf.length) {
      pos += left // padding or a torn tail: skip the rest of this block
      continue
    }
    const data = buf.subarray(pos + 7, pos + 7 + len)
    pos += 7 + len
    if (type === 1) batch(data, entries)
    else if (type === 2) pending = [data]
    else if (type === 3) pending.push(data)
    else if (type === 4 && pending.length) {
      pending.push(data)
      const all = new Uint8Array(pending.reduce((n, p) => n + p.length, 0))
      let o = 0
      for (const p of pending) {
        all.set(p, o)
        o += p.length
      }
      pending = []
      batch(all, entries)
    }
  }
  return entries
}

function batch(b: Uint8Array, out: LevelEntry[]): void {
  if (b.length < 12) return
  const seq = u64(b, 0)
  const count = u32(b, 8)
  let pos = 12
  try {
    for (let i = 0; i < count && pos < b.length; i++) {
      const tag = b[pos++]
      let klen: number
      ;[klen, pos] = varint(b, pos)
      const key = text(b.subarray(pos, pos + klen))
      pos += klen
      if (tag === 1) {
        let vlen: number
        ;[vlen, pos] = varint(b, pos)
        out.push({ key, value: text(b.subarray(pos, pos + vlen)), seq: seq + i })
        pos += vlen
      } else if (tag === 0) {
        out.push({ key, value: null, seq: seq + i })
      } else return
    }
  } catch {
    // A torn batch: keep what was read.
  }
}

// ---- Sorted tables (*.ldb / *.sst) ----

function blockAt(buf: Uint8Array, offset: number, size: number): Uint8Array {
  if (offset + size + 5 > buf.length) throw new Error('block past the end')
  const raw = buf.subarray(offset, offset + size)
  const type = buf[offset + size]
  if (type === 0) return raw
  if (type === 1) return snappyDecompress(raw)
  throw new Error(`unknown block compression ${type}`)
}

function blockEntries(block: Uint8Array): { key: Uint8Array; value: Uint8Array }[] {
  const restarts = u32(block, block.length - 4)
  const end = block.length - 4 - restarts * 4
  const out: { key: Uint8Array; value: Uint8Array }[] = []
  let pos = 0
  let last = new Uint8Array(0)
  while (pos < end) {
    let shared: number, unshared: number, vlen: number
    ;[shared, pos] = varint(block, pos)
    ;[unshared, pos] = varint(block, pos)
    ;[vlen, pos] = varint(block, pos)
    const key = new Uint8Array(shared + unshared)
    key.set(last.subarray(0, shared))
    key.set(block.subarray(pos, pos + unshared), shared)
    pos += unshared
    out.push({ key, value: block.subarray(pos, pos + vlen) })
    pos += vlen
    last = key
  }
  return out
}

const TABLE_MAGIC = [0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb]

export function readTableFile(buf: Uint8Array): LevelEntry[] {
  if (buf.length < 48) return []
  const footer = buf.subarray(buf.length - 48)
  if (!TABLE_MAGIC.every((b, i) => footer[40 + i] === b)) return []
  let pos = 0
  ;[, pos] = varint(footer, pos) // metaindex offset
  ;[, pos] = varint(footer, pos) // metaindex size
  let indexOffset: number, indexSize: number
  ;[indexOffset, pos] = varint(footer, pos)
  ;[indexSize] = varint(footer, pos)
  const out: LevelEntry[] = []
  for (const { value: handle } of blockEntries(blockAt(buf, indexOffset, indexSize))) {
    try {
      const [offset, p] = varint(handle, 0)
      const [size] = varint(handle, p)
      for (const { key, value } of blockEntries(blockAt(buf, offset, size))) {
        if (key.length < 8) continue
        const tail = u64(key, key.length - 8)
        const type = key[key.length - 8]
        const seq = Math.floor(tail / 256)
        out.push({ key: text(key.subarray(0, key.length - 8)), value: type === 1 ? text(value) : null, seq })
      }
    } catch {
      // A damaged block: skip it, keep the rest.
    }
  }
  return out
}

// The newest value of each key (deleted keys left out).
export function latestValues(entries: LevelEntry[]): Map<string, { value: string; seq: number }> {
  const newest = new Map<string, LevelEntry>()
  for (const e of entries) {
    const had = newest.get(e.key)
    if (!had || e.seq >= had.seq) newest.set(e.key, e)
  }
  const out = new Map<string, { value: string; seq: number }>()
  for (const [k, e] of newest) if (e.value !== null) out.set(k, { value: e.value, seq: e.seq })
  return out
}
