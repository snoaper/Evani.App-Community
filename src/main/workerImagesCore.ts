import type { ImageAttachment } from '../shared/types'

// Which of the user's pictures a worker start carries (workerAccount.ts).
// `images` are the pictures of the request this launch is bound to (the user
// message the orchestrator is serving now), never older turns' pictures. A worker
// that can read pictures gets them all, as before. A text-only model starts
// without them unless the task itself is about a picture; then it's refused.

// Words that say the task works from a picture ("match this screenshot",
// "the attached image", "see the mock-up").
const REFERS = /\b(images?|pictures?|pics?|screenshots?|screen ?shots?|screen ?grabs?|screen ?caps?|photos?|photographs?|mock-?ups?|wireframes?|attach(ed|ment|ments)?|reference (image|picture)s?)\b/i

export function taskNeedsImages(task: string, prompt: string): boolean {
  return REFERS.test(`${task}\n${prompt}`)
}

export type WorkerImagesPlan =
  | { ok: true; images: ImageAttachment[]; note?: string }
  | { ok: false; refusal: string }

export const IMAGES_NOT_NEEDED_NOTE = '(The user\'s message had a picture, but this task does not need it, so it was not sent to you.)'

export function workerStartImages(input: { images: ImageAttachment[]; acceptsImages: boolean; task: string; prompt: string; model?: string }): WorkerImagesPlan {
  const images = input.images
  if (!images.length || input.acceptsImages) return { ok: true, images }
  if (!taskNeedsImages(input.task, input.prompt)) return { ok: true, images: [], note: IMAGES_NOT_NEEDED_NOTE }
  return {
    ok: false,
    refusal: `This task needs the user's picture, and ${input.model ? `the ${input.model} model` : 'this model'} can't read pictures. Nothing was started. Start it on a worker that can read pictures (a Claude worker, or a cloud model that accepts images), or start this model on a task that doesn't need the picture.`
  }
}
