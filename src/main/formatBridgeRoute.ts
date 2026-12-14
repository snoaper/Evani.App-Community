// Stage 6 T12: where a model of the owner's own is reached, by its format and the switch (formatBridgeMode.ts). Used by
// providerSession (each session's environment) and model_provider_add (its connection check), both in modelProviders.ts.
// A provider without `format: "openai"` is never touched.

import type { ModelProvider } from '../shared/modelProviders'
import { noteFormatBridgeDifference } from '../shared/toolsShadow'
import { bridgeBaseUrl, startFormatBridge } from './formatBridge'
import { formatBridgeMode } from './formatBridgeMode'

const note = (provider: string, what: 'session' | 'check') =>
  noteFormatBridgeDifference({ at: new Date().toISOString(), kind: 'formatBridge', provider, what, today: 'its own address (Anthropic format)', bridge: 'through the format bridge (OpenAI chat format)' })

/** A session's environment for the provider: through the bridge while it is on; in its shadow as today, the start noted. */
export function routeProviderEnv(p: Pick<ModelProvider, 'id' | 'baseUrl' | 'format'>, env: Record<string, string>): Record<string, string> {
  if (p.format !== 'openai') return env
  const mode = formatBridgeMode()
  if (mode === 'on') {
    // Ready since the app loaded; in the moment before it is, the session starts as today (and the bridge starts).
    const url = bridgeBaseUrl(p.baseUrl)
    return url ? { ...env, ANTHROPIC_BASE_URL: url } : env
  }
  if (mode === 'shadow') note(p.id, 'session')
  return env
}

export const BRIDGE_OFF_REASON = 'That server speaks only OpenAI’s chat format. The format bridge that lets Evani.App use one (Stage 6 T12, tools.formatBridge) isn’t switched on yet, so nothing was saved.'

/** The address the connection check uses for a provider being added, or why it can't be checked yet. */
export async function checkAddress(a: { baseUrl: string; format?: 'openai' }, id = 'new'): Promise<{ url: string } | { refused: string }> {
  if (a.format !== 'openai') return { url: a.baseUrl }
  const mode = formatBridgeMode()
  if (mode === 'on') {
    await startFormatBridge()
    return { url: bridgeBaseUrl(a.baseUrl)! }
  }
  if (mode === 'shadow') note(id, 'check')
  return { refused: BRIDGE_OFF_REASON }
}

/** What a check through the bridge proved, recorded against the server's own address (never the bridge's, nor its secret). */
export function asServerAddress<T>(result: T, checkedAt: string, serverUrl: string): T {
  return checkedAt === serverUrl ? result : JSON.parse(JSON.stringify(result).split(checkedAt).join(serverUrl))
}

// The bridge starts as the app loads while its switch isn't off (it only answers on its secret path), so it is ready before the
// first session of such a model starts; switched on later, it starts with the first session or check that needs it.
setImmediate(() => {
  try {
    if (formatBridgeMode() !== 'off') void startFormatBridge().catch(() => {})
  } catch {
    // The switches not readable yet: it starts when first needed.
  }
})
