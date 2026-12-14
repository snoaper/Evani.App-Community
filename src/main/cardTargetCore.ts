// Where a ready-to-check card's "What to check" really is NOW (src/shared/cardTarget.ts has the
// shapes and the card's plain words). A helper often works in its own copy of the project (a git
// worktree) whose change hasn't landed in the project folder yet, and that copy is tidied away once
// it has. So every open button asks here, when the card is shown and again on each click (never
// on a timer, no AI):
//   - the helper's own copy, while it is still there (its change isn't in the project folder yet);
//   - else the project folder (the change landed, or the copy was tidied away);
//   - else nowhere: the card says so and offers only what is safe.
// Also: a page that is one of Evani.App's tabs (its folder's tab.json names it as the entry) only
// works inside its tab, never as a plain page; and a preview address that stopped answering.
// No Electron here, so tests/cardTarget.test.mjs runs it against real folders.

import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { CARD_WORDS, type CardFileTarget, type CardTargets, type CardTabPage, type CardUrlResult, type CardWhere } from '../shared/cardTarget'
import { checkPlainRel } from './assetGuard'
import { gitEnvironment, gitText } from './boundedRunCore'
import { inside, pathKey, realInside } from './projectFilesCore'

const norm = (p: string) => path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '')
const lower = (p: string) => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p)

// The helper's own copy of the project: the folder its writes sit under once the card's file paths
// are taken off their ends (".../wt/tools/tab/index.html" for "tools/tab/index.html" gives ".../wt").
// The folder most of them agree on; null when its writes are in the project folder itself (or none match).
export function helperCopyOf(projectPath: string, writes: readonly string[], rels: readonly string[]): string | null {
  const project = lower(norm(projectPath))
  const votes = new Map<string, { root: string; n: number }>()
  for (const w of writes) {
    if (typeof w !== 'string' || !w) continue
    const full = norm(w)
    for (const rel of rels) {
      const r = String(rel ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
      if (!r || !lower(full).endsWith(`/${lower(r)}`)) continue
      const root = full.slice(0, full.length - r.length - 1)
      if (!root || lower(root) === project) continue
      const k = lower(root)
      const v = votes.get(k) ?? { root, n: 0 }
      v.n++
      votes.set(k, v)
    }
  }
  let best: { root: string; n: number } | null = null
  for (const v of votes.values()) if (!best || v.n > best.n) best = v
  return best ? path.resolve(best.root) : null
}

// Is `folder` one of the project's own git worktrees (the only copies the card may open from)?
export function isWorktreeOf(folder: string, worktrees: readonly string[]): boolean {
  const k = pathKey(path.resolve(folder))
  return worktrees.some((w) => pathKey(path.resolve(w)) === k)
}

const isDir = (p: string) => fs.promises.stat(p).then((s) => s.isDirectory(), () => false)

// The copy's state: 'none' (the helper worked in the project folder), 'live' (its copy is still
// there and git still lists it) or 'gone' (tidied away, usually after its change was merged).
export async function copyState(copy: string | null, worktrees: readonly string[]): Promise<'none' | 'live' | 'gone'> {
  if (!copy) return 'none'
  return (await isDir(copy)) && isWorktreeOf(copy, worktrees) ? 'live' : 'gone'
}

// One relative path to the real file (or folder) inside `root`, or null: no "..", drive letters,
// device names or .git, no link out of it, and the right type.
export async function realTarget(root: string, rel: string, want: 'file' | 'dir'): Promise<string | null> {
  let clean: string
  try {
    clean = checkPlainRel(String(rel ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
  } catch {
    return null
  }
  if (want === 'file' && !clean) return null
  const base = path.resolve(root)
  const full = clean ? path.resolve(base, ...clean.split('/')) : base
  if (!inside(base, full, true)) return null
  const where = await realInside(base, full, true).catch(() => ({ ok: false as const }))
  if (!where.ok) return null
  const st = await fs.promises.stat(where.real).catch(() => null)
  if (!st || (want === 'file' ? !st.isFile() : !st.isDirectory())) return null
  return where.real
}

export interface Located {
  where: CardWhere
  full: string | null // the real path ('missing': null)
  root: string | null // the folder it is served or opened from (the copy or the project folder)
}

// The card's file (or folder) where it is now: the helper's live copy first, then the project folder.
export async function locate(projectPath: string, copy: string | null, live: boolean, rel: string, want: 'file' | 'dir'): Promise<Located> {
  if (copy && live) {
    const full = await realTarget(copy, rel, want)
    if (full) return { where: 'copy', full, root: path.resolve(copy) }
  }
  const full = await realTarget(projectPath, rel, want)
  if (full) return { where: 'project', full, root: path.resolve(projectPath) }
  return { where: 'missing', full: null, root: null }
}

// A page that is one of Evani.App's tabs: its folder has a tab.json whose entry is this file.
export async function tabPageOf(full: string): Promise<CardTabPage | null> {
  try {
    const raw = await fs.promises.readFile(path.join(path.dirname(full), 'tab.json'), 'utf8')
    const m = JSON.parse(raw) as { id?: unknown; name?: unknown; entry?: unknown }
    const entry = typeof m.entry === 'string' && m.entry.trim() ? m.entry.trim().replace(/^\.\//, '') : 'index.html'
    if (lower(entry) !== lower(path.basename(full))) return null
    const id = typeof m.id === 'string' ? m.id.trim() : ''
    if (!id) return null
    return { id, name: typeof m.name === 'string' && m.name.trim() ? m.name.trim().slice(0, 80) : id }
  } catch {
    return null
  }
}

const PAGE = /\.html?$/i

// Everything the card needs to draw its open buttons truthfully.
export async function cardTargets(input: { projectPath: string; copy: string | null; worktrees: readonly string[]; rels: readonly string[]; folder: string }): Promise<CardTargets> {
  const state = await copyState(input.copy, input.worktrees)
  const live = state === 'live'
  const files: CardFileTarget[] = []
  for (const rel of input.rels) {
    const at = await locate(input.projectPath, input.copy, live, rel, 'file')
    const t: CardFileTarget = { path: rel, where: at.where }
    if (at.full && PAGE.test(at.full)) {
      const tab = await tabPageOf(at.full)
      if (tab) t.tab = tab
    }
    files.push(t)
  }
  const folder = (await locate(input.projectPath, input.copy, live, input.folder, 'dir')).where
  return { copy: state, files, folder }
}

// ---- Preview addresses ----

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

// A preview on this computer ("http://127.0.0.1:5173/..."): its host and port; null for anything else.
export function loopbackTarget(url: string): { host: string; port: number } | null {
  let u: URL
  try {
    u = new URL(String(url ?? ''))
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  const host = u.hostname.toLowerCase()
  if (!LOOPBACK.has(host) && !host.endsWith('.localhost')) return null
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80))
  return Number.isInteger(port) && port > 0 && port < 65536 ? { host: host === 'localhost' || host.endsWith('.localhost') ? '127.0.0.1' : host.replace(/^\[|\]$/g, ''), port } : null
}

// Does something answer on that port? A plain connect, no request (cheap; no polling: asked on show and on click).
export function answers(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host, port })
    const done = (ok: boolean) => {
      s.removeAllListeners()
      s.destroy()
      resolve(ok)
    }
    s.setTimeout(timeoutMs, () => done(false))
    s.once('connect', () => done(true))
    s.once('error', () => done(false))
  })
}

// ---- The helper's own copy, from its writes and git's list of worktrees ----

// The project's other git worktrees (not the project folder itself), from `git worktree list --porcelain`'s text.
export function parseWorktrees(porcelain: string, projectPath: string): string[] {
  const project = pathKey(path.resolve(projectPath))
  const out: string[] = []
  for (const line of String(porcelain ?? '').split(/\r?\n/)) {
    const m = line.match(/^worktree (.+)$/)
    if (!m) continue
    const p = path.resolve(m[1].trim())
    if (pathKey(p) !== project) out.push(p)
  }
  return out
}

// The project's worktrees now (none if it isn't a repository or git isn't there). Asked on show and click only.
export async function listWorktrees(projectPath: string): Promise<string[]> {
  try {
    const out = await gitText(projectPath, ['worktree', 'list', '--porcelain'], { env: gitEnvironment(process.env, true), timeoutMs: 5000 })
    return parseWorktrees(out, projectPath)
  } catch {
    return []
  }
}

// The helper's own copy for a card: the worktree most of its writes are under, else the folder its writes
// to the card's files sit under (helperCopyOf). Null: it worked in the project folder itself.
export function copyForCard(projectPath: string, writes: readonly string[] | undefined, rels: readonly string[], worktrees: readonly string[]): string | null {
  const list = (writes ?? []).filter((w): w is string => typeof w === 'string' && !!w)
  let best: { root: string; n: number } | null = null
  for (const wt of worktrees) {
    const n = list.filter((w) => inside(wt, path.resolve(w))).length
    if (n && (!best || n > best.n)) best = { root: wt, n }
  }
  return best ? path.resolve(best.root) : helperCopyOf(projectPath, list, rels)
}

// ---- Evani.App's own page servers: what each address served, so a stopped one can start again ----

export interface ServedPage {
  root: string // the folder it served
  prefix: string // the address's start that isn't part of the file path ("/" or "/<token>/")
}

const SERVED_MAX = 200
const served = new Map<string, ServedPage>() // "127.0.0.1:port" -> what it served

const originKey = (u: URL) => `${u.hostname.toLowerCase()}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`

// Remember a page address Evani.App served (htmlServeCore's servers, html_preview), and the folder behind it.
export function rememberServed(url: string, root: string, prefix = '/'): void {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return
  }
  const k = originKey(u)
  served.delete(k)
  served.set(k, { root: path.resolve(root), prefix: prefix.endsWith('/') ? prefix : `${prefix}/` })
  while (served.size > SERVED_MAX) served.delete(served.keys().next().value!)
}

export function forgetServed(): void {
  served.clear()
}

// The folder and relative page an address Evani.App served stands for (null: not one of its own).
export function servedPageOf(url: string): { root: string; rel: string } | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  const s = served.get(originKey(u))
  if (!s) return null
  let p = u.pathname
  if (s.prefix !== '/' && p.startsWith(s.prefix)) p = '/' + p.slice(s.prefix.length)
  let rel: string
  try {
    rel = decodeURIComponent(p).replace(/^\/+/, '')
  } catch {
    return null
  }
  return { root: s.root, rel: rel || 'index.html' }
}

// What to do with a preview address on a card, asked on click: open it as it is, serve the same page again
// (Evani.App's own server had stopped), or say it stopped (and name another running preview, if there is one).
export async function openCardUrl(
  url: string,
  deps: { answers?: (host: string, port: number) => Promise<boolean>; serve: (file: string, root: string) => Promise<string>; running?: () => Promise<string | null> }
): Promise<CardUrlResult> {
  const at = loopbackTarget(url)
  if (!at) return { ok: true, url } // not on this computer: the Browser tab shows what the site says
  const ask = deps.answers ?? answers
  if (await ask(at.host, at.port)) return { ok: true, url }
  const page = servedPageOf(url)
  if (page) {
    const file = (await realTarget(page.root, page.rel, 'file')) ?? (await realTarget(page.root, `${page.rel.replace(/\/+$/, '')}/index.html`, 'file'))
    if (file) {
      try {
        const u = new URL(url)
        const next = new URL(await deps.serve(file, page.root))
        next.search = u.search
        next.hash = u.hash
        return { ok: true, url: next.toString(), restarted: true }
      } catch {
        /* the stopped words below */
      }
    }
  }
  const running = (await deps.running?.().catch(() => null)) ?? null
  return { ok: false, state: 'stopped', message: running ? CARD_WORDS.stoppedRunning : CARD_WORDS.stopped, ...(running ? { running } : {}) }
}

// A page served on its own (html_preview: "http://127.0.0.1:port/<token>/page.html" for one file): the folder is
// the page's, the start of the address up to its name isn't part of the file path.
export function rememberServedFile(url: string, file: string): void {
  try {
    const p = new URL(url).pathname
    rememberServed(url, path.dirname(file), p.slice(0, p.lastIndexOf('/') + 1) || '/')
  } catch {
    /* not an address: nothing to remember */
  }
}
