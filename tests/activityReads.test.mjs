import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'
register('./ts-resolve.mjs', import.meta.url)
const { createActivityLoader, shareActivityReads } = await import('../src/renderer/src/activityReads.ts')

function deferred() {
  let resolve, reject
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

test('simultaneous initial reads share only the same project and can retry a rejection', async () => {
  const calls = []
  const read = shareActivityReads(id => {
    const d = deferred()
    calls.push({ id, ...d })
    return d.promise
  })
  const a = read('one'), duplicate = read('one'), b = read('two')
  assert.deepEqual(calls.map(c => c.id), ['one', 'two'])
  calls[1].resolve('two')
  assert.equal(await b, 'two')
  calls[0].reject(new Error('offline'))
  await Promise.all([assert.rejects(a, /offline/), assert.rejects(duplicate, /offline/)])
  const next = read('one'), later = read('two')
  assert.equal(calls.length, 4)
  calls[2].resolve('retry')
  calls[3].resolve('fresh')
  assert.deepEqual(await Promise.all([next, later]), ['retry', 'fresh'])
})

test('the selected project starts first, a live event wins and a slow project cannot block a new selection', async () => {
  const calls = [], views = [], pending = new Map()
  const load = createActivityLoader(id => {
    calls.push(id)
    const d = deferred()
    pending.set(id, d)
    return d.promise
  }, (id, value) => views.push([id, value]))
  const scan = load.start(['slow', 'visible', 'next', 'last'].map(id => ({ id })), 'visible')
  void load.ensure('visible')
  assert.deepEqual(calls, ['visible', 'slow'])
  const selected = load.ensure('next')
  load.changed('visible', 'live')
  pending.get('visible').resolve('stale')
  pending.get('next').resolve('opened')
  await selected
  assert.deepEqual(views, [['visible', 'live'], ['next', 'opened']])
  load.changed('last', 'already here')
  pending.get('slow').resolve('rest')
  await scan
  assert.deepEqual(calls, ['visible', 'slow', 'next'])
  assert.deepEqual(views.slice(-2), [['last', 'already here'], ['slow', 'rest']])
})

test('one failed project can retry and a closed window never publishes a late reply', async t => {
  const late = deferred(), calls = [], views = []
  const warning = t.mock.method(console, 'warn', () => {})
  const load = createActivityLoader(async id => {
    calls.push(id)
    if (calls.length === 1) throw Error('project removed')
    if (id === 'closing') return late.promise
    return id
  }, (_, value) => views.push(value))
  await load.start([{ id: 'one' }, { id: 'two' }])
  await load.ensure('one')
  assert.equal(warning.mock.callCount(), 1)
  assert.deepEqual(views, ['two', 'one'])
  const scan = load.start([{ id: 'closing' }, { id: 'ignored' }])
  load.close()
  late.resolve('late')
  load.changed('two', 'event after close')
  await scan
  assert.deepEqual(calls, ['one', 'two', 'one', 'closing'])
  assert.deepEqual(views, ['two', 'one'])
})
