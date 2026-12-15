import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { register } from 'node:module'
register('./ts-resolve.mjs', import.meta.url)
const { createEvaniCloudConnections, cloudAccountId } = await import('../src/main/evaniCloudConnection.ts')
const { providerModelGroups, withCloudChoices, withModelUsage } = await import('../src/shared/providerModelSettings.ts')
const { resolveOrchestrator } = await import('../src/shared/accountOrchestrator.ts')
const { checkOwnModel } = await import('../src/shared/ownModel.ts')

test('adding Settings usage labels preserves the model routing data and first-seen order', () => {
  const catalog = { source: 'builtin', models: [{ id: 'm', name: 'Model', efforts: ['medium', 'high'] }] }
  const accounts = [{ id: 'default', status: 'signed-in' }, { id: 'second', status: 'signed-out' }]
  const groups = providerModelGroups(catalog, accounts, [], [])
  const uses = ['A', 'B', 'A', 'C'].map(label => ({ model: 'm', label }))
  const listed = withModelUsage(groups, [...uses, { model: 'other', label: 'unrelated' }])
  assert.equal(listed.length, 2)
  assert.deepEqual(listed.map(g => g.eligible), [true, false])
  for (const [i, group] of listed.entries()) {
    assert.deepEqual(group.models[0].inUse, ['A', 'B', 'C'])
    assert.deepEqual(groups[i].models[0].inUse, [])
    assert.deepEqual({ ...group, models: group.models.map(m => ({ ...m, inUse: [] })) }, groups[i])
  }
  assert.deepEqual(providerModelGroups(catalog, accounts, [], [], uses), listed)
})
const language = id => ({ id, label: id, role: 'worker', capabilities: ['language', 'orchestration'], state: 'ready', price: null })
const catalogue = () => ({ schemaVersion: 1, service: { state: 'ready', message: 'Synthetic verified catalogue' }, wallet: { state: 'available', availableCredits: 5, reservedCredits: 0, unit: 'credits' }, commerce: { state: 'ready', purchaseEnabled: false, message: '', packs: [] }, models: [language('alpha'), language('beta'), { id: 'image', label: 'Image', role: 'generator', capabilities: ['image'], state: 'ready', price: { credits: 1, unit: 'request' } }, { id: 'vision', label: 'Vision processor', role: 'processor', capabilities: ['vision'], state: 'unavailable', reason: 'Verified deployment is missing.', price: null }] })
function fixture(t) {
  const dir = path.resolve('.evani-tmp-final-review', 'models-' + randomUUID()); fs.mkdirSync(dir, { recursive: true })
  let owner = 'owner-a', status = catalogue(), submissions = 0, submit
  const modes = new Map()
  const result = () => ({ job: { id: 'synthetic-job', state: 'completed', billingState: 'settled', result: { id: 'message', type: 'message', role: 'assistant', model: 'alpha', content: [{ type: 'text', text: 'Synthetic answer' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } } })
  const deps = { dataDir: dir, owner: () => owner, mode: id => modes.get(id) ?? 'auto', status: async () => status, job: async action => { if (action === 'submit') { submissions++; return submit ? submit() : result() }; return result() } }
  const manager = createEvaniCloudConnections(deps); t.after(() => manager.close())
  return { manager, deps, modes, result, setOwner: v => owner = v, setStatus: v => status = v, setSubmit: fn => submit = fn, submissions: () => submissions }
}
const request = session => fetch(session.env.ANTHROPIC_BASE_URL + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': session.env.ANTHROPIC_AUTH_TOKEN }, body: JSON.stringify({ model: session.model, max_tokens: 16, messages: [{ role: 'user', content: 'Synthetic check' }] }) })

test('one account contains multiple active language models; generators/processors never enter its picker', async t => {
  const f = fixture(t)
  assert.deepEqual(f.manager.views()[0].models, [])
  await f.manager.setActive('alpha', true); await f.manager.setActive('beta', true); await f.manager.setActive('image', true)
  assert.equal(f.manager.views().length, 1)
  assert.equal(f.manager.views()[0].name, 'Evani Cloud')
  assert.deepEqual(f.manager.views()[0].models, ['alpha', 'beta'])
  assert.equal(f.manager.isActive('image'), true)
  await assert.rejects(f.manager.select('image'), /language model/)
  await assert.rejects(f.manager.setActive('vision', true), /deployment/)
  assert.equal(f.manager.isActive('vision', 'processor'), false)
})

test('one signed-in timer refreshes the wallet and Settings choices, keeping new models Off and existing preferences intact', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const f = fixture(t), updates = []
  const tick = async () => { t.mock.timers.tick(15 * 60_000); await new Promise(resolve => setImmediate(resolve)) }
  await f.manager.setMode('alpha', 'manual')
  const saved = fs.readFileSync(path.join(f.deps.dataDir, 'evani-platform/cloud-connections.json'), 'utf8')
  const initial = f.manager.session(cloudAccountId('owner-a'), 'alpha')
  f.deps.updated = update => updates.push(update)
  f.manager.startAutoUpdate()
  f.manager.startAutoUpdate()
  const next = catalogue()
  next.models.push(language('new-chat'))
  next.wallet.availableCredits = 17
  f.setStatus(next)
  await tick()
  assert.equal(updates.length, 1)
  assert.equal(updates[0].status.wallet.availableCredits, 17)
  const groups = providerModelGroups({ models: [], source: 'builtin' }, [], [], f.manager.views())
  const [settings] = withCloudChoices(groups, f.manager.cachedManagement())
  assert.deepEqual(groups[0].models.map(m => m.id), ['alpha'])
  assert.deepEqual(settings.models.map(m => m.id), ['alpha', 'beta', 'new-chat'])
  assert.deepEqual(settings.modelModes, { alpha: 'manual', beta: 'off', 'new-chat': 'off' })
  assert.deepEqual(f.manager.session(cloudAccountId('owner-a'), 'alpha'), initial)
  assert.equal(fs.readFileSync(path.join(f.deps.dataDir, 'evani-platform/cloud-connections.json'), 'utf8'), saved)
  f.setStatus({ ...catalogue(), service: { state: 'unavailable', message: 'offline' }, models: [] })
  await tick()
  assert.equal(updates.length, 1)
  assert.deepEqual(f.manager.session(cloudAccountId('owner-a'), 'alpha'), initial)
  f.setStatus({ ...catalogue(), models: [language('beta')] })
  await tick()
  assert.equal(updates.length, 2)
  assert.deepEqual(f.manager.views()[0].models, [])
  assert.equal(updates[1].management.models.find(m => m.id === 'alpha').state, 'unavailable')
  f.setStatus(catalogue())
  await tick()
  assert.deepEqual(f.manager.views()[0].models, ['alpha'])
  assert.equal(updates[2].management.models.find(m => m.id === 'alpha').mode, 'manual')
  assert.equal(f.submissions(), 0)
})

test('refreshes coalesce and late results cannot cross sign-out, account change or shutdown', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const f = fixture(t)
  let release, reads = 0, updates = 0
  f.deps.status = () => { reads++; return new Promise(resolve => { release = resolve }) }
  f.deps.updated = () => updates++
  const tick = async () => { t.mock.timers.tick(15 * 60_000); await new Promise(resolve => setImmediate(resolve)) }
  f.manager.startAutoUpdate()
  await tick()
  const manual = f.manager.management()
  await tick()
  assert.equal(reads, 1)
  f.setOwner(undefined)
  await f.manager.reset()
  release(catalogue())
  await assert.rejects(manual, /account changed/)
  await tick()
  assert.equal(reads, 1)
  assert.equal(f.manager.cachedManagement(), undefined)
  f.setOwner('owner-b')
  await tick()
  assert.equal(reads, 2)
  await f.manager.close()
  release(catalogue())
  await tick()
  assert.equal(reads, 2)
  assert.equal(updates, 0)
})

test('actual cloud session passes normal chat readiness probe without submitting inference', async t => {
  const f = fixture(t), selected = await f.manager.select('alpha')
  const checked = await checkOwnModel(selected.id, 'alpha', { session: f.manager.session, views: f.manager.views, fetch })
  assert.equal(checked.ok, true, JSON.stringify(checked))
  assert.equal(f.submissions(), 0)
})

test('activation survives reload, stays account-owned, and never changes Off/Auto/Manual', async t => {
  const f = fixture(t); f.modes.set('alpha', 'manual'); f.modes.set('beta', 'off')
  await f.manager.setActive('alpha', true)
  await assert.rejects(f.manager.setActive('beta', true), /Off/)
  assert.equal((await f.manager.management()).models.find(m => m.id === 'alpha').mode, 'manual')
  await f.manager.close()
  const restored = createEvaniCloudConnections(f.deps); t.after(() => restored.close()); await restored.restore()
  assert.deepEqual(restored.views()[0].models, ['alpha'])
  const original = restored.views()[0].id
  f.setOwner('owner-b'); assert.notEqual(restored.views()[0].id, original); assert.deepEqual(restored.views()[0].models, [])
  assert.ok('error' in restored.session(original, 'alpha'))
  f.setOwner('owner-a'); await restored.setActive('alpha', false)
  const again = createEvaniCloudConnections(f.deps); t.after(() => again.close()); await again.restore(); assert.deepEqual(again.views()[0].models, [])
  assert.deepEqual([...f.modes], [['alpha', 'manual'], ['beta', 'off']])
})

test('deactivation blocks old token NEW work but lets an already submitted paid request finish', async t => {
  const f = fixture(t), session = await f.manager.select('alpha')
  let release, reached
  const started = new Promise(r => reached = r)
  f.setSubmit(() => { reached(); return new Promise(r => release = r) })
  const inflight = request(session); await started
  await f.manager.setActive('alpha', false)
  release(f.result()); assert.equal((await inflight).status, 200)
  const held = await request(session); assert.equal(held.status, 401)
  assert.equal(f.submissions(), 1)
  assert.match(f.manager.session(session.id, 'alpha').error, /Models/)
})

test('deactivated tokens never revive, and stale preparations cannot remove a newer activation', async t => {
  const f = fixture(t), first = await f.manager.select('alpha')
  await f.manager.setActive('alpha', false); await f.manager.setActive('alpha', true)
  const second = f.manager.session(first.id, 'alpha')
  assert.notEqual(second.env.ANTHROPIC_AUTH_TOKEN, first.env.ANTHROPIC_AUTH_TOKEN)
  assert.equal((await request(first)).status, 401)
  let release; const normalStatus = f.deps.status
  f.deps.status = () => new Promise(r => release = r)
  const pending = f.manager.prepare(first.id, 'alpha').then(() => null, e => e)
  await new Promise(r => setImmediate(r)); f.deps.status = normalStatus
  await f.manager.setActive('alpha', false); await f.manager.setActive('alpha', true)
  const third = f.manager.session(first.id, 'alpha')
  release(catalogue()); assert.match((await pending).message, /choice changed|inactive/)
  assert.deepEqual(f.manager.session(first.id, 'alpha'), third)
  assert.equal((await request(second)).status, 401)
  assert.equal((await request(third)).status, 200)
  assert.equal(f.submissions(), 1)
})

test('disabled saved choice is held with Models recovery instead of silently falling back', async t => {
  const f = fixture(t); const chosen = await f.manager.select('alpha'); await f.manager.setActive('beta', true); await f.manager.setActive('alpha', false)
  const groups = providerModelGroups({ models: [], source: 'builtin' }, [], [], f.manager.views())
  const project = { id: 'p', name: 'Synthetic', path: 'C:/synthetic', chatProvider: chosen.id, chatProviderModel: 'alpha', chatModelUserSelected: true }
  assert.throws(() => resolveOrchestrator({ orchestratorEffort: 'high' }, project, groups), /alpha.*Models/)
  project.chatProviderModel = 'beta'
  assert.equal(resolveOrchestrator({ orchestratorEffort: 'high' }, project, groups).model, 'beta')
})

test('legacy per-model connection IDs remain aliases of one account without losing their chosen model', async t => {
  const f = fixture(t), oldId = 'mp-' + createHash('sha256').update(JSON.stringify(['evani-cloud', 'owner-a', 'alpha'])).digest('hex').slice(0, 32)
  const file = path.join(f.deps.dataDir, 'evani-platform/cloud-connections.json'); fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ version: 1, connections: [{ ownerId: 'owner-a', modelId: 'alpha', label: 'Alpha', providerId: oldId, addedAt: 1 }] }))
  await f.manager.restore(); await f.manager.setActive('beta', true)
  assert.equal(f.manager.views().length, 1); assert.equal(f.manager.views()[0].id, cloudAccountId('owner-a'))
  assert.equal(f.manager.session(oldId).model, 'alpha')
  const groups = providerModelGroups({ models: [], source: 'builtin' }, [], [], f.manager.views())
  assert.equal(resolveOrchestrator({ orchestratorEffort: 'high' }, { chatProvider: oldId }, groups).model, 'alpha')
})

test('late activation cannot reverse a newer deactivate request', async t => {
  const f = fixture(t); let release
  f.deps.status = () => new Promise(r => release = r)
  const activating = f.manager.setActive('alpha', true)
  await new Promise(r => setImmediate(r)); await f.manager.setActive('alpha', false)
  release(catalogue()); await assert.rejects(activating, /choice changed/)
  assert.deepEqual(f.manager.views()[0].models, []); assert.equal(f.submissions(), 0)
})

test('Cloud Off Auto Manual are one owner-scoped choice with no activation gate or automatic Manual fallback', async t => {
  const f = fixture(t); f.modes.set('alpha', 'off')
  let state = await f.manager.management()
  assert.equal(state.models.find(m => m.id === 'alpha').mode, 'off')
  assert.equal(state.models.find(m => m.id === 'beta').mode, 'off')
  await f.manager.setMode('alpha', 'manual')
  let groups = providerModelGroups({models:[],source:'builtin'},[],[],f.manager.views())
  const settings = {orchestratorEffort:'high',modelModes:{alpha:'off'}}
  assert.throws(() => resolveOrchestrator(settings,{chatProvider:cloudAccountId('owner-a')},groups),/Choose an enabled Evani Cloud/)
  assert.ok('error' in f.manager.session(cloudAccountId('owner-a')))
  assert.equal(resolveOrchestrator(settings,{chatProvider:cloudAccountId('owner-a'),chatProviderModel:'alpha',chatModelUserSelected:true},groups).model,'alpha')
  await f.manager.setMode('alpha','auto')
  groups = providerModelGroups({models:[],source:'builtin'},[],[],f.manager.views())
  assert.throws(() => resolveOrchestrator(settings,{chatProvider:cloudAccountId('owner-a')},groups),/Choose an enabled Evani Cloud/)
  assert.equal(resolveOrchestrator(settings,{chatProvider:cloudAccountId('owner-a'),chatProviderModel:'alpha',chatModelUserSelected:true},groups).model,'alpha')
  f.setOwner('owner-b');assert.deepEqual(f.manager.views()[0].models,[])
  f.setOwner('owner-a');await f.manager.close()
  const restored=createEvaniCloudConnections(f.deps);t.after(()=>restored.close());await restored.restore()
  assert.equal((await restored.management()).models.find(m=>m.id==='alpha').mode,'auto')
  await restored.setMode('alpha','off');assert.deepEqual(restored.views()[0].models,[])
  assert.equal(f.modes.get('alpha'),'off')
})

test('Cloud efforts preserve old disables, remain owner scoped and reject unsupported or last-off choices', async t => {
  const f=fixture(t), status=catalogue();status.models[0].supportsReasoningEffort=true;status.models[0].supportedEfforts=['low','medium','high'];status.models[1].supportsReasoningEffort=false;status.models[1].supportedEfforts=[]
  f.setStatus(status);f.deps.disabledEfforts=id=>id==='alpha'?['high']:[]
  await f.manager.setMode('alpha','auto');await f.manager.setEffort('alpha','low',false)
  let state=await f.manager.management();assert.deepEqual(state.models.find(m=>m.id==='alpha').disabledEfforts,['high','low'])
  await assert.rejects(f.manager.setEffort('alpha','medium',false),/At least one/)
  await assert.rejects(f.manager.setEffort('beta','medium',true),/not offered/)
  await assert.rejects(f.manager.setEffort('image','high',true),/not offered/)
  const groups=providerModelGroups({models:[],source:'builtin'},[],[],f.manager.views())
  assert.equal(resolveOrchestrator({orchestratorEffort:'high'},{chatProvider:cloudAccountId('owner-a'),chatProviderModel:'alpha',chatModelUserSelected:true},groups).effort,'medium')
  f.setOwner('owner-b');state=await f.manager.management();assert.deepEqual(state.models.find(m=>m.id==='alpha').disabledEfforts,['high'])
  f.setOwner('owner-a');await f.manager.close()
  const restored=createEvaniCloudConnections(f.deps);t.after(()=>restored.close());await restored.restore()
  assert.deepEqual((await restored.management()).models.find(m=>m.id==='alpha').disabledEfforts,['high','low'])
})

test('enabled Cloud reasoning effort reaches SDK options and disabled requests stop before inference', async t => {
  const { applyProviderOptions }=await import('../src/shared/modelProviders.ts')
  const f=fixture(t), status=catalogue();status.models[0].supportsReasoningEffort=true;status.models[0].supportedEfforts=['low','medium','high'];f.setStatus(status)
  await f.manager.setMode('alpha','auto');await f.manager.setEffort('alpha','high',false)
  const session=f.manager.session(cloudAccountId('owner-a'),'alpha')
  assert.equal(applyProviderOptions({effort:'low'},session.env,'alpha').effort,'low')
  assert.equal(applyProviderOptions({},session.env,'alpha').effort,'medium')
  const send=effort=>fetch(session.env.ANTHROPIC_BASE_URL+'/v1/messages',{method:'POST',headers:{'content-type':'application/json','x-api-key':session.env.ANTHROPIC_AUTH_TOKEN},body:JSON.stringify({model:'alpha',max_tokens:16,messages:[{role:'user',content:'Synthetic effort check'}],output_config:{effort}})})
  assert.equal((await send('high')).status,400);assert.equal(f.submissions(),0)
  assert.equal((await send('medium')).status,200);assert.equal(f.submissions(),1)
  const noEffort=applyProviderOptions({effort:'high'}, {...session.env,VIBEDECK_CLOUD_EFFORT_POLICY:'none'}, 'alpha');assert.equal(noEffort.effort,undefined)
})
