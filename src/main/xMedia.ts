// Media for Share to X: reading a file's details (ffprobe when it's on PATH,
// otherwise a small MP4/MOV and GIF reader), a preview frame, and ffmpeg fixes
// (convert to H.264/AAC, trim, compress, scale down, GIF to MP4, shrink an
// image). No Electron here, so tests can use it directly.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import type { XEngine, XFixOptions, XMediaInfo, XMediaKind } from '../shared/xshare'

// Kept in step with mediaKindFor/mimeFor in src/shared/xshare.ts (this file
// can't import it at runtime and still load in Node tests).
const KINDS: Record<string, [XMediaKind, string]> = {
  '.jpg': ['image', 'image/jpeg'],
  '.jpeg': ['image', 'image/jpeg'],
  '.png': ['image', 'image/png'],
  '.webp': ['image', 'image/webp'],
  '.bmp': ['image', 'image/bmp'],
  '.tif': ['image', 'image/tiff'],
  '.tiff': ['image', 'image/tiff'],
  '.gif': ['gif', 'image/gif'],
  '.mp4': ['video', 'video/mp4'],
  '.m4v': ['video', 'video/mp4'],
  '.mov': ['video', 'video/quicktime'],
  '.webm': ['video', 'video/webm'],
  '.mkv': ['video', 'video/x-matroska'],
  '.avi': ['video', 'video/x-msvideo']
}

export function kindOf(file: string): [XMediaKind, string] | null {
  return KINDS[path.extname(file).toLowerCase()] ?? null
}

// ---- Finding ffmpeg ----

export interface Tools {
  ffmpeg: string | null
  ffprobe: string | null
}

export function findTools(findOnPath: (name: string) => string | null): Tools {
  return { ffmpeg: findOnPath('ffmpeg'), ffprobe: findOnPath('ffprobe') }
}

// ffmpeg and ffprobe while they run, so quitting Evani.App ends them (stopMediaTools).
const running = new Set<ChildProcess>()
const MAX_STDOUT_BYTES = 64 * 1024 * 1024

function run(file: string, args: string[], opts: { timeoutMs?: number; onStdout?: (chunk: string) => void; binary?: boolean } = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true })
    // Converting a video keeps every core busy for minutes: below normal
    // priority, so the PC stays smooth meanwhile (it still uses the whole PC when free).
    if (child.pid) {
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
      } catch {
        // Normal priority, then.
      }
    }
    running.add(child)
    const out: Buffer[] = []
    let outBytes = 0
    let tooMuch = false
    let err = ''
    let timedOut = false
    const limitMs = opts.timeoutMs ?? 60_000
    // ffmpeg and ffprobe start nothing of their own, so ending them is enough.
    // (This file imports nothing of Evani.App's, so tests load it as it is.)
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, limitMs)
    child.stdout.on('data', (d: Buffer) => {
      // Progress lines needn't be kept; a frame or a report is far below the cap.
      if (outBytes + d.length <= MAX_STDOUT_BYTES) {
        out.push(d)
        outBytes += d.length
      } else tooMuch = true
      opts.onStdout?.(d.toString())
    })
    child.stderr.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-4000)))
    child.on('error', (e) => {
      clearTimeout(timer)
      running.delete(child)
      reject(e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      running.delete(child)
      const name = path.basename(file)
      const limit = limitMs < 90_000 ? `${Math.round(limitMs / 1000)} seconds` : `${Math.round(limitMs / 60_000)} minutes`
      if (timedOut) reject(new Error(`${name} took longer than ${limit}, so it was stopped.`))
      else if (code === 0 && tooMuch && !opts.onStdout) reject(new Error(`${name} sent back more than ${MAX_STDOUT_BYTES / (1024 * 1024)} MB, so it was stopped.`))
      else if (code === 0) resolve(Buffer.concat(out))
      else reject(new Error(`${name} failed (exit ${code}): ${err.trim().split(/\r?\n/).slice(-3).join(' ')}`))
    })
  })
}

// Quitting Evani.App: end any ffmpeg or ffprobe still running (each is a single
// process, so ending it is enough).
export function stopMediaTools(): void {
  for (const child of running) {
    try {
      child.kill()
    } catch {
      // Gone.
    }
  }
  running.clear()
}

// ---- ffprobe ----

function ratio(r: string | undefined): number | undefined {
  if (!r) return undefined
  const [a, b] = r.split('/').map(Number)
  const v = b ? a / b : a
  return Number.isFinite(v) && v > 0 ? v : undefined
}

// Fill in the details from `ffprobe -print_format json -show_format -show_streams`.
export function fromFfprobe(base: XMediaInfo, json: any): XMediaInfo {
  const streams: any[] = json?.streams ?? []
  const v = streams.find((s) => s.codec_type === 'video')
  const a = streams.find((s) => s.codec_type === 'audio')
  const info: XMediaInfo = { ...base, probedWith: 'ffprobe' }
  if (v) {
    info.width = Number(v.width) || undefined
    info.height = Number(v.height) || undefined
    // Rotated phone videos report landscape sizes with a rotation.
    const rotation = Math.abs(Number(v.tags?.rotate ?? v.side_data_list?.find((s: any) => s.rotation !== undefined)?.rotation ?? 0))
    if (rotation === 90 || rotation === 270) [info.width, info.height] = [info.height, info.width]
    if (base.kind === 'video') {
      info.videoCodec = v.codec_name
      info.videoProfile = v.profile
      info.pixFmt = v.pix_fmt
      info.fps = ratio(v.avg_frame_rate) ?? ratio(v.r_frame_rate)
    }
  }
  if (base.kind === 'video') {
    info.audioCodec = a ? a.codec_name : ''
    if (a?.profile) info.audioProfile = a.profile
  }
  const duration = Number(json?.format?.duration ?? v?.duration)
  if (Number.isFinite(duration) && duration > 0) info.duration = duration
  return info
}

// ---- MP4 / MOV without ffprobe ----
// Walks the boxes for moov/mvhd (length), each trak's tkhd (size), hdlr
// (video or sound) and stsd (codec: avc1 = H.264, mp4a = AAC).

interface Box {
  type: string
  start: number // of the content
  end: number
}

function readBoxes(fd: number, start: number, end: number): Box[] {
  const boxes: Box[] = []
  const head = Buffer.alloc(16)
  let pos = start
  while (pos + 8 <= end) {
    fs.readSync(fd, head, 0, 16, pos)
    let size = head.readUInt32BE(0)
    const type = head.toString('latin1', 4, 8)
    let headerSize = 8
    if (size === 1) {
      size = Number(head.readBigUInt64BE(8))
      headerSize = 16
    } else if (size === 0) size = end - pos
    if (size < headerSize) break
    boxes.push({ type, start: pos + headerSize, end: Math.min(pos + size, end) })
    pos += size
  }
  return boxes
}

function readAt(fd: number, pos: number, length: number): Buffer {
  const b = Buffer.alloc(length)
  fs.readSync(fd, b, 0, length, pos)
  return b
}

export function probeMp4(file: string): Partial<XMediaInfo> | null {
  const fd = fs.openSync(file, 'r')
  try {
    const size = fs.fstatSync(fd).size
    const moov = readBoxes(fd, 0, size).find((b) => b.type === 'moov')
    if (!moov) return null
    const info: Partial<XMediaInfo> = { audioCodec: '' }
    for (const box of readBoxes(fd, moov.start, moov.end)) {
      if (box.type === 'mvhd') {
        const b = readAt(fd, box.start, 32)
        const v1 = b[0] === 1
        const timescale = v1 ? b.readUInt32BE(20) : b.readUInt32BE(12)
        const duration = v1 ? Number(b.readBigUInt64BE(24)) : b.readUInt32BE(16)
        if (timescale) info.duration = duration / timescale
      }
      if (box.type !== 'trak') continue
      const trak = readBoxes(fd, box.start, box.end)
      const tkhd = trak.find((b) => b.type === 'tkhd')
      const mdia = trak.find((b) => b.type === 'mdia')
      if (!mdia) continue
      const mdiaBoxes = readBoxes(fd, mdia.start, mdia.end)
      const hdlr = mdiaBoxes.find((b) => b.type === 'hdlr')
      const handler = hdlr ? readAt(fd, hdlr.start + 8, 4).toString('latin1') : ''
      const minf = mdiaBoxes.find((b) => b.type === 'minf')
      const stbl = minf && readBoxes(fd, minf.start, minf.end).find((b) => b.type === 'stbl')
      const stsd = stbl && readBoxes(fd, stbl.start, stbl.end).find((b) => b.type === 'stsd')
      // stsd: version/flags (4), entry count (4), then the first entry's size (4) and format (4).
      const format = stsd ? readAt(fd, stsd.start + 12, 4).toString('latin1') : ''
      if (handler === 'vide') {
        info.videoCodec = ({ avc1: 'h264', avc3: 'h264', hvc1: 'hevc', hev1: 'hevc', av01: 'av1', vp09: 'vp9', mp4v: 'mpeg4' } as Record<string, string>)[format] ?? format
        if (tkhd) {
          const b = readAt(fd, tkhd.start, 92)
          const off = b[0] === 1 ? 88 : 76 // width and height are the last 8 bytes, 16.16 fixed point
          info.width = Math.round(b.readUInt32BE(off) / 65536) || undefined
          info.height = Math.round(b.readUInt32BE(off + 4) / 65536) || undefined
        }
      } else if (handler === 'soun') {
        info.audioCodec = format === 'mp4a' ? 'aac' : ({ 'ac-3': 'ac3', Opus: 'opus', '.mp3': 'mp3', lpcm: 'pcm', sowt: 'pcm', twos: 'pcm' } as Record<string, string>)[format] ?? format
      }
    }
    return info
  } finally {
    fs.closeSync(fd)
  }
}

// ---- GIF without ffprobe: size and frame count ----

export function probeGif(file: string): { width: number; height: number; frames: number } | null {
  const b = fs.readFileSync(file)
  if (b.length < 13 || b.toString('latin1', 0, 3) !== 'GIF') return null
  const width = b.readUInt16LE(6)
  const height = b.readUInt16LE(8)
  let pos = 13
  if (b[10] & 0x80) pos += 3 * (1 << ((b[10] & 0x07) + 1)) // global colour table
  let frames = 0
  const skipSubBlocks = () => {
    while (pos < b.length) {
      const n = b[pos++]
      if (n === 0) return
      pos += n
    }
  }
  while (pos < b.length) {
    const block = b[pos++]
    if (block === 0x3b) break // trailer
    if (block === 0x21) {
      pos++ // label
      skipSubBlocks()
    } else if (block === 0x2c) {
      frames++
      const flags = b[pos + 8]
      pos += 9
      if (flags & 0x80) pos += 3 * (1 << ((flags & 0x07) + 1)) // local colour table
      pos++ // LZW minimum code size
      skipSubBlocks()
    } else break
  }
  return { width, height, frames }
}

// ---- Everything about one file ----

export async function probeMedia(file: string, tools: Tools): Promise<XMediaInfo> {
  const kind = kindOf(file)
  if (!kind) throw new Error(`${path.basename(file)} isn't an image, GIF or video X can take.`)
  const stat = fs.statSync(file)
  if (!stat.isFile()) throw new Error(`${file} isn't a file.`)
  let info: XMediaInfo = { path: file, name: path.basename(file), kind: kind[0], mime: kind[1], size: stat.size, probedWith: 'none' }

  if (info.kind === 'gif') {
    const gif = probeGif(file)
    if (gif) info = { ...info, ...gif, probedWith: 'gif' }
    return info
  }
  if (info.kind === 'image') return { ...info, probedWith: 'image' }

  if (tools.ffprobe) {
    try {
      const out = await run(tools.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { timeoutMs: 30_000 })
      return fromFfprobe(info, JSON.parse(out.toString()))
    } catch {
      // Fall back to reading it ourselves.
    }
  }
  if (info.mime === 'video/mp4' || info.mime === 'video/quicktime') {
    try {
      const mp4 = probeMp4(file)
      if (mp4) info = { ...info, ...mp4, probedWith: 'mp4' }
    } catch {
      // Not a readable MP4.
    }
  }
  return info
}

// One frame as a small JPEG data URL (videos, or images Electron can't read).
export async function frameThumb(file: string, tools: Tools, at = 0): Promise<string | undefined> {
  if (!tools.ffmpeg) return undefined
  try {
    const args = ['-v', 'error', ...(at > 0 ? ['-ss', at.toFixed(2)] : []), '-i', file, '-frames:v', '1', '-vf', 'scale=480:-2', '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '5', 'pipe:1']
    const jpeg = await run(tools.ffmpeg, args, { timeoutMs: 20_000 })
    return jpeg.length ? `data:image/jpeg;base64,${jpeg.toString('base64')}` : undefined
  } catch {
    return undefined
  }
}

// ---- Fixing a file with ffmpeg ----

const even = 'scale=trunc(iw/2)*2:trunc(ih/2)*2'

// Fit inside X's documented 1280x1024 (1024x1280 for portrait).
function fitFilter(info: XMediaInfo): string {
  const portrait = (info.height ?? 0) > (info.width ?? 0)
  const [w, h] = portrait ? [1024, 1280] : [1280, 1024]
  return `scale='min(${w},iw)':'min(${h},ih)':force_original_aspect_ratio=decrease,${even}`
}

// The ffmpeg arguments and output file for a fix. Pure, so tests can check it.
export function fixPlan(info: XMediaInfo, options: XFixOptions, outDir: string, stamp = Date.now()): { args: string[]; out: string; duration?: number } {
  const base = path.basename(info.name, path.extname(info.name)).replace(/[^\w.-]+/g, '_').slice(0, 60)
  if (options.op === 'compressImage') {
    const out = path.join(outDir, `${base}-x-${stamp}.jpg`)
    // Fit within 2048 px on the long side; quality 3 keeps game screenshots crisp.
    return { args: ['-y', '-v', 'error', '-i', info.path, '-vf', "scale='min(2048,iw)':'min(2048,ih)':force_original_aspect_ratio=decrease", '-q:v', '3', out], out }
  }

  const out = path.join(outDir, `${base}-x-${options.op}-${stamp}.mp4`)
  const input: string[] = []
  let duration = info.duration
  const filters: string[] = []
  if (options.op === 'trim') {
    const start = Math.max(0, options.start ?? 0)
    const end = options.end ?? info.duration
    if (end !== undefined && end <= start) throw new Error('The end of the trim must come after its start.')
    // Output options (after -i): frame-accurate, since the file is re-encoded anyway.
    if (start > 0) input.push('-ss', start.toFixed(3))
    if (end !== undefined) input.push('-t', (end - start).toFixed(3))
    duration = end !== undefined ? end - start : info.duration
  }
  if (options.op === 'scale' || options.op === 'gifToMp4') filters.push(fitFilter(info))
  else filters.push(even)

  const video = ['-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-preset', 'medium', '-fpsmax', '60']
  if (options.op === 'compress') {
    if (!info.duration) throw new Error("Can't compress without knowing the video's length (install ffprobe).")
    const targetBytes = (options.targetMB ?? 400) * 1024 * 1024
    const kbps = Math.max(300, Math.floor((targetBytes * 8 * 0.95) / info.duration / 1000) - 128)
    video.push('-b:v', `${kbps}k`, '-maxrate', `${kbps}k`, '-bufsize', `${kbps * 2}k`)
  } else video.push('-crf', '20')

  const audio = info.kind === 'gif' || info.audioCodec === '' ? ['-an'] : ['-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', '128k', '-ac', '2']
  const args = ['-y', '-v', 'error', '-progress', 'pipe:1', '-nostats', '-i', info.path, ...input, '-map', '0:v:0']
  if (!audio.includes('-an')) args.push('-map', '0:a:0?')
  args.push('-vf', filters.join(','), ...video, ...audio, '-movflags', '+faststart', out)
  return { args, out, duration }
}

// Run a fix; reports progress from 0 to 1 when the length is known.
export async function runFix(info: XMediaInfo, options: XFixOptions, outDir: string, tools: Tools, onProgress?: (fraction: number) => void): Promise<string> {
  if (!tools.ffmpeg) throw new Error('ffmpeg isn\'t on PATH. Install it (e.g. "winget install Gyan.FFmpeg") and restart Evani.App.')
  fs.mkdirSync(outDir, { recursive: true })
  const plan = fixPlan(info, options, outDir)
  let buffered = ''
  await run(tools.ffmpeg, plan.args, {
    timeoutMs: 60 * 60_000,
    onStdout: (chunk) => {
      buffered = (buffered + chunk).slice(-2000)
      const m = buffered.match(/out_time_us=(\d+)(?![\s\S]*out_time_us=)/)
      if (m && plan.duration) onProgress?.(Math.min(1, Number(m[1]) / 1e6 / plan.duration))
    }
  })
  if (options.op === 'compressImage' && fs.statSync(plan.out).size > 5 * 1024 * 1024) {
    // Still too big: smaller and a bit lower quality.
    await run(tools.ffmpeg, ['-y', '-v', 'error', '-i', info.path, '-vf', "scale='min(1600,iw)':'min(1600,ih)':force_original_aspect_ratio=decrease", '-q:v', '6', plan.out])
  }
  onProgress?.(1)
  return plan.out
}

// ---- Which engine a project uses (for hashtag ideas) ----

export function detectEngines(folder: string): XEngine[] {
  const found = new Set<XEngine>()
  let names: string[] = []
  try {
    names = fs.readdirSync(folder)
  } catch {
    return []
  }
  const has = (n: string) => names.includes(n)
  if (has('ProjectSettings') && has('Assets')) found.add('unity')
  if (names.some((n) => n.endsWith('.uproject'))) found.add('unreal')
  if (has('project.godot')) found.add('godot')
  if (names.some((n) => n.endsWith('.yyp'))) found.add('gamemaker')
  if (has('main.lua') && has('conf.lua')) found.add('love2d')
  if (names.some((n) => n.endsWith('.p8'))) found.add('pico8')
  if (names.some((n) => n.endsWith('.blend'))) found.add('blender')
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'))
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })
    if (deps.some((d) => d === 'three' || d.startsWith('@react-three/'))) found.add('threejs')
    if (deps.includes('phaser')) found.add('phaser')
    if (deps.some((d) => d === 'pixi.js' || d.startsWith('@pixi/'))) found.add('pixi')
    if (deps.some((d) => d.startsWith('@babylonjs/') || d === 'babylonjs')) found.add('babylon')
  } catch {
    // No package.json.
  }
  try {
    if (/\bbevy\b/.test(fs.readFileSync(path.join(folder, 'Cargo.toml'), 'utf8'))) found.add('bevy')
  } catch {
    // No Cargo.toml.
  }
  return [...found]
}
