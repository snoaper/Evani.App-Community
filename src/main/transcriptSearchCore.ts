import fs from 'node:fs'

const CHUNK = 1 << 20

// Does this file contain the text? Read in large pieces with an overlap, never whole (a long conversation's
// transcript can be hundreds of MB). A missing file: false. A file that can't be read: throws (the caller can't tell).
export async function fileHasText(file: string, text: string): Promise<boolean> {
  const needle = Buffer.from(text, 'utf8')
  if (!needle.length) return true
  let handle: fs.promises.FileHandle
  try { handle = await fs.promises.open(file, 'r') }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e }
  try {
    const buffer = Buffer.allocUnsafe(CHUNK + needle.length)
    let carry = 0, position = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, carry, CHUNK, position)
      if (!bytesRead) return false
      position += bytesRead
      const end = carry + bytesRead
      if (buffer.subarray(0, end).indexOf(needle) >= 0) return true
      carry = Math.min(needle.length - 1, end)
      buffer.copy(buffer, 0, end - carry, end)
    }
  } finally { await handle.close() }
}
