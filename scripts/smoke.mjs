// Run only the locally built client in a throwaway profile. The application's
// built-in smoke mode uses synthetic projects and stand-in model services.
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { GATE_FILE, gateVerdict, parseCheckList } from '../rust-shell/scripts/gateCore.mjs'
import checks from '../rust-shell/safety/checks.json' with { type: 'json' }

if (!existsSync('out/main/index.js')) throw Error('Run npm run build first.')
const electron = createRequire(import.meta.url)('electron')
if (!existsSync(electron)) throw Error('Install the Electron runtime with npm ci --include=dev first.')
const profile = mkdtempSync(join(tmpdir(), 'evani-community-smoke-'))
const env = { ...process.env, EVANI_PROFILE: profile, VIBEDECK_PROFILE: profile,
  EVANI_HEADLESS: '1', VIBEDECK_HEADLESS: '1', npm_node_execpath: process.execPath }
// Exercise the compiled page even in a dev shell. A smoke run must never write
// a launcher's health verdict or a diagnostic file outside its own profile.
delete env.ELECTRON_RUN_AS_NODE
delete env.ELECTRON_RENDERER_URL
for (const name of ['HEALTH_FILE', 'GUARD_BEACON', 'WRITE_METER']) {
  delete env['EVANI_' + name]
  delete env['VIBEDECK_' + name]
}
const started = Date.now()
const result = spawnSync(electron, ['.', '--smoke-test', '--mute-audio', '--user-data-dir=' + profile],
  { windowsHide: true, env, stdio: 'inherit', timeout: 240_000 })
try {
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error('Electron exited with ' + (result.signal ?? result.status))
  const gate = JSON.parse(readFileSync(join(profile, GATE_FILE), 'utf8'))
  const verdict = gateVerdict(gate, parseCheckList(checks))
  if (!verdict.ok) throw new Error(verdict.summary)
  console.log('[smoke]', verdict.summary)
  console.log('[smoke] ms', { launchToChecks: Date.parse(gate.startedAt) - started, checks: gate.ms, total: Date.now() - started })
  console.table(gate.results.map(({ id, status, ms }) => ({ id, status, ms })))
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
} catch (error) {
  console.error('Smoke test failed.', error.message, 'Inspect the local logs in', profile)
  process.exitCode = 1
}
