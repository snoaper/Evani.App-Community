import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import test from 'node:test'
register('./ts-resolve.mjs', import.meta.url)
const { createJobStore } = await import('../src/main/jobStoreCore.ts')
const { createSaveQueue } = await import('../src/main/saveQueueCore.ts')
const { loadStateFile } = await import('../src/main/stateFileCore.ts')
const { loadActivityFile } = await import('../src/main/activityFileCore.ts')
const { createWorkerRecoveryLedger } = await import('../src/main/workerRecoveryCore.ts')

function profile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'evani-recovery-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}

const read = file => readFileSync(file, 'utf8')
const opened = { jobId: 'j1', kind: 'job.opened', text: 'Start', at: 1, by: 'evani', data: { projectId: 'p', no: 1 } }
const next = { jobId: 'j1', kind: 'request.read', text: 'Read', at: 2, by: 'orchestrator' }

function jobs(t) {
  const dir = profile(t)
  const open = deps => {
    const store = createJobStore(dir, { readThread: false, now: () => 100, ...deps })
    t.after(() => store.forget())
    return store
  }
  const store = open()
  assert.equal(store.record('p', opened).ok, true)
  store.flush()
  return { open, store, ...store.jobFiles('p', 'j1') }
}

test('replay repairs a stale job snapshot and preserves the complete damaged timeline', async t => {
  const { open, job, timeline } = jobs(t)
  const valid = JSON.stringify({ ...next, seq: 2 })
  const damaged = read(timeline) + 'unreadable-middle\n' + valid + '\n{"cut":'
  writeFileSync(timeline, damaged)
  const recovered = open()
  await recovered.prime('p')
  assert.equal(recovered.get('p', 'j1').seq, 2)
  assert.equal(JSON.parse(read(job)).seq, 2)
  assert.equal(read(timeline + '.cut-100'), '{"cut":')
  const copies = readdirSync(dirname(timeline)).filter(n => n.startsWith('timeline.jsonl.unreadable-'))
  assert.equal(copies.length, 1)
  assert.equal(read(join(dirname(timeline), copies[0])), damaged)
  assert.deepEqual(open().timeline('p', 'j1').map(e => e.seq), [1, 2])
  assert.equal(open().get('p', 'j1').seq, 2)
})

test('an older client never writes over a future job schema with an unfamiliar shape', t => {
  const { open, job, timeline } = jobs(t)
  const newer = JSON.stringify({ schema: 100, newLayout: { id: 'j1' } })
  writeFileSync(job, newer)
  const before = read(timeline)
  const old = open()
  assert.match(old.readOnly('p'), /newer/)
  assert.equal(old.record('p', next).ok, false)
  old.flush()
  assert.equal(read(job), newer)
  assert.equal(read(timeline), before)
})

test('a failed timeline append publishes nothing, a failed snapshot rebuilds from the accepted event', t => {
  const { open, job, timeline } = jobs(t)
  const changes = []
  const fail = () => { throw Error('unavailable') }
  const failed = open({ append: fail })
  failed.onChange(change => changes.push(change))
  assert.equal(failed.record('p', next).ok, false)
  assert.equal(failed.get('p', 'j1').seq, 1)
  assert.deepEqual(changes, [])
  const stale = open({ write: fail })
  stale.onChange(change => changes.push(change.seq))
  assert.equal(stale.record('p', next).ok, true)
  assert.equal(JSON.parse(read(job)).seq, 1)
  assert.equal(read(timeline).trim().split('\n').length, 2)
  assert.deepEqual(changes, [2])
  assert.equal(open().get('p', 'j1').seq, 2)
})

test('settings preserve a torn original, restore the last good copy and keep text out of diagnostics', t => {
  const file = join(profile(t), 'settings.json')
  const healthy = { settings: {}, projects: [{ id: 'p' }] }
  writeFileSync(file, JSON.stringify(healthy))
  assert.equal(loadStateFile(file).from, 'file')
  const broken = 'private-fixture is not JSON'
  writeFileSync(file, broken)
  const events = []
  const recovered = loadStateFile(file, { log: (...args) => events.push(args) })
  assert.equal(recovered.from, 'last-good')
  assert.deepEqual(JSON.parse(read(file)), healthy)
  assert.equal(read(recovered.quarantined[0]), broken)
  assert.doesNotMatch(JSON.stringify(events), /private-fixture/)
})

test('activity recovery accepts the newest whole history and ignores invalid later saves', t => {
  const file = join(profile(t), 'activity.json')
  const write = (suffix, value, time) => {
    writeFileSync(file + suffix, JSON.stringify(value))
    utimesSync(file + suffix, time, time)
  }
  const latest = { runs: [{ id: 'kept' }] }
  write('', { runs: [] }, 10)
  write('.123.1.tmp', latest, 20)
  write('.123.2.tmp', { runs: null }, 30)
  const recovered = loadActivityFile(file)
  assert.equal(recovered.from, 'temp')
  assert.deepEqual(recovered.saved, latest)
  assert.deepEqual(JSON.parse(read(file)), latest)
})

test('an automatic recovery claim survives restart and cannot be granted twice', t => {
  const file = join(profile(t), 'receipts.json')
  const key = 'a'.repeat(64)
  const first = createWorkerRecoveryLedger(file)
  const second = createWorkerRecoveryLedger(file)
  assert.equal(second.used(key), false)
  assert.equal(first.claim('p', key, 100), true)
  assert.equal(second.claim('p', key, 101), false)
  assert.equal(createWorkerRecoveryLedger(file).used(key), true)
  writeFileSync(file, '{broken')
  assert.throws(() => first.claim('p', 'b'.repeat(64), 102), /unavailable/)
  assert.equal(read(file), '{broken')
})

test('a settled write failing late never restarts obsolete work or delays a newer change', async () => {
  const stale = Promise.withResolvers()
  const writes = [], retries = []
  let version = 1
  const queue = createSaveQueue({
    snapshot: () => String(version),
    write: (_, text) => { writes.push(text); return text === '1' ? stale.promise : Promise.resolve(true) },
    setTimer: fn => retries.push(fn)
  })
  queue.request('one')
  queue.settled('one')
  version++
  queue.request('one')
  stale.reject(Error('old write failed after the flush'))
  await tick()
  assert.deepEqual(retries, [])
  assert.deepEqual(writes, ['1', '2'])
  assert.deepEqual(queue.busy(), [])
})

test('a failed save retries the newest state, reporting one delay and one recovery', async () => {
  const writes = [], reports = []
  let now = 0, retry, version = 1
  const queue = createSaveQueue({
    now: () => now, lateMs: 25,
    snapshot: () => String(version),
    write: async (_, text) => {
      writes.push(text)
      if (text === '1') throw Error('temporary failure')
      return true
    },
    setTimer: fn => { retry = fn; return 0 },
    onError: (_, __, failures) => reports.push(['failed', failures]),
    onLate: (_, lag) => reports.push(['late', lag.ms]),
    onCaughtUp: (_, lag) => reports.push(['saved', lag.lateMs])
  })
  queue.request('one')
  await tick()
  now = 30
  for (version = 2; version < 20; version++) queue.request('one')
  queue.check()
  assert.deepEqual(writes, ['1'])
  assert.equal(queue.behind('one').failures, 1)
  now = 40
  retry()
  await tick()
  assert.deepEqual(writes, ['1', '20'])
  assert.deepEqual(reports, [['failed', 1], ['late', 30], ['saved', 40]])
  assert.equal(queue.behind('one'), null)
})

test('a timeline that could not be repaired cannot accept a new event behind a torn line', t => {
  const { open, timeline } = jobs(t)
  const damaged = read(timeline) + '{"seq":'
  writeFileSync(timeline, damaged)
  const failed = open({ write: () => { throw Error('unavailable') } })
  assert.equal(failed.record('p', next).ok, false)
  assert.match(failed.readOnly('p'), /repair/)
  assert.equal(read(timeline), damaged)
})
