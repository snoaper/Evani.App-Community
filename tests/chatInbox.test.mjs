import assert from 'node:assert/strict'
import test from 'node:test'
import { ChatInbox } from '../src/main/chatRuntime.ts'

test('overlapping reads settle in order, and close wakes every outstanding read', async () => {
  const inbox = new ChatInbox()
  const stream = inbox[Symbol.asyncIterator]()
  const reads = Array.from({ length: 4 }, () => stream.next())
  inbox.push('a')
  inbox.push('b')
  inbox.close()
  inbox.close()
  assert.deepEqual(await Promise.all(reads), [
    { done: false, value: 'a' }, { done: false, value: 'b' },
    { done: true, value: undefined }, { done: true, value: undefined }
  ])
  assert.throws(() => inbox.push('too late'), /closed/)
  assert.equal(inbox.size, 0)
})

test('queued edits and retry handoff preserve order across partially read batches', async () => {
  const inbox = new ChatInbox()
  const stream = inbox[Symbol.asyncIterator]()
  for (const id of [1, 2, 3]) inbox.push({ id })
  assert.equal((await stream.next()).value.id, 1)
  inbox.push({ id: 2 })
  inbox.push({ id: 4 })
  assert.equal(inbox.replace(m => m.id === 1, () => assert.fail()), false)
  assert.ok(inbox.replace(m => m.id === 2, m => ({ ...m, edited: true })))
  assert.ok(inbox.replace(m => m.id === 4, m => ({ ...m, edited: true })))
  assert.equal(inbox.size, 4)
  assert.deepEqual(inbox.take(), [{ id: 2, edited: true }, { id: 3 }, { id: 2 }, { id: 4, edited: true }])
  assert.equal(inbox.size, 0)
  inbox.push({ id: 5 })
  inbox.close()
  assert.deepEqual(await Array.fromAsync(inbox), [{ id: 5 }])
})

test('a closing stream drains every buffered event once, including a late terminal event', async () => {
  const inbox = new ChatInbox()
  for (let seq = 0; seq < 32768; seq++) inbox.push(seq)
  let count = 0
  for await (const event of inbox) {
    if (count === 0) { inbox.push(32768); inbox.close() }
    assert.equal(event, count++)
  }
  assert.equal(count, 32769)
  assert.equal(inbox.size, 0)
})
