import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { register } from 'node:module'
import test from 'node:test'

register(new URL('./ts-resolve.mjs', import.meta.url))
const { BIBLE, bibleProblems, refsOf } = await import('../src/shared/bible/index.ts')

test('each rule still references its implementation after modules move', () => {
  assert.deepEqual(bibleProblems(), [])
  const sources = new Map()
  const failures = []
  for (const entry of BIBLE) for (const { file, symbol, anchor } of refsOf(entry)) {
    // The Community distribution includes app source, but omits some of
    // the private project's release scripts, reports and internal tests.
    if (!file.startsWith('src/')) continue
    if (!sources.has(file)) sources.set(file, readFileSync(new URL('../' + file, import.meta.url), 'utf8'))
    const text = sources.get(file)
    if (symbol) {
      const name = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const declaration = new RegExp('(?:^|\\s)(?:const|let|var|function\\*?|class|enum|type|interface)\\s+' + name + '\\b', 'm')
      if (!declaration.test(text)) failures.push(entry.id + ' ' + file + '#' + symbol)
    }
    if (anchor && !text.includes(anchor)) failures.push(entry.id + ' ' + file + ' ' + anchor)
  }
  assert.deepEqual(failures, [])
})
