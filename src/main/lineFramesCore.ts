import { StringDecoder } from 'node:string_decoder'

// Newline RPC framing for screenshot/tree responses. Scan each incoming chunk
// once, join a completed line once, and preserve UTF-8 characters split by pipes.
// The cap applies to complete lines too, including many lines in one chunk.
export function createLineFrames(maxChars: number, receive: (line: string) => void) {
  let decoder = new StringDecoder('utf8')
  let parts: string[] = []
  let tail = ''
  let length = 0
  let skipping = false
  const reset = () => { parts = []; tail = ''; length = 0 }
  return {
    feed(chunk: string | Buffer): void {
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
      let start = 0
      while (start < text.length) {
        const end = text.indexOf('\n', start)
        const until = end < 0 ? text.length : end
        if (!skipping) {
          const part = text.slice(start, until)
          length += part.length
          if (length > maxChars) { reset(); skipping = true }
          else if (part) {
            tail += part
            // Bound fragment overhead even if the peer writes one byte at a time.
            if (tail.length >= 64 * 1024) { parts.push(tail); tail = '' }
          }
        }
        if (end < 0) return
        if (skipping) { skipping = false; reset() }
        else {
          if (tail) parts.push(tail)
          const line = parts.join('').trim()
          reset()
          if (line) receive(line)
        }
        start = end + 1
      }
    },
    clear(): void { reset(); skipping = false; decoder = new StringDecoder('utf8') }
  }
}
