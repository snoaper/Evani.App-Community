// Turning a motion into a file, in the window: every frame captured from a full-size hidden stage
// (the same seek(t) the preview uses), encoded with WebCodecs and put together by our own muxer
// (src/shared/motionMux.ts); the sound is the same mix the preview plays. GIFs go through our own
// encoder (src/shared/motionGif.ts). Times come only from frame and sample numbers, never a clock,
// so the same motion makes the same video. The small choices are pure and exported for
// tests/motionExporter.test.mjs.
//
// A long export (src/shared/motionSegments.ts: from 600 frames, up to half the cores, at most 6)
// is made in segments at the same time, each on its own hidden stage (its own loopback address,
// so its own page process) with its own encoder of the same settings. Every segment starts on a
// keyframe where a one-worker export has one, its frames are timed from their global numbers, and
// the encoded pieces are joined in order in one muxer pass; the sound is encoded once. For H.264
// every segment's setup (avcC) must match, or one worker makes the export again. A frame that
// fails, or a stage that stops answering, is taken again on a freshly loaded stage (segments.ts),
// so one slow frame never loses the export.

import type { MotionFormat, MotionJob, MotionManifest } from '../../../shared/motion'
import { frameCount, frameDurationUs, frameTimestampUs, MOTION_SAMPLE_RATE } from '../../../shared/motionTime'
import { aacAudioSpecificConfig, muxColorOf, muxMp4Parts, muxWebmParts, opusHead, type MuxAudio, type MuxChunk, type MuxColor, type MuxVideo } from '../../../shared/motionMux'
import { createGifFrameEncoder, gifDelays, gifHead, joinGif } from '../../../shared/motionGif'
import { planPieces, sameBytes, segmentWorkers, type SegmentRange } from '../../../shared/motionSegments'
import type { StageClient } from './stageClient'
import type { MotionMix } from './audioMix'
import { createSegmentControl, framesProgress, MemoryStop, runSegments, SectionCrashed, stopped, type OpenStage, type SegmentControl, type SegmentReport, type StageRunner } from './segments'
import { memoryStopMessage } from '../../../shared/motionMemory'

export interface ExportOut {
  parts: Uint8Array[] // the file, in order: write them one after another
  size: number
  readonly bytes: Uint8Array // the parts joined (made on first use)
  format: MotionFormat
  codec: string
  note?: string
  audio: boolean
  frames: number
  duration: number
  width: number
  height: number
  lufs?: number
  audioDelay?: number | null // AAC in MP4: the encoder's priming in samples, cut by the edit list (0: it has none; null: it couldn't be measured, so no edit list)
  segments: SegmentRange[] // the pieces the frames were split into (one range: the one-worker export)
  workers: number // how many made them at the same time
  reports: SegmentReport[]
}

export type ExportProgress = { phase: MotionJob['phase']; done: number; total: number; note?: string }

// ---- Pure choices (tested) ----

export const AVC_CODECS = ['avc1.640034', 'avc1.4d0034', 'avc1.42003e'] as const // High, Main, Baseline
export const VP9_CODEC = 'vp09.00.40.08'
export const VP8_CODEC = 'vp8'
export const AAC_CODEC = 'mp4a.40.2'
export const OPUS_CODEC = 'opus'
export const GIF_MAX_WIDTH = 960
export const GIF_MAX_FPS = 15
export const WEBM_FALLBACK_NOTE = 'This computer can’t make MP4 video here, so it was saved as WebM (VP9 + Opus) instead.'
export const GIF_NOTE = 'GIFs have no sound.'
export const NO_AUDIO_ENCODER_NOTE = 'This computer can’t encode the sound here, so the video has no sound.'

const even = (x: number): number => Math.max(2, Math.round(x / 2) * 2)

// The video size: the page size times the scale, with even sides (encoders need them).
export function exportSize(width: number, height: number, scale = 1): { width: number; height: number } {
  const s = Number.isFinite(scale) && scale > 0 ? scale : 1
  return { width: even(width * s), height: even(height * s) }
}

// A GIF is at most 960 wide, keeping the shape.
export function gifSize(width: number, height: number): { width: number; height: number } {
  if (width <= GIF_MAX_WIDTH) return { width: even(width), height: even(height) }
  return { width: GIF_MAX_WIDTH, height: even((height * GIF_MAX_WIDTH) / width) }
}

// A GIF runs at the motion's fps, or 15 when the motion is faster; frame j shows t = j / fps.
export function gifTimes(duration: number, fps: number): { fps: number; times: number[] } {
  const f = fps > GIF_MAX_FPS ? GIF_MAX_FPS : Math.max(1, fps)
  const n = frameCount(duration, f)
  const times: number[] = []
  for (let j = 0; j < n; j++) times.push(j / f)
  return { fps: f, times }
}

// Bits per second for the video: generous for sharp text and flat colour, fixed per size so the
// same motion always gets the same setting.
export function videoBitrate(width: number, height: number, fps: number): number {
  return Math.round(Math.min(50_000_000, Math.max(1_000_000, width * height * fps * 0.15)))
}

export type VideoCodecName = 'avc' | 'vp9' | 'vp8'
export interface VideoChoice {
  container: 'mp4' | 'webm'
  codec: VideoCodecName
  config: VideoEncoderConfig
  note?: string
}

// The first video codec this computer can encode, in the order the Motion tab prefers. An MP4
// without H.264 becomes a WebM (with the note saying so). Null when nothing works.
export async function chooseVideo(
  format: 'mp4' | 'webm',
  size: { width: number; height: number; fps: number },
  probe: (c: VideoEncoderConfig) => Promise<boolean>
): Promise<VideoChoice | null> {
  const base = { width: size.width, height: size.height, framerate: size.fps, bitrate: videoBitrate(size.width, size.height, size.fps) }
  if (format === 'mp4') {
    for (const codec of AVC_CODECS) {
      const config: VideoEncoderConfig = { ...base, codec, avc: { format: 'avc' } }
      if (await probe(config)) return { container: 'mp4', codec: 'avc', config }
    }
  }
  const note = format === 'mp4' ? WEBM_FALLBACK_NOTE : undefined
  const vp9: VideoEncoderConfig = { ...base, codec: VP9_CODEC }
  if (await probe(vp9)) return { container: 'webm', codec: 'vp9', config: vp9, note }
  const vp8: VideoEncoderConfig = { ...base, codec: VP8_CODEC }
  if (await probe(vp8)) return { container: 'webm', codec: 'vp8', config: vp8, note: note && note.replace('VP9', 'VP8') }
  return null
}

export interface AudioChoice {
  codec: 'aac' | 'opus'
  config: AudioEncoderConfig
  block: number // samples per AudioData
}

// AAC in an MP4 when the computer has it, else Opus (MP4 or WebM). Null when neither works.
export async function chooseAudio(container: 'mp4' | 'webm', probe: (c: AudioEncoderConfig) => Promise<boolean>): Promise<AudioChoice | null> {
  const base = { sampleRate: MOTION_SAMPLE_RATE, numberOfChannels: 2 }
  if (container === 'mp4') {
    const aac: AudioEncoderConfig = { ...base, codec: AAC_CODEC, bitrate: 192_000 }
    if (await probe(aac)) return { codec: 'aac', config: aac, block: 1024 }
  }
  const opus: AudioEncoderConfig = { ...base, codec: OPUS_CODEC, bitrate: 160_000 }
  if (await probe(opus)) return { codec: 'opus', config: opus, block: 960 }
  return null
}

// The sound cut into encoder blocks, each timed exactly from its first sample.
export function audioBlocks(totalSamples: number, block: number, sampleRate = MOTION_SAMPLE_RATE): { start: number; frames: number; timestampUs: number }[] {
  const out: { start: number; frames: number; timestampUs: number }[] = []
  for (let start = 0; start < totalSamples; start += block) {
    out.push({ start, frames: Math.min(block, totalSamples - start), timestampUs: Math.round((start * 1_000_000) / sampleRate) })
  }
  return out
}

const VIDEO_LABEL: Record<VideoCodecName, string> = { avc: 'H.264', vp9: 'VP9', vp8: 'VP8' }

// "H.264 + AAC", "VP9 + Opus"; with no sound track "H.264 (no sound)".
export function codecLabel(video: VideoCodecName, audio: 'aac' | 'opus' | null): string {
  if (!audio) return `${VIDEO_LABEL[video]} (no sound)`
  return `${VIDEO_LABEL[video]} + ${audio === 'aac' ? 'AAC' : 'Opus'}`
}

// Every 2 seconds a keyframe, so a player can jump anywhere quickly.
export const keyInterval = (fps: number): number => Math.max(1, Math.round(2 * fps))
export const isKeyFrame = (i: number, fps: number): boolean => i % keyInterval(fps) === 0

// ---- WebCodecs (the window only) ----

const errText = (e: unknown): string => (e instanceof Error || e instanceof DOMException ? e.message : String(e))

async function probeVideo(c: VideoEncoderConfig): Promise<boolean> {
  try {
    return !!(await VideoEncoder.isConfigSupported(c)).supported
  } catch {
    return false
  }
}

async function probeAudio(c: AudioEncoderConfig): Promise<boolean> {
  try {
    return !!(await AudioEncoder.isConfigSupported(c)).supported
  } catch {
    return false
  }
}

// The setup bytes an encoder hands over (avcC, AudioSpecificConfig, OpusHead), as our own copy.
function bytesOf(d: AllowSharedBufferSource | undefined): Uint8Array | undefined {
  if (!d) return undefined
  if (ArrayBuffer.isView(d)) return new Uint8Array(d.buffer, d.byteOffset, d.byteLength).slice()
  return new Uint8Array(d as ArrayBuffer).slice()
}

function chunkOf(c: EncodedVideoChunk | EncodedAudioChunk): MuxChunk {
  const data = new Uint8Array(c.byteLength)
  c.copyTo(data)
  return { data, timestampUs: c.timestamp, durationUs: c.duration ?? 0, key: c.type === 'key' }
}

// Waits until the encoder holds at most `max` items, so frames don't pile up in memory.
async function waitQueue(enc: VideoEncoder | AudioEncoder, max: number, failure: () => Error | null): Promise<void> {
  while (enc.state === 'configured' && enc.encodeQueueSize > max) {
    const f = failure()
    if (f) throw f
    const target = enc as unknown as EventTarget
    await new Promise<void>((ok) => {
      // The timer is only a safety net in case a dequeue event never comes.
      const timer = setTimeout(done, 250)
      function done() {
        clearTimeout(timer)
        target.removeEventListener('dequeue', done)
        ok()
      }
      target.addEventListener('dequeue', done)
    })
  }
  const f = failure()
  if (f) throw f
}

// Encoders open right now: none once an export has ended, stopped or failed (the stop check
// counts them).
let openEncoders = 0
export const openEncoderCount = (): number => openEncoders

function closeQuietly(enc: VideoEncoder | AudioEncoder | null): void {
  try {
    if (enc && enc.state !== 'closed') enc.close()
  } catch {
    // already gone
  }
}

// ---- AAC priming (the encoder's start delay)
// An AAC encoder puts a short run of silence before the first real sample (about 1024-2112
// samples, ~21-44 ms at 48 kHz); a player that isn't told plays the sound that much late. It is
// measured here, on this PC's own encoder: a click at a known sample is encoded and decoded back,
// and how far it moved is the delay. The MP4 gets an edit list that skips it (motionMux.ts).
const CLICK_AT = 4096
const CLICK_TOTAL = 12288

// Where the click landed in the decoded sound, less where it was put: the delay in samples, or
// null when no clear click is found (silence, or a peak outside the plausible range).
export function clickDelay(decoded: Float32Array, clickAt = CLICK_AT): number | null {
  let at = -1
  let top = 0
  for (let i = 0; i < decoded.length; i++) {
    const a = Math.abs(decoded[i])
    if (a > top) {
      top = a
      at = i
    }
  }
  if (at < 0 || top < 0.05) return null
  const d = at - clickAt
  return d >= 0 && d <= 4096 ? d : null
}

async function measureAacDelay(config: AudioEncoderConfig): Promise<number | null> {
  if (typeof AudioDecoder === 'undefined') return null
  const sr = MOTION_SAMPLE_RATE
  const encoded: EncodedAudioChunk[] = []
  let description: Uint8Array | undefined
  let enc: AudioEncoder | null = null
  let dec: AudioDecoder | null = null
  try {
    enc = new AudioEncoder({
      output: (chunk, meta) => {
        if (!description && meta?.decoderConfig?.description) description = bytesOf(meta.decoderConfig.description)
        encoded.push(chunk)
      },
      error: () => {}
    })
    enc.configure(config)
    const block = 1024
    for (let start = 0; start < CLICK_TOTAL; start += block) {
      const data = new Float32Array(block * 2)
      if (CLICK_AT >= start && CLICK_AT < start + block) {
        // A short, loud click on both channels (one sample, then a quick decay the codec keeps).
        for (let k = 0; k < 8 && CLICK_AT - start + k < block; k++) {
          const v = k === 0 ? 0.9 : 0.9 * (1 - k / 8) * (k % 2 ? -1 : 1) * 0.3
          data[CLICK_AT - start + k] = v
          data[block + CLICK_AT - start + k] = v
        }
      }
      const ad = new AudioData({ format: 'f32-planar', sampleRate: sr, numberOfFrames: block, numberOfChannels: 2, timestamp: Math.round((start * 1e6) / sr), data })
      try {
        enc.encode(ad)
      } finally {
        ad.close()
      }
    }
    await enc.flush()
    if (!encoded.length) return null
    const pieces: Float32Array[] = []
    dec = new AudioDecoder({
      output: (ad) => {
        try {
          const n = ad.numberOfFrames
          const out = new Float32Array(n)
          ad.copyTo(out, { planeIndex: 0, format: 'f32-planar' })
          pieces.push(out)
        } finally {
          ad.close()
        }
      },
      error: () => {}
    })
    dec.configure({ codec: config.codec, sampleRate: sr, numberOfChannels: config.numberOfChannels ?? 2, ...(description ? { description } : {}) })
    for (const c of encoded) dec.decode(c)
    await dec.flush()
    const total = pieces.reduce((n, p) => n + p.length, 0)
    const all = new Float32Array(total)
    let at = 0
    for (const p of pieces) {
      all.set(p, at)
      at += p.length
    }
    return clickDelay(all)
  } catch {
    // No measurement: the file is written as before (no edit list).
    return null
  } finally {
    closeQuietly(enc)
    try {
      if (dec && dec.state !== 'closed') dec.close()
    } catch {
      // closed
    }
  }
}

async function encodeAudio(mix: MotionMix, choice: AudioChoice, signal: AbortSignal, onProgress: (p: ExportProgress) => void): Promise<MuxAudio> {
  const chunks: MuxChunk[] = []
  let description: Uint8Array | undefined
  let failed: Error | null = null
  const enc = new AudioEncoder({
    output: (chunk, meta) => {
      if (!description && meta?.decoderConfig?.description) description = bytesOf(meta.decoderConfig.description)
      chunks.push(chunkOf(chunk))
    },
    error: (e) => {
      failed = new Error(`The sound encoder stopped: ${errText(e)}`)
    }
  })
  openEncoders++
  try {
    enc.configure(choice.config)
    const sr = mix.sampleRate
    const total = Math.min(mix.left.length, mix.right.length)
    const blocks = audioBlocks(total, choice.block, sr)
    onProgress({ phase: 'audio', done: 0, total: blocks.length })
    for (let b = 0; b < blocks.length; b++) {
      if (signal.aborted) throw stopped()
      if (failed) throw failed
      const { start, frames, timestampUs } = blocks[b]
      // f32-planar: all of the left channel, then all of the right.
      const data = new Float32Array(frames * 2)
      data.set(mix.left.subarray(start, start + frames), 0)
      data.set(mix.right.subarray(start, start + frames), frames)
      const ad = new AudioData({ format: 'f32-planar', sampleRate: sr, numberOfFrames: frames, numberOfChannels: 2, timestamp: timestampUs, data })
      try {
        enc.encode(ad)
      } finally {
        ad.close()
      }
      await waitQueue(enc, 16, () => failed)
      if (b % 50 === 0) onProgress({ phase: 'audio', done: b + 1, total: blocks.length })
    }
    await enc.flush()
    if (failed) throw failed
    onProgress({ phase: 'audio', done: blocks.length, total: blocks.length })
  } finally {
    closeQuietly(enc)
    openEncoders--
  }
  if (choice.codec === 'aac') description ??= aacAudioSpecificConfig(MOTION_SAMPLE_RATE, 2)
  else description ??= opusHead(2, MOTION_SAMPLE_RATE)
  // Opus chunks keep the times the encoder gave them (it may count its pre-skip in).
  const delay = choice.codec === 'aac' ? await measureAacDelay(choice.config) : null
  return { codec: choice.codec, sampleRate: MOTION_SAMPLE_RATE, channels: 2, description, chunks, ...(delay !== null ? { delay } : {}) }
}

interface EncodedRange {
  chunks: MuxChunk[]
  description?: Uint8Array
  color?: MuxColor
}

// One segment's frames [range.start, range.end): its own encoder with the same settings as every
// other segment, a keyframe at its first frame, times from the global frame numbers.
async function encodeRange(
  runner: StageRunner,
  choice: VideoChoice,
  size: { width: number; height: number },
  fps: number,
  range: SegmentRange,
  signal: AbortSignal,
  tick: () => void
): Promise<EncodedRange> {
  const chunks: MuxChunk[] = []
  let description: Uint8Array | undefined
  let color: MuxColor | undefined
  let failed: Error | null = null
  const enc = new VideoEncoder({
    output: (chunk, meta) => {
      if (!description && meta?.decoderConfig?.description) description = bytesOf(meta.decoderConfig.description)
      // The colour standard the encoder used for RGB -> YUV, so the file can say it.
      if (!color && meta?.decoderConfig?.colorSpace) color = muxColorOf(meta.decoderConfig.colorSpace)
      chunks.push(chunkOf(chunk))
    },
    error: (e) => {
      failed = new Error(`The video encoder stopped: ${errText(e)}`)
    }
  })
  openEncoders++
  try {
    enc.configure(choice.config)
    for (let i = range.start; i < range.end; i++) {
      if (signal.aborted) throw stopped()
      if (failed) throw failed
      const bitmap = await runner.capture(i / fps, size.width, size.height, `Frame ${i + 1}`)
      if (signal.aborted) {
        bitmap.close()
        throw stopped()
      }
      let frame: VideoFrame
      try {
        frame = new VideoFrame(bitmap, { timestamp: frameTimestampUs(i, fps), duration: frameDurationUs(i, fps) })
      } finally {
        bitmap.close()
      }
      try {
        enc.encode(frame, { keyFrame: i === range.start || isKeyFrame(i, fps) })
      } finally {
        frame.close()
      }
      await waitQueue(enc, 2, () => failed)
      tick()
    }
    await enc.flush()
    if (failed) throw failed
  } finally {
    closeQuietly(enc)
    openEncoders--
  }
  if (chunks.length !== range.end - range.start) throw new Error(`A part of the video came out with ${chunks.length} frames instead of ${range.end - range.start}.`)
  return { chunks, description, color }
}

export interface ExportOptions {
  format: MotionFormat
  manifest: MotionManifest
  stage: StageClient // a full-size hidden stage, ready (the caller closes it)
  mix: MotionMix | null
  signal: AbortSignal
  onProgress: (p: ExportProgress) => void
  scale?: number
  // Fresh hidden stages: slot 0 on the usual address (in place of `stage` after a failure),
  // 1..segmentSlots on the segment addresses. Without it there are no segments and no reloads.
  openStage?: OpenStage
  segmentSlots?: number
  cores?: number // logical cores (navigator.hardwareConcurrency)
  workers?: number // overrides the planner (checks)
  recycleEvery?: number
  // The memory watch's handle on the running export (createSegmentControl; the host passes main's requests on).
  control?: ReturnType<typeof createSegmentControl>
}

// The export ended because memory ran short (a memory stop, or a section's page died twice, which is what running out
// of memory does to it): the plain words, with how much of the video had been made. Anything else as it is.
async function memoryWords<T>(p: Promise<T>, madeFrames: () => number, fps: number): Promise<T> {
  try {
    return await p
  } catch (e) {
    if (e instanceof MemoryStop || e instanceof SectionCrashed) {
      const err = new Error(memoryStopMessage(madeFrames() / Math.max(1, fps)))
      err.name = 'MotionMemoryStop'
      throw err
    }
    throw e
  }
}
export type { SegmentControl }

export interface ExportPlan {
  pieces: SegmentRange[]
  workers: number
}

// How the frames are split: one worker and one range, unless the motion is long, stages can be
// opened on enough segment addresses and the computer has the cores; then the workers share
// pieces that each start on a keyframe a one-worker export has.
export function exportPlan(frames: number, fps: number, o: Pick<ExportOptions, 'openStage' | 'segmentSlots' | 'cores' | 'workers'>, align = keyInterval(fps)): ExportPlan {
  const slots = o.openStage ? Math.max(0, Math.floor(o.segmentSlots ?? 0)) : 0
  const workers = o.workers && o.workers > 0 ? Math.min(Math.floor(o.workers), Math.max(1, slots)) : slots >= 2 ? segmentWorkers(frames, o.cores ?? 2, slots) : 1
  if (workers <= 1) return { pieces: [{ start: 0, end: frames }], workers: 1 }
  const pieces = planPieces(frames, workers, align)
  return { pieces, workers: Math.min(workers, pieces.length) }
}

// The result with the file as its parts; `bytes` joins them only if someone asks.
function outOf(parts: Uint8Array[], rest: Omit<ExportOut, 'parts' | 'size' | 'bytes'>): ExportOut {
  const size = parts.reduce((n, p) => n + p.length, 0)
  let joined: Uint8Array | null = null
  const out = { ...rest, parts, size } as ExportOut
  Object.defineProperty(out, 'bytes', {
    enumerable: false,
    get(): Uint8Array {
      if (!joined) {
        joined = new Uint8Array(size)
        let at = 0
        for (const p of parts) {
          joined.set(p, at)
          at += p.length
        }
      }
      return joined
    }
  })
  return out
}

// A one-worker export uses slot 0 (the usual address, starting on the given stage); segments use
// slots 1.., so no export stage shares the preview's page process.
const slotFor =
  (workers: number) =>
  (w: number): number =>
    workers > 1 ? w + 1 : 0

async function encodeVideoSegments(
  o: ExportOptions,
  video: VideoChoice,
  size: { width: number; height: number },
  fps: number,
  frames: number,
  plan: ExportPlan
): Promise<{ video: EncodedRange; reports: SegmentReport[] } | 'mismatch'> {
  const progress = framesProgress(frames, (done) => o.onProgress({ phase: 'frames', done, total: frames }), () => performance.now())
  o.onProgress({ phase: 'frames', done: 0, total: frames })
  const { results, reports } = await memoryWords(
    runSegments<EncodedRange>({
      plan: plan.pieces,
      workers: plan.workers,
      open: o.openStage,
      slotOf: slotFor(plan.workers),
      signal: o.signal,
      first: plan.workers > 1 ? undefined : o.stage,
      recycleEvery: o.recycleEvery,
      control: o.control,
      onDone: (k, made) => progress.set(k, made),
      work: (w) => encodeRange(w.runner, video, size, fps, w.range, w.signal, w.tick)
    }),
    () => progress.sum,
    fps
  )
  // H.264 has one setup for the whole stream, so every segment's must be the same bytes.
  if (video.codec === 'avc' && results.some((r) => !sameBytes(r.description, results[0].description))) return 'mismatch'
  const chunks: MuxChunk[] = []
  for (const r of results) for (const c of r.chunks) chunks.push(c)
  return { video: { chunks, description: results[0].description, color: results[0].color }, reports }
}

async function exportGif(o: ExportOptions): Promise<ExportOut> {
  const { manifest, signal, onProgress } = o
  const base = exportSize(manifest.width, manifest.height, o.scale ?? 1)
  const { width, height } = gifSize(base.width, base.height)
  const plan = gifTimes(manifest.duration, manifest.fps)
  const total = plan.times.length
  const delays = gifDelays(total, plan.fps)
  const split = exportPlan(total, plan.fps, o, 1)
  const ranges = split.pieces
  const frames: Uint8Array[] = new Array(total)
  const progress = framesProgress(total, (done) => onProgress({ phase: 'frames', done, total }), () => performance.now())
  onProgress({ phase: 'frames', done: 0, total })
  const { reports } = await memoryWords(runSegments<void>({
    plan: ranges,
    workers: split.workers,
    open: o.openStage,
    slotOf: slotFor(split.workers),
    signal,
    first: split.workers > 1 ? undefined : o.stage,
    recycleEvery: o.recycleEvery,
    control: o.control,
    onDone: (k, made) => progress.set(k, made),
    work: async (w) => {
      // Each frame has its own palette, so each segment encodes its own frames and they join in
      // order with no colour change at the joins.
      const enc = createGifFrameEncoder({ width, height })
      const canvas = new OffscreenCanvas(width, height)
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      if (!ctx) throw new Error('The GIF couldn’t be drawn here.')
      for (let j = w.range.start; j < w.range.end; j++) {
        if (w.signal.aborted) throw stopped()
        const bitmap = await w.runner.capture(plan.times[j], width, height, `GIF frame ${j + 1}`)
        try {
          ctx.clearRect(0, 0, width, height)
          ctx.drawImage(bitmap, 0, 0, width, height)
        } finally {
          bitmap.close()
        }
        frames[j] = enc.encode(ctx.getImageData(0, 0, width, height).data, delays[j])
        w.tick()
      }
    }
  }), () => progress.sum, plan.fps)
  if (signal.aborted) throw stopped()
  onProgress({ phase: 'finishing', done: total - 1, total })
  const parts = [joinGif(gifHead({ width, height, loop: 0 }), frames)]
  // 100% only now that the joined file exists.
  onProgress({ phase: 'finishing', done: total, total })
  return outOf(parts, { format: 'gif', codec: 'GIF', note: GIF_NOTE, audio: false, frames: total, duration: Math.round((total / plan.fps) * 1000) / 1000, width, height, segments: ranges, workers: split.workers, reports })
}

const joinNotes = (...xs: (string | undefined)[]): string | undefined => xs.filter(Boolean).join(' ') || undefined

export async function exportMotion(o: ExportOptions): Promise<ExportOut> {
  const { manifest, signal, onProgress } = o
  if (signal.aborted) throw stopped()
  if (o.format === 'gif') return exportGif(o)
  if (typeof VideoEncoder === 'undefined') throw new Error('This computer can’t make videos here (there is no video encoder).')
  const fps = manifest.fps
  const frames = frameCount(manifest.duration, fps)
  const size = exportSize(manifest.width, manifest.height, o.scale ?? 1)
  onProgress({ phase: 'starting', done: 0, total: frames })

  const video = await chooseVideo(o.format, { ...size, fps }, probeVideo)
  if (!video) throw new Error('This computer can’t make video here: no H.264, VP9 or VP8 encoder was found.')
  let note = video.note

  // Sound only when there is some: a silent or missing mix makes a video with no sound track.
  // Encoded once, for the whole length, however the video is split.
  let audio: MuxAudio | undefined
  if (o.mix && !o.mix.silent) {
    const choice = typeof AudioEncoder === 'undefined' ? null : await chooseAudio(video.container, probeAudio)
    if (!choice) note = joinNotes(note, NO_AUDIO_ENCODER_NOTE)
    else audio = await encodeAudio(o.mix, choice, signal, onProgress)
  }
  if (signal.aborted) throw stopped()

  let plan = exportPlan(frames, fps, o)
  let made = await encodeVideoSegments(o, video, size, fps, frames, plan)
  if (made === 'mismatch') {
    // The segments' H.264 setups differ, so they can't share one stream: one worker makes it.
    plan = { pieces: [{ start: 0, end: frames }], workers: 1 }
    made = await encodeVideoSegments(o, video, size, fps, frames, plan)
    if (made === 'mismatch') throw new Error('The video encoder gave different setups.')
  }
  if (signal.aborted) throw stopped()
  const encoded = made.video
  if (video.codec === 'avc' && !encoded.description) throw new Error('The video encoder didn’t give the H.264 setup the MP4 needs.')

  onProgress({ phase: 'finishing', done: frames - 1, total: frames })
  const muxVideo: MuxVideo = { codec: video.codec, width: size.width, height: size.height, fps, description: encoded.description, color: encoded.color, chunks: encoded.chunks }
  const withAudio = audio && audio.chunks.length ? audio : undefined
  const parts = video.container === 'mp4' ? muxMp4Parts(muxVideo, withAudio) : muxWebmParts(muxVideo, withAudio)
  // 100% only now that the joined file exists.
  onProgress({ phase: 'finishing', done: frames, total: frames })
  return outOf(parts, {
    format: video.container,
    codec: codecLabel(video.codec, withAudio ? withAudio.codec : null),
    note,
    audio: !!withAudio,
    frames,
    duration: Math.round((frames / fps) * 1000) / 1000,
    width: size.width,
    height: size.height,
    lufs: withAudio && o.mix && Number.isFinite(o.mix.lufs) ? o.mix.lufs : undefined,
    ...(withAudio && withAudio.codec === 'aac' && video.container === 'mp4' ? { audioDelay: withAudio.delay ?? null } : {}),
    segments: plan.pieces,
    workers: plan.workers,
    reports: made.reports
  })
}
