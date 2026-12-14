// Evani.commons: a fly-around page for a version that is live already, built and checked in a trusted round and sent from the
// owner's own Evani.App to wait for his Approve (docs/commons-fly-from-round.md "Every page with a fly around"; the owner,
// 2026-12-09: "Every page with a fly around", and "the trusted reviewers in Evani Commons set all this up and pass it on to the
// site. Our framework here is that the server does as little as possible"). The Workshop's command `fly.page {block}`: the
// owner's own click in the visible tab only (index.ts), never a helper, the orchestrator or a timer.
//
// For the block's live version on Evani.app (its public record: version and content hash):
//   1. only a version made by any of the owner’s own Evani.App installs: a round of this Evani.App's ledger (its own rounds and the account's receipts it reads back
//      from Evani.app, so his other PC counts; the website keeps receipts per account, the second review's N4) packed as that very version (its version and content
//      hash) and handed in from here, the re-pack's rule (index.ts liveRebaseOf). A version another Evani.App made is its
//      maker's: its own Evani.App sends its page. Building means applying the package's code change and compiling it, so a
//      package from elsewhere is never built here and nothing is downloaded for it (the security review of 2026-12-09, B1);
//   2. its package: this PC's copy (the Workshop's live package, or the project's own packed one), used only when it sits in
//      its own folder (no link anywhere in it or on the way), holds exactly the live content hash and passes the package's
//      form check (checkCommonsFiles; not a barrier against a crafted patch, the second review's N1 and N2: the made-by rule is);
//   3. the page built and checked exactly as a round's (fly.ts): the engine's single-package round build in a scrubbed
//      environment (flyBuildEnv), its own check, the stamp's scene and start against the package, the page's reported start,
//      the loader, the caps, and the look by the version's own trusted reviewer's model (its package's score.reviewer_model);
//   4. sent beside nothing else (no new version): POST .../versions/<h>/fly-page with fly_check and fly_round, the ZIP put where
//      it says, then .../fly-page-finish. Evani.app reads the records' form, keeps the page and shows it on his approval page
//      beside the render picture; it goes public only on his own Approve there.
// A package that is not a scene, a page over the caps, or one whose checks fail is never sent: the answer says why, plainly.
// Electron-free (tests/commonsFlow/flyPage.test.mjs).

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { checkCommonsFiles, contentHashOf } from '../../../platform/protocol/commons.ts'
import type { ZipFile } from '../../../platform/protocol/strictZip.ts'
import { BLOCK_RE, ownerRejection, type RoundRecord } from '../../shared/commonsRecords.ts'
import { packageFiles } from './handin.ts'
import { siteWait, type CommonsSite, type SiteUpload } from './site.ts'
import type { SceneFly } from './fly.ts'

export interface FlyPageDeps {
  site: CommonsSite
  fly: Pick<SceneFly, 'check'>
  // Did the owner's own Evani.App (any of his installs) make the live version: a round of this Evani.App's ledger packed as it (that version and content hash) and
  // handed in from here? Only such a version is built here.
  madeHere(block: string, version: string, contentHash: string): boolean
  // Where the Workshop keeps live packages (<ledger>/packages/<block>-<version>): looked in first.
  packagesDir: string
  // The project's checkout: its own packed packages (.evani/commons/out/<block>-<version>) are looked in second.
  projectDir: string
  now(): number
  log?(line: string): void
}
// `site`: on a wait, Evani.app itself said not now (offline, busy, resting, its limit), not this page's own check (Send all then
// stops trying the rest: flyAll.ts). Only a label: nothing here is checked differently.
export type FlyPageAnswer = { ok: true; words: string; version: string; site12: string | null } | { ok: false; code: string; words: string; wait?: string; site?: true }

const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v)
const sha256 = (b: Buffer): string => crypto.createHash('sha256').update(b).digest('hex')
const words = (v: unknown, fallback: string, max = 400): string => {
  const s = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : ''
  return s || fallback
}
const no = (code: string, w: string): FlyPageAnswer => ({ ok: false, code, words: w })
const HASH12 = /^[0-9a-f]{12}$/
const CONTENT_HASH = /^sha256:[0-9a-f]{64}$/

// The round of this Evani.App's ledger (`rounds`: the block's) that was packed as this very version (its content hash, when
// given) and handed in from here, never one the owner turned down; null: the owner's own Evani.App didn't make that version (the re-pack's rule,
// index.ts liveRebaseOf, the security review of 2026-12-09, B1).
export function madeHereRoundOf(rounds: Record<string, RoundRecord>, version: string, contentHash: string | null): RoundRecord | null {
  return Object.values(rounds).find((r) => r.pack !== null && r.pack.version === version && (contentHash === null || r.pack.content_hash === contentHash) && r.send !== null && ownerRejection(r.send) === null) ?? null
}

// The first link anywhere in a folder (its path inside it), or null.
function linkIn(dir: string): string | null {
  const walk = (at: string, rel: string): string | null => {
    for (const e of fs.readdirSync(at, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isSymbolicLink()) return r
      if (e.isDirectory()) {
        const hit = walk(path.join(at, e.name), r)
        if (hit !== null) return hit
      }
    }
    return null
  }
  return walk(dir, '')
}
// The package folder `<root>/<name>` when it is really there: in its own folder, with no link (or junction) on the way or in it,
// holding exactly the live content hash; `files` as read. Null: not here, or not this version. A string: why it is refused.
export function heldPackage(root: string, name: string, contentHash: string): { dir: string; files: ZipFile[] } | null | string {
  const dir = path.join(root, name)
  try {
    if (!fs.existsSync(path.join(dir, 'commons.json'))) return null
    if (fs.lstatSync(dir).isSymbolicLink()) return `its package folder ${name} is a link`
    if (path.relative(fs.realpathSync.native(root), fs.realpathSync.native(dir)) !== name) return `its package folder ${name} is not inside its own folder`
    const link = linkIn(dir)
    if (link !== null) return `its package holds a link (${link})`
    const files = packageFiles(dir)
    return contentHashOf(files) === contentHash ? { dir, files } : null
  } catch (error) {
    return `its package on this PC can’t be read (${words((error as Error)?.message, 'no reason was given', 160)})`
  }
}

export async function sendFlyPage(d: FlyPageDeps, block: string): Promise<FlyPageAnswer> {
  if (typeof block !== 'string' || !BLOCK_RE.test(block) || block.endsWith('@code')) return no('bad-arguments', 'fly.page names its block as “<asset>@<style>”')
  const [asset, style] = block.split('@')
  const say = (s: string) => d.log?.(`[commons] fly.page ${block}: ${s}`)
  const waitOf = (r: Awaited<ReturnType<CommonsSite['request']>>, what: string): FlyPageAnswer | null => {
    const w = siteWait(r, d.now(), what)
    return w && 'wait' in w ? { ok: false, code: 'wait', words: w.words, wait: w.until, site: true } : null
  }
  // 1. The live version, as Evani.app has it.
  const pub = await d.site.request('GET', `/v1/public/commons/${encodeURIComponent(asset)}/${encodeURIComponent(style)}/published`)
  const w0 = waitOf(pub, 'the look at the live version')
  if (w0) return w0
  if (pub.status === 404) return no('not-live', `${block} has no live version on Evani.app, so it gets no fly-around page`)
  const version = isObj(pub.data) && typeof pub.data.version_id === 'string' && HASH12.test(pub.data.version_id) ? pub.data.version_id : null
  const contentHash = isObj(pub.data) && typeof pub.data.content_hash === 'string' && CONTENT_HASH.test(pub.data.content_hash) ? pub.data.content_hash : null
  if (pub.status !== 200 || !version || !contentHash) return no('site-error', `Evani.app didn’t say which version of ${block} is live (${pub.status}), so nothing was built`)
  // 2. Only a version the owner's own Evani.App made; its package on this PC, in its own folder, held to the live content hash and checked whole.
  if (!d.madeHere(block, version, contentHash)) return no('not-made-here', `The live version ${version} of ${block} wasn’t made by your own Evani.App (no round of yours was handed in as it), so its page isn’t built here: its maker’s Evani.App sends it. Nothing was built or sent`)
  const name = `${block}-${version}`
  let held: { dir: string; files: ZipFile[] } | null = null
  for (const root of [d.packagesDir, path.join(d.projectDir, '.evani', 'commons', 'out')]) {
    const h = heldPackage(root, name, contentHash)
    if (typeof h === 'string') return no('package-refused', `The live version of ${block} isn’t built: ${h}. Nothing was built or sent`)
    if (h !== null) {
      held = h
      break
    }
  }
  if (held === null) return no('not-here', `The live version ${version}’s package of ${block} isn’t on this PC (Evani.App keeps it once it folds the version in), so its page isn’t built yet. Nothing was built or sent`)
  const checked = checkCommonsFiles(held.files, { asset, style })
  const problem = typeof checked === 'string' ? checked : (checked.problems[0] ?? null)
  if (problem !== null) return no('package-refused', `The live version of ${block} isn’t built: its package doesn’t pass the package check (${words(problem, 'no reason was given', 240)}). Nothing was built or sent`)
  const dir = held.dir
  say(`the live version ${version}, package ${dir}`)
  // 3. Built and checked as in a round, looked at by the version's own trusted reviewer's model.
  let manifest: Record<string, any> = {}
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, 'commons.json'), 'utf8'))
  } catch {
    return no('not-a-package', `The live version’s package of ${block} has no readable commons.json`)
  }
  const reviewer = isObj(manifest.score) && typeof manifest.score.reviewer_model === 'string' ? manifest.score.reviewer_model : null
  const n = isObj(manifest.version) && Number.isInteger(manifest.version.round) ? manifest.version.round : 1
  const f = await d.fly.check({ round: `live-${version}`, n, block, review: { reviewer: { model: reviewer } } }, dir, 'send')
  if ('out' in f) {
    const out = f.out as Record<string, any>
    if (isObj(out.refused)) return no(String(out.refused.code ?? 'refused'), words(out.refused.words, 'The fly-around page did not pass its checks'))
    if (typeof out.wait === 'string') return { ok: false, code: 'wait', words: words(out.words, 'The fly-around check waits'), wait: typeof out.until === 'string' ? out.until : new Date(d.now() + 600_000).toISOString() }
    return no('error', 'The fly-around check gave no answer')
  }
  if (!f.scene) return no('not-a-scene', `${block} is not a scene, so it gets no fly-around page`)
  if (f.check.carried !== 'yes' || f.round === null || f.zip === null) return no('too-big', `${block}’s fly-around page passed its checks but can’t travel to Evani.app (${f.check.carried === 'too-big' ? 'over its size caps' : 'a file name the website would not serve'}), so it was not sent`)
  // 4. Sent from his account to wait for his Approve (the website refuses anyone else's).
  const zip = f.zip
  const base = `/v1/harness/commons/admin/${encodeURIComponent(asset)}/${encodeURIComponent(style)}/versions/${version}`
  const started = await d.site.request('POST', `${base}/fly-page`, { size: zip.length, sha256: sha256(zip), fly_check: f.check, fly_round: f.round })
  const w2 = waitOf(started, 'the fly-around page’s send')
  if (w2) return w2
  if (started.status === 404) return no('not-taken', `Evani.app didn’t take ${block}’s fly-around page: only the owner’s own account sends one, and the website must be the one that takes pages with their round record`)
  if (started.status !== 200 || !isObj(started.data) || !isObj(started.data.upload)) return no('refused', `Evani.app refused ${block}’s fly-around page: ${words(isObj(started.data) ? started.data.message ?? started.data.why : null, `answer ${started.status}`)}`)
  if (!(await d.site.put(started.data.upload as SiteUpload, zip))) return { ok: false, code: 'wait', words: `${block}’s fly-around page could not be uploaded now`, wait: new Date(d.now() + 120_000).toISOString(), site: true }
  const fin = await d.site.request('POST', `${base}/fly-page-finish`, { sha256: sha256(zip) })
  const w3 = waitOf(fin, 'the fly-around page’s send')
  if (w3) return w3
  if (fin.status !== 200 || !isObj(fin.data) || fin.data.ok !== true) return no('refused', `Evani.app didn’t keep ${block}’s fly-around page: ${words(isObj(fin.data) ? fin.data.why ?? fin.data.message : null, `answer ${fin.status}`)}`)
  const site12 = typeof fin.data.site === 'string' && HASH12.test(fin.data.site) ? fin.data.site : null
  say(`sent (page ${site12 ?? '?'}): it waits for the owner's Approve`)
  return { ok: true, version, site12, words: `${block}’s fly-around page (its round’s own scene, starting at its render picture’s camera, looked at by ${f.round.look.by}) was sent for the live version ${version}: it waits for your Approve on your Evani.app approval page, beside its render picture` }
}
