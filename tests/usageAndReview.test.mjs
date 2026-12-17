import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
register('./ts-resolve.mjs', import.meta.url)

test('chat and the plugin scanner see the same usage marks before and after the background save', async t => {
  const { app } = await import('electron')
  const dir = mkdtempSync(join(tmpdir(), 'evani-usage-'))
  const original = app.getPath
  app.getPath = () => dir
  const { noteToolUse, usageFor } = await import('../src/main/toolUsage.ts')
  const { readUsage } = await import('../src/main/mcpSharedCore.ts')
  const { saveThread } = await import('../src/main/saveThreadCore.ts')
  const worker = saveThread()
  t.after(async () => {
    app.getPath = original
    await worker.close()
    rmSync(dir, { recursive: true, force: true })
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  noteToolUse('p', { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__test__read' }] } })
  noteToolUse('p', { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'fixture:demo' } }] } })
  assert.deepEqual(Object.keys(usageFor('p')).sort(), ['mcp:test', 'plugin:fixture'])
  assert.deepEqual(usageFor('other'), {})
  assert.equal(worker.pending(), 0)
  t.mock.timers.tick(2000)
  assert.equal(worker.pending(), 1)
  await worker.write(join(dir, 'barrier'), 'done').done
  assert.deepEqual(readUsage(join(dir, 'tool-usage.json')).p, usageFor('p'))
})

test('text and visual reviews keep one issue shape and one question matching rule', async () => {
  const common = await import('../src/shared/qqIssues.ts')
  const review = await import('../src/shared/qqLoop.ts')
  assert.equal(review.qqWorkerIssue, common.qqWorkerIssue)
  assert.equal(review.qqSameQuestion, common.qqSameQuestion)
  assert.ok(common.qqSameQuestion('Use warm lighting?', 'Should we use warm lights?'))
  assert.ok(!common.qqSameQuestion('Change the image?', 'Show a new window?'))
  const issue = { id: 'a', area: 'start', severity: 'blocker', problem: 'missing', expected: 'shown', verify: 'open', gap: 'blank' }
  assert.deepEqual(review.qqWorkerIssue({ ...issue, needs_user: true }), issue)
})
