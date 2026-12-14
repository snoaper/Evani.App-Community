import fs from 'node:fs/promises'
import path from 'node:path'

// A directory at an old path does not prove that the linked checkout remains
// there. Check Git's two-way registration and branch without running a command.
export async function confirmedCheckout(folder: string, expected: { folder: string; branch: string }): Promise<boolean> {
  if (!folder || folder !== expected.folder || !expected.branch) return false
  const marker = path.join(folder, '.git')
  try {
    const [directory, markerInfo] = await Promise.all([fs.lstat(folder), fs.lstat(marker)])
    if (!directory.isDirectory() || !markerInfo.isFile() || markerInfo.size > 32768) return false
    const target = /^gitdir: (.+)$/.exec((await fs.readFile(marker, 'utf8')).trim())
    if (!target) return false
    const registry = path.resolve(folder, target[1])
    const [head, backlink] = await Promise.all([
      fs.readFile(path.join(registry, 'HEAD'), 'utf8'),
      fs.readFile(path.join(registry, 'gitdir'), 'utf8')
    ])
    if (head.trim() !== 'ref: refs/heads/' + expected.branch) return false
    const [registered, actual] = await Promise.all([fs.realpath(path.resolve(registry, backlink.trim())), fs.realpath(marker)])
    return registered === actual
  } catch {
    return false
  }
}
