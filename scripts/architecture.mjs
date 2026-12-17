// Read the source graph without executing the application or importing a profile.
// esbuild resolves TS re-exports, extensionless paths and literal import() calls.
import { globSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { build } from 'esbuild'

export async function collectImports(entryPoints, absWorkingDir = process.cwd()) {
  const { metafile } = await build({
    absWorkingDir, entryPoints, bundle: true, splitting: true, format: 'esm', target: 'esnext',
    outdir: 'out/analysis', write: false, metafile: true, logLevel: 'error',
    packages: 'external',
    // Data, styles, and Vite's resource references are not module evaluation.
    external: ['*.css', '*.html', '*.json', '*?raw', '*?modulePath', '*?worker&url', '*?url']
  })
  return metafile.inputs
}

// Tarjan's algorithm. A group is a maximal set of modules that reach each
// other through eager imports. A lazy edge alone can't create an init cycle.
function cycles(graph) {
  const seen = new Map()
  const low = new Map()
  const stack = []
  const active = new Set()
  const groups = []
  function visit(file) {
    const index = seen.size
    seen.set(file, index)
    low.set(file, index)
    stack.push(file)
    active.add(file)
    for (const dep of graph.get(file)) {
      if (!seen.has(dep)) {
        visit(dep)
        low.set(file, Math.min(low.get(file), low.get(dep)))
      } else if (active.has(dep)) {
        low.set(file, Math.min(low.get(file), seen.get(dep)))
      }
    }
    if (low.get(file) !== index) return
    const group = []
    do {
      const member = stack.pop()
      active.delete(member)
      group.push(member)
    } while (group.at(-1) !== file)
    if (group.length > 1 || graph.get(file).has(file)) groups.push(group.sort())
  }
  for (const file of graph.keys()) if (!seen.has(file)) visit(file)
  return groups.sort((a, b) => b.length - a.length)
}

function layer(file) {
  return file.startsWith('src/') ? file.split('/')[1] : file.split('/')[0]
}

export function inspectImports(inputs) {
  const files = Object.keys(inputs).sort()
  const graph = new Map(files.map(file => [file, new Set()]))
  const lazy = []
  const violations = []
  const counts = {}
  const between = {}
  const desktop = new Set(['main', 'renderer', 'preload'])
  for (const file of files) {
    const from = layer(file)
    counts[from] = (counts[from] ?? 0) + 1
    for (const edge of inputs[file].imports) {
      if (edge.external) continue
      const to = layer(edge.path)
      if (edge.kind === 'dynamic-import') lazy.push([file, edge.path])
      else graph.get(file).add(edge.path)
      if (from !== to) {
        const direction = from + ' -> ' + to
        between[direction] = (between[direction] ?? 0) + 1
        if (desktop.has(to) && (desktop.has(from) || from === 'shared' || from === 'platform')) {
          violations.push(file + ' -> ' + edge.path)
        }
      }
    }
  }

  // Follow both eager and lazy local paths, including protocol re-exports.
  // Some main-only protocol modules legitimately depend on Node.
  const browser = new Set(files.filter(f => layer(f) === 'renderer'))
  for (const file of browser) {
    for (const edge of inputs[file].imports) {
      if (!edge.external) browser.add(edge.path)
      else if (isBuiltin(edge.path) || edge.path === 'electron') violations.push(file + ' -> ' + edge.path)
    }
  }
  const fanout = files.map(file => ({ file, imports: graph.get(file).size }))
  return {
    modules: files.length, counts, between, browserModules: browser.size,
    eagerImports: fanout.reduce((sum, item) => sum + item.imports, 0),
    largest: fanout.sort((a, b) => b.imports - a.imports).slice(0, 10),
    cycles: cycles(graph), violations, lazy,
    imports: Object.fromEntries(files.map(file => [file, [...graph.get(file)].sort()]))
  }
}

if (import.meta.main) {
  const entries = globSync(['src/{main,preload,renderer,shared}/**/*.{ts,tsx}', 'platform/protocol/**/*.ts'], {
    exclude: ['**/*.d.ts', '**/node_modules/**']
  }).sort()
  const report = inspectImports(await collectImports(entries))
  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2))
  else {
    console.log(report.modules, 'modules,', report.eagerImports, 'eager imports,', report.lazy.length, 'lazy imports')
    console.table(report.counts)
    console.table(report.between)
    console.table(report.largest)
    console.log(report.cycles.length, 'cyclic groups (see --json for all edges and members)')
    for (const group of report.cycles) {
      console.log(group.length, 'modules including', group.slice(0, 3).join(', '))
    }
    for (const path of report.violations) console.error('Platform boundary crossed by', path)
  }
  if (report.violations.length) process.exitCode = 1
}
