// Codex echoes the pictures sent with a turn in its userMessage. The text budget also
// covers the rest of the envelope. Only recognised picture fields get extra room, never
// requests for approval, commands, ordinary output, or arbitrary data URLs in a prompt.
import { MAX_IMAGE_BYTES, MAX_SENT_IMAGES } from '../shared/imageAttach'
import { imageBlocks } from './chatImages'

export const CODEX_TEXT_LIMIT = 8_000_000
export const CODEX_FRAME_LIMIT = CODEX_TEXT_LIMIT + MAX_SENT_IMAGES * MAX_IMAGE_BYTES

const encoded = (data: unknown): number =>
  typeof data === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(data) ? data.length : 0

function pictureSize(item: any): number {
  let total = 0
  if (item?.type === 'userMessage' && Array.isArray(item.content)) {
    for (const part of item.content) {
      if (part?.type !== 'image' || typeof part.url !== 'string') continue
      const prefix = /^data:image\/(?:png|jpe?g|gif|webp);base64,/.exec(part.url)
      if (prefix) total += encoded(part.url.slice(prefix[0].length))
    }
  } else if (item?.type === 'mcpToolCall') {
    for (const img of imageBlocks(item.result?.content)) total += encoded(img.data)
  } else if (item?.type === 'imageGeneration') {
    total += encoded(item.result)
  }
  return total
}

function turnSize(turn: any): number {
  let total = 0
  if (Array.isArray(turn?.items)) for (const item of turn.items) total += pictureSize(item)
  return total
}

// Called only for a complete line over the normal limit. Match responses to the method
// Evani sent, not just the presence of a field named "result".
export function withinPictureBudget(size: number, message: any, replyTo?: string): boolean {
  if (size > CODEX_FRAME_LIMIT || !message || typeof message !== 'object') return false
  let pictures = 0
  if ('method' in message) {
    if ('id' in message) return false
    if (message.method === 'item/started' || message.method === 'item/completed') pictures = pictureSize(message.params?.item)
    if (message.method === 'turn/started' || message.method === 'turn/completed') pictures = turnSize(message.params?.turn)
  } else if (!message.error) {
    if (replyTo === 'turn/start') pictures = turnSize(message.result?.turn)
    if (Array.isArray(message.result?.data)) {
      if (replyTo === 'thread/turns/list') for (const turn of message.result.data) pictures += turnSize(turn)
      if (replyTo === 'thread/items/list') for (const entry of message.result.data) pictures += pictureSize(entry?.item)
    }
  }
  return size - pictures <= CODEX_TEXT_LIMIT
}
