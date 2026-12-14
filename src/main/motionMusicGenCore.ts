// "Make a custom track": an optional local music generator (ACE-Step 1.5, code MIT,
// https://github.com/ace-step/ACE-Step-1.5) for a motion, without Electron (motionMusicGen.ts wires
// it; tests/motionMusicGen.test.mjs drives it with a fake generator).
//
//   Opt-in     Nothing is downloaded or installed until the user presses Install. Install clones the
//              program, lets uv fetch its Python packages, and writes our small generator script; the
//              music model itself downloads the first time a track is made. Several GB in all.
//   Rights     The code is MIT, but its makers don't say whether the music it makes may be used
//              commercially, so the user is told plainly (RIGHTS_NOTE) before Install and with
//              every track.
//   GPU turns  One graphics-card job on this PC at a time: a track waits while a local video clip
//              is being made (gpuBusy), and while a track is made the video queue waits (hold()).
//              It runs at below-normal priority inside Evani.App's own app job, and checks the PC
//              has room first.
//   Cache      The track is a file in the motion folder named by a hash of its prompt
//              (music/custom-<hash>.wav): the same request reuses it without the graphics card, and
//              motion.json's music clip points at it with "src".
//   Prompts    Built from the brief, the chosen style's moods and the video's tempo and length
//              (genre, mood, instruments, tempo: the usual shape of text-to-music prompts; no
//              MusicGen code or weights are used).
// The app works fully without it: the built-in music is always there.

import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import type { ChildProcess, SpawnOptions } from 'node:child_process'

export const ACE_STEP = {
  id: 'ace-step-1.5',
  name: 'ACE-Step 1.5',
  repo: 'https://github.com/ACE-Step/ACE-Step-1.5.git',
  home: 'https://github.com/ace-step/ACE-Step-1.5',
  codeLicence: 'MIT',
  size: 'about 10 GB (the program, its Python packages and the music model)',
  needs: { freeVramGb: 6, freeRamGb: 8 }
} as const

export const RIGHTS_NOTE =
  'The rights to use music this generator makes aren’t confirmed: its makers don’t say whether the music may be used commercially. Keep custom tracks to private or test videos until that is clear; the built-in music is always yours to use.'

export const CUSTOM_DIR = 'music' // inside the motion folder

export interface TrackRequest {
  caption: string
  duration: number // whole seconds, 10..600
  bpm: number
  keyscale: string // "D minor"; empty lets the model choose
  seed: number
}

export interface AceStepPaths {
  root: string // Evani.App's tools folder for it
  repo: string // the cloned program
  script: string // our generator script
  marker: string // written when Install finished
  jobs: string // job files
}

export function aceStepPaths(toolsDir: string): AceStepPaths {
  const root = path.join(toolsDir, ACE_STEP.id)
  return { root, repo: path.join(root, 'ACE-Step-1.5'), script: path.join(root, 'evani_make_track.py'), marker: path.join(root, 'installed.json'), jobs: path.join(root, 'jobs') }
}

export function aceStepInstalled(p: AceStepPaths): boolean {
  try {
    return fs.existsSync(p.marker) && fs.existsSync(path.join(p.repo, 'pyproject.toml')) && fs.existsSync(p.script)
  } catch {
    return false
  }
}

const one = (s: unknown, n: number): string => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

const MODE_WORD: Record<string, string> = { ionian: 'major', lydian: 'major', mixolydian: 'major', aeolian: 'minor', dorian: 'minor', phrygian: 'minor' }

// The request for a motion: its brief's subject, the chosen style's moods, its tempo, key and length.
export function trackRequest(i: { brief: string; label?: string; moods?: string[]; bpm: number; seconds: number; key?: string; seed: number }): TrackRequest {
  const subject = one(i.brief, 220)
  const moods = (i.moods ?? []).slice(0, 3).join(', ')
  const caption = [
    'instrumental background music for a short motion-graphics video',
    subject ? `about: ${subject}` : '',
    moods ? `mood: ${moods}` : '',
    i.label ? `style: ${i.label.toLowerCase()}` : '',
    `${Math.round(i.bpm)} bpm`,
    'no vocals, steady and loopable, leaves room for a voice-over'
  ]
    .filter(Boolean)
    .join('; ')
  let keyscale = ''
  const m = /^([A-G][#b]?) (\w+)$/.exec(String(i.key ?? ''))
  if (m) keyscale = `${m[1]} ${MODE_WORD[m[2]] === 'minor' ? 'minor' : 'major'}`
  return { caption, duration: Math.max(10, Math.min(600, Math.ceil(Number.isFinite(i.seconds) ? i.seconds : 30))), bpm: Math.max(60, Math.min(200, Math.round(i.bpm))), keyscale, seed: i.seed >>> 0 }
}

export const trackKey = (r: TrackRequest): string => createHash('sha256').update(JSON.stringify([ACE_STEP.id, r.caption, r.duration, r.bpm, r.keyscale, r.seed])).digest('hex').slice(0, 16)
export const trackRel = (r: TrackRequest): string => `${CUSTOM_DIR}/custom-${trackKey(r)}.wav`

// Our generator script (written at Install): one job file in, one WAV out. It prints "PROGRESS n",
// then "DONE <path>" or "ERROR <plain words>".
export const GENERATOR_SCRIPT = `# Evani.App's custom-track script for ACE-Step 1.5 (written by Evani.App; MIT like the program).
import json, shutil, sys, traceback

def say(line):
    print(line, flush=True)

def main():
    job = json.load(open(sys.argv[1], encoding="utf-8"))
    say("PROGRESS 5")
    from acestep.handler import AceStepHandler
    from acestep.llm_inference import LLMHandler
    from acestep.inference import GenerationParams, GenerationConfig, generate_music
    dit = AceStepHandler()
    llm = LLMHandler()
    dit.initialize_service(project_root=job["root"], config_path="acestep-v15-turbo", device="cuda")
    say("PROGRESS 30")
    try:
        llm.initialize(checkpoint_dir=job["checkpoints"], lm_model_path="acestep-5Hz-lm-0.6B", backend="pt", device="cuda")
    except Exception:
        llm = None
    say("PROGRESS 45")
    params = GenerationParams(caption=job["caption"], lyrics="[Instrumental]", instrumental=True, duration=job["duration"],
                              bpm=job["bpm"], keyscale=job["keyscale"], seed=job["seed"], shift=3.0)
    config = GenerationConfig(batch_size=1, use_random_seed=False, audio_format="wav")
    result = generate_music(dit, llm, params, config, save_dir=job["tmp"])
    if not getattr(result, "success", False):
        say("ERROR " + str(getattr(result, "error", "the generator gave no track")).replace("\\n", " ")[:300])
        return 1
    shutil.copyfile(result.audios[0]["path"], job["out"])
    say("PROGRESS 100")
    say("DONE " + job["out"])
    return 0

if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:
        traceback.print_exc()
        say("ERROR " + (str(e) or e.__class__.__name__).replace("\\n", " ")[:300])
        sys.exit(1)
`

export type GenState = 'idle' | 'installing' | 'waiting' | 'making' | 'done' | 'failed'

export interface GenStatus {
  installed: boolean
  state: GenState
  message: string // plain words for the Music controls
  progress?: number
  rights: string
  size: string
  last?: { projectPath: string; slug: string; rel: string } // the last track made
}

export interface Step {
  label: string // plain words: "Downloading the program"
  file: string
  args: string[]
  cwd?: string
}

export interface GenDeps {
  paths: AceStepPaths
  spawn(file: string, args: string[], opts: SpawnOptions): ChildProcess
  wrap?(file: string, args: string[]): { file: string; args: string[] } | null // the app-owned launcher at below-normal priority
  lower(pid: number): void
  killTree(pid: number): void
  // Why the graphics card is busy now (a local video clip being made), or null when it's free.
  gpuBusy(): string | null
  headroom(): Promise<{ ok: boolean; why?: string }>
  // The install steps (clone, uv sync); the default needs git and uv (installSteps).
  installSteps?(): Step[]
  // How a job runs (default: uv run python <script> <job.json>).
  command?(jobFile: string): { file: string; args: string[]; cwd?: string }
  now(): number
  onChange?(): void
  log?(line: string): void
  recheckMs?: number // how often a waiting track looks again (default 5 s)
  waitForRoomMs?: number // how long it waits for the graphics card (default 30 minutes)
}

export function defaultInstallSteps(p: AceStepPaths, uv: string, git: string): Step[] {
  return [
    { label: 'Downloading the program', file: git, args: ['clone', '--depth', '1', ACE_STEP.repo, p.repo], cwd: p.root },
    { label: 'Downloading its Python packages', file: uv, args: ['sync'], cwd: p.repo }
  ]
}

export function createMusicGen(d: GenDeps) {
  let state: GenState = 'idle'
  let message = ''
  let progress: number | undefined
  let pid: number | null = null
  let busy = false
  let last: GenStatus['last']
  const recheck = d.recheckMs ?? 5000
  const waitMax = d.waitForRoomMs ?? 30 * 60_000
  const changed = () => d.onChange?.()
  const set = (s: GenState, m: string, p?: number) => {
    state = s
    message = m
    progress = p
    changed()
  }
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

  function run(file: string, args: string[], cwd: string | undefined, onLine?: (line: string) => void): Promise<{ code: number | null; tail: string[] }> {
    return new Promise((resolve) => {
      const w = d.wrap?.(file, args) ?? { file, args }
      let child: ChildProcess
      try {
        child = d.spawn(w.file, w.args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONUNBUFFERED: '1', HF_HUB_DISABLE_TELEMETRY: '1', OMP_NUM_THREADS: '4' } })
      } catch (e) {
        resolve({ code: -1, tail: [(e as Error).message] })
        return
      }
      pid = child.pid ?? null
      if (pid) d.lower(pid)
      const tail: string[] = []
      let buf = ''
      const take = (chunk: Buffer | string) => {
        buf += chunk.toString()
        const lines = buf.split(/\r?\n/)
        buf = lines.pop() ?? ''
        for (const l of lines) {
          if (!l.trim()) continue
          tail.push(l.trim())
          if (tail.length > 20) tail.shift()
          onLine?.(l.trim())
        }
      }
      child.stdout?.on('data', take)
      child.stderr?.on('data', take)
      child.on('error', (e) => tail.push(e.message))
      child.on('close', (code) => {
        if (buf.trim()) {
          tail.push(buf.trim())
          onLine?.(buf.trim())
        }
        pid = null
        resolve({ code, tail })
      })
    })
  }

  return {
    status(): GenStatus {
      return { installed: aceStepInstalled(d.paths), state, message, ...(progress !== undefined ? { progress } : {}), rights: RIGHTS_NOTE, size: ACE_STEP.size, ...(last ? { last } : {}) }
    },
    // While a track is being made, the local video queue waits (localGenerators.ts hold).
    hold(): string | null {
      return state === 'making' ? 'A custom music track is being made on the graphics card; the clip starts when it is done.' : null
    },
    // Only ever called from the user's Install click.
    async install(): Promise<{ ok: true } | { ok: false; error: string }> {
      if (busy) return { ok: false, error: 'The music generator is busy; try again when it has finished.' }
      if (aceStepInstalled(d.paths)) return { ok: true }
      busy = true
      try {
        fs.mkdirSync(d.paths.root, { recursive: true })
        const steps = d.installSteps?.() ?? []
        for (let i = 0; i < steps.length; i++) {
          const s = steps[i]
          set('installing', `${s.label} (step ${i + 1} of ${steps.length})…`)
          d.log?.(`install: ${s.label}`)
          const r = await run(s.file, s.args, s.cwd)
          if (r.code !== 0) {
            set('failed', `Install stopped at “${s.label}”: ${r.tail.slice(-2).join(' ') || 'it ended with an error'}.`)
            return { ok: false, error: message }
          }
        }
        fs.writeFileSync(d.paths.script, GENERATOR_SCRIPT)
        fs.writeFileSync(d.paths.marker, JSON.stringify({ id: ACE_STEP.id, at: d.now() }))
        set('idle', 'Installed. The first track takes longer: the music model downloads then.')
        return { ok: true }
      } catch (e) {
        set('failed', `Install failed: ${(e as Error).message}`)
        return { ok: false, error: message }
      } finally {
        busy = false
      }
    },
    // One track into <motion>/music/custom-<hash>.wav. A cached one is reused without the GPU.
    async make(o: { projectPath: string; slug: string; dir: string; request: TrackRequest }): Promise<{ ok: true; rel: string; cached: boolean } | { ok: false; error: string }> {
      if (!aceStepInstalled(d.paths)) return { ok: false, error: 'The custom-track maker isn’t installed. Press Install first (it is optional).' }
      const rel = trackRel(o.request)
      const out = path.join(o.dir, ...rel.split('/'))
      if (fs.existsSync(out) && fs.statSync(out).size > 44) {
        last = { projectPath: o.projectPath, slug: o.slug, rel }
        set('done', 'This track was made before; it is used again.')
        return { ok: true, rel, cached: true }
      }
      if (busy) return { ok: false, error: 'A custom track is already being made; one at a time.' }
      busy = true
      try {
        const started = d.now()
        // Wait for the graphics card (a video clip) and for room on the PC.
        for (;;) {
          const gpu = d.gpuBusy()
          const room = gpu ? null : await d.headroom()
          if (!gpu && room?.ok) break
          if (d.now() - started > waitMax) {
            set('failed', `It waited ${Math.round(waitMax / 60000)} minutes for the graphics card and gave up. Try again when the PC is less busy.`)
            return { ok: false, error: message }
          }
          set('waiting', `Waiting: ${gpu ?? room?.why ?? 'the PC is busy.'}`)
          await sleep(recheck)
        }
        if (d.gpuBusy()) return { ok: false, error: 'The graphics card got busy; try again.' }
        set('making', 'Making the track…', 0)
        fs.mkdirSync(path.dirname(out), { recursive: true })
        fs.mkdirSync(d.paths.jobs, { recursive: true })
        const tmp = path.join(d.paths.jobs, trackKey(o.request))
        fs.mkdirSync(tmp, { recursive: true })
        const jobFile = path.join(d.paths.jobs, `${trackKey(o.request)}.json`)
        const part = `${out}.part`
        fs.writeFileSync(jobFile, JSON.stringify({ ...o.request, root: d.paths.repo, checkpoints: path.join(d.paths.repo, 'checkpoints'), tmp, out: part }))
        const cmd = d.command?.(jobFile) ?? { file: 'uv', args: ['run', '--project', d.paths.repo, 'python', d.paths.script, jobFile], cwd: d.paths.repo }
        let error = ''
        let done = false
        const r = await run(cmd.file, cmd.args, cmd.cwd, (line) => {
          const p = /^PROGRESS (\d+)/.exec(line)
          if (p) set('making', 'Making the track…', Math.min(100, Number(p[1])))
          else if (line.startsWith('ERROR ')) error = line.slice(6)
          else if (line.startsWith('DONE ')) done = true
        })
        if (r.code !== 0 || !done || !fs.existsSync(part)) {
          try {
            fs.rmSync(part, { force: true })
          } catch {
            // nothing to tidy
          }
          set('failed', `The track couldn’t be made: ${error || r.tail.slice(-1)[0] || 'the generator stopped'}.`)
          return { ok: false, error: message }
        }
        fs.renameSync(part, out)
        last = { projectPath: o.projectPath, slug: o.slug, rel }
        set('done', 'The custom track is ready and now plays as the music.')
        return { ok: true, rel, cached: false }
      } finally {
        busy = false
      }
    },
    // Stop: the running install or track, by its process id.
    stop(): void {
      if (pid) d.killTree(pid)
    }
  }
}

export type MusicGen = ReturnType<typeof createMusicGen>
