// Reads a zip file's table of contents (its central directory) without unpacking anything, so the
// quarantine can check an archive's limits: how many entries, how big unpacked, paths that would
// escape the folder ("zip slip"), archives inside it, encrypted entries. Our own code from the
// published zip format (PKWARE APPNOTE); zip64 sizes are read from their extra field.
// Pure. tests/collabScan.test.mjs.

export interface ZipEntry {
  name: string
  size: number // unpacked
  packed: number
  encrypted: boolean
  isDir: boolean
}

export type ZipListing = { ok: true; entries: ZipEntry[]; truncated: boolean } | { ok: false; why: string }

const EOCD = 0x06054b50
const CEN = 0x02014b50

export function readZipDirectory(buf: Uint8Array, maxEntries = 100_000): ZipListing {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const u32 = (o: number) => view.getUint32(o, true)
  const u16 = (o: number) => view.getUint16(o, true)
  // The end record is in the last 64 KB + 22 bytes.
  let end = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65_535); i--) if (u32(i) === EOCD) {
    end = i
    break
  }
  if (end < 0) return { ok: false, why: 'not a readable zip (no table of contents)' }
  let count = u16(end + 10)
  let dirOffset = u32(end + 16)
  // Zip64: the locator sits just before the end record.
  if ((count === 0xffff || dirOffset === 0xffffffff) && end >= 20 && u32(end - 20) === 0x07064b50) {
    const z64 = Number(view.getBigUint64(end - 12, true))
    if (z64 + 56 <= buf.length && u32(z64) === 0x06064b50) {
      count = Number(view.getBigUint64(z64 + 32, true))
      dirOffset = Number(view.getBigUint64(z64 + 48, true))
    }
  }
  const entries: ZipEntry[] = []
  let p = dirOffset
  const dec = new TextDecoder('utf-8')
  for (let n = 0; n < count; n++) {
    if (entries.length >= maxEntries) return { ok: true, entries, truncated: true }
    if (p + 46 > buf.length || u32(p) !== CEN) return { ok: false, why: 'its table of contents is damaged' }
    const flags = u16(p + 8)
    let packed = u32(p + 20)
    let size = u32(p + 24)
    const nameLen = u16(p + 28)
    const extraLen = u16(p + 30)
    const commentLen = u16(p + 32)
    if (p + 46 + nameLen + extraLen > buf.length) return { ok: false, why: 'its table of contents is damaged' }
    const name = dec.decode(buf.subarray(p + 46, p + 46 + nameLen))
    // Zip64 extra field (id 1) carries the real sizes when the 32-bit ones are full.
    let e = p + 46 + nameLen
    const extraEnd = e + extraLen
    while (e + 4 <= extraEnd) {
      const id = u16(e)
      const len = u16(e + 2)
      if (id === 1) {
        let q = e + 4
        if (size === 0xffffffff && q + 8 <= e + 4 + len) {
          size = Number(view.getBigUint64(q, true))
          q += 8
        }
        if (packed === 0xffffffff && q + 8 <= e + 4 + len) packed = Number(view.getBigUint64(q, true))
      }
      e += 4 + len
    }
    entries.push({ name, size, packed, encrypted: (flags & 1) === 1, isDir: name.endsWith('/') })
    p += 46 + nameLen + extraLen + commentLen
  }
  return { ok: true, entries, truncated: false }
}
