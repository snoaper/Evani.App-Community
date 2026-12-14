// Counting the prompts in a conversation file (usageForecast.ts uses it to
// work out what one orchestrator turn costs). The file only grows, so each
// count reads just the bytes added since last time, in chunks, without
// blocking the app. If the file got shorter (rewritten), it's counted again
// from the start. Electron-free so tests can load it.

import fs from 'node:fs'

const CHUNK = 1024 * 1024

// A prompt: a user line that isn't a tool result, a worker's line or a meta note.
export function isPromptLine(line: string): boolean {
  return line.includes('"type":"user"') && !line.includes('"tool_use_id"') && !line.includes('"isSidechain":true') && !line.includes('"isMeta":true')
}

export function countPromptLines(text: string): number {
  let n = 0
  for (const line of text.split('\n')) if (isPromptLine(line)) n++
  return n
}

export interface PromptTally {
  size: number // the file size this tally was made at
  offset: number // where the last complete line ends (the next read starts here)
  prompts: number // prompts in the complete lines before offset
  total: number // prompts, plus the unfinished last line if it is one
}

// Bring a tally up to date with the file at `size` bytes.
export async function updatePromptTally(file: string, size: number, prev?: PromptTally): Promise<PromptTally> {
  const start = prev && size >= prev.offset ? prev : { offset: 0, prompts: 0 }
  let offset = start.offset
  let prompts = start.prompts
  let carry: Buffer = Buffer.alloc(0)
  if (offset < size) {
    const fh = await fs.promises.open(file, 'r')
    try {
      const buf = Buffer.alloc(Math.min(CHUNK, size - offset))
      let pos = offset
      while (pos < size) {
        const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, size - pos), pos)
        if (!bytesRead) break
        pos += bytesRead
        const data = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead)
        const end = data.lastIndexOf(10)
        if (end < 0) {
          carry = Buffer.from(data)
          continue
        }
        prompts += countPromptLines(data.toString('utf8', 0, end))
        offset = pos - data.length + end + 1
        carry = Buffer.from(data.subarray(end + 1))
      }
    } finally {
      await fh.close()
    }
  }
  const partial = carry.length && isPromptLine(carry.toString('utf8')) ? 1 : 0
  return { size, offset, prompts, total: prompts + partial }
}
