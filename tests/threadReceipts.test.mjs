import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
register('./ts-resolve.mjs', import.meta.url)
const { createMessageQueueStore } = await import('../src/main/messageQueueStoreCore.ts')
const { createQueue } = await import('../src/main/queue.ts')
const { createDirectDelivery } = await import('../src/main/threadDirectCore.ts')
const { beforeLaunch, DeliveryRefused, UNCERTAIN_DELIVERY } = await import('../src/main/threadReceiptCore.ts')
const { wakeTabHelper } = await import('../src/main/tabWakeCore.ts')
const { messageLabel, sentProblem } = await import('../src/shared/threadView.ts')
const { linkFor } = await import('../src/shared/threadChain.ts')

test('a consumed handover cannot move a different request onto the earlier job', () => {
  const request = { submissionId: 'original', owner: 'one', projectId: 'p', text: 'Task' }
  const next = { ...request, submissionId: 'new' }
  const before = { id: 'old', task: 'Task', startedAt: 1, endedAt: 2, handedOver: true, submittedRequest: request }
  const successor = { id: 'child', task: 'Task', startedAt: 3, continues: 'old' }
  const link = (runs, scope) => linkFor({ runs, task: 'Task', newId: 'later', prompt: '<continue previous_id="old">Carry on</continue>', request: scope })
  assert.equal(link([before], next).continues, 'old', 'an outstanding handover can still be taken')
  // Either half of the link may survive a restart, or the successor may have aged out.
  for (const runs of [[before, successor], [{ ...before, carriedOnBy: { id: 'child' } }]]) {
    assert.equal(link(runs, request).continues, 'old')
    assert.deepEqual(link(runs, next), {})
    assert.deepEqual(link(runs, { ...request, owner: 'two' }), {})
    assert.deepEqual(link(runs, { ...request, projectId: 'other' }), {})
  }
})

const pictures = [{ data: 'YWJjZA==', mediaType: 'image/png' }]
const send = (c, id = 'id') => c.sendToThread('p', 'w', 'synthetic', 'steer', pictures, true, 'thread', { id })
const row = c => c.getQueue('p').threads[0]
const working = () => ({ title: 'fixture', working: false })

test('a custom tab never starts a second helper after an unconfirmed direct or replacement launch', async () => {
  for (const full of [false, true]) {
    const launches = []
    const fail = route => beforeLaunch({ id: route, begin: target => launches.push(target) }, async guard => {
      guard.begin(route)
      throw Error('temporary file write failed')
    })
    const result = await wakeTabHelper('w', {
      tokens: async () => full ? 100 : 0, threshold: 10,
      deliver: () => fail('direct'), startFresh: () => fail('replacement')
    })
    assert.deepEqual(result, { ok: false, error: UNCERTAIN_DELIVERY })
    assert.deepEqual(launches, [full ? 'replacement' : 'direct'])
  }
})

test('a tab can still use a replacement for a known missing conversation', async () => {
  const result = await wakeTabHelper('w', {
    tokens: async () => null,
    deliver: async () => { throw new DeliveryRefused('no session', true) },
    startFresh: async () => ({ agentId: 'w2', started: true })
  })
  assert.deepEqual(result, { ok: true, carriedBy: 'w2' })
})
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'evani-receipts-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const open = () => createMessageQueueStore(() => join(dir, 'message-queue.json'))
  const disk = () => open().load().p?.threads[0]
  let now = 100
  const queue = (overrides = {}, store = open()) => createQueue({
    queues: store.load, update: store.update, newId: () => 'm' + ++now, now: () => ++now,
    chat: () => ({ connected: true, open: true, busy: false }),
    run: working, emit() {}, every: () => () => {}, waitsForPassing: () => true,
    transcriptSize: () => 0, transcriptFrom: () => null,
    ...overrides
  })
  return { dir, open, disk, queue }
}

for (const engine of ['claude', 'codex']) {
  // Windows can hold even a finished process open beyond 15 s. Bound the
  // process wait separately from the delivery assertions on its files.
  test(engine + ' recovers durable receipts after abrupt process exit at each boundary', { timeout: 500_000 }, async t => {
    for (const cut of ['queued', 'accepted', 'sent', 'acknowledged', 'completed']) {
      const f = fixture(t)
      const child = spawnSync(process.execPath, ['tests/fixtures/queueCrash.mjs', f.dir, engine, cut],
        { windowsHide: true, encoding: 'utf8', timeout: 90_000 })
      assert.equal(child.status, 73, cut + ' — ' + (child.error?.message ?? child.stderr))
      const log = join(f.dir, 'accepted')
      const accepted = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
      const snapshot = f.disk()
      assert.equal(snapshot.receipt?.phase, cut === 'queued' ? undefined : cut === 'accepted' ? 'dispatching' : cut)
      assert.equal(snapshot.receipt?.id, accepted[0])
      let resumes = 0, replacements = 0
      const after = f.queue({
        direct: async () => { ++resumes; return { state: 'sent' } },
        fresh: async () => { ++replacements; return null }
      })
      await after.resumeThreads('p')
      await after.ready('p')
      after.retryWaiting('p')
      assert.equal(resumes + accepted.length, 1, cut)
      assert.equal(replacements, 0)
      if (cut === 'accepted' || cut === 'sent') {
        assert.equal(row(after).waitingFor, 'retry')
        assert.deepEqual(row(after).images, pictures)
      }
      if (cut === 'acknowledged' || cut === 'completed') assert.equal(row(after).state, 'delivered')
    }
  })

  test(engine + ' crash during resume, after send, after acknowledgement and after completion', async t => {
    const f = fixture(t)
    let calls = 0, replacements = 0
    const release = Promise.withResolvers()
    const started = Promise.withResolvers()
    const resume = async (...args) => {
      ++calls
      const attempt = args.at(-1)
      attempt.begin('w')
      started.resolve(attempt)
      await release.promise
    }
    const adapter = createDirectDelivery({
      run: () => ({ id: 'w', task: 'synthetic', worker: 'fixture', endedAt: 1, ...(engine === 'codex' ? { codexThreadId: 'session' } : {}) }),
      working: () => false, pictures: () => ['image'],
      resumeClaude: engine === 'claude' ? resume : assert.fail,
      resumeCodex: engine === 'codex' ? resume : assert.fail
    })
    const start = () => f.queue({
      direct: (p, a, messages, current, attempt) => beforeLaunch(attempt, guard => adapter(p, a, messages, current, guard)),
      fresh: async () => { ++replacements; return null }
    })
    const first = start()
    const pending = send(first)
    const { id } = await started.promise
    assert.equal(f.disk().receipt.id, id)
    assert.equal(f.disk().receipt.phase, 'dispatching')
    assert.equal(f.disk().waitingFor, 'retry')
    assert.equal(row(first).deliveryError, undefined)
    // Reopen what the interrupted process already put on disk.
    const interrupted = start()
    await interrupted.resumeThreads('p')
    await interrupted.ready('p')
    interrupted.retryWaiting('p')
    assert.equal(interrupted.resumeMessageCount('p'), 0)
    assert.equal(interrupted.retryRoomHeld('p'), 0)
    assert.deepEqual(row(interrupted).images, pictures)
    assert.equal(messageLabel(row(interrupted), null), 'Check delivery')
    assert.equal(sentProblem(row(interrupted)).followUp, false)
    await assert.rejects(interrupted.retryThreadMessage('p', 'id', true), /unconfirmed/)
    await send(first) // duplicate caller ID during handoff
    release.resolve()
    await pending
    assert.equal(f.disk().receipt.phase, 'sent')
    const afterSend = start()
    await afterSend.resumeThreads('p')
    assert.equal(row(afterSend).waitingFor, 'retry')
    afterSend.acknowledgeThread('p', 'other', id)
    afterSend.acknowledgeThread('other', 'w', id)
    afterSend.acknowledgeThread('p', 'w', 'wrong')
    afterSend.acknowledgeThread('p', 'w')
    assert.equal(row(afterSend).state, 'queued')
    afterSend.acknowledgeThread('p', 'w', id)
    assert.equal(f.disk().receipt.phase, 'acknowledged')
    const afterAck = start()
    await afterAck.resumeThreads('p')
    assert.equal(row(afterAck).state, 'delivered')
    assert.equal(row(afterAck).pictures, 1)
    assert.equal(row(afterAck).images, undefined)
    afterAck.helperFinished('p', 'w', 'done', id)
    assert.equal(f.disk().receipt.phase, 'completed')
    const completed = start()
    await completed.resumeThreads('p')
    assert.equal(row(completed).state, 'delivered')
    assert.equal(row(completed).receipt.id, id)
    assert.equal(calls, 1)
    assert.equal(replacements, 0)
  })
}

test('a failed reservation stops the handoff and leaves the unsent message available', async t => {
  const f = fixture(t)
  const store = f.open()
  let writes = 0, sent = 0
  const direct = async () => { ++sent; return { state: 'sent' } }
  const c = f.queue({ direct, update(p, fn) {
    if (++writes === 2) throw Error('cannot save reservation')
    return store.update(p, fn)
  } }, store)
  // The initial enqueue already succeeded. An error here must not give
  // the caller a fresh draft or a reason to start a second helper.
  await send(c)
  assert.equal(sent, 0)
  assert.equal(f.disk().receipt, undefined)
  assert.deepEqual(f.disk().images, pictures)
  assert.equal(f.disk().waitingFor, 'retry')
  const after = f.queue({ direct })
  await after.resumeThreads('p')
  assert.equal(sent, 0)
  await after.retryThreadMessage('p', 'id')
  assert.equal(sent, 1)
})

test('a later Stop wins over an earlier message, even on restart, but a new owner reply may lift that exact stop', async t => {
  const f = fixture(t)
  let end, lifted = 0, calls = 0, replacements = 0
  const adapter = createDirectDelivery({
    run: () => ({ id: 'w', task: 'synthetic', worker: 'fixture', endedAt: 1, end }),
    working: () => false, pictures: () => ['image'],
    liftStop: () => { ++lifted; end = undefined },
    resumeClaude: async (project, run, text, current, attempt) => { attempt.begin(run.id); ++calls }
  })
  const open = () => f.queue({
    run: () => ({ ...working(), stoppedAt: end?.at }),
    direct: (p, a, messages, current, attempt) => beforeLaunch(attempt, guard => adapter(p, a, messages, current, guard)),
    fresh: async () => { ++replacements; return null }
  })
  const first = open()
  first.setHoldAll(true)
  await send(first)
  end = { kind: 'stopped', by: 'user', at: row(first).createdAt }
  const after = open()
  await after.resumeThreads('p')
  await after.ready('p')
  assert.equal(lifted, 0)
  assert.equal(calls, 0)
  assert.equal(replacements, 0)
  assert.equal(row(after).waitingFor, 'retry')
  await send(after, 'later')
  assert.equal(lifted, 1)
  assert.equal(calls, 1)
  assert.equal(row(after).waitingFor, 'retry')
})

test('a stop during an asynchronous end check cannot be lifted on the next ready event', async t => {
  const f = fixture(t)
  let end, calls = 0
  const adapter = createDirectDelivery({
    run: () => ({ id: 'w', worker: 'fixture', endedAt: 1, end }),
    working: () => false, pictures: () => ['image'],
    liftStop: () => { end = undefined; ++calls },
    releaseEnd: async () => { end = { kind: 'stopped', by: 'user', at: 400 } },
    resumeClaude: async () => { ++calls }
  })
  const c = f.queue({
    direct: (p, a, messages, current, attempt) => beforeLaunch(attempt, guard => adapter(p, a, messages, current, guard)),
    fresh: async () => { ++calls; return null }
  })
  await send(c)
  await c.ready('p')
  c.retryWaiting('p')
  await c.resumeThreads('p')
  assert.equal(calls, 0)
  assert.equal(c.resumeMessageCount('p'), 0)
  assert.match(row(c).deliveryError, /stopped/i)
})

for (const failing of ['first', 'all', 'emit']) {
  test('after acceptance a failing ' + failing + ' save or notification never triggers a replacement', async t => {
    const f = fixture(t)
    const store = f.open()
    let accepted = 0, saves = 0, replacements = 0, notices = 0
    const direct = async () => { ++accepted; return { state: 'sent' } }
    const c = f.queue({
      direct, fresh: async () => { ++replacements; return null },
      emit() { ++notices; if (failing === 'emit') throw Error('closed window') },
      update(p, fn) {
        if (accepted && ++saves && (failing === 'all' || (failing === 'first' && saves === 1))) throw Error('temporary file write failed')
        return store.update(p, fn)
      }
    }, store)
    await send(c)
    assert.ok(notices > 0)
    assert.equal(saves, failing === 'emit' ? 1 : 2)
    assert.equal(f.disk().receipt.phase, failing === 'all' ? 'dispatching' : 'sent')
    if (failing === 'all') assert.equal(row(c).deliveryError, UNCERTAIN_DELIVERY)
    const after = f.queue({ direct })
    await after.resumeThreads('p')
    assert.equal(accepted, 1)
    assert.equal(replacements, 0)
  })
}

test('a timeout after launch cannot become a passing wait, even if a later hook reports failure', async t => {
  const f = fixture(t)
  let calls = 0, fresh = 0
  const c = f.queue({
    direct: (p, a, messages, current, attempt) => beforeLaunch(attempt, async guard => {
      ++calls
      guard.begin(a)
      throw Error('network timed out')
    }),
    fresh: async () => { ++fresh; return null }
  })
  await send(c)
  const id = row(c).receipt.id
  c.helperFinished('p', 'w', 'network timed out', id)
  await c.ready('p')
  await c.resumeThreads('p')
  assert.equal(calls, 1)
  assert.equal(fresh, 0)
  assert.equal(row(c).waitingFor, 'retry')
  assert.deepEqual(row(c).images, pictures)
  c.acknowledgeThread('p', 'w', id) // late positive evidence
  assert.equal(row(c).state, 'delivered')
})

test('explicit retry has a new attempt and late callbacks cannot settle it', async t => {
  const f = fixture(t)
  const ids = []
  const c = f.queue({ direct: async (project, agent, messages, current, attempt) => {
    ids.push(attempt.id)
    return { state: 'sent' }
  } })
  await send(c)
  c.helperFinished('p', 'w', 'the helper could not confirm', ids[0])
  assert.equal(row(c).waitingFor, 'retry')
  await Promise.all([c.retryThreadMessage('p', 'id'), c.retryThreadMessage('p', 'id')])
  assert.equal(new Set(ids).size, 2)
  c.acknowledgeThread('p', 'w', ids[0])
  c.helperFinished('p', 'w', 'late reply', ids[0])
  c.onHook('p', 'PreToolUse', { tool_name: 'SendMessage', tool_input: { to: 'w' } })
  assert.equal(row(c).state, 'sent')
  c.acknowledgeThread('p', 'w', ids[1])
  assert.equal(row(c).state, 'delivered')
})

test('an immediate response before the adapter resolves is never rolled back to sent', async t => {
  const f = fixture(t)
  const c = f.queue({ direct: async (p, a, messages, current, attempt) => {
    attempt.begin(a)
    c.acknowledgeThread(p, a, attempt.id)
    c.helperFinished(p, a, 'finished', attempt.id)
    return { state: 'sent' }
  } })
  await send(c)
  assert.equal(f.disk().receipt.phase, 'completed')
  assert.equal(row(c).state, 'delivered')
})

test('confirmed pre-launch waits retry, a missing session gets one reserved replacement, and an unrelated refusal does neither', async t => {
  const f = fixture(t)
  let calls = 0, replacements = 0
  const done = Promise.withResolvers()
  const c = f.queue({
    direct: (p, a, messages, current, attempt) => beforeLaunch(attempt, async () => {
      if (++calls === 1) throw Error('network offline')
      if (calls === 2) throw new DeliveryRefused('conversation gone', true)
      throw Error('the task was stopped')
    }),
    fresh: async (p, a, messages, why, attempt) => {
      ++replacements
      attempt.begin('replacement')
      done.resolve(f.disk())
      return { agentId: 'replacement', started: true }
    }
  })
  await send(c)
  assert.equal(row(c).receipt, undefined)
  assert.equal(c.resumeMessageCount('p'), 1)
  c.retryWaiting('p')
  const saved = await done.promise
  assert.equal(saved.receipt.route, 'replacement')
  assert.equal(saved.receipt.target, 'replacement')
  assert.equal(saved.waitingFor, 'retry')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(row(c).agentId, 'replacement')
  assert.deepEqual(row(c).images, pictures)
  await send(c, 'next')
  assert.equal(calls, 3)
  assert.equal(replacements, 1)
})

test('a cancellation while the adapter prepares invalidates the batch before launch', async t => {
  const f = fixture(t)
  let accepted = 0, currentAfter
  const c = f.queue({ direct: (p, a, messages, current, attempt) => beforeLaunch(attempt, async guard => {
    c.removeThreadMessage(p, messages[0].id)
    currentAfter = current()
    guard.begin(a)
    ++accepted
    return { state: 'sent' }
  }) })
  await send(c)
  assert.equal(currentAfter, false)
  assert.equal(accepted, 0)
  assert.equal(f.disk(), undefined)
})

test('a steer to a busy helper waits, is taken only once, and stays delivered on restart', async t => {
  const f = fixture(t)
  const c = f.queue({ direct: async () => ({ state: 'queued', reason: 'step' }), savePictures: () => ['saved'] })
  await send(c)
  assert.equal(row(c).receipt, undefined)
  assert.equal(row(c).waitingFor, 'step')
  assert.match(c.takeThreadInput('p', 'w'), /synthetic/)
  assert.equal(c.takeThreadInput('p', 'w'), null)
  assert.equal(f.disk().receipt.phase, 'acknowledged')
  const after = f.queue()
  assert.equal(after.takeThreadInput('p', 'w'), null)
  after.helperFinished('p', 'w', 'done')
  assert.equal(f.disk().receipt.phase, 'completed')
})

test('legacy relays reserve before dispatch and recheck cancellation after opening a chat', async t => {
  const f = fixture(t)
  let sent = 0
  const c = f.queue({
    chat: () => ({ open: false, connected: true, busy: false }),
    openChat: async () => { if (!sent) c.removeThreadMessage('p', 'id') },
    send: () => { ++sent }
  })
  await send(c)
  assert.equal(sent, 0)
  let snapshot
  const relay = f.queue({ send: () => {
    ++sent
    snapshot = f.disk()
    throw Error('network timed out')
  } })
  await send(relay)
  await relay.resumeThreads('p')
  assert.equal(sent, 1)
  assert.equal(snapshot.receipt.route, 'relay')
  assert.equal(snapshot.waitingFor, 'retry')
  assert.equal(f.disk().waitingFor, 'retry')
})
