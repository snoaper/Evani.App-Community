// Evani.commons scenes of your own: the store, without Electron (the rules and words: src/shared/commonsScenes.ts; wired
// in commons.ts and commonsCore.ts; docs/evani-commons.md section 5.23).
//
//   <Evani.App data folder>/commons-global/my-scenes.json      { v: 1, scenes: { <id>: UserScene } }, one list for the PC
//
// It sits beside My items (commonsMineCore.ts) in the folder every project reads, so a scene made in one project is there
// in all of them, as the shared tree is ("In the shared tree, so it can be used in any project"), and still there after a
// restart. Each change is written whole and atomically. A list that is there but can't be read is never written over:
// every change is refused with the reason until it is mended. Nothing here talks to a network or uploads anything.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { atomicRenameSync } from './atomicRenameCore'
import {
  MY_SCENES_DEF_DIR,
  MY_SCENES_FILE,
  MY_SCENES_MAX,
  MY_SCENES_STAY_NOTE,
  MY_STYLES_FILE,
  MY_STYLES_MAX,
  SCENE_PICTURES_PER_MESSAGE,
  SCENE_SOURCE_GROUPS,
  SHA256_RE,
  STYLE_PICTURES_MAX,
  buildOnScene,
  chatProblem,
  evaniSceneBase,
  extendScene,
  freeSceneName,
  isUserSceneKey,
  newScene,
  newStyle,
  pictureExt,
  readPictureUpload,
  readScenesFile,
  readStylesFile,
  renameScene,
  sceneBaseOf,
  sceneDefName,
  sceneNameFrom,
  withChat,
  type MyScenesListResult,
  type SceneBase,
  type SceneBuild,
  type SceneChatWho,
  type MyStylesFile,
  type ScenePicture,
  type ScenePictureType,
  type SceneStyle,
  type ScenesFile,
  type UserScene
} from '../shared/commonsScenes'
import type { SceneAi } from '../shared/commonsSceneModel'

export interface MyScenesDeps {
  dir: string // <Evani.App data folder>/commons-global
  now(): number
  log?(line: string): void
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const plain = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 300)
// A scene of yours that already has this name (any case, spaces tidied), or undefined.
const clashOf = (scenes: Record<string, UserScene>, name: unknown): UserScene | undefined => {
  if (typeof name !== 'string') return undefined
  const want = name.replace(/\s+/g, ' ').trim().toLowerCase()
  return Object.values(scenes).find((s) => s.name.toLowerCase() === want)
}

export function createMyScenes(d: MyScenesDeps) {
  const listFile = path.join(d.dir, MY_SCENES_FILE)

  function read(): { data: ScenesFile; broken?: string } {
    let text: string
    try {
      text = fs.readFileSync(listFile, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { data: { v: 1, scenes: {} } }
      return { data: { v: 1, scenes: {} }, broken: plain(e) }
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (e) {
      return { data: { v: 1, scenes: {} }, broken: `it isn’t valid JSON (${plain(e)})` }
    }
    return readScenesFile(raw)
  }
  function write(data: ScenesFile): void {
    fs.mkdirSync(d.dir, { recursive: true })
    const tmp = `${listFile}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(data, null, 1))
    atomicRenameSync(tmp, listFile)
  }
  const refusedFor = (broken: string, what: string) => ({ problem: `Your scenes list couldn’t be read (${broken}), so nothing was ${what}. Nothing is written over it.` })
  const sorted = (scenes: Record<string, UserScene>): UserScene[] => Object.values(scenes).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.created - b.created)

  function list(): MyScenesListResult {
    const r = read()
    return { scenes: sorted(r.data.scenes), note: MY_SCENES_STAY_NOTE, groups: { ...SCENE_SOURCE_GROUPS }, ...(r.broken ? { broken: `Your scenes list couldn’t be read: ${r.broken}. Nothing is written over it.` } : {}) }
  }
  function get(id: unknown): UserScene | null {
    return typeof id === 'string' ? (read().data.scenes[id] ?? null) : null
  }

  // A new scene of your own (the owner's click on Make scene).
  function add(input: { name: unknown; style: unknown; describe?: unknown; blocks?: unknown }): { scene: UserScene } | { problem: string } {
    const r = read()
    if (r.broken) return refusedFor(r.broken, 'made')
    if (Object.keys(r.data.scenes).length >= MY_SCENES_MAX) return { problem: `You can keep up to ${MY_SCENES_MAX} scenes of your own.` }
    const clash = clashOf(r.data.scenes, input.name)
    if (clash) return { problem: `You already have a scene called “${clash.name}”: open it to add to it, or give this one another name.` }
    const made = newScene(input, d.now(), (id) => Object.hasOwn(r.data.scenes, id))
    if ('problem' in made) return made
    try {
      write({ v: 1, scenes: { ...r.data.scenes, [made.scene.id]: made.scene } })
    } catch (e) {
      return { problem: `Your scene couldn’t be saved: ${plain(e)}` }
    }
    d.log?.(`[commons] made scene ${made.scene.key} (${made.scene.blocks.length} blocks)`)
    return made
  }

  // Adds to a scene of your own: more blocks, a note, new words (the owner's click on Add / Save).
  function extend(id: unknown, input: { blocks?: unknown; note?: unknown; describe?: unknown }): { scene: UserScene; added: string[] } | { problem: string } {
    const r = read()
    if (r.broken) return refusedFor(r.broken, 'changed')
    const scene = typeof id === 'string' ? r.data.scenes[id] : undefined
    if (!scene) return { problem: 'That scene isn’t in your scenes any more.' }
    const next = extendScene(scene, input, d.now())
    if ('problem' in next) return next
    try {
      write({ v: 1, scenes: { ...r.data.scenes, [scene.id]: next.scene } })
    } catch (e) {
      return { problem: `Your scene couldn’t be saved: ${plain(e)}` }
    }
    return next
  }

  // "Build on this scene": a new scene of your own from one of yours ({ id }) or an Evani scene ({ key, name, blocks },
  // as the Tree knows it). The parent is only read: one of your own is written back exactly as it was.
  function buildOn(input: { parent: unknown; name: unknown; style?: unknown }): { scene: UserScene } | { problem: string } {
    const r = read()
    if (r.broken) return refusedFor(r.broken, 'made')
    if (Object.keys(r.data.scenes).length >= MY_SCENES_MAX) return { problem: `You can keep up to ${MY_SCENES_MAX} scenes of your own.` }
    const p = isObj(input.parent) ? input.parent : null
    if (!p) return { problem: 'Pick the scene to build on.' }
    let base: SceneBase
    if (typeof p.id === 'string' || isUserSceneKey(p.key)) {
      const own = typeof p.id === 'string' ? r.data.scenes[p.id] : Object.values(r.data.scenes).find((s) => s.key === p.key)
      if (!own) return { problem: 'That scene isn’t in your scenes any more.' }
      base = sceneBaseOf(own)
    } else {
      if (typeof p.key !== 'string') return { problem: 'Pick the scene to build on.' }
      base = evaniSceneBase(p.key, typeof p.name === 'string' ? p.name : p.key, Array.isArray(p.blocks) ? (p.blocks as string[]) : [], typeof p.style === 'string' ? p.style : undefined)
    }
    const clash = clashOf(r.data.scenes, input.name)
    if (clash) return { problem: `You already have a scene called “${clash.name}”: give the new one another name.` }
    const made = buildOnScene(base, input, d.now(), (id) => Object.hasOwn(r.data.scenes, id))
    if ('problem' in made) return made
    try {
      write({ v: 1, scenes: { ...r.data.scenes, [made.scene.id]: made.scene } })
    } catch (e) {
      return { problem: `Your scene couldn’t be saved: ${plain(e)}` }
    }
    d.log?.(`[commons] built scene ${made.scene.key} on ${base.key}`)
    return made
  }

  // ---- "Build your own scene" (tab 1.5.143): the scene window's writes. Each reads the list, changes one scene and
  // writes the list whole, so nothing else in it moves. A damaged list is never written over. ----
  function change(id: unknown, what: string, fn: (s: UserScene) => { scene: UserScene } | { problem: string }): { scene: UserScene } | { problem: string } {
    const r = read()
    if (r.broken) return refusedFor(r.broken, what)
    const scene = typeof id === 'string' ? r.data.scenes[id] : undefined
    if (!scene) return { problem: 'That scene isn’t in your scenes any more.' }
    const next = fn(scene)
    if ('problem' in next) return next
    try {
      write({ v: 1, scenes: { ...r.data.scenes, [scene.id]: next.scene } })
    } catch (e) {
      return { problem: `Your scene couldn’t be saved: ${plain(e)}` }
    }
    return next
  }
  // A new scene from the owner's first message: named from his words (a free name), saved at once with that message.
  function begin(input: { text: unknown; style: unknown; pictures?: ScenePicture[]; ai?: SceneAi | null }): { scene: UserScene } | { problem: string } {
    const pics = input.pictures ?? []
    const bad = chatProblem(input.text, pics.length)
    if (bad) return { problem: bad }
    const r = read()
    if (r.broken) return refusedFor(r.broken, 'made')
    if (Object.keys(r.data.scenes).length >= MY_SCENES_MAX) return { problem: `You can keep up to ${MY_SCENES_MAX} scenes of your own.` }
    const names = new Set(Object.values(r.data.scenes).map((s) => s.name.toLowerCase()))
    const name = freeSceneName(sceneNameFrom(typeof input.text === 'string' ? input.text : ''), (n) => names.has(n))
    const made = newScene({ name, style: input.style }, d.now(), (id) => Object.hasOwn(r.data.scenes, id))
    if ('problem' in made) return made
    const scene = { ...withChat(made.scene, 'you', typeof input.text === 'string' ? input.text : '', d.now(), pics), ai: input.ai ?? null }
    try {
      write({ v: 1, scenes: { ...r.data.scenes, [scene.id]: scene } })
    } catch (e) {
      return { problem: `Your scene couldn’t be saved: ${plain(e)}` }
    }
    d.log?.(`[commons] began scene ${scene.key}`)
    return { scene }
  }
  function rename(id: unknown, name: unknown): { scene: UserScene } | { problem: string } {
    const r = read()
    const clash = Object.values(r.data.scenes).find((s) => s.id !== id && typeof name === 'string' && s.name.toLowerCase() === name.replace(/\s+/g, ' ').trim().toLowerCase())
    if (clash) return { problem: `You already have a scene called “${clash.name}”: pick another name.` }
    return change(id, 'renamed', (s) => renameScene(s, name, d.now()))
  }
  const say = (id: unknown, who: SceneChatWho, text: string, pictures: ScenePicture[] = []) => change(id, 'changed', (s) => ({ scene: withChat(s, who, text, d.now(), pictures) }))
  // Evani.App's own line, and the scene no longer waits for its helper (it could not start, or ended without an answer).
  const settle = (id: unknown, text: string) => change(id, 'changed', (s) => ({ scene: { ...withChat(s, 'app', text, d.now()), asked: null } }))
  // The helper and the pick it was started on (null: today's default), tab 1.5.150.
  const setHelper = (id: unknown, helper: string | null, helperAi: string | null = null) => change(id, 'changed', (s) => ({ scene: { ...s, helper, helper_ai: helper ? helperAi : null } }))
  // The model and effort the owner picked for the scene's helper (null: today's default); his next message uses it.
  const setAi = (id: unknown, ai: SceneAi | null) => change(id, 'changed', (s) => ({ scene: { ...s, ai } }))
  const setBuild = (id: unknown, build: SceneBuild | null) => change(id, 'changed', (s) => ({ scene: { ...s, build, updated: d.now() } }))
  // The blocks the engine's definition places now (the scene's block list follows the definition).
  const setBlocks = (id: unknown, blocks: string[]) => change(id, 'changed', (s) => ({ scene: { ...s, blocks: blocks.filter((b) => b !== s.key) } }))
  // The scene whose AI helper this is, if any.
  function ofHelper(agentId: string): UserScene | null {
    return Object.values(read().data.scenes).find((s) => s.helper === agentId) ?? null
  }
  // The engine's definition of a scene: <dir>/my-scenes/<id>.scene.json.
  const defFile = (id: string): string => path.join(d.dir, MY_SCENES_DEF_DIR, sceneDefName(id))
  // Which of his pictures is the scene's reference (REPO-44): one it already has.
  const setReference = (id: unknown, sha: unknown) =>
    change(id, 'changed', (s) => (typeof sha === 'string' && s.pictures.some((p) => p.sha256 === sha) ? { scene: { ...s, reference: sha, updated: d.now() } } : { problem: 'That picture isn’t one of this scene’s.' }))

  // ---- Pictures (tab 1.5.146): the owner's, and each build's latest result, kept by SHA-256 on this PC only
  // (<dir>/my-scenes/pictures/<sha256>.<png|jpg|webp>), never sent anywhere. ----
  const picturesDir = path.join(d.dir, MY_SCENES_DEF_DIR, 'pictures')
  const TYPES: ScenePictureType[] = ['image/png', 'image/jpeg', 'image/webp']
  function keepBytes(bytes: Uint8Array, type: ScenePictureType): string {
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
    const file = path.join(picturesDir, `${sha256}.${pictureExt(type)}`)
    if (!fs.existsSync(file)) {
      fs.mkdirSync(picturesDir, { recursive: true })
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
      fs.writeFileSync(tmp, bytes)
      atomicRenameSync(tmp, file)
    }
    return sha256
  }
  // The pictures a message brings (data: URLs from the tab), kept. → their records, or why not (nothing kept then).
  function keepUploads(v: unknown, max = SCENE_PICTURES_PER_MESSAGE): { pictures: ScenePicture[] } | { problem: string } {
    if (v === undefined || v === null) return { pictures: [] }
    if (!Array.isArray(v)) return { problem: 'The pictures come as a list.' }
    if (v.length > max) return { problem: `Up to ${max} pictures at a time.` }
    const read = v.map(readPictureUpload)
    const out: { bytes: Uint8Array; type: ScenePictureType; name: string }[] = []
    for (const r of read) {
      if ('problem' in r) return r
      out.push(r)
    }
    try {
      return { pictures: out.map((u) => ({ sha256: keepBytes(u.bytes, u.type), type: u.type, name: u.name, at: d.now() })) }
    } catch (e) {
      return { problem: `Your picture couldn’t be kept: ${plain(e)}` }
    }
  }
  // A picture file already on this PC (a build's shot), kept as a PNG. → its SHA-256.
  const keepFile = (file: string): string => keepBytes(fs.readFileSync(file), 'image/png')
  function pictureFile(sha: unknown): string | null {
    if (typeof sha !== 'string' || !SHA256_RE.test(sha)) return null
    for (const t of TYPES) {
      const f = path.join(picturesDir, `${sha}.${pictureExt(t)}`)
      if (fs.existsSync(f)) return f
    }
    return null
  }
  function picture(sha: unknown): { dataUrl: string; sha256: string } | { problem: string } {
    const f = pictureFile(sha)
    if (!f) return { problem: 'That picture isn’t on this computer.' }
    const ext = path.extname(f).slice(1)
    const type = ext === 'png' ? 'image/png' : ext === 'jpg' ? 'image/jpeg' : 'image/webp'
    return { dataUrl: `data:${type};base64,${fs.readFileSync(f).toString('base64')}`, sha256: sha as string }
  }

  // ---- His own art styles (tab 1.5.146): <dir>/my-styles.json, one list for the PC, never sent. ----
  const stylesFile = path.join(d.dir, MY_STYLES_FILE)
  function readStyles(): { data: MyStylesFile; broken?: string } {
    let raw: unknown
    try {
      raw = JSON.parse(fs.readFileSync(stylesFile, 'utf8'))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { data: { v: 1, styles: {} } }
      return { data: { v: 1, styles: {} }, broken: plain(e) }
    }
    return readStylesFile(raw)
  }
  const styles = (): SceneStyle[] => Object.values(readStyles().data.styles).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
  const style = (id: unknown): SceneStyle | null => (typeof id === 'string' ? (readStyles().data.styles[id] ?? null) : null)
  function addStyle(input: { name: unknown; look: unknown; pictures?: unknown }): { style: SceneStyle } | { problem: string } {
    const r = readStyles()
    if (r.broken) return { problem: `Your styles list couldn’t be read (${r.broken}), so nothing was made. Nothing is written over it.` }
    if (Object.keys(r.data.styles).length >= MY_STYLES_MAX) return { problem: `You can keep up to ${MY_STYLES_MAX} styles of your own.` }
    const want = typeof input.name === 'string' ? input.name.replace(/\s+/g, ' ').trim().toLowerCase() : ''
    const clash = Object.values(r.data.styles).find((s) => s.name.toLowerCase() === want)
    if (clash) return { problem: `You already have a style called “${clash.name}”.` }
    const made0 = newStyle({ name: input.name, look: input.look }, [], d.now(), (id) => Object.hasOwn(r.data.styles, id))
    if ('problem' in made0) return made0
    const kept = keepUploads(input.pictures, STYLE_PICTURES_MAX)
    if ('problem' in kept) return kept
    const made = { style: { ...made0.style, pictures: kept.pictures } }
    try {
      fs.mkdirSync(d.dir, { recursive: true })
      const tmp = `${stylesFile}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, styles: { ...r.data.styles, [made.style.id]: made.style } }, null, 1))
      atomicRenameSync(tmp, stylesFile)
    } catch (e) {
      return { problem: `Your style couldn’t be saved: ${plain(e)}` }
    }
    d.log?.(`[commons] made style ${made.style.id}`)
    return made
  }

  return { list, get, add, extend, buildOn, begin, rename, say, settle, setHelper, setAi, setBuild, setBlocks, setReference, ofHelper, defFile, keepUploads, keepFile, pictureFile, picture, styles, style, addStyle, file: listFile }
}
export type MyScenes = ReturnType<typeof createMyScenes>
