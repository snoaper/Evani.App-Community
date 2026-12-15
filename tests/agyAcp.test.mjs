import assert from 'node:assert/strict'
import { register } from 'node:module'
import { setImmediate as tick } from 'node:timers/promises'
import test from 'node:test'
register('./ts-resolve.mjs', import.meta.url)
const { acpClient, acpOptionFor, ACP_PROTOCOL_VERSION } = await import('../src/main/agyAcpCore.ts')
const { runGemini } = await import('../src/main/geminiWorkerCore.ts')

function processFixture() {
  const sent = []
  let receive, exit, killed = 0
  const proc = {
    write: line => sent.push(JSON.parse(line)),
    onLine: cb => { receive = cb },
    onExit: cb => { exit = cb },
    kill: () => { killed++ } // no exit until the test supplies it
  }
  const emit = message => receive(JSON.stringify({ jsonrpc: '2.0', ...message }))
  async function reply(method, result) {
    const request = sent.findLast(m => m.method === method)
    assert.ok(request, method)
    emit({ id: request.id, result })
    await tick()
    return request.params
  }
  const ask = (id, params = {}) => emit({
    id, method: 'session/request_permission',
    params: {
      sessionId: 'session', toolCall: { kind: 'read', toolCallId: 'item', title: 'Read notes' },
      options: [
        { kind: 'allow_always', name: 'Always allow', optionId: 'always' },
        { kind: 'allow_once', name: 'Allow once', optionId: 'once' },
        { kind: 'reject_once', name: 'Decline', optionId: 'no' }
      ], ...params
    }
  })
  const update = text => emit({ method: 'session/update', params: {
    sessionId: 'session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
  } })
  return { proc, sent, emit, reply, ask, update, exit: code => exit(code), killed: () => killed }
}

function worker(f, overrides = {}, input = {}) {
  return runGemini({
    startAcp: () => f.proc, askPermission: async () => 'deny', onUpdate: () => {},
    runHeadless: async () => assert.fail('unexpected headless dispatch'),
    setTimeout, clearTimeout, ...overrides
  }, { cwd: '.', prompt: 'fixture', ...input })
}

test('ACP negotiates, resumes native sessions and limits approval to one step', async t => {
  const f = processFixture()
  const answers = []
  const run = worker(f, { askPermission: async ask => { answers.push(ask.title); return 'allow' } }, {
    resume: { via: 'acp', sessionId: 'session' }
  })
  t.after(() => run.stop())
  const init = await f.reply('initialize', { protocolVersion: ACP_PROTOCOL_VERSION, agentCapabilities: { loadSession: true } })
  assert.deepEqual(init.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false })
  assert.equal((await f.reply('session/load', {})).sessionId, 'session')
  assert.ok(!f.sent.some(m => m.method === 'session/new'))
  f.ask('normal')
  f.ask('wrong', { sessionId: 'different' })
  f.ask('offer', { toolCall: { kind: 'execute', title: 'Buy more credits' } })
  f.ask('unknown', { options: [{ kind: 'future', name: 'Unknown', optionId: 'x' }] })
  f.emit({ id: 'tool', method: 'terminal/create', params: {} })
  await tick()
  const result = id => f.sent.find(m => m.id === id)
  assert.deepEqual(answers, ['Read notes'])
  assert.deepEqual(result('normal').result.outcome, { outcome: 'selected', optionId: 'once' })
  assert.equal(result('wrong').result.outcome.outcome, 'cancelled')
  assert.equal(result('offer').result.outcome.optionId, 'no')
  assert.equal(result('unknown').result.outcome.outcome, 'cancelled')
  assert.equal(result('tool').error.code, -32601)
  assert.equal(acpOptionFor({ options: [{ kind: 'allow_once', name: 'Allow for session', optionId: 'one' }] }, 'allow'), null)
  f.update('synthetic report')
  await f.reply('session/prompt', { stopReason: 'end_turn' })
  assert.deepEqual(await run.done, { via: 'acp', report: 'synthetic report', sessionId: 'session', stopReason: 'end_turn', paidRefused: true })
  assert.equal(f.killed(), 1)
})

test('close rejects outstanding requests without waiting for exit and ignores stale updates', async () => {
  const f = processFixture()
  const updates = []
  const client = acpClient(f.proc, { onUpdate: event => updates.push(event), onPermission: async () => 'deny' })
  const pending = client.prompt('session', 'fixture')
  client.close()
  client.close()
  await assert.rejects(pending, /stopped/)
  f.update('late')
  f.ask('late')
  assert.deepEqual(updates, [])
  assert.equal(f.sent.length, 1)
  assert.equal(f.killed(), 1)
  f.exit(9)
  assert.equal(await client.exited, 9)
  await assert.rejects(client.initialize(), /stopped/)
})

test('cancel aborts outstanding permission cards, even when the answer arrives later', async () => {
  const f = processFixture()
  const answer = Promise.withResolvers()
  let signal
  const client = acpClient(f.proc, { onUpdate() {}, onPermission: (_, s) => { signal = s; return answer.promise } })
  const pending = client.prompt('session', 'fixture')
  f.ask('card')
  client.cancel('session')
  assert.ok(signal.aborted)
  answer.resolve('allow')
  await tick()
  assert.deepEqual(f.sent.at(-1).result.outcome, { outcome: 'cancelled' })
  await f.reply('session/prompt', { stopReason: 'cancelled' })
  assert.equal(await pending, 'cancelled')
  client.close()
})

test('a transport write failure rejects a prompt even without a timeout', async () => {
  const f = processFixture()
  f.proc.write = () => { throw Error('closed pipe') }
  const client = acpClient(f.proc, { onUpdate() {}, onPermission: async () => 'deny' })
  await assert.rejects(client.prompt('session', 'fixture'), /could not receive/)
  client.close()
})

test('a stopped worker forces a nonresponsive session closed only once', async () => {
  const f = processFixture()
  const timers = new Map()
  const run = worker(f, {
    setTimeout: (fn, ms) => { timers.set(ms, fn); return ms },
    clearTimeout: ms => timers.delete(ms)
  })
  await f.reply('initialize', { protocolVersion: ACP_PROTOCOL_VERSION })
  await f.reply('session/new', { sessionId: 'session' })
  run.stop()
  run.stop()
  assert.equal(f.sent.filter(m => m.method === 'session/cancel').length, 1)
  timers.get(3000)()
  assert.equal((await run.done).stopped, true)
  assert.equal(f.killed(), 1)
  assert.equal(timers.size, 0)
})

test('stopping an initializing worker prevents a late handshake or fallback starting work', async () => {
  const f = processFixture()
  const run = worker(f, { confirmHeadless: async () => assert.fail('unexpected fallback') })
  run.stop()
  run.stop()
  await f.reply('initialize', { protocolVersion: ACP_PROTOCOL_VERSION })
  assert.equal((await run.done).stopped, true)
  assert.deepEqual(f.sent.map(m => m.method), ['initialize'])
  assert.equal(f.killed(), 1)
})

test('an unsupported resume or a self-approving mode cannot silently start a new session', async () => {
  for (const resume of [undefined, { via: 'acp', sessionId: 'session' }]) {
    const f = processFixture()
    const run = worker(f, {}, { resume })
    await f.reply('initialize', { protocolVersion: ACP_PROTOCOL_VERSION })
    if (!resume) await f.reply('session/new', { sessionId: 'session', modes: { currentModeId: 'auto', availableModes: [{ id: 'auto' }] } })
    assert.ok((await run.done).failed)
    assert.ok(!f.sent.some(m => m.method === 'session/prompt'))
    assert.equal(f.killed(), 1)
  }
})

test('headless fallback requires a fresh confirmation and respects stop while waiting', async () => {
  const confirm = Promise.withResolvers()
  const run = worker(null, {
    startAcp: () => { throw new Error('unavailable') },
    confirmHeadless: () => confirm.promise
  })
  await tick()
  run.stop()
  confirm.resolve(true)
  assert.equal((await run.done).stopped, true)
})
