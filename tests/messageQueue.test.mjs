import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
register('./ts-resolve.mjs', import.meta.url)
const { createMessageQueueStore } = await import('../src/main/messageQueueStoreCore.ts')
const { createQueue } = await import('../src/main/queue.ts')
const { writeFileAtomicSync } = await import('../src/main/atomicWriteCore.ts')

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'evani-queue-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'message-queue.json')
  const events = []
  const open = deps => createMessageQueueStore(() => file, { log: (...args) => events.push(args), ...deps })
  const raw = () => readFileSync(file, 'utf8')
  const saved = () => JSON.parse(raw())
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
    c.ready('p')
    assert.equal(f.saved().p.threads[0].waitingFor, 'retry')
    assert.deepEqual(sent, [])
  }
  const c = controller(f.open(), { direct })
  await c.retryThreadMessage('p', 'id')
  assert.deepEqual(sent, [['p', 'w', ['id']]])
})
