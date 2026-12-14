// Evani.commons "Build your own scene" (tab 1.5.143, wired to the engine's real answers in 1.5.146): the scene window's
// desk, without Electron (wired in commonsSceneWiring.ts; the rules and words: src/shared/commonsScenes.ts; the engine's
// side: Evani.Dev `cargo xtask commons scene …`, its docs/SCENES.md "Community scenes" and ENGINE_NOTES E-13;
// docs/evani-commons.md 5.24 and 5.25).
//
//   chat({ id?, text, style?, pictures?, ai? })  the owner's message (his click on Send), with his pictures (attached, pasted or
//                                dropped; kept on this PC by SHA-256, never sent). The first one makes the scene (named
//                                from his words, saved at once) and its definition (`scene new --style`); then the
//                                scene's AI helper is started with it, or woken with each follow-up, and given the
//                                pictures' files to look at. → { scene }
//   edit({ id, op })             his click on a placed block's Remove: `scene edit` changes the definition in place and
//                                the 3D view is composed again (the engine rewrites only the page when it can). → { scene }
//   rename({ id, name })         his click on Rename (the definition's name follows). → { scene }
//   open({ id })                 the scene and its 3D view's address, when it has a build (a read). → { scene, view }
//   show({ id })                 his click on Build again: the 3D view is built again now. → { scene }
//   picture({ sha256 })          one of the scenes' kept pictures (a read). → { dataUrl, sha256 }
//   styles()                     the art styles a scene can take: the engine's `scene styles` when it answers, and his
//                                own (a read). → { styles, custom, from }
//   styleAdd({ name, look, pictures? })  his click on Add style: a style of his own, kept on this PC. → { style }
//   models({ id? })              the Model and Effort lists' choices (a column's: the helper types and OpenAI models switched
//                                on in Settings), today's default, the scene's own pick and why it can't run now (a read).
//   model({ id, ai })            his change of the lists on an open scene (a click): kept on it; his next message uses it.
//                                (tab 1.5.150: chat takes `ai` too; a pick that can't run is said, never swapped.)
//   reply(caller, args)          the helper's answer (the tab action scene_reply), taken only from that scene's own helper:
//                                its words go in the chat, then the definition is checked (`scene check`), what it needs
//                                read (`scene needs`, leaves first), the 3D view built (`scene compose`) and its picture
//                                taken (REPO-44's latest result), in the background; the tab hears { type: "scene" }.
//   helperEnded(agentId)         a helper's turn ended without its answer: the scene stops waiting and says so.
//   work(caller, args)           the helper's scene commands (the tab action scene_cmd, 28 Nov 2026), taken only from that
//                                scene's own helper and only for its own scene: read the scene, the blocks and his own
//                                items, copies of his pictures, an edit, a check, a build now. Evani.App does the file work
//                                here: the scene's files sit in its private data folder (commons-global), which the
//                                data-folder guard rightly keeps every agent out of, so the brief names no path in it.
//
// Every engine command carries --own (the owner's My items as { key, name, style }), so a scene that uses one of his
// own items is checked against it, never refused as unknown and never drawn as a stand-in: a block with nothing to draw
// is listed as missing, as the engine says. The one thing it starts by itself: a part with no block at all becomes the
// owner's own item (startOwn; his rule of 28 Nov 2026), once. What it never does: start a helper other than the scene's
// own on his message, a column, a tree run or a round by itself, certify, upload or publish. The engine's
// commands run in the engine checkout, one at a time (engine.ts), hidden and below normal priority.

import fs from 'node:fs'
import path from 'node:path'
import {
  AGENT_ID_RE,
  BLOCK_RE,
  SCENE_ID_RE,
  SCENE_TIMES,
  blocksOfDefinition,
  buildFailedWords,
  buildWords,
  emptyWords,
  styleLimitWords,
  chatProblem,
  composeOf,
  isCustomStyle,
  lightOfCheck,
  missingOfNeeds,
  noVersionOfNeeds,
  partsOfCheck,
  problemWords,
  blocksForHelper,
  askedBlockFor,
  askedPlacement,
  SCENE_ASKED_BLOCKS,
  readSceneCmd,
  readSceneReply,
  sceneBuildOf,
  scenePartsWords,
  sceneHelperBrief,
  sceneWakeText,
  stylesOfEngine,
  SCENE_CMD_ACTION,
  type SceneBuild,
  type SceneMissing,
  type ScenePicture,
  type SceneStyle,
  type UserScene
} from '../shared/commonsScenes'
import { cantRunWords, isScenePick, sceneChoiceFor, sceneDefaultChoice, sceneModelChoices, type SceneAi, type SceneModelChoice } from '../shared/commonsSceneModel'
import type { Engine, EngineAnswer } from './commons/engine'
import type { MyScenes } from './commonsScenesCore'

export interface SceneDeskDeps {
  scenes: MyScenes
  // The engine checkout (the blocks' home) and its command runner, or null when this PC has none.
  engineDir(): string | null
  engine(dir: string): Engine
  // Where a scene's 3D view is built (outside every project): <…>/commons-scene-builds/<id>.
  buildDir(id: string): string
  // The owner's My items, as the engine's --own takes them ({ key, name, style }).
  ownItems(): { key: string; name: string; style: string }[]
  // A picture of the built page (the latest result, REPO-44): a PNG file in `outDir`, or why not. Hidden and muted.
  shoot(dir: string, site: string, outDir: string): Promise<{ ok: true; file: string } | { ok: false; words: string }>
  runLow(): string
  tabId: string
  // The helper host (the Evani.commons tab's own, tabAbilitiesCore.ts): a start in this project, a wake of its helper.
  start(projectId: string, spec: { title: string; brief: string; topic: string; model: SceneModelChoice }): Promise<{ ok: true; agentId: string } | { ok: false; words: string }>
  // The accounts ability's answer for this project ({ accounts, workers }: the helper types and OpenAI models switched on
  // in Settings), the list a column's model picker is built from (tab 1.5.150).
  accounts(projectId: string): Promise<unknown>
  // Why the chosen model can't run right now (its weekly allowance used up everywhere, signed out), or null.
  modelProblem(choice: SceneModelChoice, accounts: unknown): string | null
  wake(projectId: string, agentId: string, text: string): Promise<{ ok: true } | { ok: false; words: string }>
  // The built page, served by Evani.App's own capability server (a secret address the tab may frame). → its address.
  serve(index: string): Promise<string>
  emit(projectId: string, event: Record<string, unknown>): void
  now(): number
  log?(line: string): void
  // A part of the scene with no block at all, made by itself as the owner's own item (the owner, 28 Nov 2026: "Make it
  // straight away as part of building the scene"): the same My items add as his "Add as your own item" (its checks, an
  // own item on this PC, never shared), with the scene's own reference picture. Left out: nothing is started by itself.
  addOwnItem?(projectId: string, input: { name: string; style: string; picture: string }): Promise<{ ok: true; item: { key: string; name: string } } | { ok: false; words: string }>
}
type Answer<T> = { problem: string } | T

const plain = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 300)
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const refusalWords = (a: EngineAnswer): string => ('refused' in a ? a.refused.words : 'wait' in a ? a.wait.words : '')
// What starting a missing part as his own item can and can't do today (28 Nov 2026), said once in the scene's chat.
export const OWN_START_LIMIT =
  'It stays out of the 3D view for now: own items can’t be built in the Workshop or drawn in a scene yet. Nothing stands in for it, and no AI helper was started.'
const NO_ENGINE = 'Your scene is saved. Building it needs the Evani.Dev engine on this computer (a project whose folder holds the blocks’ code), so its AI helper can’t start here yet.'
// An engine from before the one-step `scene new --style custom-<id>`: it answers unknown-style, or doesn't know the
// --custom-style flag. Anything else (a bad name, a full disk) is a real refusal and is said as it is.
function olderEngineRefusal(a: EngineAnswer): boolean {
  if (a.ok || !('refused' in a)) return false
  const r = a.refused
  if (r.code === 'unknown-style') return true
  let problems = ''
  try {
    problems = JSON.stringify(r.problems ?? [])
  } catch {
    problems = ''
  }
  return problems.includes('unknown-style') || /unknown-style|--custom-style|custom_style/.test(r.words)
}
// The page a build made before 1.5.146 recorded none: the engine's own place for it.
const DEFAULT_PAGE = 'site/index.html'

export function createSceneDesk(d: SceneDeskDeps) {
  // The project each scene was last talked to from (its events go to that project's tab too).
  const where = new Map<string, Set<string>>()
  const seen = (id: string, projectId: string): void => {
    const s = where.get(id) ?? new Set<string>()
    s.add(projectId)
    where.set(id, s)
  }
  const changed = (id: string): void => {
    for (const p of where.get(id) ?? []) d.emit(p, { type: 'scene', id })
  }
  const building = new Set<string>()
  // A build asked for while one runs: it runs again once that one ends (so the newest change is always shown).
  const again = new Set<string>()
  // Work going on in the background (a helper starting, a build): the owner's click is answered at once.
  const jobs = new Set<Promise<unknown>>()
  const track = (p: Promise<unknown>): void => {
    const j = p.catch((e) => d.log?.(`[commons] scene work failed: ${plain(e)}`)).finally(() => jobs.delete(j))
    jobs.add(j)
  }
  const idle = async (): Promise<void> => {
    while (jobs.size) await Promise.all([...jobs])
  }
  // Pictures (the owner's and the latest result's) are taken one at a time: each is a hidden browser on the graphics card.
  let shots: Promise<unknown> = Promise.resolve()

  // The owner's own items for the engine (--own), written fresh beside the definitions before each use.
  function ownArgs(): string[] {
    const file = path.join(path.dirname(d.scenes.defFile('x')), 'own-items.json')
    let items: { key: string; name: string; style: string }[] = []
    try {
      items = d.ownItems().filter((o) => BLOCK_RE.test(o.key))
    } catch (e) {
      d.log?.(`[commons] scenes: My items couldn’t be read for the engine (${plain(e)})`)
    }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(items, null, 1))
    return ['--own', file]
  }
  // Copies of his pictures the helper may look at (the scene's or its style's), in the engine project's own .evani folder
  // (gitignored there, as the rounds' pictures are): <engine>/.evani/commons/scenes/<id>/pictures/<sha256>.<ext>. The
  // kept originals stay in the data folder; a helper is never given a path into it.
  function copiesOf(dir: string, id: string, pics: readonly ScenePicture[]): string[] {
    const out = path.join(dir, '.evani', 'commons', 'scenes', id, 'pictures')
    return pics.flatMap((p) => {
      const from = d.scenes.pictureFile(p.sha256)
      if (!from) return []
      const to = path.join(out, path.basename(from))
      try {
        if (!fs.existsSync(to) || fs.statSync(to).size !== fs.statSync(from).size) {
          fs.mkdirSync(out, { recursive: true })
          fs.copyFileSync(from, to)
        }
        return [to]
      } catch (e) {
        d.log?.(`[commons] scene ${id}: a picture couldn’t be copied for its helper (${plain(e)})`)
        return []
      }
    })
  }
  const customOf = (scene: Pick<UserScene, 'style'>): SceneStyle | null => (isCustomStyle(scene.style) ? d.scenes.style(scene.style) : null)

  // The definition exists (the engine's `scene new`, in the scene's style), or why not.
  async function ensureDefinition(scene: UserScene, dir: string): Promise<string | null> {
    const file = d.scenes.defFile(scene.id)
    if (fs.existsSync(file)) return null
    fs.mkdirSync(path.dirname(file), { recursive: true })
    // His own style. Evani.Dev's one step (merge 931bc41a, its ENGINE_NOTES "Scene follow-ups" 2): `scene new --style
    // custom-<id> --custom-style '{id,name,description,references}'` makes the file in his style at once. An engine from
    // before it refuses that (checked 2026-11-25: "not one of the catalogue's styles", unknown-style; or the flag itself),
    // so the two steps it took then stay as the fallback: the file starts in Photoreal and the custom-style op sets both
    // custom_style and the style id in one edit. An engine without that op refuses it and the scene keeps Photoreal in its
    // file (Evani.App's own record holds his style).
    const cs = customOf(scene)
    const engine = d.engine(dir)
    const base = ['scene', 'new', '--out', file, '--name', scene.name, '--id', scene.id]
    if (cs) {
      const custom = { id: cs.id, name: cs.name, description: cs.look, references: refsOf(cs.pictures) }
      const one = await engine.commons([...base, '--style', cs.id, '--custom-style', JSON.stringify(custom), '--json'])
      if (one.ok) return null
      if (!olderEngineRefusal(one)) return `The engine couldn’t start the scene’s file: ${refusalWords(one)}`
      d.log?.(`[commons] scene ${scene.id}: this engine makes a scene in a style of your own in two steps (${refusalWords(one)})`)
      const a = await engine.commons([...base, '--style', 'photoreal', '--json'])
      if (!a.ok) return `The engine couldn’t start the scene’s file: ${refusalWords(a)}`
      await engine.commons(['scene', 'edit', file, '--op', JSON.stringify({ op: 'custom-style', ...custom }), '--json'])
      return null
    }
    const a = await engine.commons([...base, '--style', scene.style, '--json'])
    if (!a.ok) return `The engine couldn’t start the scene’s file: ${refusalWords(a)}`
    return null
  }
  const refsOf = (pics: readonly ScenePicture[]) => pics.flatMap((p) => {
    const f = d.scenes.pictureFile(p.sha256)
    return f ? [{ path: f, sha256: p.sha256, source: 'owner upload' }] : []
  })
  // His pictures in the definition's references when the engine takes them (its add-reference op); else Evani.App's
  // own record (the scene's pictures) is the only one, and the engine's refusal changes nothing.
  async function noteReferences(dir: string, id: string, pics: readonly ScenePicture[]): Promise<void> {
    const ops = refsOf(pics).map((r) => ({ op: 'add-reference', ...r }))
    if (!ops.length) return
    const a = await d.engine(dir).commons(['scene', 'edit', d.scenes.defFile(id), '--op', JSON.stringify(ops), ...ownArgs(), '--json'])
    if (!a.ok) d.log?.(`[commons] scene ${id}: its pictures stay in Evani.App’s own record (${refusalWords(a)})`)
  }

  // ---- The scene helper's model (tab 1.5.150) ----
  // His pick from the window's lists: { ai } (null: today's default), undefined when the call names none, or why not.
  async function pickedAi(projectId: string, v: unknown): Promise<{ ai: SceneAi | null } | { problem: string } | undefined> {
    if (v === undefined) return undefined
    if (v === null || v === '' || v === 'default') return { ai: null }
    if (!isScenePick(v)) return { problem: 'Pick the AI helper’s model from the list.' }
    const c = sceneModelChoices(await d.accounts(projectId).catch(() => null)).find((x) => x.pick === v)
    if (!c) return { problem: 'That model isn’t switched on in Settings: pick another from the list.' }
    return { ai: { pick: c.pick, label: c.label } }
  }
  // The lists' choices (a read): the column lists' helper types and OpenAI models, today's default, and the scene's pick.
  async function models(projectId: string, p: Record<string, unknown>): Promise<{ choices: SceneModelChoice[]; default: string | null; ai: SceneAi | null; problem: string | null }> {
    const accounts = await d.accounts(projectId).catch(() => null)
    const choices = sceneModelChoices(accounts)
    const scene = typeof p.id === 'string' ? d.scenes.get(p.id) : null
    const ai = scene?.ai ?? null
    const picked = sceneChoiceFor(ai, choices)
    const problem = 'off' in picked ? picked.off : d.modelProblem(picked.choice, accounts)
    return { choices, default: sceneDefaultChoice(choices)?.pick ?? null, ai, problem }
  }
  // His change of the lists on an open scene (a click): kept on the scene; his next message uses it.
  async function model(projectId: string, p: Record<string, unknown>): Promise<Answer<{ scene: UserScene }>> {
    const scene = typeof p.id === 'string' ? d.scenes.get(p.id) : null
    if (!scene) return { problem: 'That scene isn’t in your scenes any more.' }
    const ai = await pickedAi(projectId, p.ai ?? null)
    if (!ai) return { scene }
    if ('problem' in ai) return ai
    const r = d.scenes.setAi(scene.id, ai.ai)
    if ('problem' in r) return r
    seen(scene.id, projectId)
    changed(scene.id)
    return r
  }

  // ---- The owner's message ----
  async function chat(projectId: string, p: Record<string, unknown>): Promise<Answer<{ scene: UserScene }>> {
    const count = Array.isArray(p.pictures) ? p.pictures.length : 0
    const bad = chatProblem(p.text, count)
    if (bad) return { problem: bad }
    const text = typeof p.text === 'string' ? p.text.trim() : ''
    if (p.id !== undefined && p.id !== null && p.id !== '' && (typeof p.id !== 'string' || !SCENE_ID_RE.test(p.id) || !d.scenes.get(p.id))) return { problem: 'That scene isn’t in your scenes any more.' }
    // His Model and Effort lists (tab 1.5.150): a pick the column lists offer, "default" (today's), or left out (unchanged).
    const ai = await pickedAi(projectId, p.ai)
    if (ai !== undefined && 'problem' in ai) return ai
    const kept = d.scenes.keepUploads(p.pictures)
    if ('problem' in kept) return kept
    let scene: UserScene
    if (p.id === undefined || p.id === null || p.id === '') {
      const style = typeof p.style === 'string' && p.style ? p.style : 'photoreal'
      if (isCustomStyle(style) && !d.scenes.style(style)) return { problem: 'That style of yours isn’t on this computer any more: pick another.' }
      const made = d.scenes.begin({ text, style, pictures: kept.pictures, ai: ai?.ai ?? null })
      if ('problem' in made) return made
      scene = made.scene
    } else {
      if (ai !== undefined && (ai.ai?.pick ?? null) !== (d.scenes.get(p.id)?.ai?.pick ?? null)) {
        const set = d.scenes.setAi(p.id, ai.ai)
        if ('problem' in set) return set
      }
      const said = d.scenes.say(p.id, 'you', text, kept.pictures)
      if ('problem' in said) return said
      scene = said.scene
    }
    seen(scene.id, projectId)
    const id = scene.id
    track(toHelper(projectId, scene, text || 'Here are pictures of what I want.', kept.pictures).then(() => changed(id)))
    changed(id)
    return { scene }
  }

  // The helper hears the owner: woken when the scene has one, else started (a fresh one when the old one is gone).
  async function toHelper(projectId: string, scene: UserScene, text: string, pics: ScenePicture[]): Promise<UserScene> {
    const dir = d.engineDir()
    if (!dir) return stopWaiting(scene.id, NO_ENGINE)
    // The model his lists say (tab 1.5.150), never another: a pick that is switched off or can't run now is said plainly
    // in the chat and no helper starts (the owner, relayed 2026-11-25: "I need to be ever select the model").
    const accounts = await d.accounts(projectId).catch(() => null)
    const picked = sceneChoiceFor(scene.ai, sceneModelChoices(accounts))
    if ('off' in picked) return stopWaiting(scene.id, cantRunWords(scene.ai?.label ?? 'The AI helper', picked.off))
    const choice = picked.choice
    const cant = d.modelProblem(choice, accounts)
    if (cant) return stopWaiting(scene.id, cantRunWords(choice.label, cant))
    let why: string | null
    try {
      why = await ensureDefinition(scene, dir)
      if (!why && pics.length) await noteReferences(dir, scene.id, pics)
    } catch (e) {
      why = `The scene’s file couldn’t be made: ${plain(e)}`
    }
    if (why) return stopWaiting(scene.id, why)
    const files = copiesOf(dir, scene.id, pics)
    // The helper started on this very pick is woken; a changed pick starts a fresh helper on the new model.
    const same = (scene.helper_ai ?? null) === (scene.ai?.pick ?? null)
    if (scene.helper && !same) d.log?.(`[commons] scene ${scene.id}: its model is now ${choice.label}; a fresh helper starts on it`)
    if (scene.helper && same) {
      const w = await d.wake(projectId, scene.helper, sceneWakeText(scene, text, files, pics.length)).catch((e) => ({ ok: false as const, words: plain(e) }))
      if (w.ok) return d.scenes.get(scene.id) ?? scene
      d.log?.(`[commons] scene ${scene.id}: its helper ${scene.helper} couldn’t be woken (${w.words}); a fresh one starts`)
    }
    const cs = customOf(scene)
    const all = scene.helper ? scene.pictures : pics
    const brief = sceneHelperBrief({
      scene,
      tabId: d.tabId,
      first: scene.helper ? `${scene.describe}\n\nNow: ${text}` : text,
      pictures: scene.helper ? copiesOf(dir, scene.id, all) : files,
      pictureCount: all.length,
      ...(cs ? { customStyle: { id: cs.id, name: cs.name, look: cs.look, pictures: copiesOf(dir, scene.id, cs.pictures) } } : {})
    })
    const s = await d.start(projectId, { title: `Scene: ${scene.name}`.slice(0, 80), brief, topic: 'Evani.commons scenes', model: choice }).catch((e) => ({ ok: false as const, words: plain(e) }))
    if (!s.ok || !AGENT_ID_RE.test(s.agentId)) return stopWaiting(scene.id, `The AI helper couldn’t start on ${choice.label}: ${s.ok ? 'it gave no id' : s.words}`)
    const set = d.scenes.setHelper(scene.id, s.agentId, scene.ai?.pick ?? null)
    return 'problem' in set ? scene : set.scene
  }
  // Evani.App's own line in the chat, and the scene no longer waits for a helper.
  function stopWaiting(id: string, words: string): UserScene {
    const r = d.scenes.settle(id, words)
    return 'problem' in r ? (d.scenes.get(id) as UserScene) : r.scene
  }

  // ---- The helper's answer ----
  async function reply(projectId: string, agentId: string | null, args: unknown): Promise<{ ok: true; words: string } | { ok: false; code: string; words: string }> {
    const r = readSceneReply(args)
    if ('problem' in r) return { ok: false, code: 'bad-arguments', words: r.problem }
    const scene = d.scenes.get(r.scene)
    if (!scene) return { ok: false, code: 'no-scene', words: `There is no scene “${r.scene}” on this computer` }
    if (!agentId || scene.helper !== agentId) return { ok: false, code: 'not-its-helper', words: 'Only the scene’s own AI helper answers in its chat: nothing was recorded' }
    const said = d.scenes.say(scene.id, 'helper', r.words)
    if ('problem' in said) return { ok: false, code: 'not-saved', words: said.problem }
    seen(scene.id, projectId)
    track(rebuild(scene.id, r.missing))
    changed(scene.id)
    return { ok: true, words: 'Your answer is in the scene’s chat; Evani.App builds its 3D view now.' }
  }

  // ---- Building the 3D view: check, needs, compose, then its picture (one at a time per scene; the engine queues
  // across scenes). Every list here is the engine's own answer: nothing is added that it didn't say. ----
  async function rebuild(id: string, said?: SceneMissing[]): Promise<void> {
    if (building.has(id)) {
      again.add(id)
      return
    }
    const dir = d.engineDir()
    const scene = d.scenes.get(id)
    if (!scene) return
    const before = scene.build
    const put = (b: Partial<SceneBuild> & { state: SceneBuild['state']; words: string }): void => {
      d.scenes.setBuild(id, sceneBuildOf({ ...b, at: d.now() }))
      changed(id)
    }
    if (!dir) return put({ state: 'failed', words: NO_ENGINE })
    building.add(id)
    try {
      const file = d.scenes.defFile(id)
      put({ ...(before ?? {}), state: 'building', words: 'Building the 3D view…' })
      const engine = d.engine(dir)
      const own = ownArgs()
      let checked = await engine.commons(['scene', 'check', file, ...own, '--json'])
      // The helper's own list adds only blocks the library hasn't got at all (it can't know more than the engine). A build
      // with no answer behind it (Build again, a Remove, the helper's show) keeps the parts its last answer said are still
      // needed, so they never drop out of the chat's list until the helper says otherwise.
      const kept = (m: SceneMissing): boolean => m.state === 'unknown' || m.state === 'mechanic' || m.state === 'asked' || !!m.started || !!m.asked
      // A part whose new library block was asked for from the engine side waits on it, and is placed here as soon as the
      // library can place it (askLibrary); then the scene is checked again with it in.
      const asking = await askLibrary(id, scene, engine, file, own, said ?? (before?.missing ?? []).filter(kept), checked.ok ? checked.proof.scene : null)
      if (asking.placed) checked = await engine.commons(['scene', 'check', file, ...own, '--json'])
      if (!checked.ok && 'refused' in checked && checked.refused.final) {
        const problems = problemWords(checked.refused.problems)
        return put({ state: 'failed', words: `The scene can’t be built as it is: ${checked.refused.words}`, problems: problems.length ? problems : [checked.refused.words], shot: before?.shot ?? null, shot_words: before?.shot ? 'This picture is of an earlier build.' : '' })
      }
      const parts = checked.ok ? partsOfCheck(checked.proof) : (before?.parts ?? [])
      const light = checked.ok ? lightOfCheck(checked.proof) : (before?.light ?? null)
      if (checked.ok && isObj(checked.proof.scene)) d.scenes.setBlocks(id, blocksOfDefinition(checked.proof.scene, scene.key))
      const needs = await engine.commons(['scene', 'needs', file, ...own, '--json'])
      const fromEngine = needs.ok ? missingOfNeeds(needs.proof) : []
      const told = asking.list
      const fromHelper = told.filter((m) => kept(m) && !fromEngine.some((e) => e.block === m.block) && !parts.some((p) => p.block === m.block))
      // Only the helper's own fresh answer starts a part (its brief marks a part an existing mechanic covers); Build again,
      // a Remove or an answer saved by an older build never does (its "still needed" list didn't tell mechanics apart).
      const missing = [...fromEngine, ...(said ? await startOwn(id, fromHelper) : fromHelper).filter((m) => !fromEngine.some((e) => e.block === m.block))]
      const no_version = needs.ok ? noVersionOfNeeds(needs.proof) : []
      // Nothing drawable yet (no block placed, or only blocks still missing): no web build, a plain "nothing placed yet".
      if (checked.ok && !parts.some((p) => p.state !== 'missing')) {
        put({ missing, no_version, parts, light, state: 'empty', words: emptyWords(missing, parts), shot: before?.shot ?? null, shot_words: before?.shot ? 'This picture is of an earlier build.' : '' })
        tellParts(id, { missing, no_version, parts })
        return
      }
      const out = d.buildDir(id)
      fs.mkdirSync(out, { recursive: true })
      const composed = await engine.commons(['scene', 'compose', file, '--out', out, ...own, '--json'])
      const common = { missing, no_version, parts, light }
      if (!composed.ok) {
        const waiting = 'wait' in composed
        const output = 'refused' in composed ? (composed.refused.output ?? '') : ''
        if (!waiting) d.log?.(`[commons] scene ${id}: its web build failed (${composed.refused.words})${output ? `; it printed:\n${output.split('\n').slice(-40).join('\n')}` : ''}`)
        tellParts(id, common)
        return put({ ...common, state: waiting ? 'waiting' : 'failed', words: waiting ? `${composed.wait.words}. Press Build again in a little while.` : buildFailedWords(composed.refused.words, output), output, shot: before?.shot ?? null, shot_words: before?.shot ? 'This picture is of an earlier build.' : '' })
      }
      const c = composeOf(composed.proof)
      if (!c || !inside(out, c.index) || !fs.existsSync(c.index)) return put({ ...common, state: 'failed', words: 'The engine built the scene but gave no page to show.' })
      const page = path.relative(out, c.index).split(path.sep).join('/')
      const ready = { ...common, state: 'ready' as const, words: `${buildWords(c.placed, c.left_out.length)}. ${styleLimitWords(scene.style, c.left_out.length, parts)}`.trim(), placed: c.placed, left_out: c.left_out, page, open: c.open, rebuilt: c.rebuilt, seconds: c.seconds }
      put({ ...ready, shot: before?.shot ?? null, shot_words: 'Taking a picture of this build…' })
      tellParts(id, common)
      // The latest result's picture (REPO-44), one at a time.
      const shot = (shots = shots.then(() => d.shoot(dir, path.dirname(c.index), path.join(out, 'shot')).catch((e) => ({ ok: false as const, words: plain(e) })))) as Promise<{ ok: true; file: string } | { ok: false; words: string }>
      const s = await shot
      if (s.ok) {
        try {
          return put({ ...ready, shot: d.scenes.keepFile(s.file), shot_words: '' })
        } catch (e) {
          return put({ ...ready, shot: before?.shot ?? null, shot_words: `The picture of this build couldn’t be kept: ${plain(e)}` })
        }
      }
      put({ ...ready, shot: before?.shot ?? null, shot_words: `No picture of this build: ${s.words}${before?.shot ? ' (the picture is of an earlier build)' : ''}` })
    } catch (e) {
      put({ state: 'failed', words: `The 3D view couldn’t be built: ${plain(e)}`, shot: before?.shot ?? null })
    } finally {
      building.delete(id)
      if (again.delete(id)) track(rebuild(id))
    }
  }

  // Parts whose new library block was asked for from the engine side (SCENE_ASKED_BLOCKS; the owner's answer on the Ocean
  // Voyage review card, 28 Nov 2026: "Make the wake a library block through the Workshop so the scene can place it behind
  // the yacht"). Such a part is never started as an own item: until the library has its block it is `asked`; while the
  // block is planned in the Tree it is `staged` (a Workshop column builds it); once the library can place it, Evani.App adds
  // it itself, once, at the block it follows (the yacht: its position and heading), and says so in the chat. A part the
  // scene already has the block for drops out here (the engine's own lists say the rest), so a Remove is never undone.
  async function askLibrary(id: string, scene: UserScene, engine: Engine, file: string, own: string[], list: SceneMissing[], definition: unknown): Promise<{ list: SceneMissing[]; placed: boolean }> {
    const want = list.map((m) => ({ m, key: m.asked ?? (m.state === 'unknown' ? askedBlockFor(m.name) : null) }))
    if (!want.some((w) => w.key)) return { list, placed: false }
    const a = await engine.commons(['scene', 'blocks', '--style', scene.style, '--json'])
    const lib = a.ok ? blocksForHelper(a.proof) : []
    const has = (def: unknown, key: string): boolean => isObj(def) && Array.isArray(def.needs) && def.needs.some((n) => isObj(n) && n.block === key)
    let placed = false
    const out: SceneMissing[] = []
    for (const { m, key } of want) {
      if (!key) {
        out.push(m)
        continue
      }
      if (has(definition, key) || out.some((o) => o.asked === key)) continue
      const asked: SceneMissing = { ...m, block: key, order: [key], asked: key, state: 'asked' }
      delete asked.started
      const b = lib.find((x) => x.block === key)
      if (!b) {
        out.push(asked)
        continue
      }
      if (b.placeable !== true) {
        out.push({ ...asked, state: 'staged', why: 'planned in the Tree: a Workshop column builds it' })
        continue
      }
      const at = askedPlacement(key, definition)
      const what = SCENE_ASKED_BLOCKS[key]
      if (!at || !what) {
        out.push({ ...asked, why: 'in the library now: it is placed once the scene has the block it goes with' })
        continue
      }
      const r = await engine.commons(['scene', 'edit', file, '--op', JSON.stringify({ op: 'add', block: key, at: at.at, turn: at.turn, why: what.why }), ...own, '--json'])
      if (!r.ok) {
        d.scenes.say(id, 'app', `“${m.name}” is in the library now but couldn’t be placed: ${refusalWords(r)}`)
        out.push(asked)
        continue
      }
      if (isObj(r.proof.scene)) {
        d.scenes.setBlocks(id, blocksOfDefinition(r.proof.scene, scene.key))
        definition = r.proof.scene
      }
      d.log?.(`[commons] scene ${id}: “${m.name}” placed by itself as ${key}, with ${at.ref || 'the block it follows'}`)
      d.scenes.say(id, 'app', `“${what.name}” is in the library now, so it was placed with the yacht, as you asked.`)
      placed = true
    }
    return { list: out, placed }
  }

  // Parts the helper found no block for (state unknown, not a mechanic): each is made by itself as the owner's own item,
  // once. Never twice: an own item of the same name (made before, by him or by this) is used as it is, and a part being
  // made right now is not made again by a second build. A part with no picture of his to start from, or a refusal, stays
  // as it was and the chat says why. Nothing else starts here: no column, no helper, no round (OWN_START_LIMIT).
  const starting = new Set<string>()
  async function startOwn(id: string, list: SceneMissing[]): Promise<SceneMissing[]> {
    if (!d.addOwnItem || !list.some((m) => m.state === 'unknown')) return list
    const projectId = [...(where.get(id) ?? [])][0]
    const scene = d.scenes.get(id)
    if (!projectId || !scene) return list
    const ownOf = (name: string): { key: string; name: string } | null => {
      try {
        return d.ownItems().find((o) => o.name.toLowerCase() === name.toLowerCase()) ?? null
      } catch {
        return null
      }
    }
    const asOwn = (m: SceneMissing, o: { key: string; name: string }, made: boolean): SceneMissing => ({ ...m, block: o.key, state: 'own-no-version', order: [o.key], started: `${made ? 'started as' : 'already'} your own item “${o.name}” (My items)` })
    const out: SceneMissing[] = []
    for (const m of list) {
      if (m.state !== 'unknown') {
        out.push(m)
        continue
      }
      const had = ownOf(m.name)
      if (had) {
        out.push(asOwn(m, had, false))
        continue
      }
      const key = `${id}:${m.name.toLowerCase()}`
      if (starting.has(key)) {
        out.push(m)
        continue
      }
      starting.add(key)
      try {
        const ref = scene.pictures.find((p) => p.sha256 === scene.reference) ?? scene.pictures[0]
        const file = ref ? d.scenes.pictureFile(ref.sha256) : null
        if (!ref || !file) {
          d.scenes.say(id, 'app', `“${m.name}” has no block, and the scene has no picture of yours to start it from as your own item: add a picture of it in the chat, or press “Add as your own item”.`)
          out.push(m)
          continue
        }
        const picture = `data:${ref.type};base64,${fs.readFileSync(file).toString('base64')}`
        const r = await d.addOwnItem(projectId, { name: m.name, style: scene.style, picture }).catch((e) => ({ ok: false as const, words: plain(e) }))
        if (!r.ok) {
          const again = ownOf(m.name)
          if (again) out.push(asOwn(m, again, false))
          else {
            d.scenes.say(id, 'app', `“${m.name}” couldn’t be started as your own item: ${r.words}`)
            out.push(m)
          }
          continue
        }
        d.log?.(`[commons] scene ${id}: “${m.name}” started by itself as the owner’s own item ${r.item.key}`)
        d.scenes.say(id, 'app', `Started “${r.item.name}” as your own item, as you asked: see My items above. ${OWN_START_LIMIT}`)
        out.push(asOwn(m, r.item, true))
      } finally {
        starting.delete(key)
      }
    }
    return out
  }

  // What the scene is made of, in its chat in plain words (Evani.App's own line), once per change: placed, drawn from the
  // library's defaults until its version is ready, waiting on a block that isn't built, and still needed.
  function tellParts(id: string, b: Pick<SceneBuild, 'parts' | 'missing' | 'no_version'>): void {
    const words = scenePartsWords(b)
    if (!words) return
    const last = [...(d.scenes.get(id)?.chat ?? [])].reverse().find((l) => l.who === 'app' && /^(Placed|Drawn from|Waiting on|Still needed|Can’t be placed)/.test(l.text))
    if (last?.text === words) return
    d.scenes.say(id, 'app', words)
  }

  // ---- The helper's scene commands (the tab action scene_cmd) ----
  // Only the scene's own helper (by Evani.App's own record of the call), and only for its own scene: anything else is
  // refused before any file is read. The scene's files are read and written here, never handed to the helper.
  type WorkAnswer = { ok: true; [k: string]: unknown } | { ok: false; code: string; words: string }
  async function work(projectId: string, agentId: string | null, args: unknown): Promise<WorkAnswer> {
    const c = readSceneCmd(args)
    if ('problem' in c) return { ok: false, code: 'bad-arguments', words: c.problem }
    const mine = agentId ? d.scenes.ofHelper(agentId) : null
    if (!agentId || !mine) return { ok: false, code: 'not-a-scene-helper', words: `Only a scene’s own AI helper uses ${SCENE_CMD_ACTION}: nothing was read or changed` }
    if (mine.id !== c.scene) return { ok: false, code: 'not-its-scene', words: `You are the helper of the scene “${mine.id}”, not “${c.scene}”: a helper reaches only its own scene. Nothing was read or changed` }
    const scene = mine
    seen(scene.id, projectId)
    const dir = d.engineDir()
    const file = d.scenes.defFile(scene.id)
    const lists = (b: SceneBuild | null) => ({ parts: b?.parts ?? [], missing: b?.missing ?? [], no_version: b?.no_version ?? [], words: b ? scenePartsWords(b) : '' })
    if (c.do === 'read') {
      let definition: unknown = null
      try {
        definition = JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return { ok: false, code: 'unreadable', words: `The scene’s definition couldn’t be read: ${plain(e)}` }
      }
      return { ok: true, scene: { id: scene.id, name: scene.name, style: scene.style, describe: scene.describe, pictures: scene.pictures.length }, definition, last_build: { state: scene.build?.state ?? null, ...lists(scene.build) } }
    }
    if (c.do === 'pictures') {
      if (!dir) return { ok: false, code: 'no-engine', words: NO_ENGINE }
      const cs = customOf(scene)
      const files = copiesOf(dir, scene.id, scene.pictures)
      const style = cs ? copiesOf(dir, scene.id, cs.pictures) : []
      return { ok: true, pictures: files, style_pictures: style, words: files.length + style.length ? 'Copies of the owner’s pictures: look at each with the Read tool.' : 'The owner gave this scene no pictures.' }
    }
    if (c.do === 'show') {
      if (!fs.existsSync(file)) return { ok: false, code: 'nothing-yet', words: 'The scene has no definition yet: add a block first' }
      track(rebuild(scene.id))
      return { ok: true, words: 'Building the 3D view in the tab now; do "check" or "read" for its lists once it is built.' }
    }
    if (!dir) return { ok: false, code: 'no-engine', words: NO_ENGINE }
    const engine = d.engine(dir)
    if (c.do === 'blocks') {
      const a = await engine.commons(['scene', 'blocks', '--style', scene.style, '--json'])
      if (!a.ok) return { ok: false, code: 'engine', words: `The engine didn’t list the blocks: ${refusalWords(a)}` }
      let own: { key: string; name: string; style: string }[] = []
      try {
        own = d.ownItems().filter((o) => BLOCK_RE.test(o.key))
      } catch (e) {
        d.log?.(`[commons] scenes: My items couldn’t be read for a helper (${plain(e)})`)
      }
      return { ok: true, style: scene.style, blocks: blocksForHelper(a.proof), own_items: own }
    }
    if (!fs.existsSync(file)) {
      const why = await ensureDefinition(scene, dir).catch((e) => `The scene’s file couldn’t be made: ${plain(e)}`)
      if (why) return { ok: false, code: 'no-definition', words: why }
    }
    if (c.do === 'edit') {
      const a = await engine.commons(['scene', 'edit', file, '--op', JSON.stringify(c.op), ...ownArgs(), '--json'])
      if (!a.ok) return { ok: false, code: 'refused', words: `The engine didn’t change it: ${refusalWords(a)}` }
      if (isObj(a.proof.scene)) d.scenes.setBlocks(scene.id, blocksOfDefinition(a.proof.scene, scene.key))
      changed(scene.id)
      return { ok: true, changed: a.proof.changed ?? null, added: a.proof.added ?? null, definition: a.proof.scene ?? null }
    }
    // check: what is drawable, drawn from the library's defaults, waiting, missing (the engine's own lists).
    const own = ownArgs()
    const checked = await engine.commons(['scene', 'check', file, ...own, '--json'])
    if (!checked.ok) return { ok: false, code: 'refused', words: `The scene can’t be built as it is: ${refusalWords(checked)}${'refused' in checked ? ` ${problemWords(checked.refused.problems).join(' ')}` : ''}`.trim() }
    const needs = await engine.commons(['scene', 'needs', file, ...own, '--json'])
    const b = { parts: partsOfCheck(checked.proof), missing: needs.ok ? missingOfNeeds(needs.proof) : [], no_version: needs.ok ? noVersionOfNeeds(needs.proof) : [] }
    return { ok: true, drawable: checked.proof.drawable ?? null, ...b, words: scenePartsWords(b) }
  }

  // ---- Reads and the owner's other clicks ----
  async function open(projectId: string, p: Record<string, unknown>): Promise<Answer<{ scene: UserScene; view: string | null; building: boolean }>> {
    const scene = typeof p.id === 'string' ? d.scenes.get(p.id) : null
    if (!scene) return { problem: 'That scene isn’t in your scenes any more.' }
    seen(scene.id, projectId)
    let view: string | null = null
    const b = scene.build
    const index = path.join(d.buildDir(scene.id), ...(b?.page || DEFAULT_PAGE).split('/'))
    if (b && (b.state === 'ready' || (b.state === 'building' && b.page)) && inside(d.buildDir(scene.id), index) && fs.existsSync(index)) {
      try {
        const url = await d.serve(index)
        view = `${url}${url.includes('?') ? '&' : '?'}${b.open || 'mode=free'}`
      } catch (e) {
        d.log?.(`[commons] scene ${scene.id}: its 3D view couldn’t be served (${plain(e)})`)
      }
    }
    return { scene, view, building: building.has(scene.id) }
  }
  async function rename(projectId: string, p: Record<string, unknown>): Promise<Answer<{ scene: UserScene }>> {
    const r = d.scenes.rename(p.id, p.name)
    if ('problem' in r) return r
    seen(r.scene.id, projectId)
    changed(r.scene.id)
    // The definition's name follows (its `rename` op); a scene with no definition yet takes the name when it is made.
    const dir = d.engineDir()
    const file = d.scenes.defFile(r.scene.id)
    if (dir && fs.existsSync(file)) track(d.engine(dir).commons(['scene', 'edit', file, '--op', JSON.stringify({ op: 'rename', name: r.scene.name }), ...ownArgs(), '--json']))
    return r
  }
  async function show(projectId: string, p: Record<string, unknown>): Promise<Answer<{ scene: UserScene }>> {
    const scene = typeof p.id === 'string' ? d.scenes.get(p.id) : null
    if (!scene) return { problem: 'That scene isn’t in your scenes any more.' }
    if (!fs.existsSync(d.scenes.defFile(scene.id))) return { problem: 'Nothing is built yet: describe the scene in the chat first.' }
    seen(scene.id, projectId)
    track(rebuild(scene.id))
    return { scene: d.scenes.get(scene.id) ?? scene }
  }
  // His click on a placed block's Remove: the engine changes the definition in place (checked first, written whole or
  // not at all), then the 3D view is composed again.
  async function edit(projectId: string, p: Record<string, unknown>): Promise<Answer<{ scene: UserScene }>> {
    const scene = typeof p.id === 'string' ? d.scenes.get(p.id) : null
    if (!scene) return { problem: 'That scene isn’t in your scenes any more.' }
    const op = isObj(p.op) ? p.op : null
    const remove = !!op && op.op === 'remove' && typeof op.ref === 'string' && SCENE_ID_RE.test(op.ref)
    const light = !!op && op.op === 'light' && typeof op.time === 'string' && (SCENE_TIMES as readonly string[]).includes(op.time)
    if (!op || (!remove && !light)) return { problem: 'Only Remove and the time of day can be changed from here: ask the AI helper for other changes.' }
    if (scene.asked) return { problem: 'The AI helper is changing this scene now: wait for its answer, then try again.' }
    const dir = d.engineDir()
    const file = d.scenes.defFile(scene.id)
    if (!dir || !fs.existsSync(file)) return { problem: 'Nothing is built yet: describe the scene in the chat first.' }
    const a = await d.engine(dir).commons(['scene', 'edit', file, '--op', JSON.stringify(remove ? { op: 'remove', ref: op.ref } : { op: 'light', time: op.time }), ...ownArgs(), '--json'])
    if (!a.ok) return { problem: `The engine didn’t change it: ${'refused' in a && a.refused.code === 'bad-op' && light ? 'this engine can’t set the time of day yet' : refusalWords(a)}` }
    seen(scene.id, projectId)
    if (isObj(a.proof.scene)) d.scenes.setBlocks(scene.id, blocksOfDefinition(a.proof.scene, scene.key))
    const was = scene.build?.parts.find((x) => x.ref === op.ref)
    d.scenes.settle(scene.id, remove ? `Removed ${was ? `“${was.name}” (${op.ref})` : op.ref}.` : `The time of day is now ${op.time}.`)
    track(rebuild(scene.id))
    changed(scene.id)
    return { scene: d.scenes.get(scene.id) ?? scene }
  }
  function picture(p: Record<string, unknown>): Answer<{ dataUrl: string; sha256: string }> {
    return d.scenes.picture(p.sha256)
  }
  // The engine's styles, asked once per run (an engine without `scene styles` refuses it: the tab's own list stands).
  let engineStyles: Promise<{ id: string; name: string }[] | null> | null = null
  async function styles(): Promise<{ styles: { id: string; name: string }[] | null; custom: SceneStyle[]; from: 'engine' | 'tab' }> {
    const dir = d.engineDir()
    if (dir && !engineStyles) engineStyles = d.engine(dir).commons(['scene', 'styles', '--json']).then((a) => (a.ok ? stylesOfEngine(a.proof) : null)).catch(() => null)
    const list = engineStyles ? await engineStyles : null
    if (engineStyles && list === null) engineStyles = null
    return { styles: list, custom: d.scenes.styles(), from: list ? 'engine' : 'tab' }
  }
  function styleAdd(p: Record<string, unknown>): Answer<{ style: SceneStyle }> {
    return d.scenes.addStyle({ name: p.name, look: p.look, pictures: p.pictures })
  }
  // A helper's turn ended: a scene still waiting on it hears that it ended without an answer.
  function helperEnded(agentId: string): void {
    const scene = d.scenes.ofHelper(agentId)
    if (!scene || scene.asked === null) return
    d.scenes.settle(scene.id, 'The AI helper finished without an answer. Send your message again, or describe what to change.')
    changed(scene.id)
  }
  return { chat, reply, work, open, rename, show, edit, picture, styles, styleAdd, models, model, helperEnded, rebuild, idle }
}
export type SceneDesk = ReturnType<typeof createSceneDesk>

const caseless = process.platform === 'win32' || process.platform === 'darwin'
function inside(base: string, full: string): boolean {
  const k = (p: string) => (caseless ? path.resolve(p).toLowerCase() : path.resolve(p))
  const b = k(base)
  return k(full).startsWith(b.endsWith(path.sep) ? b : b + path.sep)
}
