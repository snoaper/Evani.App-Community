// Evani.commons: a block's own reference picture and prompt, made by Evani.App (24 Nov 2026, columns 69 and 86).
//
// A block Evani.app has nothing of (a first version) can only start once it has a reference picture and a prompt of its
// own (sync.ts lockOf, notice.ts readOwnLock). The old Evani.commons tab made them itself when a column had none
// (as3.js makeAndStoreRef): the column's reference prompt (as1.js refPrompt, refclass.js classPrompt) went to the tab's
// picture path, `evani.images.generate({ prompt, style })` — Evani.App's generate_image on the signed-in ChatGPT
// subscription, with the style's official picture as its first image input (TOOL-38) — and the picture was stored with
// generator and source_model "OpenAI (ChatGPT image)" (as1.js GENERATOR), the unstyled prompt, its SHA-256 and the style
// picture it was made from. The new flow had no such step, so every block not on the website stopped at "no-reference".
//
// This is that step, run from the online check of any run someone started: the owner's Go, Retry or Submit, a tree run's
// block, an orchestrator's Go or Submit on his own words (25 Nov 2026: a tree's block with no reference used to stop and
// wait for a Retry). Never for a column nobody started, never under Hold all (the check waits for the hold before it gets
// here):
//   1. the prompt: the old tab's refPrompt for the block, from the tab's own catalogue (data.js, classes.js), else from
//      the engine checkout's own catalogue (a material row, a planned mix: engineReferencePromptOf);
//   2. the picture: ChatGPT only (generate_image on the signed-in ChatGPT subscription; past its allowance, the account's
//      OpenAI credits within Evani.App's own floor and any daily limit the owner switched on, TOOL-24/TOOL-44; never a paid key). This step only runs for a
//      block Evani.app has nothing of, a new Community item, and Evani.app takes one only with the image generator's
//      untouched PNG and its content credentials (C2PA). So the picture is locked only when it is a PNG whose credentials
//      verify (platform/protocol/c2pa.ts); anything else blocks the column with one plain reason. Until 25 Nov 2026 Google
//      AI Mode came next (TOOL-33's order for a TMS sheet), and its JPEG, which carries no credentials, replaced column
//      84's lock: that fallback is gone. Claude cannot draw a picture from here;
//   3. the lock: picture, prompt.txt and reference.json (who made it, when, both hashes) are written into the block's own
//      folder once, never over a picture already there (the old store never stored over a stored reference).
// The maker recorded is the one that made the picture, as its tool said, never a guess (the website refuses a reference
// with no generator: "The reference needs the generator that made it").
// A lock that was replaced by a picture with no credentials is put back by restoreOwnLock (below), only to the earlier,
// credentialed picture named for it in LOCK_RESTORES, checked byte for byte; the replaced picture is kept beside it.
//
// No Electron here.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { verifyC2paPng } from '../../../platform/protocol/c2pa.ts'
import { referencePromptProblem, PROMPT_MAX, PROMPT_MIN } from '../../../platform/protocol/commons.ts'
import { evaniPromptWord } from '../../../platform/protocol/evaniStyles.ts'
import { BLOCK_RE } from '../../shared/commonsRecords.ts'
import { OWN_PICTURES, OWN_PROMPT, OWN_RECORD, ownFolderOf } from './notice.ts'
import { longKeyOf, nameSlug } from './blockId.ts'
import { PALETTE_TRIES, voxelGuard, type GuardAnswer, type PaletteCheck } from './voxelPalette.ts'

// The makers, in the order they are tried, and what each is recorded as. ChatGPT's name is the old tab's, word for word.
export const MAKERS = {
  chatgpt: { generator: 'OpenAI (ChatGPT image)', source_model: 'OpenAI (ChatGPT image)', words: 'ChatGPT' }
} as const
export type MakerId = keyof typeof MAKERS
export const MAKER_ORDER: readonly MakerId[] = ['chatgpt']
// Is this the image generator's untouched PNG with content credentials that verify? `why`: one plain reason when not.
export type CredentialsCheck = (picture: Buffer) => { ok: true } | { ok: false; why: string }
export const pngCredentials: CredentialsCheck = (picture) => {
  if (!(picture.length > 8 && picture[0] === 0x89 && picture[1] === 0x50 && picture[2] === 0x4e && picture[3] === 0x47)) return { ok: false, why: `it is ${picture.length > 3 && picture[0] === 0xff && picture[1] === 0xd8 ? 'a JPEG' : 'not a PNG'}, which carries no content credentials` }
  const c = verifyC2paPng(picture)
  return c.ok ? { ok: true } : { ok: false, why: `its content credentials do not verify: ${clip(c.reason, 200).replace(/\.$/, '') || 'no reason was given'}` }
}
// Who wrote the record.
export const MADE_BY = 'Evani.App (Evani.commons make reference)'

// ---------------------------------------------------------------------------------------------------------------------
// 1. The prompt: the old tab's refPrompt (as1.js) and classPrompt (refclass.js), for an Official Material or Procedure.
// ---------------------------------------------------------------------------------------------------------------------

type Obj = Record<string, any>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const slug = (s: unknown): string => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
const pretty = (s: unknown): string => {
  const t = String(s ?? '').replace(/_/g, ' ')
  return t.charAt(0).toUpperCase() + t.slice(1)
}
const rcFill = (t: unknown, v: Obj): string => String(t ?? '').replace(/\{(\w+)\}/g, (_, n: string) => (v[n] != null ? String(v[n]) : ''))
const tidy = (s: string): string => s.replace(/\s+/g, ' ').replace(/\.\s*\./g, '.').trim()

// The old tab's tag rule (as1.js STYLE_ALIAS): Photoreal and Realism are one style, kept as "photoreal".
const STYLE_ALIAS: Record<string, string> = { photoreal: 'photoreal', realism: 'photoreal', realistic: 'photoreal', cinematicrealism: 'photoreal', wk24: 'photoreal' }
const styleId = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '')
export const canonStyle = (id: string): string => STYLE_ALIAS[styleId(id)] ?? id
// The style's word in a generated reference prompt, from the one style registry (platform/protocol/evaniStyles.ts): the old
// short name, so these prompts read exactly as the tab's (as1.js stylePromptWord).
export const styleNameOf = (id: string): string => evaniPromptWord(canonStyle(id))

// The tab's catalogue, as main reads it from the tab's own data files (commonsFlow.ts tabData).
export interface PromptCatalogue {
  data: unknown // data.js window.ASDATA: { procedural: [[id, name, "a|b"]], materials: [[id, [[sub, "a|b"]]]] }
  classes: unknown // classes.js window.ASCLASSES
  // blockdata.js window.ASBLOCKS (the Tree's blocks, Evani.Dev's generated list): { nodes: { <key>: { kind, t, c, n } } }.
  // Read when data.js (a snapshot of 2026-11-05) doesn't list the block: the 17 blocks the scene pictures showed (tab
  // 1.5.189, 2026-12-01: cypress trees, ruined arches, wayside shrines, overhead line wires, tree grates, Barnacles…) are
  // only here, so their columns stopped "no reference picture or prompt yet" and waited for the owner (Evani.Dev columns
  // 165, 168, 195, 196, 198, 2 Dec 2026).
  blocks?: unknown
}
// The column the old tab would have had for this block: its type, category, name and style.
export interface OldColumn {
  t: 'Material' | 'Procedure'
  c: string
  n: string
  sub: string | null
  style: string
  catName: string
  asset: string
}

// The old tab's column for a block: a Material whose id the migration would give it, or a Procedure "<category>-<name>".
export function columnOfBlock(block: string, cat: PromptCatalogue): OldColumn | null {
  if (typeof block !== 'string' || !BLOCK_RE.test(block)) return null
  const at = block.lastIndexOf('@')
  const asset = block.slice(0, at)
  const style = canonStyle(block.slice(at + 1))
  const D = isObj(cat.data) ? cat.data : {}
  const sk = (s: unknown): string => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  if (asset.startsWith('material-')) {
    const hit = (m: unknown[], s: unknown[], n: string): OldColumn => ({ t: 'Material', c: m[0] as string, n, sub: s[0] as string, style, catName: pretty(m[0]), asset })
    // Two ids name the same item: the migration's `material-<category>-<group>-<name>` (migrate.ts keysFromCatalogue, the
    // first group that lists the item, as the old tab's subOf found it), and the one the engine gives a material block
    // and a tree's online check finds, `material-<its name as a slug>` (tree.ts nameSlug; 25 Nov 2026, column 96
    // material-bark-pine, which the migration's id never matched: it stopped with "no reference picture or prompt yet").
    // The migration's id wins when both would fit; the engine's takes the first item that has the name.
    let byName: OldColumn | null = null
    for (const m of Array.isArray(D.materials) ? D.materials : []) {
      if (!Array.isArray(m) || typeof m[0] !== 'string' || !Array.isArray(m[1])) continue
      for (const s of m[1]) {
        if (!Array.isArray(s) || typeof s[0] !== 'string' || typeof s[1] !== 'string') continue
        for (const n of s[1].split('|')) {
          if (!n) continue
          const id = `material-${[m[0], s[0], n].map(sk).filter(Boolean).join('-')}`.replace(/-+/g, '-')
          if (id === asset) return hit(m, s, n)
          if (byName === null && sk(n) !== '' && `material-${sk(n)}` === asset) byName = hit(m, s, n)
        }
      }
    }
    return byName ?? treeNodeOf(cat, asset, style, sk)
  }
  for (const p of Array.isArray(D.procedural) ? D.procedural : []) {
    if (!Array.isArray(p) || typeof p[0] !== 'string' || typeof p[2] !== 'string') continue
    for (const n of p[2].split('|')) if (n && `${p[0]}-${slug(n)}` === asset) return { t: 'Procedure', c: p[0], n, sub: null, style, catName: typeof p[1] === 'string' ? p[1] : p[0], asset }
  }
  return treeNodeOf(cat, asset, style, sk)
}
// The Tree's own record of a block data.js doesn't list (PromptCatalogue.blocks): an object under its key
// "<category>-<name>", a material by its name's slug ("material-barnacles"). Its own name and category make the prompt,
// in the same form as data.js's; a block neither lists gets none (nothing is made up).
function treeNodeOf(cat: PromptCatalogue, asset: string, style: string, sk: (s: unknown) => string): OldColumn | null {
  const nodes = isObj(cat.blocks) && isObj(cat.blocks.nodes) ? cat.blocks.nodes : {}
  const D = isObj(cat.data) ? cat.data : {}
  const catName = (c: string): string => {
    for (const p of Array.isArray(D.procedural) ? D.procedural : []) if (Array.isArray(p) && p[0] === c && typeof p[1] === 'string') return p[1]
    return pretty(c)
  }
  const ok = (v: unknown): v is { t: string; c: string; n: string } => isObj(v) && typeof v.c === 'string' && v.c !== '' && typeof v.n === 'string' && v.n.trim() !== ''
  if (asset.startsWith('material-')) {
    for (const v of Object.values(nodes)) if (ok(v) && v.t === 'Material' && `material-${sk(v.n)}` === asset) return { t: 'Material', c: v.c, n: v.n, sub: null, style, catName: pretty(v.c), asset }
    return null
  }
  const v = nodes[asset]
  return ok(v) && v.t === 'Procedure' ? { t: 'Procedure', c: v.c, n: v.n, sub: null, style, catName: catName(v.c), asset } : null
}

// refclass.js classPrompt: the class's prompt for a scene or behaviour asset (or a staged one); null for an object.
function classPrompt(k: OldColumn, what: string, R: Obj | null): string | null {
  if (!R || k.t !== 'Procedure') return null
  const ak = k.asset
  const c: string = (isObj(R.over) && R.over[ak]) || (isObj(R.cat_class) && R.cat_class[k.c]) || 'object'
  const stId = isObj(R.staging_of) ? R.staging_of[ak] : undefined
  const T = stId && isObj(R.staging) ? R.staging[stId] : undefined
  const ownStaged = isObj(R.assets) && isObj(R.assets[ak]) ? R.assets[ak].staged : undefined
  const st = isObj(T) && isObj(ownStaged) ? { T, own: ownStaged as Obj, attribute: k.n.toLowerCase() } : null
  if (c === 'object' && !st) return null
  const C = isObj(R.classes) ? R.classes[c] : undefined
  const sn = styleNameOf(k.style)
  const cat = (isObj(R.categories) && R.categories[k.c]) || {}
  const own = st ? st.own : (isObj(R.assets) && R.assets[ak]) || {}
  const camera = { fov: 60, horizon: 'on the upper third', ...(cat.camera || {}), ...(own.camera || {}) }
  const ts = own.test_scene || ''
  const F = { camera, show: own.show || cat.show || '', time: own.time || cat.time || '', scene: (ts && isObj(R.test_scenes) && R.test_scenes[ts]) || '', cues: own.cues || '' }
  const aim = (isObj(R.scene_aim) && R.scene_aim[ak]) || camera.aim || 'level'
  if (st) {
    const lead = rcFill(k.style === 'photoreal' ? st.T.lead_photoreal : st.T.lead_other, { style: sn })
    const strings: Obj = {}
    for (const f of Object.keys(st.own)) if (typeof st.own[f] === 'string') strings[f] = st.own[f]
    return tidy(rcFill(st.T.template, { ...strings, lead, what, style: sn, show: F.show, fov: camera.fov, horizon: camera.horizon, time: F.time || 'Soft even daylight', attribute: st.attribute, aim: camera.aim || 'level' }))
  }
  if (!isObj(C)) return null
  // A multi-view scene (one picture, one panel per view: refclass.js refViews/refLayout).
  const VP = isObj(R.viewpoints) ? R.viewpoints : {}
  const ownA = (isObj(R.assets) && R.assets[ak]) || {}
  const ids: string[] = Array.isArray(ownA.views) && ownA.views.length > 1 && c === 'scene' ? ownA.views : []
  if (ids.length > 1) {
    const L = { id: ownA.layout, ...((isObj(R.layouts) && R.layouts[ownA.layout]) || {}) } as Obj
    const vf = ownA.view_frame || {}
    const views = ids.map((id) => {
      const V = VP[id] || {}
      const f = vf[id] || {}
      const cam = { ...(V.camera || {}), ...(id === 'player-inside' ? { fov: camera.fov } : {}), ...(f.fov != null ? { fov: f.fov } : {}) }
      const inside = id === 'player-inside'
      const vAim = inside ? aim : 'level'
      const horizon = (inside && isObj(R.scene_horizon) && R.scene_horizon[ak]) || f.horizon || (inside ? camera.horizon : '')
      return { camera: cam, aim: vAim, horizon, show: f.show || (inside ? F.show : ''), panel: V.panel || '' }
    })
    const nm = k.n.toLowerCase().replace(/s$/, '')
    const panel = (v: (typeof views)[number]): string => rcFill(v.panel, { name: nm, fov: v.camera.fov, aim: v.aim, horizon: v.horizon || 'where it falls', show: v.show || `the ${nm} in its place in the world` }).replace(/:\s*$/, '')
    const lead2 = rcFill(k.style === 'photoreal' ? L.lead_photoreal : L.lead_other, { style: sn })
    return tidy(rcFill(L.template, { lead: lead2, what, style: sn, name: nm, left: panel(views[0]), right: panel(views[1] || views[0]), time: String(F.time || 'daylight').replace(/\.$/, '') }))
  }
  const lead = rcFill(k.style === 'photoreal' ? C.lead_photoreal : C.lead_other, { style: sn })
  return tidy(rcFill(C.template, { lead, what, style: sn, show: F.show || 'the asset in its place in the world', fov: camera.fov, horizon: camera.horizon, time: F.time || 'Daylight', scene: F.scene, cues: F.cues, aim }))
}

// as1.js refPrompt for the block's old column (an Official Material or Procedure). null: the tab's catalogue doesn't list
// the block, so no prompt is made up for it.
export function referencePromptOf(block: string, cat: PromptCatalogue): string | null {
  const k = columnOfBlock(block, cat)
  if (k === null) return null
  const what = `${k.n} (${k.catName}${k.t === 'Material' ? (k.sub ? `, ${pretty(k.sub)} material` : ', a material') : ''})`
  const byClass = classPrompt(k, what, isObj(cat.classes) ? cat.classes : null)
  if (byClass) return byClass
  const sn = styleNameOf(k.style)
  const lead = k.style === 'photoreal' ? `Studio photo of ${what}` : `${sn} render of ${what}`
  return `${lead}, whole object in frame, three-quarter view, neutral grey backdrop, soft key light, no text. ${sn} reference for a 3D ${k.t === 'Material' ? 'material' : 'procedural asset'}.`
}

// A block the tab's catalogue does not list, from the engine checkout's own catalogue (24 Nov 2026: pine needles,
// `material-needles-pine`, and the Turf mix, `mix-turf`, columns 97, 87 and 88, stayed blocked "no reference picture or
// prompt yet" because only the tab's catalogue was read, which has neither): a material row of
// catalog/materials/materials.json whose name's slug is the block's (tree.ts nameSlug: how the engine names a material
// block), or a `planned:` mix of catalog/procedural/blocks.json (`mix-<id>`, as the migration names it). Its own name and
// words make the prompt, in the same form as the tab's; a block neither lists gets none (nothing is made up).
export function engineReferencePromptOf(block: string, home: string): string | null {
  if (typeof block !== 'string' || !BLOCK_RE.test(block) || typeof home !== 'string' || home === '') return null
  const at = block.lastIndexOf('@')
  const asset = block.slice(0, at)
  const sn = styleNameOf(canonStyle(block.slice(at + 1)))
  const lead = (what: string): string => (canonStyle(block.slice(at + 1)) === 'photoreal' ? `Studio photo of ${what}` : `${sn} render of ${what}`)
  const readJson = (file: string): unknown => {
    try {
      return JSON.parse(fs.readFileSync(path.join(home, ...file.split('/')), 'utf8'))
    } catch {
      return null
    }
  }
  const words = (s: unknown, max: number): string => clip(s, max).replace(/[.\s]+$/, '')
  if (asset.startsWith('material-')) {
    const mats = readJson('catalog/materials/materials.json')
    for (const r of isObj(mats) && Array.isArray(mats.rows) ? mats.rows : []) {
      // Either of its ids (blockId.ts): the long key a tree names it by now, or the engine's short one.
      if (!isObj(r) || typeof r.name !== 'string' || (`material-${nameSlug(r.name)}` !== asset && longKeyOf(r) !== asset)) continue
      const kind = [r.category, r.subcategory].filter((x) => typeof x === 'string' && x !== '').map((x) => pretty(x).toLowerCase())
      const look = words(r.look_note, 160)
      const what = `${words(r.name, 80)} (${kind.length ? `${pretty(kind.join(', '))} material` : 'a material'}${look ? `: ${look.charAt(0).toLowerCase()}${look.slice(1)}` : ''})`
      return `${lead(what)}, whole object in frame, three-quarter view, neutral grey backdrop, soft key light, no text. ${sn} reference for a 3D material.`
    }
    return null
  }
  if (asset.startsWith('mix-')) {
    const id = asset.slice('mix-'.length)
    const blocks = readJson('catalog/procedural/blocks.json')
    const planned = isObj(blocks) && isObj(blocks.planned) ? blocks.planned : {}
    const key = Object.keys(planned).find((k) => slug(k) === id)
    const m = key === undefined ? null : planned[key]
    if (!isObj(m) || typeof m.name !== 'string' || m.name.trim() === '') return null
    const note = words(m.note, 200)
    const what = `${words(m.name, 80)} (a ground mix${note ? `: ${note.charAt(0).toLowerCase()}${note.slice(1)}` : ''})`
    return `${lead(what)}, a square patch of it seen from a three-quarter view above, neutral grey backdrop, soft key light, no text. ${sn} reference for a 3D ground mix.`
  }
  return null
}

// ---------------------------------------------------------------------------------------------------------------------
// 2 and 3. The picture, and its lock in the block's own folder.
// ---------------------------------------------------------------------------------------------------------------------

// One maker's answer: the picture's path inside the project, or why it made none.
export type MakerAnswer = { ok: true; path: string; style_ref?: { id: string; sha256: string } } | { ok: false; why: string }
export interface MakerDeps {
  // The block's home folder for a project, or null.
  homeDir(project: string): string | null
  // The tab's catalogue (data.js and classes.js), read when a prompt is needed.
  catalogue(): PromptCatalogue
  // The makers. `ownerClick`: the run was started by the owner's own click on Go (TOOL-26: generate_image's first-use
  // card is not asked again). Left out: that maker is not available here.
  chatgpt?(project: string, prompt: string, style: string, ownerClick: boolean): Promise<MakerAnswer>
  // The content-credentials check a picture must pass before it is locked. Left out: pngCredentials (tests stand in).
  credentials?: CredentialsCheck
  // The style's own check of a picture before it is locked (tab 1.5.211: voxelPalette.ts voxelGuard, the Voxel palette).
  // A picture that fails is made again, PALETTE_TRIES pictures at most, then the plain reason; `final`: no remake helps.
  // Left out: voxelGuard (tests stand in).
  guard?: (home: string, block: string, picture: Buffer) => GuardAnswer
  now(): number
  log?(line: string): void
}
// A picture made and checked, not locked (the owner's Make new reference locks it itself: renewReference.ts).
export type PictureAnswer = { ok: true; picture: Buffer; rel: string; maker: MakerId; style_ref?: { id: string; sha256: string }; note?: string; check?: PaletteCheck } | { ok: false; why: string }
// What the online check is told: a picture is on its way (it waits), the making failed for this step (the column is
// blocked with the reason), or null when there is nothing to make here (no home, or no prompt for the block).
export type MakeState = { making: string } | { failed: string } | null
export interface ReferenceMaker {
  // For the online check `stepId` of `block`: starts the making once (per step id: the owner's Retry and Go are new step
  // ids, so they try again; a wait's resume of the same step does not start a second picture).
  forStep(project: string, block: string, stepId: string, ownerClick: boolean): MakeState
  // The block's reference prompt as the catalogue words it now (the tab's, else the engine checkout's), or null.
  promptFor(project: string, block: string): string | null
  // A picture for `prompt`, made, credentialed and checked exactly as a first version's, but not locked: only the owner's
  // Make new reference asks for one (renewReference.ts; always his click, so `ownerClick` is his).
  picture(project: string, block: string, prompt: string, ownerClick: boolean): Promise<PictureAnswer>
  // Resolves when every making started here has ended (tests).
  settled(): Promise<void>
}

const sha256 = (b: Buffer | string): string => crypto.createHash('sha256').update(b).digest('hex')
const clip = (s: unknown, max: number): string => {
  const t = String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}
const extOf = (b: Buffer): 'png' | 'jpg' | 'webp' | null =>
  b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 ? 'png' : b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff ? 'jpg' : b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' ? 'webp' : null

// The record written next to the picture: who made it and what it is, so readOwnLock can name its maker.
export interface OwnRecord {
  v: 1
  generator: string
  source_model: string
  made: string
  made_by: string
  reference: string
  reference_sha256: string
  prompt_sha256: string
  from: string
  style_ref?: { id: string; sha256: string }
  // A Voxel reference: the standard it passed and its measures (voxelPalette.ts, 1.5.211; the safety review's S3).
  palette_check?: PaletteCheck
}

// Why a reference prompt can't be locked, in plain words, or null when it keeps the package's rule (plain text of 40 to 1,500
// characters, platform/protocol/commons.ts referencePromptProblem): 3 Dec 2026, Evani.Dev column 205 ground mist, a stored
// prompt of 1,503 characters had every pack refused after its build and review were spent.
export function promptRuleWords(prompt: unknown): string | null {
  if (referencePromptProblem(typeof prompt === 'string' ? prompt.trim() : prompt) === null) return null
  const n = typeof prompt === 'string' ? prompt.trim().length : 0
  return `its reference prompt is ${n.toLocaleString('en-GB')} characters, and Evani.app takes plain text of ${PROMPT_MIN} to ${PROMPT_MAX.toLocaleString('en-GB')} characters only`
}

// A first version's own prompt (never a certified one) put to the catalogue's current wording, when its stored one breaks the
// package's rule and the new one keeps it (the owner's choice relayed 3 Dec 2026: "For a prompt that isn't certified yet,
// Evani.App may take the catalogue's new wording by itself"). prompt.txt is written anew and the record names its new hash;
// the picture is kept as it is. The earlier words stay beside it (prompt.before-<time>.txt). Nothing else is touched.
export function rewordOwnPrompt(dir: string, prompt: string, at: string): { ok: true } | { ok: false; why: string } {
  const words = prompt.trim()
  const rule = promptRuleWords(words)
  if (rule !== null) return { ok: false, why: `the catalogue’s wording can’t be taken either: ${rule}` }
  try {
    const was = path.join(dir, OWN_PROMPT)
    if (fs.existsSync(was)) fs.copyFileSync(was, path.join(dir, `prompt.before-${at.replace(/[^0-9]/g, '').slice(0, 14)}.txt`))
    const write = (file: string, body: string): void => {
      const tmp = path.join(dir, `.${file}.${process.pid}.tmp`)
      fs.writeFileSync(tmp, body)
      fs.renameSync(tmp, path.join(dir, file))
    }
    const recordPath = path.join(dir, OWN_RECORD)
    let record: Record<string, unknown> | null = null
    try {
      const r = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as unknown
      record = isObj(r) ? r : null
    } catch {
      record = null
    }
    write(OWN_PROMPT, `${words}\n`)
    if (record !== null) write(OWN_RECORD, `${JSON.stringify({ ...record, prompt_sha256: sha256(Buffer.from(words, 'utf8')), prompt_reworded: at }, null, 2)}\n`)
    return { ok: true }
  } catch (error) {
    return { ok: false, why: `the new wording could not be saved in the block’s folder (${clip((error as Error)?.message, 160)})` }
  }
}

// A picture already in the block's own folder (any of the names readOwnLock reads), or null.
function pictureThere(dir: string): string | null {
  for (const name of OWN_PICTURES) if (fs.existsSync(path.join(dir, name))) return name
  return null
}

// Writes the picture, prompt and record into the block's own folder: once, never over a picture already there.
// `maker`: one of MAKERS, or (5.77) an own item's maker as its record says, with who locked it (My items' Create draft).
export type LockMaker = MakerId | { generator: string; source_model: string; made_by: string }
export function lockOwnReference(homeDir: string, block: string, picture: Buffer, prompt: string, maker: LockMaker, from: string, made: string, styleRef?: { id: string; sha256: string }, paletteCheck?: PaletteCheck): { ok: true; record: OwnRecord } | { ok: false; why: string } {
  // The package's prompt rule first (Next step 651c8991): a prompt Evani.app would refuse in every pack is never locked.
  const rule = promptRuleWords(prompt)
  if (rule !== null) return { ok: false, why: rule }
  const ext = extOf(picture)
  if (ext === null) return { ok: false, why: 'what came back is not a PNG, JPEG or WebP picture' }
  const dir = ownFolderOf(homeDir, block)
  const there = pictureThere(dir)
  if (there !== null) return { ok: false, why: `the block already has its own reference picture (${there}), which is never replaced here` }
  const name = `reference.${ext}`
  const record: OwnRecord = {
    v: 1,
    generator: typeof maker === 'string' ? MAKERS[maker].generator : clip(maker.generator, 120),
    source_model: typeof maker === 'string' ? MAKERS[maker].source_model : clip(maker.source_model, 120),
    made,
    made_by: typeof maker === 'string' ? MADE_BY : clip(maker.made_by, 120),
    reference: name,
    reference_sha256: sha256(picture),
    prompt_sha256: sha256(Buffer.from(prompt, 'utf8')),
    from: clip(from, 300),
    ...(styleRef ? { style_ref: { id: clip(styleRef.id, 40), sha256: clip(styleRef.sha256, 64) } } : {}),
    ...(paletteCheck ? { palette_check: paletteCheck } : {})
  }
  const write = (file: string, body: Buffer | string): void => {
    const tmp = path.join(dir, `.${file}.${process.pid}.tmp`)
    fs.writeFileSync(tmp, body)
    fs.renameSync(tmp, path.join(dir, file))
  }
  try {
    fs.mkdirSync(dir, { recursive: true })
    // The prompt and the record first, the picture last: readOwnLock needs the picture, so a half-written lock reads as none.
    write(OWN_PROMPT, `${prompt}\n`)
    write(OWN_RECORD, `${JSON.stringify(record, null, 2)}\n`)
    write(name, picture)
  } catch (error) {
    return { ok: false, why: `it could not be saved in the block’s folder (${clip((error as Error)?.message, 160)})` }
  }
  return { ok: true, record }
}

export function openReferenceMaker(deps: MakerDeps): ReferenceMaker {
  // Per block: the step it is being made for, and how that ended.
  const jobs = new Map<string, { step: string; state: 'making' | 'failed' | 'done'; words: string; run: Promise<void> }>()
  const log = (line: string): void => deps.log?.(`[commons make reference] ${line}`)

  // One picture from each maker in turn, credentialed, then the style's own check (the Voxel palette, 1.5.211): a picture
  // that fails it is made again, PALETTE_TRIES pictures at most in all, then its plain reason. Nothing is locked here.
  async function pictureIn(project: string, block: string, home: string, prompt: string, ownerClick: boolean): Promise<PictureAnswer> {
    const style = canonStyle(block.slice(block.lastIndexOf('@') + 1))
    const tried: string[] = []
    const guard = deps.guard ?? voxelGuard
    for (const id of MAKER_ORDER) {
      const fn = deps.chatgpt?.bind(null, project, prompt, style, ownerClick)
      if (!fn) {
        tried.push(`${MAKERS[id].words} is not available here`)
        continue
      }
      let drift: string | null = null
      for (let n = 1; n <= PALETTE_TRIES; n++) {
        let a: MakerAnswer
        try {
          a = await fn()
        } catch (error) {
          a = { ok: false, why: clip((error as Error)?.message, 200) || 'it failed' }
        }
        if (!a.ok) {
          tried.push(`${MAKERS[id].words} made none (${clip(a.why, 200).replace(/\.$/, '')})`)
          log(`${block}: ${MAKERS[id].words} made no picture: ${clip(a.why, 300)}`)
          break
        }
        const rel = a.path.replace(/\\/g, '/')
        const full = path.resolve(home, rel)
        if (path.relative(home, full).startsWith('..') || path.isAbsolute(path.relative(home, full))) {
          tried.push(`${MAKERS[id].words}’s picture is outside the project`)
          break
        }
        let picture: Buffer
        try {
          picture = fs.readFileSync(full)
        } catch {
          tried.push(`${MAKERS[id].words}’s picture could not be read`)
          break
        }
        // A new Community item's reference is the image generator's untouched PNG with its content credentials, or nothing:
        // a picture without them is never locked (it could never go to Evani.app, column 84, 25 Nov 2026).
        const cred = (deps.credentials ?? pngCredentials)(picture)
        if (!cred.ok) {
          tried.push(`${MAKERS[id].words}’s picture is not locked: a new Community item needs the image generator’s untouched PNG with its content credentials, and ${clip(cred.why, 200).replace(/\.$/, '')}`)
          log(`${block}: ${MAKERS[id].words}’s picture (${rel}) is not locked: ${clip(cred.why, 300)}`)
          break
        }
        let g: GuardAnswer
        try {
          g = guard(home, block, picture)
        } catch (error) {
          g = { ok: false, why: `its style check failed (${clip((error as Error)?.message, 160)})`, final: true }
        }
        if (g.ok) return { ok: true, picture, rel, maker: id, ...(a.style_ref ? { style_ref: a.style_ref } : {}), ...(g.note ? { note: g.note } : {}), ...(g.check ? { check: g.check } : {}) }
        log(`${block}: ${MAKERS[id].words}’s picture ${n} of ${PALETTE_TRIES} (${rel}) is not locked: ${clip(g.why, 300)}`)
        if (g.final) {
          drift = `${MAKERS[id].words}’s picture is not locked: ${clip(g.why, 240).replace(/\.$/, '')}`
          break
        }
        drift = `${MAKERS[id].words}’s pictures kept drifting from the ${styleNameOf(style)} style after ${n} tr${n === 1 ? 'y' : 'ies'}: the last one ${clip(g.why, 240).replace(/\.$/, '')}`
      }
      if (drift !== null) tried.push(drift)
    }
    return { ok: false, why: tried.join('; ') || 'no picture maker is available' }
  }

  async function make(project: string, block: string, home: string, prompt: string, ownerClick: boolean): Promise<{ ok: true } | { ok: false; why: string }> {
    const p = await pictureIn(project, block, home, prompt, ownerClick)
    if (!p.ok) return p
    const locked = lockOwnReference(home, block, p.picture, prompt, p.maker, p.rel, new Date(deps.now()).toISOString(), p.style_ref, p.check)
    if (!locked.ok) return { ok: false, why: locked.why }
    log(`${block}: reference made by ${locked.record.generator} (${p.rel}), locked as ${locked.record.reference_sha256.slice(0, 12)}${p.note ? `; ${p.note}` : ''}`)
    return { ok: true }
  }

  // The prompt the catalogue gives the block now: the tab's, else the engine checkout's own (a material row, a planned mix).
  function promptIn(home: string, block: string): string | null {
    let prompt: string | null = null
    try {
      prompt = referencePromptOf(block, deps.catalogue())
    } catch {
      prompt = null
    }
    return prompt ?? engineReferencePromptOf(block, home)
  }

  function forStep(project: string, block: string, stepId: string, ownerClick: boolean): MakeState {
    if (typeof block !== 'string' || !BLOCK_RE.test(block) || typeof stepId !== 'string' || stepId === '') return null
    const was = jobs.get(block)
    if (was && was.state === 'making') return { making: was.words }
    if (was && was.step === stepId && was.state === 'failed') return { failed: was.words }
    const home = deps.homeDir(project)
    if (!home) return null
    if (pictureThere(ownFolderOf(home, block)) !== null) return null // one is there already: readOwnLock decides on it
    const prompt = promptIn(home, block)
    if (prompt === null) return null
    // A prompt Evani.app would refuse in every pack makes no picture and is never locked (Next step 651c8991): the column
    // stops once with that one reason, before anything is built or spent on it.
    const rule = promptRuleWords(prompt)
    if (rule !== null) {
      const words = clip(`The reference picture is not made: ${rule}. The block’s catalogue wording needs shortening first`, 360)
      jobs.set(block, { step: stepId, state: 'failed', words, run: Promise.resolve() })
      log(`${block}: no reference made: ${rule}`)
      return { failed: words }
    }
    const words = 'Evani.App is making this block’s reference picture with ChatGPT, the way the old tab did; the column starts once it is saved'
    const job = { step: stepId, state: 'making' as 'making' | 'failed' | 'done', words, run: Promise.resolve() }
    job.run = make(project, block, home, prompt, ownerClick)
      .catch((error): { ok: false; why: string } => ({ ok: false, why: clip((error as Error)?.message, 200) || 'it failed' }))
      .then((r) => {
        if (r.ok) {
          job.state = 'done'
          job.words = ''
        } else {
          job.state = 'failed'
          job.words = clip(`The reference picture could not be made: ${r.why}`, 360)
        }
      })
    jobs.set(block, job)
    log(`${block}: making its reference picture for ${stepId}`)
    return { making: words }
  }

  return {
    forStep,
    promptFor: (project, block) => {
      const home = typeof block === 'string' && BLOCK_RE.test(block) ? deps.homeDir(project) : null
      return home ? promptIn(home, block) : null
    },
    picture: async (project, block, prompt, ownerClick) => {
      if (typeof block !== 'string' || !BLOCK_RE.test(block)) return { ok: false, why: 'that is not a block' }
      const home = deps.homeDir(project)
      if (!home) return { ok: false, why: 'the blocks’ home folder isn’t known here' }
      const rule = promptRuleWords(prompt)
      if (rule !== null) return { ok: false, why: rule }
      return pictureIn(project, block, home, prompt, ownerClick)
    },
    settled: async () => {
      await Promise.all([...jobs.values()].map((j) => j.run))
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// 4. A lock put back (25 Nov 2026, column 84 Clouds · Voxel).
// ---------------------------------------------------------------------------------------------------------------------
// Column 84's own lock was ChatGPT's PNG of 22 Nov (the old tab's lock, with OpenAI's content credentials). On 24 Nov the
// make step replaced it with a Google AI Mode JPEG, which has none, so its first version can never go to Evani.app.
// Evani.App's orchestrator decided (25 Nov 2026) to put the credentialed PNG back as the lock: it was the original lock,
// and it was made from the item's own prompt. A restore here is only ever:
//   - for a block whose lock is exactly the picture it names as replaced (by SHA-256): anything else is left alone;
//   - to a picture inside the project that is byte for byte the one it names, a PNG whose content credentials verify;
//   - with the replaced picture and its record kept in the block's folder under `replaced/<its sha, 12>/`, never deleted
//     (it also stays where it was made, and in Evani.App's store, where the rounds scored against it name it);
//   - with prompt.txt unchanged (the item's prompt), and a record naming the maker the credentials name.
// The round scored against the replaced picture is then not trusted for the lock (commonsQuality.ts trustedWhy: "scored
// against another reference picture"), so the owner's Submit has it scored again by a fresh trusted reviewer against the
// restored one, with no rebuild (index.ts checkFor, commonsMachine.ts submitChecked `rescore`).
export interface LockRestore {
  block: string
  // The earlier, credentialed picture, inside the project, and its SHA-256.
  picture: string
  sha256: string
  // The SHA-256 of the lock it replaces (only that lock is ever replaced).
  replaces: string
  maker: MakerId
  why: string
}
export const LOCK_RESTORES: readonly LockRestore[] = [
  {
    block: 'sky-volumetric-looking-clouds@voxel',
    picture: 'generated-images/2026-11-22_0253_voxel-render-volumetric-looking-clouds-sky.png',
    sha256: '6d66d1a4f34c9dfa55ada558d900f6d870d46f6948b1563566d3a320b539f22f',
    replaces: '2dbdac469d0f9582f5f90e54a6f5beefad883d05bbe76e3a0a44ab3f11adda50',
    maker: 'chatgpt',
    why: 'the Google AI Mode JPEG that replaced it on 24 Nov carries no content credentials, so a first version could never go to Evani.app; this ChatGPT PNG of 22 Nov was the original lock, made from the item’s own prompt, and its credentials verify'
  }
]
// Where a replaced picture and its record are kept, inside the block's own folder.
export const REPLACED_FOLDER = 'replaced'
export const RESTORED_BY = 'Evani.App (Evani.commons lock restore)'
export type LockRestored =
  | { done: { block: string; from: string; to: string; backup: string; why: string } }
  | { skipped: string }
  | { refused: string }

// The picture readOwnLock would read now (the first of OWN_PICTURES there), with its name.
function lockThere(dir: string): { name: string; bytes: Buffer } | null {
  for (const name of OWN_PICTURES) {
    try {
      return { name, bytes: fs.readFileSync(path.join(dir, name)) }
    } catch {
      continue
    }
  }
  return null
}

export function restoreOwnLock(homeDir: string, r: LockRestore, at: string, credentials: CredentialsCheck = pngCredentials): LockRestored {
  if (typeof homeDir !== 'string' || homeDir === '' || !BLOCK_RE.test(r.block) || !/^[0-9a-f]{64}$/.test(r.sha256) || !/^[0-9a-f]{64}$/.test(r.replaces)) return { skipped: 'not a restore that can be read' }
  const dir = ownFolderOf(homeDir, r.block)
  const now = lockThere(dir)
  if (now === null) return { skipped: `${r.block} has no lock of its own here` }
  const nowSha = sha256(now.bytes)
  if (nowSha === r.sha256) {
    // Put back already: a replaced picture still beside it (a restore cut short) leaves the lock's place.
    tidyReplaced(dir, r)
    return { skipped: `${r.block}’s lock is the restored picture already` }
  }
  if (nowSha !== r.replaces) return { skipped: `${r.block}’s lock (${nowSha.slice(0, 12)}…) is not the picture this restore replaces, so it is left alone` }
  const full = path.resolve(homeDir, r.picture)
  const rel = path.relative(homeDir, full)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return { refused: 'the earlier picture is outside the project' }
  let picture: Buffer
  try {
    picture = fs.readFileSync(full)
  } catch {
    return { refused: `the earlier picture (${r.picture}) is not there` }
  }
  if (sha256(picture) !== r.sha256) return { refused: `the earlier picture (${r.picture}) is not the one named (${r.sha256.slice(0, 12)}…)` }
  const cred = credentials(picture)
  if (!cred.ok) return { refused: `the earlier picture is not put back: ${clip(cred.why, 200)}` }
  let prompt: string
  try {
    prompt = fs.readFileSync(path.join(dir, OWN_PROMPT), 'utf8').trim()
  } catch {
    prompt = ''
  }
  if (prompt === '') return { refused: `${r.block} has no prompt of its own, so no lock is put back` }
  const backupRel = `${REPLACED_FOLDER}/${nowSha.slice(0, 12)}`
  const backup = path.join(dir, ...backupRel.split('/'))
  // When the picture was made: as its credentials say, else as its file says.
  let made = at
  try {
    const c = verifyC2paPng(picture)
    made = c.ok && typeof c.created === 'string' && !Number.isNaN(Date.parse(c.created)) ? new Date(Date.parse(c.created)).toISOString() : fs.statSync(full).mtime.toISOString()
  } catch {
    made = at
  }
  const record = {
    v: 1,
    generator: MAKERS[r.maker].generator,
    source_model: MAKERS[r.maker].source_model,
    made,
    made_by: RESTORED_BY,
    reference: 'reference.png',
    reference_sha256: r.sha256,
    prompt_sha256: sha256(Buffer.from(prompt, 'utf8')),
    from: clip(r.picture, 300),
    restored: { at, replaced_sha256: nowSha, backup: backupRel, why: clip(r.why, 400) }
  }
  const write = (file: string, body: Buffer | string): void => {
    const tmp = path.join(dir, `.${file}.${process.pid}.tmp`)
    fs.writeFileSync(tmp, body)
    fs.renameSync(tmp, path.join(dir, file))
  }
  try {
    // 1. The replaced picture and its record, copied into the backup and checked, before anything changes.
    fs.mkdirSync(backup, { recursive: true })
    if (fs.existsSync(path.join(dir, OWN_RECORD))) fs.copyFileSync(path.join(dir, OWN_RECORD), path.join(backup, OWN_RECORD))
    fs.copyFileSync(path.join(dir, now.name), path.join(backup, now.name))
    if (sha256(fs.readFileSync(path.join(backup, now.name))) !== nowSha) return { refused: 'the replaced picture could not be kept as a backup, so nothing was changed' }
    // 2. The new record, then the picture: reference.png is the first name readOwnLock reads.
    write(OWN_RECORD, `${JSON.stringify(record, null, 2)}\n`)
    write('reference.png', picture)
  } catch (error) {
    return { refused: `the lock could not be put back (${clip((error as Error)?.message, 160)})` }
  }
  // 3. The replaced picture leaves the lock's place (its checked copy is in the backup).
  tidyReplaced(dir, r)
  return { done: { block: r.block, from: nowSha, to: r.sha256, backup: backupRel, why: r.why } }
}

// A replaced picture still in the lock's place whose checked copy is in its backup leaves the lock's place.
function tidyReplaced(dir: string, r: LockRestore): void {
  for (const name of OWN_PICTURES) {
    if (name === 'reference.png') continue
    const at = path.join(dir, name)
    try {
      if (!fs.existsSync(at) || sha256(fs.readFileSync(at)) !== r.replaces) continue
      const kept = path.join(dir, REPLACED_FOLDER, r.replaces.slice(0, 12), name)
      if (!fs.existsSync(kept) || sha256(fs.readFileSync(kept)) !== r.replaces) continue
      fs.unlinkSync(at)
    } catch {
      continue
    }
  }
}
