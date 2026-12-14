// The two versions' pages for "Compare before & after" (visualReview.ts): read
// straight from git (git cat-file, read-only) or the working copy, and served
// by tiny local servers, one per version of each site (so a page's own
// stylesheets, pictures and site links like "/pricing/" work). Every page
// served gets the compare script (visualCompareScript.ts) and a policy that
// stops it sending anything anywhere. No Electron here: tests/visualReview.test.mjs
// runs it against a real fixture repository.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { gitEnvironment } from './boundedRunCore'
import { COMPARE_SCRIPT_PATH, changeLine, htmlText, siteRootFor, wordsOf, type PageStatus, type VisualPage } from '../shared/visualReview'
import type { PagePlan, SideRef } from './threadScopeCore'
import { COMPARE_SCRIPT } from './visualCompareScript'

const MAX_FILE = 25 * 1024 * 1024
const GIT_LIMIT_MS = 30_000

// ---- git, read-only ----

export function git(cwd: string, args: string[], maxBytes = MAX_FILE): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.quotePath=false', ...args], { cwd, windowsHide: true, env: gitEnvironment(process.env, true) })
    const timer = setTimeout(() => child.kill(), GIT_LIMIT_MS)
    const chunks: Buffer[] = []
    let size = 0
    let err = ''
    child.stdout.on('data', (d: Buffer) => {
      size += d.length
      if (size > maxBytes) child.kill()
      else chunks.push(d)
    })
    child.stderr.on('data', (d) => (err += d))
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0 && size <= maxBytes) resolve(Buffer.concat(chunks))
      else reject(new Error(err.trim() || `git ${args[0]} failed (${code})`))
    })
  })
}

export const gitText = async (cwd: string, args: string[]): Promise<string> => (await git(cwd, args)).toString('utf8')

export async function commitOf(root: string, ref: string): Promise<string | null> {
  const out = await gitText(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).catch(() => '')
  const hash = out.trim()
  return /^[0-9a-f]{40,64}$/.test(hash) ? hash : null
}

// The files in a commit (lower case), for "does this site have an index.html here?".
const treeCache = new Map<string, Set<string>>()
async function filesAt(root: string, commit: string): Promise<Set<string>> {
  const key = `${root}\n${commit}`
  const known = treeCache.get(key)
  if (known) return known
  const out = await gitText(root, ['ls-tree', '-r', '--name-only', '-z', commit]).catch(() => '')
  const set = new Set(out.split('\0').filter(Boolean).map((f) => f.toLowerCase()))
  if (treeCache.size > 20) treeCache.clear()
  treeCache.set(key, set)
  return set
}

// ---- Reading a version's files ----

export type Side = { kind: 'commit'; hash: string } | { kind: 'working' }

const sideKey = (s: Side) => (s.kind === 'commit' ? s.hash : 'working')

// A path from a URL, inside the repository (no "..", no .git), or null.
export function safeRel(urlPath: string): string | null {
  let p: string
  try {
    p = decodeURIComponent(urlPath)
  } catch {
    return null
  }
  if (p.includes('\0')) return null
  const parts = p.replace(/\\/g, '/').split('/').filter((x) => x && x !== '.')
  if (parts.some((x) => x === '..' || x.toLowerCase() === '.git' || /^[a-z]:$/i.test(x))) return null
  return parts.join('/')
}

// Files read from commits are kept for the next request: at most 400 of them
// and 100 MB in all (each can be up to 25 MB), the oldest let go first.
export const CACHE_BYTES = 100 * 1024 * 1024
const cachedBytes = new WeakMap<Map<string, Buffer | null>, number>()

export function cacheBlob(cache: Map<string, Buffer | null>, key: string, data: Buffer | null, maxBytes = CACHE_BYTES): void {
  const size = data?.length ?? 0
  if (size > maxBytes) return // one file over the limit on its own isn't kept
  if (cache.size > 400) cache.clear()
  let total = cache.size ? (cachedBytes.get(cache) ?? 0) : 0
  total -= cache.get(key)?.length ?? 0
  cache.delete(key)
  total += size
  for (const [k, v] of cache) {
    if (total <= maxBytes) break
    total -= v?.length ?? 0
    cache.delete(k)
  }
  cache.set(key, data)
  cachedBytes.set(cache, total)
}

export async function readSide(root: string, side: Side, rel: string, cache: Map<string, Buffer | null>): Promise<Buffer | null> {
  const key = `${sideKey(side)}\n${rel}`
  if (side.kind === 'commit' && cache.has(key)) return cache.get(key)!
  let data: Buffer | null = null
  if (side.kind === 'commit') {
    data = await git(root, ['cat-file', 'blob', `${side.hash}:${rel}`]).catch(() => null)
    cacheBlob(cache, key, data)
  } else {
    // The working copy (read each time: it may change). Only real files inside the repository.
    const full = path.resolve(root, ...rel.split('/'))
    const inside = path.relative(root, full)
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return null
    try {
      const real = await fs.promises.realpath(full)
      const r = path.relative(await fs.promises.realpath(root), real)
      if (r.startsWith('..') || path.isAbsolute(r)) return null
      const st = await fs.promises.stat(real)
      if (st.isFile() && st.size <= MAX_FILE) data = await fs.promises.readFile(real)
    } catch {
      data = null
    }
  }
  return data
}

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  webmanifest: 'application/manifest+json',
  txt: 'text/plain; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav'
}

const typeOf = (rel: string) => TYPES[rel.slice(rel.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream'

// The page with the compare script added (first thing in <head>).
export function withCompareScript(html: string): string {
  const tag = `<script src="${COMPARE_SCRIPT_PATH}"></script>`
  const head = /<head\b[^>]*>/i.exec(html)
  if (head) return html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length)
  const doc = /<html\b[^>]*>/i.exec(html)
  if (doc) return html.slice(0, doc.index + doc[0].length) + tag + html.slice(doc.index + doc[0].length)
  return tag + html
}

// The pages can't send anything: no fetches or beacons, no form posts (their pictures, fonts and scripts still load).
export const PAGE_POLICY = "connect-src 'self'; form-action 'none'"

// ---- The servers ----

export interface SiteHost {
  root: string // the git root
  sites: Map<string, { server: http.Server; url: string }>
  cache: Map<string, Buffer | null>
}

export const newHost = (root: string): SiteHost => ({ root, sites: new Map(), cache: new Map() })

export function stopHost(h: SiteHost): void {
  for (const site of h.sites.values()) {
    site.server.closeAllConnections?.()
    site.server.close()
  }
  h.sites.clear()
}

// The server for one version (side) of one site (its folder in the repository): its address.
export function siteUrl(h: SiteHost, side: Side, siteRoot: string): Promise<string> {
  const key = `${sideKey(side)}\n${siteRoot}`
  const known = h.sites.get(key)
  if (known) return Promise.resolve(known.url)
  return new Promise((resolve, reject) => {
    let port = 0
    const server = http.createServer((req, res) => {
      void (async () => {
        // Only this computer, by this address (no other site can reach it through a DNS trick).
        const host = String(req.headers.host ?? '')
        if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return void res.writeHead(403).end()
        if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(405).end()
        const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
        if (url.pathname === COMPARE_SCRIPT_PATH) {
          res.writeHead(200, { 'Content-Type': TYPES.js, 'Cache-Control': 'no-store' })
          return void res.end(req.method === 'HEAD' ? undefined : COMPARE_SCRIPT)
        }
        const rel = safeRel(url.pathname)
        if (rel === null) return void res.writeHead(400).end()
        const inSite = (p: string) => (siteRoot ? (p ? `${siteRoot}/${p}` : siteRoot) : p)
        const tries = !rel || url.pathname.endsWith('/') ? [inSite(rel ? `${rel}/index.html` : 'index.html')] : [inSite(rel), inSite(`${rel}/index.html`), inSite(`${rel}.html`)]
        for (const file of tries) {
          const data = await readSide(h.root, side, file, h.cache)
          if (!data) continue
          const type = typeOf(file)
          const html = type.startsWith('text/html')
          res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', ...(html ? { 'Content-Security-Policy': PAGE_POLICY } : {}) })
          return void res.end(req.method === 'HEAD' ? undefined : html ? Buffer.from(withCompareScript(data.toString('utf8')), 'utf8') : data)
        }
        res.writeHead(404, { 'Content-Type': TYPES.txt }).end(side.kind === 'commit' ? 'Not in this version.' : 'Not found.')
      })().catch(() => {
        if (!res.headersSent) res.writeHead(500)
        res.end()
      })
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      port = (server.address() as AddressInfo).port
      const url = `http://127.0.0.1:${port}/`
      h.sites.set(key, { server, url })
      resolve(url)
    })
  })
}

// ---- The pages of a comparison ----

const short = (hash: string) => hash.slice(0, 7)
const encodePath = (rel: string) => rel.split('/').map(encodeURIComponent).join('/')

export function sideLabels(plan: Pick<PagePlan, 'after'>, ownCommits: readonly { hash: string }[], head: string | null): { before: string; after: string } {
  if (plan.after.kind === 'working') return { before: head ? `Last commit (${short(head)})` : 'Last commit', after: 'Working copy (not committed)' }
  const newest = ownCommits[0]
  const oldest = ownCommits[ownCommits.length - 1]
  if (!newest || !oldest) return { before: 'Before', after: 'After' }
  return ownCommits.length > 1
    ? { before: `Before commit ${short(oldest.hash)}`, after: `Commits ${short(oldest.hash)}…${short(newest.hash)}` }
    : { before: `Before commit ${short(oldest.hash)}`, after: `Commit ${short(newest.hash)}` }
}

// Each planned page with its two addresses, its status and a line on what changed.
export async function buildPages(h: SiteHost, plans: readonly PagePlan[], ownCommits: readonly { hash: string }[]): Promise<VisualPage[]> {
  const root = h.root
  const head = await commitOf(root, 'HEAD')
  const resolved = new Map<string, string | null>()
  const resolve = async (ref: SideRef): Promise<Side | null> => {
    if (ref.kind === 'working') return { kind: 'working' }
    if (!resolved.has(ref.ref)) resolved.set(ref.ref, await commitOf(root, ref.ref))
    const hash = resolved.get(ref.ref)
    return hash ? { kind: 'commit', hash } : null
  }
  const onDisk = (rel: string) => fs.existsSync(path.join(root, ...rel.split('/')))
  const words = (b: Buffer | null) => (b ? wordsOf(htmlText(b.toString('utf8'))) : [])
  const out: VisualPage[] = []
  for (const plan of plans) {
    const before = await resolve(plan.before)
    const after = await resolve(plan.after)
    const beforeHtml = before ? await readSide(root, before, plan.path, h.cache) : null
    const afterHtml = after ? await readSide(root, after, plan.path, h.cache) : null
    if (!beforeHtml && !afterHtml) continue
    const status: PageStatus = !beforeHtml ? 'added' : !afterHtml ? 'removed' : 'changed'
    // The site's folder, from the version that has the page, the same on both sides.
    const side = afterHtml ? after! : before!
    const tree = side.kind === 'commit' ? await filesAt(root, side.hash) : null
    const siteRoot = siteRootFor(plan.path, (rel) => (tree ? tree.has(rel.toLowerCase()) : onDisk(rel)))
    const inSite = siteRoot ? plan.path.slice(siteRoot.length + 1) : plan.path
    const pagePath = encodePath(inSite.replace(/(^|\/)index\.html?$/i, '$1'))
    const labels = sideLabels(plan, ownCommits, head)
    out.push({
      path: plan.path,
      status,
      summary: changeLine(words(beforeHtml), words(afterHtml)),
      ...(beforeHtml && before ? { before: `${await siteUrl(h, before, siteRoot)}${pagePath}` } : {}),
      ...(afterHtml && after ? { after: `${await siteUrl(h, after, siteRoot)}${pagePath}` } : {}),
      beforeLabel: labels.before,
      afterLabel: labels.after
    })
  }
  return out
}
