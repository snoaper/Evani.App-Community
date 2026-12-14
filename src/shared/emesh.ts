// E.Mesh in the prompt engine (the Evani Bible's TOOL-46; the owner, 2026-12-05). E.Mesh is the owner's local picture-to-3D
// maker with auto-rigging and a Meshy animation library (its own project, EVANI.Mesh). Everything it can and can't do, the
// hardware it needs and how to tell it is installed are read at run time from its own files (backend/emesh/capability.json
// and the hardware_spec.json it names); nothing of theirs is copied here. This file is the plain logic, shared by the main
// process (emeshProbeCore.ts gathers the facts, promptEngineer.ts uses the answer) and tests/emesh.test.mjs. Pure: no
// Electron, no files.
//
//   - emeshStatusOf: off (no readable capability file, no hardware spec, or a PC that falls short: never mentioned), ready
//     (installed) or not-installed (a capable PC: the card asks whether to install it).
//   - emeshEngineerNote: the engineer's instruction and the category list, with ids (good-1, ok-2, poor-1), from the file.
//   - withEmesh: the engineer's category id -> the pick. Good and ok categories only; ok ones carry their warning. Ready:
//     an assumption the user can cross out. Not installed: a plain question whether to install it.
//   - emeshLineOf: the confirmed brief's line, from the pick and the user's answers (none when crossed out or declined).

import {
  EMESH_INSTALL_NO,
  EMESH_INSTALL_WHY,
  EMESH_INSTALL_YES,
  EMESH_TICK_ENGINEER,
  emeshAssumption,
  emeshDirective,
  emeshInstallQuestionText,
  type EmeshDirectiveFacts
} from './bible/tools' // words: the Evani Bible (TOOL-46)
import type { EngineerAnswers, EngineerQuestion, EngineerResult } from './promptEngineer'

export const EMESH_CAPABILITY_SCHEMA = 'evani-capability/1'
export const EMESH_CAPABILITY_FILE = 'backend/emesh/capability.json'
export const EMESH_INSTALL_QUESTION_ID = 'emesh-install'

export type EmeshFit = 'good' | 'ok' | 'poor'

export interface EmeshCategory {
  id: string // 'good-1', 'ok-2', 'poor-3': its place in capability.json's lists
  fit: EmeshFit
  what: string
  why?: string // an ok or poor category's reason (an ok one's warning)
  rig: boolean
  examples: string[]
}

// One check of capability.json's install.installed_when, read from its words.
export type EmeshInstallCheck =
  | { kind: 'file'; rel: string } // "<EVANI.Mesh>/x/y.exe exists"
  | { kind: 'json-true'; rel: string; key: string } // "<EVANI.Mesh>/a.json has \"k\": true"
  | { kind: 'models'; rel: string; defaultDir: string; jsonFile?: string; jsonKey?: string; envVar?: string } // the weights folder

export interface EmeshCapability {
  name: string
  categories: EmeshCategory[]
  notFor: string[]
  clips?: number // the animation library's clip count
  specFile?: string // the hardware spec, from E.Mesh's folder
  checks: EmeshInstallCheck[] // how to tell it is installed (the ones whose words could be read)
  download?: string // "about 25 GB"
  time?: string // "30-60 minutes"
}

const str = (x: unknown): string => (typeof x === 'string' ? x.trim() : '')
const obj = (x: unknown): Record<string, unknown> => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : {})
const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : [])

/** The install checks capability.json words in install.installed_when; a line whose words can't be read is left out. */
export function parseInstallChecks(lines: unknown): EmeshInstallCheck[] {
  const out: EmeshInstallCheck[] = []
  for (const raw of arr(lines)) {
    const line = str(raw)
    const models = /holds\s+(\S+)\s*\(default\s+<[^>]+>\/(\S+?),?\s*(?:or\s+(\S+\.json)\s+(\w+)\s*\/\s*([A-Z_][A-Z0-9_]*))?\)/i.exec(line)
    if (models) {
      out.push({ kind: 'models', rel: models[1], defaultDir: models[2], ...(models[3] ? { jsonFile: models[3], jsonKey: models[4], envVar: models[5] } : {}) })
      continue
    }
    const json = /^<[^>]+>\/(\S+)\s+has\s+["“]?(\w+)["”]?\s*:\s*true\b/i.exec(line)
    if (json) {
      out.push({ kind: 'json-true', rel: json[1], key: json[2] })
      continue
    }
    const file = /^<[^>]+>\/(\S+)\s+exists\b/i.exec(line)
    if (file) out.push({ kind: 'file', rel: file[1] })
  }
  return out
}

const categoriesOf = (list: unknown, fit: EmeshFit): EmeshCategory[] =>
  arr(list)
    .map((c) => obj(c))
    .filter((c) => str(c.what))
    .map((c, i) => ({
      id: `${fit}-${i + 1}`,
      fit,
      what: str(c.what),
      ...(str(c.why) ? { why: str(c.why) } : {}),
      rig: c.rig === true,
      examples: arr(c.examples).map(str).filter(Boolean).slice(0, 4)
    }))

/** capability.json, read and checked; null when it isn't E.Mesh's capability file (wrong schema or id, no categories). */
export function parseCapability(raw: unknown): EmeshCapability | null {
  const c = obj(raw)
  if (c.schema !== EMESH_CAPABILITY_SCHEMA || c.id !== 'emesh') return null
  const categories = [...categoriesOf(c.good_for, 'good'), ...categoriesOf(c.ok_for, 'ok'), ...categoriesOf(c.poor_for, 'poor')]
  if (!categories.some((x) => x.fit !== 'poor')) return null
  const install = obj(c.install)
  const words = [str(install.ask_first), str(install.install_command), str(install.install_time)].join(' ')
  const gb = /about\s+(\d+(?:\.\d+)?)\s*GB\b/i.exec(words)
  const minutes = /(\d+)\s*[-–]\s*(\d+)\s*minutes/i.exec(words)
  const clips = Number(obj(c.animation_library).clips)
  return {
    name: str(c.name) || 'E.Mesh',
    categories,
    notFor: arr(c.not_for).map(str).filter(Boolean),
    ...(Number.isFinite(clips) && clips > 0 ? { clips } : {}),
    ...(str(obj(c.hardware).spec_file) ? { specFile: str(obj(c.hardware).spec_file) } : {}),
    checks: parseInstallChecks(install.installed_when),
    ...(gb ? { download: `about ${gb[1]} GB` } : {}),
    ...(minutes ? { time: `${minutes[1]}-${minutes[2]} minutes` } : {})
  }
}

// ---- The hardware gate (hardware_spec.json) ----

export interface EmeshHardwareSpec {
  vendor: string // 'NVIDIA': the maker whose cards make new 3D models (gpu.make_vendor, else gpu.vendor)
  // gpu.any_vendor (E.Mesh tab 0.5.6 on): the tab is listed on any maker's card with minVramMb (the owner, 8 Dec 2026); making
  // new models, Start, Install and the prompt engineer's offer still need `vendor`'s card (hardwareGate's purpose 'make').
  anyVendor: boolean
  minVramMb: number
  minDriver?: string
  minRamMb: number
  minWindowsBuild?: number
  installDiskMb?: number // weights + environment + room, for a new install
  roomGb?: number // disk.room_gb: room for the models people make (the AMD path's free space adds it to its download)
  // gpu.noncommercial_parts (E.Mesh a79bf84 on): the parts the NVIDIA path's setup installs that are for non-commercial use only.
  noncommercialParts: string[]
  // gpu.amd, when gpu.make_vendors names AMD (E.Mesh a79bf84 on): the AMD path. Absent (an older spec, or one whose AMD block
  // can't be read whole): AMD cards make no models, as before.
  amd?: EmeshAmdSpec
}

/** E.Mesh's AMD path, from hardware_spec.json gpu.amd (its own words; nothing of it is copied into Evani.App). */
export interface EmeshAmdSpec {
  status: string // 'test': built and proven on NVIDIA through the same portable code, not yet run on a real AMD card
  cards: string[] // AMD's own Windows list for PyTorch on ROCm, as the spec names them
  keys: string[] // the same, as the match rule compares them (amdCardKey)
  match: string // the spec's own words for the match rule
  minVramMb: number
  minVramWords?: string
  minDriver?: string // the Adrenalin version its driver words name ("… 26.2.2 or newer"): AMD cards' driver check
  driverWords?: string
  driverLabel?: string
  installGb?: number
  freeGb?: number // free disk space the AMD install needs: its words' "needs N GB free", else install_gb + disk.room_gb
  noncommercialParts: string[]
}

/**
 * A card's name as hardware_spec.json gpu.amd's match rule compares it (E.Mesh's own gpu.amd_key does the same): lower case,
 * the marks "(tm)", "(r)", "™" and "®" dropped, the word "amd" dropped and the spaces collapsed ("AMD Radeon(TM) RX 9070 XT"
 * -> "radeon rx 9070 xt"). The name must then equal a listed card's exactly: "radeon rx 7900 xt" is not "radeon rx 7900 xtx".
 */
export function amdCardKey(name: string): string {
  let low = String(name ?? '').toLowerCase()
  for (const mark of ['(tm)', '(r)', '™', '®']) low = low.split(mark).join(' ')
  return low
    .split(/\s+/)
    .filter((w) => w && w !== 'amd')
    .join(' ')
}

const versionIn = (words: string): string | undefined => /\b(\d+\.\d+(?:\.\d+)*)\b/.exec(words)?.[1]

function parseAmdSpec(gpu: Record<string, unknown>, roomGb: number | undefined): EmeshAmdSpec | undefined {
  const makers = arr(gpu.make_vendors).map(str).map((v) => v.toLowerCase())
  if (!makers.includes('amd')) return undefined
  const a = obj(gpu.amd)
  const cards = arr(a.cards).map(str).filter(Boolean).slice(0, 40)
  const minVramMb = Number(a.min_vram_mb)
  // The match rule must be there: without it the spec doesn't say how a card is matched, so no AMD card is (fails closed).
  if (!cards.length || !str(a.match) || !Number.isFinite(minVramMb) || minVramMb <= 0) return undefined
  const installGb = Number(a.install_gb)
  const freeWords = /needs\s+(\d+(?:\.\d+)?)\s*GB\s+free/i.exec(str(a.install_words))?.[1]
  const freeGb = freeWords ? Number(freeWords) : Number.isFinite(installGb) && installGb > 0 ? installGb + (roomGb ?? 0) : undefined
  const driverWords = str(a.driver_words)
  const minDriver = versionIn(driverWords)
  return {
    status: str(a.status) || 'test',
    cards,
    keys: cards.map(amdCardKey),
    match: str(a.match),
    minVramMb,
    ...(str(a.min_vram_words) ? { minVramWords: str(a.min_vram_words) } : {}),
    ...(minDriver ? { minDriver } : {}),
    ...(driverWords ? { driverWords } : {}),
    ...(str(a.driver_label) ? { driverLabel: str(a.driver_label) } : {}),
    ...(Number.isFinite(installGb) && installGb > 0 ? { installGb } : {}),
    ...(freeGb && Number.isFinite(freeGb) && freeGb > 0 ? { freeGb } : {}),
    noncommercialParts: arr(a.noncommercial_parts).map(str).filter(Boolean)
  }
}

export function parseHardwareSpec(raw: unknown): EmeshHardwareSpec | null {
  const s = obj(raw)
  const gpu = obj(s.gpu)
  const minVramMb = Number(gpu.min_vram_mb)
  const minRamMb = Number(obj(s.ram).min_total_mb)
  if (!Number.isFinite(minVramMb) || minVramMb <= 0 || !Number.isFinite(minRamMb) || minRamMb <= 0) return null
  const build = Number(obj(s.windows).min_build)
  const disk = obj(s.disk)
  const diskGb = ['weights_gb', 'environment_gb', 'room_gb'].map((k) => Number(disk[k])).filter((n) => Number.isFinite(n) && n > 0)
  const room = Number(disk.room_gb)
  const roomGb = Number.isFinite(room) && room > 0 ? room : undefined
  const amd = parseAmdSpec(gpu, roomGb)
  return {
    vendor: str(gpu.make_vendor) || str(gpu.vendor) || 'NVIDIA',
    anyVendor: gpu.any_vendor === true,
    minVramMb,
    ...(str(gpu.min_driver) ? { minDriver: str(gpu.min_driver) } : {}),
    minRamMb,
    ...(Number.isFinite(build) && build > 0 ? { minWindowsBuild: build } : {}),
    ...(diskGb.length ? { installDiskMb: Math.round(diskGb.reduce((a, b) => a + b, 0) * 1024) } : {}),
    ...(roomGb ? { roomGb } : {}),
    noncommercialParts: arr(gpu.noncommercial_parts).map(str).filter(Boolean),
    ...(amd ? { amd } : {})
  }
}

/** What this PC has (the main process gathers it). Unknown facts are left out and never fail the gate, except the card. */
export interface EmeshPcFacts {
  platform: string // process.platform
  // name: the card's name as Windows gives it (the AMD path matches it); driver: NVIDIA's driver version, or for an AMD card its
  // Adrenalin version (AMD Software's own numbering, as gpu.amd's driver words name it).
  gpus: { vendor: string; name?: string; memoryMb?: number; driver?: string }[]
  ramMb: number
  windowsBuild?: number
  freeDiskMb?: number // on the drive E.Mesh's folder is on
}

/** The graphics cards' facts the gate reads, from the GPU guard's list (gpuPick.ts GpuCard): maker, name, memory and driver. */
export function emeshGpusOf(cards: readonly { vendor: string; name?: string; memoryMb?: number; driver?: string }[]): EmeshPcFacts['gpus'] {
  return cards.map((c) => ({
    vendor: c.vendor,
    ...(c.name ? { name: c.name } : {}),
    ...(c.memoryMb ? { memoryMb: c.memoryMb } : {}),
    ...(c.driver ? { driver: c.driver } : {})
  }))
}

const versionAtLeast = (have: string, need: string): boolean => {
  const a = have.split('.').map(Number)
  const b = need.split('.').map(Number)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] || 0
    const y = b[i] || 0
    if (x !== y) return x > y
  }
  return true
}

/**
 * The hardware gate: ok, or what falls short. The graphics card must be known to pass (no card found: not offered).
 * purpose 'make' (the default: Start, Install, the prompt engineer's offer, TOOL-46): a card of the spec's maker (NVIDIA) with
 * enough memory. 'list' (whether the E.Mesh tab is listed, TOOL-47): with gpu.any_vendor, any maker's card with enough memory
 * (the owner, 8 Dec 2026: "it is not needed to have Nvidia it is simply needed to have a GPU with at least 8gb or vram"); the
 * driver need is for the maker's own cards only.
 */
export interface EmeshGate {
  ok: boolean
  problems: string[]
  // How this PC makes models when it passes the make gate: 'cuda' (the maker's own card, NVIDIA, as before) or 'rocm' (a card on
  // gpu.amd's list: E.Mesh's AMD path, an early test). Left out for the listing gate and when it doesn't pass.
  backend?: 'cuda' | 'rocm'
  card?: string // the AMD path's card, by its name
}

/**
 * The AMD path's own gate (hardware_spec.json gpu.amd), for a PC without a card of the spec's maker that fits: the AMD card it
 * makes models on, or why not. null when the PC has no AMD card (the maker's own words then say what it needs). All of it from
 * the spec: its card list through its match rule (amdCardKey), its memory floor and the Adrenalin version its driver words name.
 */
function amdGate(amd: EmeshAmdSpec, gpus: EmeshPcFacts['gpus']): { ok: true; card: string } | { ok: false; problem: string } | null {
  const mine = gpus.filter((g) => g.vendor.toLowerCase() === 'amd').sort((a, b) => (b.memoryMb ?? 0) - (a.memoryMb ?? 0))
  if (!mine.length) return null
  const listed = mine.filter((g) => amd.keys.includes(amdCardKey(g.name ?? '')))
  if (!listed.length) return { ok: false, problem: `AMD card not on the AMD list: ${mine[0].name || 'an AMD card'}` }
  const fit = listed.filter((g) => (g.memoryMb ?? 0) >= amd.minVramMb)
  if (!fit.length) return { ok: false, problem: `AMD card ${listed[0].name} has ${Math.round(listed[0].memoryMb ?? 0)} MB < ${amd.minVramMb}` }
  // A card whose Adrenalin version couldn't be read isn't refused for it (E.Mesh's setup checks the card works in the end).
  const fresh = amd.minDriver ? fit.filter((g) => g.driver === undefined || versionAtLeast(g.driver, amd.minDriver!)) : fit
  if (!fresh.length) return { ok: false, problem: `AMD driver older than ${amd.minDriver} (${fit[0].driver})` }
  return { ok: true, card: fresh[0].name ?? '' }
}

export function hardwareGate(spec: EmeshHardwareSpec, pc: EmeshPcFacts, opts: { newInstall?: boolean; purpose?: 'make' | 'list' } = {}): EmeshGate {
  const problems: string[] = []
  if (pc.platform !== 'win32') problems.push('not Windows')
  else if (spec.minWindowsBuild && pc.windowsBuild !== undefined && pc.windowsBuild < spec.minWindowsBuild) problems.push(`Windows build ${pc.windowsBuild} < ${spec.minWindowsBuild}`)
  const vendor = spec.vendor.toLowerCase()
  const anyMaker = opts.purpose === 'list' && spec.anyVendor
  const fit = pc.gpus.filter((g) => (anyMaker || g.vendor.toLowerCase() === vendor) && (g.memoryMb ?? 0) >= spec.minVramMb)
  const own = fit.filter((g) => g.vendor.toLowerCase() === vendor)
  let backend: EmeshGate['backend']
  let card: string | undefined
  // No card of the maker's that fits, for making models: a card on the AMD path's list (E.Mesh's own order: NVIDIA first).
  const amd = !fit.length && !anyMaker && spec.amd ? amdGate(spec.amd, pc.gpus) : null
  let freeNeedMb = spec.installDiskMb
  if (amd?.ok) {
    backend = 'rocm'
    card = amd.card
    if (spec.amd?.freeGb) freeNeedMb = Math.round(spec.amd.freeGb * 1024)
  } else if (amd) problems.push(amd.problem)
  else if (!fit.length) problems.push(anyMaker ? `no graphics card with ${spec.minVramMb} MB or more` : `no ${spec.vendor} card with ${spec.minVramMb} MB or more`)
  else if (spec.minDriver && own.length === fit.length && own.every((g) => g.driver !== undefined && !versionAtLeast(g.driver, spec.minDriver!))) problems.push(`driver older than ${spec.minDriver}`)
  else if (!anyMaker) backend = 'cuda'
  if (!(pc.ramMb >= spec.minRamMb)) problems.push(`${Math.round(pc.ramMb)} MB of memory < ${spec.minRamMb}`)
  if (opts.newInstall && freeNeedMb && pc.freeDiskMb !== undefined && pc.freeDiskMb < freeNeedMb) problems.push(`${Math.round(pc.freeDiskMb)} MB free < ${freeNeedMb}`)
  const ok = problems.length === 0
  return { ok, problems, ...(ok && backend ? { backend } : {}), ...(ok && card ? { card } : {}) }
}

// The gate's problems in the spec's own plain labels, where it has them. Since tab 0.5.6 (gpu.any_vendor) gpu.label is the
// any-maker need ("A graphics card with at least 8 GB of memory"): it words only the listing gate's "no graphics card"; the
// make gate's "no NVIDIA card" (Start, Install) says the maker, and why.
export function plainProblems(problems: string[], spec: unknown): string[] {
  const label = (x: unknown): string => (typeof x === 'string' && x.trim() ? x.trim().slice(0, 160) : '')
  const s = obj(spec)
  const gpu = obj(s.gpu)
  const words = label(gpu.min_vram_words) || '8 GB'
  return problems.map((p) => {
    if (/^not Windows/.test(p)) return 'E.Mesh runs on Windows PCs only'
    if (/^Windows build/.test(p)) return label(obj(s.windows).label) || 'a newer Windows'
    if (/^no graphics card/.test(p)) return label(gpu.label) || `a graphics card with at least ${words} of memory`
    // The AMD path's refusals (hardwareGate's amdGate): which card, and why, in the spec's own words where it has them.
    const amd = obj(gpu.amd)
    const cards = arr(amd.cards).map(str).filter(Boolean)
    const listWords = cards.length ? cards.join(', ') : 'the AMD cards on AMD’s own list for PyTorch on Windows'
    const notListed = /^AMD card not on the AMD list: (.*)$/.exec(p)
    if (notListed)
      return `An NVIDIA graphics card with at least ${words} of memory, or one of the AMD cards E.Mesh’s AMD test path runs on (${listWords}). This PC’s ${notListed[1].slice(0, 80)} isn’t one of them: AMD’s PyTorch for Windows doesn’t support it`
    const small = /^AMD card (.*) has (\d+) MB < (\d+)$/.exec(p)
    if (small) {
      const has = Number(small[2]) > 0 ? `has ${Math.max(1, Math.round(Number(small[2]) / 1024))} GB of graphics memory` : 'has graphics memory Evani.App couldn’t read'
      return `A graphics card with at least ${label(amd.min_vram_words) || words} of memory: this PC’s ${small[1].slice(0, 80)} ${has}`
    }
    const oldDriver = /^AMD driver older than (\S+) \((.*)\)$/.exec(p)
    if (oldDriver)
      return `${label(amd.driver_label) || label(amd.driver_words) || `AMD Software: Adrenalin Edition ${oldDriver[1]} or newer`}: this PC has ${oldDriver[2].slice(0, 40)}. Update it from AMD’s website, then try again`
    if (/^no .* card/.test(p)) {
      if (gpu.any_vendor !== true) return label(gpu.label) || 'a stronger graphics card'
      const maker = label(gpu.make_vendor) || label(gpu.vendor) || 'NVIDIA'
      return `An ${maker} graphics card with at least ${words} of memory (making new 3D models needs one for now)`
    }
    if (/^driver/.test(p)) return label(gpu.driver_label) || 'a newer graphics driver'
    if (/MB of memory/.test(p)) return label(obj(s.ram).label) || 'more memory'
    if (/MB free/.test(p)) return label(obj(s.disk).label) || 'more free disk space'
    return p
  })
}

/**
 * Which gate lists the E.Mesh tab: 'list' (any maker's card, TOOL-47) only when the tab Evani.App ships handles another
 * maker's card itself (its own hardware_spec.json says gpu.any_vendor: tab 0.5.6 on); else 'make', so an older tab never
 * opens on a PC it would call unable.
 */
export function listPurposeOf(shippedSpec: unknown): 'list' | 'make' {
  return obj(obj(shippedSpec).gpu).any_vendor === true ? 'list' : 'make'
}

// ---- The status ----

export type EmeshStatus =
  | { state: 'off'; why: string }
  | { state: 'ready' | 'not-installed'; dir: string; capability: EmeshCapability }

/**
 * Whether the prompt engine may offer E.Mesh on this PC. `capability` and `spec` are the files' parsed JSON (null: missing or
 * unreadable); `installed` the result of the capability file's own install checks. Off: never mentioned.
 */
export function emeshStatusOf(input: { dir: string; capability: unknown; spec: unknown; pc: EmeshPcFacts; installed: boolean }): EmeshStatus {
  const capability = parseCapability(input.capability)
  if (!capability) return { state: 'off', why: 'no readable capability file' }
  const spec = parseHardwareSpec(input.spec)
  if (!spec) return { state: 'off', why: 'no readable hardware spec' }
  const gate = hardwareGate(spec, input.pc, { newInstall: !input.installed })
  if (!gate.ok) return { state: 'off', why: `this PC falls short: ${gate.problems.join('; ')}` }
  return { state: input.installed ? 'ready' : 'not-installed', dir: input.dir, capability }
}

// ---- The engineer ----

const fwd = (p: string): string => p.replace(/\\/g, '/')

/** The engineer's instruction and E.Mesh's categories, from its capability file ('' when it is off: never mentioned). */
export function emeshEngineerNote(status: EmeshStatus | null | undefined): string {
  if (!status || status.state === 'off') return ''
  const c = status.capability
  const line = (x: EmeshCategory) => `  ${x.id}: ${x.what}${x.examples.length ? ` (e.g. ${x.examples.join(', ')})` : ''}${x.why ? `: ${x.why}` : ''}`
  return [
    EMESH_TICK_ENGINEER,
    '  Good at:', ...c.categories.filter((x) => x.fit === 'good').map(line),
    '  OK, with a warning:', ...c.categories.filter((x) => x.fit === 'ok').map(line),
    '  Poor at:', ...c.categories.filter((x) => x.fit === 'poor').map(line),
    ...(c.notFor.length ? ['  Not for:', ...c.notFor.map((n) => `  - ${n}`)] : [])
  ].join('\n')
}

/** The engineer's answer, cleaned: a category id it was given, or undefined ('none', anything else, or not work). */
export function emeshCallOf(intent: EngineerResult['intent'], said: unknown): string | undefined {
  if (intent !== 'work') return undefined
  const id = str(said).toLowerCase()
  return /^(good|ok|poor)-\d+$/.test(id) ? id : undefined
}

/** The pick a card carries: E.Mesh fits the job's model and this PC can run it. */
export interface EmeshPick {
  state: 'ready' | 'not-installed'
  fit: 'good' | 'ok'
  what: string
  warning?: string
  rig: boolean
  dir: string
  clips?: number
  download?: string
  time?: string
  assumptionAt?: number // ready: the card's assumption (crossing it out leaves E.Mesh out)
  questionId?: string // not installed: the card's install question
}

/** The category the engineer named, when E.Mesh may be offered for it: good and ok only (poor and unknown: never). */
export function emeshCategoryFor(status: EmeshStatus | null | undefined, call: string | undefined): EmeshCategory | null {
  if (!status || status.state === 'off' || !call) return null
  const cat = status.capability.categories.find((c) => c.id === call)
  return cat && cat.fit !== 'poor' ? cat : null
}

const factsOf = (p: Pick<EmeshPick, 'what' | 'warning' | 'rig' | 'dir' | 'clips' | 'download' | 'time'>): EmeshDirectiveFacts => ({
  what: p.what,
  ...(p.warning ? { warning: p.warning } : {}),
  rig: p.rig,
  dir: p.dir,
  ...(p.clips ? { clips: p.clips } : {}),
  ...(p.download ? { download: p.download } : {}),
  ...(p.time ? { time: p.time } : {})
})

/**
 * The engineer's result with E.Mesh applied: its category call (`emeshCall`) becomes the pick, with an assumption (installed)
 * or a plain install question (not installed). No fit, a poor category, not work or E.Mesh off: the result without either.
 */
export function withEmesh(result: EngineerResult, status: EmeshStatus | null | undefined): EngineerResult {
  const { emeshCall, emesh: _old, ...rest } = result
  const base: EngineerResult = {
    ...rest,
    assumptions: rest.assumptions.slice(),
    questions: rest.questions.filter((q) => q.id !== EMESH_INSTALL_QUESTION_ID)
  }
  const cat = rest.intent === 'work' ? emeshCategoryFor(status, emeshCall) : null
  if (!cat || !status || status.state === 'off') return base
  const c = status.capability
  const pick: EmeshPick = {
    state: status.state,
    fit: cat.fit as 'good' | 'ok',
    what: cat.what,
    ...(cat.fit === 'ok' && cat.why ? { warning: cat.why } : {}),
    rig: cat.rig,
    dir: fwd(status.dir),
    ...(c.clips ? { clips: c.clips } : {}),
    ...(c.download ? { download: c.download } : {}),
    ...(c.time ? { time: c.time } : {})
  }
  if (status.state === 'ready') {
    pick.assumptionAt = base.assumptions.length
    base.assumptions.push(emeshAssumption(pick))
  } else {
    const q: EngineerQuestion = {
      id: EMESH_INSTALL_QUESTION_ID,
      text: emeshInstallQuestionText(pick),
      options: [EMESH_INSTALL_YES, EMESH_INSTALL_NO],
      recommended: EMESH_INSTALL_YES,
      recommendedWhy: EMESH_INSTALL_WHY
    }
    pick.questionId = q.id
    base.questions.push(q)
  }
  return { ...base, emesh: pick }
}

/** The user's answer to the install question: yes, no, or not given (typed words count too). */
export function emeshInstallAnswer(answer: { option?: string; text?: string } | undefined): 'yes' | 'no' | undefined {
  const option = str(answer?.option)
  if (option === EMESH_INSTALL_YES) return 'yes'
  if (option === EMESH_INSTALL_NO) return 'no'
  const words = [option, str(answer?.text)].join(' ').toLowerCase()
  if (!words.trim()) return undefined
  if (/\b(no|not|don'?t|never|skip|later)\b/.test(words)) return 'no'
  if (/\b(yes|yeah|yep|sure|ok|okay|install|go ahead)\b/.test(words)) return 'yes'
  return undefined
}

/** The confirmed brief's E.Mesh line, or undefined (no pick, its assumption crossed out, or the install declined). */
export function emeshLineOf(pick: EmeshPick | undefined, answers: Pick<EngineerAnswers, 'answers' | 'assumptions'>): string | undefined {
  if (!pick) return undefined
  const facts = factsOf(pick)
  if (pick.state === 'ready') return pick.assumptionAt !== undefined && answers.assumptions?.[pick.assumptionAt] === false ? undefined : emeshDirective('use', facts)
  const said = emeshInstallAnswer(answers.answers?.[pick.questionId ?? EMESH_INSTALL_QUESTION_ID])
  if (said === 'no') return undefined
  return emeshDirective(said === 'yes' ? 'install' : 'ask', facts)
}
