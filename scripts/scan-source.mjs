// Check the public checkout with the same credential rules as project sync.
// Do not display matches, excerpts or personal paths, including on failure.
import { execFileSync } from 'node:child_process'
import { createReadStream, lstatSync, readFileSync } from 'node:fs'
import { register } from 'node:module'
register('../tests/ts-resolve.mjs', import.meta.url)
const { findSecret, SCAN_BYTES, secretStream } = await import('../src/main/syncScanCore.ts')

// These exact quoted literals trigger the generic assignment heuristic.
// Never exclude a whole file or a credential prefix.
const examples = new Map([
  ['platform/protocol/commonsRegistry.ts', "'evani-procedural/1'"],
  ['rust-shell/guard/build.rs', "'6595b64144ccf1df'"], // Microsoft Common Controls assembly identity
  ['src/main/cloudModelProxyCore.ts', "'conservative-utf8-bytes-not-billable'"],
  ['src/main/conformanceSmoke.ts', "'sk-ant-api03-stand-in-for-the-smoke'"],
  ['src/main/safetyGate.ts', "'sk-ant-api03-stand-in-for-the-safety-check'"]
])

export function sourceFinding(file, text) {
  const example = examples.get(file)
  return findSecret(example ? text.replaceAll(example, "''") : text, false)
}

async function scanLargeSource(file) {
  const scanner = secretStream(undefined, undefined, false)
  for await (const chunk of createReadStream(file)) scanner.push(chunk)
  return scanner.end()
}

if (import.meta.main) {
  const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  let checked = 0
  const report = (file, rule) => {
    console.error('Review', JSON.stringify(file), '(' + rule + ')')
    process.exitCode = 1
  }
  for (const file of tracked.split('\0').filter(Boolean)) {
    if (/\.(?:pem|pfx|p12|key|keystore)$|(?:^|\/)\.env(?:\.(?!example$).*|$)/i.test(file)) {
      report(file, 'private file type')
      continue
    }
    if (!/\.(?:[mc]?[jt]sx?|rs|json|ya?ml|html?|sh|ps1|toml|md|css|txt|env\.example)$/i.test(file)) continue
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat) continue // removed locally
    if (!stat.isFile()) {
      report(file, 'source needs separate review')
      continue
    }
    checked++
    const rule = stat.size > SCAN_BYTES ? await scanLargeSource(file) : sourceFinding(file, readFileSync(file, 'utf8'))
    if (rule) report(file, rule)
  }
  console.log('Checked', checked, 'tracked source files for credential patterns.')
}
