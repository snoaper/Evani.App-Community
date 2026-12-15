import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'
import commands from './fixtures/admin-deny-cases.json' with { type: 'json' }
import text from './fixtures/admin-plain-text-cases.json' with { type: 'json' }
register('./ts-resolve.mjs', import.meta.url)
const { adminDenial } = await import('../src/shared/adminPrompts.ts')
const { hiddenCharacterOf } = await import('../src/shared/adminJobs.ts')

// Also consumed by rust-shell/admin/src/{deny,proto}.rs. The fixtures are
// strings for the two parsers. Nothing here executes or elevates a command.
test('the client and native helper share the same administrative decision cases', () => {
  for (const { command, expect } of commands) {
    const decision = adminDenial(command)
    assert.equal(decision ? decision.action + ':' + decision.rule : null, expect, command)
  }
})

test('the phone confirmation and native helper agree on plainly displayed text', () => {
  for (const value of text.plain) assert.equal(hiddenCharacterOf(value), null)
  for (const value of text.refused) assert.ok(hiddenCharacterOf(value))
})
