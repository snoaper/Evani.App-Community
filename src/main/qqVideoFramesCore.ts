// Visual review of a video (see QQ-15): a view in visual-review.json may name a "video" and an "at" (the moment, in
// seconds; e.g. each caption's time) instead of a picture, and Evani.App takes that frame itself from the video as it is now, with ffmpeg
// (found as the Motion tab finds it, kitVideoCore.ts), at below-normal priority, no window, one frame at a time. So a
// video's pictures are never "older than your last change" unless the video itself is (the caption task, 10 Nov: its
// stills were refused as old, and nobody could take them again). A frame that can't be taken says why, and the review
// refuses the packet with that reason (never silently). Electron-free: tests/qqCaptureHelp.test.mjs runs it with a fake.

import fs from 'node:fs'
import path from 'node:path'
import { frameKey, newestManifest } from './qqVisualPacketCore'

export interface FrameDeps {
  findFfmpeg(): Promise<string | null>
  run(command: string, args: string[], options: { lowPriority: true; timeoutMs: number }): Promise<{ code: number | null }>
}

export type TakenFrames = Map<string, { file: string; at: number } | { why: string }>

const MAX_FRAMES = 60
const FRAME_TIMEOUT_MS = 60_000

// The moments a packet asks for: each view or part with a "video" and an "at".
export function wantedFrames(manifest: string): { video: string; at: number }[] {
  let json: any
  try { json = JSON.parse(fs.readFileSync(manifest, 'utf8').replace(/^﻿/, '')) } catch { return [] }
  const base = path.dirname(manifest)
  const out: { video: string; at: number }[] = []
  for (const v of Array.isArray(json?.views) ? json.views : []) {
    const parts = Array.isArray(v?.parts) && v.parts.length ? v.parts : [v]
    for (const p of parts) {
      if (typeof p?.video !== 'string' || !p.video.trim() || typeof p.at !== 'number' || !Number.isFinite(p.at) || p.at < 0) continue
      out.push({ video: path.isAbsolute(p.video) ? path.normalize(p.video) : path.resolve(base, p.video), at: p.at })
    }
  }
  return out.slice(0, MAX_FRAMES)
}

// ffmpeg's words for one frame at `at` seconds, fitted inside 2400 px (the review's picture limit is about 2,500).
export const frameArgs = (video: string, at: number, out: string): string[] =>
  ['-y', '-v', 'error', '-ss', String(at), '-i', video, '-frames:v', '1', '-vf', 'scale=w=min(2400\\,iw):h=min(2400\\,ih):force_original_aspect_ratio=decrease', out]

// Takes every frame the newest listed packet asks for into `<outDir>/frames`, by frameKey. Nothing asked: an empty map.
export async function takeVideoFrames(o: { sources: readonly string[]; root: string; outDir: string; deps: FrameDeps }): Promise<TakenFrames> {
  const out: TakenFrames = new Map()
  const m = newestManifest(o.sources, o.root)
  if (!m.file) return out
  const wanted = wantedFrames(m.file)
  if (!wanted.length) return out
  const ffmpeg = await o.deps.findFfmpeg().catch(() => null)
  const dir = path.join(o.outDir, 'frames')
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* each frame below says it couldn't be saved */ }
  let n = 0
  for (const w of wanted) {
    const key = frameKey(w.video, w.at)
    if (out.has(key)) continue
    let saved: number
    try { saved = fs.statSync(w.video).mtimeMs } catch { out.set(key, { why: 'the video file wasn’t found' }); continue }
    if (!ffmpeg) { out.set(key, { why: 'ffmpeg isn’t on this computer (set FFMPEG, or put it on the PATH)' }); continue }
    const file = path.join(dir, `frame-${++n}.png`)
    try { fs.rmSync(file, { force: true }) } catch { /* overwritten below */ }
    const r = await o.deps.run(ffmpeg, frameArgs(w.video, w.at, file), { lowPriority: true, timeoutMs: FRAME_TIMEOUT_MS }).catch(() => ({ code: null }))
    let ok = false
    try { ok = r.code === 0 && fs.statSync(file).size > 100 } catch { ok = false }
    out.set(key, ok ? { file, at: saved } : { why: r.code === null ? 'ffmpeg didn’t finish in time' : `ffmpeg couldn’t take it (exit ${r.code}; the moment may be past the video’s end)` })
  }
  return out
}
