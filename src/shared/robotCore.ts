// Project robots: the small comic robot on each project's row in the sidebar
// (drawn in src/renderer/src/robot/, moved by src/renderer/src/pet/). This file
// is the pure part, with no DOM or Electron, so tests can load it
// (tests/robots.test.mjs):
//
//   - the catalogue: ROBOTS, each with a name and a group (people, animals,
//     prehistoric); the drawings are in robot/robotArt.tsx, one per id
//   - colours: ROBOT_SCHEMES, a few ready-made colour sets (body, accent, glow);
//     every robot can wear every set, in every theme (the comic ink outline
//     keeps them clear on light backgrounds)
//   - the automatic robot: picked once, the first time a project shows, and
//     saved in its settings (Project.mascot) so it never changes by itself: one
//     its neighbours don't have and few others use, ties broken by a hash of the
//     project's id (so the same list always gives the same robots)
//   - your choice: right-click › "Choose robot…" saves `pickRobot` and
//     `pickScheme`; they win over the automatic ones, and clearing them goes back
//   - older saves: the animal pets ({ species, hue, pick, pickHue }) stay as
//     they are in the file; each animal becomes its robot (cat → Cat Bot) and its
//     colour the nearest colour set; an animal with no robot gets a new one

import { hashString } from './petCore'

// ---- The catalogue ----

export type RobotCategory = 'humanoid' | 'animal' | 'prehistoric'

export const ROBOT_CATEGORIES: { id: RobotCategory; name: string }[] = [
  { id: 'humanoid', name: 'People' },
  { id: 'animal', name: 'Animals' },
  { id: 'prehistoric', name: 'Prehistoric' }
]

export const ROBOTS = [
  // People-shaped robots
  { id: 'boxy', name: 'Boxy', category: 'humanoid' },
  { id: 'tincan', name: 'Tin Can', category: 'humanoid' },
  { id: 'rocket', name: 'Rocket', category: 'humanoid' },
  { id: 'knight', name: 'Knight', category: 'humanoid' },
  { id: 'chef', name: 'Chef', category: 'humanoid' },
  { id: 'astro', name: 'Astronaut', category: 'humanoid' },
  { id: 'wizard', name: 'Wizard', category: 'humanoid' },
  { id: 'ninja', name: 'Ninja', category: 'humanoid' },
  { id: 'diver', name: 'Deep Diver', category: 'humanoid' },
  { id: 'builder', name: 'Builder', category: 'humanoid' },
  { id: 'dj', name: 'DJ', category: 'humanoid' },
  { id: 'telly', name: 'Telly', category: 'humanoid' },
  // Animal robots
  { id: 'cat', name: 'Cat Bot', category: 'animal' },
  { id: 'dog', name: 'Dog Bot', category: 'animal' },
  { id: 'owl', name: 'Owl Bot', category: 'animal' },
  { id: 'frog', name: 'Frog Bot', category: 'animal' },
  { id: 'fox', name: 'Fox Bot', category: 'animal' },
  { id: 'bear', name: 'Bear Bot', category: 'animal' },
  { id: 'octopus', name: 'Octo Bot', category: 'animal' },
  { id: 'penguin', name: 'Penguin Bot', category: 'animal' },
  { id: 'rabbit', name: 'Bunny Bot', category: 'animal' },
  { id: 'turtle', name: 'Turtle Bot', category: 'animal' },
  { id: 'panda', name: 'Panda Bot', category: 'animal' },
  { id: 'mouse', name: 'Mouse Bot', category: 'animal' },
  { id: 'chimp', name: 'Chimp Bot', category: 'animal' },
  { id: 'gorilla', name: 'Gorilla Bot', category: 'animal' },
  // Prehistoric robots
  { id: 'trex', name: 'T-Rex', category: 'prehistoric' },
  { id: 'triceratops', name: 'Triceratops', category: 'prehistoric' },
  { id: 'stego', name: 'Stegosaurus', category: 'prehistoric' },
  { id: 'ptero', name: 'Pterodactyl', category: 'prehistoric' },
  { id: 'mammoth', name: 'Mammoth', category: 'prehistoric' },
  { id: 'sabre', name: 'Sabre-tooth', category: 'prehistoric' },
  { id: 'brachio', name: 'Brachiosaurus', category: 'prehistoric' },
  { id: 'ankylo', name: 'Ankylosaurus', category: 'prehistoric' },
  { id: 'raptor', name: 'Raptor', category: 'prehistoric' },
  { id: 'parasaur', name: 'Parasaurolophus', category: 'prehistoric' },
  { id: 'dimetro', name: 'Dimetrodon', category: 'prehistoric' },
  { id: 'plesio', name: 'Plesiosaur', category: 'prehistoric' }
] as const satisfies readonly { id: string; name: string; category: RobotCategory }[]

export type RobotId = (typeof ROBOTS)[number]['id']
export const ROBOT_IDS: readonly RobotId[] = ROBOTS.map((r) => r.id)
export const isRobot = (v: unknown): v is RobotId => typeof v === 'string' && (ROBOT_IDS as readonly string[]).includes(v)
export const robotInfo = (id: RobotId) => ROBOTS.find((r) => r.id === id)!

// ---- Colour maths (OKLCH, written out: no dependency) ----

// Linear sRGB (may be outside 0-1 when out of gamut).
export function oklchToLinear(L: number, C: number, hueDeg: number): [number, number, number] {
  const h = (hueDeg * Math.PI) / 180
  const a = C * Math.cos(h)
  const b = C * Math.sin(h)
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
  ]
}

const encode = (x: number) => {
  const v = Math.max(0, Math.min(1, x))
  return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055
}
const inGamut = (rgb: number[]) => rgb.every((v) => v >= -1e-4 && v <= 1 + 1e-4)

// OKLCH to sRGB (0-1 each), chroma lowered just enough to fit in sRGB.
export function oklchToSrgb(L: number, C: number, hueDeg: number): [number, number, number] {
  let lin = oklchToLinear(L, C, hueDeg)
  if (!inGamut(lin)) {
    let lo = 0
    let hi = C
    for (let i = 0; i < 18; i++) {
      const mid = (lo + hi) / 2
      if (inGamut(oklchToLinear(L, mid, hueDeg))) lo = mid
      else hi = mid
    }
    lin = oklchToLinear(L, lo, hueDeg)
  }
  return [encode(lin[0]), encode(lin[1]), encode(lin[2])]
}

export const toHex = (rgb: number[]) => `#${rgb.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('')}`
export const fromHex = (hex: string): [number, number, number] => {
  const h = hex.replace('#', '')
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as [number, number, number]
}
export function luminance(rgb: number[]): number {
  const f = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2])
}
export function contrastRatio(a: number[], b: number[]): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

// ---- Colour sets ----

type Lch = [L: number, C: number, h: number]

export interface RobotScheme {
  id: string
  name: string
  body: Lch
  accent: Lch
  glow: Lch // eyes and lights
}

// Bodies stay at a lightness that stands out on the dark sidebar; the comic ink
// outline does the work on the light ones (tested in tests/robots.test.mjs).
export const ROBOT_SCHEMES = [
  { id: 'silver', name: 'Silver', body: [0.82, 0.02, 250], accent: [0.64, 0.2, 27], glow: [0.9, 0.13, 200] },
  { id: 'red', name: 'Red', body: [0.66, 0.19, 28], accent: [0.87, 0.16, 92], glow: [0.92, 0.11, 195] },
  { id: 'orange', name: 'Orange', body: [0.76, 0.16, 58], accent: [0.56, 0.16, 258], glow: [0.91, 0.12, 200] },
  { id: 'yellow', name: 'Yellow', body: [0.88, 0.16, 96], accent: [0.62, 0.2, 27], glow: [0.89, 0.13, 200] },
  { id: 'green', name: 'Green', body: [0.76, 0.17, 145], accent: [0.69, 0.18, 345], glow: [0.94, 0.16, 105] },
  { id: 'teal', name: 'Teal', body: [0.76, 0.11, 195], accent: [0.78, 0.16, 62], glow: [0.94, 0.16, 105] },
  { id: 'blue', name: 'Blue', body: [0.66, 0.15, 256], accent: [0.86, 0.16, 88], glow: [0.91, 0.11, 195] },
  { id: 'purple', name: 'Purple', body: [0.64, 0.17, 305], accent: [0.83, 0.15, 165], glow: [0.93, 0.15, 105] },
  { id: 'pink', name: 'Pink', body: [0.77, 0.14, 355], accent: [0.7, 0.13, 215], glow: [0.92, 0.11, 195] }
] as const satisfies readonly RobotScheme[]

export type SchemeId = (typeof ROBOT_SCHEMES)[number]['id']
export const SCHEME_IDS: readonly SchemeId[] = ROBOT_SCHEMES.map((s) => s.id)
export const isScheme = (v: unknown): v is SchemeId => typeof v === 'string' && (SCHEME_IDS as readonly string[]).includes(v)
export const schemeInfo = (id: SchemeId): RobotScheme => ROBOT_SCHEMES.find((s) => s.id === id)!

// The colours a drawing uses (robot/robotKit.tsx turns them into CSS variables):
//   b body, s its shade, h highlight, a accent, x accent shade,
//   t metal trim, u trim shade, v dark screen, g glow, k ink (outlines)
export interface RobotColors {
  b: string
  s: string
  h: string
  a: string
  x: string
  t: string
  u: string
  v: string
  g: string
  k: string
}

const lch = (L: number, C: number, h: number) => toHex(oklchToSrgb(Math.max(0, Math.min(1, L)), C, h))

export const ROBOT_INK = lch(0.2, 0.025, 275)

export function schemeColors(id: SchemeId): RobotColors {
  const { body, accent, glow } = schemeInfo(id)
  const [L, C, h] = body
  const [aL, aC, ah] = accent
  return {
    b: lch(L, C, h),
    s: lch(L - 0.15, C * 0.95, h + 4),
    h: lch(Math.min(0.97, L + 0.14), C * 0.4, h),
    a: lch(aL, aC, ah),
    x: lch(aL - 0.15, aC * 0.95, ah + 4),
    t: lch(0.6, 0.025, 260),
    u: lch(0.46, 0.025, 262),
    v: lch(0.27, 0.035, 268),
    g: lch(...glow),
    k: ROBOT_INK
  }
}

// ---- Older saves: the animal pets ----

// Each old animal's robot, where there is one; the rest get a fresh automatic robot.
export const LEGACY_TO_ROBOT: Record<string, RobotId | null> = {
  fox: 'fox',
  bird: 'owl',
  dragon: 'trex',
  bear: 'bear',
  rabbit: 'rabbit',
  cat: 'cat',
  owl: 'owl',
  frog: 'frog',
  otter: null,
  turtle: 'turtle',
  mouse: 'mouse',
  panda: 'panda',
  penguin: 'penguin',
  hedgehog: null,
  whale: null,
  deer: null
}

export const hueGap = (a: number, b: number) => {
  const d = Math.abs((((a - b) % 360) + 360) % 360)
  return Math.min(d, 360 - d)
}

// The colour set nearest an old pet colour (a hue in degrees); silver is never the nearest.
export function nearestScheme(hue: number): SchemeId {
  const coloured = ROBOT_SCHEMES.filter((s) => s.id !== 'silver')
  return [...coloured].sort((a, b) => hueGap(a.body[2], hue) - hueGap(b.body[2], hue))[0].id
}

const legacyRobot = (species: unknown): RobotId | null => (typeof species === 'string' && Object.hasOwn(LEGACY_TO_ROBOT, species) ? LEGACY_TO_ROBOT[species] : null)
const legacyHue = (v: unknown): number | null => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null)

// ---- What's saved (Project.mascot) ----

export interface MascotLock {
  robot?: string // the automatic robot, saved the first time it shows
  scheme?: string // its automatic colour set
  pickRobot?: string // the robot you chose, if any
  pickScheme?: string // the colour set you chose, if any
  // From the animal pets and the 3D characters before them: kept as they were, so nothing is lost.
  species?: string
  hue?: number
  pick?: string
  pickHue?: number
  seed?: number
  variant?: number
  glb?: string
}

export interface RobotChoice {
  robot: RobotId
  scheme: SchemeId
}

export interface ResolvedRobot extends RobotChoice {
  auto: RobotChoice // what it would be without your choice
  chosen: boolean // you picked the robot or the colour
}

const asLock = (lock: unknown): MascotLock | null => (lock && typeof lock === 'object' ? (lock as MascotLock) : null)

// The saved automatic robot, checked (anything missing or broken: none).
export function savedRobotAuto(lock: unknown): RobotChoice | null {
  const v = asLock(lock)
  if (!v || !isRobot(v.robot) || !isScheme(v.scheme)) return null
  return { robot: v.robot, scheme: v.scheme }
}

// Your saved choice, checked: either part may be missing. Before a save has
// been moved to robots, an old chosen animal and colour count as your choice.
export function savedRobotPick(lock: unknown): { robot?: RobotId; scheme?: SchemeId } {
  const v = asLock(lock)
  if (!v) return {}
  const out: { robot?: RobotId; scheme?: SchemeId } = {}
  if (isRobot(v.pickRobot)) out.robot = v.pickRobot
  if (isScheme(v.pickScheme)) out.scheme = v.pickScheme
  if (!savedRobotAuto(v)) {
    const r = legacyRobot(v.pick)
    if (!out.robot && r) out.robot = r
    const h = legacyHue(v.pickHue)
    if (!out.scheme && h !== null) out.scheme = nearestScheme(h)
  }
  return out
}

// An old animal pet's robot and colour, where it had one.
function legacyAuto(lock: unknown): { robot: RobotId | null; scheme: SchemeId | null } | null {
  const v = asLock(lock)
  if (!v || typeof v.species !== 'string' || !Object.hasOwn(LEGACY_TO_ROBOT, v.species)) return null
  const h = legacyHue(v.hue)
  return { robot: legacyRobot(v.species), scheme: h === null ? null : nearestScheme(h) }
}

// ---- The automatic robots ----

export interface RobotProject {
  id: string
  name?: string
  mascot?: unknown
}

// The least used option the neighbours don't have (and not one `taken` rules
// out); ties by a hash of the id, so it depends only on the list.
function leastUsed<T extends string>(options: readonly T[], used: T[], avoid: (o: T) => boolean, id: string, kind: string, taken: (o: T) => boolean = () => false): T {
  const count = (o: T) => used.filter((u) => u === o).length + (taken(o) ? 1000 : 0)
  const ok = options.filter((o) => !avoid(o))
  const pool = ok.length ? ok : options
  return [...pool].sort((a, b) => count(a) - count(b) || hashString(`${kind}:${id}:${a}`) - hashString(`${kind}:${id}:${b}`))[0]
}

// Every project's automatic robot, in list order: saved ones as they are, old
// animal pets as their robot, the rest worked out as they would be saved.
export function autoRobots(projects: readonly RobotProject[]): Map<string, RobotChoice> {
  const out = new Map<string, RobotChoice>()
  for (const p of projects) {
    const saved = savedRobotAuto(p.mascot)
    if (saved) out.set(p.id, saved)
  }
  // What a project shows (your choice over the automatic one), for the neighbours.
  const shown = (p: RobotProject | undefined): { robot?: RobotId; scheme?: SchemeId } | null => {
    if (!p) return null
    const auto = out.get(p.id)
    const pick = savedRobotPick(p.mascot)
    const robot = pick.robot ?? auto?.robot
    const scheme = pick.scheme ?? auto?.scheme
    return robot || scheme ? { robot, scheme } : null
  }
  projects.forEach((p, i) => {
    if (out.has(p.id)) return
    const legacy = legacyAuto(p.mascot)
    const others = projects.map((q) => (q === p ? null : shown(q))).filter((s) => !!s)
    const near = [shown(projects[i - 1]), shown(projects[i + 1])].filter((s) => !!s)
    const robot =
      legacy?.robot ??
      leastUsed(
        ROBOT_IDS,
        others.flatMap((s) => (s.robot ? [s.robot] : [])),
        (o) => near.some((n) => n.robot === o),
        p.id,
        'robot'
      )
    const sameRobot = others.filter((s) => s.robot === robot && s.scheme).map((s) => s.scheme!)
    const scheme =
      legacy?.scheme ??
      leastUsed(
        SCHEME_IDS,
        others.flatMap((s) => (s.scheme ? [s.scheme] : [])),
        (o) => near.some((n) => n.scheme === o),
        p.id,
        'scheme',
        (o) => sameRobot.includes(o)
      )
    out.set(p.id, { robot, scheme })
  })
  return out
}

// Every project's robot as shown: your choice where you made one, else the automatic one.
export function robotsFor(projects: readonly RobotProject[]): Map<string, ResolvedRobot> {
  const autos = autoRobots(projects)
  const out = new Map<string, ResolvedRobot>()
  for (const p of projects) {
    const auto = autos.get(p.id)!
    const pick = savedRobotPick(p.mascot)
    out.set(p.id, { robot: pick.robot ?? auto.robot, scheme: pick.scheme ?? auto.scheme, auto, chosen: pick.robot !== undefined || pick.scheme !== undefined })
  }
  return out
}

// The saved lock moved to robots: the automatic robot filled in, an old chosen
// animal and colour carried over as your choice, every older field kept.
export function lockWithRobot(lock: unknown, auto: RobotChoice): MascotLock {
  const base: MascotLock = asLock(lock) ? { ...(lock as MascotLock) } : {}
  const pick = savedRobotPick(base)
  const next: MascotLock = { ...base, robot: auto.robot, scheme: auto.scheme }
  if (pick.robot) next.pickRobot = pick.robot
  if (pick.scheme) next.pickScheme = pick.scheme
  return next
}

// "Choose robot…": set or clear (null) your robot and colour; undefined leaves it as it is.
export function withRobotPick(lock: unknown, change: { robot?: string | null; scheme?: string | null }): MascotLock {
  const next: MascotLock = asLock(lock) ? { ...(lock as MascotLock) } : {}
  if (change.robot === null) delete next.pickRobot
  else if (change.robot !== undefined) {
    if (!isRobot(change.robot)) throw new Error(`Unknown robot: ${change.robot}`)
    next.pickRobot = change.robot
  }
  if (change.scheme === null) delete next.pickScheme
  else if (change.scheme !== undefined) {
    if (!isScheme(change.scheme)) throw new Error(`Unknown colour: ${change.scheme}`)
    next.pickScheme = change.scheme
  }
  return next
}
