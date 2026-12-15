import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
register('./ts-resolve.mjs', import.meta.url)

function scratch(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'evani-startup-boundary-')))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}

test('the work path and ledger resolve the same isolated checkout without creating it', async t => {
  const root = scratch(t)
  const { devWorkRoot, devWorkBase } = await import('../scripts/devWork.mjs')
  const paths = await import('../scripts/devWorkPaths.mjs')
  assert.equal(devWorkRoot, paths.devWorkRoot)
  assert.equal(devWorkBase, paths.devWorkBase)
  const repo = join(root, 'project')
  const env = { EVANI_DEV_WORK: join(root, 'cache'), APPDATA: join(root, 'roaming') }
  assert.notEqual(devWorkRoot(repo, env), devWorkRoot(join(root, 'another', 'project'), env))
  assert.equal(existsSync(env.EVANI_DEV_WORK), false)
  assert.throws(() => devWorkRoot(repo, { ...env, EVANI_DEV_WORK: repo }), /inside the project/)
  assert.throws(() => devWorkRoot(repo, { ...env, EVANI_DEV_WORK: join(env.APPDATA, 'Evani.App') }), /live app/)
})

test('the two disk readers share identity checks and reject a directory link', async t => {
  const root = scratch(t)
  const folder = join(root, 'data')
  const link = join(root, 'shortcut')
  mkdirSync(folder)
  writeFileSync(join(folder, 'example'), 'synthetic')
  symlinkSync(folder, link, process.platform === 'win32' ? 'junction' : 'dir')
  const checks = await import('../src/main/diskIdentityCore.ts')
  const hold = await import('../src/main/diskHoldCore.ts')
  assert.equal(checks.recoveryIdentity, hold.recoveryIdentity)
  assert.equal(checks.linkFree, hold.linkFree)
  assert.equal(checks.linkFree(folder), true)
  assert.ok(checks.recoveryIdentity(folder))
  assert.equal(checks.recoveryIdentity(folder, true), null)
  assert.equal(checks.linkFree(join(link, 'example')), false)
  assert.equal(checks.recoveryIdentity(link), null)
})

test('the copy policy rechecks the branch tip, ignored results, changes and reachability before releasing a copy', async t => {
  const root = scratch(t)
  const { branchSavedRefusal } = await import('../src/main/diskPolicyCore.ts')
  const copies = await import('../src/main/diskCopiesCore.ts')
  assert.equal(branchSavedRefusal, copies.branchSavedRefusal)
  writeFileSync(join(root, 'file.txt'), 'keep')
  const head = 'a'.repeat(40)
  const item = { path: root, policy: { tier: 'branch-saved', head } }
  const check = changes => branchSavedRefusal(item, { head, branch: 'saved' }, root, async (_, args) => {
    const key = args[0] === 'ls-files' ? (args.includes('-v') ? 'tracking' : 'ignored') : args[0]
    const results = { 'rev-parse': head, 'for-each-ref': 'refs/heads/saved', ...changes }
    return { code: 0, stdout: results[key] ?? '', stderr: '' }
  })
  assert.equal(await check({}), null)
  assert.match(await check({ 'rev-parse': 'b'.repeat(40) }), /moved/)
  assert.match(await check({ status: '? file.txt\0' }), /not committed/)
  assert.match(await check({ tracking: 'S file.txt\0' }), /not watching/)
  assert.match(await check({ ignored: 'file.txt\0' }), /finished result/)
  assert.match(await check({ 'for-each-ref': '' }), /no branch/)
})

test('a project scan still applies the final job check to an old scratch folder', async t => {
  const root = scratch(t)
  const { scanProject } = await import('../src/main/diskScanCore.ts')
  const { DISK_DEFAULTS } = await import('../src/shared/diskRetention.ts')
  const dir = join(root, '.evani', 'tmp', 'example')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'data.txt'), 'saved')
  const scan = await scanProject('sample', root, DISK_DEFAULTS, {
    git: async () => null, running: async () => [], jobState: () => 'open', jobAround: () => 'some',
    jobUses: () => true, allowed: [root], now: () => Date.now() + 40 * 86_400_000
  })
  // .evani/tmp/<name> is the container. Each child is a candidate.
  const item = scan.items.find(it => it.id === '.evani/tmp/example/data.txt')
  assert.ok(item, JSON.stringify(scan.items.map(it => it.id)))
  assert.equal(item.deletable, false)
  assert.notEqual(item.firm, 'safe')
  assert.ok(existsSync(join(dir, 'data.txt')))
})
