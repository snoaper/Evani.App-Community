// Project sync's reader: the small program that reads a file's content, in a process of its own (syncReaderCore.ts
// starts it and says why; docs/sync-with.md section 4; the Evani Bible's SAFE-41). Nothing but the scan is in it:
// no Electron, no network, no file access. It takes one file at a time on its input (four bytes of length, a line
// of JSON, then the file's bytes) and answers one short line of JSON: a rule's name, a few flags. Never content.
// The texts that travel as messages are read here too (`redact`; review 4, SF-2): the answer is where to cut.
//
// A watch thread ends the whole process when it holds more memory than `--rss-mb` allows, whatever the reading
// thread is busy with. Everything else that bounds it is outside it (its heap cap, its time limit, its PID).

import { Worker } from 'node:worker_threads'
import { inspect, redactCuts, scanContent, type Inspection } from './syncScanCore'
import { newBudget } from './syncDocTextCore'

const rssMb = Number((process.argv.find((a) => a.startsWith('--rss-mb=')) ?? '').slice(9)) || 1536
try {
  new Worker(`const cap = ${rssMb} * 1048576; setInterval(() => { if (process.memoryUsage.rss() > cap) process.kill(process.pid) }, 50)`, { eval: true }).unref()
} catch {}

interface Ask {
  bare: boolean
  plain: boolean
  text: boolean
  redact?: boolean
  bytes: number
  ms: number
}

// A text that travels as a message (an answer, a report, a prompt): where to cut it, and under which rule's name.
// Places only, never what stands there; the places count the characters of the text as these bytes spell it. An
// answer is one short line: a text with more cuts than fit one doesn't travel at all.
const REDACT_CUTS = 400
const REDACT_ANSWER_CHARS = 12_000
function redactAnswer(content: Buffer): Record<string, unknown> {
  try {
    const r = redactCuts(content.toString('utf8'))
    const many = !r.whole && (r.cuts.length > REDACT_CUTS || JSON.stringify(r.cuts).length > REDACT_ANSWER_CHARS)
    const whole = many ? r.cuts[0][2] : r.whole
    return { redact: 1, cuts: whole ? [] : r.cuts, rules: r.rules.slice(0, 40), whole }
  } catch {
    return { redact: 1, cuts: [], rules: ['unchecked'], whole: 'unchecked' }
  }
}

function answer(ask: Ask, content: Buffer): Record<string, unknown> {
  const flat = (r: Inspection): Record<string, unknown> => ({ secret: r.secret, maybe: r.maybe, unchecked: !!r.unchecked, unread: !!r.unread, kind: r.kind })
  if (ask.redact) return redactAnswer(content)
  try {
    if (ask.plain) {
      const found = scanContent(content, ask.bare)
      return { secret: found.secret, maybe: found.maybe, unchecked: false, unread: false, kind: '' }
    }
    // The reading stops itself a little before its time limit, and says so, when it can.
    return flat(inspect(ask.text ? content.toString('utf8') : content, { bare: ask.bare, budget: newBudget({ deadline: Date.now() + Math.max(500, ask.ms - 3000) }) }))
  } catch {
    // Whatever went wrong while reading: it was not read through.
    return { secret: null, maybe: null, unchecked: false, unread: true, kind: '' }
  }
}

let parts: Buffer[] = []
let have = 0
let ask: Ask | null = null
const takeBytes = (n: number): Buffer => {
  const all = parts.length === 1 ? parts[0] : Buffer.concat(parts, have)
  const out = all.subarray(0, n)
  const rest = all.subarray(n)
  parts = rest.length ? [rest] : []
  have = rest.length
  return out
}
process.stdin.on('data', (chunk: Buffer) => {
  parts.push(chunk)
  have += chunk.length
  for (;;) {
    if (!ask) {
      if (have < 4) return
      const first = parts.length === 1 ? parts[0] : Buffer.concat(parts, have)
      parts = [first]
      const len = first.readUInt32BE(0)
      if (len > 4096) process.exit(2)
      if (have < 4 + len) return
      takeBytes(4)
      ask = JSON.parse(takeBytes(len).toString('utf8')) as Ask
    }
    if (have < ask.bytes) return
    const content = takeBytes(ask.bytes)
    const line = JSON.stringify(answer(ask, content))
    ask = null
    process.stdout.write(`${line}\n`)
  }
})
process.stdin.on('end', () => process.exit(0))
process.stdout.write('{"ready":1}\n')
