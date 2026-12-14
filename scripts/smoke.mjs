// Run only the locally built client in a throwaway profile. The application's
// built-in smoke mode uses synthetic projects and stand-in model services.
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

if (!existsSync('out/main/index.js')) throw Error('Run npm run build first.')
const electron = createRequire(import.meta.url)('electron')
if (!existsSync(electron)) throw Error('Install the Electron runtime with npm ci --include=dev first.')
const profile = mkdtempSync(join(tmpdir(), 'evani-community-smoke-'))
const env = { ...process.env, EVANI_PROFILE: profile, VIBEDECK_PROFILE: profile,
  EVANI_HEADLESS: '1', VIBEDECK_HEADLESS: '1', npm_node_execpath: process.execPath }
delete env.ELECTRON_RUN_AS_NODE
const result = spawnSync(electron, ['.', '--smoke-test', '--mute-audio', '--user-data-dir=' + profile],
  { windowsHide: true, env, stdio: 'inherit', timeout: 240_000 })
if (result.status !== 0) {
  console.error('Smoke test failed. Inspect the local logs in', profile)
  process.exitCode = 1
} else {
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
