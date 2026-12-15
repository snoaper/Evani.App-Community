import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
register('./ts-resolve.mjs', import.meta.url)
const { createMessageQueueStore } = await import('../src/main/messageQueueStoreCore.ts')
const { queueRoot, projectKey } = await import('../src/main/queueFilesCore.ts')
const { createSaveThread } = await import('../src/main/saveThreadCore.ts')
const { writeFileAtomicSync } = await import('../src/main/atomicWriteCore.ts')
const { startWriteMeter, stopWriteMeter, writeMeterReport } = await import('../src/main/writeMeterCore.ts')

const image = (data = 'YWJjZA==') => ({ data, mediaType: 'image/png' })
const row = (id = 'a', data) => ({ id, text: 'synthetic input', createdAt: 123, images: [image(data)] })
const queue = (id, data) => ({ chat: [row(id, data)], threads: [] })
const json = file => JSON.parse(readFileSync(file, 'utf8'))
function fixture(t, legacy, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'evani-project-queues-'))
  const marker = join(dir, 'message-queue.json')
  if (legacy !== undefined) writeFileSync(marker, JSON.stringify(legacy))
  const writer = createSaveThread(opts)
  const events = []
  const open = deps => createMessageQueueStore(() => marker, { writer, log: (...args) => events.push(args), ...deps })
  const folder = () => join(queueRoot(marker), json(marker).generation)
  const record = p => join(folder(), projectKey(p) + '.json')
  const images = p => readdirSync(folder()).filter(n => n.startsWith(projectKey(p) + '-') && n.endsWith('.b64')).map(n => join(folder(), n))
  t.after(async () => {
    await writer.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  return { dir, marker, open, folder, record, images, writer, events }
}

test('migration uses one final authority switch, including a failure at every preceding write', t => {
  const original = { a: queue('a'), b: queue('b', 'Zg==') }
  // Backup, two attachment/record pairs, then the marker.
  for (let failAt = 1; failAt <= 6; failAt++) {
    const f = fixture(t, original)
    let step = 0
    const store = f.open({ write(path, text) {
      if (++step === failAt) throw Error('interrupted')
      writeFileAtomicSync(path, text)
    } })
    assert.throws(() => store.update('a', q => { q.chat[0].text = 'edit' }), /interrupted/)
    assert.deepEqual(json(f.marker), original)
    assert.deepEqual(f.open().exportLegacy(), original)
    const recovered = f.open()
    recovered.update('a', q => { q.chat[0].text = 'after restart' })
    assert.equal(json(f.marker).version, 2)
    assert.deepEqual(json(join(f.folder(), 'legacy.json')), original)
    assert.deepEqual(f.open().load().b, original.b)
    assert.deepEqual(f.open().load().a.chat.map(m => m.text), ['after restart'])
    recovered.update('a', q => { q.chat = [] })
    assert.equal(f.open().load().a, undefined)
  }
})

test('interrupted first write with no prior file never authorizes abandoned staged work', t => {
  const f = fixture(t)
  const store = f.open({ write(file, text) {
    if (file === f.marker && text !== '{}') throw Error('interrupted')
    writeFileAtomicSync(file, text)
  } })
  assert.throws(() => store.update('a', q => q.chat.push(row())), /interrupted/)
  assert.deepEqual(f.open().exportLegacy(), {})
  f.open().update('b', q => q.chat.push(row('b')))
  assert.deepEqual(f.open().exportLegacy(), { b: queue('b') })
})

test('one project edit writes one small record and no images, including pictures shared between chat, skip and worker', async t => {
  const huge = 'A'.repeat(2 ** 21)
  const f = fixture(t, { target: queue('a', huge), other: queue('b', 'B'.repeat(2 ** 22)) })
  const store = f.open()
  await store.updateAsync('target', q => {
    q.threads.push({ ...row('w', huge), agentId: 'w', state: 'queued', mode: 'queue' })
    q.skipped = [{ ...row('s', huge), skippedAt: 2, reason: 'review' }]
  })
  assert.equal(f.images('target').length, 1)
  assert.equal(f.images('other').length, 1)
  const before = readFileSync(f.record('other'))
  startWriteMeter()
  try {
    await store.updateAsync('target', q => { q.chat[0].text = 'b' })
    const { rows, bytes } = writeMeterReport()
    assert.deepEqual(rows.map(r => [r.file, r.calls]), [[f.record('target'), 1]])
    assert.ok(bytes < 1024)
  } finally { stopWriteMeter() }
  assert.deepEqual(readFileSync(f.record('other')), before)
  const disk = f.open().load()
  assert.equal(disk.target.chat[0].images[0].data, huge)
  assert.equal(disk.target.threads[0].images[0].data, huge)
  assert.equal(disk.target.skipped[0].images[0].data, huge)
  await store.updateAsync('target', q => { q.chat = []; q.threads = [] })
  assert.equal(f.images('target').length, 1)
  await store.updateAsync('target', q => { q.skipped = [] })
  assert.equal(f.images('target').length, 0)
  assert.equal(f.images('other').length, 1)
  assert.deepEqual(Object.keys(f.open().load()), ['other'])
})

test('overlapping writes serialize within a project and merge unrelated commits, including during initial migration', async t => {
  const f = fixture(t)
  const store = f.open()
  await Promise.all(['a', 'b', 'a', 'c', 'a', 'b'].map((project, i) =>
    store.updateAsync(project, q => q.chat.push(row(String(i))))))
  const disk = f.open().load()
  for (const [p, ids] of Object.entries({ a: ['0', '2', '4'], b: ['1', '5'], c: ['3'] })) {
    assert.deepEqual(disk[p].chat.map(m => m.id), ids)
    assert.deepEqual(store.load()[p], disk[p])
    assert.equal(f.images(p).length, 1)
  }
  assert.equal(store.flush(0), 'written')
})

test('a failed asynchronous save cannot publish an edit or delete the previous attachment', async t => {
  const f = fixture(t, { p: queue('1') })
  f.open().update('p', () => {})
  const [old] = f.images('p')
  const writer = createSaveThread({ testExitAfterTemp: true })
  t.after(() => writer.close())
  const store = f.open({ writer })
  await assert.rejects(store.updateAsync('p', q => { q.chat[0].images = [image('eA==')] }), /save/)
  assert.deepEqual(store.load().p, queue('1'))
  assert.deepEqual(f.open().load().p, queue('1'))
  assert.ok(existsSync(old))
  assert.equal(store.saving('p'), undefined)
})

test('a large image yields before posting, then a quit flush posts it once and a later edit wins', async t => {
  const f = fixture(t)
  let submissions = 0
  const store = f.open({ writer: { writeBatch(parts, retire) {
    submissions++
    return f.writer.writeBatch(parts, retire)
  } } })
  const data = 'Q'.repeat(16 * 1024 * 1024)
  const update = store.updateAsync('p', q => q.chat.push(row('large', data)))
  assert.equal(submissions, 0)
  assert.equal(store.flush(0), 'timeout')
  assert.equal(store.flush(30000), 'written')
  assert.equal(submissions, 1)
  assert.equal(f.open().load().p.chat[0].images[0].data, data)
  store.update('p', q => { q.chat[0].text = 'after the flush' })
  await update
  assert.equal(submissions, 1)
  assert.equal(f.open().load().p.chat[0].text, 'after the flush')
  assert.equal(f.images('p').length, 1)
})

test('the legacy archive is byte-identical after an asynchronous upgrade with multiple attachments', async t => {
  const f = fixture(t)
  const data = 'B'.repeat(1024 * 1024)
  const source = { a: queue('a', data), b: queue('b', data) }
  const original = JSON.stringify(source, null, 2) + '\n'
  writeFileSync(f.marker, original)
  const store = f.open()
  await store.updateAsync('a', q => { q.chat[0].text = 'changed' })
  assert.equal(readFileSync(join(f.folder(), 'legacy.json'), 'utf8'), original)
  assert.deepEqual(f.open().load().b, source.b)
  assert.equal(f.open().load().a.chat[0].text, 'changed')
})

test('a blocked worker keeps the old visible snapshot until commit and releases quit receipts in order', async t => {
  const testGate = new SharedArrayBuffer(4)
  const gate = new Int32Array(testGate)
  Atomics.store(gate, 0, 1)
  const f = fixture(t, { p: queue('1') }, { testGate })
  const store = f.open()
  const pending = store.updateAsync('p', q => { q.chat[0].text = 'edit' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(store.flush(0), 'timeout')
  assert.deepEqual(store.load().p, queue('1'))
  assert.throws(() => store.exportLegacy(), /unavailable/)
  Atomics.store(gate, 0, 0)
  Atomics.notify(gate, 0)
  assert.equal(store.flush(15000), 'written')
  assert.equal(store.load().p.chat[0].text, 'edit')
  store.update('p', q => { q.chat[0].text = 'after' })
  await pending
  assert.equal(f.open().load().p.chat[0].text, 'after')
  assert.equal(store.load().p.chat[0].text, 'after')
})

test('missing, corrupt or redirected attachments isolate only their project, with no private information in diagnostics', t => {
  for (const damage of ['missing', 'changed', 'path', 'future', 'attempt', 'swap']) {
    const f = fixture(t, { sensitive: queue(), healthy: queue() })
    f.open().update('healthy', () => {})
    const [image] = f.images('sensitive')
    const file = f.record('sensitive')
    const data = json(file)
    if (damage === 'missing') rmSync(image)
    if (damage === 'changed') writeFileSync(image, 'changed')
    if (damage === 'path') data.queue.chat[0].images[0].blob = '../legacy.json'
    if (damage === 'future') data.version = 3
    if (damage === 'attempt') data.queue.threads.push({ ...row('w'), agentId: 'x', state: 'queued', mode: 'queue', receipt: { phase: 'unknown' } })
    if (damage === 'swap') data.projectId = 'healthy'
    writeFileSync(file, JSON.stringify(data))
    const store = f.open()
    assert.deepEqual(Object.keys(store.load()), ['healthy'])
    assert.throws(() => store.update('sensitive', () => assert.fail()), /unavailable/)
    assert.throws(() => store.exportLegacy(), /unavailable/)
    store.update('healthy', q => { q.chat[0].text = 'edit' })
    assert.equal(f.open().load().healthy.chat[0].text, 'edit')
    assert.deepEqual(json(file), data)
    assert.doesNotMatch(JSON.stringify(f.events), /sensitive|synthetic|YWJjZA/)
  }
})

test('an absent, corrupt or malicious generation pointer cannot revive the legacy archive', t => {
  for (const damage of ['marker', 'corrupt', 'path', 'directory']) {
    const f = fixture(t, { old: queue() })
    f.open().update('old', q => { q.chat = [] })
    if (damage === 'marker') rmSync(f.marker)
    if (damage === 'corrupt') writeFileSync(f.marker, '{')
    if (damage === 'path') writeFileSync(f.marker, JSON.stringify({ ...json(f.marker), generation: '..' }))
    if (damage === 'directory') renameSync(f.folder(), join(f.dir, 'elsewhere'))
    const store = f.open()
    assert.deepEqual(Object.keys(store.load()), [])
    assert.throws(() => store.update('other', () => assert.fail()), /unavailable/)
  }
})

test('IDs do not name filesystem paths and duplicate IDs cannot alias two receipts', t => {
  const f = fixture(t)
  const store = f.open()
  for (const id of ['__proto__', 'constructor', '../not/a/path', 'project:with:colon', 'version']) {
    store.update(id, q => q.chat.push(row()))
    assert.deepEqual(f.open().load()[id], queue())
  }
  assert.throws(() => store.update('version', q => q.chat.push(row())), /invalid/)
  assert.equal(f.open().load().version.chat.length, 1)
  assert.equal(readdirSync(f.dir).length, 2)
})

test('a fresh downgrade export restores current attachments and holds in-flight work, and cannot overwrite a file', t => {
  const f = fixture(t, { old: queue() })
  const c = f.open()
  c.update('old', q => { q.chat = [] })
  c.update('p', q => q.threads.push({ ...row(), state: 'sent', direct: true, mode: 'steer', agentId: 'w',
    receipt: { id: 'attempt', route: 'direct', phase: 'sent', startedAt: 100 } }))
  const output = join(f.dir, 'downgrade.json')
  const exportOnce = () => spawnSync(process.execPath, ['scripts/export-queues.mjs', f.dir, output], { windowsHide: true })
  assert.equal(exportOnce().status, 0)
  assert.notEqual(exportOnce().status, 0)
  const saved = json(output)
  assert.equal(saved.old, undefined)
  assert.equal(saved.p.threads[0].waitingFor, 'retry')
  assert.equal(saved.p.threads[0].receipt, undefined)
  assert.deepEqual(saved.p.threads[0].images, [image()])
  assert.equal(f.open().load().p.threads[0].receipt.phase, 'sent')
})
