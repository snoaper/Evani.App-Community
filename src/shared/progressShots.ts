// Progress screenshots: the few pictures an agent saves at milestones while it builds something
// visible (the first working version, after a big change, the finished result), so the owner can
// watch it come together in the Viewer's Progress section without asking.
// Pure (no fs, no Electron): src/main/progressShotsCore.ts reads the folder, the helper agents run
// (src/shared/progressShotSource.ts, written to <data folder>/tools/progress-shot.mjs) saves into it,
// and the disk clean-up (src/main/diskScanCore.ts) keeps them longer than other screenshots.
//
//   <project>/.evani/shots/progress/<task>/<picture>     one folder per task or helper
//   <project>/.evani/shots/progress/<task>/captions.json  { title?, shots: { <file>: { caption, at } } }
//
// Retention: a task's folder is kept PROGRESS_KEEP_DAYS after its newest picture (so while the
// task is still adding pictures, and a few days after), not the 1-day screenshot clear-out; the
// helper keeps the newest PROGRESS_KEEP_PER_TASK in each, and the Viewer shows no more than that.
// Progress pictures are never assets to review: the asset scan leaves the folder out
// (viewerSkipsDir in shared/viewer.ts), so they never reach the review queue.

import { EVANI_DIR, EVANI_SUBDIR } from './evaniDir'

export const PROGRESS_SUBDIR = 'progress'
// `.evani/shots/progress` (forward slashes, from the project folder).
export const PROGRESS_DIR = `${EVANI_DIR}/${EVANI_SUBDIR.shot}/${PROGRESS_SUBDIR}`
export const PROGRESS_PATTERN = `${PROGRESS_DIR}/<task>`
export const PROGRESS_CAPTIONS = 'captions.json'
export const PROGRESS_KEEP_PER_TASK = 6
export const PROGRESS_KEEP_DAYS = 5
export const PROGRESS_MAX_TASKS = 40 // groups the Viewer lists (newest first)
export const PROGRESS_HELPER_NAME = 'progress-shot.mjs'

export const PROGRESS_PICTURE = /\.(png|jpe?g|webp|gif)$/i

// Is `rel` (forward slashes, from the project folder) inside the progress folder (or the folder itself)?
export function isProgressPath(rel: string): boolean {
  const parts = String(rel ?? '').toLowerCase().split('/').filter(Boolean)
  return parts.length >= 3 && parts[0] === EVANI_DIR && parts[1] === EVANI_SUBDIR.shot && parts[2] === PROGRESS_SUBDIR
}

// The disk clean-up's lifetime for a progress task folder: at least the screenshot setting.
export function progressLifetimeDays(shotDays: number): number {
  return Math.max(PROGRESS_KEEP_DAYS, Math.round(Number(shotDays) || 0))
}

// "02-first-working-version.png" -> "First working version"; "login_screen@2x.png" -> "Login screen 2x".
export function captionFromName(file: string): string {
  const base = String(file ?? '').replace(/\.[^.]+$/, '')
  const words = base
    .replace(/^\d{4}-?\d{2}-?\d{2}(?:[T_ -]?\d{2}[-:.]?\d{2}(?:[-:.]?\d{2})?)?(?:[-_ ]+|$)/, '') // a leading timestamp
    .replace(/^\d+[-_ .]+/, '') // a leading counter
    .replace(/[-_@.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return words ? words[0].toUpperCase() + words.slice(1) : ''
}

// "login-screen" -> "Login screen".
export function taskTitleFromFolder(folder: string): string {
  const words = String(folder ?? '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim()
  return words ? words[0].toUpperCase() + words.slice(1) : 'Progress'
}

export interface ProgressCaptions {
  title?: string
  shots?: Record<string, { caption?: string; at?: number }>
}

// A captions.json's text, read defensively (anything odd is dropped).
export function parseCaptions(text: string | null | undefined): ProgressCaptions {
  if (!text) return {}
  try {
    const raw = JSON.parse(text)
    if (!raw || typeof raw !== 'object') return {}
    const out: ProgressCaptions = {}
    if (typeof raw.title === 'string' && raw.title.trim()) out.title = raw.title.trim().slice(0, 200)
    if (raw.shots && typeof raw.shots === 'object') {
      out.shots = {}
      for (const [file, v] of Object.entries(raw.shots as Record<string, unknown>)) {
        if (!v || typeof v !== 'object') continue
        const e = v as { caption?: unknown; at?: unknown }
        out.shots[file] = {
          ...(typeof e.caption === 'string' ? { caption: e.caption.slice(0, 500) } : {}),
          ...(typeof e.at === 'number' && Number.isFinite(e.at) ? { at: e.at } : {})
        }
      }
    }
    return out
  } catch {
    return {}
  }
}

export interface ProgressShot {
  path: string // from the project folder, forward slashes
  caption: string
  at: number // when it was taken (the caption's time, else the file's)
  size: number
  mtimeMs: number
}

export interface ProgressGroup {
  id: string // the task folder's name
  title: string
  newest: number
  count: number // pictures in the folder (more than shown when over the cap)
  shots: ProgressShot[] // newest first, at most PROGRESS_KEEP_PER_TASK
}

export interface ProgressFile {
  folder: string
  file: string
  mtimeMs: number
  size: number
}

// The Viewer's Progress section: one group per task folder, newest group first, each group's
// pictures newest first, capped.
export function groupProgress(files: readonly ProgressFile[], captions: ReadonlyMap<string, ProgressCaptions> = new Map()): ProgressGroup[] {
  const byFolder = new Map<string, ProgressShot[]>()
  for (const f of files) {
    if (!PROGRESS_PICTURE.test(f.file)) continue
    const c = captions.get(f.folder)?.shots?.[f.file]
    const shot: ProgressShot = {
      path: `${PROGRESS_DIR}/${f.folder}/${f.file}`,
      caption: (c?.caption ?? '').trim() || captionFromName(f.file) || f.file,
      at: c?.at ?? f.mtimeMs,
      size: f.size,
      mtimeMs: f.mtimeMs
    }
    byFolder.set(f.folder, [...(byFolder.get(f.folder) ?? []), shot])
  }
  const groups: ProgressGroup[] = []
  for (const [folder, shots] of byFolder) {
    shots.sort((a, b) => b.at - a.at || b.path.localeCompare(a.path))
    groups.push({
      id: folder,
      title: captions.get(folder)?.title || taskTitleFromFolder(folder),
      newest: shots[0].at,
      count: shots.length,
      shots: shots.slice(0, PROGRESS_KEEP_PER_TASK)
    })
  }
  groups.sort((a, b) => b.newest - a.newest || a.id.localeCompare(b.id))
  return groups.slice(0, PROGRESS_MAX_TASKS)
}

// Which pictures in one task folder to remove so the newest `keep` stay (the helper's pruning).
export function progressPrune(shots: readonly { file: string; at: number }[], keep = PROGRESS_KEEP_PER_TASK): string[] {
  return [...shots]
    .sort((a, b) => b.at - a.at || b.file.localeCompare(a.file))
    .slice(Math.max(0, keep))
    .map((s) => s.file)
}

// The sentence every orchestrator and worker gets (inside DISK_PROMPT_NOTE, shared/diskRetention.ts).
