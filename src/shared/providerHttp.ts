// Bounded diagnostics only. Never surface upstream bodies, tokens or fetch errors.
export type ProviderHttpResult = { status: number; body: unknown } | { failed: string }
export async function providerHttp(fetcher: typeof fetch, url: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<ProviderHttpResult> {
  const deadline = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([deadline, signal]) : deadline
  try {
    const response = await fetcher(url, { ...init, redirect: 'error', signal: combined })
    let text = ''
    if (response.body) {
      const reader = response.body.getReader(), decoder = new TextDecoder()
      let size = 0
      try {
        while (true) {
          const next = await reader.read()
          if (next.done) break
          size += next.value.byteLength
          if (size > 2_000_000) { await reader.cancel(); return { failed: 'the diagnostic response exceeded 2 MB' } }
          text += decoder.decode(next.value, { stream: true })
        }
        text += decoder.decode()
      } finally { reader.releaseLock() }
    } else text = await response.text()
    if (text.length > 2_000_000) return { failed: 'the diagnostic response exceeded 2 MB' }
    let body: unknown = null
    try { body = text ? JSON.parse(text) : null } catch { /* Invalid JSON stays unknown. */ }
    return { status: response.status, body }
  } catch (e) {
    if (signal?.aborted) return { failed: 'the check was cancelled' }
    if (deadline.aborted || (e as Error)?.name === 'TimeoutError' || (e as Error)?.name === 'AbortError') return { failed: `no answer within ${Math.round(timeoutMs / 1000)} s` }
    const code = (e as { cause?: { code?: string } })?.cause?.code
    return { failed: code === 'ECONNREFUSED' ? 'nothing is listening there (is the server running?)' : code === 'ENOTFOUND' ? 'the server address could not be resolved' : 'the request failed or the server redirected it; verify the exact inference URL' }
  }
}
