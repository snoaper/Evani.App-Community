// On Windows & macOS, one native recursive subscription per source root
// avoids enumerating all source files on the application's main thread.
// Top-level files are watched via their parent so atomic saves still fire.
import fs from 'node:fs'
import path from 'node:path'

export const ignoredUpdatePath = (full: string): boolean =>
  /[\\/](node_modules|\.git|\.tmp[^\\/]*)([\\/]|$)/.test(full) ||
  /[\\/]rust-shell[\\/](.+[\\/])?(target|gen)([\\/]|$)/.test(full)

export type SourceWatch = { close: () => void | Promise<void> }
type Watch = (folder: string, recursive: boolean, event: (name: string | null) => void, failed: () => void) => SourceWatch

const watchNative: Watch = (folder, recursive, event, failed) => {
  const sub = fs.watch(folder, { recursive, persistent: false, encoding: 'utf8' }, (_, name) => event(name))
  sub.on('error', failed)
  return sub
}

export function watchBuildSources(targets: readonly string[], changed: () => void, watch: Watch = watchNative): SourceWatch {
  const parents = new Map<string, Set<string>>()
  const trees = new Set<string>()
  const opened = new Map<string, SourceWatch>()
  let closed = false
  for (const target of targets) {
    const dir = path.dirname(target)
    let names = parents.get(dir)
    if (!names) parents.set(dir, names = new Set())
    names.add(path.basename(target))
    try {
      if (fs.lstatSync(target).isDirectory()) trees.add(target)
    } catch { /* an atomic save between the existence check and this look */ }
  }
  const listen = (folder: string, names?: Set<string>) => {
    const retire = () => {
      const current = opened.get(folder)
      opened.delete(folder)
      try { void current?.close() } catch { /* the minute check remains */ }
    }
    try {
      const watcher = watch(folder, !names, name => {
        if (closed) return
        if (!name) { changed(); return }
        const file = path.join(folder, name)
        if ((names && !names.has(name)) || ignoredUpdatePath(file)) return
        if (names && trees.has(file) && !opened.has(file)) listen(file)
        changed()
      }, retire)
      opened.set(folder, watcher)
    } catch { /* missing, locked or unavailable. The regular hash check remains. */ }
  }
  for (const folder of trees) listen(folder)
  for (const [folder, names] of parents) if (!trees.has(folder)) listen(folder, names)
  return {
    close() {
      closed = true
      for (const watcher of opened.values()) {
        try { void watcher.close() } catch { /* close the other handles too */ }
      }
      opened.clear()
    }
  }
}
