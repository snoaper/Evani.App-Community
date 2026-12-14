// The music a motion gets, and what the user thinks of it, without Electron (motion.ts wires it;
// tests/motionMusic.test.mjs drives it).
//
//   Where      <project>/motion/.motion/music.json (Evani.App's own, ignored by git): every choice
//              (which style, tempo and variant, for which motion, when and why) and every like or
//              "not this music". The user's verdicts across projects go to one file in Evani.App's
//              data folder (setMusicUserFile), so a style they keep turning down weighs a little
//              everywhere.
//   Choosing   shared/motionMusic.ts chooseMusic: the brief, the design, the last 5 videos here and
//              the feedback. No model call.
//   Applying   the motion.json music clip: style, bpm and seed change; its timing, volume, fades and
//              ducking stay. A motion with no music clip gets one at the start.
//   Composed   the Motion AI may write a "score" on the clip (shared/motionScore.ts): it plays instead
//              of the style, which stays as the fallback. syncComposedMusic records it ("composed by
//              the AI", with its reason) under its closest style, so the recent-use rules count it;
//              "Not this music" on it asks the AI for a different piece (the old one is noted as
//              turned down), or, when no AI can take it, falls back to the picker.

import fs from 'node:fs'
import path from 'node:path'
import { MOTION_DIR, MOTION_MANIFEST, MOTION_STATE_DIR } from '../shared/motion'
import { PRESETS } from '../shared/motionAudio'
import { parseScore, scoreKey, scoreSummary, type MotionScore } from '../shared/motionScore'
import { parseSong } from '../shared/motionSong'
import { chooseMusic, designOf, type MusicBrief, type MusicChoice, type MusicFeedback, type MusicHistoryEntry } from '../shared/motionMusic'
import { writeFileAtomicSync } from './atomicWriteCore'

const MAX_HISTORY = 200
const MAX_FEEDBACK = 300
const MAX_USER_FEEDBACK = 600
const MAX_CODE_BYTES = 400 * 1024

export interface MusicRecord extends MusicHistoryEntry {
  label?: string
  variant?: string
  brief?: string // the words it was chosen from (kept so a later re-pick has them)
  by?: 'new' | 'not-this' | 'custom' | 'agent' | 'composed'
  score?: string // a composed piece's scoreKey (by 'composed'); preset is then its closest style
}

export const COMPOSED_LABEL = 'Composed for this video'

export interface MusicBook {
  v: 1
  history: MusicRecord[]
  feedback: MusicFeedback[]
}

export interface UserMusicFeedback extends MusicFeedback {
  project: string // the project's folder, lower-cased: verdicts from other projects weigh less
}

const MUSIC_NAMES = new Set(PRESETS.filter((p) => p.kind === 'music').map((p) => p.name))
const one = (s: unknown, n: number): string => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)
const projectKey = (projectPath: string): string => path.resolve(projectPath).toLowerCase()

export const musicBookFile = (projectPath: string): string => path.join(projectPath, MOTION_DIR, MOTION_STATE_DIR, 'music.json')

let userFile: string | null = null
// Evani.App's data folder file for the user's verdicts across projects (null: none kept).
export function setMusicUserFile(file: string | null): void {
  userFile = file
}

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''))
  } catch {
    return null
  }
}

const isEntry = (h: any): h is MusicRecord => !!h && typeof h === 'object' && typeof h.slug === 'string' && (typeof h.preset === 'string' || typeof h.src === 'string') && Number.isFinite(h.at)
const isFeedback = (f: any): f is MusicFeedback => !!f && typeof f === 'object' && (f.verdict === 'like' || f.verdict === 'reject') && (typeof f.preset === 'string' || typeof f.src === 'string' || typeof f.score === 'string') && Number.isFinite(f.at)

export function readMusicBook(projectPath: string): MusicBook {
  const raw = readJson(musicBookFile(projectPath))
  return {
    v: 1,
    history: Array.isArray(raw?.history) ? raw.history.filter(isEntry) : [],
    feedback: Array.isArray(raw?.feedback) ? raw.feedback.filter(isFeedback) : []
  }
}

function writeMusicBook(projectPath: string, book: MusicBook): void {
  const file = musicBookFile(projectPath)
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const ignore = path.join(dir, '.gitignore')
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n')
  const out: MusicBook = { v: 1, history: book.history.slice(-MAX_HISTORY), feedback: book.feedback.slice(-MAX_FEEDBACK) }
  writeFileAtomicSync(file, JSON.stringify(out, null, 2) + '\n')
}

export function readUserFeedback(file: string | null = userFile): UserMusicFeedback[] {
  if (!file) return []
  const raw = readJson(file)
  return Array.isArray(raw?.feedback) ? raw.feedback.filter((f: any) => isFeedback(f) && typeof (f as any).project === 'string') : []
}

function addUserFeedback(entry: UserMusicFeedback, file: string | null = userFile): void {
  if (!file) return
  try {
    const list = [...readUserFeedback(file), entry].slice(-MAX_USER_FEEDBACK)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    writeFileAtomicSync(file, JSON.stringify({ v: 1, feedback: list }, null, 2) + '\n')
  } catch {
    // Only a mild hint for other projects; this project's own book still has it.
  }
}

// Each motion's latest choice, oldest first: the "last videos" the chooser avoids repeating.
function recentOf(book: MusicBook, except?: string): MusicHistoryEntry[] {
  const latest = new Map<string, MusicRecord>()
  for (const h of book.history) if (h.slug !== except) latest.set(h.slug, h)
  return [...latest.values()].sort((a, b) => a.at - b.at)
}

export interface PickInput {
  slug: string
  title: string
  brief?: string
  seconds?: number
  design?: Pick<MusicBrief, 'palette' | 'pace' | 'seconds'>
  exclude?: string[]
  userFile?: string | null
}

export function pickMusic(projectPath: string, i: PickInput): MusicChoice {
  const book = readMusicBook(projectPath)
  const here = projectKey(projectPath)
  const elsewhere = readUserFeedback(i.userFile === undefined ? userFile : i.userFile).filter((f) => f.project !== here)
  const text = [i.title, i.brief].filter(Boolean).join('\n')
  const brief: MusicBrief = { text, ...(i.seconds ? { seconds: i.seconds } : {}), ...(i.design ?? {}) }
  return chooseMusic(brief, { seedKey: i.slug, recent: recentOf(book, i.slug), feedback: book.feedback, elsewhere, exclude: i.exclude })
}

export function recordChoice(projectPath: string, slug: string, c: MusicChoice, by: MusicRecord['by'], brief?: string, now = Date.now()): void {
  const book = readMusicBook(projectPath)
  book.history.push({ slug, preset: c.preset, bpm: c.bpm, seed: c.seed, at: now, reason: c.reason, label: c.label, variant: c.variant, by, ...(brief ? { brief: one(brief, 1200) } : {}) })
  writeMusicBook(projectPath, book)
}

// The clip motion.json plays as music: the first one marked music, or the first music preset.
export function musicClipIndex(audio: unknown): number {
  if (!Array.isArray(audio)) return -1
  const marked = audio.findIndex((c) => c && typeof c === 'object' && (c as any).kind === 'music')
  if (marked >= 0) return marked
  return audio.findIndex((c) => c && typeof c === 'object' && MUSIC_NAMES.has(String((c as any).preset ?? '').toLowerCase()))
}

// motion.json with its music clip set to a style (or a custom file). Timing, volume, fades, loop
// and ducking are kept; a manifest with no music clip gets one at the start.
export function applyMusic(manifest: Record<string, unknown>, m: { preset: string; bpm: number; seed: number } | { src: string }): Record<string, unknown> {
  const audio = Array.isArray(manifest.audio) ? [...manifest.audio] : []
  const i = musicClipIndex(audio)
  const old: Record<string, unknown> = i >= 0 && audio[i] && typeof audio[i] === 'object' ? { ...(audio[i] as Record<string, unknown>) } : { id: 'music', kind: 'music', at: 0, gain: 0.6, fadeOut: 1 }
  delete old.src
  delete old.preset
  delete old.sound
  delete old.bpm
  delete old.seed
  delete old.score
  delete old.trimStart
  delete old.trimEnd
  const clip: Record<string, unknown> = { ...old, kind: 'music', ...('src' in m ? { src: m.src, loop: true } : { preset: m.preset, bpm: m.bpm, seed: m.seed }) }
  if (i >= 0) audio[i] = clip
  else audio.unshift(clip)
  return { ...manifest, audio }
}

export interface MusicNow {
  preset?: string
  label?: string
  bpm?: number
  src?: string
  reason?: string
  variant?: string
  liked?: boolean
  composed?: boolean // a piece the Motion AI wrote for this video plays
  scoreProblem?: string // the clip has a score that can't play (the style plays instead)
  song?: boolean // an Evani.motion Audio song (music written as code) plays
}

const MUSIC_STYLE_NAMES: readonly string[] = [...MUSIC_NAMES]

// The music clip's composed score: the checked score, a problem (it can't play), or none.
function composedOf(clip: any): { score: MotionScore; key: string } | { problem: string } | null {
  if (!clip || typeof clip !== 'object' || clip.score === undefined || clip.score === null) return null
  const r = parseScore(clip.score, { styles: MUSIC_STYLE_NAMES })
  return r.ok ? { score: r.score, key: scoreKey(r.score) } : { problem: r.problems[0] ?? 'The score could not be read.' }
}

// What the motion plays as music now, and why it was chosen (when Evani.App or its AI chose it).
export function musicNow(projectPath: string, slug: string): MusicNow | null {
  const raw = readJson(path.join(projectPath, MOTION_DIR, slug, MOTION_MANIFEST))
  const i = musicClipIndex(raw?.audio)
  if (i < 0) return null
  const c = raw.audio[i]
  const book = readMusicBook(projectPath)
  const comp = composedOf(c)
  if (comp && 'score' in comp) {
    const rec = [...book.history].reverse().find((h) => h.slug === slug && h.score === comp.key)
    const fb = [...book.feedback].reverse().find((f) => f.score === comp.key)
    const reason = comp.score.reason || rec?.reason || 'The Motion AI wrote this piece for this video.'
    return {
      composed: true,
      label: COMPOSED_LABEL,
      bpm: comp.score.bpm,
      ...(comp.score.style ? { preset: comp.score.style } : {}),
      reason,
      variant: scoreSummary(comp.score),
      ...(fb?.verdict === 'like' ? { liked: true } : {})
    }
  }
  // An Evani.motion Audio song: its title and tempo (from the inline song, or read from song.js).
  if (!comp && c.song !== undefined && c.song !== null && c.song !== '' && !c.src && !c.sound) {
    let title: string | undefined
    let bpm: number | undefined
    const file = typeof c.song === 'string' && /^[\w./-]+\.m?js$/.test(c.song) && !c.song.includes('..') ? c.song : undefined
    if (typeof c.song === 'object') {
      const r = parseSong(c.song)
      if (r.ok) {
        title = r.song.title || undefined
        bpm = r.song.bpm
      }
    } else if (file) {
      try {
        const text = fs.readFileSync(path.join(projectPath, MOTION_DIR, slug, file), 'utf8').slice(0, 40_000)
        const b = /\bbpm\s*:\s*(\d+(?:\.\d+)?)/.exec(text)
        const t = /\btitle\s*:\s*['"`]([^'"`\n]{1,60})['"`]/.exec(text)
        if (b) bpm = Number(b[1])
        if (t) title = t[1]
      } catch {
        // not there yet: the Music editor says why
      }
    }
    return {
      song: true,
      label: `${title ?? 'Song'} (written as code${file ? `, ${file}` : ''})`,
      ...(bpm && Number.isFinite(bpm) ? { bpm } : {}),
      reason: 'Music written as code with Evani.motion Audio. Open the Music editor below to play it live on the DJ decks; ask Motion AI to change it.'
    }
  }
  const preset = typeof c.preset === 'string' ? c.preset.toLowerCase() : undefined
  const src = typeof c.src === 'string' ? c.src : undefined
  const rec = [...book.history].reverse().find((h) => h.slug === slug && (preset ? h.preset === preset && (c.seed === undefined || h.seed === c.seed) : h.src === src))
  const fb = [...book.feedback].reverse().find((f) => (preset ? f.preset === preset : f.src === src))
  const label = preset ? PRESETS.find((p) => p.name === preset)?.label : undefined
  return {
    ...(preset ? { preset } : {}),
    ...(label ? { label } : {}),
    ...(Number.isFinite(c.bpm) ? { bpm: c.bpm } : {}),
    ...(src ? { src } : {}),
    ...(rec?.reason ? { reason: rec.reason } : {}),
    ...(rec?.variant ? { variant: rec.variant } : {}),
    ...(fb?.verdict === 'like' ? { liked: true } : {}),
    ...(comp && 'problem' in comp ? { scoreProblem: comp.problem } : {})
  }
}

// The composed pieces turned down in this project, newest first, in one line each.
function rejectedPieces(book: MusicBook): string[] {
  const latest = new Map<string, MusicFeedback>()
  for (const f of [...book.feedback].sort((a, b) => a.at - b.at)) if (f.score) latest.set(f.score, f)
  return [...latest.values()].filter((f) => f.verdict === 'reject').reverse().map((f) => f.variant || f.style || 'a composed piece').slice(0, 6)
}

// The styles the project's other recent videos play (their latest choice each), newest first.
function recentStyles(book: MusicBook, except: string): string[] {
  return [...new Set(recentOf(book, except).map((h) => h.preset).filter(Boolean).reverse())].slice(0, RECENT_STYLES)
}
const RECENT_STYLES = 5

// The agent's line about this motion's music: why it was chosen, the styles and composed pieces
// turned down here, and what the last videos used.
export function musicLine(projectPath: string, slug: string): string {
  const now = musicNow(projectPath, slug)
  const book = readMusicBook(projectPath)
  const verdicts = new Map<string, 'like' | 'reject'>()
  for (const f of [...book.feedback].sort((a, b) => a.at - b.at)) if (f.preset) verdicts.set(f.preset, f.verdict)
  const down = [...verdicts].filter(([, v]) => v === 'reject').map(([p]) => p)
  const pieces = rejectedPieces(book)
  const recent = recentStyles(book, slug)
  const parts: string[] = []
  if (now?.composed) parts.push(`it plays a piece composed for this video (${now.variant}): ${now.reason}`)
  else if (now?.reason) parts.push(`it plays ${now.preset ?? now.src}${now.variant ? ` (${now.variant})` : ''}, chosen because: ${now.reason}`)
  if (now?.scoreProblem) parts.push(`its composed score can't play (${now.scoreProblem}), so the picked style plays until it is fixed`)
  if (down.length) parts.push(`the user turned down these styles in this project, so don't use them: ${down.join(', ')}`)
  if (pieces.length) parts.push(`the user turned down these composed pieces here, so write something clearly different: ${pieces.join(' | ')}`)
  if (recent.length) parts.push(`the last videos here used these styles, so lean away from them: ${recent.join(', ')}`)
  return parts.join('; ')
}

export type ComposedSync = { state: 'none' } | { state: 'composed'; recorded: boolean; summary: string } | { state: 'invalid'; problem: string; fellBack: boolean }

// After the Motion AI saves: a new valid score on the music clip is recorded as "composed by the
// AI" with its reason (under its closest style, so the recent-use rules count it). A score that
// can't play leaves the picked style playing; a clip with neither a usable score nor a style gets
// the picker's choice beside the broken score (so the video is never silent and the AI can fix it).
export function syncComposedMusic(projectPath: string, slug: string, now = Date.now()): ComposedSync {
  const file = path.join(projectPath, MOTION_DIR, slug, MOTION_MANIFEST)
  const raw = readJson(file)
  const i = musicClipIndex(raw?.audio)
  const clip = i >= 0 ? raw.audio[i] : null
  const comp = composedOf(clip)
  if (!comp) return { state: 'none' }
  const book = readMusicBook(projectPath)
  const last = [...book.history].reverse().find((h) => h.slug === slug)
  if ('problem' in comp) {
    const playable = (typeof clip.preset === 'string' && MUSIC_NAMES.has(clip.preset.toLowerCase())) || typeof clip.src === 'string'
    if (playable) return { state: 'invalid', problem: comp.problem, fellBack: false }
    const choice = pickMusic(projectPath, { slug, title: one(raw.title, 200), brief: last?.brief, design: designNow(path.dirname(file), raw) })
    const audio = [...raw.audio]
    audio[i] = { ...clip, kind: 'music', preset: choice.preset, bpm: choice.bpm, seed: choice.seed }
    writeFileAtomicSync(file, JSON.stringify({ ...raw, audio }, null, 2) + '\n')
    recordChoice(projectPath, slug, choice, 'new', last?.brief, now)
    return { state: 'invalid', problem: comp.problem, fellBack: true }
  }
  const summary = scoreSummary(comp.score)
  if (last?.score === comp.key) return { state: 'composed', recorded: false, summary }
  const style = comp.score.style ?? (typeof clip.preset === 'string' ? clip.preset.toLowerCase() : '')
  book.history.push({
    slug,
    preset: MUSIC_NAMES.has(style) ? style : '',
    bpm: comp.score.bpm,
    at: now,
    reason: one(comp.score.reason || 'Composed by the Motion AI for this video.', 400),
    label: COMPOSED_LABEL,
    variant: summary,
    by: 'composed',
    score: comp.key,
    ...(last?.brief ? { brief: last.brief } : {})
  })
  writeMusicBook(projectPath, book)
  return { state: 'composed', recorded: true, summary }
}

// What the Motion AI is asked when the user turns down the piece it composed.
export function composeAgainRequest(projectPath: string, slug: string, rejected: { summary: string; style?: string }): string {
  const book = readMusicBook(projectPath)
  const recent = recentStyles(book, slug)
  const pieces = rejectedPieces(book)
  return [
    `The user pressed "Not this music" on the piece you composed for this video (${rejected.summary}${rejected.style ? `; closest style ${rejected.style}` : ''}).`,
    'Write a new, clearly different score for it now on the music clip in motion.json: another style, key, tempo, instruments and groove that still fit the video, its scenes and its length. Change nothing else.',
    ...(pieces.length ? [`Pieces turned down here (don't write anything like them): ${pieces.join(' | ')}.`] : []),
    ...(recent.length ? [`The last videos here used these styles, so lean away from them: ${recent.join(', ')}.`] : []),
    'Then tell the user in one plain sentence what the new piece is like.'
  ].join(' ')
}

// The design the motion shows now: its background, the colours in its entry code, how often it
// cuts (markers) and its length.
function designNow(dir: string, raw: any): Pick<MusicBrief, 'palette' | 'pace' | 'seconds'> {
  let code = ''
  const entry = typeof raw?.entry === 'string' && /^[\w./-]+$/.test(raw.entry) && !raw.entry.includes('..') ? raw.entry : 'scene.js'
  try {
    const file = path.join(dir, entry)
    if (fs.statSync(file).size <= MAX_CODE_BYTES) code = fs.readFileSync(file, 'utf8')
  } catch {
    // No code to read: the background alone.
  }
  return designOf({ background: typeof raw?.background === 'string' ? raw.background : undefined, code, markers: Array.isArray(raw?.markers) ? raw.markers.length : 0, duration: Number(raw?.duration) })
}

export type MusicVerdictResult =
  | { ok: true; message: string; choice?: MusicChoice; manifest?: Record<string, unknown>; composing?: boolean }
  | { ok: false; error: string }

// The user's verdict on the music a motion plays now. 'reject': remembered (this project: never
// chosen again unless nothing else is left; other projects: a mild penalty), and the motion gets
// the next best style for its brief and design straight away. 'like': remembered as a plus.
// On a composed piece: the verdict is kept for that piece (a style is never banned for it); a
// rejection asks the Motion AI for a different piece through `compose` (true: it took the request,
// and the old piece plays until the new one is saved), or, when it can't, the picker takes over.
export function musicVerdict(
  projectPath: string,
  slug: string,
  verdict: 'like' | 'reject',
  o: { now?: number; userFile?: string | null; compose?: (request: string) => boolean } = {}
): MusicVerdictResult {
  const now = o.now ?? Date.now()
  const dir = path.join(projectPath, MOTION_DIR, slug)
  const file = path.join(dir, MOTION_MANIFEST)
  const raw = readJson(file)
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'That motion isn’t there any more.' }
  const i = musicClipIndex(raw.audio)
  const clip = i >= 0 ? raw.audio[i] : null
  const book = readMusicBook(projectPath)
  const comp = composedOf(clip)
  if (comp && 'score' in comp) {
    const summary = scoreSummary(comp.score)
    book.feedback.push({ verdict, at: now, slug, score: comp.key, variant: summary, ...(comp.score.style ? { style: comp.score.style } : {}) })
    writeMusicBook(projectPath, book)
    if (verdict === 'like') return { ok: true, message: 'Noted: you like this piece. New pieces here lean towards it.' }
    const request = composeAgainRequest(projectPath, slug, { summary, style: comp.score.style })
    if (o.compose?.(request)) return { ok: true, message: 'Motion AI is writing a different piece for this video. This one plays until the new one is ready.', composing: true }
    const lastBrief = [...book.history].reverse().find((h) => h.slug === slug && h.brief)?.brief
    const choice = pickMusic(projectPath, { slug, title: one(raw.title, 200), brief: lastBrief, design: designNow(dir, raw), exclude: comp.score.style ? [comp.score.style] : [], userFile: o.userFile })
    const manifest = applyMusic(raw, choice)
    writeFileAtomicSync(file, JSON.stringify(manifest, null, 2) + '\n')
    const reason = `Changed after you said "not this music" (the composed piece): ${choice.reason}`
    recordChoice(projectPath, slug, { ...choice, reason }, 'not-this', lastBrief, now)
    return { ok: true, message: `Now playing "${choice.label}".`, choice: { ...choice, reason }, manifest }
  }
  const preset = clip && typeof clip.preset === 'string' ? clip.preset.toLowerCase() : undefined
  const src = clip && typeof clip.src === 'string' ? clip.src : undefined
  if (preset || src) {
    const fb: MusicFeedback = { verdict, at: now, slug, ...(preset ? { preset } : { src }) }
    book.feedback.push(fb)
    writeMusicBook(projectPath, book)
    addUserFeedback({ ...fb, project: projectKey(projectPath) }, o.userFile === undefined ? userFile : o.userFile)
  }
  if (verdict === 'like') return { ok: true, message: preset || src ? 'Noted: you like this music. Videos here lean towards it.' : 'There’s no music in this video yet.' }

  const last = [...book.history].reverse().find((h) => h.slug === slug && h.brief)
  const choice = pickMusic(projectPath, {
    slug,
    title: one(raw.title, 200),
    brief: last?.brief,
    design: designNow(dir, raw),
    exclude: preset ? [preset] : [],
    userFile: o.userFile
  })
  const manifest = applyMusic(raw, choice)
  writeFileAtomicSync(file, JSON.stringify(manifest, null, 2) + '\n')
  const reason = `Changed after you said "not this music"${preset ? ` (${PRESETS.find((p) => p.name === preset)?.label ?? preset})` : ''}: ${choice.reason}`
  recordChoice(projectPath, slug, { ...choice, reason }, 'not-this', last?.brief, now)
  return { ok: true, message: `Now playing "${choice.label}". ${choice.forced ? 'Every style has been turned down here, so this is the closest one left.' : ''}`.trim(), choice: { ...choice, reason }, manifest }
}

// A custom track file made for the motion (the optional generator) becomes its music.
export function useCustomTrack(projectPath: string, slug: string, rel: string, why: string, now = Date.now()): { ok: true } | { ok: false; error: string } {
  const file = path.join(projectPath, MOTION_DIR, slug, MOTION_MANIFEST)
  const raw = readJson(file)
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'That motion isn’t there any more.' }
  writeFileAtomicSync(file, JSON.stringify(applyMusic(raw, { src: rel }), null, 2) + '\n')
  const book = readMusicBook(projectPath)
  book.history.push({ slug, preset: '', src: rel, at: now, reason: one(why, 400), by: 'custom' })
  writeMusicBook(projectPath, book)
  return { ok: true }
}
