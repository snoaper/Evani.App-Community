// The run video on a report card: make sure there is a saved MP4 (and a poster picture) in the
// project's review folder, and check what may be opened. No Electron here; the tests run it in
// Node with a fake runner (tests/kit-video.test.mjs).
//
// Saved next to the card's other captures, in the same folder (for example
// <project>/<review folder>/video.webm -> video.mp4 and video-poster.jpg). The original is kept.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { GONE_NOTE, NOT_FOUND_NOTE, NO_CONVERTER_NOTE, VIDEO_EXT, mp4Args, posterArgs, videoSiblings, type KitVideoInfo } from '../shared/kitVideo'
import { GuardError } from './assetGuard'
import { resolveCardTarget } from './cardFiles'

export interface RunOptions {
  lowPriority: true // always: converting is never allowed to slow the app
  timeoutMs: number
}
export type Runner = (command: string, args: string[], options: RunOptions) => Promise<{ code: number | null }>

export interface Deps {
  run: Runner
  findFfmpeg: () => Promise<string | null>
  probe?: (full: string) => Promise<number | undefined> // the video's length in seconds, if known
}

const rel = (...parts: string[]) => parts.filter(Boolean).join('/')
const exists = (p: string) => fs.promises.stat(p).then((s) => s.isFile() && s.size > 0, () => false)

// The real runner: the child process, started and then lowered to below-normal priority (what
// scripts/run-low.mjs does), no window, ended if it takes too long. Off the main thread: it is a child.
export const runLowPriority: Runner = (command, args, options) =>
  new Promise((resolve) => {
    let done = false
    const finish = (code: number | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code })
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, args, { windowsHide: true, stdio: 'ignore' })
    } catch {
      return finish(null)
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(null)
    }, options.timeoutMs)
    if (child.pid !== undefined) {
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
      } catch {
        // Gone already or not allowed: it still runs.
      }
    }
    child.on('error', () => finish(null))
    child.on('close', (code) => finish(code))
  })

let ffmpegFound: string | null | undefined
// ffmpeg on the PATH, FFMPEG=<path>, or the usual tools folder (the same places the scripts look).
export async function findFfmpeg(): Promise<string | null> {
  if (ffmpegFound !== undefined) return ffmpegFound
  const tries = [process.env.FFMPEG, 'ffmpeg', path.join(process.env.LOCALAPPDATA ?? '', 'SnoaperTools', 'ffmpeg', 'ffmpeg-8.1.2-essentials_build', 'bin', 'ffmpeg.exe')].filter(Boolean) as string[]
  for (const t of tries) {
    const r = await runLowPriority(t, ['-version'], { lowPriority: true, timeoutMs: 8000 })
    if (r.code === 0) return (ffmpegFound = t)
  }
  return (ffmpegFound = null)
}

const inflight = new Map<string, Promise<KitVideoInfo>>()

// The card's video, ready to show. `dir` is the review folder and `file` the video's name in it
// (both from the card; both checked against the project folder).
export function prepareKitVideo(root: string, dir: string, file: string, deps: Deps, seconds: number | null = null): Promise<KitVideoInfo> {
  const key = `${path.resolve(root)}\n${dir}\n${file}`
  const running = inflight.get(key)
  if (running) return running
  const p = prepare(root, dir, file, deps, seconds).finally(() => inflight.delete(key))
  inflight.set(key, p)
  return p
}

const missing = (note = NOT_FOUND_NOTE): KitVideoInfo => ({ state: 'missing', video: null, poster: null, converted: false, note })

async function prepare(root: string, dir: string, file: string, deps: Deps, seconds: number | null): Promise<KitVideoInfo> {
  const cleanDir = String(dir ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!cleanDir) return missing(GONE_NOTE) // an older card with no folder of its own
  if (!VIDEO_EXT.test(file) || file.includes('/') || file.includes('\\')) return missing()
  let src: string
  try {
    src = await resolveCardTarget(root, rel(cleanDir, file), 'file')
  } catch (e) {
    if (e instanceof GuardError) return missing()
    throw e
  }
  const sib = videoSiblings(file)
  const folder = path.dirname(src)
  const mp4Full = path.join(folder, sib.mp4)
  const posterFull = path.join(folder, sib.poster)
  const ffmpeg = await deps.findFfmpeg()
  let note = ''
  let converted = false
  let video = file

  if (sib.isMp4) {
    video = file
  } else if (await exists(mp4Full) && (await fs.promises.stat(mp4Full)).mtimeMs >= (await fs.promises.stat(src)).mtimeMs) {
    video = sib.mp4
    converted = true
  } else if (ffmpeg) {
    // Written under a temp name and renamed, so a half-made file is never shown or opened.
    const part = path.join(folder, `${sib.base}.part.mp4`)
    const r = await deps.run(ffmpeg, mp4Args(src, part), { lowPriority: true, timeoutMs: 5 * 60_000 })
    if (r.code === 0 && (await exists(part))) {
      await fs.promises.rename(part, mp4Full)
      video = sib.mp4
      converted = true
    } else {
      await fs.promises.rm(part, { force: true }).catch(() => {})
      note = NO_CONVERTER_NOTE.replace('this computer has no video converter', 'the converter could not read it')
    }
  } else {
    note = NO_CONVERTER_NOTE
  }

  let poster: string | null = null
  if (await exists(posterFull)) poster = sib.poster
  else if (ffmpeg) {
    const length = seconds ?? (await deps.probe?.(src).catch(() => undefined)) ?? null
    const r = await deps.run(ffmpeg, posterArgs(src, posterFull, length), { lowPriority: true, timeoutMs: 60_000 })
    if (r.code === 0 && (await exists(posterFull))) poster = sib.poster
  }
  return { state: 'ready', video: rel(cleanDir, video), poster: poster ? rel(cleanDir, poster) : null, converted, note }
}

// What may be opened with the computer's own player: a video file inside the project, nothing else.
export async function resolveVideoToOpen(root: string, relPath: string): Promise<string> {
  if (!VIDEO_EXT.test(String(relPath ?? ''))) throw new GuardError('Only a video file can be opened here', 403)
  return resolveCardTarget(root, String(relPath), 'file')
}
