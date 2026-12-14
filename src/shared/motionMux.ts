// Our own MP4 and WebM muxers for the Motion tab's export (src/renderer/src/motion/). WebCodecs
// encodes the frames and the sound; these functions put the encoded chunks into a file a player
// opens: MP4 (H.264 + AAC or Opus, moov before mdat so it starts playing at once) and WebM
// (VP9/VP8 + Opus, Clusters that start on keyframes, Cues for seeking). The readers at the end
// (readMp4Boxes, inspectMp4, readEbml, inspectWebm) parse what we write back into plain objects,
// for the tests and the export check. Pure: no DOM, no Electron, no outside code.
// tests/motionMux.test.mjs.

export interface MuxChunk { data: Uint8Array; timestampUs: number; durationUs: number; key: boolean }
// The colour standard the encoder turned the RGB pictures into YUV with (ISO/IEC 23091-2 code
// points), written into the file (MP4 'colr', WebM Colour) so players and editors turn it back
// into the same colours. Some H.264 encoders (Edge's) don't say it in the stream; untold, many
// tools guess the older SD standard and saturated colours shift.
export interface MuxColor { primaries: number; transfer: number; matrix: number; fullRange: boolean }
export interface MuxVideo { codec: 'avc' | 'vp9' | 'vp8'; width: number; height: number; fps: number; description?: Uint8Array /* avcC for avc */; color?: MuxColor; chunks: MuxChunk[] }
export interface MuxAudio {
  codec: 'aac' | 'opus'
  sampleRate: number
  channels: number
  description?: Uint8Array /* AudioSpecificConfig for aac; OpusHead for opus if the encoder gives one */
  chunks: MuxChunk[]
  // AAC only: the encoder's priming, in samples (the silence a decoder gives before the first real
  // sample, about 1024-2112 at 48 kHz, ~21-44 ms). Written as an MP4 edit list (edts/elst with
  // media_time = delay), so players start the sound on its first real sample, in step with the
  // picture. 0 or unset: no edit list.
  delay?: number
}

// ---- byte lists: a file is built as a list of pieces and joined once at the end, so the encoded
// frames are copied a single time however deep the boxes nest.

type Bytes = Uint8Array[]

function lenOf(b: Bytes): number {
  let n = 0
  for (const p of b) n += p.length
  return n
}

function joinBytes(b: Bytes): Uint8Array {
  const out = new Uint8Array(lenOf(b))
  let at = 0
  for (const p of b) {
    out.set(p, at)
    at += p.length
  }
  return out
}

function flat(parts: Bytes[]): Bytes {
  const out: Bytes = []
  for (const part of parts) for (const p of part) out.push(p)
  return out
}

class Writer {
  private buf = new Uint8Array(64)
  private view = new DataView(this.buf.buffer)
  n = 0
  private room(k: number): void {
    if (this.n + k <= this.buf.length) return
    let size = this.buf.length * 2
    while (size < this.n + k) size *= 2
    const next = new Uint8Array(size)
    next.set(this.buf.subarray(0, this.n))
    this.buf = next
    this.view = new DataView(next.buffer)
  }
  u8(v: number): this { this.room(1); this.buf[this.n++] = v & 0xff; return this }
  u16(v: number): this { this.room(2); this.view.setUint16(this.n, v & 0xffff); this.n += 2; return this }
  i16(v: number): this { this.room(2); this.view.setInt16(this.n, v); this.n += 2; return this }
  u24(v: number): this { return this.u8(v >>> 16).u16(v & 0xffff) }
  u32(v: number): this { this.room(4); this.view.setUint32(this.n, v >>> 0); this.n += 4; return this }
  u64(v: number): this { this.room(8); this.view.setUint32(this.n, Math.floor(v / 2 ** 32)); this.view.setUint32(this.n + 4, v >>> 0); this.n += 8; return this }
  f64(v: number): this { this.room(8); this.view.setFloat64(this.n, v); this.n += 8; return this }
  zeros(k: number): this { this.room(k); this.buf.fill(0, this.n, this.n + k); this.n += k; return this }
  bytes(b: Uint8Array): this { this.room(b.length); this.buf.set(b, this.n); this.n += b.length; return this }
  ascii(s: string): this { for (let i = 0; i < s.length; i++) this.u8(s.charCodeAt(i)); return this }
  done(): Uint8Array { return this.buf.slice(0, this.n) }
}

const w = (): Writer => new Writer()

// ---- helpers for audio headers

// The Opus identification header (RFC 7845 section 5.1), little-endian, as WebM's CodecPrivate
// wants it. Used when the encoder hands back no description.
export function opusHead(channels: number, inputSampleRate = 48_000, preSkip = 312, gain = 0): Uint8Array {
  const out = new Uint8Array(19)
  const v = new DataView(out.buffer)
  out.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64]) // "OpusHead"
  out[8] = 1
  out[9] = channels
  v.setUint16(10, preSkip, true)
  v.setUint32(12, inputSampleRate, true)
  v.setInt16(16, gain, true)
  out[18] = 0 // mapping family 0: mono or stereo
  return out
}

export interface OpusHeadInfo { channels: number; preSkip: number; inputSampleRate: number; gain: number; mappingFamily: number }

export function parseOpusHead(b: Uint8Array | undefined): OpusHeadInfo | null {
  if (!b || b.length < 19) return null
  if (String.fromCharCode(...b.subarray(0, 8)) !== 'OpusHead') return null
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength)
  return { channels: b[9], preSkip: v.getUint16(10, true), inputSampleRate: v.getUint32(12, true), gain: v.getInt16(16, true), mappingFamily: b[18] }
}

const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350]

// An AAC-LC AudioSpecificConfig (ISO 14496-3), used when the encoder hands back no description.
export function aacAudioSpecificConfig(sampleRate: number, channels: number): Uint8Array {
  const fi = AAC_RATES.indexOf(sampleRate)
  if (fi < 0) {
    // Explicit frequency: 5 bits type, 4 bits 0xf, 24 bits rate, 4 bits channels, 3 bits zero.
    const bits = (2n << 35n) | (0xfn << 31n) | (BigInt(sampleRate) << 7n) | (BigInt(channels) << 3n)
    const out = new Uint8Array(5)
    for (let i = 0; i < 5; i++) out[i] = Number((bits >> BigInt(8 * (4 - i))) & 0xffn)
    return out
  }
  return new Uint8Array([(2 << 3) | (fi >> 1), ((fi & 1) << 7) | (channels << 3)])
}

// ---- timing shared by both muxers

interface Timed { chunk: MuxChunk; start: number; dur: number } // in the track's ticks

// Chunk timestamps in microseconds turned into ticks of a track timescale. Each timestamp is
// rounded on its own (never a rounded step added up), so frame n stays at round(n * scale / fps).
// The track starts at its first chunk; the last chunk keeps its own duration (or the step before).
function toTicks(chunks: MuxChunk[], scale: number): Timed[] {
  if (!chunks.length) return []
  const base = chunks[0].timestampUs
  const t = chunks.map((c) => Math.round(((c.timestampUs - base) * scale) / 1e6))
  return chunks.map((chunk, i) => {
    let dur: number
    if (i + 1 < chunks.length) dur = t[i + 1] - t[i]
    else {
      const own = Math.round(((chunk.timestampUs - base + Math.max(0, chunk.durationUs || 0)) * scale) / 1e6) - t[i]
      dur = own > 0 ? own : i > 0 ? t[i] - t[i - 1] : Math.max(1, Math.round((Math.max(0, chunk.durationUs || 0) * scale) / 1e6))
    }
    return { chunk, start: t[i], dur: Math.max(0, dur) }
  })
}

function videoTimescale(fps: number): number {
  if (Number.isInteger(fps) && fps > 0 && 90_000 % fps === 0) return 90_000
  return Math.max(1000, Math.round(fps * 1000))
}

// ---- MP4 (ISO BMFF)

function box(type: string, ...kids: Bytes[]): Bytes {
  const body = flat(kids)
  const size = 8 + lenOf(body)
  if (size > 0xffffffff) return [w().u32(1).ascii(type).u64(size + 8).done(), ...body]
  return [w().u32(size).ascii(type).done(), ...body]
}

function fullBox(type: string, version: number, flags: number, payload: Uint8Array, ...kids: Bytes[]): Bytes {
  return box(type, [w().u8(version).u24(flags).bytes(payload).done()], ...kids)
}

const MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000]
function matrix(x: Writer): Writer {
  for (const m of MATRIX) x.u32(m)
  return x
}

interface Mp4Track {
  id: number
  kind: 'vide' | 'soun'
  timescale: number
  samples: Timed[]
  duration: number // ticks
  entry: Bytes // the stsd sample entry
  width?: number
  height?: number
  delay?: number // ticks of media skipped at the start (an edit list)
}

function avcEntry(v: MuxVideo): Bytes {
  if (!v.description || v.description.length < 7) throw new Error('MP4 export needs the H.264 encoder settings (avcC); the encoder gave none.')
  const head = w().zeros(6).u16(1).zeros(16).u16(v.width).u16(v.height).u32(0x00480000).u32(0x00480000).u32(0).u16(1)
  const name = 'Evani.App'
  head.u8(name.length).ascii(name).zeros(31 - name.length).u16(0x0018).i16(-1)
  const colr = v.color ? [box('colr', [w().ascii('nclx').u16(v.color.primaries).u16(v.color.transfer).u16(v.color.matrix).u8(v.color.fullRange ? 0x80 : 0).done()])] : []
  return box('avc1', [head.done()], box('avcC', [v.description]), ...colr)
}

const PRIMARIES: Record<string, number> = { bt709: 1, bt470bg: 5, smpte170m: 6, bt2020: 9, smpte432: 12 }
const TRANSFERS: Record<string, number> = { bt709: 1, smpte170m: 6, linear: 8, 'iec61966-2-1': 13, pq: 16, hlg: 18 }
const MATRICES: Record<string, number> = { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6, 'bt2020-ncl': 9 }

// A WebCodecs VideoColorSpace (what the encoder reports in decoderConfig.colorSpace) as code
// points; a name we don't know is 2 (unspecified). Undefined when the encoder said nothing.
export function muxColorOf(cs: { primaries?: string | null; transfer?: string | null; matrix?: string | null; fullRange?: boolean | null } | null | undefined): MuxColor | undefined {
  if (!cs) return undefined
  const code = (table: Record<string, number>, name?: string | null): number | undefined => (name ? (table[name] ?? 2) : undefined)
  const primaries = code(PRIMARIES, cs.primaries)
  const transfer = code(TRANSFERS, cs.transfer)
  const matrix = code(MATRICES, cs.matrix)
  if (primaries === undefined && transfer === undefined && matrix === undefined) return undefined
  return { primaries: primaries ?? 2, transfer: transfer ?? 2, matrix: matrix ?? 2, fullRange: cs.fullRange === true }
}

function audioEntryHead(channels: number, sampleRate: number): Uint8Array {
  return w().zeros(6).u16(1).zeros(8).u16(channels).u16(16).u16(0).u16(0).u32((sampleRate & 0xffff) * 65536).done()
}

function descriptor(tag: number, body: Uint8Array): Uint8Array {
  const x = w().u8(tag)
  const n = body.length
  // Four-byte size form, as most muxers write it; any reader takes it.
  x.u8(0x80 | ((n >> 21) & 0x7f)).u8(0x80 | ((n >> 14) & 0x7f)).u8(0x80 | ((n >> 7) & 0x7f)).u8(n & 0x7f)
  return x.bytes(body).done()
}

function aacEntry(a: MuxAudio, samples: Timed[], seconds: number): Bytes {
  const asc = a.description && a.description.length >= 2 ? a.description : aacAudioSpecificConfig(a.sampleRate, a.channels)
  let total = 0
  let biggest = 0
  for (const s of samples) {
    total += s.chunk.data.length
    biggest = Math.max(biggest, s.chunk.data.length)
  }
  const avg = seconds > 0 ? Math.round((total * 8) / seconds) : 0
  const dsi = descriptor(0x05, asc)
  const dcd = descriptor(0x04, w().u8(0x40).u8(0x15).u24(biggest).u32(avg).u32(avg).bytes(dsi).done())
  const sl = descriptor(0x06, new Uint8Array([0x02]))
  const es = descriptor(0x03, w().u16(1).u8(0).bytes(dcd).bytes(sl).done())
  return box('mp4a', [audioEntryHead(a.channels, a.sampleRate)], fullBox('esds', 0, 0, es))
}

function opusMp4Entry(a: MuxAudio): Bytes {
  const head = parseOpusHead(a.description) ?? parseOpusHead(opusHead(a.channels, a.sampleRate))!
  // dOps (Opus in ISO BMFF, section 4.3.2): the OpusHead fields, big-endian, version 0.
  const dops = w().u8(0).u8(head.channels).u16(head.preSkip).u32(head.inputSampleRate).i16(head.gain).u8(0).done()
  return box('Opus', [audioEntryHead(head.channels, 48_000)], box('dOps', [dops]))
}

function sttsOf(samples: Timed[]): Uint8Array {
  const runs: [number, number][] = []
  for (const s of samples) {
    const last = runs[runs.length - 1]
    if (last && last[1] === s.dur) last[0]++
    else runs.push([1, s.dur])
  }
  const x = w().u32(runs.length)
  for (const [n, d] of runs) x.u32(n).u32(d)
  return x.done()
}

interface Mp4Chunk { track: number; first: number; count: number; offset: number }

// The track's length in the movie's timescale (1000), after its edit list.
const shownMs = (t: Mp4Track): number => Math.round((Math.max(0, t.duration - (t.delay ?? 0)) * 1000) / t.timescale)

function trakBox(t: Mp4Track, chunks: Mp4Chunk[], wide: boolean): Bytes {
  const mvDur = shownMs(t)
  const tkhd = matrix(w().u32(0).u32(0).u32(t.id).u32(0).u32(mvDur).zeros(8).u16(0).u16(0).u16(t.kind === 'soun' ? 0x0100 : 0).u16(0))
    .u32((t.width ?? 0) * 65536)
    .u32((t.height ?? 0) * 65536)
    .done()
  const mdhd = w().u32(0).u32(0).u32(t.timescale).u32(t.duration).u16(0x55c4).u16(0).done()
  const handlerName = t.kind === 'vide' ? 'VideoHandler' : 'SoundHandler'
  const hdlr = w().u32(0).ascii(t.kind).zeros(12).ascii(handlerName).u8(0).done()
  const mediaHeader = t.kind === 'vide' ? fullBox('vmhd', 0, 1, w().zeros(8).done()) : fullBox('smhd', 0, 0, w().zeros(4).done())
  const dinf = box('dinf', fullBox('dref', 0, 0, w().u32(1).done(), fullBox('url ', 0, 1, new Uint8Array(0))))

  const mine = chunks.filter((c) => c.track === t.id)
  const stscRuns: [number, number][] = []
  mine.forEach((c, i) => {
    const last = stscRuns[stscRuns.length - 1]
    if (!last || last[1] !== c.count) stscRuns.push([i + 1, c.count])
  })
  const stsc = w().u32(stscRuns.length)
  for (const [first, count] of stscRuns) stsc.u32(first).u32(count).u32(1)
  const stsz = w().u32(0).u32(t.samples.length)
  for (const s of t.samples) stsz.u32(s.chunk.data.length)
  const co = w().u32(mine.length)
  for (const c of mine) (wide ? co.u64(c.offset) : co.u32(c.offset))

  const stblKids: Bytes[] = [fullBox('stsd', 0, 0, w().u32(1).done(), t.entry), fullBox('stts', 0, 0, sttsOf(t.samples))]
  if (t.kind === 'vide') {
    const keys: number[] = []
    t.samples.forEach((s, i) => { if (s.chunk.key) keys.push(i + 1) })
    if (keys.length < t.samples.length) {
      const stss = w().u32(keys.length)
      for (const k of keys) stss.u32(k)
      stblKids.push(fullBox('stss', 0, 0, stss.done()))
    }
  }
  stblKids.push(fullBox('stsc', 0, 0, stsc.done()), fullBox('stsz', 0, 0, stsz.done()), fullBox(wide ? 'co64' : 'stco', 0, 0, co.done()))

  // One edit: the track plays from media time "delay" for its shown length, at normal speed.
  const edts = t.delay ? [box('edts', fullBox('elst', 0, 0, w().u32(1).u32(mvDur).u32(t.delay).u16(1).u16(0).done()))] : []
  return box('trak', fullBox('tkhd', 0, 3, tkhd), ...edts, box('mdia', fullBox('mdhd', 0, 0, mdhd), fullBox('hdlr', 0, 0, hdlr), box('minf', mediaHeader, dinf, box('stbl', ...stblKids))))
}

// The mdat order: video and sound interleaved in half-second slices, each slice one chunk per track.
function planChunks(tracks: Mp4Track[]): Mp4Chunk[] {
  const out: Mp4Chunk[] = []
  const next = tracks.map(() => 0)
  const slice = 0.5
  for (let k = 0; ; k++) {
    const end = (k + 1) * slice
    let left = false
    tracks.forEach((t, ti) => {
      const first = next[ti]
      let i = first
      while (i < t.samples.length && t.samples[i].start / t.timescale < end) i++
      if (i > first) out.push({ track: t.id, first, count: i - first, offset: 0 })
      next[ti] = i
      if (i < t.samples.length) left = true
    })
    if (!left) break
  }
  return out
}

function checkChunks(v: MuxVideo, a?: MuxAudio): void {
  if (!v.chunks.length) throw new Error('There are no video frames to save.')
  for (const c of [...v.chunks, ...(a?.chunks ?? [])]) {
    if (!Number.isFinite(c.timestampUs) || !(c.data instanceof Uint8Array)) throw new Error('An encoded chunk has no usable time or data.')
  }
}

export function muxMp4(v: MuxVideo, a?: MuxAudio): Uint8Array {
  return joinBytes(muxMp4Parts(v, a))
}

// The MP4 as its pieces in order (the encoded frames are not copied), for writing out piece by
// piece without a second whole copy of the file in memory.
export function muxMp4Parts(v: MuxVideo, a?: MuxAudio): Uint8Array[] {
  if (v.codec !== 'avc') throw new Error('MP4 export needs H.264 video; use WebM for VP9 or VP8.')
  checkChunks(v, a)
  const vScale = videoTimescale(v.fps)
  const vSamples = toTicks(v.chunks, vScale)
  const tracks: Mp4Track[] = [{ id: 1, kind: 'vide', timescale: vScale, samples: vSamples, duration: vSamples.reduce((s, x) => s + x.dur, 0), entry: avcEntry(v), width: v.width, height: v.height }]
  if (a && a.chunks.length) {
    const aScale = a.codec === 'opus' ? 48_000 : a.sampleRate
    const aSamples = toTicks(a.chunks, aScale)
    const aDur = aSamples.reduce((s, x) => s + x.dur, 0)
    const entry = a.codec === 'opus' ? opusMp4Entry(a) : aacEntry(a, aSamples, aDur / aScale)
    const delay = a.codec === 'aac' && a.delay && a.delay > 0 && a.delay < aDur ? Math.round(a.delay) : 0
    tracks.push({ id: 2, kind: 'soun', timescale: aScale, samples: aSamples, duration: aDur, entry, ...(delay ? { delay } : {}) })
  }
  const movieDuration = Math.max(...tracks.map(shownMs))
  const chunks = planChunks(tracks)
  let dataSize = 0
  for (const t of tracks) for (const s of t.samples) dataSize += s.chunk.data.length
  const brands = a?.codec === 'opus' ? ['isom', 'iso2', 'avc1', 'mp41', 'Opus'] : ['isom', 'iso2', 'avc1', 'mp41']
  const ftypW = w().ascii('isom').u32(512)
  for (const b of brands) ftypW.ascii(b)
  const ftyp = box('ftyp', [ftypW.done()])
  const mdatHeader = dataSize + 8 > 0xffffffff ? 16 : 8
  // 64-bit chunk offsets only when the file passes 4 GB (the moov stays far below 64 MB).
  const wide = dataSize + 64 * 1024 * 1024 > 0xffffffff

  const moovOf = (): Bytes => {
    const mvhd = matrix(w().u32(0).u32(0).u32(1000).u32(movieDuration).u32(0x00010000).u16(0x0100).zeros(10)).zeros(24).u32(tracks.length + 1).done()
    return box('moov', fullBox('mvhd', 0, 0, mvhd), ...tracks.map((t) => trakBox(t, chunks, wide)))
  }
  // The offsets don't change the moov's size, so measure it once, then fill them in.
  const moovSize = lenOf(moovOf())
  let at = lenOf(ftyp) + moovSize + mdatHeader
  const byId = new Map(tracks.map((t) => [t.id, t]))
  const data: Bytes = []
  for (const c of chunks) {
    c.offset = at
    const t = byId.get(c.track)!
    for (let i = c.first; i < c.first + c.count; i++) {
      data.push(t.samples[i].chunk.data)
      at += t.samples[i].chunk.data.length
    }
  }
  const moov = moovOf()
  const mdatHead = mdatHeader === 16 ? w().u32(1).ascii('mdat').u64(dataSize + 16).done() : w().u32(dataSize + 8).ascii('mdat').done()
  return [...ftyp, ...moov, mdatHead, ...data]
}

// ---- WebM (Matroska)

const ID = {
  EBML: 0x1a45dfa3, EBMLVersion: 0x4286, EBMLReadVersion: 0x42f7, EBMLMaxIDLength: 0x42f2, EBMLMaxSizeLength: 0x42f3,
  DocType: 0x4282, DocTypeVersion: 0x4287, DocTypeReadVersion: 0x4285,
  Segment: 0x18538067, SeekHead: 0x114d9b74, Seek: 0x4dbb, SeekID: 0x53ab, SeekPosition: 0x53ac,
  Info: 0x1549a966, TimecodeScale: 0x2ad7b1, Duration: 0x4489, MuxingApp: 0x4d80, WritingApp: 0x5741,
  Tracks: 0x1654ae6b, TrackEntry: 0xae, TrackNumber: 0xd7, TrackUID: 0x73c5, TrackType: 0x83, FlagLacing: 0x9c,
  Language: 0x22b59c, CodecID: 0x86, CodecPrivate: 0x63a2, DefaultDuration: 0x23e383, CodecDelay: 0x56aa, SeekPreRoll: 0x56bb,
  Video: 0xe0, PixelWidth: 0xb0, PixelHeight: 0xba, Audio: 0xe1, SamplingFrequency: 0xb5, Channels: 0x9f,
  Colour: 0x55b0, MatrixCoefficients: 0x55b1, Range: 0x55b9, TransferCharacteristics: 0x55ba, Primaries: 0x55bb,
  Cluster: 0x1f43b675, Timecode: 0xe7, SimpleBlock: 0xa3, BlockGroup: 0xa0, Block: 0xa1,
  Cues: 0x1c53bb6b, CuePoint: 0xbb, CueTime: 0xb3, CueTrackPositions: 0xb7, CueTrack: 0xf7, CueClusterPosition: 0xf1,
  Void: 0xec,
} as const
export const EBML_IDS = ID

function idBytes(id: number): Uint8Array {
  if (id <= 0xff) return new Uint8Array([id])
  if (id <= 0xffff) return new Uint8Array([id >> 8, id & 0xff])
  if (id <= 0xffffff) return new Uint8Array([id >> 16, (id >> 8) & 0xff, id & 0xff])
  return new Uint8Array([id >>> 24, (id >> 16) & 0xff, (id >> 8) & 0xff, id & 0xff])
}

function sizeVint(n: number): Uint8Array {
  let len = 1
  while (len < 8 && n >= 2 ** (7 * len) - 1) len++
  const out = new Uint8Array(len)
  let v = n
  for (let i = len - 1; i >= 0; i--) {
    out[i] = v % 256
    v = Math.floor(v / 256)
  }
  out[0] |= 0x80 >> (len - 1)
  return out
}

function el(id: number, ...kids: Bytes[]): Bytes {
  const body = flat(kids)
  return [idBytes(id), sizeVint(lenOf(body)), ...body]
}

function uintBytes(v: number, fixed?: number): Uint8Array {
  let len = fixed ?? 1
  if (!fixed) while (len < 8 && v >= 2 ** (8 * len)) len++
  const out = new Uint8Array(len)
  let x = v
  for (let i = len - 1; i >= 0; i--) {
    out[i] = x % 256
    x = Math.floor(x / 256)
  }
  return out
}

const elUint = (id: number, v: number, fixed?: number): Bytes => el(id, [uintBytes(Math.max(0, Math.round(v)), fixed)])
const elFloat = (id: number, v: number): Bytes => el(id, [w().f64(v).done()])
const elStr = (id: number, s: string): Bytes => el(id, [w().ascii(s).done()])
const elBin = (id: number, b: Uint8Array): Bytes => el(id, [b])

// The Video element's Colour (same code points as MP4; Range 1 = video range, 2 = full range).
function colourEl(c?: MuxColor): Bytes[] {
  if (!c) return []
  return [el(ID.Colour, elUint(ID.MatrixCoefficients, c.matrix), elUint(ID.Range, c.fullRange ? 2 : 1), elUint(ID.TransferCharacteristics, c.transfer), elUint(ID.Primaries, c.primaries))]
}

interface WebmBlock { track: number; ms: number; key: boolean; data: Uint8Array; video: boolean }

export function muxWebm(v: MuxVideo, a?: MuxAudio): Uint8Array {
  return joinBytes(muxWebmParts(v, a))
}

// The WebM as its pieces in order (see muxMp4Parts).
export function muxWebmParts(v: MuxVideo, a?: MuxAudio): Uint8Array[] {
  if (v.codec !== 'vp9' && v.codec !== 'vp8') throw new Error('WebM export needs VP9 or VP8 video; use MP4 for H.264.')
  if (a && a.codec !== 'opus') throw new Error('WebM export needs Opus sound; use MP4 for AAC.')
  checkChunks(v, a)

  const header = el(ID.EBML, elUint(ID.EBMLVersion, 1), elUint(ID.EBMLReadVersion, 1), elUint(ID.EBMLMaxIDLength, 4), elUint(ID.EBMLMaxSizeLength, 8), elStr(ID.DocType, 'webm'), elUint(ID.DocTypeVersion, 4), elUint(ID.DocTypeReadVersion, 2))

  // Every timestamp in ms (TimecodeScale 1e6 ns), measured from the first video frame.
  const base = Math.min(v.chunks[0].timestampUs, a?.chunks.length ? a.chunks[0].timestampUs : Infinity)
  const blocks: WebmBlock[] = []
  let endUs = 0
  const add = (chunks: MuxChunk[], track: number, video: boolean): void => {
    const ticks = toTicks(chunks, 1e6)
    const first = chunks.length ? chunks[0].timestampUs - base : 0
    for (const t of ticks) {
      blocks.push({ track, ms: Math.round((first + t.start) / 1000), key: t.chunk.key, data: t.chunk.data, video })
      endUs = Math.max(endUs, first + t.start + t.dur)
    }
  }
  add(v.chunks, 1, true)
  let head: Uint8Array | null = null
  if (a && a.chunks.length) {
    head = parseOpusHead(a.description) ? a.description! : opusHead(a.channels, a.sampleRate)
    add(a.chunks, 2, false)
  }
  // Stable by time, a video frame before sound at the same moment so a Cluster opens on its keyframe.
  const order = blocks.map((b, i) => i)
  order.sort((x, y) => blocks[x].ms - blocks[y].ms || Number(blocks[y].video) - Number(blocks[x].video) || x - y)

  // Clusters: a new one at a video keyframe once the current one holds half a second, and at the
  // latest after 5 s (block times are 16-bit offsets from the Cluster's time).
  const clusters: { ms: number; blocks: WebmBlock[]; key: boolean }[] = []
  for (const i of order) {
    const b = blocks[i]
    const cur = clusters[clusters.length - 1]
    const startHere = !cur || (b.video && b.key && b.ms - cur.ms >= 500) || b.ms - cur.ms >= 5000
    if (startHere) clusters.push({ ms: b.ms, blocks: [b], key: b.video && b.key })
    else cur.blocks.push(b)
  }

  const fps = v.fps > 0 ? v.fps : 30
  const videoTrack = el(ID.TrackEntry, elUint(ID.TrackNumber, 1), elUint(ID.TrackUID, 1), elUint(ID.TrackType, 1), elUint(ID.FlagLacing, 0), elStr(ID.Language, 'und'), elStr(ID.CodecID, v.codec === 'vp9' ? 'V_VP9' : 'V_VP8'), elUint(ID.DefaultDuration, Math.round(1e9 / fps)), el(ID.Video, elUint(ID.PixelWidth, v.width), elUint(ID.PixelHeight, v.height), ...colourEl(v.color)))
  const trackEls: Bytes[] = [videoTrack]
  if (head) {
    const info = parseOpusHead(head)!
    trackEls.push(el(ID.TrackEntry, elUint(ID.TrackNumber, 2), elUint(ID.TrackUID, 2), elUint(ID.TrackType, 2), elUint(ID.FlagLacing, 0), elStr(ID.Language, 'und'), elStr(ID.CodecID, 'A_OPUS'), elBin(ID.CodecPrivate, head), elUint(ID.CodecDelay, Math.round((info.preSkip * 1e9) / 48_000)), elUint(ID.SeekPreRoll, 80_000_000), el(ID.Audio, elFloat(ID.SamplingFrequency, 48_000), elUint(ID.Channels, info.channels))))
  }
  const tracksEl = el(ID.Tracks, ...trackEls)
  const infoEl = el(ID.Info, elUint(ID.TimecodeScale, 1_000_000), elStr(ID.MuxingApp, 'Evani.App'), elStr(ID.WritingApp, 'Evani.App'), elFloat(ID.Duration, endUs / 1000))

  const clusterEls = clusters.map((c) => el(ID.Cluster, elUint(ID.Timecode, c.ms), ...c.blocks.map((b) => {
    const rel = b.ms - c.ms
    return el(ID.SimpleBlock, [w().u8(0x80 | b.track).i16(rel).u8(b.key ? 0x80 : 0).done(), b.data])
  })))

  // Segment body: SeekHead, Info, Tracks, Clusters, Cues. Seek positions have a fixed 8-byte
  // width, so the SeekHead's size is known before the positions are.
  const seekHeadOf = (info: number, tracks: number, cues: number): Bytes => el(ID.SeekHead, ...[[ID.Info, info], [ID.Tracks, tracks], [ID.Cues, cues]].map(([id, pos]) => el(ID.Seek, elBin(ID.SeekID, idBytes(id)), elUint(ID.SeekPosition, pos, 8))))
  const shLen = lenOf(seekHeadOf(0, 0, 0))
  const infoPos = shLen
  const tracksPos = infoPos + lenOf(infoEl)
  let pos = tracksPos + lenOf(tracksEl)
  const cuePoints: Bytes[] = []
  clusters.forEach((c, i) => {
    if (c.key) cuePoints.push(el(ID.CuePoint, elUint(ID.CueTime, c.ms), el(ID.CueTrackPositions, elUint(ID.CueTrack, 1), elUint(ID.CueClusterPosition, pos))))
    pos += lenOf(clusterEls[i])
  })
  const cuesEl = el(ID.Cues, ...cuePoints)
  const segment = el(ID.Segment, seekHeadOf(infoPos, tracksPos, pos), infoEl, tracksEl, ...clusterEls, cuesEl)
  return [...header, ...segment]
}

// ---- readers (tests and the export check)

export interface Mp4Box { type: string; start: number; size: number; headerSize: number; children?: Mp4Box[] }

const MP4_CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'dinf', 'edts', 'udta', 'mvex', 'moof', 'traf'])
// Boxes with a fixed header before their child boxes: [bytes to skip].
const MP4_WITH_KIDS: Record<string, number> = { stsd: 8, dref: 8, avc1: 78, avc3: 78, hvc1: 78, vp09: 78, mp4a: 28, Opus: 28 }

function fourcc(b: Uint8Array, at: number): string {
  return String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3])
}

export function readMp4Boxes(bytes: Uint8Array, start = 0, end = bytes.length): Mp4Box[] {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const out: Mp4Box[] = []
  let at = start
  while (at + 8 <= end) {
    let size = v.getUint32(at)
    const type = fourcc(bytes, at + 4)
    let headerSize = 8
    if (size === 1) {
      size = v.getUint32(at + 8) * 2 ** 32 + v.getUint32(at + 12)
      headerSize = 16
    } else if (size === 0) size = end - at
    if (size < headerSize || at + size > end) throw new Error(`Bad MP4 box "${type}" at ${at}`)
    const b: Mp4Box = { type, start: at, size, headerSize }
    const skip = MP4_CONTAINERS.has(type) ? 0 : MP4_WITH_KIDS[type]
    if (skip !== undefined) b.children = readMp4Boxes(bytes, at + headerSize + skip, at + size)
    out.push(b)
    at += size
  }
  return out
}

export function findBox(boxes: Mp4Box[] | undefined, ...path: string[]): Mp4Box | undefined {
  let cur: Mp4Box | undefined
  let list = boxes
  for (const p of path) {
    cur = list?.find((b) => b.type === p)
    if (!cur) return undefined
    list = cur.children
  }
  return cur
}

export interface Mp4SampleInfo { offset: number; size: number; time: number; duration: number; key: boolean }
export interface Mp4TrackInfo {
  id: number
  kind: string // 'vide' | 'soun'
  codec: string // sample entry: 'avc1' | 'mp4a' | 'Opus' ...
  timescale: number
  duration: number // ticks, from mdhd
  seconds: number
  sttsSeconds: number // sum of the stts durations
  width?: number
  height?: number
  channels?: number
  sampleRate?: number
  config?: Uint8Array // avcC / AudioSpecificConfig / dOps payload
  color?: MuxColor // from an 'nclx' colr box
  keyframes: number[] | null // stss sample numbers (1-based), null when every sample is a keyframe
  edits?: { segmentDuration: number; mediaTime: number; rate: number }[] // the edit list (elst), when there is one
  samples: Mp4SampleInfo[]
}
export interface Mp4Info { brands: string[]; timescale: number; duration: number; seconds: number; moovBeforeMdat: boolean; mdat: { start: number; end: number } | null; tracks: Mp4TrackInfo[]; boxes: Mp4Box[] }

// Walks the descriptors of an esds box to the DecoderSpecificInfo (tag 5).
function esdsConfig(b: Uint8Array, start: number, end: number): Uint8Array | undefined {
  let at = start
  const readLen = (): number => {
    let n = 0
    for (let i = 0; i < 4; i++) {
      const c = b[at++]
      n = (n << 7) | (c & 0x7f)
      if (!(c & 0x80)) break
    }
    return n
  }
  while (at < end) {
    const tag = b[at++]
    const len = readLen()
    if (tag === 0x03) at += 3
    else if (tag === 0x04) at += 13
    else if (tag === 0x05) return b.slice(at, at + len)
    else at += len
  }
  return undefined
}

export function inspectMp4(bytes: Uint8Array): Mp4Info {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const boxes = readMp4Boxes(bytes)
  const ftyp = boxes.find((b) => b.type === 'ftyp')
  const brands: string[] = []
  if (ftyp) {
    brands.push(fourcc(bytes, ftyp.start + 8))
    for (let at = ftyp.start + 16; at + 4 <= ftyp.start + ftyp.size; at += 4) brands.push(fourcc(bytes, at))
  }
  const moovI = boxes.findIndex((b) => b.type === 'moov')
  const mdatI = boxes.findIndex((b) => b.type === 'mdat')
  const moov = boxes[moovI]
  if (!moov) throw new Error('No moov box')
  const body = (b: Mp4Box): number => b.start + b.headerSize
  const mvhd = findBox(moov.children, 'mvhd')!
  const mvVer = bytes[body(mvhd)]
  const timescale = v.getUint32(body(mvhd) + (mvVer ? 20 : 12))
  const duration = mvVer ? v.getUint32(body(mvhd) + 24) * 2 ** 32 + v.getUint32(body(mvhd) + 28) : v.getUint32(body(mvhd) + 16)
  const tracks: Mp4TrackInfo[] = []
  for (const trak of moov.children!.filter((b) => b.type === 'trak')) {
    const tkhd = findBox(trak.children, 'tkhd')!
    const id = v.getUint32(body(tkhd) + (bytes[body(tkhd)] ? 20 : 12))
    const mdhd = findBox(trak.children, 'mdia', 'mdhd')!
    const mdVer = bytes[body(mdhd)]
    const ts = v.getUint32(body(mdhd) + (mdVer ? 20 : 12))
    const dur = mdVer ? v.getUint32(body(mdhd) + 24) * 2 ** 32 + v.getUint32(body(mdhd) + 28) : v.getUint32(body(mdhd) + 16)
    const hdlr = findBox(trak.children, 'mdia', 'hdlr')!
    const kind = fourcc(bytes, body(hdlr) + 8)
    const stbl = findBox(trak.children, 'mdia', 'minf', 'stbl')!
    const stsd = findBox(stbl.children, 'stsd')!
    const entry = stsd.children![0]
    const info: Mp4TrackInfo = { id, kind, codec: entry.type, timescale: ts, duration: dur, seconds: dur / ts, sttsSeconds: 0, keyframes: null, samples: [] }
    const elst = findBox(trak.children, 'edts', 'elst')
    if (elst) {
      const eb = body(elst)
      const ver = bytes[eb]
      const n = v.getUint32(eb + 4)
      info.edits = []
      for (let i = 0, at = eb + 8; i < n; i++, at += ver ? 20 : 12) {
        const segmentDuration = ver ? v.getUint32(at) * 2 ** 32 + v.getUint32(at + 4) : v.getUint32(at)
        const mediaTime = ver ? v.getInt32(at + 8) * 2 ** 32 + v.getUint32(at + 12) : v.getInt32(at + 4)
        const rate = v.getInt16(at + (ver ? 16 : 8)) + v.getUint16(at + (ver ? 18 : 10)) / 65536
        info.edits.push({ segmentDuration, mediaTime, rate })
      }
    }
    const e = body(entry)
    if (kind === 'vide') {
      info.width = v.getUint16(e + 24)
      info.height = v.getUint16(e + 26)
      const cfg = entry.children?.find((c) => c.type === 'avcC' || c.type === 'vpcC' || c.type === 'hvcC')
      if (cfg) info.config = bytes.slice(body(cfg), cfg.start + cfg.size)
      const colr = entry.children?.find((c) => c.type === 'colr')
      if (colr && colr.size - colr.headerSize >= 11 && fourcc(bytes, body(colr)) === 'nclx') {
        const c = body(colr) + 4
        info.color = { primaries: v.getUint16(c), transfer: v.getUint16(c + 2), matrix: v.getUint16(c + 4), fullRange: (bytes[c + 6] & 0x80) !== 0 }
      }
    } else {
      info.channels = v.getUint16(e + 16)
      info.sampleRate = v.getUint32(e + 24) / 65536
      const esds = entry.children?.find((c) => c.type === 'esds')
      const dops = entry.children?.find((c) => c.type === 'dOps')
      if (esds) info.config = esdsConfig(bytes, body(esds) + 4, esds.start + esds.size)
      if (dops) info.config = bytes.slice(body(dops), dops.start + dops.size)
    }
    // Sample table.
    const stts = findBox(stbl.children, 'stts')!
    const durations: number[] = []
    for (let i = 0, n = v.getUint32(body(stts) + 4); i < n; i++) {
      const count = v.getUint32(body(stts) + 8 + i * 8)
      const delta = v.getUint32(body(stts) + 12 + i * 8)
      for (let k = 0; k < count; k++) durations.push(delta)
    }
    const stsz = findBox(stbl.children, 'stsz')!
    const fixed = v.getUint32(body(stsz) + 4)
    const count = v.getUint32(body(stsz) + 8)
    const sizes: number[] = []
    for (let i = 0; i < count; i++) sizes.push(fixed || v.getUint32(body(stsz) + 12 + i * 4))
    const stss = findBox(stbl.children, 'stss')
    let keySet: Set<number> | null = null
    if (stss) {
      info.keyframes = []
      for (let i = 0, n = v.getUint32(body(stss) + 4); i < n; i++) info.keyframes.push(v.getUint32(body(stss) + 8 + i * 4))
      keySet = new Set(info.keyframes)
    }
    const stco = findBox(stbl.children, 'stco') ?? findBox(stbl.children, 'co64')!
    const offsets: number[] = []
    for (let i = 0, n = v.getUint32(body(stco) + 4); i < n; i++) {
      offsets.push(stco.type === 'co64' ? v.getUint32(body(stco) + 8 + i * 8) * 2 ** 32 + v.getUint32(body(stco) + 12 + i * 8) : v.getUint32(body(stco) + 8 + i * 4))
    }
    const stsc = findBox(stbl.children, 'stsc')!
    const runs: [number, number][] = []
    for (let i = 0, n = v.getUint32(body(stsc) + 4); i < n; i++) runs.push([v.getUint32(body(stsc) + 8 + i * 12), v.getUint32(body(stsc) + 12 + i * 12)])
    let sample = 0
    let time = 0
    for (let c = 0; c < offsets.length; c++) {
      let per = 0
      for (const [first, n] of runs) if (first <= c + 1) per = n
      let at = offsets[c]
      for (let k = 0; k < per && sample < count; k++, sample++) {
        const d = durations[sample] ?? 0
        info.samples.push({ offset: at, size: sizes[sample], time, duration: d, key: keySet ? keySet.has(sample + 1) : true })
        at += sizes[sample]
        time += d
      }
    }
    info.sttsSeconds = durations.reduce((s, d) => s + d, 0) / ts
    tracks.push(info)
  }
  const mdat = mdatI >= 0 ? { start: boxes[mdatI].start + boxes[mdatI].headerSize, end: boxes[mdatI].start + boxes[mdatI].size } : null
  return { brands, timescale, duration, seconds: duration / timescale, moovBeforeMdat: mdatI > moovI, mdat, tracks, boxes }
}

export interface EbmlElement { id: number; start: number; headerSize: number; size: number; dataStart: number; end: number; children?: EbmlElement[] }

const EBML_MASTERS = new Set<number>([ID.EBML, ID.Segment, ID.SeekHead, ID.Seek, ID.Info, ID.Tracks, ID.TrackEntry, ID.Video, ID.Colour, ID.Audio, ID.Cluster, ID.BlockGroup, ID.Cues, ID.CuePoint, ID.CueTrackPositions, 0x1254c367 /* Tags */, 0x7373 /* Tag */, 0x1043a770 /* Chapters */])

function readVint(b: Uint8Array, at: number, keepMarker: boolean): { value: number; len: number; unknown: boolean } {
  const first = b[at]
  let len = 1
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++
  if (len > 8) throw new Error(`Bad EBML number at ${at}`)
  let value = keepMarker ? first : first & (0xff >> len)
  let allOnes = (first & (0xff >> len)) === 0xff >> len
  for (let i = 1; i < len; i++) {
    value = value * 256 + b[at + i]
    if (b[at + i] !== 0xff) allOnes = false
  }
  return { value, len, unknown: !keepMarker && allOnes }
}

export function readEbml(bytes: Uint8Array, start = 0, end = bytes.length): EbmlElement[] {
  const out: EbmlElement[] = []
  let at = start
  while (at < end) {
    const id = readVint(bytes, at, true)
    const size = readVint(bytes, at + id.len, false)
    const headerSize = id.len + size.len
    const dataStart = at + headerSize
    const elEnd = size.unknown ? end : dataStart + size.value
    if (elEnd > end) throw new Error(`EBML element 0x${id.value.toString(16)} at ${at} runs past its parent`)
    const e: EbmlElement = { id: id.value, start: at, headerSize, size: elEnd - dataStart, dataStart, end: elEnd }
    if (EBML_MASTERS.has(id.value)) e.children = readEbml(bytes, dataStart, elEnd)
    out.push(e)
    at = elEnd
  }
  return out
}

export function ebmlUint(bytes: Uint8Array, e: EbmlElement): number {
  let n = 0
  for (let i = e.dataStart; i < e.end; i++) n = n * 256 + bytes[i]
  return n
}

export function ebmlFloat(bytes: Uint8Array, e: EbmlElement): number {
  const v = new DataView(bytes.buffer, bytes.byteOffset + e.dataStart, e.size)
  return e.size === 4 ? v.getFloat32(0) : v.getFloat64(0)
}

export function ebmlString(bytes: Uint8Array, e: EbmlElement): string {
  return String.fromCharCode(...bytes.subarray(e.dataStart, e.end)).replace(/\0+$/, '')
}

export interface WebmTrackInfo { number: number; type: number; codecId: string; codecPrivate?: Uint8Array; codecDelay?: number; seekPreRoll?: number; defaultDuration?: number; width?: number; height?: number; color?: MuxColor; sampleRate?: number; channels?: number }
export interface WebmBlockInfo { track: number; timeMs: number; key: boolean; offset: number; size: number }
export interface WebmClusterInfo { timecode: number; position: number; blocks: WebmBlockInfo[] }
export interface WebmInfo { docType: string; timecodeScale: number; durationMs: number; tracks: WebmTrackInfo[]; clusters: WebmClusterInfo[]; cues: { time: number; track: number; clusterPosition: number }[]; seek: { id: number; position: number }[]; segmentDataStart: number; elements: EbmlElement[] }

export function inspectWebm(bytes: Uint8Array): WebmInfo {
  const elements = readEbml(bytes)
  const kid = (e: EbmlElement | undefined, id: number): EbmlElement | undefined => e?.children?.find((c) => c.id === id)
  const kids = (e: EbmlElement | undefined, id: number): EbmlElement[] => e?.children?.filter((c) => c.id === id) ?? []
  const head = elements.find((e) => e.id === ID.EBML)
  const seg = elements.find((e) => e.id === ID.Segment)
  if (!head || !seg) throw new Error('Not a WebM file')
  const dt = kid(head, ID.DocType)
  const info = kid(seg, ID.Info)
  const ts = kid(info, ID.TimecodeScale)
  const dur = kid(info, ID.Duration)
  const num = (e: EbmlElement | undefined): number | undefined => (e ? ebmlUint(bytes, e) : undefined)
  const tracks: WebmTrackInfo[] = kids(kid(seg, ID.Tracks), ID.TrackEntry).map((t) => {
    const priv = kid(t, ID.CodecPrivate)
    const video = kid(t, ID.Video)
    const audio = kid(t, ID.Audio)
    const sf = kid(audio, ID.SamplingFrequency)
    const colour = kid(video, ID.Colour)
    const color: MuxColor | undefined = colour
      ? { primaries: num(kid(colour, ID.Primaries)) ?? 2, transfer: num(kid(colour, ID.TransferCharacteristics)) ?? 2, matrix: num(kid(colour, ID.MatrixCoefficients)) ?? 2, fullRange: num(kid(colour, ID.Range)) === 2 }
      : undefined
    return {
      number: num(kid(t, ID.TrackNumber)) ?? 0,
      type: num(kid(t, ID.TrackType)) ?? 0,
      codecId: kid(t, ID.CodecID) ? ebmlString(bytes, kid(t, ID.CodecID)!) : '',
      codecPrivate: priv ? bytes.slice(priv.dataStart, priv.end) : undefined,
      codecDelay: num(kid(t, ID.CodecDelay)),
      seekPreRoll: num(kid(t, ID.SeekPreRoll)),
      defaultDuration: num(kid(t, ID.DefaultDuration)),
      width: num(kid(video, ID.PixelWidth)),
      height: num(kid(video, ID.PixelHeight)),
      color,
      sampleRate: sf ? ebmlFloat(bytes, sf) : undefined,
      channels: num(kid(audio, ID.Channels)),
    }
  })
  const clusters: WebmClusterInfo[] = kids(seg, ID.Cluster).map((c) => {
    const timecode = num(kid(c, ID.Timecode)) ?? 0
    const blocks: WebmBlockInfo[] = kids(c, ID.SimpleBlock).map((b) => {
      const tn = readVint(bytes, b.dataStart, false)
      const rel = new DataView(bytes.buffer, bytes.byteOffset + b.dataStart + tn.len, 2).getInt16(0)
      const flags = bytes[b.dataStart + tn.len + 2]
      const offset = b.dataStart + tn.len + 3
      return { track: tn.value, timeMs: timecode + rel, key: !!(flags & 0x80), offset, size: b.end - offset }
    })
    return { timecode, position: c.start - seg.dataStart, blocks }
  })
  const cues = kids(kid(seg, ID.Cues), ID.CuePoint).map((p) => {
    const pos = kid(p, ID.CueTrackPositions)
    return { time: num(kid(p, ID.CueTime)) ?? 0, track: num(kid(pos, ID.CueTrack)) ?? 0, clusterPosition: num(kid(pos, ID.CueClusterPosition)) ?? 0 }
  })
  const seek = kids(kid(seg, ID.SeekHead), ID.Seek).map((s) => {
    const sid = kid(s, ID.SeekID)!
    let id = 0
    for (let i = sid.dataStart; i < sid.end; i++) id = id * 256 + bytes[i]
    return { id, position: num(kid(s, ID.SeekPosition)) ?? 0 }
  })
  return {
    docType: dt ? ebmlString(bytes, dt) : '',
    timecodeScale: num(ts) ?? 1_000_000,
    durationMs: dur ? ebmlFloat(bytes, dur) : 0,
    tracks,
    clusters,
    cues,
    seek,
    segmentDataStart: seg.dataStart,
    elements,
  }
}
