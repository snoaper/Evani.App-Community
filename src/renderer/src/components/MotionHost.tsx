// The Motion tab's hidden worker in the window (mounted once in App.tsx): main asks it to check a
// new version of a stage page, take a picture of a moment (motion_frame), or export a motion; it
// loads the stage in an iframe nobody sees, answers, and closes the iframe again. It never plays
// sound. Requests and replies: src/shared/motion.ts (MotionRequest, MotionReply).

import { useEffect } from 'react'
import { MOTION_UPLOAD_CHUNK, motionMixKey, type MotionRequest, type MotionStageMeta, type MotionStageReport } from '../../../shared/motion'
import { STAGE_CLOSED, openHiddenStage, previewSoon } from '../motion/stageClient'
import type { MotionMix } from '../motion/audioMix'
import type { ExportProgress } from '../motion/exporter'
import { createSegmentControl, type StageHandle } from '../motion/segments'

type CheckReq = Extract<MotionRequest, { kind: 'check' }>
type FrameReq = Extract<MotionRequest, { kind: 'frame' }>
type ExportReq = Extract<MotionRequest, { kind: 'export' }>

const CHECK_TIMEOUT_MS = 15_000
// How long a check waits for the Motion tab's preview to start the same version (it usually does
// within a frame or two of main's request) before it loads a hidden page of its own.
const PREVIEW_WAIT_MS = 1500
// Main doesn't send the page size with a check or a picture; the page sets its own size, and the
// iframe takes the real one once the page says it is ready.
const GUESS_W = 1920
const GUESS_H = 1080

const errText = (e: unknown): string => (e instanceof Error || e instanceof DOMException ? e.message : String(e))
const isAbort = (e: unknown): boolean => e instanceof DOMException && e.name === 'AbortError'

// The ?v= of a stage address (0 when it has none).
function versionOf(url: string): number {
  try {
    const v = Number(new URL(url).searchParams.get('v'))
    return Number.isFinite(v) && v > 0 ? v : 0
  } catch {
    return 0
  }
}

function fitTo(iframe: HTMLIFrameElement, meta: MotionStageMeta | undefined): void {
  if (!meta || !(meta.width > 0) || !(meta.height > 0)) return
  iframe.style.width = `${Math.round(meta.width)}px`
  iframe.style.height = `${Math.round(meta.height)}px`
}

// An ImageBitmap as PNG base64 (no data: prefix).
function pngOf(bitmap: ImageBitmap): string {
  const canvas = document.createElement('canvas')
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('The picture couldn’t be drawn here.')
  ctx.drawImage(bitmap, 0, 0)
  const url = canvas.toDataURL('image/png')
  const comma = url.indexOf(',')
  return comma >= 0 ? url.slice(comma + 1) : url
}

async function check(req: CheckReq): Promise<void> {
  const api = window.api
  // The preview on screen loads this same version already, and reports its ready or error to main
  // itself: the check is that answer (the film loads once). A preview closed before it answered
  // (another version came) leaves the check to a hidden page as before.
  const shown = await previewSoon(req.url, PREVIEW_WAIT_MS)
  if (shown) {
    const answered = await shown.ready.then(
      () => true,
      (e: Error) => e.message !== STAGE_CLOSED
    )
    if (answered) {
      await api.motionReply(req.id, { ok: true })
      return
    }
  }
  // With the motion's slug: a motion working behind the one on screen gets its own verdicts.
  const forward = (r: MotionStageReport) => void api.motionStage(req.projectId, r, req.slug).catch(() => {})
  const stage = openHiddenStage(req.url, { width: GUESS_W, height: GUESS_H, version: req.version, onReport: forward })
  // The client reports ready or error to main itself (forward); this only waits for one of them.
  // A page that loads with an error is still an answer (ok); only no answer at all fails the check.
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'timeout'>((ok) => {
    timer = setTimeout(() => ok('timeout'), CHECK_TIMEOUT_MS)
  })
  try {
    const answered = stage.client.ready.then(
      () => 'answered' as const,
      () => 'answered' as const
    )
    if ((await Promise.race([answered, timeout])) === 'timeout') await api.motionReply(req.id, { ok: false, error: 'The scene didn’t finish loading in time.' })
    else await api.motionReply(req.id, { ok: true })
  } finally {
    clearTimeout(timer)
    stage.close()
  }
}

async function frame(req: FrameReq): Promise<void> {
  const api = window.api
  const version = versionOf(req.url)
  const stage = openHiddenStage(req.url, {
    width: GUESS_W,
    height: GUESS_H,
    version,
    // Only problems matter here; the check already reported this version's load.
    onReport: (r) => {
      if (r.type === 'error' && r.where !== 'load') void api.motionStage(req.projectId, r, req.slug).catch(() => {})
    }
  })
  try {
    fitTo(stage.iframe, await stage.client.ready)
    const bitmap = await stage.client.capture(req.t, req.width, req.height)
    let png: string
    try {
      png = pngOf(bitmap)
    } finally {
      bitmap.close()
    }
    await api.motionReply(req.id, { ok: true, png, width: req.width, height: req.height })
  } catch (e) {
    await api.motionReply(req.id, { ok: false, error: errText(e) })
  } finally {
    stage.close()
  }
}

// The file goes to main in pieces of MOTION_UPLOAD_CHUNK, straight from the muxer's parts (no
// second whole copy of the video in memory).
async function upload(jobId: string, parts: Uint8Array[]): Promise<string> {
  const api = window.api
  const begin = await api.motionUploadBegin(jobId)
  if (!begin.ok) throw new Error(begin.error)
  const piece = new Uint8Array(MOTION_UPLOAD_CHUNK)
  let fill = 0
  const send = async (bytes: Uint8Array) => {
    const r = await api.motionUploadChunk(begin.uploadId, bytes)
    if (!r.ok) throw new Error(r.error)
  }
  for (const part of parts) {
    let at = 0
    while (at < part.length) {
      const take = Math.min(MOTION_UPLOAD_CHUNK - fill, part.length - at)
      piece.set(part.subarray(at, at + take), fill)
      fill += take
      at += take
      // A copy, not a view: sending a view would send the whole buffer every time.
      if (fill === MOTION_UPLOAD_CHUNK) {
        await send(piece.slice())
        fill = 0
      }
    }
  }
  if (fill > 0) await send(piece.slice(0, fill))
  return begin.uploadId
}

async function runExport(req: ExportReq, ac: AbortController, control: ReturnType<typeof createSegmentControl>): Promise<void> {
  const api = window.api
  if (ac.signal.aborted) {
    await api.motionReply(req.id, { ok: false, error: 'Export stopped.' })
    return
  }
  const version = versionOf(req.url)
  const m = req.manifest
  const stage = openHiddenStage(req.url, {
    width: m.width,
    height: m.height,
    version,
    onReport: (r) => {
      if (r.type === 'error' && r.where !== 'load') void api.motionStage(req.projectId, r, req.slug).catch(() => {})
    }
  })
  const progress = (p: ExportProgress) => void api.motionProgress({ jobId: req.jobId, ...p }).catch(() => {})
  // Every stage the export opens on top (reloads, segments): all closed when it ends, however.
  const extra = new Set<StageHandle>()
  const segmentUrls = Array.isArray(req.urls) ? req.urls.filter((u) => typeof u === 'string' && u) : []
  const openStage = (slot: number): StageHandle => {
    const url = slot > 0 && segmentUrls[slot - 1] ? segmentUrls[slot - 1] : req.url
    const h = openHiddenStage(url, {
      width: m.width,
      height: m.height,
      version,
      onReport: (r) => {
        if (r.type === 'error' && r.where !== 'load') void api.motionStage(req.projectId, r, req.slug).catch(() => {})
      }
    })
    const handle: StageHandle = {
      client: h.client,
      close() {
        extra.delete(handle)
        h.close()
      }
    }
    extra.add(handle)
    return handle
  }
  try {
    progress({ phase: 'starting', done: 0, total: 0 })
    // The listener must be ready at startup. Encoders and audio are only
    // needed for exports and can load alongside the stage.
    const [{ exportMotion }, audio] = await Promise.all([
      import('../motion/exporter'),
      req.format === 'gif' ? null : import('../motion/audioMix'),
      stage.client.ready.catch(e => { throw new Error(`The scene didn’t load, so it can’t be exported: ${errText(e)}`) })
    ])
    if (ac.signal.aborted) throw new DOMException('Export stopped.', 'AbortError')
    let mix: MotionMix | null = null
    if (audio) {
      progress({ phase: 'audio', done: 0, total: 0 })
      mix = await audio.buildMix(motionMixKey(req.url, version), m, stage.client)
    }
    const out = await exportMotion({
      format: req.format,
      manifest: m,
      stage: stage.client,
      mix,
      signal: ac.signal,
      onProgress: progress,
      scale: req.scale,
      openStage,
      segmentSlots: segmentUrls.length,
      cores: navigator.hardwareConcurrency,
      control,
      // The sections main counted the export for in the computer queue.
      ...(typeof req.workers === 'number' && req.workers > 0 ? { workers: req.workers } : {})
    })
    // The picture work is done; no page is needed for saving.
    stage.close()
    for (const h of [...extra]) h.close()
    progress({ phase: 'saving', done: 0, total: out.size })
    const uploadId = await upload(req.jobId, out.parts)
    await api.motionReply(req.id, {
      ok: true,
      export: {
        format: out.format,
        frames: out.frames,
        duration: out.duration,
        width: out.width,
        height: out.height,
        audio: out.audio,
        codec: out.codec,
        note: out.note,
        lufs: out.lufs,
        uploadId
      }
    })
  } catch (e) {
    await api.motionReply(req.id, { ok: false, error: isAbort(e) ? 'Export stopped.' : errText(e) || 'The export failed.' })
  } finally {
    stage.close()
    for (const h of [...extra]) h.close()
  }
}

export default function MotionHost(): null {
  useEffect(() => {
    const jobs = new Map<string, AbortController>()
    // The memory watch's handle on each export (main's 'memory' requests: src/main/motionMemoryWatch.ts).
    const controls = new Map<string, ReturnType<typeof createSegmentControl>>()
    // One export at a time: the next waits for the one before.
    let queue: Promise<void> = Promise.resolve()
    const off = window.api.onMotionRequest((req: MotionRequest) => {
      if (req.kind === 'check') void check(req).catch(() => {})
      else if (req.kind === 'frame') void frame(req).catch(() => {})
      else if (req.kind === 'export') {
        const ac = new AbortController()
        const control = createSegmentControl()
        jobs.set(req.jobId, ac)
        controls.set(req.jobId, control)
        queue = queue
          .then(() => runExport(req, ac, control))
          .catch(() => {})
          .finally(() => {
            if (jobs.get(req.jobId) === ac) jobs.delete(req.jobId)
            if (controls.get(req.jobId) === control) controls.delete(req.jobId)
          })
      } else if (req.kind === 'memory') {
        const c = controls.get(req.jobId)
        let did = ''
        if (c && req.stop) {
          c.stop()
          did = 'stopped'
        } else if (c) {
          if (req.recycle) did += `fresh stages: ${c.recycle(req.recycle)}`
          if (req.shed) did += `${did ? '; ' : ''}${c.shed() ? 'one section fewer' : 'already one section'}`
        }
        if (did) console.info(`[motion] export ${req.jobId}: ${did}`)
        void window.api.motionReply(req.id, { ok: true }).catch(() => {})
      } else if (req.kind === 'cancel') {
        jobs.get(req.jobId)?.abort()
        void window.api.motionReply(req.id, { ok: true }).catch(() => {})
      }
    })
    return () => {
      off()
      for (const ac of jobs.values()) ac.abort()
    }
  }, [])
  return null
}
