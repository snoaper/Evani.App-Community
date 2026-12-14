// Pictures attached to a message for Claude, the same in every box that talks to
// an AI (the chat, threads, Next steps, the brief card, App Studio, the Browser,
// card comments, EVANI AI...). The renderer's useImageAttach hook does paste,
// drop, the + picker, thumbnails and the remove button, and shrinks big pictures
// on a canvas (imageShrink.ts); this file holds the rules both sides share, so the
// limits and the plain-words errors are the same everywhere and Node tests can
// load it. No runtime imports.
//
// Limits (decided): up to 5 pictures a message, each at most about 2000 px on its
// longest side, PNG / JPEG / GIF / WebP only, and under the API's 5 MB a picture.

import type { ImageAttachment } from './types'

export const MAX_IMAGES = 5
export const MAX_SIDE = 2000
// The Messages API refuses a picture over 5 MB (counted on its base64 text).
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
const IMAGE_EXT: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }

// A file as the box sees it (from paste, drop or the picker).
export interface PickedFile {
  name: string
  type: string // the browser's guess, '' when unknown
  size?: number
}

// The media type to send a file as, or '' when it isn't a picture Claude takes.
export function pictureType(file: Pick<PickedFile, 'name' | 'type'>): string {
  const type = (file.type || '').toLowerCase()
  if (IMAGE_TYPES.includes(type)) return type
  if (type && type !== 'application/octet-stream') return ''
  return IMAGE_EXT[(file.name || '').toLowerCase().split('.').pop() ?? ''] ?? ''
}

const quoted = (name: string) => `“${name || 'pasted file'}”`
function names(list: string[]): string {
  const q = list.map(quoted)
  return q.length <= 2 ? q.join(' and ') : `${q.slice(0, 2).join(', ')} and ${q.length - 2} more`
}

// Which of these files to take, given `have` pictures already attached, and a
// plain-words line for each kind of file left out (nothing is dropped silently).
export function planAdd(have: number, files: PickedFile[], max = MAX_IMAGES): { take: { index: number; mediaType: string }[]; errors: string[] } {
  const take: { index: number; mediaType: string }[] = []
  const notPictures: string[] = []
  const tooMany: string[] = []
  files.forEach((f, index) => {
    const mediaType = pictureType(f)
    if (!mediaType) notPictures.push(f.name)
    else if (have + take.length >= max) tooMany.push(f.name)
    else take.push({ index, mediaType })
  })
  const errors: string[] = []
  if (notPictures.length)
    errors.push(`${names(notPictures)} ${notPictures.length === 1 ? 'isn’t a picture' : 'aren’t pictures'}, so ${notPictures.length === 1 ? 'it wasn’t' : 'they weren’t'} added. Only PNG, JPEG, GIF or WebP pictures can go with a message.`)
  if (tooMany.length) errors.push(`Only ${max} pictures can go with one message, so ${names(tooMany)} ${tooMany.length === 1 ? 'wasn’t' : 'weren’t'} added.`)
  return { take, errors }
}

// The size to draw a picture at so its longest side is at most `max`.
export function scaledSize(width: number, height: number, max = MAX_SIDE): { width: number; height: number; scaled: boolean } {
  const longest = Math.max(width, height)
  if (!(longest > max)) return { width, height, scaled: false }
  const k = max / longest
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)), scaled: true }
}

// What to save a shrunk picture as: PNG keeps screenshots sharp and see-through
// parts see-through; photos (JPEG, or anything without transparency that isn't a PNG) go as JPEG.
export function shrinkType(sourceType: string, hasAlpha: boolean): 'image/png' | 'image/jpeg' {
  if (hasAlpha) return 'image/png'
  return sourceType === 'image/png' ? 'image/png' : 'image/jpeg'
}

// How big a picture is as the API counts it (its base64 text).
export const base64Bytes = (data: string) => data.length

export const tooLargeError = (name: string) =>
  `${quoted(name)} is too large to send, even made smaller. Try a smaller picture or a screenshot of part of it.`
export const unreadableError = (name: string) => `${quoted(name)} couldn’t be opened as a picture, so it wasn’t added.`

// Pictures arriving over IPC, checked before they go to Claude. Throws a plain
// error instead of dropping any (the box shows it and keeps your message).
export function checkImages(raw: unknown, max = MAX_IMAGES): ImageAttachment[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error('Those pictures couldn’t be read, so nothing was sent.')
  if (raw.length > max) throw new Error(`Only ${max} pictures can go with one message. Remove ${raw.length - max} and send again.`)
  return raw.map((img, i) => {
    if (!img || typeof img.data !== 'string' || !img.data || !IMAGE_TYPES.includes(img.mediaType))
      throw new Error(`Picture ${i + 1} isn’t a PNG, JPEG, GIF or WebP picture, so nothing was sent.`)
    if (base64Bytes(img.data) > MAX_IMAGE_BYTES) throw new Error(`Picture ${i + 1} is too large to send (over 5 MB). Remove it and try a smaller one.`)
    return { mediaType: img.mediaType, data: img.data }
  })
}

// The Messages API blocks for these pictures, in order.
export function imageBlocks(images: ImageAttachment[]): { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }[] {
  return images.map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } }))
}

// A user message's content: just the text when there are no pictures (the same
// shape as before pictures could go), otherwise the pictures then the text.
export function userContent(text: string, images: ImageAttachment[] | undefined): string | ({ type: 'text'; text: string } | ReturnType<typeof imageBlocks>[number])[] {
  if (!images?.length) return text
  const blocks: ({ type: 'text'; text: string } | ReturnType<typeof imageBlocks>[number])[] = imageBlocks(images)
  if (text.trim()) blocks.push({ type: 'text', text })
  return blocks
}

// The file ending to save a picture with.
export const pictureExt = (mediaType: string) => ({ 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' })[mediaType] ?? 'png'

// More than one box's pictures can go in one message (yours, plus pinned items and
// quoted pictures in the chat, or several thread messages relayed at once): the
// main process takes up to this many in one send.
export const MAX_SENT_IMAGES = 20

// "1 picture" / "3 pictures", for notes and the chat line.
export const picturesLabel = (n: number) => `${n} picture${n === 1 ? '' : 's'}`
