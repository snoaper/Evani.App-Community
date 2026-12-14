// The sidecar's end of the link (link.cjs). Run: node --test rust-shell/bridge/link.test.cjs
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { createLink } = require('./link.cjs')

function fake() {
  const out = []
  const link = createLink({ send: (m) => out.push(JSON.parse(JSON.stringify(m))) })
  return { link, out }
}
const tick = () => new Promise((r) => setImmediate(r))

test('a call goes out as {t:call} and its reply settles it', async () => {
  const { link, out } = fake()
  const a = link.call('view.navigate', { url: 'https://x/' })
  const b = link.call('native.beep')
  assert.deepEqual(out, [
    { t: 'call', id: 1, op: 'view.navigate', args: { url: 'https://x/' } },
    { t: 'call', id: 2, op: 'native.beep', args: null }
  ])
  assert.equal(link.pending, 2)
  // Replies may come in any order.
  assert.equal(link.handle({ t: 'reply', id: 2, ok: false, error: 'native.beep isn’t available in the Rust shell yet.' }), true)
  assert.equal(link.handle({ t: 'reply', id: 1, ok: true, value: { allowed: true } }), true)
  assert.deepEqual(await a, { allowed: true })
  await assert.rejects(b, /isn’t available/)
  assert.equal(link.pending, 0)
  // A reply nobody waits for is ignored.
  assert.equal(link.handle({ t: 'reply', id: 99, ok: true, value: 1 }), true)
})

test('asks are answered by their handler, sync or async; others with null', async () => {
  const { link, out } = fake()
  link.onAsk('view.navigate', (args) => args.url.startsWith('https:'))
  link.onAsk('slow', async (args) => {
    await new Promise((r) => setTimeout(r, 10))
    return { got: args }
  })
  link.onAsk('throws', () => {
    throw new Error('nope')
  })
  link.onAsk('nothing', () => undefined)
  const err = console.error
  console.error = () => {}
  try {
    for (const [id, kind, args] of [[1, 'view.navigate', { url: 'https://a/' }], [2, 'slow', 5], [3, 'unknown', 1], [4, 'throws', 1], [5, 'nothing', 1]]) {
      assert.equal(link.handle({ t: 'ask', id, kind, args }), true)
    }
    await new Promise((r) => setTimeout(r, 40))
  } finally {
    console.error = err
  }
  const byId = Object.fromEntries(out.map((m) => [m.id, m]))
  assert.deepEqual(byId[1], { t: 'answer', id: 1, value: true })
  assert.deepEqual(byId[2], { t: 'answer', id: 2, value: { got: 5 } })
  for (const id of [3, 4, 5]) assert.deepEqual(byId[id], { t: 'answer', id, value: null })
  // One handler per kind; removing it lets another in.
  assert.throws(() => link.onAsk('slow', () => 1), /already has a handler/)
})

test('notes reach every listener; a throwing one does not stop the rest', async () => {
  const { link } = fake()
  const seen = []
  const off = link.on('power.resume', (a) => seen.push(['a', a]))
  link.on('power.resume', () => {
    throw new Error('x')
  })
  link.on('power.resume', (a) => seen.push(['c', a]))
  const err = console.error
  console.error = () => {}
  try {
    assert.equal(link.handle({ t: 'note', kind: 'power.resume', args: { at: 1 } }), true)
    off()
    link.handle({ t: 'note', kind: 'power.resume', args: 2 })
    link.handle({ t: 'note', kind: 'nobody', args: 3 })
  } finally {
    console.error = err
  }
  assert.deepEqual(seen, [['a', { at: 1 }], ['c', { at: 1 }], ['c', 2]])
})

test('other messages are not the link’s', () => {
  const { link } = fake()
  for (const t of ['invoke', 'send', 'window-event', 'theme', 'quit', 'welcome', undefined]) assert.equal(link.handle({ t }), false)
  assert.equal(link.handle(null), false)
})

test('close rejects pending calls and refuses new ones', async () => {
  const { link, out } = fake()
  const a = link.call('secret.get', { key: 'k' })
  link.close('the shell went away')
  await assert.rejects(a, /secret\.get: the link to the shell closed \(the shell went away\)/)
  await assert.rejects(link.call('secret.get'), /closed/)
  assert.equal(out.length, 1, 'nothing sent after close')
  await tick()
})

test('a send that throws rejects the call', async () => {
  const link = createLink({
    send: () => {
      throw new Error('could not be cloned')
    }
  })
  await assert.rejects(link.call('view.x', {}), /could not be cloned/)
  assert.equal(link.pending, 0)
})
