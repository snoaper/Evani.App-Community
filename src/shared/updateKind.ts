// What a pending update changes, and so how it can be applied. Pure rules,
// shared by the main process (src/main/updatePending.ts gathers the facts),
// the window and the tests.
//
// The facts:
//   - the running build's manifest and the folder's now (each build file's
//     hash, scripts/buildFingerprint.mjs), so the changed files are known;
//   - the source files each bundle of the running build was made from
//     (out/<bundle>/vibedeck-modules.json, written by electron.vite.config.ts).
//     Without them (a build from before they existed) only the folder a file
//     is in counts.
//
// A change only the window's bundle uses (src/renderer, or shared code only
// the window imports, or code no bundle uses, such as type definitions) is a
// "live" update: Evani.App builds it, checks it, swaps the window's files and
// reloads the window, and nothing else stops (src/main/liveUpdate.ts). Anything
// else needs Restart & update, which pauses work first.

export type ChangeArea =
  | 'window' // the window's bundle (src/renderer, shared code only it uses)
  | 'background' // the main process's bundle (src/main, shared code it uses)
  | 'bridge' // the preload bundle (src/preload): the link between the two
  | 'agents' // the part of the background that runs Claude sessions (also counts as 'background')
  | 'packages' // package.json / package-lock.json: installed packages
  | 'build' // how Evani.App is built (electron.vite.config.ts, tsconfig*.json, index.html)
  | 'shared' // shared code, when which bundle uses it isn't known
  | 'other' // scripts, resources, the bundled MCP server: used outside the bundles
  | 'none' // used by no bundle (e.g. type definitions only)

export interface UpdateKind {
  live: boolean // can be applied without pausing: rebuild and reload the window only
  areas: ChangeArea[] // what changed (no duplicates, in the order above)
  files: number // how many build files changed
  exact: boolean // decided from the bundles' file lists (false: by folder only)
  reason: string // plain words, for tooltips, Settings and the orchestrator's tool
}

export interface BundleFiles {
  main: ReadonlySet<string>
  preload: ReadonlySet<string>
  renderer: ReadonlySet<string>
}

const AREA_ORDER: ChangeArea[] = ['window', 'background', 'bridge', 'agents', 'packages', 'build', 'shared', 'other', 'none']

// Main-process files that own the Claude sessions (the Agent SDK's query(),
// its options, hooks and the session loop). In a later version these may move
// to a separate process that keeps running across updates (docs/no-stop-updates.md);
// for now they're part of the background like any other main file.
const AGENT_RUNTIME = new Set(['src/main/claude.ts', 'src/main/chat.ts', 'src/main/orchestrator.ts', 'src/main/toolGate.ts', 'src/main/accountDirs.ts'])

const LIVE_AREAS = new Set<ChangeArea>(['window', 'none'])

const AREA_WORDS: Record<ChangeArea, string> = {
  window: "Evani.App's window",
  background: "Evani.App's background process",
  bridge: 'the link between the window and the background',
  agents: 'the part that runs Claude sessions',
  packages: 'installed packages',
  build: 'how Evani.App is built',
  shared: 'code shared by the window and the background',
  other: 'scripts and other files',
  none: 'type definitions only'
}

export const LIVE_UPDATE_LABEL = 'Update (no pause needed)'
export const LIVE_UPDATE_TIP = "Only Evani.App's window changed: it is rebuilt, checked and reloaded. Agents and chats keep running."

// Which parts a single changed file touches.
export function areasOf(file: string, bundles: BundleFiles | null): ChangeArea[] {
  const f = file.replace(/\\/g, '/')
  if (f === 'package.json' || f === 'package-lock.json') return ['packages']
  if (f === 'electron.vite.config.ts' || f === 'index.html' || /^tsconfig[^/]*\.json$/.test(f)) return ['build']
  const areas: ChangeArea[] = []
  if (f.startsWith('src/main/') || bundles?.main.has(f)) {
    areas.push('background')
    if (AGENT_RUNTIME.has(f)) areas.push('agents')
  }
  if (f.startsWith('src/preload/') || bundles?.preload.has(f)) areas.push('bridge')
  if (f.startsWith('src/renderer/') || bundles?.renderer.has(f)) areas.push('window')
  if (areas.length) return areas
  if (f.startsWith('src/shared/')) return [bundles ? 'none' : 'shared']
  return ['other']
}

function words(list: string[]): string {
  return list.length <= 1 ? (list[0] ?? '') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`
}

export function describeAreas(areas: ChangeArea[]): string {
  const shown = areas.filter((a) => a !== 'none' || areas.length === 1)
  return words(shown.map((a) => AREA_WORDS[a]))
}

// The files that differ between two manifests ({ file: hash }): changed, added or removed.
export function changedFiles(running: Record<string, string>, current: Record<string, string>): string[] {
  const out: string[] = []
  for (const [file, hash] of Object.entries(current)) if (running[file] !== hash) out.push(file)
  for (const file of Object.keys(running)) if (!(file in current)) out.push(file)
  return out.sort()
}

export function classifyChanges(changed: string[], bundles: BundleFiles | null): UpdateKind {
  const found = new Set<ChangeArea>()
  for (const file of changed) for (const area of areasOf(file, bundles)) found.add(area)
  const areas = AREA_ORDER.filter((a) => found.has(a))
  const live = areas.length > 0 && areas.every((a) => LIVE_AREAS.has(a))
  const n = changed.length
  const files = `${n} file${n === 1 ? '' : 's'}`
  let reason: string
  if (!areas.length) reason = 'No build files changed.'
  else if (live && areas.includes('window')) reason = `Only Evani.App's window changed (${files}), so it updates without pausing any work: the window reloads and agents keep running.`
  else if (live) reason = `The changes (${files}) don't affect how Evani.App runs, so it updates without pausing any work.`
  else reason = `This update changes ${describeAreas(areas)} (${files}), so Evani.App pauses work, restarts and carries on afterwards.`
  return { live, areas, files: n, exact: !!bundles, reason }
}

// When the changed files can't be known (no manifest for the running build).
export function unknownKind(why: string): UpdateKind {
  return { live: false, areas: [], files: 0, exact: false, reason: why }
}

// A window update under way, or how the last one went (src/main/liveUpdate.ts).
export interface LiveUpdateState {
  phase: 'idle' | 'running' | 'done' | 'failed' | 'refused'
  step?: string // plain words, while running
  message?: string // how it went, in plain words
  startedAt?: number
  finishedAt?: number
  report?: string // the error report (failed)
}

export const UNKNOWN_MANIFEST =
  "Evani.App can't tell exactly which files changed since its last full update, so this update uses Restart & update."
