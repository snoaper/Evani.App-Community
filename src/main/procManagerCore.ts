// The process manager's logic (procManager.ts feeds it), with no Electron so the
// tests run it in Node:
//
//   - the "heavy" rules: which programs a project starts are worth showing
//     (emulators, VMs, dev servers, build daemons, video encoders, Docker),
//     decided once, when the process starts (a dev server also once it listens);
//   - the registry: every process each session's job reported (processJobCore's
//     "owner", "proc" and "gone" lines), grouped by project, nested under the
//     heavy process that started it;
//   - the close plan: a process and what it started, only processes in that
//     session's job, deepest first, never a Windows process or the session itself;
//   - the ledger: what was running when Evani.App last saw it, so after a
//     restart anything still running (same id, same start time) shows as "left
//     running from before". Never closed without you;
//   - heavy programs outside the jobs (processJobCore's "xp"/"xs" lines: a test
//     browser that left its job, a script left running, a build started in a
//     project's folder): tied to a project by their parent chain, the project tag
//     in their environment, a project path in their command line, or their
//     working folder (procOutsideCore.ts), each shown once with what it started.
//     What can't be tied to a project is shown under "Other heavy programs",
//     never closed from here.

import path from 'node:path'
import type { ProcItem, ProcJob, ProcKind, ProcProject, ProcView } from '../shared/procs'
import { CallLog, matchJob, normCommand, type ShellCall } from './procAttrCore'
import { isHostedName } from './procFamilyCore'
import type { ScanItem } from './processJobCore'
import {
  BUSY_LOOKS,
  CHAIN_PROOF,
  EMPTY_CONTEXT,
  HEAVY_MEMORY,
  USER_APPS,
  WHY_WORDS,
  attributeOwn,
  attributeTag,
  browserProfile,
  ignoredProgram,
  isAutomationBrowser,
  isBrowser,
  isUsersOwnBrowser,
  programKind,
  programLabel,
  projectOfProgram,
  testBrowserPartLabel,
  type Attribution,
  type OutsideContext,
  type OutsideFacts
} from './procOutsideCore'

// ---- Who's who ----

// Windows' own processes and shared hosts: never shown, never closed.
export const NEVER_CLOSE = new Set([
  'system',
  'idle',
  'smss',
  'csrss',
  'wininit',
  'winlogon',
  'services',
  'lsass',
  'svchost',
  'explorer',
  'dllhost',
  'sihost',
  'runtimebroker',
  'applicationframehost',
  'wmiprvse',
  'fontdrvhost',
  'dwm',
  'ctfmon',
  'taskhostw',
  'searchhost',
  'startmenuexperiencehost',
  'shellexperiencehost',
  'conhost'
])

// The program's name, lower case, without folder or ".exe".
export function baseName(exe: string): string {
  return path.win32.basename(exe || '').replace(/\.exe$/i, '').toLowerCase()
}

export { isAutomationBrowser, isUsersOwnBrowser } from './procOutsideCore'

export const neverClose = (exe: string): boolean => {
  const n = baseName(exe)
  return !n || NEVER_CLOSE.has(n)
}

// A command line's words (double quotes group; good enough for reading flags).
export function words(cmd: string): string[] {
  const out: string[] = []
  const re = /"([^"]*)"|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(cmd))) out.push(m[1] ?? m[2])
  return out
}

const flag = (w: string[], ...names: string[]): string | null => {
  for (let i = 0; i < w.length; i++) {
    for (const n of names) {
      if (w[i] === n && i + 1 < w.length) return w[i + 1]
      if (w[i].startsWith(`${n}=`)) return w[i].slice(n.length + 1)
    }
  }
  return null
}

// ---- The heavy rules ----

export interface ProcFacts {
  name: string // baseName
  exe: string
  cmd: string
  ports: number[]
  // Measured (the helper's look every few seconds), when known:
  mem?: number // private memory, bytes
  busy?: number // looks in a row it kept a core or the disk busy
  cpu?: number // its own CPU at the last look, thousandths of a core
  owned?: boolean // a project's: under a project's session, or tied to a project (its tag, folder or command line)
  ctx?: Pick<OutsideContext, 'places' | 'temps'> // project and temp folders (a test browser's profile)
}

// A polite first step for closing one, before Windows ends it: the program's own stop command.
export interface GracefulStep {
  file: string
  args: string[]
}

export interface HeavyRule {
  id: string
  kind: ProcKind
  match: (p: ProcFacts) => boolean
  needsPort?: boolean // only heavy once it listens on a port (checked a few times after it starts)
  label: (p: ProcFacts) => string
  graceful?: (p: ProcFacts) => GracefulStep | null
}

const RUNTIMES: Record<string, string> = {
  node: 'Node',
  bun: 'Bun',
  deno: 'Deno',
  python: 'Python',
  pythonw: 'Python',
  py: 'Python',
  dotnet: '.NET',
  java: 'Java',
  javaw: 'Java',
  ruby: 'Ruby',
  php: 'PHP'
}

// Dev servers you can tell from the command line (they will listen).
const DEV_SERVERS: [RegExp, string][] = [
  [/\bvite(\.js|\.mjs)?\b/i, 'Vite dev server'],
  [/\bnext(\.js)?\b.*\bdev\b|next[\\/]dist[\\/]server/i, 'Next.js dev server'],
  [/\bnuxt\b/i, 'Nuxt dev server'],
  [/\bastro\b.*\bdev\b/i, 'Astro dev server'],
  [/webpack-dev-server|\bwebpack\b.*\bserve\b/i, 'Webpack dev server'],
  [/\bnodemon\b/i, 'Node server (nodemon)'],
  [/\bexpo\b.*\bstart\b|\bmetro\b|react-native.*\bstart\b/i, 'Metro bundler'],
  [/\bstorybook\b/i, 'Storybook'],
  [/http\.server|\buvicorn\b|\bflask\b.*\brun\b|manage\.py\s+runserver|\bgunicorn\b/i, 'Python server'],
  [/\bparcel\b/i, 'Parcel dev server']
]

const portWords = (ports: number[]) => (ports.length ? ` on port${ports.length > 1 ? 's' : ''} ${ports.slice(0, 3).join(', ')}` : '')

const avdOf = (cmd: string): string | null => {
  const w = words(cmd)
  return flag(w, '-avd', '--avd') ?? w.find((x) => /^@[\w.-]+$/.test(x))?.slice(1) ?? null
}

// A project's own script counts at a lower bar: 300 MB, or half a core at one look (a single-threaded
// Node or Python script never fills a whole core, and a bench's workers sit just under 500 MB each).
export const OWNED_MEMORY = 300 * 1024 * 1024
export const OWNED_CPU = 500

// E.Mesh's own programs (TOOL-47): "python -m emesh.…", a script in its emesh package, or anything run from an EVANI.Mesh
// folder or E.Mesh's own default folder (%LOCALAPPDATA%/E.Mesh, src/shared/emeshService.ts EMESH_DEFAULT_SUBDIR).
export const EMESH_CMD_RE = /(?:^|[\s"'])-m\s+emesh(?:\.|\s|$)|[\\/]emesh[\\/](?:launcher|server|code_job|jobs|tab_bridge|rig|engines|blender|codegen)\b|[\\/]evani[ ._-]?mesh[\\/]|[\\/]AppData[\\/]Local[\\/]E\.Mesh[\\/]/i

// Extendable: add a rule here (tests/procManager.test.mjs checks the examples).
export const HEAVY_RULES: HeavyRule[] = [
  {
    id: 'qemu',
    kind: 'emulator',
    match: (p) => /^qemu-system/.test(p.name),
    label: (p) => {
      const avd = avdOf(p.cmd)
      return `Emulator engine (QEMU${avd ? `, ${avd}` : ''})`
    }
  },
  {
    id: 'android-emulator',
    kind: 'emulator',
    match: (p) => /^emulator(\d+)?([-_].*)?$/.test(p.name),
    label: (p) => {
      const avd = avdOf(p.cmd)
      return `Android emulator${avd ? ` (${avd})` : ''}`
    },
    // adb -s emulator-<port> emu kill, with the SDK's own adb (only when the port is known).
    graceful: (p) => {
      const port = flag(words(p.cmd), '-port', '--port')
      const dir = path.win32.dirname(p.exe)
      if (!port || !/^\d{2,5}$/.test(port) || path.win32.basename(dir).toLowerCase() !== 'emulator') return null
      return { file: path.win32.join(path.win32.dirname(dir), 'platform-tools', 'adb.exe'), args: ['-s', `emulator-${port}`, 'emu', 'kill'] }
    }
  },
  { id: 'adb-server', kind: 'tool', match: (p) => p.name === 'adb' && /fork-server/.test(p.cmd), label: () => 'Android bridge (adb server)' },
  { id: 'gradle-daemon', kind: 'build', match: (p) => /^javaw?$/.test(p.name) && /GradleDaemon/.test(p.cmd), label: () => 'Gradle build daemon' },
  { id: 'kotlin-daemon', kind: 'build', match: (p) => /^javaw?$/.test(p.name) && /KotlinCompileDaemon/.test(p.cmd), label: () => 'Kotlin compile daemon' },
  { id: 'gradle', kind: 'build', match: (p) => /^javaw?$/.test(p.name) && /gradle/i.test(p.cmd), label: () => 'Gradle build (Java)' },
  // A browser a script drives (Playwright, Puppeteer, a headless run): heavy however small its main process.
  {
    id: 'automation-browser',
    kind: 'browser',
    match: (p) => isBrowser(p.name) && !/--type=/.test(p.cmd) && isAutomationBrowser(p.cmd, p.ctx),
    label: (p) => programLabel(p, p.ctx)
  },
  {
    id: 'automation-browser-helper',
    kind: 'browser',
    match: (p) => isBrowser(p.name) && /--type=/.test(p.cmd) && isAutomationBrowser(p.cmd, p.ctx),
    label: (p) => programLabel(p, p.ctx)
  },
  // E.Mesh (the Evani Bible's TOOL-47): its server, 3D worker, launcher and setup, and the Blender it drives, named as E.Mesh by
  // their own command lines, wherever they were started from (its tab, its emesh.cmd, after an Evani.App restart).
  {
    id: 'emesh',
    kind: 'server',
    match: (p) => (p.name in RUNTIMES || p.name === 'blender') && EMESH_CMD_RE.test(p.cmd),
    label: (p) => `E.Mesh ${/setup[\\/]setup\.py|setup[\\/]hwcheck\.py|\bctl\s+install\b|launcher\.py\s+install\b/i.test(p.cmd) ? 'install' : p.name === 'blender' ? 'rigging (Blender)' : 'server'}${portWords(p.ports)}`
  },
  {
    id: 'dev-server',
    kind: 'server',
    match: (p) => p.name in RUNTIMES && DEV_SERVERS.some(([re]) => re.test(p.cmd)),
    label: (p) => `${DEV_SERVERS.find(([re]) => re.test(p.cmd))![1]}${portWords(p.ports)}`
  },
  {
    id: 'listening-runtime',
    kind: 'server',
    needsPort: true,
    match: (p) => p.name in RUNTIMES,
    label: (p) => `${RUNTIMES[p.name]} server${portWords(p.ports)}`
  },
  { id: 'ffmpeg', kind: 'media', match: (p) => p.name === 'ffmpeg', label: () => 'Video encoding (ffmpeg)' },
  {
    id: 'docker',
    kind: 'container',
    match: (p) => /^(docker|docker-compose|com\.docker\.cli)$/.test(p.name),
    label: (p) => {
      const w = words(p.cmd).slice(1)
      const name = flag(w, '--name')
      const sub = w.filter((x) => !x.startsWith('-')).slice(0, 2).join(' ')
      return `Docker${sub ? `: ${sub}` : ''}${name ? ` (${name})` : ''}`
    },
    // Containers live in Docker's own VM, outside the job: stop the one this command started, by name.
    graceful: (p) => {
      const w = words(p.cmd).slice(1)
      const sub = w.find((x) => !x.startsWith('-'))
      const name = flag(w, '--name')
      if (sub === 'run' && name && /^[\w.-]+$/.test(name)) return { file: p.exe, args: ['stop', name] }
      if (sub === 'compose' && w.includes('up')) {
        const file = flag(w, '-f', '--file')
        const project = flag(w, '-p', '--project-name')
        if (file) return { file: p.exe, args: ['compose', '-f', file, 'stop'] }
        if (project && /^[\w.-]+$/.test(project)) return { file: p.exe, args: ['compose', '-p', project, 'stop'] }
      }
      return null
    }
  },
  {
    id: 'virtualbox',
    kind: 'vm',
    match: (p) => /^(vboxheadless|virtualboxvm|virtualbox)$/.test(p.name),
    label: (p) => {
      const vm = flag(words(p.cmd), '--startvm', '-startvm')
      return `VirtualBox VM${vm ? ` (${vm})` : ''}`
    },
    graceful: (p) => {
      const vm = flag(words(p.cmd), '--startvm', '-startvm')
      return vm ? { file: path.win32.join(path.win32.dirname(p.exe), 'VBoxManage.exe'), args: ['controlvm', vm, 'acpipowerbutton'] } : null
    }
  },
  { id: 'vmware', kind: 'vm', match: (p) => /^(vmware|vmware-vmx|vmplayer|vmrun)/.test(p.name), label: () => 'VMware virtual machine' },
  // Last: anything big or busy (a large Node script, Git chewing the disk, a Java program).
  {
    id: 'big',
    kind: 'tool',
    match: (p) =>
      p.name !== 'claude' &&
      !isHostedName(p.name) &&
      ((p.mem ?? 0) >= HEAVY_MEMORY || (p.busy ?? 0) >= BUSY_LOOKS || (!!p.owned && ((p.mem ?? 0) >= OWNED_MEMORY || (p.cpu ?? 0) >= OWNED_CPU))),
    label: (p) => programLabel(p, p.ctx)
  }
]

// The kind a rule gives, or (for "big") the program's own kind.
const kindOf = (rule: HeavyRule, name: string): ProcKind => (rule.id === 'big' ? programKind(name) : rule.kind)

export interface Verdict {
  rule: HeavyRule | null // heavy now
  waitForPort: boolean // not heavy yet; heavy if it listens soon
}

// Small idle tool helpers a chat session loads (an MCP bridge such as the Blender link, "Blender link (chat tool)"): a
// Python or Node program that sits and waits for its chat. Never heavy, never "a server", whatever port it touches.
const CHAT_TOOL_HELPERS: [RegExp, string][] = [[/blender[-_]mcp/i, 'Blender link (chat tool)']]
export const chatToolLabel = (p: Pick<ProcFacts, 'name' | 'cmd'>): string | null =>
  p.name in RUNTIMES ? (CHAT_TOOL_HELPERS.find(([re]) => re.test(p.cmd))?.[1] ?? null) : null

export function classify(p: ProcFacts, rules: HeavyRule[] = HEAVY_RULES): Verdict {
  if (!p.name || NEVER_CLOSE.has(p.name) || chatToolLabel(p)) return { rule: null, waitForPort: false }
  let waitForPort = false
  for (const r of rules) {
    if (!r.match(p)) continue
    if (r.needsPort && !p.ports.length) {
      waitForPort = true
      continue
    }
    return { rule: r, waitForPort: false }
  }
  return { rule: null, waitForPort }
}

// After it starts, when to look whether a runtime listens (bounded: three looks, then never again).
// A port counts only when it is listening at two looks in a row (a brief start-up listener is not a server); the
// fourth look gives a slow starter one more pair. A runtime labelled a server is looked at again every SERVER_RECHECK_MS
// so the label goes when the listener does.
export const PORT_CHECKS_MS = [700, 4000, 15_000, 30_000]
export const SERVER_RECHECK_MS = 30_000

// Windows' start time (100 ns ticks since 1601) as ms since 1970.
export function fileTimeToMs(created: string): number {
  if (!/^\d{1,20}$/.test(created)) return 0
  return Number(BigInt(created) / 10_000n - 11_644_473_600_000n)
}

// The command line, shortened for a glance (the program's name, not its folder).
export function shortCommand(exe: string, cmd: string, max = 160): string {
  const w = words(cmd)
  const rest = w.length ? cmd.slice(cmd.indexOf(w[0]) + w[0].length).replace(/^"/, '').trim() : ''
  const text = `${path.win32.basename(exe || w[0] || '')} ${rest}`.trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

// ---- The registry ----

export interface ProcInfo {
  session: number
  pid: number
  parent: number
  created: string
  exe: string
  cmd: string
}

interface Tracked extends ProcInfo {
  name: string
  ports: number[]
  rule: HeavyRule | null
  waitForPort: boolean
  closing: boolean
  stats?: ScanItem // its size at the last look (with what it started)
}

// A heavy program outside the jobs (or one in the chain above it), as the last look saw it.
interface Outside extends OutsideFacts {
  name: string
  stats: ScanItem | null
  rule: HeavyRule | null // heavy (stays heavy while it runs)
}

export interface LedgerEntry {
  project: string
  pid: number
  created: string
  exe: string
  label: string
  kind: ProcKind
  cmd?: string
  agent?: string // the job that started it ('orchestrator' or a worker's id), when known
  agentSure?: boolean
}

// The job's name and state for a project's agent ('orchestrator' or a worker's id): procManager.ts reads Threads.
export type JobNamer = (project: string, agent: string) => Omit<ProcJob, 'sure'> | null

const DEFAULT_NAMER = (_project: string, agent: string): Omit<ProcJob, 'sure'> => ({ agentId: agent, key: agent, title: agent === 'orchestrator' ? 'Orchestrator' : 'A worker', running: false })

const bigOf = (created: string): bigint => (/^\d{1,20}$/.test(created) ? BigInt(created) : 0n)
const byCreated = (a: { created: string }, b: { created: string }): number => (bigOf(a.created) < bigOf(b.created) ? -1 : bigOf(a.created) > bigOf(b.created) ? 1 : 0)

// The sizes of a group's processes added up, as one look (sizeOf reads it); its other processes count as helpers.
function sumStats(list: (ScanItem | null | undefined)[]): ScanItem | null {
  const have = list.filter((x): x is ScanItem => !!x)
  if (!have.length) return null
  const sum = (k: 'mem' | 'cpu' | 'disk' | 'kidsMem' | 'kidsCpu' | 'kids') => have.reduce((n, x) => n + (Number(x[k]) || 0), 0)
  return { ...have[0], mem: sum('mem'), cpu: sum('cpu'), disk: sum('disk'), kidsMem: sum('kidsMem'), kidsCpu: sum('kidsCpu'), kids: sum('kids') + list.length - 1 }
}

export type KillPlan =
  // outside: what it started that left the job (a test browser's pages), closed after it.
  | { kind: 'job'; session: number; label: string; targets: { pid: number; created: string }[]; graceful: GracefulStep[]; outside?: { pid: number; created: string }[] }
  | { kind: 'orphan'; label: string; pid: number; created: string }
  // A program outside the jobs that Evani.App tied to this project: it and everything it started.
  | { kind: 'outside'; label: string; roots: { pid: number; created: string }[]; helpers: number; memory: number }
  | { kind: 'refused'; reason: string }

// What planKill says about an item that is not in the list any more.
export const ENDED_REASON = 'That process has already ended.'

const idOf = (p: { pid: number; created: string }) => `${p.pid}:${p.created}`

export class ProcRegistry {
  private sessions = new Map<number, string | null>()
  private procs = new Map<number, Tracked>()
  // The test browsers running now, by their own profile folder (automationMains): what ties a browser's parts together.
  private profMains = new Map<string, Outside | Tracked>()
  private lastSeen = new Map<number, number[]>() // pid -> ports seen at its previous look
  private orphans = new Map<string, LedgerEntry>()
  private closingOrphans = new Set<string>()
  private outside = new Map<number, Outside>()
  private closingOutside = new Set<string>()
  private ctx: OutsideContext = EMPTY_CONTEXT
  private rules: HeavyRule[]
  private calls = new CallLog()
  private namer: JobNamer = DEFAULT_NAMER

  constructor(rules: HeavyRule[] = HEAVY_RULES) {
    this.rules = rules
  }

  // A session's project (from its environment; null: not a project's, so never shown or closed).
  owner(session: number, project: string | null): void {
    this.sessions.set(session, project)
  }

  projectOf(session: number): string | null {
    return this.sessions.get(session) ?? null
  }

  // ---- Which job started it (procAttrCore.ts) ----

  // A Bash or PowerShell step a project's thread (or orchestrator) started.
  noteCall(call: ShellCall): void {
    this.calls.add(call)
  }

  // That step returned with a background task id.
  noteTask(project: string, toolUseId: string, taskId: string): void {
    this.calls.setTask(project, toolUseId, taskId)
  }

  setJobNamer(namer: JobNamer): void {
    this.namer = namer
  }

  // The command lines above a process (nearest first), through the jobs and the outside look, up to the session.
  private chainOf(parent: number, created: string): string[] {
    const out: string[] = []
    const seen = new Set<number>()
    let pid = parent
    let below = bigOf(created)
    for (let i = 0; i < 32 && pid > 0 && !seen.has(pid); i++) {
      seen.add(pid)
      const t = this.procs.get(pid)
      const o = this.outside.get(pid)
      const x = t && bigOf(t.created) <= below ? t : o && bigOf(o.created) <= below ? o : null
      if (!x || x.name === 'claude' || isHostedName(x.name) || (t === x && t.pid === t.session)) break
      out.push(x.cmd)
      below = bigOf(x.created)
      pid = x.parent
    }
    return out
  }

  // The job that started it: the one the ledger remembered, or the steps its project ran (procAttrCore.ts).
  private jobFor(project: string | null, p: { parent: number; created: string; cmd: string }, known?: { agent?: string; agentSure?: boolean }): ProcJob | undefined {
    if (!project) return undefined
    const m = known?.agent ? { agent: known.agent, sure: !!known.agentSure } : matchJob({ own: p.cmd, chain: this.chainOf(p.parent, p.created), startedAt: fileTimeToMs(p.created) }, this.calls.calls(project))
    if (!m) return undefined
    return { ...(this.namer(project, m.agent) ?? DEFAULT_NAMER(project, m.agent)), sure: m.sure }
  }

  // The same, for a process found on the whole-PC list (pausing jobs, jobFreeze.ts): `chain` is the command lines above it.
  jobOfCommand(project: string, own: string, chain: string[], startedAt: number): ProcJob | undefined {
    const m = matchJob({ own, chain, startedAt }, this.calls.calls(project))
    return m ? { ...(this.namer(project, m.agent) ?? DEFAULT_NAMER(project, m.agent)), sure: m.sure } : undefined
  }

  private jobField(project: string | null, p: { parent: number; created: string; cmd: string }, known?: { agent?: string; agentSure?: boolean }): { job?: ProcJob } {
    const job = this.jobFor(project, p, known)
    return job ? { job } : {}
  }

  // A process joined a session's job. Returns whether it should be looked at for a port.
  add(info: ProcInfo): { heavy: boolean; waitForPort: boolean } {
    const name = baseName(info.exe || words(info.cmd)[0] || '')
    const v = classify({ name, exe: info.exe, cmd: info.cmd, ports: [], ctx: this.ctx }, this.rules)
    this.procs.set(info.pid, { ...info, name, ports: [], rule: v.rule, waitForPort: v.waitForPort, closing: false })
    // It was seen from outside before it joined (or before the job heard of it): the job's word wins.
    this.outside.delete(info.pid)
    return { heavy: !!v.rule, waitForPort: v.waitForPort }
  }

  // It exited. `created` (when known) makes sure it's the same process.
  gone(pid: number, created?: string): boolean {
    const p = this.procs.get(pid)
    if (p && (!created || p.created === created)) {
      this.procs.delete(pid)
      this.lastSeen.delete(pid)
      return true
    }
    for (const [k, o] of this.orphans) {
      if (o.pid === pid && (!created || o.created === created)) {
        this.orphans.delete(k)
        return true
      }
    }
    return false
  }

  // The ports it listens on (netstat): a runtime that listens becomes a server.
  setPorts(pid: number, ports: number[]): boolean {
    const p = this.procs.get(pid)
    if (!p) return false
    const before = `${p.rule?.id}|${p.ports.join(',')}`
    p.ports = [...new Set(ports)].sort((a, b) => a - b)
    if (p.waitForPort || p.rule?.needsPort || p.rule?.id === 'dev-server') {
      const v = classify({ ...this.factsOf(p), ports: p.ports }, this.rules)
      if (v.rule || p.rule?.id !== 'big') p.rule = v.rule
      if (v.rule) p.waitForPort = false
    }
    return before !== `${p.rule?.id}|${p.ports.join(',')}`
  }

  // One look at the listening ports: only ports seen at this look AND the one before count. Returns whether anything changed.
  lookPorts(pid: number, seen: number[]): boolean {
    const p = this.procs.get(pid)
    if (!p) return false
    const last = this.lastSeen.get(pid) ?? []
    this.lastSeen.set(pid, [...new Set(seen)])
    return this.setPorts(pid, seen.filter((x) => last.includes(x)))
  }

  // Whether a runtime still wears a "server" label (so it is looked at again until the listener goes).
  isListeningServer(pid: number): boolean {
    return this.procs.get(pid)?.rule?.id === 'listening-runtime'
  }

  // Stop looking for its port (its looks are over).
  settle(pid: number): void {
    const p = this.procs.get(pid)
    if (p) p.waitForPort = false
  }

  waitingForPort(): number[] {
    return [...this.procs.values()].filter((p) => p.waitForPort || p.rule?.needsPort || p.rule?.id === 'dev-server').map((p) => p.pid)
  }

  has(pid: number): boolean {
    return this.procs.has(pid)
  }

  // Its parent, when that's a tracked process of the same session that started before it.
  private parentOf(p: Tracked): Tracked | null {
    const up = this.procs.get(p.parent)
    if (!up || up === p || up.session !== p.session || BigInt(up.created) > BigInt(p.created)) return null
    return up
  }

  // Everything it started (tracked, same session, each after its parent), nearest first.
  private descendants(root: Tracked): Tracked[] {
    const kids = new Map<number, Tracked[]>()
    for (const p of this.procs.values()) {
      const up = this.parentOf(p)
      if (!up) continue
      const list = kids.get(up.pid) ?? []
      list.push(p)
      kids.set(up.pid, list)
    }
    const out: Tracked[] = []
    const seen = new Set<number>([root.pid])
    const queue = [root]
    while (queue.length) {
      const cur = queue.shift()!
      for (const k of kids.get(cur.pid) ?? []) {
        if (seen.has(k.pid)) continue
        seen.add(k.pid)
        out.push(k)
        queue.push(k)
      }
    }
    return out
  }

  // A heavy process shown on its own: no heavy process (of its session) above it.
  private isItemRoot(p: Tracked): boolean {
    if (!p.rule || p.pid === p.session || !this.projectOf(p.session)) return false
    const seen = new Set<number>()
    let up = this.parentOf(p)
    while (up && !seen.has(up.pid)) {
      seen.add(up.pid)
      if (up.rule && up.pid !== up.session) return false
      up = this.parentOf(up)
    }
    return true
  }

  private factsOf(p: { name: string; exe: string; cmd: string; stats?: ScanItem | null }): ProcFacts {
    return { name: p.name, exe: p.exe, cmd: p.cmd, ports: [], mem: p.stats?.mem, busy: p.stats?.busy, cpu: p.stats?.cpu, ctx: this.ctx }
  }

  // Memory, CPU (% of the PC) and disk of it and what it started, rounded so small wobbles don't redraw the list.
  private sizeOf(stats: ScanItem | null | undefined): Pick<ProcItem, 'memory' | 'cpu' | 'disk'> {
    if (!stats) return {}
    const mem = stats.mem + (stats.kidsMem ?? 0)
    const cpu = (stats.cpu + (stats.kidsCpu ?? 0)) / (10 * Math.max(1, this.ctx.cores))
    return {
      memory: Math.round(mem / (10 * 1024 * 1024)) * 10 * 1024 * 1024,
      cpu: Math.round(cpu),
      ...(stats.disk >= 1024 * 1024 ? { disk: Math.round(stats.disk / (1024 * 1024)) * 1024 * 1024 } : {})
    }
  }

  private itemOf(p: Tracked, members: Tracked[] = []): ProcItem {
    const facts = { ...this.factsOf(p), ports: p.ports }
    const helpers = [...this.descendants(p), ...members.flatMap((m) => [m, ...this.descendants(m)])]
    const stats = members.length ? sumStats([p.stats, ...members.map((m) => m.stats)]) : p.stats
    return {
      id: idOf(p),
      pid: p.pid,
      name: path.win32.basename(p.exe) || p.name,
      label: p.rule!.label(facts),
      kind: kindOf(p.rule!, p.name),
      detail: shortCommand(p.exe, p.cmd),
      ...(p.cmd ? { command: p.cmd } : {}),
      ...this.jobField(this.projectOf(p.session), p),
      startedAt: fileTimeToMs(p.created),
      helpers: Math.max(helpers.length, stats?.kids ?? 0),
      ports: [...new Set([...p.ports, ...helpers.flatMap((h) => h.ports)])].sort((a, b) => a - b),
      ...this.sizeOf(stats),
      ...(p.closing || helpers.some((h) => h.closing) ? { closing: true } : {})
    }
  }

  // ---- Outside the jobs ----

  // Project folders, temp folders, Evani.App's own program, the PC's cores.
  setContext(ctx: Partial<OutsideContext>): void {
    this.ctx = { ...this.ctx, ...ctx }
  }

  // "xp": a heavy program outside the jobs (or one in the chain above it), once.
  outsideFacts(x: OutsideFacts): void {
    if (this.procs.get(x.pid)?.created === x.created) return
    this.outside.set(x.pid, { ...x, name: baseName(x.exe || words(x.cmd)[0] || ''), stats: null, rule: null })
  }

  // "xs": the latest look. Sizes for job processes (a big one becomes heavy); outside
  // ones not in it any more have ended (or aren't heavy now): gone from the list.
  scan(items: ScanItem[]): void {
    const seen = new Set<number>()
    for (const it of items) {
      const t = this.procs.get(it.pid)
      if (t && t.created === it.created) {
        t.stats = it
        if (!t.rule && t.pid !== t.session) {
          const v = classify({ ...this.factsOf(t), owned: !!this.projectOf(t.session) }, this.rules)
          if (v.rule) t.rule = v.rule
        }
        continue
      }
      const o = this.outside.get(it.pid)
      if (!o || o.created !== it.created) continue
      seen.add(it.pid)
      o.stats = it
    }
    for (const pid of [...this.outside.keys()]) if (!seen.has(pid)) this.outside.delete(pid)
    // Heavy by the rules, or (a project's, by its parent chain, tag, folder or command line) by its size now.
    this.profMains = this.automationMains()
    const memo = new Map<number, Attribution>()
    for (const o of this.outside.values()) {
      if (o.rule || !o.stats) continue
      const a = this.attribution(o, memo)
      o.rule = classify({ ...this.factsOf(o), owned: !!a.project }, this.rules).rule
    }
    // A test browser's pages and helpers carry only its profile folder, not its test flags (only its main process has
    // --headless): one that shares a running test browser's profile is a part of that browser, wherever its folder is.
    this.profMains = this.automationMains()
    const part = this.rules.find((r) => r.id === 'automation-browser-helper')
    if (part && this.profMains.size)
      for (const o of this.outside.values()) {
        if (o.rule || !o.stats) continue
        const main = this.profMains.get(browserProfile(o.name, o.cmd))
        if (main && main !== o) o.rule = part
      }
  }

  // ---- One test browser, one row ----

  // The test browsers seen now (their main processes), by profile folder; the oldest when two share one.
  private automationMains(): Map<string, Outside | Tracked> {
    const m = new Map<string, Outside | Tracked>()
    const add = (p: Outside | Tracked) => {
      if (p.rule?.id !== 'automation-browser') return
      const prof = browserProfile(p.name, p.cmd)
      if (!prof) return
      const cur = m.get(prof)
      if (!cur || bigOf(p.created) < bigOf(cur.created)) m.set(prof, p)
    }
    for (const p of this.procs.values()) add(p)
    for (const o of this.outside.values()) add(o)
    return m
  }

  // The profile folder that makes a process part of one test browser ('' when it isn't one): a test browser process
  // itself, or any browser process sharing a running test browser's profile. Never your own browser: its profile has
  // no test browser's main process.
  private testBrowserKey(p: Outside | Tracked): string {
    if (!isBrowser(p.name)) return ''
    const prof = browserProfile(p.name, p.cmd)
    if (!prof) return ''
    if (p.rule?.id === 'automation-browser' || p.rule?.id === 'automation-browser-helper' || this.profMains.has(prof)) return prof
    return ''
  }

  // Job items that are parts of one test browser (pages its ended main left in the job): the oldest leads, the rest
  // are its members. Keyed by the lead's pid; `member` holds every member's pid.
  private jobBrowserGroups(): { members: Map<number, Tracked[]>; member: Set<number> } {
    const members = new Map<number, Tracked[]>()
    const member = new Set<number>()
    const lead = new Map<string, Tracked>()
    const items = [...this.procs.values()].filter((p) => this.isItemRoot(p)).sort(byCreated)
    for (const p of items) {
      const prof = this.testBrowserKey(p)
      if (!prof) continue
      const key = `${this.projectOf(p.session)}\u0000${prof}`
      const l = lead.get(key)
      if (!l) {
        lead.set(key, p)
        continue
      }
      members.set(l.pid, [...(members.get(l.pid) ?? []), p])
      member.add(p.pid)
    }
    return { members, member }
  }

  private ignored(o: Outside): boolean {
    return ignoredProgram(o.name, o.exe, this.ctx)
  }

  // Whose it is: proof from its parent chain first (a project's session, or a parent tied to a project by its session or
  // its tag), then the project tag in its own environment, then the folder its program file is in (a test built in a
  // project's own target folder is that project's), then a parent's own guess, then a project path in its command line,
  // its working folder. Your own browser and apps (and what they run) are never a project's.
  // 2026-12-11: Satoshi's Deep's test program (its shell gone, so no session above it) took Evani.Dev from a shared tool
  // above it (Evani.Dev's xtask runner); a parent's guess no longer outranks the program's own file.
  private attribution(o: Outside, memo: Map<number, Attribution>, depth = 0): Attribution {
    const known = memo.get(o.pid)
    if (known) return known
    memo.set(o.pid, { project: null, why: 'unknown' }) // a loop in the chain ends here
    let a: Attribution | null = null
    // A browser whose command line Windows won't show: only its parent chain can say whose it is.
    const hidden = isBrowser(o.name) && !o.cmd.trim()
    // A part of a running test browser (by its profile folder): never yours, and whose its browser is.
    const main = this.profMains.get(browserProfile(o.name, o.cmd))
    const partOf = main && main !== o ? main : null // also pages an earlier main of the same profile left behind
    if (USER_APPS.has(o.name) || (!hidden && !partOf && isUsersOwnBrowser(o.name, o.cmd, this.ctx))) a = { project: null, why: 'yours' }
    if (!a) {
      const t = this.procs.get(o.parent)
      if (t && BigInt(t.created) <= BigInt(o.created)) {
        const project = this.projectOf(t.session)
        if (project) a = { project, why: 'session' }
      }
    }
    let guess: Attribution | null = null // a parent's attribution that is only a guess (its file, command line or folder)
    if (!a && depth < 32) {
      const q = this.outside.get(o.parent)
      if (q && q !== o && BigInt(q.created) <= BigInt(o.created)) {
        const qa = this.attribution(q, memo, depth + 1)
        if (CHAIN_PROOF.has(qa.why) && (qa.project || qa.why === 'yours')) a = qa
        else if (qa.project) guess = qa
      }
    }
    if (!a) a = attributeTag(o, this.ctx)
    if (!a && !hidden) {
      const byExe = projectOfProgram(o.exe, this.ctx.places)
      if (byExe) a = { project: byExe, why: 'program file' }
    }
    if (!a && guess) a = guess
    if (!a && partOf && depth < 32) {
      if (this.procs.get(partOf.pid) === partOf) {
        const project = this.projectOf((partOf as Tracked).session)
        if (project) a = { project, why: 'session' }
      } else {
        const ma = this.attribution(partOf as Outside, memo, depth + 1)
        if (ma.project) a = ma
      }
    }
    if (!a && hidden) a = { project: null, why: 'hidden' }
    a ??= attributeOwn(o, this.ctx)
    memo.set(o.pid, a)
    return a
  }

  // The top of its group: up while the parent is outside too, belongs to the same
  // project (or to nobody), and is heavy or the same program (a browser's main
  // process above its pages).
  private outsideRoot(o: Outside, attr: (x: Outside) => Attribution): Outside {
    let cur = o
    for (let i = 0; i < 32; i++) {
      const q = this.outside.get(cur.parent)
      if (!q || q === cur || BigInt(q.created) > BigInt(cur.created) || this.ignored(q)) break
      const a = attr(q)
      const b = attr(cur)
      if (a.project !== b.project || (a.why === 'yours') !== (b.why === 'yours')) break
      if (!q.rule && q.name !== cur.name) break
      cur = q
    }
    return cur
  }

  // The job item a process in a job belongs to (itself or the heavy one above it).
  private jobItemOf(t: Tracked): Tracked | null {
    const seen = new Set<number>()
    let cur: Tracked | null = t
    while (cur && !seen.has(cur.pid)) {
      seen.add(cur.pid)
      if (this.isItemRoot(cur)) return cur
      cur = this.parentOf(cur)
    }
    return null
  }

  // Each heavy program outside the jobs, grouped: shown on its own, or folded into
  // the job item that started it (a test browser's pages under its browser).
  private outsideGroups(): { roots: { root: Outside; a: Attribution }[]; folded: Map<number, Outside[]>; members: Map<number, Outside[]> } {
    this.profMains = this.automationMains()
    const memo = new Map<number, Attribution>()
    const attr = (x: Outside) => this.attribution(x, memo)
    const roots = new Map<number, { root: Outside; a: Attribution }>()
    const folded = new Map<number, Outside[]>()
    const done = new Set<number>()
    for (const o of this.outside.values()) {
      if (!o.rule || this.ignored(o)) continue
      const root = this.outsideRoot(o, attr)
      if (done.has(root.pid)) continue
      done.add(root.pid)
      const a = attr(root)
      const t = this.procs.get(root.parent)
      const item = t && BigInt(t.created) <= BigInt(root.created) && a.project && this.projectOf(t.session) === a.project ? this.jobItemOf(t) : null
      if (item) {
        const list = folded.get(item.pid) ?? []
        list.push(root)
        folded.set(item.pid, list)
      } else roots.set(root.pid, { root, a })
    }
    // One test browser, one row (owner, 2026-11-10: "11 of 3" was one browser's parts and the pages a closed one left
    // behind, each counted as a heavy job): groups that are parts of one test browser (the same profile folder, the same
    // project) join the job item that holds that browser, else the oldest of them. Your own browser is never joined.
    const members = new Map<number, Outside[]>()
    const keyOf = (project: string | null, prof: string) => `${project ?? ''}\u0000${prof}`
    const jobGroups = this.jobBrowserGroups()
    const into = new Map<string, number>() // project + profile -> the job item that already holds that browser
    for (const p of [...this.procs.values()].sort(byCreated)) {
      if (!this.isItemRoot(p) || jobGroups.member.has(p.pid)) continue
      const prof = this.testBrowserKey(p)
      const k = keyOf(this.projectOf(p.session), prof)
      if (prof && !into.has(k)) into.set(k, p.pid)
    }
    for (const [item, list] of folded)
      for (const o of list) {
        const prof = this.testBrowserKey(o)
        const k = keyOf(attr(o).project, prof)
        if (prof && !into.has(k) && !jobGroups.member.has(item)) into.set(k, item)
      }
    const lead = new Map<string, number>()
    // The browser's main process leads its row when it still runs; else the oldest part.
    const mainFirst = (x: Outside) => (x.rule?.id === 'automation-browser' ? 0 : 1)
    for (const { root, a } of [...roots.values()].sort((x, y) => mainFirst(x.root) - mainFirst(y.root) || byCreated(x.root, y.root))) {
      if (a.why === 'yours') continue
      const prof = this.testBrowserKey(root)
      if (!prof) continue
      const k = keyOf(a.project, prof)
      const item = into.get(k)
      if (item !== undefined) {
        roots.delete(root.pid)
        folded.set(item, [...(folded.get(item) ?? []), root])
        continue
      }
      const l = lead.get(k)
      if (l === undefined) {
        lead.set(k, root.pid)
        continue
      }
      roots.delete(root.pid)
      members.set(l, [...(members.get(l) ?? []), root])
    }
    return { roots: [...roots.values()], folded, members }
  }

  private outsideItem(o: Outside, a: Attribution, members: Outside[] = []): ProcItem {
    const facts = this.factsOf(o)
    const stats = members.length ? sumStats([o.stats, ...members.map((m) => m.stats)]) : o.stats
    const part = o.rule?.id === 'automation-browser-helper' && !isAutomationBrowser(o.cmd, this.ctx)
    const job = this.jobFor(a.project, o)
    // Only its folder or command line ties it to the project, and no job's step matches it.
    const startedOutside = !!a.project && !job && (a.why === 'command line' || a.why === 'folder' || a.why === 'program file')
    return {
      id: idOf(o),
      pid: o.pid,
      name: path.win32.basename(o.exe) || o.name,
      label: part ? testBrowserPartLabel(o.name, o.cmd) : o.rule ? o.rule.label(facts) : programLabel(facts, this.ctx),
      kind: o.rule ? kindOf(o.rule, o.name) : programKind(o.name),
      detail: o.cmd ? shortCommand(o.exe, o.cmd) : path.win32.basename(o.exe) || o.name,
      ...(o.cmd ? { command: o.cmd } : {}),
      ...(job ? { job } : {}),
      ...(startedOutside ? { startedOutside: true } : {}),
      startedAt: fileTimeToMs(o.created),
      helpers: stats?.kids ?? 0,
      ports: [],
      ...this.sizeOf(stats),
      why: WHY_WORDS[a.why],
      ...(a.project ? { outside: true } : { viewOnly: true }),
      ...(this.closingOutside.has(idOf(o)) ? { closing: true } : {})
    }
  }

  // Closed: gone from the list now (the next look confirms).
  dropOutside(list: { pid: number; created: string }[]): void {
    for (const x of list) if (this.outside.get(x.pid)?.created === x.created) this.outside.delete(x.pid)
  }

  view(available: boolean): ProcView {
    const byProject = new Map<string, ProcItem[]>()
    const push = (project: string, item: ProcItem) => {
      const list = byProject.get(project) ?? []
      list.push(item)
      byProject.set(project, list)
    }
    const groups = this.outsideGroups()
    const job = this.jobBrowserGroups()
    for (const p of this.procs.values()) if (this.isItemRoot(p) && !job.member.has(p.pid)) push(this.projectOf(p.session)!, this.itemOf(p, job.members.get(p.pid)))
    const others: ProcItem[] = []
    for (const { root, a } of groups.roots) {
      const item = this.outsideItem(root, a, groups.members.get(root.pid))
      if (a.project) push(a.project, item)
      else others.push(item)
    }
    others.sort((x, y) => (y.memory ?? 0) - (x.memory ?? 0))
    for (const o of this.orphans.values())
      push(o.project, {
        id: idOf(o),
        pid: o.pid,
        name: path.win32.basename(o.exe),
        label: o.label,
        kind: o.kind,
        detail: o.cmd ? shortCommand(o.exe, o.cmd) : path.win32.basename(o.exe),
        ...(o.cmd ? { command: o.cmd } : {}),
        ...this.jobField(o.project, { parent: 0, created: o.created, cmd: o.cmd ?? '' }, o),
        startedAt: fileTimeToMs(o.created),
        helpers: 0,
        ports: [],
        fromBefore: true,
        ...(this.closingOrphans.has(idOf(o)) ? { closing: true } : {})
      })
    const projects: ProcProject[] = [...byProject].map(([projectId, items]) => ({ projectId, items: items.sort((a, b) => a.startedAt - b.startedAt) }))
    return { projects, total: projects.reduce((n, p) => n + p.items.length, 0), available, ...(others.length ? { others: others.slice(0, 12) } : {}) }
  }

  // What closing this item means: the plan the helper carries out (and checks again).
  planKill(projectId: string, itemId: string): KillPlan {
    const orphan = this.orphans.get(itemId)
    if (orphan) {
      if (orphan.project !== projectId) return { kind: 'refused', reason: "That process isn't this project's." }
      if (neverClose(orphan.exe)) return { kind: 'refused', reason: 'That is part of Windows, so Evani.App never closes it.' }
      return { kind: 'orphan', label: orphan.label, pid: orphan.pid, created: orphan.created }
    }
    const [pidText, created] = itemId.split(':')
    const out = this.outside.get(Number(pidText))
    if (out && out.created === created && this.procs.get(out.pid)?.created !== created) return this.planOutside(projectId, out)
    const p = this.procs.get(Number(pidText))
    if (!p || p.created !== created) return { kind: 'refused', reason: ENDED_REASON }
    if (this.projectOf(p.session) !== projectId) return { kind: 'refused', reason: "That process isn't this project's, so Evani.App won't close it." }
    if (p.pid === p.session) return { kind: 'refused', reason: "That is the project's Claude Code session itself: stop it from the chat instead." }
    if (neverClose(p.exe)) return { kind: 'refused', reason: 'That is part of Windows, so Evani.App never closes it.' }
    const groupMembers = this.jobBrowserGroups().members.get(p.pid) ?? []
    const tree = [p, ...this.descendants(p), ...groupMembers.flatMap((m) => [m, ...this.descendants(m)])].filter((x) => x.pid !== x.session && !neverClose(x.exe))
    // Deepest first: what it started ends before it does.
    const depth = (x: Tracked) => {
      let d = 0
      let cur: Tracked | null = x
      while (cur && cur !== p && d < 64) {
        cur = this.parentOf(cur)
        d++
      }
      return d
    }
    tree.sort((a, b) => depth(b) - depth(a))
    const graceful = tree
      .map((x) => x.rule?.graceful?.({ name: x.name, exe: x.exe, cmd: x.cmd, ports: x.ports }) ?? null)
      .filter((g): g is GracefulStep => !!g)
    // What it started that left the job (a test browser's pages): closed after it.
    const outside = (this.outsideGroups().folded.get(p.pid) ?? []).filter((o) => !this.ignored(o) && !neverClose(o.exe)).map((o) => ({ pid: o.pid, created: o.created }))
    return {
      kind: 'job',
      session: p.session,
      label: p.rule ? p.rule.label({ ...this.factsOf(p), ports: p.ports }) : path.win32.basename(p.exe),
      targets: tree.map((x) => ({ pid: x.pid, created: x.created })),
      graceful,
      ...(outside.length ? { outside } : {})
    }
  }

  // A step's own processes (Restart & update's fast pause stops a heavy step, src/main/pause.ts):
  // the shell a project's Bash or PowerShell step started (its command line carries the step's
  // command, as procAttrCore.ts's sure match reads it), started no earlier than the step, and
  // everything under it, deepest first. Never the session itself or Windows' own processes.
  planStepKill(projectId: string, command: string, since: number): KillPlan {
    const needle = normCommand(command).slice(0, 200)
    if (needle.length < 8) return { kind: 'refused', reason: 'That step’s command is too short to find its processes for sure.' }
    const from = since - 10_000 // clock rounding
    const hits = [...this.procs.values()].filter(
      (p) => p.pid !== p.session && this.projectOf(p.session) === projectId && fileTimeToMs(p.created) >= from && normCommand(p.cmd).includes(needle)
    )
    // The topmost of them (a wrapper shell can carry the command, and the shell under it too).
    const roots = hits.filter((p) => {
      let up = this.parentOf(p)
      for (let i = 0; up && i < 64; i++, up = this.parentOf(up)) if (hits.includes(up)) return false
      return true
    })
    if (!roots.length) return { kind: 'refused', reason: ENDED_REASON }
    const session = roots[0].session
    const seen = new Set<number>()
    const tree: Tracked[] = []
    for (const r of roots.filter((x) => x.session === session)) {
      for (const x of [...this.descendants(r).reverse(), r]) {
        if (seen.has(x.pid) || x.pid === x.session || neverClose(x.exe)) continue
        seen.add(x.pid)
        tree.push(x)
      }
    }
    return { kind: 'job', session, label: 'a step', targets: tree.map((x) => ({ pid: x.pid, created: x.created })), graceful: [] }
  }

  // A program outside the jobs: only one Evani.App tied to this project, never your
  // own browser or apps, Windows' own, Claude Code or Evani.App itself.
  private planOutside(projectId: string, o: Outside): KillPlan {
    const members = this.outsideGroups().members.get(o.pid) ?? [] // (refreshes profMains too)
    const a = this.attribution(o, new Map())
    const label = o.rule ? o.rule.label(this.factsOf(o)) : programLabel(this.factsOf(o), this.ctx)
    if (this.ignored(o) || neverClose(o.exe)) return { kind: 'refused', reason: 'That is part of Windows, Claude Code or Evani.App itself, so Evani.App never closes it.' }
    if (a.why === 'yours') return { kind: 'refused', reason: "That is your own program, so Evani.App won't close it." }
    if (!a.project) return { kind: 'refused', reason: "Evani.App can't tell which project started that, so it only shows it. If you're sure, close it yourself in Task Manager." }
    if (a.project !== projectId) return { kind: 'refused', reason: "That program isn't this project's, so Evani.App won't close it." }
    // One test browser: its parts that would be rows of their own (pages its ended main left behind) close with it.
    const all = [o, ...members]
    const stats = sumStats(all.map((x) => x.stats))
    return { kind: 'outside', label, roots: all.map((x) => ({ pid: x.pid, created: x.created })), helpers: stats?.kids ?? 0, memory: (stats?.mem ?? 0) + (stats?.kidsMem ?? 0) }
  }

  // Every item of a project (for "Close all").
  itemsOf(projectId: string): string[] {
    return this.view(true).projects.find((p) => p.projectId === projectId)?.items.map((i) => i.id) ?? []
  }

  setClosing(itemId: string, closing: boolean): void {
    const [pidOut, createdOut] = itemId.split(':')
    if (this.outside.get(Number(pidOut))?.created === createdOut) {
      if (closing) this.closingOutside.add(itemId)
      else this.closingOutside.delete(itemId)
      return
    }
    if (this.orphans.has(itemId)) {
      if (closing) this.closingOrphans.add(itemId)
      else this.closingOrphans.delete(itemId)
      return
    }
    const [pidText, created] = itemId.split(':')
    const p = this.procs.get(Number(pidText))
    if (p && p.created === created) p.closing = closing
  }

  // What to remember across a restart: each item shown now (the processes it started end with it).
  ledger(): LedgerEntry[] {
    const out: LedgerEntry[] = []
    for (const p of this.procs.values()) {
      if (!this.isItemRoot(p)) continue
      const facts = { ...this.factsOf(p), ports: p.ports }
      const project = this.projectOf(p.session)!
      const job = this.jobFor(project, p)
      out.push({ project, pid: p.pid, created: p.created, exe: p.exe, label: p.rule!.label(facts), kind: kindOf(p.rule!, p.name), cmd: p.cmd.slice(0, 500), ...(job ? { agent: job.agentId, agentSure: job.sure } : {}) })
    }
    return [...out, ...this.orphans.values()]
  }

  fromBefore(): LedgerEntry[] {
    return [...this.orphans.values()]
  }

  // Every process the registry holds (job, outside and from before), by id and start time: what to check is still alive.
  trackedIds(): { pid: number; created: string }[] {
    const seen = new Map<string, { pid: number; created: string }>()
    for (const p of this.procs.values()) seen.set(idOf(p), { pid: p.pid, created: p.created })
    for (const o of this.outside.values()) seen.set(idOf(o), { pid: o.pid, created: o.created })
    for (const o of this.orphans.values()) seen.set(idOf(o), { pid: o.pid, created: o.created })
    return [...seen.values()]
  }

  // Forgets the ones that were checked and are not alive (same id and start time) any more. Anything added after the
  // check, or that was alive, stays. Returns how many entries went.
  dropDead(checked: { pid: number; created: string }[], alive: { pid: number; created: string }[]): number {
    const ok = new Set(alive.map(idOf))
    let n = 0
    for (const c of checked) {
      if (ok.has(idOf(c))) continue
      if (this.procs.get(c.pid)?.created === c.created) {
        this.procs.delete(c.pid)
        n++
      }
      if (this.outside.get(c.pid)?.created === c.created) {
        this.outside.delete(c.pid)
        this.closingOutside.delete(idOf(c))
        n++
      }
      if (this.orphans.delete(idOf(c))) {
        this.closingOrphans.delete(idOf(c))
        n++
      }
    }
    return n
  }

  // Ones left running from before that are still the same processes (checked by the helper).
  addOrphans(entries: LedgerEntry[]): void {
    for (const e of entries) if (!neverClose(e.exe) && !this.procs.has(e.pid)) this.orphans.set(idOf(e), e)
  }
}

// ---- The ledger file ----

const KINDS = new Set<ProcKind>(['emulator', 'vm', 'server', 'build', 'media', 'container', 'tool', 'browser'])

export function parseLedger(text: string): LedgerEntry[] {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return []
  }
  const list = (raw as { entries?: unknown })?.entries
  if (!Array.isArray(list)) return []
  const out: LedgerEntry[] = []
  for (const e of list.slice(0, 500)) {
    if (!e || typeof e !== 'object') continue
    const x = e as Record<string, unknown>
    if (typeof x.project !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(x.project)) continue
    if (!Number.isInteger(x.pid) || (x.pid as number) <= 0) continue
    if (typeof x.created !== 'string' || !/^\d{1,20}$/.test(x.created)) continue
    if (typeof x.exe !== 'string' || !x.exe) continue
    out.push({
      project: x.project,
      pid: x.pid as number,
      created: x.created,
      exe: x.exe.slice(0, 520),
      label: typeof x.label === 'string' && x.label ? x.label.slice(0, 200) : path.win32.basename(x.exe),
      kind: KINDS.has(x.kind as ProcKind) ? (x.kind as ProcKind) : 'tool',
      ...(typeof x.cmd === 'string' && x.cmd ? { cmd: x.cmd.slice(0, 500) } : {}),
      ...(typeof x.agent === 'string' && /^[\w-]{1,100}$/.test(x.agent) ? { agent: x.agent, agentSure: x.agentSure === true } : {})
    })
  }
  return out
}

export function ledgerText(entries: LedgerEntry[]): string {
  return JSON.stringify({ version: 1, entries }, null, 1)
}

// The entries the helper found still running: the same id and the same start time.
export function survivors(entries: LedgerEntry[], alive: { pid: number; created: string }[]): LedgerEntry[] {
  const ok = new Set(alive.map((a) => idOf(a)))
  const seen = new Set<string>()
  return entries.filter((e) => {
    const id = idOf(e)
    if (!ok.has(id) || seen.has(id)) return false
    seen.add(id)
    return true
  })
}

// "Closed", or what went wrong, in plain words (from the helper's "killed" line).
export function killOutcome(label: string, r: { ended: number; forced: number; failed: number; refused: number }): { ok: boolean; error?: string } {
  if (r.failed > 0) return { ok: false, error: `Couldn't close ${label}: Windows wouldn't end ${r.failed === 1 ? 'one of its processes' : `${r.failed} of its processes`}. It may need administrator rights; you can end it in Task Manager.` }
  if (r.ended + r.forced === 0 && r.refused > 0) return { ok: false, error: `${label} had already ended or changed, so nothing was closed.` }
  return { ok: true }
}
