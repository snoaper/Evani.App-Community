// Finding a project's local design system for the Design tab: preview cards
// (HTML files whose first line is `<!-- @dsCard group="…" -->`), the folders
// they're served from, /design-sync's own files (.design-sync/config.json,
// ds-bundle/ with _ds_sync.json), design tokens and CSS variables, component
// folders and Storybook. One walk of the folder that skips node_modules, .git
// and anything .gitignored, except ds-bundle/ (where /design-sync builds the
// cards, normally ignored). Then, given the last sync time, which components
// have changed since. No Electron here, so the tests run it in Node.

import fs from 'node:fs'
import path from 'node:path'
import ignore, { type Ignore } from 'ignore'
import { parseDsCard, type DesignCard, type DesignChange, type DesignConfig, type DesignLibrary, type DesignLocal } from '../shared/design'

const ALWAYS_SKIPPED = new Set(['node_modules', '.git', '.ds-sync', '.sb-static', '_screenshots', '.next', '.nuxt', '.svelte-kit', '.turbo', '.venv', '__pycache__'])
// Inside a library: React and the bundle, not cards.
const LIBRARY_SKIPPED = new Set(['_vendor', '_preview', 'fonts'])
// Folders /design-sync builds into: walked for cards even though they're .gitignored.
const DESIGN_DIRS = new Set(['ds-bundle'])
// A library's root has one of these next to its components/ folder.
const ROOT_MARKERS = ['_ds_manifest.json', '_ds_sync.json', '_ds_bundle.js', 'styles.css']
const SOURCE_EXT = /\.(tsx|jsx|ts|js|mjs|vue|svelte|css|scss|less|mdx)$/i
const TOKEN_FILE = /(^|[._-])(design-)?tokens?\.(json|css|scss|less|js|ts)$|^(theme|variables|vars|_variables)\.(css|scss|less)$/i
const STYLE_FILE = /^(globals?|styles?|index|app|main|base|theme|variables|vars|tokens)\.(css|scss|less)$/i

const READDIR_CONCURRENCY = 16
export const MAX_ENTRIES = 80_000 // files and folders looked at, at most
const MAX_HTML_READS = 6000
const MAX_CARDS = 3000
const MAX_CSS_FILES = 16
const MAX_CSS_BYTES = 1024 * 1024
const MAX_SOURCES_PER_CARD = 12

export interface DesignScan {
  local: DesignLocal
  // Where each card's files may be served from (see designServe.ts).
  roots: string[] // library folders (never the project root itself)
  files: string[] // single cards whose library would be the whole project
  // For "changed since": source files by name, and authored previews.
  sources: Map<string, string[]> // lower-case component name -> relative paths
  previews: Map<string, string> // component name -> .design-sync/previews/<Name>.tsx
}

interface Rules {
  base: string
  rules: Ignore
}

function readIgnore(file: string): Ignore | null {
  try {
    return ignore().add(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function ignored(chain: Rules[], rel: string, isDir: boolean): boolean {
  for (const { base, rules } of chain) {
    const sub = base ? rel.slice(base.length + 1) : rel
    if (sub && rules.ignores(isDir ? sub + '/' : sub)) return true
  }
  return false
}

async function readHead(full: string, bytes = 1024): Promise<string> {
  const handle = await fs.promises.open(full, 'r')
  try {
    const buffer = Buffer.alloc(bytes)
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close()
  }
}

const dirOf = (rel: string) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '')
const baseName = (rel: string) => rel.slice(rel.lastIndexOf('/') + 1)

// "Button.stories.tsx" -> "button"; "index.tsx" in Button/ is found by its folder instead.
function stemOf(name: string): string {
  return name
    .replace(/\.[^.]+$/, '')
    .replace(/\.(stories|story|test|spec|module|styles?|css|preview|examples?)$/i, '')
    .toLowerCase()
}

function addSource(sources: Map<string, string[]>, key: string, rel: string): void {
  if (!key || key === 'index') return
  const list = sources.get(key)
  if (!list) sources.set(key, [rel])
  else if (list.length < 40 && !list.includes(rel)) list.push(rel)
}

// The folder a card is served from: the nearest folder above it with a library
// marker (styles.css, _ds_bundle.js...), else the folder holding components/,
// else the card's own folder. '' (the whole project) is never a root.
function libraryRootOf(card: string, markers: Map<string, Set<string>>): string {
  let dir = dirOf(card)
  while (dir) {
    const here = markers.get(dir)
    if (here && ROOT_MARKERS.some((m) => here.has(m))) return dir
    dir = dirOf(dir)
  }
  const m = /^(.+)\/components\/[^/]+\/[^/]+\/[^/]+$/.exec(card)
  if (m) return m[1]
  return dirOf(card)
}

function countCssVariables(text: string, into: Set<string>): number {
  let n = 0
  for (const m of text.matchAll(/(?:^|[\s;{])(--[A-Za-z0-9_-]+)\s*:/g)) {
    n++
    into.add(m[1])
  }
  return n
}

export async function scanDesignSystem(root: string): Promise<DesignScan> {
  const started = Date.now()
  const cards: DesignCard[] = []
  const markers = new Map<string, Set<string>>() // folder -> marker files in it
  const sources = new Map<string, string[]>()
  const previews = new Map<string, string>()
  const tokens: string[] = []
  const styleFiles: string[] = []
  const componentDirs: { path: string; entries: number }[] = []
  const storybook: string[] = []
  const docs: string[] = []
  const configs: string[] = []
  let entries = 0
  let htmlReads = 0
  let truncated = false // too many entries: the walk stopped early
  let capped = false // too many HTML files or cards: some weren't looked at

  const rootRules = readIgnore(path.join(root, '.gitignore'))
  // `library`: inside a folder /design-sync builds into (only cards and markers count there).
  type Job = { rel: string; chain: Rules[]; library: boolean }
  const queue: Job[] = [{ rel: '', chain: rootRules ? [{ base: '', rules: rootRules }] : [], library: false }]

  const visit = async ({ rel, chain, library }: Job) => {
    let list: fs.Dirent[]
    try {
      list = await fs.promises.readdir(path.join(root, rel), { withFileTypes: true })
    } catch {
      return
    }
    entries += list.length
    if (entries > MAX_ENTRIES) truncated = true
    let own = chain
    if (rel && !library && list.some((e) => e.name === '.gitignore' && e.isFile())) {
      const rules = readIgnore(path.join(root, rel, '.gitignore'))
      if (rules) own = [...chain, { base: rel, rules }]
    }
    const name = baseName(rel)
    if (!library && name.toLowerCase() === 'components' && !rel.includes('.design-sync')) {
      componentDirs.push({ path: rel, entries: list.filter((e) => !e.name.startsWith('.')).length })
    }
    const inDesignSync = rel === '.design-sync' || rel.endsWith('/.design-sync')
    for (const entry of list) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        // Symlinked folders are never followed (they could lead outside the project).
        if (ALWAYS_SKIPPED.has(entry.name) || (library && LIBRARY_SKIPPED.has(entry.name))) continue
        if (entry.name === '.storybook') {
          storybook.push(childRel)
          continue
        }
        if (inDesignSync && (entry.name === '.cache' || entry.name === 'learnings' || entry.name === 'node_modules')) continue
        const isLibrary = library || DESIGN_DIRS.has(entry.name)
        if (!isLibrary && ignored(own, childRel, true)) continue
        queue.push({ rel: childRel, chain: own, library: isLibrary })
        continue
      }
      if (!entry.isFile()) continue
      const lower = entry.name.toLowerCase()
      if (ROOT_MARKERS.includes(entry.name)) {
        if (!markers.has(rel)) markers.set(rel, new Set())
        markers.get(rel)!.add(entry.name)
      }
      if (lower.endsWith('.html') || lower.endsWith('.htm')) {
        if (htmlReads >= MAX_HTML_READS || cards.length >= MAX_CARDS) {
          capped = true
          continue
        }
        if (!library && ignored(own, childRel, false)) continue
        htmlReads++
        try {
          const head = await readHead(path.join(root, rel, entry.name))
          const marker = parseDsCard(head)
          if (!marker) continue
          const stat = await fs.promises.stat(path.join(root, rel, entry.name))
          cards.push({
            path: childRel,
            name: marker.name ?? entry.name.replace(/\.html?$/i, ''),
            group: marker.group,
            ...(marker.viewport ? { viewport: marker.viewport } : {}),
            mtimeMs: stat.mtimeMs
          })
        } catch {
          // Gone or unreadable.
        }
        continue
      }
      if (library) continue
      if (inDesignSync) {
        if (entry.name === 'config.json') configs.push(childRel)
        else if (/^(NOTES|conventions)\.md$/i.test(entry.name)) docs.push(childRel)
        continue
      }
      if (rel.endsWith('.design-sync/previews') && /\.(tsx|jsx)$/i.test(entry.name)) {
        previews.set(entry.name.replace(/\.[^.]+$/, ''), childRel)
        continue
      }
      if (ignored(own, childRel, false)) continue
      if (TOKEN_FILE.test(entry.name) || /(^|\/)tokens\//i.test(childRel)) tokens.push(childRel)
      else if (STYLE_FILE.test(entry.name)) styleFiles.push(childRel)
      if (SOURCE_EXT.test(entry.name)) {
        addSource(sources, stemOf(entry.name), childRel)
        const parent = baseName(rel).toLowerCase()
        if (parent && parent !== 'components' && parent !== 'src') addSource(sources, parent, childRel)
      }
    }
  }

  const running = new Set<Promise<void>>()
  while ((queue.length || running.size) && !truncated) {
    while (queue.length && running.size < READDIR_CONCURRENCY) {
      const job = visit(queue.shift()!).finally(() => running.delete(job))
      running.add(job)
    }
    if (running.size) await Promise.race(running)
  }
  await Promise.all(running)

  // Each card's library.
  const libraries = new Map<string, DesignLibrary>()
  const files: string[] = []
  for (const card of cards) {
    const lib = libraryRootOf(card.path, markers)
    if (!lib) {
      files.push(card.path)
      continue
    }
    if (!libraries.has(lib)) {
      const here = markers.get(lib) ?? new Set<string>()
      const entry: DesignLibrary = { root: lib, cards: 0 }
      if (here.has('_ds_manifest.json')) entry.manifest = `${lib}/_ds_manifest.json`
      if (here.has('_ds_bundle.js')) entry.bundle = true
      if (here.has('styles.css')) entry.styles = `${lib}/styles.css`
      if (here.has('_ds_sync.json')) {
        const stat = await fs.promises.stat(path.join(root, lib, '_ds_sync.json')).catch(() => null)
        if (stat) entry.anchor = { path: `${lib}/_ds_sync.json`, mtimeMs: stat.mtimeMs }
      }
      libraries.set(lib, entry)
    }
    libraries.get(lib)!.cards++
  }

  // /design-sync's config: the shallowest one wins.
  let config: DesignConfig | undefined
  const configPath = configs.sort((a, b) => a.split('/').length - b.split('/').length)[0]
  if (configPath) {
    config = { path: configPath }
    try {
      const json = JSON.parse(await fs.promises.readFile(path.join(root, configPath), 'utf8'))
      if (typeof json?.projectId === 'string' && json.projectId) config.projectId = json.projectId
      if (typeof json?.shape === 'string') config.shape = json.shape
      if (typeof json?.pkg === 'string') config.pkg = json.pkg
    } catch (e) {
      config.error = `Couldn't read it: ${(e as Error).message}`
    }
  }

  // CSS variables in the token and style files (and each library's styles.css).
  const variables = new Set<string>()
  const tokenInfo: DesignLocal['tokens'] = tokens.slice(0, 50).map((p) => ({ path: p }))
  const cssFiles = [
    ...tokenInfo.filter((t) => /\.(css|scss|less)$/i.test(t.path)).map((t) => t.path),
    ...[...libraries.values()].flatMap((l) => (l.styles ? [l.styles] : [])),
    ...styleFiles
  ].slice(0, MAX_CSS_FILES)
  for (const rel of cssFiles) {
    try {
      const full = path.join(root, rel)
      const stat = await fs.promises.stat(full)
      if (stat.size > MAX_CSS_BYTES) continue
      const count = countCssVariables(await fs.promises.readFile(full, 'utf8'), variables)
      const token = tokenInfo.find((t) => t.path === rel)
      if (token) token.cssVariables = count
    } catch {
      // Gone.
    }
  }

  let react = false
  try {
    const pkg = JSON.parse(await fs.promises.readFile(path.join(root, 'package.json'), 'utf8'))
    react = !!(pkg.dependencies?.react || pkg.devDependencies?.react || pkg.peerDependencies?.react)
  } catch {
    // No package.json.
  }

  cards.sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name) || a.path.localeCompare(b.path))
  return {
    local: {
      scannedAt: started,
      truncated: truncated || capped,
      cards,
      libraries: [...libraries.values()].sort((a, b) => b.cards - a.cards),
      ...(config ? { config } : {}),
      docs,
      tokens: tokenInfo,
      cssVariables: variables.size,
      componentDirs: componentDirs.sort((a, b) => a.path.split('/').length - b.path.split('/').length || b.entries - a.entries).slice(0, 8),
      storybook: storybook.slice(0, 8),
      react
    },
    roots: [...libraries.keys()],
    files,
    sources,
    previews
  }
}

// Mark the cards that changed since `lastSync` (ms) and return how many did.
// `uncommitted`: project-relative paths git reports as changed (a path ending
// in "/" is a whole untracked folder).
export async function markChanged(root: string, scan: DesignScan, lastSync: number | undefined, uncommitted: string[] = []): Promise<number | null> {
  for (const card of scan.local.cards) delete card.changes
  if (lastSync === undefined) return null
  const dirty = new Set(uncommitted.filter((p) => !p.endsWith('/')))
  const dirtyDirs = uncommitted.filter((p) => p.endsWith('/'))
  const isDirty = (rel: string) => dirty.has(rel) || dirtyDirs.some((d) => rel.startsWith(d))
  const mtime = async (rel: string) => (await fs.promises.stat(path.join(root, rel)).catch(() => null))?.mtimeMs
  let count = 0
  for (const card of scan.local.cards) {
    const changes: DesignChange[] = []
    if (card.mtimeMs > lastSync) changes.push({ reason: 'preview', path: card.path, at: card.mtimeMs })
    const candidates = [...(scan.sources.get(card.name.toLowerCase()) ?? [])].slice(0, MAX_SOURCES_PER_CARD)
    const authored = scan.previews.get(card.name)
    if (authored) candidates.push(authored)
    for (const rel of candidates) {
      if (isDirty(rel)) {
        changes.push({ reason: 'uncommitted', path: rel })
        continue
      }
      const at = await mtime(rel)
      if (at !== undefined && at > lastSync) changes.push({ reason: 'source', path: rel, at })
    }
    if (changes.length) {
      card.changes = changes
      count++
    }
  }
  return count
}
