// Stage 6 T6 (docs/refactor/stage6-tools.md 4.6, MODELS-047): a picture a tool returns, for a model that can't see
// pictures. The picture is never dropped: it is saved in the project's screenshots folder (.evani/shots/pictures, cleared
// after a day) and, where a model that can see is available, described by it in a few plain sentences ("A picture:
// described by Claude because Qwen 3B can't see pictures: … Saved at …"); with no such model, the result says so and
// gives the file's path. Only for sessions whose record says they can't see (capabilitySessions.ts wraps the tools that
// return pictures); every other session gets the picture as it is.

import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

// Describes one saved picture with a model that can see, or null (none available, it failed, or it was cancelled).
export type PictureDescriber = (file: string, o: { projectId?: string; cwd: string; signal?: AbortSignal }) => Promise<{ text: string; by: string } | null>
let describer: PictureDescriber | null = null
export function setPictureDescriber(fn: PictureDescriber | null): void {
  describer = fn
}

interface Block { type: string; text?: string; data?: string; mimeType?: string; [k: string]: unknown }
interface Result { content?: Block[]; isError?: boolean; [k: string]: unknown }

const EXT: Readonly<Record<string, string>> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** Saves a picture block where the project keeps screenshots; its path, or null when it couldn't be saved. */
export function savePicture(cwd: string, tool: string, block: Block): string | null {
  try {
    const dir = path.join(cwd, '.evani', 'shots', 'pictures')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `${tool.replace(/[^a-z0-9_-]+/gi, '-')}-${Date.now()}-${randomBytes(3).toString('hex')}.${EXT[String(block.mimeType).toLowerCase()] ?? 'png'}`)
    fs.writeFileSync(file, Buffer.from(String(block.data ?? ''), 'base64'))
    return file
  } catch {
    return null
  }
}

/** A tool's result with each picture turned into words for a model that can't see (a new result; the old one unchanged). */
export async function picturesInWords(out: Result, o: { model: string; cwd: string; tool: string; projectId?: string; signal?: AbortSignal }): Promise<Result> {
  const content = Array.isArray(out?.content) ? out.content : null
  if (!content || !content.some((b) => b?.type === 'image')) return out
  const next: Block[] = []
  for (const b of content) {
    if (b?.type !== 'image') { next.push(b); continue }
    const file = savePicture(o.cwd, o.tool, b)
    const where = file ? ` Saved at ${file}.` : ''
    let said: { text: string; by: string } | null = null
    if (file && describer) {
      try { said = await describer(file, { cwd: o.cwd, ...(o.projectId ? { projectId: o.projectId } : {}), ...(o.signal ? { signal: o.signal } : {}) }) } catch { said = null }
    }
    next.push({ type: 'text', text: said?.text?.trim()
      ? `A picture: described by ${said.by} because ${o.model} can’t see pictures: ${clip(said.text.trim().replace(/\s+/g, ' '), 1200)}${where}`
      : `A picture: ${o.model} can’t see pictures and no model that can is available now, so it wasn’t described.${where || ' It couldn’t be saved.'} If the step needs someone to judge it, call hand_off with needs "pictures".` })
  }
  return { ...out, content: next }
}

/** A tool definition whose handler turns pictures into words (the definition is copied, never changed). */
export function withPictureWords<T extends { name: string; handler?: (...a: any[]) => any }>(t: T, o: { model: string; cwd: string; projectId?: string }): T {
  if (typeof t.handler !== 'function') return t
  const handler = t.handler
  return { ...t, handler: async (args: unknown, extra: { signal?: AbortSignal } | undefined) => picturesInWords(await handler(args, extra), { ...o, tool: t.name, ...(extra?.signal ? { signal: extra.signal } : {}) }) }
}
