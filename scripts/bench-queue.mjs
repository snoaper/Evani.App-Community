// Synthetic payloads, local atomic files, no provider or personal profile.
// Keep elapsed time to durability separate from time on the main thread.
import assert from 'node:assert/strict'
import { mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
register('../tests/ts-resolve.mjs', import.meta.url)
const { createMessageQueueStore } = await import('../src/main/messageQueueStoreCore.ts')
const { createQueue } = await import('../src/main/queue.ts')
const { createSaveThread } = await import('../src/main/saveThreadCore.ts')
const { startWriteMeter, stopWriteMeter, writeMeterReport } = await import('../src/main/writeMeterCore.ts')

const message = (id, images = []) => ({ id, text: 'a', createdAt: 123, images })
const queue = item => ({ chat: [item], threads: [] })
const samples = 9
const writer = createSaveThread()
const round = ms => +ms.toFixed(3)
const median = xs => round([...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)])

// Measure the preparation of previously unseen images, not just edits
// after the image index is warm. Opening a legacy file is timed separately.
async function firstSave(mib, legacy) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'evani-queue-first-'))
  try {
    const file = join(temp.path, 'message-queue.json')
    const images = Array.from({ length: mib / 4 }, (_, i) => ({
      mediaType: 'image/png', data: String.fromCharCode(65 + i).repeat(4 * 1024 * 1024)
    }))
    const item = message('one', images)
    if (legacy) writeFileSync(file, JSON.stringify({ target: queue(item) }))
    let posted = false
    const store = createMessageQueueStore(() => file, { writer: { writeBatch(parts, retire) {
      const job = writer.writeBatch(parts, retire)
      posted = true
      return job
    } } })
    const opened = performance.now()
    store.load()
    const start = performance.now()
    const save = store.updateAsync('target', q => {
      if (legacy) q.chat[0].text = 'edit'
      else q.chat.push(item)
    }).finally(() => { posted = true })
    const returned = performance.now()
    let prev = returned, turns = 0, longest = returned - start
    while (!posted) {
      await tick()
      const now = performance.now()
      longest = Math.max(longest, now - prev)
      prev = now
      turns++
    }
    await save
    const durable = performance.now()
    assert.ok(turns > 0)
    assert.deepEqual(createMessageQueueStore(() => file).load().target.chat[0].images, images)
    return {
      attachmentMiB: mib, legacy, openMs: round(start - opened), submitMs: round(returned - start),
      preparationTurns: turns, longestPreparationTurnMs: round(longest), durableMs: round(durable - start)
    }
  } finally { temp.remove() }
}
async function measure(mib, sameProject = false) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'evani-queue-bench-'))
  try {
    const file = join(temp.path, 'message-queue.json')
    const saved = { target: queue(message('one')) }
    for (let i = 0; i < 8; i++) {
      const images = mib ? [{ mediaType: 'image/png', data: String.fromCharCode(65 + i).repeat(mib * 1024 * 1024 / 8) }] : []
      const row = message('other-' + i, images)
      if (sameProject) saved.target.chat.push(row)
      else saved[row.id] = queue(row)
    }
    writeFileSync(file, JSON.stringify(saved))
    const store = createMessageQueueStore(() => file, { writer })
    let sent = 0
    const c = createQueue({
      queues: store.load, update: store.update, updateAsync: store.updateAsync, saving: store.saving,
      chat: () => ({ busy: false, connected: true, open: true }), run: () => null,
      send: () => { ++sent }, emit() {}, every: () => () => {}, now: Date.now
    })
    await c.edit('target', 'one', 'b') // warm up and migrate, outside the measurements
    const main = [], elapsed = []
    for (let n = 0; n < samples; n++) {
      await tick()
      const start = performance.now()
      const save = c.edit('target', 'one', n % 2 ? 'b' : 'a')
      main.push(performance.now() - start)
      await save
      elapsed.push(performance.now() - start)
    }
    // Count bytes separately. Instrumentation may itself serialize data.
    startWriteMeter()
    await c.edit('target', 'one', 'b')
    const edit = writeMeterReport()
    assert.equal(edit.rows.length, 1)
    assert.equal(edit.rows[0].calls, 1)
    assert.ok(edit.rows[0].file.endsWith('.json'))
    startWriteMeter()
    await c.sendNow('target', 'one')
    const handoff = writeMeterReport()
    assert.equal(sent, 1)
    assert.ok(handoff.rows.every(r => r.file.endsWith('.json')))
    const disk = createMessageQueueStore(() => file).load()
    assert.ok(!disk.target?.chat.some(m => m.id === 'one'))
    assert.equal(sameProject ? disk.target.chat.length : Object.keys(disk).length, 8)
    return {
      placement: sameProject ? 'same project' : 'other projects', attachmentMiB: mib,
      bytesPerEdit: edit.bytes, medianMainMs: median(main), maxMainMs: round(Math.max(...main)),
      medianDurableMs: median(elapsed), maxDurableMs: round(Math.max(...elapsed)),
      writesPerSendNow: handoff.rows.reduce((n, r) => n + r.calls, 0), bytesPerSendNow: handoff.bytes
    }
  } finally {
    stopWriteMeter()
    temp.remove()
  }
}

try {
  const rows = []
  for (const mib of [0, 2, 8, 16]) rows.push(await measure(mib))
  rows.push(await measure(16, true))
  const initial = []
  for (const mib of [16, 64]) for (const legacy of [false, true]) initial.push(await firstSave(mib, legacy))
  console.log(JSON.stringify({ node: process.version, os: process.platform, samplesPerSize: samples, rows, initial }, null, 2))
} finally { await writer.close() }
