import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { register } from 'node:module'
import { setImmediate as tick } from 'node:timers/promises'
import test from 'node:test'
register('./ts-resolve.mjs', import.meta.url)
const { createServiceShutdown } = await import('../src/main/serviceShutdown.ts')

test('service cleanup uses one listener and other services still stop after errors', async () => {
  const app = new EventEmitter()
  const stopped = [], failures = []
  const register = createServiceShutdown(run => app.on('will-quit', run), name => {
    failures.push(name)
    if (name === 'synchronous') throw Error('diagnostic also failed')
  })
  register('first', () => stopped.push('outdated'))
  register('first', () => stopped.push('first'))
  register('synchronous', () => { throw Error('synthetic') })
  register('background', async () => { throw Error('synthetic') })
  for (let id = 0; id < 12; id++) register('service-' + id, () => stopped.push(id))
  assert.equal(app.listenerCount('will-quit'), 1)
  app.emit('will-quit')
  assert.deepEqual(stopped, ['first', ...Array.from({ length: 12 }, (_, i) => i)])
  await tick()
  assert.deepEqual(failures, ['synchronous', 'background'])
})
