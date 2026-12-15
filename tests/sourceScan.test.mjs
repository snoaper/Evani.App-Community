import assert from 'node:assert/strict'
import test from 'node:test'
import { sourceFinding } from '../scripts/scan-source.mjs'

test('the public scan reports rule names only and still checks files with known stand-ins', () => {
  const file = 'src/main/safetyGate.ts'
  const fixture = "ANTHROPIC_API_KEY: '" + ['sk', 'ant', 'api03', 'stand-in-for-the-safety-check'].join('-') + "'"
  assert.equal(sourceFinding(file, fixture), null)
  const marker = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ')
  assert.equal(sourceFinding(file, fixture + '\n' + marker), 'private-key')
  assert.equal(sourceFinding('fixture.ts', marker), 'private-key')
})
