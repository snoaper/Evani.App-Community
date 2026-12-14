// The egm tool's work (EGM, the Evani Game Builder: the Evani Bible's TOOL-36; the design: docs/egm-design.md), without
// Electron. One tool, three actions, each refused unless the job that calls it has EGM ticked (src/shared/egm.ts):
//
//   toolkit     copies the shipped toolkit (resources/asset-studio/egm/) and the Evani.commons guide into Evani.App's
//               tools folder, where a worker can run them, and answers their paths: nothing depends on an Evani.Dev checkout.
//   add_item    keeps one checked cut-out as its own item in the customer's Evani.commons My items (the owner's card of
//               19 Nov 2026: "My own items only": on this PC, never the shared library). The cut-out is checked again first
//               (the toolkit's verify: unchanged since its check, and the four checks on its real pixels). Once every asset
//               is done, the grid of them all is shown in the orchestrator's chat by itself, once per set.
//   make_model  the optional 3D step: a 3D maker on this computer is looked for; with none, a quiet pass (the asset keeps
//               its block, nobody is asked, nothing is sent); with one, one plain question to the customer for the game
//               before any picture goes to it. Hunyuan3D and Stable Fast 3D are never used.
//
// The pixel work stays in the shipped toolkit (one source: the worker runs the same commands); this file runs it with
// `runToolkit`. Tests: tests/egmTools.test.mjs.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { EGM_OFF_TEXT } from '../shared/egm'

export const EGM_TOOL = 'egm'
export const EGM_TOOL_FULL_NAME = `mcp__vibedeck__${EGM_TOOL}`
export const EGM_ACTIONS = ['toolkit', 'add_item', 'make_model'] as const
export type EgmAction = (typeof EGM_ACTIONS)[number]

export const EGM_DESCRIPTION =
  'EGM, the Evani Game Builder (only in a job the customer ticked “EGM — Evani Game Builder” for; refused otherwise). ' +
  'action "toolkit": the EGM guide and the command that runs the EGM toolkit (call it first). ' +
  'action "add_item" with spec (egm/<game>/spec.json) and asset (its id): keeps that asset’s checked cut-out picture as its own item in the customer’s Evani.commons My items (on this computer, never the shared library); once every asset is done, the grid of them all shows in the chat by itself. ' +
  'action "make_model" with spec and asset: the optional 3D step. With no 3D maker on this computer it answers that the asset keeps its block (nobody is asked); with one, it first asks the customer on a card whether their pictures may go to it, then makes the model and answers its file.'

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
export interface ToolkitRun {
  code: number | null
  lines: string[] // the plain lines the command printed
  result: Record<string, any> | null // eslint-disable-line @typescript-eslint/no-explicit-any
}
export interface ThreeDMaker {
  id: string
  name: string
}
export interface KeptItem {
  id: string
  key: string
  name: string
}

export interface EgmDeps {
  on(projectId: string, caller: string): boolean // the calling job has EGM ticked
  projectDir(projectId: string): string | null
  dataDir: string // Evani.App's data folder (its tools/ holds the copies)
  roots: string[] // where resources/ may be: the app's path, the source folder
  runToolkit(egmFile: string, args: string[], cwd: string, signal?: AbortSignal): Promise<ToolkitRun>
  ensureGuide(): string // the Evani.commons guide's copy in the tools folder ('' when it can't be made)
  addItem(input: { name: string; style: string; from: string; prompt: string; projectDir: string }): { item: KeptItem } | { problem: string }
  findItem(name: string): KeptItem | null
  makers(): ThreeDMaker[] // installed, switched-on 3D makers on this computer
  ask(projectId: string, caller: string, q: { maker: ThreeDMaker; title: string; assets: string[] }, signal?: AbortSignal): Promise<'yes' | 'no'>
  makeModel(maker: ThreeDMaker, picture: string, out: string, signal?: AbortSignal): Promise<{ ok: true } | { ok: false; why: string }>
  showGrid(projectId: string, rel: string, title: string, key: string): Promise<{ ok: true } | { ok: false; why: string }>
  now(): number
  log?(line: string): void
}

const SHIPPED = ['resources', 'asset-studio', 'egm']
const COPY = ['tools', 'asset-studio', 'egm']
const SKIP = new Set(['egm-cache', 'target', 'node_modules'])
const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] })
const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true })
const fwd = (p: string) => p.replace(/\\/g, '/')

// Never a model maker under these names (their licences: the owner's brief of 19 Nov 2026).
export const BANNED_MAKER = /hunyuan|stable[\s_-]*fast[\s_-]*3d|\bsf3d\b/i
export const allowedMakers = (makers: readonly ThreeDMaker[]): ThreeDMaker[] => makers.filter((m) => !BANNED_MAKER.test(`${m.id} ${m.name}`))

/** The shipped toolkit folder: the first root that has it, else null. */
export function shippedToolkitDir(roots: readonly string[]): string | null {
  for (const root of roots) {
    if (!root) continue
    const dir = path.join(root, ...SHIPPED)
    if (fs.existsSync(path.join(dir, 'egm.mjs'))) return dir
  }
  return null
}

// The toolkit copied into <data>/tools/asset-studio/egm (each file rewritten only when it differs; the route cache and
// any build folders left alone). Its egm.mjs, or '' when it can't be made.
export function ensureToolkitCopy(dataDir: string, roots: readonly string[]): string {
  const from = shippedToolkitDir(roots)
  if (!from || !dataDir) return ''
  const to = path.join(dataDir, ...COPY)
  const copy = (src: string, dst: string) => {
    for (const e of fs.readdirSync(src, { withFileTypes: true })) {
      if (SKIP.has(e.name)) continue
      const s = path.join(src, e.name)
      const d = path.join(dst, e.name)
      if (e.isDirectory()) copy(s, d)
      else if (e.isFile()) {
        const body = fs.readFileSync(s)
        let same = false
        try {
          same = fs.readFileSync(d).equals(body)
        } catch {
          same = false
        }
        if (!same) {
          fs.mkdirSync(dst, { recursive: true })
          fs.writeFileSync(d, body)
        }
      }
    }
  }
  try {
    copy(from, to)
    return fwd(path.join(to, 'egm.mjs'))
  } catch {
    return ''
  }
}

// ---- Names: an item's name (up to 60 characters) and its art style (Evani.commons' style id) ----

export function itemNameOf(title: string, asset: string, max = 60): string {
  // My items takes no control characters and no < > in a name (shared/commonsMine.ts myItemNameProblem).
  // eslint-disable-next-line no-control-regex
  const clean = (s: string) => String(s ?? '').replace(/[\u0000-\u001f\u007f<>]+/g, ' ').replace(/\s+/g, ' ').trim()
  const t = clean(title)
  const a = clean(asset)
  const full = `EGM · ${t} · ${a}`
  if (full.length <= max) return full
  const room = max - `EGM ·  · ${a}`.length
  if (room >= 6) return `EGM · ${t.slice(0, room - 1).trimEnd()}… · ${a}`
  return `EGM · ${a}`.slice(0, max).trimEnd()
}

export function styleOf(artStyle: string): string {
  const s = String(artStyle ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '')
  return s.length >= 2 ? s : 'egm'
}

// ---- The run's state record (egm/<game>/.run/state.json, the toolkit's egm-state/1) ----
// In a dot folder, as the toolkit keeps it (lib/spec.mjs runDir): the engine's live server rebuilds a game kept in a
// project whenever any other file of the project changes, so nothing EGM writes while the game runs may rebuild it.

type State = { format: string; assets: Record<string, any>; [k: string]: any } // eslint-disable-line @typescript-eslint/no-explicit-any
const RUN_DIR = '.run'
export const runStateFile = (specAbs: string): string => path.join(path.dirname(specAbs), RUN_DIR, 'state.json')
function readState(file: string): State | null {
  // A record from before .run/ (egm/<game>/state.json) is read; the next write puts it in .run/.
  for (const f of [file, path.join(path.dirname(path.dirname(file)), 'state.json')]) {
    try {
      const s = JSON.parse(fs.readFileSync(f, 'utf8'))
      if (s?.format === 'egm-state/1' && s.assets && typeof s.assets === 'object') return s
    } catch {
      // none here
    }
  }
  return null
}
function writeState(file: string, s: State): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`)
  fs.renameSync(tmp, file)
}
function update(file: string, fn: (s: State) => void): void {
  const s = readState(file)
  if (!s) return
  fn(s)
  writeState(file, s)
}

// A spec path inside the project (egm/<game>/spec.json), or why not.
export function specIn(projectDir: string, spec: unknown): { abs: string; rel: string } | string {
  if (typeof spec !== 'string' || !spec.trim() || spec.length > 300) return 'Name the game spec: spec "egm/<game>/spec.json".'
  const abs = path.resolve(projectDir, spec.trim())
  const rel = path.relative(path.resolve(projectDir), abs)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return 'The game spec must be inside this project (egm/<game>/spec.json).'
  if (!/^egm[\\/][a-z0-9][a-z0-9-]{1,39}[\\/]spec\.json$/.test(rel)) return 'The game spec lives at egm/<game>/spec.json in this project.'
  if (!fs.existsSync(abs)) return `There is no game spec at ${fwd(rel)} yet: write it first (the guide's EGM chapter shows how).`
  return { abs, rel: fwd(rel) }
}

const linesOf = (r: ToolkitRun) => r.lines.filter((l) => l.trim()).join('\n')

export function createEgmTools(d: EgmDeps) {
  const toolkitFile = () => ensureToolkitCopy(d.dataDir, d.roots)

  async function kit(projectDir: string, args: string[], signal?: AbortSignal): Promise<ToolkitRun | string> {
    const file = toolkitFile()
    if (!file) return 'The EGM toolkit isn’t in this copy of Evani.App, so nothing was done.'
    try {
      return await d.runToolkit(file, args, projectDir, signal)
    } catch (e) {
      return `The EGM toolkit didn’t run: ${(e as Error).message}`
    }
  }

  function toolkit(): ToolResult {
    const file = toolkitFile()
    if (!file) return fail('The EGM toolkit isn’t in this copy of Evani.App, so it can’t be used here.')
    const guide = d.ensureGuide()
    const game = fwd(path.join(path.dirname(file), 'game'))
    return ok(
      [
        'The EGM toolkit is ready (it ships with Evani.App: nothing here needs an Evani.Dev checkout).',
        guide ? `Guide: read the "Part 4: EGM" chapter of ${guide} before the first stage.` : 'The Evani.commons guide could not be copied; the toolkit still works.',
        `Run it with: node "${file}" <command> … (from the project folder). Each command prints plain lines, then one JSON line.`,
        'Commands: route [--probe <png>], spec <spec>, concept <spec> <stage> <png>, approve <spec> <stage>, check <spec> <asset> <png> [--magenta], verify <spec> <asset>, grid <spec>, manifest <spec> --game <apps/<id>> [--served <dir>], swap <spec> <asset> <glb> --game <apps/<id>> [--served <dir>], side-by-side --out <png> <png>…, status <spec>.',
        `The game template (an Evani.dev game module with one block per slot that swaps in each model while it runs): ${game}.`,
        'Next: run route; then write the spec. Keep each asset with action add_item once its cut-out passes check.'
      ].join('\n')
    )
  }

  // Once every asset is done: the grid, shown once per set (a changed set is shown again).
  async function gridIfDone(projectId: string, projectDir: string, spec: { abs: string; rel: string }, signal?: AbortSignal): Promise<string> {
    const r = await kit(projectDir, ['grid', spec.abs], signal)
    if (typeof r === 'string' || !r.result?.ok || !r.result.done || !r.result.count) return ''
    const stateFile = runStateFile(spec.abs)
    const st = readState(stateFile)
    const sig = String(r.result.signature ?? '')
    if (!st || (st.grid?.signature && st.grid.signature === sig)) return ''
    const shown = await d.showGrid(projectId, String(r.result.file), `${r.result.title}: all ${r.result.of} assets`, `${path.basename(path.dirname(spec.abs))}-${sig}`)
    if (!shown.ok) {
      d.log?.(`[egm] the grid couldn't be shown: ${shown.why}`)
      return `Every asset is done; the grid page is ${r.result.file} (it couldn’t be shown in the chat: ${shown.why}).`
    }
    update(stateFile, (s) => {
      s.grid = { signature: sig, file: r.result!.file, at: d.now() }
    })
    return `Every asset is done: the grid of all ${r.result.of} is now in the chat (don’t show it again).`
  }

  async function addItem(projectId: string, projectDir: string, args: { spec?: unknown; asset?: unknown }, signal?: AbortSignal): Promise<ToolResult> {
    const spec = specIn(projectDir, args.spec)
    if (typeof spec === 'string') return fail(spec)
    if (typeof args.asset !== 'string' || !args.asset) return fail('Name the asset: asset "<its id in the spec>".')
    const v = await kit(projectDir, ['verify', spec.abs, args.asset], signal)
    if (typeof v === 'string') return fail(v)
    if (!v.result?.ok) return fail(`Not kept: ${linesOf(v) || 'its cut-out did not pass.'}`)
    const res = v.result
    const stateFile = runStateFile(spec.abs)
    let item: KeptItem | null = res.commons?.id ? (res.commons as KeptItem) : null
    let again = !!item
    if (!item) {
      const name = itemNameOf(res.title, res.name)
      const from = fwd(path.relative(projectDir, res.absolute))
      const added = d.addItem({ name, style: styleOf(res.art_style), from, prompt: String(res.prompt ?? ''), projectDir })
      if ('problem' in added) {
        const there = /already have an item called/i.test(added.problem) ? d.findItem(name) : null
        if (!there) return fail(`Not kept: ${added.problem}`)
        item = there
        again = true
      } else item = added.item
      const kept = { id: item.id, key: item.key, name: item.name, at: d.now() }
      update(stateFile, (s) => {
        s.assets[args.asset as string] = { ...(s.assets[args.asset as string] ?? {}), commons: kept }
      })
      d.log?.(`[egm] ${res.game}/${args.asset}: kept as My item ${item.id}`)
    }
    const grid = await gridIfDone(projectId, projectDir, spec, signal)
    return ok(
      [
        again
          ? `“${res.name}” is already kept as its own item in Evani.commons My items: “${item.name}”.`
          : `“${res.name}” is now its own item in the customer’s Evani.commons My items: “${item.name}” (on this computer, for every project; not shared). Evani.commons can work on it from there.`,
        grid
      ]
        .filter(Boolean)
        .join('\n')
    )
  }

  async function makeModel(projectId: string, caller: string, projectDir: string, args: { spec?: unknown; asset?: unknown }, signal?: AbortSignal): Promise<ToolResult> {
    const spec = specIn(projectDir, args.spec)
    if (typeof spec === 'string') return fail(spec)
    if (typeof args.asset !== 'string' || !args.asset) return fail('Name the asset: asset "<its id in the spec>".')
    const stateFile = runStateFile(spec.abs)
    const v = await kit(projectDir, ['verify', spec.abs, args.asset], signal)
    if (typeof v === 'string') return fail(v)
    if (!v.result?.ok) return ok(`“${args.asset}” has no checked cut-out, so it keeps its block. Nothing was sent anywhere.`)
    const res = v.result
    const makers = allowedMakers(d.makers())
    if (!makers.length) {
      update(stateFile, (s) => {
        s.threeD = { maker: null, at: d.now() }
      })
      return ok(`No 3D maker is set up on this computer, so “${res.name}” keeps its block in the game. Nobody was asked and no picture was sent. Carry on with the next stage.`)
    }
    const maker = makers[0]
    let answer: 'yes' | 'no' | undefined
    const st = readState(stateFile)
    if (st?.threeD?.maker === maker.id && (st.threeD.answer === 'yes' || st.threeD.answer === 'no')) answer = st.threeD.answer
    if (!answer) {
      const kinds = Object.entries(st?.assets ?? {})
        .filter(([, a]) => a?.cutout)
        .map(([id]) => id)
      answer = await d.ask(projectId, caller, { maker, title: String(res.title), assets: kinds.length ? kinds : [args.asset] }, signal)
      update(stateFile, (s) => {
        s.threeD = { maker: maker.id, answer, at: d.now() }
      })
    }
    if (answer !== 'yes') return ok(`The customer chose to keep the blocks, so “${res.name}” keeps its block and no picture was sent to ${maker.name}.`)
    const rel = `egm/${res.game}/${RUN_DIR}/made/${args.asset}.glb`
    const out = path.join(projectDir, ...rel.split('/'))
    fs.mkdirSync(path.dirname(out), { recursive: true })
    const made = await d.makeModel(maker, res.absolute, out, signal)
    if (!made.ok || !fs.existsSync(out)) return ok(`${maker.name} couldn’t make a model of “${res.name}”${made.ok ? '' : ` (${made.why})`}, so it keeps its block.`)
    update(stateFile, (s) => {
      s.assets[args.asset as string] = { ...(s.assets[args.asset as string] ?? {}), modelFile: rel }
    })
    return ok(`${maker.name} made the model of “${res.name}”: ${rel}. Show it in the chat (show_in_chat), then put it into its slot with the toolkit’s swap command.`)
  }

  async function run(projectId: string, caller: string, args: { action?: unknown; spec?: unknown; asset?: unknown }, signal?: AbortSignal): Promise<ToolResult> {
    if (!d.on(projectId, caller)) return fail(EGM_OFF_TEXT)
    const action = String(args.action ?? '')
    if (!(EGM_ACTIONS as readonly string[]).includes(action)) return fail(`action is one of ${EGM_ACTIONS.join(', ')}.`)
    if (action === 'toolkit') return toolkit()
    const projectDir = d.projectDir(projectId)
    if (!projectDir) return fail('This project has no folder on this computer, so nothing was done.')
    return action === 'add_item' ? addItem(projectId, projectDir, args, signal) : makeModel(projectId, caller, projectDir, args, signal)
  }

  return { run, toolkit }
}
