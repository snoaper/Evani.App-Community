// Stage 6 T6 (docs/refactor/stage6-tools.md 2.5, 4.2, 4.6): every session's tools from the one list, sized to its model's
// capability record (shared/capabilities.ts, shared/toolSizing.ts), registered with the provider sessions' options
// (shared/modelProviders.ts setProviderSizer) at start-up. Claude and OpenAI sessions keep every tool their role has
// (tool search, named tools); Evani Cloud keeps every tool, searched on demand; a model of the owner's own gets its
// sized set and the size note naming the rest, with hand_off for them; a model that can't see gets pictures in words.
//
// Tool-capable local models with room for the whole catalog get it in every mode.
//   off     the fixed local cut applies when the full catalog does not fit (localToolSet.ts).
//   shadow  the sized set is worked out beside today's cut and a difference is noted (names and counts only).
//   on      the sized set, the size note and pictures in words.

import { setProviderSizer, providerCapabilities, type ModelProviderView, type SizedSession } from '../shared/modelProviders'
import type { Capabilities } from '../shared/capabilities'
// Stage 6 T11: every record through start routing's reading of the conformance records (tools.conformanceGate).
import { routedCapabilities as capabilitiesOf } from './conformanceRouting'
import { sizeToolSet, sizedToolNote, type SizedSet, type ToolDef } from '../shared/toolSizing'
import { LOCAL_TOOL_CORE, adaptToolServers, localToolsSmall, presentLocally, toolsOfServers } from '../shared/localToolSet'
import { noteCapabilityDifference } from '../shared/toolsShadow'
import type { AgentRun } from '../shared/types'
import { providerViews } from './modelProviderTool'
import { capabilityMode } from './capabilityMode'
import { withPictureWords } from './pictureWords'
import { noteHandOffCaller } from './capabilityStart'
import { onHookEvent } from './activity'

// The views of the owner's own models and Evani Cloud (modelProviderTool.ts); tests may stand in for them.
let views: () => ModelProviderView[] = () => providerViews()
export function setCapabilityViewsForTests(fn: (() => ModelProviderView[]) | null): void {
  views = fn ?? (() => providerViews())
}
const viewOf = (id: string | undefined): ModelProviderView | undefined => (id ? views().find((v) => v.id === id || v.aliases?.includes(id)) : undefined)

/** The record of a model of the owner's own or an Evani Cloud model, by its provider id (or alias) and model. */
export function providerRecord(providerId: string | undefined, model: string, cloud = false): Capabilities {
  const view = viewOf(providerId)
  const managed = cloud || view?.managedCloud === true
  return capabilitiesOf({
    engine: managed ? 'cloud' : 'local', model, ...(managed ? {} : { server: providerId }),
    label: view?.modelLabels?.[model] || model,
    ...(view ? { caps: providerCapabilities(view, model) } : managed ? { caps: { tools: true, images: false } } : {})
  })
}

/** The record of a provider session from its environment (providerSessionEnv sets VIBEDECK_MODEL_PROVIDER). */
export const sessionRecord = (env: Record<string, string | undefined>, model: string): Capabilities => providerRecord(env.VIBEDECK_MODEL_PROVIDER, model, env.VIBEDECK_CLOUD_PROXY === '1')

/** The record of a helper's run, from what its start saved (AgentRun.modelProvider, codexModel, model). */
export function runRecord(run: Pick<AgentRun, 'model' | 'codexModel' | 'modelProvider' | 'account'>, o: { chromeOn?: boolean; openAi?: (account: string) => boolean; codexRuntime?: boolean } = {}): Capabilities {
  if (run.modelProvider) return providerRecord(run.modelProvider.id, run.model ?? '', run.modelProvider.managedCloud === true)
  if (run.codexModel || (run.account && o.openAi?.(run.account))) {
    return capabilitiesOf({ engine: 'codex', model: run.codexModel || run.model || 'OpenAI', codexRuntime: o.codexRuntime })
  }
  return capabilitiesOf({ engine: 'claude', model: run.model || 'Claude', label: claudeLabel(run.model), chromeOn: o.chromeOn === true })
}

/** A Claude model's name as the owner reads it: "Sonnet", "Opus", "Haiku" (else the id). */
export function claudeLabel(model: string | undefined): string {
  const m = String(model ?? '')
  const family = /opus/i.test(m) ? 'Opus' : /sonnet/i.test(m) ? 'Sonnet' : /haiku/i.test(m) ? 'Haiku' : ''
  return family ? `Claude ${family}` : m || 'Claude'
}

// The whole list, nothing cut (Claude Code's tool search, or the PC's override): nothing to weigh.
const whole = (tools: readonly ToolDef[]): SizedSet => ({ tier: 'whole', keep: tools.map((t) => t.name), left: [], weight: 0, budget: Infinity })

/** The sized set a provider session gets with the switch on (exported for the tests and the tool-matrix report). */
export function sessionSizing(env: Record<string, string | undefined>, model: string, tools: readonly ToolDef[], keep?: readonly string[], brief?: readonly string[]): { record: Capabilities; set: SizedSet } {
  const record = sessionRecord(env, model)
  const all = String(env.VIBEDECK_LOCAL_TOOLS ?? '').trim().toLowerCase() === 'all'
  return { record, set: record.engine === 'local' && !all ? sizeToolSet(tools, record, { ...(keep ? { also: keep } : {}), ...(brief?.length ? { brief } : {}) }) : whole(tools) }
}

function sizer(s: { env: Record<string, string>; model: string; keep?: readonly string[]; brief?: readonly string[]; mcpServers?: Record<string, any>; cwd?: string }): SizedSession | null {
  const mode = capabilityMode()
  const tools = toolsOfServers(s.mcpServers) as ToolDef[]
  if (!tools.length) return null
  // Give a tool-capable local model the shared definitions as-is when its measured context can hold them.
  // Narrower contexts keep their existing sizing policy.
  if (s.env.VIBEDECK_CLOUD_PROXY !== '1' && localToolsSmall(s.env)) {
    const record = sessionRecord(s.env, s.model)
    if (record.engine === 'local' && record.tools === true && record.context > 0) {
      const set = sizeToolSet(tools, record)
      if (set.tier === 'whole') {
        const servers = !record.imagesIn && s.cwd
          ? adaptToolServers(s.mcpServers, (list) => list.map((t) => withPictureWords(t as typeof t & { handler?: (...a: any[]) => any }, { model: record.label, cwd: s.cwd! })))
          : undefined
        return { ...(servers ? { servers } : {}), note: sizedToolNote(set, record) }
      }
    }
  }
  if (mode === 'off') return null
  if (mode === 'shadow') {
    try {
      const { record, set } = sessionSizing(s.env, s.model, tools, s.keep, s.brief)
      if (record.engine === 'local' && tools.length) {
        const keepToday = new Set([...LOCAL_TOOL_CORE, ...(s.keep ?? [])])
        const today = localToolsSmall(s.env) ? tools.filter((t) => keepToday.has(t.name)).length : tools.length
        if (today !== set.keep.length) noteCapabilityDifference({ at: new Date().toISOString(), kind: 'capabilities', engine: 'local', role: s.keep?.length ? 'orchestrator' : 'session', what: 'tools', today: `${today} tools`, sized: `${set.keep.length} tools (${set.tier}, ${Math.round(record.context / 1000)}k context)` })
      }
      if (!record.imagesIn) noteCapabilityDifference({ at: new Date().toISOString(), kind: 'capabilities', engine: record.engine, role: 'session', what: 'picture', today: 'pictures as they come', sized: 'pictures in words' })
    } catch {
      // The shadow never gets in the way of a session.
    }
    return null
  }
  const record = sessionRecord(s.env, s.model)
  let set: SizedSet | null = null
  const needsRebuild = record.engine === 'local' || !record.imagesIn
  const servers = needsRebuild
    ? adaptToolServers(s.mcpServers, (tools) => {
        const sized = sessionSizing(s.env, s.model, tools, s.keep, s.brief).set
        set = sized
        const keep = new Set(sized.keep)
        let list = tools.filter((t) => keep.has(t.name))
        // A model of the owner's own: the plainer descriptions; a small set also hides the rare optional fields.
        if (record.engine === 'local') list = list.map((t) => presentLocally(t, sized.tier !== 'whole'))
        if (!record.imagesIn && s.cwd) list = list.map((t) => withPictureWords(t as typeof t & { handler?: (...a: any[]) => any }, { model: record.label, cwd: s.cwd! }))
        return list
      })
    : undefined
  return { ...(servers ? { servers } : {}), note: sizedToolNote(set ?? whole(tools), record) }
}

/** index.ts (and the conformance world): register the sizer with the provider sessions, and hand_off's caller note. */
let registered = false
export function registerCapabilitySessions(): void {
  setProviderSizer(sizer)
  if (registered) return
  registered = true
  // Who calls hand_off on a Claude Code session: its PreToolUse hook names the agent for the tool-use id (TOOLS-032).
  onHookEvent((project, event, _activity, input) => { if (event === 'PreToolUse') noteHandOffCaller(project.id, input) })
}

