import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'
register('./ts-resolve.mjs', import.meta.url)
const { createWindowAccess } = await import('../src/main/windowAccessCore.ts')
const { createChatCommands, createQueueCommands } = await import('../src/main/messageCommandsCore.ts')
const { callRemote } = await import('../src/main/remoteApiCore.ts')

test('desktop handlers follow live main and pop-out identities and reject guests before dispatch', () => {
  const guest = {}, original = {}, popout = {}
  let main = null
  const windows = new Set([popout])
  const untrusted = new WeakSet([guest])
  const access = createWindowAccess({ main: () => main, popout: w => windows.has(w), untrusted })
  const received = []
  const invoke = access.ownWindowOnly((event, id) => { received.push(event.sender); return id })
  assert.throws(() => invoke({ sender: original }, 'before startup'), /Not allowed/)
  main = original
  assert.equal(invoke({ sender: main }, 7), 7)
  assert.equal(invoke({ sender: popout }, 8), 8)
  windows.add(guest)
  assert.throws(() => invoke({ sender: guest }, 'untrusted'), /Not allowed/)
  main = {}
  windows.delete(popout)
  for (const sender of [popout, original, null, undefined, {}]) assert.throws(() => invoke({ sender }, 'late'), /Not allowed/)
  assert.deepEqual(received, [original, popout])
})

test('card decisions require explicit values and are rechecked against pending work', () => {
  const answers = []
  const commands = createChatCommands({
    cardStillWaiting: (_, id) => id === 'waiting',
    answerPermission: (...args) => answers.push(args),
    answerPermissionFolder: (...args) => answers.push(args),
    answerKeyChoice: (...args) => answers.push(args)
  }, (...args) => answers.push(args))
  for (const answer of ['false', 'true', null, 1, {}, undefined]) {
    assert.throws(() => commands['chat:permission']('p', 'waiting', answer), /Allow or Decline/)
  }
  commands['chat:permission']('p', 'closed', true)
  commands['chat:permission-folder']('p', 'closed')
  commands['chat:key-choice']('p', 'closed', 'freely')
  assert.throws(() => commands['chat:permission-folder']('p', ['waiting']))
  assert.throws(() => commands['chat:send']('p', 'message', [{ data: 'invalid' }]))
  assert.deepEqual(answers, [])
  commands['chat:permission']('p', 'waiting', false)
  commands['chat:permission']('p', 'waiting', true)
  commands['chat:key-choice']('p', 'waiting', 'something new')
  commands['chat:key-choice']('p', 'waiting', 'once')
  assert.deepEqual(answers.map(row => row[2]), [false, true, 'no', 'once'])
})

function fixture() {
  const actions = []
  const record = method => (...args) => { actions.push([method, ...args]); return { chat: [], threads: [] } }
  const commands = createQueueCommands({
    queue: {
      submit: record('chat'), sendToThread: record('thread'), retryThreadMessage: record('retry'),
      getQueue: record('get'), edit: record('edit'), reorder: record('reorder')
    },
    projectId(id) {
      if (id !== 'p') throw Error('Unknown project')
      return 'resolved'
    },
    restoreIfArchived: record('restore'),
    ownerMessage: record('owner')
  })
  const backend = { ...commands.phone, hasProject: id => id === 'p' }
  return { actions, desktop: commands.desktop, backend }
}

test('thread input is checked before side effects on either transport', async () => {
  const { desktop, backend, actions } = fixture()
  for (const [project, agent, text, mode, images, owner] of [
    ['p', 'a', 'test', 'queue', [{ mediaType: 'invalid', data: 'x' }], true],
    ['p', 'a', 'test', 'invalid', [], true],
    ['p', 'a', 'test', 'queue', [], 'true'],
    ['p', 'a', ['test'], 'queue', [], true],
    ['p', '', 'test', 'queue', [], true],
    ['missing', 'a', 'test', 'steer', [], true],
    ['p', 'a', 'Investigate only, check this', 'steer', [], true]
  ]) assert.throws(() => desktop['queue:thread'](project, agent, text, mode, images, owner))
  assert.throws(() => desktop['queue:reorder']('p', ['a', null]))
  assert.throws(() => desktop['queue:edit']('p', 'a', 1))
  assert.throws(() => desktop['queue:threadRetry']('p', 'a', 'yes'))
  await assert.rejects(callRemote(backend, 'send', 'threads.message', ['p', 'a', 'Only investigate this', 'queue']), /project chat/)
  await assert.rejects(callRemote(backend, 'view', 'threads.message', ['p', 'a', 'test', 'queue']), /only view/)
  assert.deepEqual(actions, [])
})

test('both transports preserve queue semantics and supply their own message origin', async () => {
  const { desktop, backend, actions } = fixture()
  const picture = { data: 'AAAA', mediaType: 'image/png' }
  desktop['queue:thread']('p', 'a', 'words', 'queue', [{ ...picture, extra: true }], true)
  await callRemote(backend, 'send', 'threads.message', ['p', 'a', 'words', 'queue'])
  desktop['queue:thread']('p', 'a', 'generated', 'steer')
  assert.deepEqual(actions, [
    ['restore', 'resolved', 'a'], ['owner', 'resolved', 'a', 'words', 'thread'],
    ['thread', 'resolved', 'a', 'words', 'queue', [picture], true, 'thread'],
    ['restore', 'resolved', 'a'], ['owner', 'resolved', 'a', 'words', 'phone'],
    ['thread', 'resolved', 'a', 'words', 'queue', [], true, 'phone'],
    ['restore', 'resolved', 'a'], ['thread', 'resolved', 'a', 'generated', 'steer', [], true, undefined]
  ])
  actions.length = 0
  desktop['queue:send']('p', '', [picture], 'queue', true)
  await callRemote(backend, 'send', 'chat.send', ['p', 'hello', 'steer'])
  desktop['queue:threadRetry']('p', 'm', true)
  await callRemote(backend, 'send', 'threads.messageRetry', ['p', 'm'])
  assert.deepEqual(actions, [
    ['chat', 'resolved', '', [picture], 'queue', { byYou: true, owner: 'chat' }],
    ['chat', 'resolved', 'hello', [], 'steer', { byYou: true, owner: 'phone' }],
    ['retry', 'resolved', 'm', true], ['retry', 'resolved', 'm']
  ])
})

test('desktop reads, edits and pushes keep attachment counts without copying payloads or mutating originals', async () => {
  const { queueForWindow } = await import('../src/main/queueViewCore.ts')
  const images = [{ mediaType: 'image/png', data: 'A'.repeat(1024 * 1024) }]
  const q = { chat: [{ images }], threads: [{ images }, { pictures: 3 }], skipped: [{ images }] }
  const { desktop } = createQueueCommands({
    projectId: id => id,
    queue: { getQueue: () => q, edit: async () => q }
  })
  for (const result of [desktop['queue:get']('p'), await desktop['queue:edit']('p', 'one', 'edit'), queueForWindow(q)]) {
    assert.ok(JSON.stringify(result).length < 512)
    assert.equal(result.chat[0].pictures, 1)
    assert.equal(result.threads[0].pictures, 1)
    assert.equal(result.threads[1].pictures, 3)
    assert.equal(result.skipped[0].pictures, 1)
  }
  assert.equal(q.chat[0].images[0].data.length, 1024 * 1024)
  assert.equal(q.threads[0].images.length, 1)
  assert.equal(q.skipped[0].images.length, 1)
})
