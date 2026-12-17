import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
register('./ts-resolve.mjs', import.meta.url)
const { createMessageQueueStore } = await import('../src/main/messageQueueStoreCore.ts')
const { createQueue } = await import('../src/main/queue.ts')
const { writeFileAtomicSync } = await import('../src/main/atomicWriteCore.ts')
const { createSaveReceipts } = await import('../src/main/saveQueueCore.ts')

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'evani-queue-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'message-queue.json')
  const events = []
  const open = deps => createMessageQueueStore(() => file, { log: (...args) => events.push(args), ...deps })
  const raw = () => readFileSync(file, 'utf8')
  // Open a separate reader on disk. A migrated root contains only a marker.
  const saved = () => Object.fromEntries(Object.entries(open().load()))
  const copies = () => readdirSync(dir).filter(name => name.startsWith('message-queue.json.unreadable-')).map(name => readFileSync(join(dir, name), 'utf8'))
  return { file, events, open, raw, saved, copies, seed: value => writeFileSync(file, JSON.stringify(value)) }
}

const image = { data: 'AAAA', mediaType: 'image/png' }
const message = (id = 'id') => ({ id, text: 'synthetic input', images: [{ ...image }], createdAt: 123 })
const queue = () => ({ chat: [message()], threads: [] })

test('existing queues round-trip with nested data intact and live view flags removed', t => {
  const f = fixture(t)
  const existing = { ...queue(), directThreads: ['w'], extension: { held: 'preserve' } }
  f.seed({ held: { ...existing, checking: 'stale', heldFor: 'paused', held: true, yoursGo: true, heldStarts: [{}] } })
  const store = f.open()
  assert.deepEqual(store.load().held, existing)
  store.update('held', q => { q.chat[0].text = 'edit'; q.checking = 'live' })
  store.update('second', q => q.chat.push(message('next')))
  assert.deepEqual(f.saved().held, { ...existing, chat: [{ ...message(), text: 'edit' }] })
  assert.equal(f.open().load().second.chat[0].id, 'next')
  store.update('second', q => { q.chat = [] })
  assert.equal(f.saved().second, undefined)
  assert.deepEqual(f.copies(), [])
})

test('partial corruption keeps the whole original and only admits healthy projects', t => {
  const f = fixture(t)
  f.seed({
    healthy: queue(), badThread: { ...queue(), threads: [null] },
    badNotes: { ...queue(), threadNotes: { entries: [42] } },
    badOwner: { chat: [{ ...message(), owner: 'other' }], threads: [] },
    badAttachment: { chat: [{ ...message(), images: 'invalid' }], threads: [] }
  })
  const original = f.raw()
  const store = f.open()
  assert.deepEqual(Object.keys(store.load()), ['healthy'])
  assert.deepEqual(f.copies(), [original])
  store.update('healthy', q => q.chat.push(message('second')))
  assert.equal(f.open().load().healthy.chat.length, 2)
  assert.deepEqual(f.copies(), [original])
  assert.deepEqual(f.events, [['queue-damaged', { affectedProjects: 4 }]])
})

test('a cut file is preserved and stale snapshots are never replayed as queued work', t => {
  const f = fixture(t)
  const cut = '{"private-fixture":'
  writeFileSync(f.file, cut)
  for (const suffix of ['.last-good', '.999.1.tmp']) writeFileSync(f.file + suffix, JSON.stringify({ old: queue() }))
  const store = f.open()
  assert.deepEqual(Object.keys(store.load()), [])
  store.update('new', q => q.chat.push(message()))
  assert.deepEqual(Object.keys(f.saved()), ['new'])
  assert.deepEqual(f.copies(), [cut])
  assert.doesNotMatch(JSON.stringify(f.events), /private-fixture/)
})

test('no edits overwrite an unpreserved or newer-format queue', t => {
  const f = fixture(t)
  for (const raw of ['{broken', '{"version":2,"queues":{}}']) {
    writeFileSync(f.file, raw)
    const store = f.open({ preserve: () => null })
    assert.deepEqual(Object.keys(store.load()), [])
    assert.throws(() => store.update('alpha', () => assert.fail()), /unavailable/)
    assert.equal(f.raw(), raw)
  }
})

test('failed edits and failed atomic replacements never publish a partial queue', t => {
  const f = fixture(t)
  f.seed({ alpha: queue() })
  const store = f.open({
    write: (file, text) => writeFileAtomicSync(file, text, { rename: () => { throw Error('disk full') } })
  })
  const before = store.load()
  assert.throws(() => store.update('alpha', q => {
    q.chat[0].text = 'edit'
    q.chat[0].images[0].data = 'changed'
    q.chat.push(message('second'))
  }), /disk full/)
  assert.throws(() => store.update('alpha', q => {
    q.chat.length = 0
    throw Error('invalid edit')
  }), /invalid edit/)
  assert.deepEqual(before.alpha, queue())
  assert.deepEqual(store.load().alpha, f.saved().alpha)
  assert.deepEqual(f.open().load().alpha, queue())
})

function controller(store, overrides = {}) {
  let seq = 0
  return createQueue({
    queues: store.load, update: store.update, newId: () => 'q' + ++seq, now: () => 200,
    chat: () => ({ connected: true, open: true, busy: false }),
    send: () => assert.fail('unexpected delivery'),
    run: () => null, emit: () => {}, every: () => () => {}, ...overrides
  })
}

test('direct helper input interrupted in flight is held across restarts until explicit retry', async t => {
  const f = fixture(t)
  f.seed({ p: { chat: [], threads: [{ ...message(), mode: 'steer', state: 'sent', agentId: 'w', direct: true, owner: 'thread', byYou: true }] } })
  const sent = []
  const direct = async (project, agent, messages) => {
    sent.push([project, agent, messages.map(m => m.id)])
    return { state: 'sent' }
  }
  for (let i = 0; i < 2; i++) {
    const c = controller(f.open(), { direct })
    await c.resumeThreads('p')
    await c.ready('p')
    assert.equal(f.saved().p.threads[0].waitingFor, 'retry')
    assert.deepEqual(sent, [])
  }
  const c = controller(f.open(), { direct })
  await c.retryThreadMessage('p', 'id')
  assert.deepEqual(sent, [['p', 'w', ['id']]])
})

test('only a durable snapshot covering a change can release its receipts', () => {
  const receipts = createSaveReceipts()
  const released = []
  receipts.afterSave(() => released.push('already saved'))
  receipts.changed()
  const first = receipts.snapshot()
  receipts.afterSave(() => released.push('first'))
  receipts.changed()
  receipts.afterSave(() => released.push('second'))
  first()
  assert.deepEqual(released, ['already saved', 'first'])
  const slow = receipts.snapshot()
  receipts.changed()
  receipts.afterSave(() => released.push('quit'))
  receipts.snapshot()() // final synchronous save overtakes a slow callback
  slow()
  assert.deepEqual(released, ['already saved', 'first', 'second', 'quit'])
})

test('a queued message stays recoverable until the matching outbox save completes', async t => {
  const f = fixture(t)
  f.seed({ p: { ...queue(), chat: [message('a'), message('b')] } })
  const receipts = createSaveReceipts()
  const delivered = []
  const c = controller(f.open(), {
    send: () => {
      // Simulate a restart at the exact handoff, before the next store has saved.
      const disk = f.open().load().p
      assert.equal(disk.skipped[0].interrupted, true)
      assert.ok(!disk.chat.some(m => m.id === disk.skipped[0].id))
      delivered.push(disk.skipped[0].id)
      receipts.changed()
    },
    afterStateSaved: receipts.afterSave
  })
  await c.ready('p')
  const older = receipts.snapshot()
  assert.deepEqual(c.getQueue('p').chat.map(m => m.id), ['b'])
  await c.restoreSkipped('p', 'a') // still handing off, so an early tap does nothing
  assert.deepEqual(delivered, ['a'])
  await c.sendNow('p', 'b')
  assert.deepEqual(delivered, ['a', 'b'])
  assert.equal(f.saved().p.skipped.length, 2)
  older()
  assert.deepEqual(f.saved().p.skipped.map(m => m.id), ['b'])
  receipts.snapshot()()
  assert.deepEqual(f.saved(), {})
})

test('an interrupted handoff needs an explicit restore and preserves its attachments and origin', async t => {
  const f = fixture(t)
  f.seed({ p: { chat: [{ ...message(), byYou: true, owner: 'phone', workerModelJob: 'binding' }], threads: [] } })
  const sent = []
  const before = controller(f.open(), { send: (...args) => sent.push(args), afterStateSaved: () => {} })
  await before.ready('p')
  const after = controller(f.open(), { send: (...args) => sent.push(args) })
  await after.ready('p')
  assert.equal(sent.length, 1)
  const [held] = after.getQueue('p').skipped
  assert.match(held.reason, /Check the conversation/)
  await after.restoreSkipped('p', held.id)
  await after.restoreSkipped('p', held.id)
  await after.ready('p')
  assert.equal(sent.length, 2)
  assert.deepEqual(sent[1], sent[0])
  assert.equal(f.saved().p.skipped[0].restoredAt, 200)
  assert.equal(f.saved().p.chat.length, 0)
})

test('a failed reservation never sends, and a failed final save cannot replay a send', async t => {
  for (const failAt of [1, 2]) {
    const f = fixture(t)
    f.seed({ p: queue() })
    f.open().update('p', () => {}) // fault only the handoff and cleanup, after migration
    let writes = 0, sends = 0, notes = 0
    const store = f.open({ write(file, text) {
      if (++writes === failAt) throw Error('disk full')
      writeFileAtomicSync(file, text)
    } })
    const c = controller(store, { send: () => sends++, onSkipped: () => notes++ })
    if (failAt === 1) {
      await assert.rejects(c.sendNow('p', 'id'), /disk full/)
      assert.equal(sends, 0)
      assert.deepEqual(c.getQueue('p').chat, queue().chat)
      assert.deepEqual(f.saved().p, queue())
    } else {
      await c.ready('p')
      await c.ready('p')
      await controller(f.open()).ready('p')
      assert.equal(sends, 1)
      assert.equal(notes, 1)
      assert.equal(f.saved().p.skipped[0].id, 'id')
    }
  }
})

test('a thrown dispatch keeps the uncertain message and never resends it automatically', async t => {
  const f = fixture(t)
  f.seed({ p: queue() })
  const notes = []
  const c = controller(f.open(), {
    send: () => { throw Error('engine unavailable') },
    onSkipped: (project, m) => notes.push([project, m.id])
  })
  await assert.rejects(c.sendNow('p', 'id'), /engine unavailable/)
  assert.deepEqual(notes, [['p', 'id']])
  const after = controller(f.open())
  await after.ready('p')
  assert.equal(after.getQueue('p').skipped[0].byYou, true)
})

test('manual recovery cannot bypass the original submission scope', async t => {
  const f = fixture(t)
  f.seed({ p: { chat: [], threads: [], skipped: [{
    ...message(), interrupted: true, skippedAt: 1, reason: 'unconfirmed', submissionId: 'stale'
  }] } })
  const c = controller(f.open())
  await assert.rejects(c.restoreSkipped('p', 'id'), /original conversation/)
  assert.equal(c.getQueue('p').skipped[0].restoredAt, undefined)
  assert.equal(c.getQueue('p').chat.length, 0)
})

test('real settings saves release queued entries after a quit flush or background write', { timeout: 30000 }, async t => {
  const f = fixture(t)
  // The Node module hook supplies the Electron stand-in. Point every profile
  // path at this test's folder before the desktop store first initializes.
  const { app } = await import('electron')
  const getPath = app.getPath
  const dir = dirname(f.file)
  app.getPath = key => key === 'userData' ? dir : join(dir, key)
  const store = await import('../src/main/store.ts')
  const { saveThread } = await import('../src/main/saveThreadCore.ts')
  const settings = () => JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
  const c = controller({ load: store.getMessageQueues, update: store.updateMessageQueue }, {
    afterStateSaved: store.afterStateSaved,
    send(project, text, images, options) {
      assert.equal(f.saved().p.skipped[0].interrupted, true)
      const job = { id: text, project, owner: 'test', model: 'fixture', current: 'test', estimate: 0, automatic: false }
      store.updateState(state => {
        state.claudeDispatches ??= []
        state.claudeDispatches.push({ job, text, images, options, state: 'pending' })
      })
    }
  })
  const send = async id => {
    store.updateMessageQueue('p', q => q.chat.push({ ...message(id), text: id, byYou: true }))
    await c.ready('p')
    assert.equal(f.saved().p.skipped[0].text, id)
  }
  try {
    await send('first')
    await new Promise(resolve => store.afterStateSaved(resolve))
    assert.deepEqual(f.saved(), {})
    assert.equal(settings().claudeDispatches[0].text, 'first')
    await send('second')
    assert.equal(store.flushState({ limitMs: 15000, quitting: true }), 'written')
    assert.deepEqual(f.saved(), {})
    assert.deepEqual(settings().claudeDispatches.map(row => row.text), ['first', 'second'])
  } finally {
    if (store.settingsSaveBehind()) store.flushState({ limitMs: 15000, quitting: true })
    await saveThread().close()
    app.getPath = getPath
  }
})
