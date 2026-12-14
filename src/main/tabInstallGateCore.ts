// The compulsory AI security review that every custom tab install goes through (the rules and the
// shapes: platform/protocol/tabGallery.ts; docs/evani-upload-rules.md, "Tabs gallery"). No Electron.
//
//   1. The static pattern checks run first (staticTabChecks). A BLOCK there skips the AI, and so does
//      a package with more text than one pass can read (reviewTextProblem): it can't be reviewed.
//   2. Two independent AI passes (buildReviewPrompt pass 1 and 2, each with its own random nonce, the
//      package embedded as UNTRUSTED DATA), each on the user's own provider (the injected `ask`, which
//      production wires to runModel), each with its own time limit and the caller's stop signal.
//      An empty, refused, invalid, errored or timed-out answer makes that pass failed (parseVerdict).
//   3. combineReview: the strictest of the static checks and both passes wins. 'failed' blocks until
//      the review is retried; 'block' never installs.
// The installer (customTabSharingCore.ts) still needs the user's confirm after the report, bound to
// the package hash and this result. Also here: the gallery download and its checks, the
// AiCheckUpload a maker's app sends, and reading a `claude -p --output-format json` reply.
import crypto from 'node:crypto'
import { MANIFEST_FILE } from '../shared/customTabs'
import {
  MAX_GALLERY_ZIP_BYTES,
  REVIEW_TIMEOUT_MS,
  SHA256_RE,
  TAB_ID_RE,
  TAB_VERSION_RE,
  TEXT_FILE_RE,
  VERDICT_JSON_SCHEMA,
  buildReviewPrompt,
  combineReview,
  decodeText,
  parseVerdict,
  permissionsCard,
  publicFinding,
  reviewTextProblem,
  staticLevelOf,
  staticTabChecks,
  type AiCheckUpload,
  type GalleryManifest,
  type PassResult,
  type ReviewFile,
  type ReviewOutcome,
  type StaticFinding,
  type TabScorecard
} from '../shared/tabGallery'
import type { TabPackage } from './customTabZipCore'

export type ReviewProvider = 'claude' | 'openai'
// One AI pass on the user's own provider: the prompt in, the raw answer out (text or an object).
export type ReviewAsk = (req: { prompt: string; pass: 1 | 2; signal: AbortSignal }) => Promise<{ answer: unknown; provider?: ReviewProvider }>
export interface GateOptions {
  ask: ReviewAsk
  timeoutMs?: number // per pass; REVIEW_TIMEOUT_MS
  nonce?: () => string
}
export interface GateResult {
  outcome: ReviewOutcome
  provider?: ReviewProvider
  passes: number // AI passes that ran (0 when the static checks blocked it)
}

const plain = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 300)
const sha = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex')

export const galleryManifestOf = (pkg: TabPackage): GalleryManifest => ({
  id: pkg.manifest.id,
  name: pkg.manifest.name,
  version: pkg.manifest.version,
  apiVersion: pkg.manifest.apiVersion,
  entry: pkg.manifest.entry,
  ...(pkg.manifest.description ? { description: pkg.manifest.description } : {}),
  permissions: { tools: [...pkg.manifest.permissions.tools], network: [...pkg.manifest.permissions.network] }
})

export const permissionsOf = (pkg: TabPackage): TabScorecard['permissions'] => permissionsCard(pkg.manifest.permissions)

// The files as the AI reads them: text files in full, binaries listed only.
export function reviewFilesOf(pkg: TabPackage): { files: ReviewFile[]; texts: Map<string, string> } {
  const texts = new Map<string, string>()
  const files = pkg.files.map((f): ReviewFile => {
    const text = TEXT_FILE_RE.test(f.path) ? decodeText(f.body) : null
    if (text !== null) texts.set(f.path, text)
    return { path: f.path, bytes: f.body.length, sha256: sha(f.body), ...(text !== null ? { text } : {}) }
  })
  return { files, texts }
}

// The static checks (plus "too much text to review", which is a block of its own).
export function staticFindingsOf(pkg: TabPackage): StaticFinding[] {
  const found = staticTabChecks(
    pkg.files.map((f) => ({ path: f.path, body: f.body })),
    galleryManifestOf(pkg)
  )
  const tooBig = reviewTextProblem(reviewFilesOf(pkg).files)
  return tooBig ? [...found, { rule: 'unreadable', severity: 'block', path: MANIFEST_FILE, line: 0, quote: '', why: tooBig }] : found
}

async function onePass(pass: 1 | 2, prompt: string, texts: ReadonlyMap<string, string>, ask: ReviewAsk, timeoutMs: number, signal: AbortSignal): Promise<{ result: PassResult; provider?: ReviewProvider }> {
  const ctl = new AbortController()
  let timedOut = false
  const stop = () => ctl.abort()
  const timer = setTimeout(() => {
    timedOut = true
    ctl.abort()
  }, timeoutMs)
  signal.addEventListener('abort', stop, { once: true })
  try {
    // Armed before the call: a provider that never answers still ends at the time limit.
    const stopped = new Promise<never>((_, reject) => ctl.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }))
    const reply = await Promise.race([stopped, Promise.resolve().then(() => ask({ prompt, pass, signal: ctl.signal }))])
    if (signal.aborted) throw new Error('stopped')
    if (!reply || typeof reply !== 'object' || !('answer' in reply)) return { result: { ok: false, reason: 'The AI reviewer gave no answer.' } }
    const provider = reply.provider === 'claude' || reply.provider === 'openai' ? reply.provider : undefined
    return { result: parseVerdict(reply.answer, texts), ...(provider ? { provider } : {}) }
  } catch (e) {
    if (signal.aborted) throw new Error('The check was stopped.')
    if (timedOut) return { result: { ok: false, reason: `AI review pass ${pass} took longer than ${Math.round(timeoutMs / 60_000) || 1} minutes, so it was stopped. Retry the check.` } }
    return { result: { ok: false, reason: `AI review pass ${pass} didn’t finish: ${plain(e)}` } }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  }
}

// The whole review of one package (already read and checked by readTabZip). Throws only when the
// caller stopped it; every other problem is in the outcome (level 'failed' or 'block').
export async function reviewTabPackage(pkg: TabPackage, packageSha256: string, o: GateOptions, signal: AbortSignal): Promise<GateResult> {
  if (!SHA256_RE.test(packageSha256)) throw new Error('The package fingerprint is missing.')
  if (signal.aborted) throw new Error('The check was stopped.')
  const staticFindings = staticFindingsOf(pkg)
  if (staticLevelOf(staticFindings) === 'block') return { outcome: combineReview(staticFindings, []), passes: 0 }
  const manifest = galleryManifestOf(pkg)
  const { files, texts } = reviewFilesOf(pkg)
  const nonce = o.nonce ?? (() => crypto.randomBytes(12).toString('hex'))
  const timeoutMs = o.timeoutMs ?? REVIEW_TIMEOUT_MS
  const passes: PassResult[] = []
  const nonces = new Set<string>()
  let provider: ReviewProvider | undefined
  for (const pass of [1, 2] as const) {
    let n = nonce()
    // Each pass gets its own marker, so the package can't close one pass's data block with the other's.
    while (nonces.has(n) || !/^[A-Za-z0-9]{8,64}$/.test(n)) n = crypto.randomBytes(12).toString('hex')
    nonces.add(n)
    const prompt = buildReviewPrompt({ manifest, files, staticFindings, pass, nonce: n, packageSha256 })
    const r = await onePass(pass, prompt, texts, o.ask, timeoutMs, signal)
    passes.push(r.result)
    provider ??= r.provider
    if (!r.result.ok) break // a failed pass already makes the review failed; don't spend the second
  }
  return { outcome: combineReview(staticFindings, passes), ...(provider ? { provider } : {}), passes: passes.length }
}

// ---- The model call (production: runModel) ----

// The helper call's arguments: no tools, no session, JSON out; the schema inline only when claude
// runs directly (cmd.exe mangles it), as updateSummary.ts does.
export function reviewModelArgs(inlineSchema: boolean): string[] {
  return ['-p', '--safe-mode', '--tools', '', '--no-session-persistence', '--output-format', 'json', ...(inlineSchema ? ['--json-schema', JSON.stringify(VERDICT_JSON_SCHEMA)] : [])]
}

// One `claude -p --output-format json` reply (or Codex's reply in that shape) -> the answer for
// parseVerdict and the provider it ran on. An error reply throws (the pass fails).
export function modelReplyAnswer(stdout: string): { answer: unknown; provider: ReviewProvider } {
  let out: unknown
  try {
    out = JSON.parse(stdout)
  } catch {
    return { answer: stdout, provider: 'claude' } // plain text: parseVerdict decides
  }
  if (!out || typeof out !== 'object' || Array.isArray(out)) return { answer: stdout, provider: 'claude' }
  const o = out as Record<string, unknown>
  const engine = (o.evani_engine as { engine?: unknown } | undefined)?.engine
  const provider: ReviewProvider = engine === 'codex' ? 'openai' : 'claude'
  if ('verdict' in o && !('type' in o)) return { answer: o, provider } // the verdict itself
  if (o.is_error) throw new Error(String(o.result || 'The AI provider reported an error.').slice(0, 300))
  if (o.structured_output && typeof o.structured_output === 'object') return { answer: o.structured_output, provider }
  return { answer: typeof o.result === 'string' ? o.result : '', provider }
}

// ---- What a maker's app sends the gallery (in-app Share, Run AI check) ----

export function aiCheckUploadOf(r: GateResult, sha256: string): AiCheckUpload | string {
  if (r.outcome.level === 'failed') return 'The AI check didn’t finish. Retry it.'
  if (r.passes !== 2) return 'The pattern checks found clearly unsafe content, so the AI check didn’t run. It can’t be shared.'
  if (!r.provider) return 'The AI check must run on Claude or OpenAI to be shared.'
  if (!SHA256_RE.test(sha256)) return 'The AI check is for an unknown package.'
  return {
    sha256,
    provider: r.provider,
    level: r.outcome.level,
    passes: 2,
    summary: r.outcome.summary.trim().slice(0, 600) || 'No summary.',
    findings: r.outcome.ai.slice(0, 60).map(publicFinding)
  }
}

// ---- The gallery download (evani://tab/<id>?version=<v>) ----

export type FetchLike = (url: string, init: { method: 'GET'; redirect: 'manual'; signal?: AbortSignal; headers?: Record<string, string> }) => Promise<Response>

// GET /v1/public/tabs/<id> -> that version's fingerprint and size, else why not.
export function galleryVersionOf(raw: unknown, id: string, version: string): { sha256: string; bytes: number } | string {
  const tab = (raw as { tab?: unknown } | null)?.tab as { id?: unknown; versions?: unknown } | undefined
  if (!tab || typeof tab !== 'object' || tab.id !== id || !Array.isArray(tab.versions)) return 'The gallery doesn’t list this tab.'
  const v = (tab.versions as Record<string, unknown>[]).find((x) => x && typeof x === 'object' && x.version === version)
  if (!v) return 'The gallery doesn’t list this version of the tab.'
  if (typeof v.sha256 !== 'string' || !SHA256_RE.test(v.sha256)) return 'The gallery gave no fingerprint for this tab.'
  const bytes = typeof v.bytes === 'number' && Number.isFinite(v.bytes) ? v.bytes : 0
  if (bytes > MAX_GALLERY_ZIP_BYTES) return 'This tab is bigger than a gallery tab may be.'
  return { sha256: v.sha256, bytes }
}

// The ZIP that came down must be within the size limit and exactly the listed package.
export function checkGalleryZip(body: Uint8Array, sha256: string): string | null {
  if (body.length > MAX_GALLERY_ZIP_BYTES) return 'The downloaded tab is bigger than a gallery tab may be. Nothing was installed.'
  if (!SHA256_RE.test(sha256) || sha(body) !== sha256) return 'The downloaded tab doesn’t match the fingerprint the gallery lists. Nothing was installed.'
  return null
}

// A response body, read only up to `max` bytes (the block list reads its answer with it too).
export async function readCapped(res: Response, max: number, tooBig = 'The downloaded tab is bigger than a gallery tab may be. Nothing was installed.'): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > max) throw new Error(tooBig)
  if (!res.body) return Buffer.alloc(0)
  const reader = res.body.getReader()
  const parts: Buffer[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > max) {
      await reader.cancel().catch(() => {})
      throw new Error(tooBig)
    }
    parts.push(Buffer.from(value))
  }
  return Buffer.concat(parts)
}

// Fetch one gallery version's ZIP from the configured Evani server (public routes, no sign-in).
// The package link may redirect once, to a place `allowUrl` accepts (it throws otherwise); the
// ZIP must match the listed sha256. Returns the verified bytes.
export async function downloadGalleryTab(o: { base: string; id: string; version: string; fetch: FetchLike; allowUrl: (raw: string) => string; signal?: AbortSignal }): Promise<{ zip: Buffer; sha256: string }> {
  if (!TAB_ID_RE.test(o.id) || !TAB_VERSION_RE.test(o.version)) throw new Error('That isn’t a gallery tab link.')
  const base = o.base.replace(/\/+$/, '')
  const listing = await o.fetch(`${base}/v1/public/tabs/${encodeURIComponent(o.id)}`, { method: 'GET', redirect: 'manual', signal: o.signal, headers: { accept: 'application/json' } })
  if (listing.status !== 200) throw new Error(listing.status === 404 ? 'The gallery doesn’t list this tab (it may have been withdrawn).' : `The gallery didn’t answer (${listing.status}).`)
  let raw: unknown
  try {
    raw = JSON.parse((await readCapped(listing, 2 * 1024 * 1024)).toString('utf8'))
  } catch {
    throw new Error('The gallery’s answer couldn’t be read.')
  }
  const listed = galleryVersionOf(raw, o.id, o.version)
  if (typeof listed === 'string') throw new Error(listed)
  let res = await o.fetch(`${base}/v1/public/tabs/${encodeURIComponent(o.id)}/versions/${encodeURIComponent(o.version)}/package`, { method: 'GET', redirect: 'manual', signal: o.signal })
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get('location')
    if (!location) throw new Error('The gallery sent no download link.')
    const target = o.allowUrl(new URL(location, `${base}/`).toString())
    res = await o.fetch(target, { method: 'GET', redirect: 'manual', signal: o.signal })
  }
  if (res.status !== 200) throw new Error(`The tab couldn’t be downloaded (${res.status}).`)
  const zip = await readCapped(res, MAX_GALLERY_ZIP_BYTES)
  const bad = checkGalleryZip(zip, listed.sha256)
  if (bad) throw new Error(bad)
  return { zip, sha256: listed.sha256 }
}
