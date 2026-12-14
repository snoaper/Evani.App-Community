// Pictures ChatGPT makes in an Evani.App thread (Codex's built-in image tool, on the ChatGPT sign-in), and the
// generate_image tool Claude threads use to ask ChatGPT for one. Pure: no Electron, no Node, so the window, the
// main process and tests/generatedImages.test.mjs share it. The file work is src/main/generatedImagesCore.ts.
//
// Where a picture comes from (OpenAI Codex source, https://github.com/openai/codex, Apache-2.0: the field names
// and the folder layout only, no code copied):
//   - `codex app-server` reports an `imageGeneration` item (codex-rs/ext/items/src/image_generation.rs): id,
//     status ("completed" / "failed"), revisedPrompt, savedPath (absolute: the field to use, because inline
//     base64 can be stripped from notifications), result or fileId, failure ({type: "usageLimitExceeded",
//     limitId, resetsAt}).
//   - `codex exec --json` reports nothing for it; the file is still written to
//     <CODEX_HOME>/generated_images/<thread id>/<call id>.png (or <cwd>/generated_images/ with no save root),
//     so a run's new files there are the pictures it made (the two-engine design of c2c_img, MIT:
//     https://github.com/actionow-ai/c2c_img, ideas only).
// Each picture is COPIED (Codex expects its original to stay) into the project's own generated-images/ folder as
// YYYY-MM-DD_HHMM_<a few words>.png, and only that project-relative path is kept in the thread's history.

export const GENERATED_IMAGES_DIR = 'generated-images'
export const GENERATE_IMAGE_TOOL = 'generate_image'
export const GENERATE_IMAGE_TOOL_FULL_NAME = `mcp__vibedeck__${GENERATE_IMAGE_TOOL}`

// One saved picture, as threads keep it: the path inside the project only (never the picture itself).
export interface GeneratedImage {
  path: string // project-relative, forward slashes: generated-images/<name>.png
  prompt?: string // what was asked (Codex's revised prompt when it gave one), shortened
  at: number // ms
}

// What an app-server `imageGeneration` item says, checked.
export interface ImageGenerationInfo {
  id: string
  status: 'completed' | 'failed' | 'inProgress'
  savedPath?: string
  revisedPrompt?: string
  fileOnly?: true // an older item with only a fileId (no path, no data): nothing to copy
  failure?: { kind: 'usageLimitExceeded'; limitId?: string; resetsAt?: number }
}

const WORDS_MAX = 6
const NAME_WORDS_CHARS = 48
const PROMPT_KEEP = 300

/** A few plain words for a file name: letters and digits only, joined with '-'; 'picture' when none. */
export function imageNameWords(text: string | undefined): string {
  const words = String(text ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !STOP.has(w))
    .slice(0, WORDS_MAX)
  let out = ''
  for (const w of words) {
    const next = out ? `${out}-${w}` : w
    if (next.length > NAME_WORDS_CHARS) break
    out = next
  }
  return out || 'picture'
}
const STOP = new Set(['a', 'an', 'the', 'of', 'and', 'with', 'for', 'to', 'in', 'on', 'at', 'by', 'from', 'is', 'it', 'this', 'that', 'please', 'make', 'me', 'create', 'draw', 'generate', 'image', 'picture'])

const two = (n: number) => String(n).padStart(2, '0')

/** YYYY-MM-DD_HHMM_<words>.png (local time); `suffix` 2, 3… when that name is taken. */
export function generatedImageFileName(words: string | undefined, at: Date, suffix = 1): string {
  const stamp = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}_${two(at.getHours())}${two(at.getMinutes())}`
  return `${stamp}_${imageNameWords(words)}${suffix > 1 ? `-${suffix}` : ''}.png`
}

/** A project-relative path this feature saved: generated-images/<one plain .png name>, nothing else. */
export function isGeneratedImagePath(rel: unknown): rel is string {
  return typeof rel === 'string' && /^generated-images\/[A-Za-z0-9][A-Za-z0-9_.-]{0,120}\.png$/.test(rel) && !rel.includes('..')
}

/** An app-server item, when it is a picture Codex made (null for anything else or a malformed one). */
export function parseImageGenerationItem(item: unknown): ImageGenerationInfo | null {
  if (!item || typeof item !== 'object') return null
  const i = item as Record<string, unknown>
  if (i.type !== 'imageGeneration' && i.type !== 'image_generation') return null
  if (typeof i.id !== 'string' || !i.id || i.id.length > 512) return null
  const raw = String(i.status ?? '')
  const status: ImageGenerationInfo['status'] = raw === 'completed' ? 'completed' : raw === 'failed' ? 'failed' : 'inProgress'
  const saved = i.savedPath ?? i.saved_path
  const revised = i.revisedPrompt ?? i.revised_prompt
  const out: ImageGenerationInfo = { id: i.id, status }
  if (typeof saved === 'string' && saved.length > 0 && saved.length <= 1000) out.savedPath = saved
  if (typeof revised === 'string' && revised.trim()) out.revisedPrompt = revised.trim().slice(0, PROMPT_KEEP)
  if (!out.savedPath && typeof (i.fileId ?? i.file_id) === 'string') out.fileOnly = true
  const f = i.failure as Record<string, unknown> | null | undefined
  if (f && typeof f === 'object' && f.type === 'usageLimitExceeded') {
    out.failure = { kind: 'usageLimitExceeded', ...(typeof f.limitId === 'string' ? { limitId: f.limitId } : {}), ...(typeof f.resetsAt === 'number' && Number.isFinite(f.resetsAt) ? { resetsAt: f.resetsAt } : {}) }
    out.status = 'failed'
  }
  return out
}

/** Plain words for a picture that wasn't made (shown in the thread). resetsAt: seconds since 1970 (Codex's). */
export function imageFailureText(info: Pick<ImageGenerationInfo, 'failure' | 'fileOnly'> | null, now = Date.now()): string {
  if (info?.failure?.kind === 'usageLimitExceeded') {
    const at = info.failure.resetsAt
    if (at && at * 1000 > now) {
      const d = new Date(at * 1000)
      const sameDay = new Date(now).toDateString() === d.toDateString()
      const when = `${two(d.getHours())}:${two(d.getMinutes())}${sameDay ? '' : ` on ${d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}`}`
      return `ChatGPT couldn’t make the picture: this plan’s picture allowance is used up until ${when}. Pictures use the allowance faster than text.`
    }
    return 'ChatGPT couldn’t make the picture: this plan’s picture allowance is used up for now. Pictures use the allowance faster than text.'
  }
  if (info?.fileOnly) return 'ChatGPT made a picture, but Codex kept it only in its own store, so it couldn’t be saved in the project.'
  return 'ChatGPT couldn’t make the picture this time.'
}

/** What a thread shows under a saved picture: the request shortened (or nothing). */
export function imageCaption(prompt: string | undefined): string {
  const t = String(prompt ?? '').replace(/\s+/g, ' ').trim()
  return t.length > 160 ? `${t.slice(0, 159)}…` : t
}

// ---- The generate_image tool (Claude threads) ----

// Its answer names the saved file on one line of its own, so the chat finds the picture again from the tool's
// result (live and after a reload) without any other record.
export const SAVED_LINE = 'Saved picture: '

export function generateImageResultText(rel: string, full: string): string {
  return `${SAVED_LINE}${rel}\nFull path: ${full}\nIt is shown in the thread already: don't add it as a Markdown image. Copy it elsewhere if needed; keep this file.`
}

// A picture browser_make_image saved (src/shared/googlePictures.ts): inside the project, in a folder it was given
// (default generated-images/<words>/), no hidden or '..' parts.
const isSavedPicturePath = (rel: string): boolean =>
  /^[A-Za-z0-9_-][A-Za-z0-9 _./-]{0,300}\.(png|jpg|webp|gif)$/.test(rel) && !rel.split('/').some((p) => !p || p === '..' || p.startsWith('.'))

/** The saved picture a generate_image (or browser_make_image) result names, or null. */
export function generatedImageOfToolOutput(name: string | undefined, output: string | undefined): string | null {
  if (!name || !output) return null
  const google = /(?:^|__)browser_make_image$/.test(name)
  if (!google && !/(?:^|__)generate_image$/.test(name)) return null
  const m = new RegExp(`^${SAVED_LINE}(\\S+)$`, 'm').exec(output)
  return m && (google ? isSavedPicturePath(m[1]) : isGeneratedImagePath(m[1])) ? m[1] : null
}

/** The request a generate_image step was given (its input JSON's prompt; browser_make_image's request), or undefined. */
export function generateImagePromptOf(input: string | undefined): string | undefined {
  if (!input) return undefined
  try {
    const v = JSON.parse(input)
    const asked = typeof v?.prompt === 'string' ? v.prompt : v?.request
    return typeof asked === 'string' && asked.trim() ? asked.trim().slice(0, PROMPT_KEEP) : undefined
  } catch {
    return undefined
  }
}

// Why the tool can't be used right now (null: it can), in plain words.
// why: the plain reason it can't, when known (Evani.App's own credit guard stopped credits there, say: TOOL-24).
export function generateImageBlocked(o: { connected: boolean; paused?: boolean; why?: string }): string | null {
  if (!o.connected) return 'ChatGPT isn’t connected in Evani.App, so no picture was made. Connect a ChatGPT account under Settings › Accounts, then ask again.'
  if (o.paused && o.why) return `The ChatGPT account can’t make pictures right now, so no picture was made: ${o.why.replace(/[.s]+$/, '')}. Try again once it has room.`
  if (o.paused) return 'The ChatGPT account is paused or out of allowance right now, so no picture was made. Try again once it has room.'
  return null
}

// When the subscription couldn't make a picture (generateImageCore.ts): the agent says so and offers the other ways (TOOL-24).
export const PICTURE_ALTERNATIVE =
  ' Tell the owner plainly that the ChatGPT subscription couldn’t make it, and offer another way: Evani Cloud pictures (cloud_media_models; each use needs their Approve) or trying later. A paid OpenAI API key only if the owner picks it on a card, never on your own (TOOL-24).'
export const PICTURE_TIMED_OUT = 'ChatGPT took too long (over 6 minutes) and was stopped before the picture was made.'

export const GENERATE_IMAGE_DESCRIPTION =
  'Make a picture with OpenAI through the signed-in ChatGPT subscription (OpenAI’s image model; no API key is read or charged). It runs one picture request on the ChatGPT sign-in connected in Evani.App (it uses that plan’s allowance, faster than text), saves it in this project under generated-images/ as a PNG, shows it in this thread and answers with its path. ' +
  'Only when ChatGPT is connected and this project allows it: the first use asks the user on a card. Give prompt (what the picture shows: subject, style, light, framing); set transparent_background for a cut-out on a transparent background. ' +
  'Calls wait their turn, one picture at a time per sign-in. Not for editing an existing picture.'
