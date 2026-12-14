import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { register } from 'node:module'
register(new URL('./ts-resolve.mjs', import.meta.url))
const { createEvaniCloudConnections } = await import('../src/main/evaniCloudConnection.ts')
const { withProviderEnv } = await import('../src/shared/modelProviders.ts')
const { query } = await import('@anthropic-ai/claude-agent-sdk')

for (const size of [131072, 1000000]) test(`actual SDK receives admitted cloud context ${size} without compaction bypass`, { timeout: 30000 }, async t => {
  const root = path.resolve('.evani-tmp-cloud-context'); fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(path.join(root, '.gitignore'), '*\n')
  const dir = fs.mkdtempSync(path.join(root, 'case-')), requests = []
  let context = size
  const manager = createEvaniCloudConnections({ dataDir: dir, owner: () => 'synthetic-owner', status: async () => ({ schemaVersion: 1, service: { state: 'ready', message: 'synthetic' }, wallet: { state: 'available', availableCredits: 1, reservedCredits: 0, unit: 'credits' }, commerce: { state: 'unavailable', purchaseEnabled: false, message: 'synthetic', packs: [] }, models: [{ id: 'context-probe', label: 'Synthetic', role: 'worker', capabilities: ['language', 'orchestration'], state: 'ready', maxInputTokens: context, maxOutputTokens: 4096, price: null }] }), job: async (action, body) => {
    assert.equal(action, 'submit'); requests.push(body)
    return { job: { id: body.requestId, state: 'completed', billingState: 'settled', result: { id: 'msg_context', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Synthetic context verified.' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 50, output_tokens: 10 } } } }
  } })
  let run; const abort = new AbortController(), timer = setTimeout(() => abort.abort(), 20000)
  t.after(async () => { clearTimeout(timer); run?.close(); await manager.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const selected = await manager.select('context-probe')
  assert.equal(selected.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, String(size)); assert.equal(selected.env.DISABLE_COMPACT, undefined)
  const base = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'].filter(k => process.env[k]).map(k => [k, process.env[k]]))
  const env = { ...base, ...selected.env, CLAUDE_CONFIG_DIR: path.join(dir, 'profile'), DISABLE_AUTOUPDATER: '1' }
  run = query({ prompt: 'Confirm synthetic context setup.', options: { cwd: dir, env, model: selected.model, tools: [], allowedTools: [], mcpServers: {}, settingSources: [], permissionMode: 'dontAsk', systemPrompt: 'Synthetic transport only.', maxTurns: 1, thinking: { type: 'disabled' }, abortController: abort, persistSession: false } })
  let result; for await (const event of run) if (event.type === 'result') result = event
  assert.equal(result?.subtype, 'success'); assert.equal(requests.length, 1)
  assert.equal(result.modelUsage[selected.model].contextWindow, size); assert.equal(requests[0].max_tokens, 4096)
  context = 65536
  const refreshed = await manager.prepare(selected.id, selected.model)
  assert.equal(refreshed.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '65536')
})

test('switching custom models cannot inherit another model context or output limits', () => {
  const base = { PATH: 'synthetic', CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1000000', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '64000', VIBEDECK_CLOUD_EFFORT_POLICY: 'none', VIBEDECK_CLOUD_PROXY: '1', EVANI_CLOUD_EFFORT_POLICY: 'none', EVANI_CLOUD_PROXY: '1' }
  assert.deepEqual(withProviderEnv(base, {}), { PATH: 'synthetic' })
  assert.deepEqual(withProviderEnv(base, { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '131072', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4096' }), { PATH: 'synthetic', CLAUDE_CODE_MAX_CONTEXT_TOKENS: '131072', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4096' })
})
