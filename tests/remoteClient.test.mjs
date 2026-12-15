import assert from 'node:assert/strict'
import { register } from 'node:module'
import { setImmediate as tick } from 'node:timers/promises'
import test from 'node:test'
register('./ts-resolve.mjs', import.meta.url)

const { createRemoteClient } = await import('../src/shared/remoteClient.ts')
const { newKeyPair, randomId, toB64 } = await import('../src/shared/remoteProtocol.ts')
const { createPairing } = await import('../src/main/remotePairingCore.ts')
const { createHub } = await import('../src/main/remoteHubCore.ts')
const { callRemote, remoteEvent, RemoteRefusal, REMOTE_CALLS, REMOTE_WRITES } = await import('../src/main/remoteApiCore.ts')
const { patternsFor, setRedactionSecrets } = await import('../src/main/secretRedact.ts')
const { PHONE_ROUTES } = await import('../src/shared/jobPhone.ts')

// One in-memory link. Defer delivery like a socket, including close after the last frame.
function connect(hub, wire) {
  let receive, disconnect
  let closed = false
  function close() {
    if (closed) return
    closed = true
    queueMicrotask(() => { disconnect?.(); socket.onclose?.() })
  }
  const socket = {
    close,
    send(text) {
      wire.push(text)
      queueMicrotask(() => receive(text))
    }
  }
  hub.attach({
    onFrame: cb => { receive = cb },
    onClose: cb => { disconnect = cb },
    close,
    send(text) {
      wire.push(text)
      queueMicrotask(() => socket.onmessage?.({ data: text }))
    }
  })
  queueMicrotask(() => socket.onopen?.())
  return socket
}

test('the phone and desktop agree on the scope of each job action', async () => {
  assert.ok(REMOTE_WRITES.includes('chat.send'))
  assert.ok(PHONE_ROUTES.some(route => route.remote === 'threads.message'))
  for (const { remote, scope } of PHONE_ROUTES) assert.equal(REMOTE_CALLS[remote]?.scope, scope, remote)
  for (const name of REMOTE_WRITES) {
    await assert.rejects(callRemote({}, 'view', name, []), /only view/, name)
  }
})

test('malformed, unscoped and out-of-project calls stop before invoking a service', async () => {
  const invoked = []
  const backend = {
    hasProject: id => id === 'alpha',
    projects: () => invoked.push('read'),
    chatSend: () => invoked.push('write')
  }
  for (const [scope, method, args] of [
    [null, 'projects.list', []], ['view', 'projects.list', {}], ['view', 'projects.list', ['extra']],
    ['send', 'toString', []], ['send', 'internalOnly', []], ['send', 'chat.send', ['alpha', 'text', 'invalid']],
    ['send', 'chat.send', ['other', 'text', 'steer']], ['send', 'chat.send', ['alpha', 'text', 'steer', true]]
  ]) await assert.rejects(callRemote(backend, scope, method, args), RemoteRefusal)
  assert.deepEqual(invoked, [])
})

test('remote queue reads, writes and notifications share a bounded set of public fields', async t => {
  const secret = 'synthetic-vault-value'
  setRedactionSecrets(patternsFor(secret), 'test')
  t.after(() => setRedactionSecrets([], 'test'))
  const common = { id: 'm', text: 'review ' + secret, createdAt: 1, images: [{ data: 'local-only' }], futureMetadata: 'local-only' }
  const source = {
    chat: [common], threads: [{ ...common, agentId: 'w', pictures: 2, state: 'queued', mode: 'queue' }],
    skipped: [{ ...common, reason: 'duplicate', skippedAt: 2 }], threadNotes: { entries: ['local-only'] }
  }
  const backend = { hasProject: id => id === 'alpha', chatQueue: () => source, chatSend: () => source }
  const view = await callRemote(backend, 'view', 'chat.queue', ['alpha'])
  assert.deepEqual(await callRemote(backend, 'send', 'chat.send', ['alpha', 'hello', 'steer']), view)
  assert.deepEqual(remoteEvent('queue:update', ['alpha', source], backend.hasProject).a, ['alpha', view])
  assert.equal(remoteEvent('queue:update', ['other', source], backend.hasProject), null)
  assert.equal(remoteEvent('internalOnly', ['alpha', source], backend.hasProject), null)
  assert.equal(view.threads[0].pictures, 2)
  assert.equal(view.skipped[0].reason, 'duplicate')
  for (const section of ['chat', 'threads', 'skipped']) assert.deepEqual(view[section][0].images, [])
  assert.doesNotMatch(JSON.stringify(view), /local-only|synthetic-vault-value/)
  assert.equal(source.skipped[0].images[0].data, 'local-only')
  assert.equal(source.threads[0].text, 'review ' + secret)
})

test('the shared client pairs, reconnects, and honors revocation through the real hub', async t => {
  const keys = newKeyPair()
  const pairing = createPairing({
    now: Date.now, newId: () => randomId(), newSecret: () => randomId(32),
    load: () => ({}), save: () => {}, sameSecret: (a, b) => a === b
  })
  const offer = pairing.newOffer(toB64(keys.publicKey), 'view')
  let saved = null
  const wire = []
  let reads = 0
  const backend = {
    projects: () => { reads++; return { projects: [{ id: 'alpha', name: 'Synthetic project', path: 'local-only' }] } },
    hasProject: id => id === 'alpha'
  }
  const hub = createHub({
    keys, pairing, onChange: () => {},
    call: (device, method, args) => callRemote(backend, device.scope, method, args)
  })
  const make = offer => {
    const client = createRemoteClient({
      offer, deviceName: 'Test device', connect: () => connect(hub, wire),
      store: { get: () => saved, set: value => { saved = value } }
    })
    t.after(() => client.stop())
    client.start()
    return client
  }
  t.after(() => hub.closeAll())
  const first = make(offer)
  await tick()
  assert.equal(first.status().kind, 'ready')
  assert.equal(first.status().scope, 'view')
  assert.equal(pairing.offerState().state, 'used')
  const result = await first.call('projects.list')
  assert.deepEqual(result.projects, [{ id: 'alpha', name: 'Synthetic project' }])
  await assert.rejects(first.call('chat.send', ['alpha', 'text', 'queue']), /only view/)
  assert.equal(first.inFlight(), 0)
  const pending = first.call('projects.list')
  first.stop()
  first.start()
  await assert.rejects(pending, /Not connected/)
  await tick()
  assert.equal(first.status().kind, 'ready')
  assert.equal(reads, 1)
  first.stop()
  await tick()
  assert.equal(hub.linkCount(), 0)

  const next = make(null)
  await tick()
  assert.equal(next.status().kind, 'ready')
  assert.equal(next.status().id, first.status().id)
  const events = []
  next.on('queue:update', (...args) => events.push(args))
  hub.broadcast({ ch: 'queue:update', a: ['alpha', 'queued'] })
  await tick()
  assert.deepEqual(events, [['alpha', 'queued']])
  assert.ok(wire.every(text => !text.includes(offer.s) && !/projects\.list|Synthetic project|queue:update/.test(text)))
  hub.revoke(next.status().id)
  await tick()
  assert.equal(next.status().kind, 'refused')
  assert.equal(saved, null)
  assert.equal(hub.linkCount(), 0)
  await assert.rejects(next.call('projects.list'))
})

test('stopping during a handshake cancels pending calls and all reach timers immediately', async () => {
  const timers = new Set()
  const client = createRemoteClient({
    offer: { v: 1, exp: Date.now() + 10000 }, deviceName: 'Test',
    store: { get: () => null, set() {} },
    connect: () => ({ close() {}, send: () => assert.fail('socket was never opened') }),
    timer: fn => { timers.add(fn); return () => timers.delete(fn) }
  })
  client.start()
  const pending = client.call('projects.list')
  assert.ok(timers.size > 0)
  client.stop()
  assert.equal(timers.size, 0)
  await assert.rejects(pending, /Not connected/)
  assert.equal(client.inFlight(), 0)
})
