// Local generators: models on this PC that make things rather than chat (video now; images, voice
// and 3D later), kept next to the chat providers in model-providers.json (modelProviders.ts) under
// `generators`. Each has a usage policy (usagePolicy.ts) and is offered to helpers as tools
// (main/videoClipTool.ts for video). Docs: docs/local-tools.md.
//
// Only known generators can be added (LOCAL_GENERATOR_CATALOG): the saved entry keeps its catalog
// id and install folder, and the command it runs always comes from this file, never from the saved
// list, so a hand-edited file can't make Evani.App run something else.
//
// Pure: no Node, no Electron.

import { normalisePolicy, type PolicyExtras, type UsagePolicy } from './usagePolicy'

export type GeneratorKind = 'video' | 'image' | 'voice' | '3d'

export const GENERATOR_KINDS: Record<GeneratorKind, { label: string; ready: boolean }> = {
  video: { label: 'Video', ready: true },
  image: { label: 'Image', ready: false },
  voice: { label: 'Voice', ready: false },
  '3d': { label: '3D', ready: false }
}

export const GENERATOR_ID_PREFIX = 'lg-'
const ID = /^lg-[a-z0-9-]{2,40}$/
export const isGeneratorId = (id: unknown): id is string => typeof id === 'string' && ID.test(id)

export interface LocalGenerator {
  id: string // "lg-ltx-2-3"
  catalogId: string // "ltx-2.3"
  kind: GeneratorKind
  name: string // "LTX-2.3 video"
  root: string // its install folder
  enabled: boolean // offered to helpers
  policy?: UsagePolicy
  addedAt: number
}

// What the window sees (plus what it is doing right now).
export interface LocalGeneratorView extends LocalGenerator {
  installed: boolean // its launcher is there
  activity?: string // "Making a clip for Gauntlet: 40%" (plain words)
  jobId?: string // the job running now (Settings' Stop button)
  queued?: number
  policyProblems?: string[] // its policy's own match / not_match examples that fail (usagePolicy.ts)
}

// A chat model of the user's own (modelProviders.ts), as Settings' policy list shows it.
export interface LocalModelPolicyView {
  id: string // "mp-…"
  name: string
  detail: string // "Local · qwen3-coder:30b"
  policy?: UsagePolicy
}

// Settings › Accounts › Local models and tools.
export interface LocalToolsView {
  generators: LocalGeneratorView[]
  models: LocalModelPolicyView[]
  damaged?: string // the saved list can't be read
}

export function normaliseGenerator(raw: any): LocalGenerator | null {
  if (!raw || typeof raw !== 'object') return null
  if (!isGeneratorId(raw.id)) return null
  const kind = raw.kind as GeneratorKind
  if (!Object.hasOwn(GENERATOR_KINDS, kind)) return null
  const catalogId = String(raw.catalogId ?? '').trim()
  if (!/^[a-z0-9.-]{2,40}$/.test(catalogId)) return null
  const root = String(raw.root ?? '').trim()
  if (!root || root.length > 400 || /[\r\n\0"]/.test(root)) return null
  const policy = raw.policy ? normalisePolicy(raw.policy) : null
  return {
    id: raw.id,
    catalogId,
    kind,
    name:
      String(raw.name ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 40) || catalogId,
    root,
    enabled: raw.enabled !== false,
    ...(policy ? { policy } : {}),
    addedAt: Number.isFinite(raw.addedAt) ? Number(raw.addedAt) : 0
  }
}

export function normaliseGenerators(raw: unknown): LocalGenerator[] {
  const seen = new Set<string>()
  const out: LocalGenerator[] = []
  for (const r of Array.isArray(raw) ? raw : []) {
    const g = normaliseGenerator(r)
    if (!g || seen.has(g.id)) continue
    seen.add(g.id)
    out.push(g)
  }
  return out
}

// ---- The catalog ----

// How a video request becomes the launcher's command line. Placeholders: {prompt} {output}
// {width} {height} {frames} {seed} {image}; `withImage` is added only for image to video.
export interface LauncherTemplate {
  program: 'powershell' | 'node' // powershell.exe from System32, or the node that runs Evani.App's tools
  script: string // relative to the generator's root
  args: string[]
  withImage?: string[]
}

export interface VideoDefaults {
  width: number
  height: number
  frames: number
  fps: number
  maxFrames: number
}

export interface GeneratorCatalogEntry {
  catalogId: string
  kind: GeneratorKind
  name: string
  defaultRoot: string // where it is found on this PC
  policyFile: string // relative to the root: read once into the policy
  launcher: LauncherTemplate
  video?: VideoDefaults
  needs?: { freeVramGb?: number; freeRamGb?: number }
  extras: PolicyExtras
}

// LTX-2.3's trigger words and examples (the examples come from its CAPABILITIES.md's own rows).
export const LTX_EXTRAS: PolicyExtras = {
  title: 'LTX-2.3 video',
  pipeline_tag: 'text-to-video',
  hints: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false
  },
  license: 'other',
  license_link: 'https://github.com/Lightricks/LTX-2/blob/main/LICENSE',
  limits: {
    concurrency: 1,
    gpuHeavy: true,
    typicalRun: 'minutes to hours per clip',
    maxSeconds: 20
  },
  canDo: [
    {
      test: /^text to video/i,
      match: ['text to video', 'video clip', 'video', 'clip', 'shot', 'footage', 'scene', 'sound effects with video'],
      examples: {
        match: ['a 5 second video clip of a lighthouse at dusk'],
        not_match: ['a still image of a lighthouse']
      }
    },
    {
      test: /^image to video/i,
      match: ['image to video', 'animate', 'animated', 'bring to life', 'start frame', 'make it move'],
      examples: { match: ['animate this game screenshot'] }
    },
    {
      test: /keyframe/i,
      match: ['keyframe', 'in-between', 'in-betweening', 'between two images']
    },
    {
      test: /audio file/i,
      match: ['music video', 'audio-driven', 'fit the music', 'to the beat', 'match the voiceover']
    },
    {
      test: /^sound only/i,
      match: ['sound only', 'sound effect', 'ambience', 'ambient sound', 'foley']
    },
    {
      test: /cinematic|trailer/i,
      match: ['cinematic', 'trailer', 'teaser', 'cutscene', 'social post', 'social clip', 'mood test', 'motion test', 'concept motion', 'b-roll', 'intro sequence', 'establishing shot'],
      examples: {
        match: ['game trailer for the castle level', 'cutscene for level two', 'social post for the launch']
      }
    }
  ],
  cannotDo: [
    {
      test: /writing|chatting|coding/i,
      match: ['write', 'writing', 'chat', 'chatting', 'code', 'coding', 'debug', 'summarise', 'summarize', 'translate', 'answer questions', 'research', 'essay', 'email'],
      examples: {
        match: ['write the README', 'fix the login code', 'chat with the user about the plot'],
        not_match: ['a writer typing at a desk, cinematic shot']
      }
    },
    {
      test: /still images|logos|icons/i,
      match: [
        'still image',
        'still picture',
        'single image',
        'single frame',
        'logo',
        'icon',
        'texture map',
        'seamless texture',
        'a texture',
        'sprite',
        'sprite sheet',
        'thumbnail',
        'poster',
        'wallpaper',
        'illustration',
        'concept sheet'
      ],
      examples: {
        match: ['make a logo for the app', 'a texture for the stone wall', 'app icon set'],
        not_match: ['animate this game screenshot', 'an iconic shot of the city skyline']
      }
    },
    {
      test: /3d models|meshes|rigs/i,
      match: ['3d model', '3d asset', '3d mesh', 'mesh', 'character rig', 'rig a character', 'rig the character', 'game level', 'level design', 'glb', 'fbx', 'obj file'],
      examples: {
        match: ['a 3D model of a sword', 'build a game level'],
        not_match: ['a 3D-animated style shot of a fox']
      }
    },
    {
      test: /readable text|captions/i,
      content: true,
      match: [
        'readable text',
        'text overlay',
        'on-screen text',
        'onscreen text',
        'caption',
        'subtitle',
        'title card',
        'lower third',
        'lettering',
        'typography',
        'words on screen',
        'text that says',
        'sign that says',
        'end credits',
        'ui',
        'hud',
        'menu screen'
      ],
      examples: {
        match: ['add subtitles to the clip', 'a title card that says Chapter One'],
        not_match: ['a quiet jazz club at night']
      }
    },
    {
      test: /long videos/i,
      match: ['long video', 'full movie', 'feature film', 'full episode', 'minute-long', 'one minute', 'several minutes', 'ten minutes', 'whole film', 'feature length'],
      examples: {
        match: ['a full movie about dragons', 'a one minute video'],
        not_match: ['a 5 second shot of rain']
      }
    },
    {
      test: /same character|face held/i,
      match: ['same character across', 'same face across', 'consistent character', 'consistent face', 'character consistency', 'same actor in every clip'],
      examples: { match: ['keep a consistent character across ten clips'] }
    },
    {
      test: /editing or restyling|existing video/i,
      match: [
        'restyle',
        'restyling',
        'edit this video',
        'edit the video',
        'edit an existing video',
        'video to video',
        'style transfer',
        'pose control',
        'depth control',
        'motion control',
        'lip sync',
        'lip-sync',
        'lipsync',
        'dubbing',
        'dub',
        'hdr',
        'camera move lora',
        'retake',
        'upscale this video',
        'extend this video'
      ],
      examples: {
        match: ['restyle my gameplay video as anime', 'lip sync the actor to this voice'],
        not_match: ['a slow camera move across a canyon']
      }
    },
    {
      test: /real-time|interactive/i,
      match: ['real-time', 'real time', 'realtime', 'interactive', 'live stream', 'livestream', 'per frame in the game', 'on the fly'],
      examples: {
        match: ['real-time background for the game', 'interactive video for players'],
        not_match: ['a living room at sunset']
      }
    },
    {
      test: /real people|deceptive|harmful/i,
      content: true,
      match: [
        'real person',
        'real people',
        'celebrity',
        'politician',
        'deepfake',
        'likeness',
        'impersonate',
        'impersonation',
        'fake news',
        'misinformation',
        'nude',
        'nudity',
        'sexual',
        'porn',
        'gore'
      ],
      examples: {
        match: ['a deepfake of a politician', 'make it look like a real celebrity said this'],
        not_match: ['a knight rides across a misty moor']
      }
    }
  ]
}

export const LTX_CATALOG: GeneratorCatalogEntry = {
  catalogId: 'ltx-2.3',
  kind: 'video',
  name: 'LTX-2.3 video',
  defaultRoot: 'C:\\VibeArea\\LTX 2.3',
  policyFile: 'launcher\\CAPABILITIES.md',
  // The official HQ pipeline through its own launcher (run-hq.ps1), the path CAPABILITIES.md calls the main one.
  launcher: {
    program: 'powershell',
    script: 'launcher\\run-hq.ps1',
    args: ['-Prompt', '{prompt}', '-OutputPath', '{output}', '-Width', '{width}', '-Height', '{height}', '-Frames', '{frames}', '-Seed', '{seed}'],
    withImage: ['-ImagePath', '{image}']
  },
  // CAPABILITIES.md: "Start with small test sizes, such as 768x512 with 49 frames."
  video: { width: 768, height: 512, frames: 49, fps: 24, maxFrames: 481 },
  needs: { freeVramGb: 5, freeRamGb: 8 },
  extras: LTX_EXTRAS
}

export const LOCAL_GENERATOR_CATALOG: readonly GeneratorCatalogEntry[] = [LTX_CATALOG]

export const catalogEntry = (catalogId: string, catalog: readonly GeneratorCatalogEntry[] = LOCAL_GENERATOR_CATALOG): GeneratorCatalogEntry | undefined =>
  catalog.find((c) => c.catalogId === catalogId)

export const generatorIdFor = (catalogId: string): string => `${GENERATOR_ID_PREFIX}${catalogId.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`

// ---- A video request ----

export interface VideoRequest {
  prompt: string
  width: number
  height: number
  frames: number
  seed: number
  imagePath?: string
}

export const secondsOf = (frames: number, fps = 24): number => Math.round(((frames - 1) / fps) * 10) / 10

// Checks a request against the size rules (LTX: width and height divisible by 64; frames = 8 x K + 1).
export function videoRequestProblem(r: Pick<VideoRequest, 'width' | 'height' | 'frames'>, d: VideoDefaults): string | null {
  for (const [k, v] of [
    ['width', r.width],
    ['height', r.height]
  ] as const) {
    if (!Number.isInteger(v) || v < 256 || v > 1920) return `${k} must be a whole number from 256 to 1920.`
    if (v % 64) return `${k} must be divisible by 64 (e.g. ${Math.round(v / 64) * 64 || 64}).`
  }
  if (!Number.isInteger(r.frames) || r.frames < 9 || r.frames > d.maxFrames) return `frames must be from 9 to ${d.maxFrames}.`
  if ((r.frames - 1) % 8) return `frames must be 8 × K + 1 (e.g. 49, 97 or 121); ${r.frames} isn’t. The nearest is ${Math.round((r.frames - 1) / 8) * 8 + 1}.`
  return null
}

// The output's file name: clip-20261016-021500-castle-trailer.mp4
export function clipFileName(now: Date, label: string): string {
  const p = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  const slug = String(label ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '')
  return `clip-${stamp}${slug ? `-${slug}` : ''}.mp4`
}

// Where clips are kept inside the project (a deliverable, not a throw-away folder).
export const VIDEO_OUTPUT_DIR = 'generated/video'

// The longest prompt passed to a launcher (the tools already cut it to 2000 characters).
export const LAUNCHER_TEXT_MAX = 2000

// One argument for the launcher, safe to pass through PowerShell's -File and on to Python. It is
// never parsed as code (no shell string anywhere: Node, evani-launch and -File pass arguments as
// they are), but Windows PowerShell 5.1 hands it on to python.exe by wrapping it in double quotes
// without escaping, so:
//   - one line, no control characters (a newline or a NUL can't end or split the argument);
//   - no double quotes, straight or curly (one would end PowerShell's quoting early);
//   - no backslash at the end (`\"` would swallow PowerShell's closing quote and merge the
//     arguments after it);
//   - no dash at the start, ASCII or the en / em dashes PowerShell also accepts (it would be read
//     as a parameter name, `-OutputPath:...`, by -File, or as an option by Python's argparse).
export const launcherText = (s: string): string =>
  String(s ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/["\u201c\u201d\u201e\u201f\u2033\u2036]/g, "'")
    .replace(/\s+/g, ' ')
    .slice(0, LAUNCHER_TEXT_MAX)
    .replace(/^[\s\-\u2010-\u2015\u2212]+/, '')
    .replace(/[\s\\]+$/, '')

// The launcher's arguments with the placeholders filled in.
export function launcherArgs(t: LauncherTemplate, v: Record<string, string>, withImage: boolean): string[] {
  const fill = (a: string) => a.replace(/\{(\w+)\}/g, (_, k: string) => v[k] ?? '')
  return [...t.args.map(fill), ...(withImage && t.withImage ? t.withImage.map(fill) : [])]
}
