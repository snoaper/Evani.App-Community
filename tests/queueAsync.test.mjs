import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
register('./ts-resolve.mjs', import.meta.url)
const { createMessageQueueStore } = await import('../src/main/messageQueueStoreCore.ts')
const { createQueue } = await import('../src/main/queue.ts')
const { createSaveThread } = await import('../src/main/saveThreadCore.ts')
const { beforeLaunch } = await import('../src/main/threadReceiptCore.ts')

const picture = { mediaType: 'image/png', data: 'YWJjZA==' }
const message = (id = 'a') => ({ id, text: id, createdAt: 123, images: [picture] })
function setup(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'evani-async-queue-'))
  const marker = join(dir, 'message-queue.json')
  const gate = new Int32Array(new SharedArrayBuffer(4))
  const writer = createSaveThread({ testGate: gate.buffer })
  const pause = () => Atomics.store(gate, 0, 1)
  const release = () => { Atomics.store(gate, 0, 0); Atomics.notify(gate, 0) }
  t.after(async () => {
    release()
    await writer.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const open = () => createMessageQueueStore(() => marker, { writer })
  const store = open()
  const disk = () => open().load().p
  const sent = []
  let now = 100
  const c = createQueue({
    queues: store.load, update: store.update, updateAsync: store.updateAsync, saving: store.saving,
    newId: () => 'id' + ++now, now: () => ++now,
    chat: () => ({ busy: false, connected: true, open: true }), run: () => ({ title: 'w', working: false }),
    emit() {}, every: () => () => {},
    send: (project, text, images) => sent.push({ project, text, images, snapshot: disk() }),
    ...overrides
  })
  const seed = (...rows) => store.update('p', q => q.chat.push(...rows))
  return { c, seed, store, disk, sent, pause, release, gate, writer }
}

test('the first ready event during a stalled edit waits for the committed text, including two overlapping edits', async t => {
  const { c, seed, disk, sent, pause, release } = setup(t)
  seed(message())
  pause()
  const edit = c.edit('p', 'a', 'one')
  const second = c.edit('p', 'a', 'two')
  const ready = c.ready('p')
  await tick()
  assert.equal(disk().chat[0].text, 'a')
  assert.equal(c.getQueue('p').chat[0].text, 'a')
  assert.equal(sent.length, 0)
  release()
  await Promise.all([edit, second, ready])
  assert.equal(sent.length, 1)
  assert.equal(sent[0].text, 'two')
  assert.equal(sent[0].snapshot.skipped[0].text, 'two')
  assert.deepEqual(sent[0].images, [picture])
  assert.equal(disk(), undefined)
})

test('an automatic dispatch stopped during the receipt write restores the message without calling the engine', async t => {
  const { c, seed, disk, sent, pause, release } = setup(t)
  seed(message(), message('b'))
  pause()
  const ready = c.ready('p')
  await tick()
  c.setHoldAll(true)
  release()
  await ready
  assert.deepEqual(disk().chat.map(m => m.id), ['a', 'b'])
  assert.equal(disk().skipped, undefined)
  assert.equal(sent.length, 0)
  await Promise.all([c.sendNow('p', 'a'), c.sendNow('p', 'a')])
  assert.equal(sent.length, 1)
  assert.deepEqual(disk().chat.map(m => m.id), ['b'])
})

test('acknowledgement and completion queue behind a stalled status write without losing either event', async t => {
  const announced = Promise.withResolvers()
  const { c, disk, pause, release, store } = setup(t, {
    direct: async (p, a, messages, current, attempt) => {
      attempt.begin(a)
      pause()
      announced.resolve(attempt.id)
      return { state: 'sent' }
    }
  })
  const sent = c.sendToThread('p', 'w', 'words', 'steer', [picture], true, 'thread')
  const id = await announced.promise
  await tick()
  assert.equal(disk().threads[0].receipt.phase, 'dispatching')
  c.acknowledgeThread('p', 'w', id)
  c.helperFinished('p', 'w', 'done', id)
  assert.equal(disk().threads[0].receipt.phase, 'dispatching')
  release()
  await sent
  await tick()
  while (store.saving('p')) await store.saving('p')
  const final = disk().threads[0]
  assert.equal(final.receipt.phase, 'completed')
  assert.equal(final.state, 'delivered')
  assert.ok(final.deliveredAt <= final.receipt.completedAt)
  assert.equal(final.pictures, 1)
  assert.equal(final.images, undefined)
})

test('a removal in progress prevents an agent from reading the old entry', async t => {
  const { c, seed, disk, sent, pause, release } = setup(t)
  seed(message())
  pause()
  const remove = c.removeQueued('p', 'a')
  const ready = c.ready('p')
  await tick()
  release()
  await Promise.all([remove, ready])
  assert.equal(disk(), undefined)
  assert.equal(sent.length, 0)
})

test('concurrent explicit restores keep one copy, and a delayed outbox receipt clears only its own record', async t => {
  const receipts = []
  const { c, store, disk, sent, pause, release } = setup(t, { afterStateSaved: fn => receipts.push(fn) })
  store.update('p', q => { q.skipped = [{ ...message(), skippedAt: 50, reason: 'needs review', interrupted: true }] })
  pause()
  const a = c.restoreSkipped('p', 'a')
  const b = c.restoreSkipped('p', 'a')
  await tick()
  release()
  await Promise.all([a, b])
  assert.equal(sent.length, 1)
  assert.equal(receipts.length, 1)
  assert.equal(disk().skipped.length, 2)
  assert.equal(c.getQueue('p').skipped.length, 1)
  receipts[0]()
  await store.saving('p')
  assert.equal(disk().skipped.length, 1)
  assert.ok(disk().skipped[0].restoredAt)
})

test('a queued submission only appears after its picture and record are durable, then a pending reorder controls delivery', async t => {
  let busy = true
  const { c, seed, disk, sent, pause, release } = setup(t, { chat: () => ({ busy, open: true, connected: true }) })
  seed(message())
  pause()
  const submit = c.submit('p', 'phone', [picture], 'queue', { byYou: true, owner: 'phone' })
  await tick()
  assert.equal(c.getQueue('p').chat.length, 1)
  release()
  const { chat } = await submit
  assert.equal(chat.length, 2)
  assert.deepEqual(disk().chat[1], chat[1])
  busy = false
  pause()
  const reorder = c.reorder('p', [chat[1].id, 'a'])
  const ready = c.ready('p')
  release()
  await Promise.all([reorder, ready])
  assert.equal(sent[0].text, 'phone')
  assert.deepEqual(disk().chat, [message()])
})

test('two ready events and simultaneous thread input do not race asynchronous reservations', async t => {
  const starts = []
  const { c, seed, disk, sent, pause, release } = setup(t, {
    direct: (p, a, messages, current, attempt) => beforeLaunch(attempt, async guard => {
      guard.begin(a)
      starts.push({ id: guard.id, messages: messages.map(m => m.id), saved: disk().threads[0] })
      return { state: 'sent' }
    })
  })
  seed(message(), message('b'))
  pause()
  const post = () => c.sendToThread('p', 'w', 'words', 'steer', [picture], true, 'thread', { id: 'm' })
  const actions = [c.ready('p'), c.ready('p'), post(), post()]
  await tick()
  assert.equal(starts.length, 0)
  assert.equal(sent.length, 0)
  release()
  await Promise.all(actions)
  assert.equal(sent.length, 1)
  assert.equal(starts.length, 1)
  assert.deepEqual(starts[0].messages, ['m'])
  assert.equal(starts[0].saved.receipt.id, starts[0].id)
  assert.equal(starts[0].saved.waitingFor, 'retry')
  assert.equal(disk().threads[0].receipt.phase, 'sent')
  assert.deepEqual(disk().chat.map(m => m.id), ['b'])
})
