import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { DATA_FOLDER_NAME, LEGACY_DATA_FOLDER_NAME } from '../scripts/dataFolder.mjs'
register('./ts-resolve.mjs', import.meta.url)
const { resolvePremium } = await import('../src/shared/entitlement.ts')
const { parseCloudStatus } = await import('../src/shared/evaniCloud.ts')

test('a cached Plus plan is valid only for the same signed-in account before expiry', () => {
  const account = { userId: 'alice', plan: 'monthly', expiresAt: 2000 }
  const plan = (accountUserId, now) => resolvePremium({ record: { account }, packaged: true, ownerPC: false, headless: false, accountUserId, now })
  assert.equal(plan('alice', 1000).source, 'account')
  assert.equal(plan('alice', 2000).premium, false)
  assert.equal(plan('bob', 1000).premium, false)
  assert.equal(plan(undefined, 1000).premium, false)
})

test('the hosted wallet requires a well-formed reading', () => {
  const response = { schemaVersion: 1, service: { state: 'ready' }, commerce: { state: 'unavailable' }, wallet: { state: 'available', availableCredits: 15, reservedCredits: 2 } }
  assert.equal(parseCloudStatus(response).wallet.availableCredits, 15)
  assert.equal(parseCloudStatus({ ...response, wallet: {} }).wallet.availableCredits, null)
  assert.equal(parseCloudStatus({ ...response, schemaVersion: 0 }).commerce.purchaseEnabled, false)
})

test('the community profile, license and source boundary remain separate', () => {
  assert.equal(DATA_FOLDER_NAME, 'Evani Community')
  assert.notEqual(LEGACY_DATA_FOLDER_NAME, 'VibeDeck')
  assert.equal(JSON.parse(readFileSync('package.json', 'utf8')).license, 'MIT')
  assert.match(readFileSync('LICENSE', 'utf8'), /MIT License/)
  for (const dir of ['platform/server', 'platform/infra', 'rust-shell/evani-link']) assert.equal(existsSync(dir), false, dir)
  assert.doesNotMatch(readFileSync('src/main/evaniPlatformCore.ts', 'utf8'), /\/harness\/owner\//)
})
