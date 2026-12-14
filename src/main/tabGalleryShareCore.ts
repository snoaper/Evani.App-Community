// Share to gallery and "Your gallery tabs" (Settings › Tabs, the maker's side; the rules:
// platform/protocol/tabGallery.ts). Electron-free.
//
//   check(tabId)        the installed, checked tab's strict export, then the same two-pass AI review the
//                       install gate runs, on the maker's own provider. The report is shown; the exact
//                       checked bytes are kept for SHARE_CHECK_MS under a one-time check id.
//   share(checkId)      uploads exactly those checked bytes with their AI check. A block, a check that
//                       didn't finish, or a stale or unknown check id is refused: nothing is uploaded.
//   aiCheck(id, v, sha) "Run AI check" on one of your own gallery versions (a web upload): downloads that
//                       version (its fingerprint is checked), reviews it, and uploads the result. A block
//                       result is uploaded too (the gallery then blocks it); one that didn't finish isn't.
import crypto from 'node:crypto'
import { isCoreTabId, type CustomTabView } from '../shared/customTabs'
import type { TabGalleryAiCheckResult, TabPublishResult, TabReviewReport, TabShareCheck, TabShareResult } from '../shared/customTabSharing'
import { SHA256_RE, TAB_ID_RE, TAB_VERSION_RE, tabPagePath, type AiCheckUpload, type GalleryTabVersion, type MyGalleryTab, type ShareTabReply } from '../shared/tabGallery'
import { trimOutcome } from './customTabSharingCore'
import { readTabZip, type TabPackage } from './customTabZipCore'
import { aiCheckUploadOf, permissionsOf, type GateResult } from './tabInstallGateCore'
import { ownerOnlyShareReason } from '../shared/launchPad'

export const SHARE_CHECK_MS = 30 * 60 * 1000
export const MAX_SHARE_CHECKS = 2 // AI reviews running at once (each is two passes on the maker's account)
const MAX_KEPT = 20

export interface GalleryClient {
  shareTab(zip: Buffer, tabId: string, version: string, aiCheck: AiCheckUpload): Promise<ShareTabReply>
  myGalleryTabs(): Promise<MyGalleryTab[]>
  myGalleryTabPackage(tabId: string, version: string, sha256: string): Promise<Buffer>
  galleryAiCheck(tabId: string, version: string, aiCheck: AiCheckUpload): Promise<GalleryTabVersion>
}
export interface ShareDeps {
  now(): number
  installed(): CustomTabView[]
  // The installed tab's folder as a ZIP, strictly (customTabSharingCore exportTabPackage { strict: true }).
  exportStrict(tabId: string): Buffer
  // The compulsory review (tabReviewModel reviewTabWithModel on the user's own provider).
  review(pkg: TabPackage, sha256: string, signal: AbortSignal): Promise<GateResult>
  client(): GalleryClient
  // The website's origin, for the tab's page link (siteAddresses().site).
  siteOrigin?(): string | null
}
interface Kept { zip: Buffer; sha: string; tabId: string; version: string; name: string; canShare: boolean; why?: string; upload?: AiCheckUpload; at: number; sharing?: boolean }

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex')

function reportOf(r: GateResult, pkg: TabPackage, at: number): TabReviewReport {
  const outcome = trimOutcome(r.outcome)
  const provider = r.provider === 'claude' || r.provider === 'openai' ? r.provider : undefined
  return { outcome, ...(provider ? { provider } : {}), runtime: 'not-available', permissions: permissionsOf(pkg), version: pkg.manifest.version, ...(pkg.manifest.description ? { description: pkg.manifest.description.slice(0, 300) } : {}), at }
}

export function createGalleryShare(d: ShareDeps) {
  const checks = new Map<string, Kept>()
  const running = new Set<string>() // tab ids (share) and id@version (AI check) being reviewed

  function prune(): void {
    for (const [id, k] of checks) if (d.now() - k.at > SHARE_CHECK_MS && !k.sharing) checks.delete(id)
    while (checks.size > MAX_KEPT) {
      const oldest = [...checks.entries()].filter(([, k]) => !k.sharing).sort((a, b) => a[1].at - b[1].at)[0]
      if (!oldest) break
      checks.delete(oldest[0])
    }
  }
  async function reviewOnce<T>(key: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (running.has(key)) throw new Error('A check of this tab is already running.')
    if (running.size >= MAX_SHARE_CHECKS) throw new Error('Other tab checks are running. Wait for them to finish, then try again.')
    running.add(key)
    const ctl = new AbortController()
    try { return await fn(ctl.signal) } finally { running.delete(key) }
  }

  // Share to gallery, step 1: check the installed tab and show the report.
  async function check(tabId: unknown): Promise<TabShareCheck> {
    if (typeof tabId !== 'string' || !TAB_ID_RE.test(tabId)) throw new Error('Choose one of your custom tabs.')
    const tab = d.installed().find((t) => t.id === tabId)
    if (!tab || tab.state !== 'ready') throw new Error('Check this tab before sharing it.')
    const privateWhy = ownerOnlyShareReason(tabId, (tab.asks?.tools ?? []).map((t) => t.name))
    if (privateWhy) throw new Error(privateWhy)
    return reviewOnce(`share:${tabId}`, async (signal) => {
      const zip = d.exportStrict(tabId)
      const pkg = readTabZip(zip)
      if (pkg.manifest.id !== tabId) throw new Error('The exported package is for a different tab.')
      const pkgWhy = ownerOnlyShareReason(pkg.manifest.id, pkg.manifest.permissions?.tools ?? [])
      if (pkgWhy) throw new Error(pkgWhy)
      if (!TAB_VERSION_RE.test(pkg.manifest.version)) throw new Error('This tab’s version can’t go in the gallery. Give it a version like 1.0.0.')
      const hash = sha(zip)
      const result = await d.review(pkg, hash, signal)
      const report = reportOf(result, pkg, d.now())
      const upload = aiCheckUploadOf(result, hash)
      const blocked = report.outcome.level === 'block'
      const canShare = typeof upload === 'object' && upload.level !== 'block' && !blocked
      const why = canShare ? undefined : blocked ? 'The check blocked this tab, so it can’t be shared.' : typeof upload === 'string' ? upload : 'This tab can’t be shared.'
      prune()
      const checkId = crypto.randomBytes(16).toString('hex')
      checks.set(checkId, { zip, sha: hash, tabId, version: pkg.manifest.version, name: pkg.manifest.name, canShare, ...(why ? { why } : {}), ...(typeof upload === 'object' ? { upload } : {}), at: d.now() })
      return { checkId, tabId, name: pkg.manifest.name, version: pkg.manifest.version, hash, report, canShare, ...(why ? { why } : {}) }
    })
  }

  // Share to gallery, step 2: upload exactly the checked bytes.
  async function share(checkId: unknown): Promise<TabShareResult> {
    if (typeof checkId !== 'string' || !/^[a-f0-9]{32}$/.test(checkId)) throw new Error('Check the tab again before sharing it.')
    prune()
    const k = checks.get(checkId)
    if (!k || d.now() - k.at > SHARE_CHECK_MS) { checks.delete(checkId); throw new Error('This check is out of date. Check the tab again before sharing it.') }
    if (!k.canShare || !k.upload || k.upload.level === 'block') throw new Error(k.why ?? 'This tab can’t be shared.')
    if (k.sharing) throw new Error('This tab is already being shared.')
    if (k.upload.sha256 !== k.sha || sha(k.zip) !== k.sha) throw new Error('The checked package changed. Check the tab again.')
    k.sharing = true
    try {
      const reply = await d.client().shareTab(k.zip, k.tabId, k.version, k.upload)
      checks.delete(checkId)
      return { version: String(reply.version?.version ?? k.version), listed: reply.listed === true, pagePath: String(reply.pagePath ?? '') }
    } finally { k.sharing = false }
  }

  // One-click Share (the owner's click is the approval; nothing else to confirm unless a version is
  // already live). Quiet: sign-in and what's live first (fast), then the same check as step 1, then
  // the same upload as step 2. Never throws: every problem comes back as one plain line plus details.
  async function publish(tabId: unknown, opts: { replace?: unknown } = {}): Promise<TabPublishResult> {
    const id = typeof tabId === 'string' ? tabId : ''
    let name: string | undefined
    let step: ShareStep = 'lookup'
    const failed = (reason: string, extra: { details?: string[]; report?: TabReviewReport; signIn?: boolean } = {}): TabPublishResult =>
      ({ state: 'failed', tabId: id, ...(name ? { name } : {}), reason, details: extra.details ?? [], ...(extra.report ? { report: extra.report } : {}), ...(extra.signIn ? { signIn: true } : {}) })
    try {
      if (!TAB_ID_RE.test(id)) return failed('Choose one of your custom tabs.')
      // A core tab (Evani.commons) is part of Evani.App, not a tab of yours: it never goes to the tab gallery.
      if (isCoreTabId(id)) return failed('That tab is part of Evani.App, so it isn’t shared to the tab gallery.')
      const tab = d.installed().find((t) => t.id === id)
      name = tab?.name
      if (!tab || tab.state !== 'ready') return failed('This tab needs its check first (Check with AI), then share it again.')
      // An owner-only tab (Launch Pad, Evani Center) never leaves this PC: refused before anything is asked or uploaded.
      const privateWhy = ownerOnlyShareReason(id, (tab.asks?.tools ?? []).map((t) => t.name))
      if (privateWhy) return failed(privateWhy)
      // Signed in, and what of this tab is already on the website.
      const own = (await d.client().myGalleryTabs()).find((t) => t.id === id)
      step = 'pack'
      const zip = d.exportStrict(id)
      const pkg = readTabZip(zip)
      name = pkg.manifest.name || name
      if (pkg.manifest.id !== id) return failed('The exported package is for a different tab.')
      const pkgWhy = ownerOnlyShareReason(pkg.manifest.id, pkg.manifest.permissions?.tools ?? [])
      if (pkgWhy) return failed(pkgWhy)
      const version = pkg.manifest.version
      if (!TAB_VERSION_RE.test(version)) return failed('This tab’s version can’t go on the website. Ask Evani to give it a version like 1.0.0.')
      const hash = sha(zip)
      const versions = own?.versions ?? []
      const same = versions.find((v) => v.version === version)
      if (same) {
        if (same.sha256 === hash && same.status === 'listed') return { state: 'published', tabId: id, name: pkg.manifest.name, version, url: urlOf(tabPagePath(id)), listed: true, already: true }
        return failed(`Version ${version} is already on the website. Ask Evani to raise this tab’s version, then share again.`, { details: [`The website has version ${version} (${GALLERY_STATUS_TEXT[same.status] ?? same.status}).`] })
      }
      const live = versions.filter((v) => v.status === 'listed').sort((a, b) => String(b.publishedAt).localeCompare(String(a.publishedAt)))[0]
      if (live && opts.replace !== live.version) return { state: 'confirm-replace', tabId: id, name: pkg.manifest.name, version, liveVersion: live.version }
      // The check (the same review as step 1), on exactly the bytes that go up.
      step = 'check'
      const checked = await reviewOnce(`share:${id}`, async (signal) => {
        const result = await d.review(pkg, hash, signal)
        return { report: reportOf(result, pkg, d.now()), upload: aiCheckUploadOf(result, hash) }
      })
      const { report, upload } = checked
      if (report.outcome.level === 'block') return failed('The safety check blocked this tab.', { details: detailsOf(report), report })
      if (typeof upload !== 'object' || upload.level === 'block') return failed(typeof upload === 'string' ? firstLine(upload) : 'The safety check didn’t finish.', { details: detailsOf(report), report })
      if (upload.sha256 !== hash || sha(zip) !== hash) return failed('The tab changed during the check. Share it again.')
      step = 'upload'
      const reply = await d.client().shareTab(zip, id, version, upload)
      const v = String(reply.version?.version ?? version)
      return { state: 'published', tabId: id, name: pkg.manifest.name, version: v, url: urlOf(String(reply.pagePath || tabPagePath(id))), listed: reply.listed === true }
    } catch (e) {
      const err = e as { message?: unknown; code?: unknown; status?: unknown }
      const message = String(err?.message ?? e)
      const details = failureDetails(step, err, message)
      if (SIGNED_OUT.has(String(err?.code)) || err?.status === 401) return failed('You’re not signed in to the Evani website. Sign in under Settings › Evani library, then share again.', { details, signIn: true })
      if (err?.status === 404) {
        // A website with the Tabs gallery always answers the lookup (an empty list for a first share),
        // so "not found" there means the website hasn't got the gallery yet. Nothing was uploaded.
        if (step === 'lookup') return failed(GALLERY_MISSING, { details })
        if (step === 'upload') return failed('The Evani website lost this upload part-way, so nothing was published. Press Share again.', { details })
      }
      return failed(firstLine(message) || `${STEP_TEXT[step]} didn’t work.`, { details })
    }
  }
  function urlOf(pagePath: string): string {
    const origin = d.siteOrigin?.() ?? null
    if (!pagePath.startsWith('/')) pagePath = tabPagePath('')
    try { return origin ? new URL(pagePath, origin).toString() : pagePath } catch { return pagePath }
  }

  // "Your gallery tabs" (every status).
  async function mine(): Promise<MyGalleryTab[]> {
    try { return await d.client().myGalleryTabs() } catch (e) {
      if ((e as { status?: unknown })?.status === 404) throw new Error(GALLERY_MISSING)
      throw e
    }
  }

  // "Run AI check" on one of your own gallery versions.
  async function aiCheck(tabId: unknown, version: unknown, sha256: unknown): Promise<TabGalleryAiCheckResult> {
    if (typeof tabId !== 'string' || !TAB_ID_RE.test(tabId) || typeof version !== 'string' || !TAB_VERSION_RE.test(version) || typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) throw new Error('That gallery tab can’t be found.')
    return reviewOnce(`gallery:${tabId}@${version}`, async (signal) => {
      const zip = await d.client().myGalleryTabPackage(tabId, version, sha256)
      if (sha(zip) !== sha256) throw new Error('The download doesn’t match its fingerprint, so it wasn’t checked.')
      const pkg = readTabZip(zip)
      if (pkg.manifest.id !== tabId) throw new Error('The gallery package is for a different tab.')
      const result = await d.review(pkg, sha256, signal)
      const report = reportOf(result, pkg, d.now())
      const upload = aiCheckUploadOf(result, sha256)
      if (typeof upload === 'string') return { tabId, version, report, uploaded: false, why: upload }
      const v = await d.client().galleryAiCheck(tabId, version, upload)
      return { tabId, version, report, uploaded: true, ...(v?.status ? { status: v.status } : {}) }
    })
  }

  return { check, share, publish, mine, aiCheck }
}

// The website in use answers the Tabs gallery with "not found": it's an older website without it.
export const GALLERY_MISSING = 'The Evani website can’t take shared tabs yet: its tab gallery isn’t switched on, so nothing was uploaded. Press Share again once the website is updated.'
type ShareStep = 'lookup' | 'pack' | 'check' | 'upload'
const STEP_TEXT: Record<ShareStep, string> = {
  lookup: 'Asking the Evani website which versions of this tab it already has',
  pack: 'Packing the tab',
  check: 'Running the safety check',
  upload: 'Uploading the tab to the Evani website'
}
// For the closed Details: the step that failed and exactly what came back.
function failureDetails(step: ShareStep, err: { code?: unknown; status?: unknown } | null, message: string): string[] {
  const out = [`Step that failed: ${STEP_TEXT[step]}.`]
  if (typeof err?.status === 'number') out.push(`The website answered ${err.status}${typeof err.code === 'string' && err.code ? ` (${err.code})` : ''}: ${message}`)
  else out.push(message)
  return out
}
const SIGNED_OUT = new Set(['not-signed-in', 'revoked-session', 'bad-session', 'device-mismatch', 'refresh-reuse', 'expired-session'])
const GALLERY_STATUS_TEXT: Record<string, string> = { listed: 'live', 'ai-pending': 'waiting for its AI check', blocked: 'blocked', withdrawn: 'withdrawn' }
const firstLine = (s: string): string => {
  const line = s.split(/\r?\n/).map((x) => x.trim()).find(Boolean) ?? ''
  return line.length > 200 ? `${line.slice(0, 199)}…` : line
}
// The report as short lines, for the closed Details.
function detailsOf(r: TabReviewReport): string[] {
  const o = r.outcome
  const out: string[] = []
  if (o.summary) out.push(o.summary)
  if (o.level === 'failed' && o.failedReason) out.push(o.failedReason)
  for (const f of [...o.static, ...o.ai]) out.push(`${f.path ? `${f.path}${f.line > 0 ? `:${f.line}` : ''}: ` : ''}${f.why}`)
  return out.slice(0, 30)
}
export type GalleryShare = ReturnType<typeof createGalleryShare>
