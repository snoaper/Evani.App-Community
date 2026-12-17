// A target name, a cache tag or an entry on a map is not enough on its
// own. Verify the complete build directory, including deep changes, before
// and after its single rename into the registered recovery area.
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { cargoBuildKind, cargoBusy, CARGO_SIGNATURE } from './diskBuildCore'
import { linkFree, recoveryIdentity } from './diskIdentityCore'

export async function managedColumnCache(root: string, dir: string): Promise<boolean> {
  const folder = path.join(root, '.evani')
  if (path.dirname(dir) !== path.join(folder, 'worktrees') || !/^target-col\d+(?:-[a-z0-9_]+)*$/i.test(path.basename(dir))) return false
  return managedEvaniFolder(root)
}

export async function managedEvaniFolder(root: string): Promise<boolean> {
  const folder = path.join(root, '.evani')
  const tag = path.join(folder, 'CACHEDIR.TAG')
  const ignored = path.join(folder, '.gitignore')
  try {
    for (const f of [tag, ignored]) {
      const st = await fs.promises.lstat(f)
      if (!st.isFile() || st.isSymbolicLink() || st.size > 4096 || !linkFree(f)) return false
    }
    const text = (await fs.promises.readFile(tag, 'utf8')).replace(/\r/g, '')
    return text.startsWith(CARGO_SIGNATURE + '\n# This file is a cache directory tag created by Evani.App.') &&
      (await fs.promises.readFile(ignored, 'utf8')).startsWith('# Made by Evani.App: nothing in this folder is ever committed.')
  } catch { return false }
}

const profile = /^(debug|release)$/
const triple = /^[a-z0-9_]+-(?:unknown|pc|apple|linux|fortanix|wasi|sun|ibm|nintendo)-[a-z0-9_]+(?:-[a-z0-9_]+)?$/i
const profileDirs = new Set(['.fingerprint', 'deps', 'examples', 'incremental', 'build'])
const control = /^(?:CACHEDIR\.TAG|\.rustc_info\.json|\.future-incompat-report\.json|\.cargo(?:-build|-artifact)?-lock)$/
const binary = /\.(?:d|o|bc|bin|rmeta|rlib|pdb|exe|so|dll|lib|exp|wasm|a|dylib|obj|dwp|def|ilk|rpass|lock|timestamp)$/i
const forbidden = /^(?:\.git|\.evani|\.hg|\.svn|\.ssh|\.env|references?|deliverables?|backups?|saves?|exports?|keep|credentials?)(?:\.|$)/i

// Under the compiler's generated build-script directory, e.g.
// build/<crate>-<hash>/out, Rust sources and generated headers are expected.
function generated(rel: string, dir: boolean): boolean {
  const parts = rel.split('/')
  const name = parts[parts.length - 1]
  if (forbidden.test(name) || /[\\:]/.test(name)) return false
  if (parts.length === 1 && !dir) return control.test(name)
  if (parts[0] === 'tmp') return dir && parts.length === 1
  if (parts[0] === 'wasm-bindgen' || parts[0] === 'wasm-opt') {
    if (parts.length === 1) return dir
    if (!profile.test(parts[1])) return false
    // wasm-bindgen copies these snippets verbatim from the source crate.
    // A matching relative name alone cannot vouch for a script (see below).
    if (parts[0] === 'wasm-bindgen' && parts[2] === 'snippets') {
      if (parts.length === 3) return dir
      if (!/^[\w-]+-[a-f0-9]{16}$/.test(parts[3])) return false
      if (parts.length === 4) return dir
      if (parts[4] !== 'js') return false
      return dir ? parts.length === 5 : parts.length === 6 && /^[\w-]+\.js$/.test(name)
    }
    return dir ? parts.length === 2 : parts.length === 3 && /\.(?:wasm|js|d\.ts)$/.test(name)
  }
  if (triple.test(parts[0])) {
    parts.shift()
    if (!parts.length) return dir
    if (parts.length === 1 && !dir) return control.test(name)
  }
  if (!profile.test(parts[0])) return false
  if (parts.length === 1) return dir
  if (parts.length === 2) return dir ? profileDirs.has(name) : control.test(name) || binary.test(name)
  if (!profileDirs.has(parts[1])) return false
  if (parts[1] === '.fingerprint') {
    if (!/^[\w.-]+-[a-f0-9]{8,}$/i.test(parts[2])) return false
    return dir ? parts.length === 3 : parts.length === 4 && /^(?:invoked\.timestamp|(?:dep-|output-)?(?:lib-|bin-|test-|build-|run-|example-|bench-)[\w.-]+)$/.test(name)
  }
  if (parts[1] === 'build') {
    if (!/^[\w.-]+-[a-f0-9]{8,}$/i.test(parts[2])) return false
    if (dir) return parts.length === 3 || parts[3] === 'out'
    if (parts[3] === 'out') return binary.test(name) || /\.(?:rs|expr|h|c|inc|cpp|s|asm|hpp)$/i.test(name)
    return parts.length === 4 && (binary.test(name) || /^(?:root-output|output|stderr|build-script-build)$/.test(name))
  }
  if (dir) return parts[1] === 'incremental' && /^[a-zA-Z0-9_.-]+$/.test(name)
  return binary.test(name)
}

// A JS snippet without an exact, independent original is a potential
// deliverable. Don't open arbitrary paths or links from a cache.
async function sameSnippet(file: string, rel: string, project: string | undefined): Promise<boolean> {
  if (!project) return false
  const parts = rel.split('/')
  const original = path.join(project, 'crates', parts[3].slice(0, -17), 'js', parts[5])
  if (!linkFree(original) || !linkFree(file)) return false
  const [a, b] = await Promise.all([fs.promises.lstat(file, { bigint: true }), fs.promises.lstat(original, { bigint: true })])
  if (!a.isFile() || !b.isFile() || !b.ino || (a.ino === b.ino && a.dev === b.dev) || a.size !== b.size || a.size > 1048576n) return false
  const [x, y] = await Promise.all([fs.promises.readFile(file), fs.promises.readFile(original)])
  return x.equals(y)
}

export interface CargoProof { identity: string; signature: string; newest: number; count: number; project?: string; bytes?: number; profile?: 'debug' | 'release' }
// Read-only part used by the preview. No write probe of any lock here.
export async function cargoInventory(root: string, stop = () => false, project?: string, section?: 'debug' | 'release'): Promise<CargoProof | null> {
  return inventory(root, stop, project, false, undefined, section)
}

async function inventory(root: string, stop: () => boolean, project: string | undefined, retry: boolean,
  add?: (rel: string, token: Buffer, dir: boolean) => void, section?: 'debug' | 'release'): Promise<CargoProof | null> {
  try {
    if (stop() || !linkFree(root)) return null
    if (section) {
      if (path.basename(root) !== section) return null
      if (!retry) for (const n of ['.fingerprint','deps']) {
        const st = await fs.promises.lstat(path.join(root,n))
        if (!st.isDirectory() || st.isSymbolicLink()) return null
      }
    } else if (!retry && cargoBuildKind(root) !== 'cargo') return null
    const identity = recoveryIdentity(root)
    if (!identity) return null
    const hash = createHash('sha256')
    const pending = ['']
    let newest = 0, count = 0, bytes = 0
    while (pending.length) {
      if (stop()) return null
      const parent = pending.pop()!
      const base = path.join(root, parent)
      const names = (await fs.promises.readdir(base)).sort()
      if (names.includes('HEAD') && names.includes('objects') && names.includes('refs')) return null
      if ((count += names.length) > 250_000) return null
      for (let offset = 0; offset < names.length; offset += 16) {
        if (stop()) return null
        const chunk = names.slice(offset, offset + 16)
        const stats = await Promise.all(chunk.map(name => fs.promises.lstat(path.join(base, name), { bigint: true })))
        for (const [i, st] of stats.entries()) {
          const rel = parent ? parent + '/' + chunk[i] : chunk[i]
          if (st.isSymbolicLink() || !(st.isFile() || st.isDirectory()) || !st.ino || !generated(section ? section + '/' + rel : rel, st.isDirectory())) return null
          if (st.isFile() && st.nlink === 1n) bytes += Number(st.size)
          if (st.isDirectory()) pending.push(rel)
          else if (rel.includes('/snippets/') && !await sameSnippet(path.join(base, chunk[i]), rel, project)) return null
          newest = Math.max(newest, Number(st.mtimeMs), ...(section ? [Number(st.birthtimeMs)] : []))
          const token = entryToken(rel, st)
          hash.update(token)
          add?.(rel, token, st.isDirectory())
        }
      }
    }
    if (stop() || !linkFree(root) || recoveryIdentity(root) !== identity) return null
    return { identity, signature: hash.digest('hex'), newest, count, project, bytes, ...(section ? { profile: section } : {}) }
  } catch { return null }
}

export async function inspectCargoTree(root: string, stop = () => false, project?: string, section?: 'debug' | 'release'): Promise<CargoProof | null> {
  const proof = await cargoInventory(root, stop, project, section)
  return proof && !stop() && !cargoBusy(root) ? proof : null
}

// The digest stored in the external hold register commits to this ordered
// list. A purge retry can match an unchanged subset even after the compiler
// tag or some of the outputs have already gone. Directory mtimes change as
// their children go, so compare directories by identity and name.
function entryToken(rel: string, st: fs.BigIntStats): Buffer {
  return createHash('sha256').update(JSON.stringify([
    rel, String(st.dev), String(st.ino), String(st.birthtimeNs),
    ...(st.isFile() ? [String(st.size), String(/(?:^|\/)\.cargo(?:-build|-artifact)?-lock$/.test(rel) ? st.mtimeMs : st.mtimeNs)] : [])
  ])).digest()
}

export const CACHE_MANIFEST = '.evani-cache-entries'
export function cacheManifestMatches(file: string, proof: CargoProof): boolean {
  let fd: number | undefined
  try {
    // Both names can exist if the process stopped immediately after
    // publishing. Only read and unlink the authenticated in-hold name.
    const identity = linkFree(file) && recoveryIdentity(file, true)
    if (!identity) return false
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    const st = fs.fstatSync(fd, { bigint: true })
    return st.isFile() && [st.dev, st.ino, st.birthtimeNs].join(':') === identity &&
      st.size <= 8_000_000n && Number(st.size) === proof.count * 32 &&
      createHash('sha256').update(fs.readFileSync(fd)).digest('hex') === proof.signature &&
      linkFree(file) && recoveryIdentity(file, true) === identity
  } catch { return false }
  finally { if (fd !== undefined) fs.closeSync(fd) }
}
type CacheEntry = { rel: string; token: string; dir: boolean }
export type CachePurgePlan = { entries: CacheEntry[]; manifest: string }

// The manifest is hashes only. It never supplies a pathname to remove.
// A fresh inventory supplies every path, and must be a subset of the
// authenticated list after a partial expiry. No deletion until all match.
export async function planCachePurge(root: string, proof: CargoProof, retry: boolean): Promise<CachePurgePlan | null> {
  const file = path.join(path.dirname(root), CACHE_MANIFEST)
  const entries: CacheEntry[] = []
  if (!Number.isSafeInteger(proof.count) || proof.count < 1 || proof.count > 250_000 || !linkFree(file)) return null
  let manifest: Buffer | undefined
  try {
    const st = await fs.promises.lstat(file)
    if (!st.isFile() || st.isSymbolicLink() || st.size !== proof.count * 32 || !cacheManifestMatches(file, proof)) return null
    manifest = await fs.promises.readFile(file)
    if (createHash('sha256').update(manifest).digest('hex') !== proof.signature) return null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null
  }
  if (retry && !await fs.promises.lstat(root).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })) return { entries, manifest: file }
  const hashes: Buffer[] = []
  const before = retry && manifest ? new Set<string>() : null
  if (before && manifest) {
    for (let i = 0; i < manifest.length; i += 32) {
      before.add(manifest.toString('hex', i, i + 32))
      if (i && i % 65536 === 0) await new Promise<void>(resolve => setImmediate(resolve))
    }
  }
  const got = await inventory(root, () => false, proof.project, !!before, (rel, token, dir) => {
    const hex = token.toString('hex')
    if (before && !before.delete(hex)) throw new Error('The remaining cache contents changed')
    if (!manifest) hashes.push(token)
    entries.push({ rel, token: hex, dir })
  }, proof.profile)
  if (!got || got.identity !== proof.identity || (!before && got.signature !== proof.signature)) return null
  if (!manifest) {
    // Stage alongside the claim. An interrupted write never makes a
    // partly written manifest look like the published one. Hard-link
    // creation cannot overwrite an unrelated file that arrived meanwhile.
    const staging = path.join(path.dirname(path.dirname(file)), '.evani-inventory-' + randomBytes(16).toString('hex') + '.tmp')
    const handle = await fs.promises.open(staging, 'wx')
    const identity = await handle.stat({ bigint: true })
    try {
      try {
        await handle.writeFile(Buffer.concat(hashes))
        await handle.sync()
      } finally { await handle.close() }
      if (!linkFree(file) || !linkFree(staging)) return null
      await fs.promises.link(staging, file)
    } finally {
      const st = await fs.promises.lstat(staging, { bigint: true }).catch(() => null)
      if (st?.ino && st.ino === identity.ino && st.dev === identity.dev && linkFree(staging)) await fs.promises.unlink(staging)
    }
    if (!cacheManifestMatches(file, proof)) return null
  }
  return { entries, manifest: file }
}

// Never recursively remove a mutable directory. Only the files on the
// verified plan can go. rmdir refuses a folder containing a new entry.
export async function purgeCacheEntries(root: string, proof: CargoProof, plan: CachePurgePlan, current: () => boolean): Promise<boolean> {
  if (!current()) return false
  if (!plan.entries.length && !fs.existsSync(root)) return true
  const files = plan.entries.filter(e => !e.dir)
  const folders = plan.entries.filter(e => e.dir).reverse()
  const check = async (item: CacheEntry) => {
    const absolute = path.join(root, item.rel)
    const stat = await fs.promises.lstat(absolute, { bigint: true })
    if ((item.dir ? !stat.isDirectory() : !stat.isFile()) || stat.isSymbolicLink() ||
        entryToken(item.rel, stat).toString('hex') !== item.token) throw new Error('Changed during cache expiry')
    return absolute
  }
  for (let i = 0; i < files.length; i += 8) {
    const batch = await Promise.all(files.slice(i, i + 8).map(check))
    if (recoveryIdentity(root) !== proof.identity || !linkFree(root)) return false
    for (const parent of new Set(batch.map(f => path.dirname(f)))) {
      if ((await fs.promises.realpath(parent)) !== parent) return false
    }
    const result = await Promise.allSettled(batch.map(f => fs.promises.unlink(f)))
    if (result.some(r => r.status === 'rejected')) return false
  }
  for (const folder of folders) {
    const dir = await check(folder)
    if ((await fs.promises.realpath(dir)) !== dir || recoveryIdentity(root) !== proof.identity) return false
    await fs.promises.rmdir(dir)
  }
  if (!current() || !linkFree(root) || recoveryIdentity(root) !== proof.identity) return false
  await fs.promises.rmdir(root)
  return true
}
