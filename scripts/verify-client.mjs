// The local desktop build can continue when the optional phone build fails.
// A contribution must produce both pages, including the manifest served to phones.
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { MODULES_FILE } from './buildFingerprint.mjs'

const read = file => JSON.parse(readFileSync(file, 'utf8'))
const built = file => {
  const stat = statSync('out/' + file)
  assert.ok(stat.isFile() && stat.size > 0, 'Missing or empty build output ' + file)
}

for (const file of ['main/index.js', 'preload/index.js', 'renderer/index.html', 'renderer/remote.html']) built(file)
const modules = read('out/renderer/' + MODULES_FILE)
for (const page of ['index.html', 'remote.html']) {
  assert.ok(modules.files.includes('src/renderer/' + page), page + ' missing from the current renderer build')
}
const manifest = read('out/renderer/.vite/manifest.json')
assert.ok(manifest['remote.html']?.isEntry, 'No remote entry in the Vite manifest')
for (const chunk of Object.values(manifest)) {
  for (const file of [chunk.file, ...(chunk.css ?? []), ...(chunk.assets ?? [])]) built('renderer/' + file)
  for (const key of [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])]) {
    assert.ok(Object.hasOwn(manifest, key), 'Missing manifest entry ' + key)
  }
}
console.log('Verified desktop entry points and remote assets.')
