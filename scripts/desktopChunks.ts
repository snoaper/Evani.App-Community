// The desktop main, the browser host and the standalone worker programs
// share one build. Only combine modules reached synchronously by the main
// entry that no other program can need, even through dynamic imports.
interface Module {
  isEntry: boolean
  importedIds: readonly string[]
  dynamicallyImportedIds: readonly string[]
}

export function desktopModules(ids: Iterable<string>, info: (id: string) => Module | null) {
  const entries = Array.from(ids).filter(id => info(id)?.isEntry)
  const main = entries.find(id => /(?:^|[/\\])src[/\\]main[/\\]index\.ts$/.test(id))
  if (!main || entries.length < 2) return new Set<string>() // nested worker builds
  function reachable(roots: string[], dynamic: boolean) {
    const seen = new Set(roots)
    for (const id of seen) {
      const m = info(id)
      if (!m) continue
      for (const dep of m.importedIds) seen.add(dep)
      if (dynamic) for (const dep of m.dynamicallyImportedIds) seen.add(dep)
    }
    return seen
  }
  const startup = reachable([main], false)
  const separate = reachable(entries.filter(id => id !== main), true)
  // Keep the entry and the first health/profile initialization independent.
  const health = [...startup].filter(id => /(?:^|[/\\])src[/\\]main[/\\]health\.ts$/.test(id))
  for (const id of reachable(health, false)) separate.add(id)
  startup.delete(main)
  for (const id of separate) startup.delete(id)
  return startup
}

interface OutputChunk {
  fileName: string
  name: string
  isEntry: boolean
  imports: readonly string[]
  dynamicImports: readonly string[]
}

// Check what the bundler actually emitted as well as the source graph.
// Each standalone program must remain usable without starting the app.
export function checkDesktopChunks(chunks: OutputChunk[]) {
  const byName = new Map(chunks.map(chunk => [chunk.fileName, chunk]))
  const main = chunks.find(chunk => chunk.isEntry && chunk.name === 'index')
  if (!main) return
  for (const worker of chunks) {
    if (!worker.isEntry || worker === main) continue
    const seen = new Set([worker.fileName])
    for (const name of seen) {
      const current = byName.get(name)
      if (!current) continue // external packages
      if (current === main || current.name === 'desktop-host') throw Error(worker.fileName + ' imports the desktop entry through ' + name)
      for (const dep of current.imports) seen.add(dep)
      for (const dep of current.dynamicImports) seen.add(dep)
    }
  }
}
