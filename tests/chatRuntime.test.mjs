import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { register } from 'node:module'
import { setImmediate as tick } from 'node:timers/promises'
import test from 'node:test'
register('./ts-resolve.mjs', import.meta.url)

const { ChatInbox } = await import('../src/main/chatRuntime.ts')
const { capabilitiesOf, ORCHESTRATOR_MIN_CONTEXT } = await import('../src/shared/capabilities.ts')
const { ClaudeChatRuntime, claudeTurnOutcome } = await import('../src/main/claudeChatRuntime.ts')
const { CodexChatRuntime, codexInput, CODEX_CHAT_CLI_VERSION } = await import('../src/main/codexChatRuntimeCore.ts')

test('model admission and runtime controls are independent evidence', () => {
  const codex = { engine: 'codex', model: 'fixture', inputs: ['text'] }
  const candidate = capabilitiesOf(codex)
  const live = capabilitiesOf({ ...codex, codexRuntime: true })
  assert.equal(candidate.steer || candidate.pause, false)
  assert.ok(live.steer && live.pause)
  assert.equal(live.imagesIn || live.plugins || live.chrome, false)
  const local = { engine: 'local', model: 'fixture', caps: { tools: true, images: false, contextTokens: ORCHESTRATOR_MIN_CONTEXT } }
  assert.equal(capabilitiesOf(local).orchestrate, true)
  for (const change of [{ tools: null }, { tools: false }, { contextTokens: ORCHESTRATOR_MIN_CONTEXT - 1 }]) {
    assert.equal(capabilitiesOf({ ...local, caps: { ...local.caps, ...change } }).orchestrate, false)
  }
  const failed = capabilitiesOf({ ...local, proven: { at: '2026-01-01', result: 'fails', note: 'fixture' } })
  assert.equal(failed.tools || failed.orchestrate, false)
  assert.equal(capabilitiesOf({ engine: 'claude', model: 'fixture', chromeOn: true }).chrome, true)
})

test('a refused handoff keeps the original message before later inputs with no duplicate', async () => {
  const inbox = new ChatInbox()
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }
  const items = [1, 2, 3].map(id => ({ id, content: [image, { type: 'text', text: String(id) }] }))
  for (const item of items) inbox.push(item)
  const sent = []
  const runtime = {
    send(message) {
      if (message.id === 2) {
        inbox.push({ id: 4 })
        throw Error('held')
      }
      sent.push(message)
    }
  }
  await assert.rejects(inbox.forwardTo(runtime, m => ({ id: m.id, input: codexInput(m.content) }), () => true), /held/)
  assert.deepEqual(sent, [{ id: 1, input: [{ type: 'image', url: 'data:image/png;base64,AAAA' }, { type: 'text', text: '1' }] }])
  const pending = inbox.take()
  assert.equal(pending[0], items[1])
  assert.deepEqual(pending.map(m => m.id), [2, 3, 4])
})

test('Claude keeps one SDK session, options, native messages and pending inputs', async () => {
  const inbox = new ChatInbox()
  let opened = 0, closed = 0, interrupted = 0
  const options = { canUseTool: () => assert.fail('an unused callback was invoked') }
  const event = { type: 'result', subtype: 'success', is_error: false }
  const session = {
    async *[Symbol.asyncIterator]() { yield event },
    async interrupt() { interrupted++ },
    close() { closed++ }
  }
  const runtime = new ClaudeChatRuntime(inbox, options, args => {
    opened++
    assert.equal(args.prompt, inbox)
    assert.equal(args.options, options)
    return session
  })
  const input = { uuid: 'first', message: { content: 'synthetic' } }
  runtime.send(input)
  await runtime.interrupt()
  assert.equal(runtime.start(), session)
  assert.equal(runtime.start(), session)
  assert.equal((await inbox[Symbol.asyncIterator]().next()).value, input)
  assert.equal((await Array.fromAsync(session))[0], event)
  await runtime.interrupt()
  runtime.close()
  runtime.close()
  await runtime.interrupt()
  assert.throws(() => runtime.send(input), /closed/)
  assert.throws(() => runtime.start(), /closed/)
  assert.deepEqual({ opened, interrupted, closed }, { opened: 1, interrupted: 1, closed: 1 })
  assert.equal(claudeTurnOutcome(event, false), 'ok')
  assert.equal(claudeTurnOutcome({ ...event, is_error: true }, false), 'error')
  assert.equal(claudeTurnOutcome({ ...event, subtype: 'error_during_execution' }, false), 'error')
  assert.equal(claudeTurnOutcome(event, true), 'stopped')
})

// Script only the app-server wire. The real runtime owns framing, correlation,
// approvals, cancellation and the lifecycle of the EventEmitter child.
function codex(t, overrides = {}) {
  const outbound = [], logs = [], saved = []
  let started = 0, stopped = 0
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), {
      write: line => { outbound.push(JSON.parse(line)); return true },
      end() {}
    })
  })
  const runtime = new CodexChatRuntime({
    cwd: '.', model: 'synthetic', instructions: '', standIn: true, cliVersion: CODEX_CHAT_CLI_VERSION,
    now: () => 123, start: () => { started++; return child }, stop: () => { stopped++ },
    log: line => logs.push(line), beforeFirstTurn: (...args) => saved.push(args),
    approve: async () => false, ask: async () => ({}), ...overrides
  })
  t.after(() => runtime.close())
  const receive = message => child.stdout.emit('data', Buffer.from(JSON.stringify(message) + '\n'))
  const reply = async (method, result) => {
    const req = outbound.findLast(r => r.method === method)
    assert.ok(req, method)
    receive({ id: req.id, result })
    await tick()
    return req.params
  }
  const begin = async () => {
    const events = runtime.start()
    assert.equal(runtime.start(), events)
    await reply('initialize', {})
    await reply(overrides.threadId ? 'thread/resume' : 'thread/start', { thread: { id: 'thread', createdAt: 12 } })
    return events[Symbol.asyncIterator]()
  }
  const message = { id: 'input', input: [{ type: 'text', text: 'fixture' }] }
  const active = async () => {
    runtime.send(message)
    const stream = await begin()
    await reply('turn/start', { turn: { id: 'turn', status: 'inProgress' } })
    return stream
  }
  const request = (id, method, params = {}) => receive({ id, method, params: { threadId: 'thread', turnId: 'turn', ...params } })
  return { runtime, child, outbound, logs, saved, receive, reply, begin, message, active, request, counts: () => [started, stopped] }
}

test('closing before startup never creates an engine or accepts future input', async t => {
  const claude = new ClaudeChatRuntime(new ChatInbox(), {}, () => assert.fail('opened SDK'))
  claude.close()
  assert.throws(() => claude.start(), /closed/)
  const c = codex(t)
  c.runtime.close()
  assert.deepEqual(await Array.fromAsync(c.runtime.start()), [])
  assert.throws(() => c.runtime.send(c.message), /held/)
  assert.deepEqual(c.counts(), [0, 0])
})

test('Codex binds a fresh thread at dispatch and normalizes interruption without closing the session', async t => {
  const c = codex(t)
  const stream = await c.begin()
  assert.deepEqual(c.saved, [])
  assert.equal((await stream.next()).value.kind, 'ready')
  c.runtime.send(c.message)
  assert.deepEqual(c.saved, [['thread', 12000]])
  const params = await c.reply('turn/start', { turn: { id: 'turn', status: 'inProgress' } })
  assert.equal(params.clientUserMessageId, 'input')
  assert.equal(params.approvalPolicy, 'on-request')
  const interrupt = c.runtime.interrupt()
  assert.deepEqual(await c.reply('turn/interrupt', {}), { threadId: 'thread', turnId: 'turn' })
  await interrupt
  const completion = { method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'interrupted' } } }
  c.receive(completion)
  c.receive(completion)
  assert.equal(c.runtime.idle(), true)
  c.runtime.close()
  c.runtime.close()
  const events = await Array.fromAsync({ [Symbol.asyncIterator]: () => stream })
  assert.deepEqual(events.filter(e => e.kind === 'done'), [{ kind: 'done', outcome: 'stopped', inputIds: ['input'] }])
  assert.deepEqual(c.counts(), [1, 1])
  assert.throws(() => c.runtime.send(c.message), /held/)
})

test('a missing acknowledgement holds a resumed conversation without starting another turn', async t => {
  const c = codex(t, { threadId: 'thread', hasHistory: true })
  c.runtime.send(c.message)
  await c.begin()
  assert.deepEqual(c.saved, [])
  c.child.emit('exit', 1)
  const events = await Array.fromAsync(c.runtime.start())
  assert.match(events.at(-1).reason, /could not confirm/)
  assert.deepEqual(c.outbound.filter(m => /^(thread|turn)\//.test(m.method)).map(m => m.method), ['thread/resume', 'turn/start'])
  assert.deepEqual(c.counts(), [1, 1])
})

test('Codex validates the active turn and never widens the protected execution profile', async t => {
  const approvals = []
  const c = codex(t, { protectedProfile: true, approve: async (...args) => { approvals.push(args); return true } })
  await c.active()
  c.request('old', 'item/commandExecution/requestApproval', { turnId: 'expired', command: 'echo test' })
  assert.match(c.outbound.at(-1).error.message, /not active/)
  c.request('scope', 'item/permissions/requestApproval')
  assert.deepEqual(c.outbound.at(-1).result, { permissions: {}, scope: 'turn' })
  c.request('one', 'item/commandExecution/requestApproval', { itemId: 'step', command: 'echo test' })
  assert.equal(c.outbound.at(-1).result.decision, 'decline')
  assert.deepEqual(approvals, [])
  assert.equal((await Array.fromAsync(c.runtime.start())).at(-1).kind, 'held')
})

test('unknown Codex requests hold the runtime and diagnostics omit arguments', async t => {
  const c = codex(t)
  await c.active()
  c.request('new', 'future/request', { body: 'private-test-input' })
  const events = await Array.fromAsync(c.runtime.start())
  assert.equal(events.at(-1).cause, 'protocol')
  assert.equal(c.outbound.at(-1).error.code, -32601)
  assert.doesNotMatch(JSON.stringify([events, c.logs]), /private-test-input/)
})

test('a late approval cannot outlive its Codex turn or affect a reused request ID', async t => {
  const pending = []
  const c = codex(t, {
    approve: (_, __, id, signal) => new Promise(resolve => pending.push({ id, signal, resolve }))
  })
  await c.active()
  const method = 'item/commandExecution/requestApproval'
  c.request('card', method, { itemId: 'old', command: 'echo first' })
  c.receive({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'interrupted' } } })
  assert.ok(pending[0].signal.aborted)
  c.receive({ method: 'turn/started', params: { threadId: 'thread', turn: { id: 'next' } } })
  c.request('card', method, { turnId: 'next', itemId: 'new', command: 'echo second' })
  const first = c.outbound.length
  pending[0].resolve(true)
  await tick()
  assert.equal(c.outbound.length, first)
  pending[1].resolve(false)
  await tick()
  assert.deepEqual(c.outbound.slice(first), [{ id: 'card', result: { decision: 'decline' } }])
})

test('an active approval is cancelled when a Codex session closes', async t => {
  let signal
  const c = codex(t, { approve: async (_, __, ___, s) => { signal = s; return true } })
  await c.active()
  c.request('card', 'item/commandExecution/requestApproval', { itemId: 'step', command: 'echo test' })
  c.runtime.close()
  await tick()
  assert.ok(signal.aborted)
  assert.ok(!c.outbound.some(r => r.id === 'card' && r.result))
})

test('a duplicate pending request holds Codex and cancels the original question', async t => {
  const signals = []
  const c = codex(t, { ask: async (_, signal) => { signals.push(signal); return {} } })
  await c.active()
  for (let i = 0; i < 2; i++) c.request('q', 'item/tool/requestUserInput', { questions: [] })
  await tick()
  assert.equal(signals.length, 1)
  assert.ok(signals[0].aborted)
  assert.equal((await Array.fromAsync(c.runtime.start())).at(-1).cause, 'protocol')
  assert.ok(!c.outbound.some(r => r.id === 'q' && r.result))
})
