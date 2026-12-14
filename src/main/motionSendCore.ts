// The Motion tab's Send, checked: the words (up to 8000 characters) and the pictures that go with
// them. Pictures follow the same rules as every AI box (src/shared/imageAttach.ts: up to 5, PNG /
// JPEG / GIF / WebP, each under 5 MB), so the tab's composer matches the main chat. Pictures alone
// are a message too ("Please look at the attached picture."). No Electron, so tests can load it.

import { checkImages } from '../shared/imageAttach'
import { sendTag } from '../shared/evaniDevAssets'
import type { ImageAttachment } from '../shared/types'

export const MOTION_MAX_TEXT = 8000

export type MotionSendPlan = { ok: true; typed: string; images: ImageAttachment[] } | { ok: false; error: string }

export function planMotionSend(rawText: unknown, rawImages: unknown): MotionSendPlan {
  let images: ImageAttachment[]
  try {
    images = checkImages(rawImages)
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Those pictures couldn’t be read, so nothing was sent.' }
  }
  const words = String(rawText ?? '').trim().slice(0, MOTION_MAX_TEXT)
  if (!words && !images.length) return { ok: false, error: 'Type a message first.' }
  const typed = words || (images.length === 1 ? 'Please look at the attached picture.' : 'Please look at the attached pictures.')
  return { ok: true, typed, images }
}

// The chat line's tag: who it went to and how many pictures went with it.
export const motionSendTag = (worker: string | undefined, images: ImageAttachment[]): string | undefined => sendTag({ worker, images: images.length })
