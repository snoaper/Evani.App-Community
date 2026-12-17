// Each offscreen WebView2 test needs a fresh event loop. Build the test
// executable once so Cargo never tries to relink it while Windows closes it.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

if (process.platform !== 'win32') throw Error('The WebView2 checks need Windows.')
const run = (program, args, options = {}) => {
  const result = spawnSync(program, args, {
    windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 32 * 1024 * 1024, ...options
  })
  if (result.error) throw result.error
  return result
}
const build = run('cargo', [
  'test', '--locked', '--manifest-path', 'rust-shell/Cargo.toml', '-p', 'evani-shell', '--bin', 'evani-shell',
  '--no-run', '--message-format=json-render-diagnostics'
])
assert.equal(build.status, 0, 'Could not build the native shell tests')
const artifact = build.stdout.trim().split('\n').map(line => JSON.parse(line))
  .find(item => item.reason === 'compiler-artifact' && item.target.name === 'evani-shell' && item.profile.test)
assert.ok(artifact?.executable, 'No native shell test executable')
const names = [
  'wv2::live::proofs_live', 'wv2::live::partitions_folders', 'wv2::live::partitions_profiles',
  'wv2::live::parking_live', 'keep_running::live::export_speed'
]
for (const name of names) {
  console.log('Running', name)
  const result = run(artifact.executable, [name, '--ignored', '--exact', '--test-threads=1'], {
    cwd: resolve('rust-shell/shell'), env: { ...process.env, KR_MODE: 'real' }
  })
  process.stdout.write(result.stdout)
  if (result.status !== 0 || !result.stdout.includes('1 passed')) process.exitCode = 1
}
