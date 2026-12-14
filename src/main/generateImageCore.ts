// generate_image (src/shared/generatedImages.ts): a Claude thread asks ChatGPT for a picture. No Electron: the wiring
// (accounts, the card, spawning Codex) is generateImageTool.ts; tests/generateImage.test.mjs drives this with stand-ins.
//
//   1. ChatGPT must be connected in Evani.App (a ChatGPT sign-in, not paused): otherwise a plain refusal saying why.
//   2. The project must allow it: the first use asks the owner on a card ("Allow in this project" / "Just this once" /
//      "Not now"); "Allow in this project" is kept on the project, so later uses don't ask.
//   3. One `codex exec` turn on that sign-in, with its other tools switched off (no shell, no web search, no memories),
//      in an empty folder of its own, read-only, nothing saved as a session (the one-shot design of c2c_img, MIT,
//      https://github.com/actionow-ai/c2c_img: ideas only). `codex exec` reports no picture event, so the picture is
//      found as the new file in its Codex picture folder (generatedImagesCore.ts), then COPIED into the project's
//      generated-images/ (Codex keeps its original).
//   4. The answer names the saved file (SAVED_LINE), which is also how the thread shows it, live and after a reload.

import { ON_CREDITS_NOTE } from '../shared/codexCreditGuard'
import { GENERATE_IMAGE_TOOL_FULL_NAME, PICTURE_ALTERNATIVE, PICTURE_TIMED_OUT, generateImageBlocked, generateImageResultText, imageFailureText, type ImageGenerationInfo } from '../shared/generatedImages'
import { createImageCapture } from './generatedImagesCore'

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
export type ImageChoice = 'freely' | 'once' | 'no'

export const PROMPT_MAX = 4000

// `codex exec -c` pairs that switch its other tools off for this one call (keys checked against Codex 0.163.0's
// `codex features list`; image_generation is Stable and on by default, set on here in case a profile turned it off).
export const IMAGE_ONLY_CONFIG = [
  '-c', 'features.image_generation=true',
  '-c', 'features.shell_tool=false',
  '-c', 'features.unified_exec=false',
  '-c', 'features.memories=false',
  '-c', 'web_search="disabled"'
]

// `references`: the reference pictures' paths (copied into the run's own folder and attached with -i). None: exactly the
// prompt a call without them always had. With them (EGM's asset pictures, TOOL-36), the image tool is told to use them as
// referenced_image_paths and, for a cut-out, to set its own transparent_background (Codex's image_gen tool takes both).
export function imagePromptFor(prompt: string, transparent: boolean, references: readonly string[] = []): string {
  if (!references.length) {
    return [
      'Make exactly one picture with your image generation tool, then stop.',
      'Do not run commands, read or change files, search the web or call any other tool.',
      transparent ? 'Use a transparent background (a cut-out with no backdrop).' : '',
      'The picture:',
      prompt.trim(),
      'When it is made, answer with one short sentence describing it.'
    ].filter(Boolean).join('\n')
  }
  return [
    'Make exactly one picture with your image generation tool, then stop.',
    'Do not run commands, change files, search the web or call any other tool.',
    `The attached picture${references.length > 1 ? 's are reference pictures' : ' is a reference picture'}: match ${references.length > 1 ? 'their' : 'its'} art style, colours and the subject's look. ` +
      `Pass ${references.length > 1 ? 'them' : 'it'} to the image tool as referenced_image_paths: ${references.map((r) => JSON.stringify(r)).join(', ')}.`,
    transparent ? 'Set the image tool\'s transparent_background to true: a real cut-out with no backdrop.' : 'Set the image tool\'s transparent_background to false.',
    'The picture:',
    prompt.trim(),
    'When it is made, answer with one short sentence describing it.'
  ].join('\n')
}

export const REFERENCES_MAX = 4
export const REFERENCE_MAX_BYTES = 20 * 1024 * 1024
const REFERENCE_EXT = /\.(png|jpe?g|webp)$/i

/** The reference pictures, checked: project-relative paths to PNG, JPEG or WebP files inside the project. */
export function referencesOf(raw: unknown, projectPath: string, fsx: { exists(p: string): boolean; size(p: string): number; real(p: string): string }): { files: { rel: string; abs: string }[] } | { problem: string } {
  if (raw === undefined || raw === null) return { files: [] }
  if (!Array.isArray(raw) || raw.some((r) => typeof r !== 'string' || !r.trim())) return { problem: 'reference_images is a list of picture paths in this project.' }
  if (raw.length > REFERENCES_MAX) return { problem: `At most ${REFERENCES_MAX} reference pictures.` }
  const root = projectPath.replace(/[\\/]+$/, '')
  const rootReal = fsx.real(root).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const files: { rel: string; abs: string }[] = []
  for (const r of raw as string[]) {
    const rel = r.trim().replace(/\\/g, '/').replace(/^\.\//, '')
    if (/^[a-z]:|^\//i.test(rel) || rel.split('/').includes('..')) return { problem: `${r}: give the picture's path inside this project (no drive, no ..).` }
    if (!REFERENCE_EXT.test(rel)) return { problem: `${r}: a reference picture is a PNG, JPEG or WebP file.` }
    const abs = `${root}/${rel}`
    if (!fsx.exists(abs)) return { problem: `${r}: there is no such picture in this project.` }
    const real = fsx.real(abs).replace(/\\/g, '/').toLowerCase()
    if (!real.startsWith(`${rootReal}/`)) return { problem: `${r}: that picture is outside this project.` }
    if (fsx.size(abs) > REFERENCE_MAX_BYTES) return { problem: `${r}: a reference picture can be up to 20 MB.` }
    files.push({ rel, abs })
  }
  return { files }
}

// What the image tool said it read, when its item says (Codex's ImageGenerationItem inputImages / transparentBackground).
export function referenceNote(item: unknown, wanted: number, transparent: boolean): string {
  const it = (item ?? {}) as { inputImages?: unknown; input_images?: unknown; transparentBackground?: unknown; transparent_background?: unknown }
  const inputs = Array.isArray(it.inputImages) ? it.inputImages : Array.isArray(it.input_images) ? it.input_images : null
  const flag = typeof it.transparentBackground === 'boolean' ? it.transparentBackground : typeof it.transparent_background === 'boolean' ? it.transparent_background : null
  const used = inputs ? `ChatGPT read ${inputs.length} of the ${wanted} reference picture${wanted > 1 ? 's' : ''}.` : `ChatGPT didn’t say whether it read the reference picture${wanted > 1 ? 's' : ''}.`
  const bg = transparent ? (flag === true ? ' It made it with a transparent background.' : flag === false ? ' It did not set a transparent background.' : '') : ''
  return ` ${used}${bg} Check the picture's pixels before using it as a cut-out.`
}

export interface OneShotResult {
  ok: boolean
  threadId?: string
  failed?: string // Codex's own failure line (shortened), when the run failed
  timedOut?: boolean // stopped at the run's time limit (not an answer without a picture)
  imageItem?: unknown // an image_generation item, when the runtime reported one
  answer?: string // ChatGPT's own last written reply in the run (shown word for word when no picture came)
  stoppedBy?: string // Evani.App's safety check stopped the run, and why
}

export const ANSWER_MAX = 700

// ChatGPT's own reply, as one readable line (the owner must be able to read why no picture came: 2026-11-15).
export function answerLine(answer: string | undefined): string {
  const one = String(answer ?? '').replace(/\s+/g, ' ').trim()
  return one.length > ANSWER_MAX ? `${one.slice(0, ANSWER_MAX - 1)}…` : one
}

// No picture and no failure: say what ChatGPT itself answered, or what stopped it, never only a fixed line.
export function noPictureText(r: Pick<OneShotResult, 'answer' | 'stoppedBy'>): string {
  if (r.stoppedBy) return `ChatGPT made no picture: Evani.App stopped its run (${r.stoppedBy.replace(/[.\s]+$/, '')}).`
  const said = answerLine(r.answer)
  if (said) return `ChatGPT answered without making a picture. Its own words: “${said}”`
  return 'ChatGPT answered without making a picture and gave no reason. Try once more with a clearer description.'
}

export interface GenerateImageDeps {
  // The ChatGPT sign-in to use (the project's OpenAI account when it has one, else the first connected), or null.
  // paused: it can't make one now (why: the plain reason, when known); credits: its plan is used up, so this picture
  // runs on the account's OpenAI credits, which the owner allowed (TOOL-24) under Evani.App's own guard.
  account(projectId: string): { id: string; label: string; codexHome: string; paused?: boolean; why?: string; credits?: boolean } | null
  // Reads that sign-in's usage again only when its reading is older than its fresh age (the read's own spacing applies),
  // so a used-up plan with credits the account holds counts on a current figure, never a "last known" one (QQ-07).
  freshen?(projectId: string): Promise<void>
  project(projectId: string): { path: string; allowed: boolean } | null
  ask(projectId: string, agentId: string, prompt: string, signal?: AbortSignal): Promise<ImageChoice>
  remember(projectId: string): void
  // One `codex exec` turn with IMAGE_ONLY_CONFIG, in `cwd`, on that sign-in; never throws.
  runOnce(o: { projectId: string; account: string; codexHome: string; cwd: string; input: string; images?: string[]; signal?: AbortSignal; credits?: boolean }): Promise<OneShotResult>
  scratch(): { dir: string; done: () => void } // an empty folder of its own for the call
  // The file checks and the copy for reference pictures (tests use stand-ins).
  files?: { exists(p: string): boolean; size(p: string): number; real(p: string): string; copy(from: string, to: string): void }
  log?(line: string): void
  now?(): number
  // ChatGPT said the picture allowance is used up although this picture ran on credits: Evani.App holds credits on
  // that account for a while (codexCreditGuard.ts holdCredits), so the next picture doesn't try again (no retry loop).
  creditsRefused?(account: string): void
}

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })
// The subscription couldn't make it: say so, with the other ways (TOOL-24). Never for "the owner said no" or a bad prompt.
const couldnt = (t: string): ToolResult => text(`${t}${PICTURE_ALTERNATIVE}`, true)

// o.ownerClick: the owner's own click on a custom tab's Go covers this picture (TOOL-26): no first-use card, nothing remembered.
// o.saveIn: Evani.App's own code only (never an agent's call): the folder the picture works in instead of the project's, where
// its reference pictures are read and it is saved (Evani.commons' own copy of the blocks' code for a project without it, so
// the project's folder stays untouched; REPO-43).
export async function generateImage(deps: GenerateImageDeps, projectId: string, agentId: string, args: unknown, signal?: AbortSignal, o?: { ownerClick?: boolean; saveIn?: string }): Promise<ToolResult> {
  const a = (args ?? {}) as { prompt?: unknown; transparent_background?: unknown; reference_images?: unknown }
  const prompt = typeof a.prompt === 'string' ? a.prompt.trim() : ''
  if (!prompt) return text('Say what the picture shows (prompt).', true)
  if (prompt.length > PROMPT_MAX) return text(`The prompt is too long (over ${PROMPT_MAX} characters). Shorten it and ask again.`, true)
  const project = deps.project(projectId)
  if (!project) return text('This project isn’t open in Evani.App, so no picture was made.', true)
  const root = typeof o?.saveIn === 'string' && o.saveIn !== '' ? o.saveIn : project.path
  const refs = a.reference_images === undefined || a.reference_images === null ? { files: [] } : deps.files ? referencesOf(a.reference_images, root, deps.files) : { problem: 'Reference pictures aren’t available here.' }
  if ('problem' in refs) return text(refs.problem, true)
  await deps.freshen?.(projectId).catch(() => {})
  const account = deps.account(projectId)
  const blocked = generateImageBlocked({ connected: !!account, paused: !!account?.paused, ...(account?.why ? { why: account.why } : {}) })
  if (blocked || !account) return couldnt(blocked ?? 'ChatGPT isn’t connected.')
  if (!project.allowed && !o?.ownerClick) {
    const choice = await deps.ask(projectId, agentId, prompt, signal)
    if (choice === 'no') return text('The owner didn’t allow a picture from ChatGPT this time, so none was made. Don’t try another way round it.', true)
    if (choice === 'freely') deps.remember(projectId)
  }
  if (signal?.aborted) return text('It was stopped before the picture was made.', true)
  const scratch = deps.scratch()
  let failure: { info: ImageGenerationInfo | null; why: string } | null = null
  try {
    const capture = createImageCapture({
      projectPath: root,
      codexHome: account.codexHome,
      cwd: scratch.dir,
      words: prompt,
      ...(deps.now ? { now: deps.now } : {}),
      onSaved: () => {},
      onFailed: (info, why) => {
        failure = { info, why }
      }
    })
    deps.log?.(`${GENERATE_IMAGE_TOOL_FULL_NAME}: one picture on ${account.label}${account.credits ? ' (on its OpenAI credits)' : ''}${refs.files.length ? ` with ${refs.files.length} reference picture(s)` : ''}`)
    // Reference pictures go into the run's own folder (the read-only run can read there) and are attached with -i.
    const images = refs.files.map((f, i) => {
      const to = `${scratch.dir.replace(/[\\/]+$/, '')}/reference-${i + 1}${f.rel.slice(f.rel.lastIndexOf('.')).toLowerCase()}`
      deps.files!.copy(f.abs, to)
      return to
    })
    const transparent = a.transparent_background === true
    const r = await deps.runOnce({ projectId, account: account.id, codexHome: account.codexHome, cwd: scratch.dir, input: imagePromptFor(prompt, transparent, images), ...(images.length ? { images } : {}), ...(signal ? { signal } : {}), ...(account.credits ? { credits: true } : {}) })
    if (r.imageItem) capture.fromItem(r.imageItem)
    capture.scan(r.threadId)
    const saved = capture.saved.at(-1)
    if (saved) {
      const full = `${root.replace(/[\\/]+$/, '')}/${saved.path}`
      return text(`${generateImageResultText(saved.path, full)}${images.length ? referenceNote(r.imageItem, images.length, transparent) : ''}${account.credits ? ` ${ON_CREDITS_NOTE}` : ''}`)
    }
    const f = failure as { info: ImageGenerationInfo | null; why: string } | null
    if (f?.info) {
      if (account.credits && f.info.failure?.kind === 'usageLimitExceeded') deps.creditsRefused?.(account.id)
      return couldnt(imageFailureText(f.info, deps.now?.() ?? Date.now()))
    }
    if (f) return text(`ChatGPT made a picture, but it couldn’t be saved in the project: ${f.why}`, true)
    if (signal?.aborted) return text('It was stopped before the picture was made.', true)
    if (r.timedOut) return couldnt(PICTURE_TIMED_OUT)
    if (r.failed) return couldnt(/usage|limit|quota|rate/i.test(r.failed) ? imageFailureText({ failure: { kind: 'usageLimitExceeded' } }) : `ChatGPT didn’t make the picture: ${r.failed}`)
    return couldnt(noPictureText(r))
  } finally {
    scratch.done()
  }
}
