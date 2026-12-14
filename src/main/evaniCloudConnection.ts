import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createCloudModelProxy, type CloudProxyJob } from './cloudModelProxyCore'
import { providerSessionEnv, type ModelProviderView } from '../shared/modelProviders'
import { cloudUnavailable, type CloudModelManagement, type CloudModelRole, type CloudUpdate, type EvaniCloudStatus } from '../shared/evaniCloud'
import type { ProviderSession } from './modelProviderTool'
import { isModelMode, type ModelMode } from '../shared/modelToggles'

type Binding = { baseUrl: string; token: string; supportsImages: boolean; maxInputTokens?: number; maxOutputTokens?: number; sdkEffortPolicy?: 'none' }
type Selection = { ownerId: string; modelId: string; label: string; providerId: string; addedAt: number; role: CloudModelRole; active: boolean; mode?: ModelMode; disabledEfforts?: string[] }
export interface CloudConnectionDeps {
  dataDir: string
  owner(): string | undefined
  ready?(): Promise<void>
  status(): Promise<EvaniCloudStatus>
  job(action: 'submit' | 'status' | 'cancel', body: Record<string, unknown> | string, owner: string): Promise<{ job: CloudProxyJob }>
  mode?(modelId: string): 'auto' | 'manual' | 'off'
  disabledEfforts?(modelId: string): string[]
  changed?(): void
  updated?(update: CloudUpdate): void
  mask?(tokens: string[]): void
}
const idFor = (owner: string, model: string) => 'mp-' + createHash('sha256').update(JSON.stringify(['evani-cloud', owner, model])).digest('hex').slice(0, 32)
export const cloudAccountId = (owner: string) => 'mp-' + createHash('sha256').update(JSON.stringify(['evani-cloud-account', owner])).digest('hex').slice(0, 32)
const inactive = (model: string) => `${model} is inactive or unavailable on Evani Cloud. Open Models to activate it or choose another active model.`
export function createEvaniCloudConnections(deps: CloudConnectionDeps) {
  const file = path.join(deps.dataDir, 'evani-platform', 'cloud-connections.json')
  let loaded = false, records: Selection[] = [], damaged = false, closed = false, generation = 0, migrated = false
  let writes = Promise.resolve(), writeSequence = 0
  const approved = new Map<string, Binding>(), catalogues = new Map<string, EvaniCloudStatus>()
  let refreshing: { owner: string; work: Promise<CloudModelManagement> } | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let readSequence = 0, lastRead = 0
  const revisions = new Map<string, number>()
  const proxies = new Map<string, ReturnType<typeof createCloudModelProxy>>()
  const preparations = new Map<string, Promise<ProviderSession>>()
  const mode = (id: string, owner = deps.owner()) => records.find(r => r.ownerId === owner && r.modelId === id)?.mode ?? deps.mode?.(id) ?? 'auto'
  const effortsFor = (model: EvaniCloudStatus['models'][number]) => model.role === 'worker' && model.supportsReasoningEffort === true ? model.supportedEfforts ?? [] : []
  const disabledFor = (owner: string, id: string, _efforts?: readonly string[]) => records.find(r => r.ownerId === owner && r.modelId === id)?.disabledEfforts ?? deps.disabledEfforts?.(id) ?? []
  function load() {
    if (loaded) return
    loaded = true
    try {
      if (!fs.existsSync(file)) return
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (![1, 2].includes(data?.version) || !Array.isArray(data.connections) || data.connections.length > 5000 || data.connections.some((s: Selection) => !s || typeof s.ownerId !== 'string' || !s.ownerId || typeof s.modelId !== 'string' || !s.modelId || s.modelId.length > 200 || typeof s.label !== 'string' || !Number.isFinite(s.addedAt) || s.providerId !== idFor(s.ownerId, s.modelId) || data.version === 2 && (!['worker', 'generator', 'processor'].includes(s.role) || typeof s.active !== 'boolean'))) throw Error('Invalid cloud connections')
      if (data.connections.some((r: Selection) => r.mode !== undefined && !isModelMode(r.mode) || r.disabledEfforts !== undefined && (!Array.isArray(r.disabledEfforts) || r.disabledEfforts.some(e => typeof e !== 'string')))) throw Error('Invalid cloud model preferences')
      const migrate = data.connections.some((r: Selection) => r.mode === undefined || r.disabledEfforts === undefined)
      records = data.connections.map((r: Selection) => ({ ...r, role: r.role ?? 'worker', active: r.active ?? true, mode: r.mode ?? (r.active === false ? 'off' : deps.mode?.(r.modelId) ?? 'auto'), disabledEfforts: r.disabledEfforts ?? deps.disabledEfforts?.(r.modelId) ?? [] }))
      migrated = migrate
    } catch { damaged = true }
  }
  async function save() {
    if (damaged) throw Error('Saved cloud connections are unreadable; the original file was preserved.')
    const content = JSON.stringify({ version: 2, connections: records }, null, 2)
    const work = writes.catch(() => {}).then(async () => {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const temp = file + '.' + (++writeSequence) + '.tmp'
      fs.writeFileSync(temp, content)
      // Windows scanners can briefly hold the destination. Keep atomic replacement,
      // serialize writes and retry only transient sharing errors, without blocking UI.
      for (let attempt = 0; ; attempt++) {
        try { fs.renameSync(temp, file); break }
        catch (e) {
          if (attempt >= 2 || !['EPERM', 'EBUSY', 'EACCES'].includes((e as NodeJS.ErrnoException).code || '')) throw e
          await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)))
        }
      }
    })
    writes = work
    await work
    migrated = false
  }
  const mask = () => deps.mask?.([...approved.values()].map(b => b.token))
  const changed = () => { mask(); deps.changed?.() }
  const row = (owner: string, model: string) => records.find(r => r.ownerId === owner && r.modelId === model)
  const active = (owner: string, model: string, role: CloudModelRole) => !!row(owner, model)?.active && row(owner, model)?.role === role && mode(model) !== 'off'
  function revokeApproval(key: string, owner: string) {
    const binding = approved.get(key)
    if (binding) proxies.get(owner)?.revoke(binding.token)
    approved.delete(key)
  }
  function viewFor(id: string): ModelProviderView | undefined { return views().find(p => p.id === id || p.aliases?.includes(id)) }
  function views(): ModelProviderView[] {
    load(); const owner = deps.owner()
    if (!owner || closed) return []
    const mine = records.filter(r => r.ownerId === owner && r.role === 'worker')
    const usable = mine.filter(r => {
      const model = catalogues.get(owner)?.models.find(m => m.id === r.modelId), efforts = model ? effortsFor(model) : []
      return active(owner, r.modelId, 'worker') && approved.has(r.providerId) && (!efforts.length || efforts.some(e => !disabledFor(owner, r.modelId).includes(e)))
    })
    const caps = (r: Selection) => ({ tools: true, images: approved.get(r.providerId)?.supportsImages === true, ...(approved.get(r.providerId)?.maxInputTokens ? { contextTokens: approved.get(r.providerId)!.maxInputTokens } : {}) })
    return [{ id: cloudAccountId(owner), name: 'Evani Cloud', baseUrl: 'https://evani.app/cloud', models: usable.map(r => r.modelId),
      managedCloud: true, modelLabels: Object.fromEntries(mine.map(r => [r.modelId, catalogues.get(owner)?.models.find(m => m.id === r.modelId)?.label ?? r.label])),
      modelModes: Object.fromEntries(mine.map(r => [r.modelId, r.active ? mode(r.modelId, owner) : 'off'])),
      disabledModelEfforts: Object.fromEntries(mine.map(r => [r.modelId, disabledFor(owner, r.modelId)])),
      modelEfforts: Object.fromEntries(usable.map(r => { const m = catalogues.get(owner)?.models.find(m => m.id === r.modelId); return [r.modelId, m ? effortsFor(m) : []] })),
      aliases: mine.map(r => r.providerId), aliasModels: Object.fromEntries(mine.map(r => [r.providerId, r.modelId])), inactiveModels: mine.filter(r => !usable.includes(r)).map(r => r.modelId),
      caps: usable[0] ? caps(usable[0]) : { tools: false, images: false }, modelCaps: Object.fromEntries(usable.map(r => [r.modelId, caps(r)])),
      addedAt: mine[0]?.addedAt ?? 0, hasKey: false, badge: 'Custom', chatOnly: !usable.length,
      ...(!usable.length ? { warning: 'Open Models to activate a verified Evani Cloud language model.' } : {}) }]
  }
  function selected(id: string, model?: string | null): Selection | undefined {
    const owner = deps.owner()
    if (!owner) return undefined
    const legacy = records.find(r => r.providerId === id && r.ownerId === owner)
    if (id !== cloudAccountId(owner) && !legacy) return undefined
    if (model) return row(owner, model)
    return legacy ?? records.find(r => r.ownerId === owner && r.role === 'worker' && active(owner, r.modelId, 'worker') && mode(r.modelId, owner) === 'auto')
  }
  function session(id: string, model?: string | null): ProviderSession | { error: string } {
    load(); const saved = selected(id, model), owner = deps.owner()
    if (closed || !owner || !saved) return { error: 'Choose an active model in Models for your current Evani Cloud account.' }
    if (!active(owner, saved.modelId, 'worker')) return { error: inactive(saved.modelId) }
    const binding = approved.get(saved.providerId)
    if (!binding) return { error: inactive(saved.modelId) }
    const catalogModel = catalogues.get(owner)?.models.find(m => m.id === saved.modelId)
    const efforts = catalogModel ? effortsFor(catalogModel).filter(e => !disabledFor(owner, saved.modelId).includes(e)) : []
    const effortEnv: Record<string, string> = efforts.length ? { VIBEDECK_CLOUD_ALLOWED_EFFORTS: efforts.join(','), VIBEDECK_CLOUD_DEFAULT_EFFORT: efforts.includes('medium') ? 'medium' : efforts[0] } : {}
    const providerId = cloudAccountId(owner)
    return { id: providerId, name: 'Evani Cloud', model: saved.modelId, env: { ...providerSessionEnv({ id: providerId, baseUrl: binding.baseUrl }, saved.modelId, binding.token), ...effortEnv, VIBEDECK_CLOUD_PROXY: '1', MAX_THINKING_TOKENS: '0', CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING: '1', ...(binding.sdkEffortPolicy === 'none' ? { VIBEDECK_CLOUD_EFFORT_POLICY: 'none' } : {}), ...(binding.maxInputTokens ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(binding.maxInputTokens) } : {}), ...(binding.maxOutputTokens ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(binding.maxOutputTokens) } : {}) } }
  }
  async function catalogue(owner: string): Promise<EvaniCloudStatus> {
    const version = generation, read = ++readSequence, status = await deps.status()
    if (closed || generation !== version || deps.owner() !== owner) throw Error('The Evani account changed. Open Models again.')
    // Transport failures are represented by cloudUnavailable(). Never replace a
    // working catalogue with that placeholder or approve new work against it.
    if (status.service.state === 'unavailable' && !status.models.length) throw Error(status.service.message)
    if (read < lastRead) return catalogues.get(owner) ?? status
    lastRead = read
    catalogues.set(owner, status); return status
  }
  async function verify(modelId: string, owner: string, status: EvaniCloudStatus, revision: number | undefined, requestedMode?: ModelMode): Promise<{ binding: Binding; label: string }> {
    const version = generation, model = status.models.find(m => m.id === modelId)
    if (!model || model.state !== 'ready' || model.role !== 'worker' || !model.capabilities.includes('language') || !model.capabilities.includes('orchestration')) throw Error(model?.reason || 'This cloud model is not verified ready for chat and agents. Open Models to choose an available language model.')
    if ((requestedMode ?? mode(modelId)) === 'off') throw Error('This model is Off. Choose Auto or Manual in Models before using it.')
    let proxy = proxies.get(owner)
    if (!proxy) {
      proxy = createCloudModelProxy({ owner: deps.owner,
        canSubmit: (id, _owner, body) => {
          if (!active(owner, id, 'worker') || !approved.has(idFor(owner, id))) return inactive(id)
          const model = catalogues.get(owner)?.models.find(m => m.id === id), efforts = model ? effortsFor(model) : []
          const asked = (body.output_config as { effort?: string } | undefined)?.effort
          if (efforts.length && (!efforts.some(e => !disabledFor(owner, id).includes(e)) || asked && (!efforts.includes(asked as never) || disabledFor(owner, id).includes(asked)))) return 'Choose an enabled effort supported by this model in Models.'
          return null
        },
        submit: body => deps.job('submit', body, owner), status: id => deps.job('status', id, owner), cancel: id => deps.job('cancel', id, owner) })
      proxies.set(owner, proxy)
    }
    await proxy.start()
    if (closed || generation !== version || deps.owner() !== owner) throw Error('The Evani account changed. Open Models again.')
    if (revisions.get(idFor(owner, modelId)) !== revision) throw Error('This model choice changed while it was being checked. Open Models again.')
    const sdkEffortPolicy = model.supportsReasoningEffort === false && Array.isArray(model.supportedEfforts) && model.supportedEfforts.length === 0 ? 'none' as const : undefined
    const existing = approved.get(idFor(owner, modelId))
    const prior = existing && existing.sdkEffortPolicy === sdkEffortPolicy ? existing : proxy.bind(modelId, owner, { sdkEffortPolicy })
    if (existing && existing.token !== prior.token) proxy.revoke(existing.token)
    return { label: model.label, binding: { baseUrl: prior.baseUrl, token: prior.token, supportsImages: model.supportsImages === true, ...(sdkEffortPolicy ? { sdkEffortPolicy } : {}),
      ...(Number.isSafeInteger(model.maxInputTokens) && model.maxInputTokens! > 0 && model.maxInputTokens! <= 1000000 ? { maxInputTokens: model.maxInputTokens } : {}),
      ...(Number.isSafeInteger(model.maxOutputTokens) && model.maxOutputTokens! > 0 && model.maxOutputTokens! <= 100000 ? { maxOutputTokens: model.maxOutputTokens } : {}) } }
  }
  async function management(): Promise<CloudModelManagement> {
    await deps.ready?.(); load(); const owner = deps.owner()
    if (!owner || closed) return { signedIn: false, accountName: 'Evani Cloud', message: 'Sign in to Evani to manage this account’s models.', models: [] }
    if (damaged) throw Error('Saved cloud connections are unreadable; the original file was preserved.')
    if (refreshing?.owner === owner) return refreshing.work
    const work = refresh(owner)
    refreshing = { owner, work }
    try { return await work } finally { if (refreshing?.work === work) refreshing = undefined }
  }
  async function refresh(owner: string): Promise<CloudModelManagement> {
    const version = generation, before = JSON.stringify(views())
    const previous = catalogues.get(owner)
    const status = await catalogue(owner)
    if (migrated) await save()
    for (const r of records.filter(r => r.ownerId === owner && r.role === 'worker' && r.active)) {
      if (closed || version !== generation || deps.owner() !== owner || catalogues.get(owner) !== status) break
      const revision = revisions.get(r.providerId)
      const current = () => version === generation && catalogues.get(owner) === status && revisions.get(r.providerId) === revision && active(owner, r.modelId, 'worker')
      try { const checked = await verify(r.modelId, owner, status, revision); if (current()) approved.set(r.providerId, checked.binding) }
      catch { if (current()) revokeApproval(r.providerId, owner) }
    }
    if (closed || version !== generation || deps.owner() !== owner) throw Error('The Evani account changed. Open Models again.')
    const latest = catalogues.get(owner)!
    mask()
    if (before !== JSON.stringify(views()) || JSON.stringify(previous?.models) !== JSON.stringify(latest.models)) deps.changed?.()
    return managementView(owner, latest)
  }
  function cachedManagement() {
    const owner = deps.owner(), status = owner && catalogues.get(owner)
    return owner && status && !closed ? managementView(owner, status) : undefined
  }
  // One background read for the whole desktop. No model selection, generation
  // or checkout. Sign-in changes and app shutdown invalidate pending answers.
  function startAutoUpdate() {
    if (closed || timer) return
    timer = setInterval(async () => {
      const owner = deps.owner(), version = generation
      if (!owner || refreshing) return
      try {
        const view = await management()
        const status = catalogues.get(owner)
        if (!closed && version === generation && deps.owner() === owner && status && view.signedIn) deps.updated?.({ management: view, status })
      } catch { /* The next tick or manual refresh retries. */ }
    }, 15 * 60_000)
    timer.unref()
  }
  function managementView(owner: string, status: EvaniCloudStatus): CloudModelManagement {
    const models = [...status.models]
    for (const r of records.filter(r => r.ownerId === owner)) if (!models.some(m => m.id === r.modelId)) models.push({ id: r.modelId, label: r.label, role: r.role, capabilities: [], state: 'unavailable', price: null, reason: 'The catalogue could not confirm this saved model. Its preference is retained; refresh when the service is available.' })
    return { signedIn: true, accountName: 'Evani Cloud', message: status.service.message, models: models.map(m => ({ ...m, active: active(owner, m.id, m.role), mode: row(owner, m.id)?.active ? mode(m.id, owner) : 'off', supportedEfforts: effortsFor(m), disabledEfforts: disabledFor(owner, m.id, effortsFor(m)) })) }
  }
  async function setActive(modelId: string, enabled: boolean, expectedRole?: CloudModelRole, requestedMode?: ModelMode): Promise<CloudModelManagement> {
    await deps.ready?.(); load(); const owner = deps.owner()
    if (!owner || closed || typeof modelId !== 'string' || !modelId || modelId.length > 200 || typeof enabled !== 'boolean') throw Error('Sign in to Evani and choose a model.')
    if (damaged) throw Error('Saved cloud connections are unreadable; the original file was preserved.')
    const key = idFor(owner, modelId), revision = (revisions.get(key) ?? 0) + 1, version = generation
    revisions.set(key, revision)
    preparations.delete(key)
    if (!enabled) {
      const previous = records
      records = records.map(r => r.providerId === key ? { ...r, active: false, ...(requestedMode ? { mode: requestedMode } : {}) } : r)
      try { await save() } catch (e) { records = previous; throw e }
      revokeApproval(key, owner); changed()
      return managementView(owner, catalogues.get(owner) ?? cloudUnavailable())
    }
    const status = await catalogue(owner), model = status.models.find(m => m.id === modelId)
    if (expectedRole && model?.role !== expectedRole) throw Error('This cloud model is not verified ready for chat and agents. Choose a language model in Models.')
    if (!model || model.state !== 'ready' || model.role === 'processor') throw Error(model?.reason || 'This model is not verified and available yet.')
    if ((requestedMode ?? mode(modelId)) === 'off') throw Error('This model is Off in Models. Choose Auto or Manual first.')
    const checked = model.role === 'worker' ? await verify(modelId, owner, status, revision, requestedMode) : undefined
    if (closed || version !== generation || deps.owner() !== owner || revisions.get(key) !== revision) throw Error('This model choice changed while it was being checked. Open Models again.')
    const previous = records, old = row(owner, modelId)
    records = [...records.filter(r => r.providerId !== key), { ...old, ownerId: owner, modelId, label: model.label, role: model.role, active: true, providerId: key, addedAt: old?.addedAt ?? Date.now(), ...(requestedMode ? { mode: requestedMode, disabledEfforts: disabledFor(owner, modelId) } : {}) }]
    try { await save() } catch (e) { records = previous; throw e }
    if (closed || version !== generation || deps.owner() !== owner || revisions.get(key) !== revision) throw Error('This model choice changed while it was being saved. Open Models again.')
    if (checked) approved.set(key, checked.binding); else revokeApproval(key, owner)
    changed(); return managementView(owner, status)
  }
  async function setMode(modelId: string, value: unknown): Promise<CloudModelManagement> {
    if (!isModelMode(value)) throw Error('Choose Off, Auto or Manual.')
    return setActive(modelId, value !== 'off', undefined, value)
  }
  async function setEffort(modelId: string, effort: string, enabled: boolean): Promise<CloudModelManagement> {
    await deps.ready?.(); load(); const owner = deps.owner()
    if (!owner || closed || typeof enabled !== 'boolean') throw Error('Sign in to Evani and choose a model.')
    const status = await catalogue(owner), model = status.models.find(m => m.id === modelId)
    if (!model || !effortsFor(model).includes(effort as never)) throw Error('That effort is not offered by this model.')
    const disabled = new Set(disabledFor(owner, modelId)); enabled ? disabled.delete(effort) : disabled.add(effort)
    if (!enabled && effortsFor(model).every(e => disabled.has(e))) throw Error('At least one effort level stays on for this model.')
    const key = idFor(owner, modelId), old = row(owner, modelId), previous = records
    records = [...records.filter(r => r.providerId !== key), { ownerId: owner, modelId, label: model.label, role: model.role, providerId: key, addedAt: old?.addedAt ?? Date.now(), active: old?.active ?? false, mode: old?.active ? mode(modelId, owner) : 'off', disabledEfforts: [...disabled] }]
    try { await save() } catch (e) { records = previous; throw e }
    changed(); return managementView(owner, status)
  }
  async function select(modelId: string): Promise<ProviderSession> {
    await setActive(modelId, true, 'worker')
    const owner = deps.owner(), result = owner ? session(cloudAccountId(owner), modelId) : { error: 'Sign in to Evani.' }
    if ('error' in result) throw Error(result.error)
    return result
  }
  async function prepare(id: string, model?: string | null): Promise<ProviderSession> {
    await deps.ready?.(); load(); const record = selected(id, model)
    if (!record || !active(record.ownerId, record.modelId, 'worker')) throw Error(inactive(model || 'This model'))
    const pending = preparations.get(record.providerId); if (pending) return pending
    const version = generation, revision = revisions.get(record.providerId)
    const work = (async () => {
      try {
        const checked = await verify(record.modelId, record.ownerId, await catalogue(record.ownerId), revision)
        if (version !== generation || revisions.get(record.providerId) !== revision || !active(record.ownerId, record.modelId, 'worker')) throw Error(inactive(record.modelId))
        approved.set(record.providerId, checked.binding); changed()
        const result = session(id, record.modelId); if ('error' in result) throw Error(result.error); return result
      } catch (e) { if (version === generation && revisions.get(record.providerId) === revision) { revokeApproval(record.providerId, record.ownerId); changed() }; throw e }
    })()
    preparations.set(record.providerId, work)
    try { return await work } finally { if (preparations.get(record.providerId) === work) preparations.delete(record.providerId) }
  }
  async function reset() {
    generation++; refreshing = undefined; approved.clear(); preparations.clear(); catalogues.clear(); deps.mask?.([])
    const old = [...proxies.values()]; proxies.clear(); await Promise.all(old.map(p => p.close())); deps.changed?.()
  }
  return { views, viewFor, session, select, prepare, management, cachedManagement, startAutoUpdate, setActive, setMode, setEffort,
    isActive(modelId: string, role: CloudModelRole = 'generator', owner = deps.owner()): boolean { load(); return !!owner && owner === deps.owner() && active(owner, modelId, role) },
    has(id: string): boolean { load(); return !!deps.owner() && id === cloudAccountId(deps.owner()!) || records.some(r => r.providerId === id || cloudAccountId(r.ownerId) === id) },
    async restore(): Promise<void> { await management() },
    reset, async close(): Promise<void> { closed = true; clearInterval(timer); await reset() }
  }
}
export type EvaniCloudConnections = ReturnType<typeof createEvaniCloudConnections>
let connections: EvaniCloudConnections | undefined
export const setEvaniCloudConnections = (value: EvaniCloudConnections): void => { connections = value }
export const evaniCloudConnections = (): EvaniCloudConnections | undefined => connections
