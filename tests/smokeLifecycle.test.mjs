import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'
import { gateVerdict, runChecks } from '../rust-shell/scripts/gateCore.mjs'
import { limitTimer } from '../src/main/limitTimerCore.ts'

test('the checklist deadline cancels the active helper and retains the timeout verdict', async () => {
  const list = { version: 1, budgetMs: 2000, checks: [{ id: 'probe', level: 'required', timeoutMs: 15 }] }
  let stopped = 0, parent
  const gate = await runChecks(list, {
    probe: signal => new Promise(resolve => {
      parent = signal
      limitTimer(60_000, () => { stopped++; resolve('cleanup') }, { signal })
    })
  })
  assert.equal(stopped, 1)
  assert.equal(getEventListeners(parent, 'abort').length, 0)
  assert.equal(gate.results[0].status, 'timed-out')
  assert.equal(gateVerdict(gate, list).ok, false)
  assert.equal(gateVerdict({ ...gate, results: [] }, list).ok, false)
})

test('timer expiry and normal teardown detach cancellation listeners and cannot stop a later run', async () => {
  const parent = new AbortController()
  let stopped = 0
  const stop = () => { stopped++ }
  const opts = { signal: parent.signal, now: () => 0 }
  const clear = limitTimer(60_000, stop, opts)
  clear()
  assert.equal(getEventListeners(parent.signal, 'abort').length, 0)
  limitTimer(1, stop, opts)
  await wait(20)
  assert.equal(getEventListeners(parent.signal, 'abort').length, 0)
  parent.abort()
  assert.equal(stopped, 1)
  limitTimer(60_000, stop, opts)
  assert.equal(stopped, 2)
})
