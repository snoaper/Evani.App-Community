// The optional custom-track maker (motionMusicGenCore.ts) wired to Electron: its folder in
// Evani.App's data folder, the app-owned launcher at below-normal priority, the PC's headroom check,
// and taking turns on the graphics card with the local video clips (localGenerators.ts). Nothing is
// downloaded until the user presses Install in the Motion tab's music controls.

import { app } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { aceStepPaths, createMusicGen, defaultInstallSteps, trackRequest, type MusicGen, type Step } from './motionMusicGenCore'
import { headroomVerdict } from './localGeneratorCore'
import { resourceDesk } from './resourceTool'
import { appOwnedCommand, alsoOnStopAll } from './procOwner'
import { lowerPriority } from './workPriority'
import { killTree } from './killTree'
import { runningClipPids, setOtherGpuHold } from './localGenerators'
import { MUSIC_STYLES } from '../shared/motionMusic'
import { musicVariant } from '../shared/motionAudio'
import { MOTION_DIR, MOTION_MANIFEST } from '../shared/motion'
import { musicClipIndex, readMusicBook, useCustomTrack } from './motionMusicCore'

const log = (line: string) => console.log(`[motion music] ${line}`)

let gen: MusicGen | null = null
let notify: (() => void) | null = null

// Where uv is: on PATH, or where its own installer puts it.
function uvPath(): string | null {
  const local = path.join(os.homedir(), '.local', 'bin', 'uv.exe')
  if (fs.existsSync(local)) return local
  for (const dir of String(process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue
    const f = path.join(dir, process.platform === 'win32' ? 'uv.exe' : 'uv')
    if (fs.existsSync(f)) return f
  }
  return null
}

function installSteps(): Step[] {
  const p = aceStepPaths(path.join(app.getPath('userData'), 'tools'))
  const steps: Step[] = []
  let uv = uvPath()
  if (!uv) {
    // uv (Astral's Python package tool, MIT/Apache) installs itself into the user's folder.
    steps.push({ label: 'Getting uv, the Python package tool', file: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args: ['-NoProfile', '-ExecutionPolicy', 'ByPass', '-c', 'irm https://astral.sh/uv/install.ps1 | iex'] })
    uv = path.join(os.homedir(), '.local', 'bin', 'uv.exe')
  }
  return [...steps, ...defaultInstallSteps(p, uv, 'git')]
}

export function musicGen(): MusicGen {
  gen ??= createMusicGen({
    paths: aceStepPaths(path.join(app.getPath('userData'), 'tools')),
    spawn: (file, args, opts) => spawn(file, args, { windowsHide: true, ...opts }),
    wrap: (file, args) => appOwnedCommand(file, args, { belowNormal: true, gpuHelper: true }),
    lower: (pid) => lowerPriority({ pid }),
    killTree: (pid) => void killTree(pid),
    gpuBusy: () => (runningClipPids().length ? 'a local video clip is being made on the graphics card' : null),
    headroom: async () => {
      const desk = resourceDesk()
      if (!desk?.machine) return { ok: false, why: 'The computer check isn’t ready yet.' }
      return headroomVerdict(await desk.machine(), desk.budget?.() ?? 70, { freeVramGb: 6, freeRamGb: 8 })
    },
    installSteps,
    command: (jobFile) => {
      const p = aceStepPaths(path.join(app.getPath('userData'), 'tools'))
      return { file: uvPath() ?? 'uv', args: ['run', '--project', p.repo, 'python', p.script, jobFile], cwd: p.repo }
    },
    now: Date.now,
    onChange: () => notify?.(),
    log
  })
  return gen
}

alsoOnStopAll(() => gen?.stop())

// The video queue's hold (localGenerators.ts): clips wait while a track is being made.
export const musicGpuHold = (): string | null => gen?.hold() ?? null
setOtherGpuHold(musicGpuHold)

export function onMusicGenChange(fn: () => void): void {
  notify = fn
}

// A custom track for one motion: its brief, its chosen style's moods, tempo, key and length.
export async function makeCustomTrack(projectPath: string, slug: string): Promise<{ ok: true; rel: string; cached: boolean } | { ok: false; error: string }> {
  const dir = path.join(projectPath, MOTION_DIR, slug)
  let raw: any
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dir, MOTION_MANIFEST), 'utf8'))
  } catch {
    return { ok: false, error: 'That motion isn’t there any more.' }
  }
  const clip = raw?.audio?.[musicClipIndex(raw?.audio)] ?? {}
  const book = readMusicBook(projectPath)
  const rec = [...book.history].reverse().find((h) => h.slug === slug && h.preset)
  const presetName = typeof clip.preset === 'string' ? clip.preset : rec?.preset
  const style = MUSIC_STYLES.find((s) => s.preset === presetName)
  const seed = Number.isInteger(clip.seed) ? clip.seed : rec?.seed ?? 0
  const v = presetName ? musicVariant(presetName, seed) : null
  const brief = [...book.history].reverse().find((h) => h.slug === slug && h.brief)?.brief ?? String(raw?.title ?? '')
  const request = trackRequest({ brief, label: style?.label, moods: style?.moods, bpm: Number(clip.bpm) || style?.tempo[0] || 100, seconds: Number(raw?.duration) || 30, key: v?.key, seed })
  const r = await musicGen().make({ projectPath, slug, dir, request })
  if (!r.ok) return r
  const set = useCustomTrack(projectPath, slug, r.rel, `A custom track made on this PC for the brief (${style?.label ?? 'its own style'}, ${request.bpm} bpm).`)
  return set.ok ? r : set
}
