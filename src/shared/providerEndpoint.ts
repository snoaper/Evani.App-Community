// Provider addresses are inference endpoints, not arbitrary job-queue APIs.
// Runpod's vLLM worker serves Messages at /v2/<id>/openai/v1/messages.
export function isRunpodEndpoint(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase()
    return host === 'api.runpod.ai' || host.endsWith('.api.runpod.ai') || host.endsWith('.proxy.runpod.net')
  } catch { return false }
}

export function runpodBaseUrl(url: URL, pathname: string): { url: string } | { error: string } {
  if (!isRunpodEndpoint(url.href)) return { url: `${url.origin}${pathname}` }
  if (url.protocol !== 'https:') return { error: 'Runpod connections require an https:// inference endpoint.' }
  if (url.hostname === 'api.runpod.ai') {
    const match = /^\/v2\/([A-Za-z0-9_-]+)(?:\/openai)?$/.exec(pathname)
    if (!match) return { error: 'Use the Runpod inference URL https://api.runpod.ai/v2/ENDPOINT_ID/openai/v1, not a /run, /runsync or /status job URL.' }
    return { url: `${url.origin}/v2/${match[1]}/openai` }
  }
  return { url: `${url.origin}${pathname}` }
}

// Keep path case: two tenants or deployments on one host may differ by case.
export function sameProviderEndpoint(a: string, b: string): boolean {
  try { return new URL(a).href.replace(/\/+$/, '') === new URL(b).href.replace(/\/+$/, '') } catch { return false }
}
