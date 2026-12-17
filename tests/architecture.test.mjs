import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { collectImports, inspectImports } from '../scripts/architecture.mjs'
import { checkDesktopChunks, desktopModules } from '../scripts/desktopChunks.ts'

test('main chunk selection excludes the profile bootstrap and every worker dependency, including deferred ones', () => {
  const root = 'C:/app/src/main/'
  const module = (importedIds = [], dynamicallyImportedIds = [], isEntry = false) => ({ isEntry, importedIds, dynamicallyImportedIds })
  const files = new Map([
    [root + 'index.ts', module([root + 'health.ts', 'chat', 'shared', 'indirect'], ['optional'], true)],
    [root + 'health.ts', module(['early'])],
    [root + 'worker.ts', module(['shared'], ['later'], true)],
    ['chat', module(['early', 'display'])], ['later', module(['indirect'])],
    ['shared', module()], ['indirect', module()], ['display', module()], ['early', module()], ['optional', module()]
  ])
  const read = id => files.get(id)
  assert.deepEqual(desktopModules(files.keys(), read), new Set(['chat', 'display']))
  assert.equal(desktopModules([root + 'worker.ts'], read).size, 0)
})

test('a generated standalone worker cannot pull in the desktop through a shared or dynamic chunk', () => {
  const chunk = (name, isEntry, imports = [], dynamicImports = []) => ({ name, fileName: name + '.js', isEntry, imports, dynamicImports })
  const entries = [
    chunk('index', true, ['desktop-host.js']), chunk('desktop-host', false),
    chunk('worker', true, ['shared.js']), chunk('shared', false, ['node:fs'], ['late.js'])
  ]
  checkDesktopChunks([...entries, chunk('late', false)])
  assert.throws(() => checkDesktopChunks([...entries, chunk('late', false, ['desktop-host.js'])]), /worker.js imports the desktop/)
})

test('source analysis distinguishes runtime cycles, lazy links and type-only imports', async t => {
  const root = mkdtempSync(join(tmpdir(), 'evani-imports-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const files = {
    'src/main/index.ts': "import './a'; export const page = () => import('../renderer/page')",
    'src/main/a.ts': "import './b'; export const later = () => import('./index')",
    'src/main/b.ts': "import './a'",
    'src/renderer/page.tsx': "import type { Api } from '../preload'; export { f } from '../shared/public'",
    'src/preload/index.ts': "import 'electron'; export type Api = { foo(): void }",
    'src/shared/public.ts': "export const f = () => import('../../platform/protocol/sign')",
    'platform/protocol/sign.ts': "import 'node:crypto'"
  }
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  const graph = inspectImports(await collectImports(Object.keys(files), root))
  assert.deepEqual(graph.cycles, [['src/main/a.ts', 'src/main/b.ts']])
  assert.equal(graph.lazy.length, 3)
  assert.deepEqual(graph.imports['src/renderer/page.tsx'], ['src/shared/public.ts'])
  assert.deepEqual(graph.violations, [
    'src/main/index.ts -> src/renderer/page.tsx',
    'platform/protocol/sign.ts -> node:crypto'
  ])
})

test('the chat and queue initialize without their callers, and optional desktop features stay deferred', async () => {
  const main = 'src/main/chat.ts', queue = 'src/main/queueControl.ts', desktop = 'src/renderer/src/main.tsx'
  const graph = inspectImports(await collectImports(['src/main/index.ts', main, queue, desktop]))
  const reachable = root => {
    const modules = new Set([root])
    for (const file of modules) for (const dep of graph.imports[file]) modules.add(dep)
    return modules
  }
  const app = reachable(desktop)
  const chat = reachable(main)
  assert.ok(app.has('src/renderer/src/components/ChatPanel.tsx'))
  for (const name of ['SettingsDialog', 'GitPanel', 'FilesPanel', 'WorkflowsPanel', 'DesignPanel', 'TranscriptViewer', 'CapacityDashboard', 'MarkdownReader', 'HighlightedCode']) {
    const file = 'src/renderer/src/components/' + name + '.tsx'
    assert.ok(graph.imports[file], 'Missing feature ' + name)
    assert.ok(!app.has(file), name + ' loaded with the chat')
  }
  for (const file of ['src/main/codexChat.ts', 'src/main/queueControl.ts', 'src/main/accounts.ts']) assert.ok(!chat.has(file), file)
  assert.deepEqual(graph.cycles, [])
})
