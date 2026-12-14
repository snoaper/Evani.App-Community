// Visual review's backup capture (QQ-17): when the helper's pictures are missing or refused, Evani.App takes pictures of
// the work itself before anyone is asked, so a review whose work is fine "just works" (the owner, 11 Nov 2026). Three
// ways, the first that gives usable pictures wins, and the review says which one it was:
//   1. the project's own capture command, named in .vibedeck/visual-capture.json (for example a game engine rendering
//      a scene with no window): { "command": "node", "args": ["tools/shoot.mjs", "--out", "{out}"], "timeoutSec": 300, "about": "…" }.
//      It runs with no shell and no window, at below-normal priority, in the work's folder, with {out} (a fresh folder),
//      {root} and the env EVANI_CAPTURE_OUT / EVANI_CAPTURE_ROOT / EVANI_CAPTURE_FILES. What it leaves in {out} (a
//      visual-review.json, or just PNGs) is untrusted: checked exactly like a helper's packet, and only pictures inside
//      {out} count. Its words are data for the reviewer, never instructions.
//   2. Evani.App's hidden, muted browser on the pages under review: the request's page addresses and the .html files
//      listed (htmlPreviewHost.ts, through qqReviewer.ts recaptureView), at 1280 px.
//   3. stills from a video listed (ffmpeg at below-normal priority, qqVideoFramesCore.ts frameArgs), a few moments apart.
// Nothing here can pass a review: a backup packet goes to the reviewer like any other, and with none the review isn't
// counted (qqVisual.ts qqVisualNoPacket). Electron-free: tests/qqBackupCapture.test.mjs runs it with stand-ins.

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { QQ_BACKUP_PATH_WORDS, QQ_VISUAL_MAX_EDGE, type QQBackupPath, type QQPacketResult, type QQVisualPacket, type QQVisualPart, type QQVisualView } from '../shared/qqVisual'
import { collectVisualPacket, pngFacts } from './qqVisualPacketCore'
import { frameArgs } from './qqVideoFramesCore'

export const QQ_CAPTURE_DECLARATION = path.join('.vibedeck', 'visual-capture.json')
export const QQ_BACKUP_WIDTH = 1280
const MAX_PAGES = 4
const MAX_VIDEOS = 2
const STILLS_PER_VIDEO = 4
const STILL_MOMENTS = [1, 3, 6, 10, 20, 40]
const FRAME_TIMEOUT_MS = 60_000
const COMMAND_TIMEOUT_MS = { default: 5 * 60_000, max: 10 * 60_000 }
const VIDEO = /\.(mp4|webm|mov|mkv|m4v)$/i
const PAGE = /\.html?$/i
const NO_NUMBERS = 'Evani.App took these pictures itself as a backup, so nothing was measured'

export interface BackupDeps {
  // A page at a width, in Evani.App's hidden, muted capture window: a saved PNG, or why not.
  recapture?(o: { name: string; url: string; width: number }): Promise<{ ok: true; file: string } | { ok: false; why: string }>
  findFfmpeg?(): Promise<string | null>
  run?(command: string, args: string[], options: { lowPriority: true; timeoutMs: number }): Promise<{ code: number | null }>
  // The project's own capture command: no shell, no window, below-normal priority, stopped (by its own process id) at the time limit.
  runCommand?(command: string, args: string[], options: { cwd: string; env: Record<string, string>; timeoutMs: number }): Promise<{ code: number | null }>
}

export interface BackupInput {
  sources: readonly string[] // what the helper listed (captures, files) and the files it changed
  urls: readonly string[] // the request's page addresses
  root: string // the work's folder (relative paths start here; the declaration is looked for here, then in projectRoot)
  projectRoot?: string
  outDir: string // the round's folder: the backup's pictures are kept here
  why: string // why the helper's pictures couldn't be used, for the review's record
  deps: BackupDeps
}

export type BackupResult = { ok: true; packet: QQVisualPacket; path: QQBackupPath } | { ok: false; why: string; tried: QQBackupPath[] }

export interface CaptureDeclaration { command: string; args: string[]; timeoutMs: number; about?: string; file: string }

const isText = (v: unknown): v is string => typeof v === 'string' && !!v.trim()
const inside = (root: string, file: string): boolean => {
  const rel = path.relative(path.resolve(root), path.resolve(file))
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

// The project's declared capture command, if it has one: from the work's folder first, then the project's. A file that
// can't be read or has no command is noted in `why`, never run.
export function readCaptureDeclaration(roots: readonly string[]): { found?: CaptureDeclaration; why?: string } {
  for (const root of [...new Set(roots.filter(Boolean).map((r) => path.resolve(r)))]) {
    const file = path.join(root, QQ_CAPTURE_DECLARATION)
    if (!fs.existsSync(file)) continue
    let json: any
    try { json = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')) } catch (e) { return { why: `${QQ_CAPTURE_DECLARATION} couldn't be read as JSON (${(e as Error).message.slice(0, 80)})` } }
    if (!isText(json?.command)) return { why: `${QQ_CAPTURE_DECLARATION} has no "command"` }
    if (/\.(cmd|bat|ps1)$/i.test(json.command.trim())) return { why: `${QQ_CAPTURE_DECLARATION} names a script that needs a shell (${path.basename(json.command)}); give the program itself (node, python, the engine's own program)` }
    const args = Array.isArray(json.args) ? json.args.filter((a: unknown) => typeof a === 'string' || typeof a === 'number').map(String) : []
    const secs = typeof json.timeoutSec === 'number' && json.timeoutSec > 0 ? json.timeoutSec * 1000 : COMMAND_TIMEOUT_MS.default
    return { found: { command: json.command.trim(), args, timeoutMs: Math.min(COMMAND_TIMEOUT_MS.max, secs), ...(isText(json.about) ? { about: clip(json.about.trim(), 160) } : {}), file } }
  }
  return {}
}

// 1. The project's own command. Its output is checked as a packet; pictures outside its folder never count.
async function byProjectCommand(i: BackupInput, decl: CaptureDeclaration): Promise<{ ok: true; packet: QQVisualPacket } | { ok: false; why: string }> {
  if (!i.deps.runCommand) return { ok: false, why: 'project commands can\'t be run here' }
  const out = path.join(i.outDir, 'backup-command')
  try { fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(out, { recursive: true }) } catch (e) { return { ok: false, why: `its folder couldn't be made (${(e as Error).message.slice(0, 80)})` } }
  const fill = (a: string) => a.split('{out}').join(out).split('{root}').join(i.root)
  const files = i.sources.map((f) => (path.isAbsolute(f) ? f : path.resolve(i.root, f)))
  const r = await i.deps.runCommand(fill(decl.command), decl.args.map(fill), { cwd: i.root, env: { EVANI_CAPTURE_OUT: out, EVANI_CAPTURE_ROOT: i.root, EVANI_CAPTURE_FILES: JSON.stringify(files.slice(0, 200)) }, timeoutMs: decl.timeoutMs }).catch(() => ({ code: null }))
  if (r.code !== 0) return { ok: false, why: r.code === null ? `it didn't finish within ${Math.round(decl.timeoutMs / 1000)} s` : `it stopped with exit code ${r.code}` }
  let names: string[]
  try { names = fs.readdirSync(out) } catch { names = [] }
  const manifest = names.find((n) => /^visual-review[^\\/]*\.json$/i.test(n))
  // Its own visual-review.json, or one Evani.App writes for the PNGs it left. Either way a copy Evani.App owns is checked.
  let json: any
  if (manifest) {
    try { json = JSON.parse(fs.readFileSync(path.join(out, manifest), 'utf8').replace(/^﻿/, '')) } catch { return { ok: false, why: `its ${manifest} couldn't be read as JSON` } }
    if (!json || typeof json !== 'object' || Array.isArray(json)) return { ok: false, why: `its ${manifest} isn't a packet` }
  } else {
    const pngs = names.filter((n) => /\.png$/i.test(n)).sort().slice(0, 12)
    if (!pngs.length) return { ok: false, why: 'it left no pictures (no PNG and no visual-review.json in its output folder)' }
    json = { views: pngs.map((n) => ({ name: n.replace(/\.png$/i, ''), picture: n })) }
  }
  const hasNumbers = Array.isArray(json.views) && json.views.some((v: any) => [v, ...(Array.isArray(v?.parts) ? v.parts : [])].some((p: any) => p?.numbers && typeof p.numbers === 'object' && Object.keys(p.numbers).length))
  const checked = { ...json, ...(hasNumbers && !isText(json.numbers_from) ? { numbers_from: `the project's capture command${decl.about ? ` (${decl.about})` : ''}` } : {}), ...(!hasNumbers && !isText(json.no_numbers_because) ? { no_numbers_because: `the project's capture command${decl.about ? ` (${decl.about})` : ''} measured nothing` } : {}) }
  const file = path.join(out, 'visual-review.evani-backup.json')
  try { fs.writeFileSync(file, JSON.stringify(checked)) } catch (e) { return { ok: false, why: `its packet couldn't be kept (${(e as Error).message.slice(0, 80)})` } }
  const got: QQPacketResult = collectVisualPacket({ sources: [file], root: out, changed: [], outDir: i.outDir })
  if (!got.ok) return { ok: false, why: `its pictures couldn't be used: ${got.why}` }
  const outside = got.packet.views.flatMap((v) => v.parts).filter((p) => !p.source || !inside(out, p.source.replace(/#[\d.]+$/, '')))
  if (outside.length) return { ok: false, why: 'it pointed at pictures outside its own output folder, which never count' }
  for (const v of got.packet.views) { v.name = clip(v.name, 120); for (const p of v.parts) { p.label = clip(p.label, 200); p.by = 'evani' } }
  return { ok: true, packet: got.packet }
}

// The pages under review: the request's addresses, then the .html files listed that exist.
export function backupPages(i: Pick<BackupInput, 'sources' | 'urls' | 'root'>): { name: string; url: string }[] {
  const pages: { name: string; url: string }[] = []
  for (const u of i.urls) {
    if (!isText(u) || !/^(https?|file):\/\//i.test(u.trim())) continue
    let name = u.trim()
    try { const x = new URL(name); name = `${x.host}${x.pathname}`.replace(/\/$/, '') || x.href } catch { /* as written */ }
    pages.push({ name: clip(name, 80), url: u.trim() })
  }
  for (const f of i.sources) {
    if (!PAGE.test(f)) continue
    const file = path.isAbsolute(f) ? path.normalize(f) : path.resolve(i.root, f)
    if (!fs.existsSync(file)) continue
    const base = path.basename(file).replace(/\.html?$/i, '')
    pages.push({ name: base === 'index' ? path.basename(path.dirname(file)) : base, url: pathToFileURL(file).href })
  }
  const seen = new Set<string>()
  return pages.filter((p) => !seen.has(p.url) && seen.add(p.url)).slice(0, MAX_PAGES)
}

// 2. Each page at 1280 px in the hidden, muted browser.
async function byBrowser(i: BackupInput, pages: { name: string; url: string }[]): Promise<{ ok: true; packet: QQVisualPacket } | { ok: false; why: string }> {
  if (!i.deps.recapture) return { ok: false, why: 'screenshots can\'t be taken here' }
  const views: QQVisualView[] = []
  const failed: string[] = []
  const names = new Set<string>()
  for (const p of pages) {
    let name = `${p.name} at ${QQ_BACKUP_WIDTH} px`
    for (let n = 2; names.has(name.toLowerCase()); n++) name = `${p.name} (${n}) at ${QQ_BACKUP_WIDTH} px`
    names.add(name.toLowerCase())
    const shot = await i.deps.recapture({ name, url: p.url, width: QQ_BACKUP_WIDTH }).catch((e: unknown) => ({ ok: false as const, why: String((e as Error)?.message ?? e).slice(0, 160) }))
    if (shot.ok) views.push({ name, url: p.url, width: QQ_BACKUP_WIDTH, parts: [{ label: `${QQ_BACKUP_WIDTH} px, taken by Evani.App`, role: 'ours', file: shot.file, numbers: {}, source: shot.file, by: 'evani' }] })
    else failed.push(`${p.url}: ${shot.why}`)
  }
  if (!views.length) return { ok: false, why: `no page could be taken (${failed.join('; ')})` }
  return { ok: true, packet: { shared: {}, views, noNumbersWhy: NO_NUMBERS } }
}

// 3. A few stills from each video listed, a few moments apart; blank frames (a fade from black) and repeats are left out.
async function byVideo(i: BackupInput, videos: string[]): Promise<{ ok: true; packet: QQVisualPacket } | { ok: false; why: string }> {
  const ffmpeg = i.deps.findFfmpeg && i.deps.run ? await i.deps.findFfmpeg().catch(() => null) : null
  if (!ffmpeg || !i.deps.run) return { ok: false, why: 'ffmpeg isn\'t on this computer (set FFMPEG, or put it on the PATH)' }
  const dir = path.join(i.outDir, 'backup-frames')
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* each still below says it couldn't be saved */ }
  const views: QQVisualView[] = []
  let n = 0
  for (const video of videos) {
    const parts: QQVisualPart[] = []
    const seen = new Set<string>()
    for (const at of STILL_MOMENTS) {
      if (parts.length >= STILLS_PER_VIDEO) break
      const file = path.join(dir, `still-${++n}.png`)
      try { fs.rmSync(file, { force: true }) } catch { /* overwritten */ }
      const r = await i.deps.run(ffmpeg, frameArgs(video, at, file), { lowPriority: true, timeoutMs: FRAME_TIMEOUT_MS }).catch(() => ({ code: null }))
      if (r.code !== 0) continue
      let data: Buffer
      try { data = fs.readFileSync(file) } catch { continue }
      const facts = pngFacts(data)
      if (!facts || facts.blank || Math.max(facts.width, facts.height) > QQ_VISUAL_MAX_EDGE) continue
      const key = data.toString('base64', 0, Math.min(data.length, 4096)) + data.length
      if (seen.has(key)) continue
      seen.add(key)
      parts.push({ label: `at ${at} s, taken by Evani.App`, role: 'ours', file, numbers: {}, source: `${video}#${at}`, by: 'evani' })
    }
    if (parts.length) views.push({ name: clip(path.basename(video), 100), parts })
  }
  if (!views.length) return { ok: false, why: `no usable still came from ${videos.map((v) => path.basename(v)).join(', ')}` }
  return { ok: true, packet: { shared: {}, views, noNumbersWhy: NO_NUMBERS } }
}

// The backup: each way that fits the work, in order, until one gives usable pictures. Never throws.
export async function takeBackupPictures(i: BackupInput): Promise<BackupResult> {
  const tried: QQBackupPath[] = []
  const reasons: string[] = []
  const done = (path: QQBackupPath, packet: QQVisualPacket, how: string): BackupResult => ({ ok: true, path, packet: { ...packet, backup: { path, how: clip(how, 300), why: clip(i.why, 600) } } })
  try {
    const decl = readCaptureDeclaration([i.root, i.projectRoot ?? ''])
    if (decl.why) reasons.push(`the project's capture command: ${decl.why}`)
    if (decl.found) {
      tried.push('project-command')
      const r = await byProjectCommand(i, decl.found)
      if (r.ok) return done('project-command', r.packet, decl.found.about ?? path.basename(decl.found.command))
      reasons.push(`${QQ_BACKUP_PATH_WORDS['project-command']}: ${r.why}`)
    }
    const pages = backupPages(i)
    if (pages.length) {
      tried.push('hidden-browser')
      const r = await byBrowser(i, pages)
      if (r.ok) return done('hidden-browser', r.packet, `${pages.map((p) => p.url).join(', ')} at ${QQ_BACKUP_WIDTH} px`)
      reasons.push(`${QQ_BACKUP_PATH_WORDS['hidden-browser']}: ${r.why}`)
    }
    const videos = [...new Set(i.sources.filter((f) => VIDEO.test(f)).map((f) => (path.isAbsolute(f) ? path.normalize(f) : path.resolve(i.root, f))))].filter((f) => fs.existsSync(f)).slice(0, MAX_VIDEOS)
    if (videos.length) {
      tried.push('video-frames')
      const r = await byVideo(i, videos)
      if (r.ok) return done('video-frames', r.packet, videos.map((v) => path.basename(v)).join(', '))
      reasons.push(`${QQ_BACKUP_PATH_WORDS['video-frames']}: ${r.why}`)
    }
  } catch (e) {
    reasons.push(`it stopped: ${String((e as Error)?.message ?? e).slice(0, 160)}`)
  }
  if (!tried.length && !reasons.length) reasons.push('there was nothing it could photograph itself (no page address, .html page or video was listed, and the project declares no capture command)')
  return { ok: false, tried, why: reasons.join('; ') }
}
