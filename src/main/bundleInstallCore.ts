import fs from 'node:fs'
import path from 'node:path'
const samePath = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b

// One freshly created sibling staging folder. Never broadens the install root,
// replaces a destination or retries a permission failure on another platform.
export function bundleInstallBoundary(projectRoot: string, staging: string, destination: string) {
  const root = path.resolve(projectRoot), source = path.resolve(staging), target = path.resolve(destination)
  const parent = path.dirname(source), relative = path.relative(root, parent)
  if (path.dirname(target) !== parent || !/^\.incoming-[^\\/]+$/.test(path.basename(source)) || !relative || relative.startsWith('..') || path.isAbsolute(relative)) throw Error('The staged bundle is outside its install boundary.')
  const realRoot = fs.realpathSync(root), realParent = fs.realpathSync(parent), identity = fs.lstatSync(source)
  const realRelative = path.relative(realRoot, realParent)
  if (!realRelative || realRelative.startsWith('..') || path.isAbsolute(realRelative)) throw Error('The bundle install folder is outside its project.')
  const verify = (requireAbsent = true) => {
    if (fs.realpathSync(root) !== realRoot || fs.realpathSync(parent) !== realParent) throw Error('The bundle install folder changed; nothing was installed.')
    for (let current = parent; !samePath(current, root); current = path.dirname(current)) {
      if (path.dirname(current) === current) throw Error('The bundle install folder is outside its project.')
      const stat = fs.lstatSync(current)
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('The bundle install folder is not a plain project folder.')
    }
    const current = fs.lstatSync(source)
    if (current.isSymbolicLink() || !current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino || fs.realpathSync(source) !== path.join(realParent, path.basename(source))) throw Error('The staging folder changed; nothing was installed.')
    if (requireAbsent) {
      try { fs.lstatSync(target) } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e }
      throw Error('The destination already exists; nothing was overwritten.')
    }
  }
  verify()
  return { source, target, verify }
}

export async function commitBundleStaging(boundary: ReturnType<typeof bundleInstallBoundary>, deps: {
  platform?: string
  rename?: (source: string, destination: string) => Promise<void>
  wait?: (ms: number) => Promise<void>
} = {}): Promise<void> {
  const rename = deps.rename ?? fs.promises.rename
  const wait = deps.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  for (let attempt = 0; ; attempt++) {
    boundary.verify()
    try { await rename(boundary.source, boundary.target); return }
    catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if ((deps.platform ?? process.platform) !== 'win32' || attempt >= 3 || !['EPERM', 'EACCES', 'EBUSY'].includes(code || '')) throw e
      // Source and destination are checked again after the wait. In particular,
      // a newly occupied destination cannot turn a sharing retry into overwrite.
      await wait(30 * (attempt + 1))
    }
  }
}
