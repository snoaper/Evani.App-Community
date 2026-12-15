// Local, synthetic workloads only. Timing varies by machine. Correctness is
// checked here, but the timings are deliberately outside the CI pass criteria.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
register('../tests/ts-resolve.mjs', import.meta.url)

const { ChatInbox } = await import('../src/main/chatRuntime.ts')
const { createSaveQueue } = await import('../src/main/saveQueueCore.ts')
const { writeFileAtomic } = await import('../src/main/atomicWriteCore.ts')
const { startWriteMeter, stopWriteMeter, writeMeterReport } = await import('../src/main/writeMeterCore.ts')
const { pickQueue } = await import('../src/main/remoteApiCore.ts')

async function measure(run) {
  const ms = []
  await run() // warm up
  for (let i = 0; i < 7; i++) {
    await tick()
    const started = performance.now()
    await run()
    ms.push(performance.now() - started)
  }
  ms.sort((a, b) => a - b)
  return { medianMs: +ms[3].toFixed(3), maxMs: +ms[6].toFixed(3) }
}

async function burst(events) {
  const queue = new ChatInbox()
  for (const event of events) queue.push(event)
  queue.close()
  let n = 0
  for await (const event of queue) assert.equal(event.seq, n++)
  assert.equal(n, events.length)
}

// Measure the real coalescer and writer without printing file paths or text.
async function saves(changes) {
  const dir = mkdtempSync(join(tmpdir(), 'evani-bench-'))
  const file = join(dir, 'synthetic.json')
  let version = 0
  let writing
  const queue = createSaveQueue({
    snapshot: () => JSON.stringify({ version, body: 'x'.repeat(128 * 1024) }),
    write: (_, text) => (writing = writeFileAtomic(file, text))
  })
  try {
    const timings = await measure(async () => {
      startWriteMeter()
      for (let i = 0; i < changes; i++) {
        version++
        queue.request('test')
      }
      while (queue.busy().length) await writing
    })
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, version)
    const { rows, bytes } = writeMeterReport()
    return { changes, writes: rows[0].calls, bytes, ...timings }
  } finally {
    queue.settled('test')
    stopWriteMeter()
    rmSync(dir, { recursive: true, force: true })
  }
}

const inbox = []
for (const size of [128, 4096, 32768]) {
  const events = Array.from({ length: size }, (_, seq) => ({ kind: 'tokens', seq }))
  inbox.push({ size, ...await measure(() => burst(events)) })
}

const message = { text: 'synthetic', createdAt: 1, images: [{ data: 'a'.repeat(65536), mediaType: 'image/png' }] }
const rows = size => Array.from({ length: size }, (_, id) => ({ ...message, id: String(id) }))
const source = { chat: rows(20), threads: rows(100), skipped: rows(20) }
let bytes
const remote = await measure(() => {
  const projected = pickQueue(source)
  assert.equal(projected.threads.length, source.threads.length)
  bytes = Buffer.byteLength(JSON.stringify(projected))
})
console.log(JSON.stringify({
  node: process.version, platform: process.platform, arch: process.arch, samples: 7,
  inbox, remoteQueue: { ...remote, bytes }, persistence: await saves(200)
}, null, 2))
