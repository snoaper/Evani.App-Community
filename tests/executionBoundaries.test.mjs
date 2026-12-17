import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
register('./ts-resolve.mjs', import.meta.url)
const { PermissionRegister } = await import('../src/main/permissionRegisterCore.ts')
const { confirmToolPermission } = await import('../src/main/toolPermissionCore.ts')
const { readRequest } = await import('../src/main/codexMcpReadCore.ts')
const { codexSafetyListHook, refusalOf, SAFETY_LIST_OFF, SAFETY_LIST_SILENT } = await import('../src/main/codexGuardCore.ts')
const { codexExecutionRequirements, mxcSetupDiagnostic, mxcWorthTrying } = await import('../src/main/codexSandboxCore.ts')
const { resolveFlag, resolveAll } = await import('../src/shared/featureFlags.ts')
const { findOwnerBinaries, admissionWords } = await import('../src/main/procOwnerCore.ts')
const { createKeyVault } = await import('../src/main/keyVaultCore.ts')

test('key storage needs encryption and the newest whole revision preserves a revocation', t => {
  const dir = mkdtempSync(join(tmpdir(), 'evani-vault-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'vault.bin')
  // An opaque fixture for the OS key store. Only this in-memory map can
  // open a saved revision. No account or real secret is involved.
  const sealed = new Map()
  const open = available => createKeyVault({
    file, canEncrypt: () => available,
    encrypt: text => {
      const handle = 'revision-' + sealed.size
      sealed.set(handle, text)
      return Buffer.from(handle)
    },
    decrypt: data => sealed.get(data.toString()),
    now: () => 1, newId: () => 'synthetic-id'
  })
  const key = { name: 'Test', value: 'synthetic-test-value', envVar: 'DEMO_VALUE', sensitivity: 'money' }
  assert.throws(() => open(false).addText(key), /encrypt/)
  assert.ok(!existsSync(file))
  const vault = open(true)
  const entry = vault.addText(key)
  assert.throws(() => vault.grant('p', entry.id, true), /needs your OK/)
  vault.grant('p', entry.id, true, true)
  assert.equal(vault.projectEnv('p').DEMO_VALUE, key.value)
  assert.deepEqual(vault.projectEnv('other'), {})
  assert.ok(!JSON.stringify(vault.view()).includes(key.value))
  const before = readFileSync(file)
  vault.grant('p', entry.id, false)
  // Interruption after writing the new protected copy, before replacing the main file.
  writeFileSync(file, before)
  assert.deepEqual(open(true).projectEnv('p'), {})
  assert.deepEqual(open(false).projectEnv('p'), {})
  assert.deepEqual(readFileSync(file), before)
})

test('a project permission cannot expand to another file, project, safety ask or key request', () => {
  const register = new PermissionRegister()
  const step = { projectPath: '/fixture', tool: 'Read', input: { file_path: 'notes.txt' } }
  const grant = register.add('p', step, 'card', 1)
  assert.ok(grant)
  assert.equal(register.find('p', step), grant)
  assert.equal(register.find('other', step), null)
  assert.equal(register.find('p', { ...step, input: { file_path: 'other.txt' } }), null)
  assert.equal(register.find('p', { ...step, safetyAsked: true }), null)
  assert.equal(register.add('p', { ...step, keyAsk: true }, 'card', 2), null)
  register.revoke(grant.id)
  assert.equal(register.find('p', step), null)
})

const tool = 'mcp__chimpvibe__chimpvibe_tree'
const input = { slug: 'fixture' }

test('a remembered integration read requires the same connection, tool and project scope', () => {
  const register = new PermissionRegister()
  const read = readRequest('p', '/fixture', 'connection-1', tool, input)
  assert.ok(read)
  const grant = register.toolRead(read, { scope: 'project', at: 123 })
  assert.ok(grant)
  assert.equal(register.toolRead(read), grant)
  for (const change of [{ project: 'q' }, { projectPath: '/other' }, { binding: 'connection-2' }, { tool: 'unrelated' }]) {
    assert.equal(register.toolRead({ ...read, ...change }), null)
  }
  assert.equal(readRequest('p', '/fixture', 'connection-1', tool, { ...input, unknown: true }), null)
  register.revoke(grant.id)
  assert.equal(register.toolRead(read), null)
})

test('tool approval rechecks scope after a card and ignores automation and cancellation', async () => {
  for (const change of ['none', 'connection', 'cancel', 'automatic']) {
    const controller = new AbortController()
    let current = true
    let shown = 0
    const answer = await confirmToolPermission({
      projectId: 'p', projectPath: '/fixture', runId: 'worker',
      active: () => true, restriction: () => null,
      binding: { id: 'connection-1', current: () => current }, bindingReason: 'unavailable',
      register: () => false,
      ask: async (_, card) => {
        shown++
        assert.equal(card.userOnly, true)
        assert.ok(card.toolScope)
        if (change === 'connection') current = false
        if (change === 'cancel') controller.abort()
        return { choice: 'once', by: change === 'automatic' ? 'app' : 'user' }
      }
    }, tool, input, controller.signal)
    assert.equal(shown, 1)
    assert.equal(answer, change === 'none', change)
  }
})

test('an unavailable Windows safety list or a silent retry denies a Codex step', async () => {
  const step = { tool_name: 'Read', tool_input: { file_path: 'notes.txt' } }
  const checks = { platform: 'win32', projectPath: 'C:/fixture', sandboxed: () => true }
  const off = codexSafetyListHook({ ...checks, safetyList: async () => 'off' })
  assert.equal(refusalOf(await off(step)), SAFETY_LIST_OFF)
  const attempts = []
  const silent = codexSafetyListHook({
    ...checks, safetyList: async (_, __, options) => { attempts.push(!!options?.retry); return 'no-answer' }
  })
  assert.equal(refusalOf(await silent(step)), SAFETY_LIST_SILENT)
  assert.deepEqual(attempts, [false, true])
})

test('sandbox prerequisites and diagnostics depend only on public platform facts', () => {
  const supported = { platform: 'win32', osRelease: '10.0.26100', version: [0, 177, 3] }
  assert.equal(mxcWorthTrying(supported), null)
  for (const change of [{ platform: 'darwin' }, { osRelease: '10.0.19045' }, { version: null }]) {
    assert.ok(mxcWorthTrying({ ...supported, ...change }))
  }
  for (const code of ['EPERM', 'ENOENT', 'unknown']) {
    assert.doesNotMatch(mxcSetupDiagnostic({ code, message: 'private-test-input' }), /private-test-input/)
  }
})

test('Windows chat, reading and work sessions use the protected path, including in a test process', () => {
  const normal = { platform: 'win32', mode: 'work', chat: false, standIn: false, smokeTest: false }
  for (const change of [{}, { chat: true }, { mode: 'read' }, { standIn: true }, { smokeTest: true },
    { chat: true, smokeTest: true, standIn: true }, { mode: 'read', smokeTest: true, standIn: true }]) {
    assert.deepEqual(codexExecutionRequirements({ ...normal, ...change }), { smoke: false, protectedWindows: true })
  }
  assert.deepEqual(codexExecutionRequirements({ ...normal, standIn: true, smokeTest: true }), { smoke: true, protectedWindows: false })
  for (const change of [{ mode: 'text' }, { platform: 'darwin' }]) {
    assert.deepEqual(codexExecutionRequirements({ ...normal, ...change }), { smoke: false, protectedWindows: false })
  }
})

test('safe mode overrides local and signed switches and a tripped switch outranks signed defaults', () => {
  const name = 'tools.codexRuntime'
  const def = { name, default: 'off' }
  const input = {
    safeMode: false, owner: {}, autoOff: { [name]: { at: '2026-01-01', why: 'test' } }, signed: { [name]: 'on' }
  }
  assert.equal(resolveFlag(def, input).source, 'tripped off')
  input.owner[name] = 'on'
  assert.equal(resolveFlag(def, input).source, 'owner')
  assert.ok(resolveAll({ ...input, safeMode: true }).every(flag => !flag.on && flag.source === 'safe mode'))
})

test('the native owner needs both programs and an admission ceiling cannot time out into a start', () => {
  const options = { platform: 'win32', outBin: 'out', repoDir: 'repo', readText: () => null }
  assert.equal(findOwnerBinaries({ ...options, exists: file => file.endsWith('owner.exe') }), null)
  assert.equal(findOwnerBinaries({ ...options, exists: () => true }).from, 'dev')
  assert.equal(admissionWords('12 sessions are already running', 1_000_000).go, false)
  assert.equal(admissionWords('CPU busy', 0).go, false)
})
