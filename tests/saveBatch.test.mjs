import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
register('./ts-resolve.mjs', import.meta.url)
const { createSaveThread } = await import('../src/main/saveThreadCore.ts')

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'evani-save-'))
  const writer = createSaveThread(options)
  t.after(async () => {
    await writer.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const marker = join(dir, 'commit')
  const old = join(dir, 'old')
  writeFileSync(marker, 'before')
  writeFileSync(old, 'kept')
  return { writer, dir, marker, old }
}

test('the writer publishes the last record only after its data and retires only on success', async t => {
  const { writer, dir, marker, old } = fixture(t)
  const data = join(dir, 'new')
  for (const fail of [true, false]) {
    const job = writer.writeBatch([
      { file: fail ? join(old, 'unwritable') : data, text: 'payload' },
      { file: marker, json: { version: 2, key: 'new' } }
    ], [old])
    assert.equal((await job.done).ok, !fail)
    assert.equal(job.wait(0), fail ? 'failed' : 'written')
    assert.equal(existsSync(old), fail)
    if (fail) assert.equal(readFileSync(marker, 'utf8'), 'before')
    else {
      assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), { version: 2, key: 'new' })
      assert.equal(readFileSync(data, 'utf8'), 'payload')
    }
  }
})

test('each batch has its own quit receipt even when more writes finish first', async t => {
  const { writer, marker, old } = fixture(t)
  const first = writer.writeBatch([{ file: join(old, 'no'), text: '' }])
  const second = writer.writeBatch([{ file: marker, text: 'accepted' }])
  const last = writer.writeBatch([{ file: join(old, 'blocked'), text: '' }])
  assert.equal(last.wait(15000), 'failed')
  assert.equal(first.wait(0), 'failed')
  assert.equal(second.wait(0), 'written')
  assert.equal(readFileSync(marker, 'utf8'), 'accepted')
  assert.deepEqual((await Promise.all([first.done, second.done, last.done])).map(r => r.ok), [false, true, false])
  assert.equal(writer.pending(), 0)
})

test('worker loss before rename leaves the last commit and referenced data intact', async t => {
  const { writer, marker, old } = fixture(t, { testExitAfterTemp: true })
  const job = writer.writeBatch([{ file: marker, text: 'new' }], [old])
  assert.equal((await job.done).ok, false)
  assert.equal(job.wait(0), 'failed')
  assert.equal(readFileSync(marker, 'utf8'), 'before')
  assert.equal(readFileSync(old, 'utf8'), 'kept')
})

test('a stalled writer never blocks the event loop while an asynchronous batch is pending', async t => {
  const testGate = new SharedArrayBuffer(4)
  const gate = new Int32Array(testGate)
  Atomics.store(gate, 0, 1)
  const { writer, marker } = fixture(t, { testGate })
  const job = writer.writeBatch([{ file: marker, text: 'ready' }])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(job.wait(0), 'timeout')
  assert.equal(readFileSync(marker, 'utf8'), 'before')
  Atomics.store(gate, 0, 0)
  Atomics.notify(gate, 0)
  assert.equal((await job.done).ok, true)
  assert.equal(readFileSync(marker, 'utf8'), 'ready')
})
