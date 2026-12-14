// Parallel segmented export (Evani.Motion's Exports tab): a long export is cut into contiguous
// frame ranges that hidden stages make at the same time (src/renderer/src/motion/exporter.ts), and
// the encoded pieces are joined in order into one file. The join follows the stream-copy rules
// (same encoder settings for every segment, a keyframe at each segment start, timestamps from the
// global frame number, the sound encoded once). These are the pure choices: how many workers and
// which frames each makes. Pure, no DOM: tests/motionSegments.test.mjs.
//
// Owner's defaults (2026-11-01): split only from about 600 frames; at most half the CPU cores,
// capped at 6 ("most of the computer" is fine, other jobs may slow down).

export const SEGMENT_MIN_FRAMES = 600
export const SEGMENT_MAX_WORKERS = 6
// A segment is never shorter than this, so loading its stage is worth it.
export const SEGMENT_MIN_EACH = 150

export interface SegmentRange {
  start: number // first frame (global index)
  end: number // one past the last frame
}

// How many segment workers an export of `frames` frames gets on a computer with `cores` logical
// cores; 1 means the usual one-worker export. `limit` caps it further (stage addresses available).
// `memorySections`: how many sections the computer's free memory holds within the owner's budget
// (src/shared/motionMemory.ts sectionsForMemory; 2026-12-08: six sections chosen by cores alone took
// the PC to 98% memory). Never below one: an export that can't fit even one waits in the queue.
export function segmentWorkers(frames: number, cores: number, limit = SEGMENT_MAX_WORKERS, memorySections?: number): number {
  if (!Number.isFinite(frames) || frames < SEGMENT_MIN_FRAMES) return 1
  const c = Number.isFinite(cores) && cores > 0 ? Math.floor(cores) : 2
  const mem = typeof memorySections === 'number' && Number.isFinite(memorySections) ? Math.floor(memorySections) : SEGMENT_MAX_WORKERS
  const cap = Math.min(SEGMENT_MAX_WORKERS, Math.floor(c / 2), Number.isFinite(limit) ? Math.floor(limit) : SEGMENT_MAX_WORKERS, Math.floor(frames / SEGMENT_MIN_EACH), mem)
  return Math.max(1, cap)
}

// `workers` contiguous ranges covering frames 0..frames-1 in order, as even as possible. Every
// start but the first falls on a multiple of `align` (the keyframe interval), so the joined file
// has its keyframes exactly where a one-worker export has them. Fewer ranges come back when the
// alignment leaves too little for all of them.
export function planSegments(frames: number, workers: number, align = 1): SegmentRange[] {
  const n = Math.max(1, Math.floor(frames))
  const a = Math.max(1, Math.floor(align))
  const w = Math.max(1, Math.min(Math.floor(workers) || 1, n))
  const starts: number[] = [0]
  for (let k = 1; k < w; k++) {
    const s = Math.round((k * n) / w / a) * a
    if (s > starts[starts.length - 1] && s < n) starts.push(s)
  }
  return starts.map((start, k) => ({ start, end: k + 1 < starts.length ? starts[k + 1] : n }))
}

// The pieces the workers share: about PIECES_PER_WORKER each (never shorter than PIECE_MIN_FRAMES),
// so a worker whose piece was quick to draw takes the next one and a slow stretch of the motion
// (heavy effects) never holds the export up while the others sit idle. Same rules as planSegments.
export const PIECES_PER_WORKER = 4
export const PIECE_MIN_FRAMES = 120
export function planPieces(frames: number, workers: number, align = 1): SegmentRange[] {
  const w = Math.max(1, Math.floor(workers) || 1)
  if (w === 1) return [{ start: 0, end: Math.max(1, Math.floor(frames)) }]
  const n = Math.max(w, Math.min(w * PIECES_PER_WORKER, Math.floor(frames / PIECE_MIN_FRAMES)))
  return planSegments(frames, n, align)
}

// The overall "Making frames: X of Y": the sum of every segment's frames so far.
export const segmentsDone = (done: readonly number[]): number => done.reduce((s, d) => s + (Number.isFinite(d) && d > 0 ? d : 0), 0)

// Two encoder setups (H.264 avcC) are the same bytes, so the joined stream can share one.
export function sameBytes(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  if (!a || !b) return a === b
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}
