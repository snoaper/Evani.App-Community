// The named readout of who uses this PC (SAFE-32): its shapes and plain words, shared by the main process
// (src/main/namedUseCore.ts works it out, resource_check prints it) and the computer queue panel
// (ComputerQueuePanel.tsx shows it). Pure: no Electron, no Node (tests/namedUse.test.mjs).

export type UseKind = 'security' | 'windows' | 'driver' | 'evani' | 'helper' | 'chat' | 'leftover' | 'other' | 'short-lived'

export interface UseUser {
  key: string
  name: string // plain words: "Windows virus scanner", "helper: Fix the queue", "another program: chrome"
  kind: UseKind
  who: string // whose it is: "Windows", "the graphics card's maker", "Evani.App", "this project", "<project>", "you or another app"
  job?: { title: string; project?: string; running: boolean | null } // for a helper or a chat
  programs: string[] // up to 4 program names, busiest first
  processes: number
  cores: number | null // over the look's window (null: no earlier look to compare)
  memMb: number
  gpuPercent?: number
  gpuMemMb?: number
  sinceMs?: number // when its oldest program started (ms since 1970), when known
  ownerOnly?: string // what only the owner can change about it (Windows and security settings)
}

export interface NamedUse {
  at: number
  sinceMs: number | null // the processor figures cover this long
  cores: number // the PC's logical processors
  busyCores: number | null // the whole PC's busy processor time over the same window, when given
  users: UseUser[] // every user, busiest first (processor, then memory)
  // Each logical processor's busy percent: the whole-PC average hides a few saturated ones (the four small cores on
  // 2026-11-17 sat at 100% while the average read 53%).
  threads?: { busy: number[]; full: number[] }
  top: { cpu: UseUser[]; memory: UseUser[]; gpu: UseUser[] }
}

// ---- Words ----

const size = (mb: number): string => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`)
const coresWord = (c: number): string => `${c < 0.05 ? 'under 0.1' : c.toFixed(1)} ${c >= 0.95 && c < 1.05 ? 'core' : 'cores'}`

/** Since when, in plain words ("since 14:05", "since Nov 14"). */
export function sinceWords(ms: number | undefined, now: number): string {
  if (!ms || !Number.isFinite(ms)) return ''
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  if (now - ms < 20 * 3600_000) return `since ${pad(d.getHours())}:${pad(d.getMinutes())}`
  return `since ${d.toLocaleString('en-GB', { month: 'short' })} ${d.getDate()}`
}

/** One user in one line: "Windows virus scanner: 1.3 cores, 210 MB, since Nov 14 (only you can change: Windows Security…)". */
export function userLine(u: UseUser, now: number, what: 'cpu' | 'memory' | 'gpu'): string {
  const parts: string[] = []
  if (what === 'cpu' && u.cores !== null) parts.push(coresWord(u.cores))
  if (what === 'memory') parts.push(size(u.memMb))
  if (what === 'gpu') parts.push(`${u.gpuPercent ?? 0}% of the card${u.gpuMemMb ? `, ${size(u.gpuMemMb)} of its memory` : ''}`)
  const since = sinceWords(u.sinceMs, now)
  if (since) parts.push(since)
  const job = u.job && u.job.running !== null ? (u.job.running ? 'its job is running' : 'its job has ended') : ''
  if (job) parts.push(job)
  const progs = u.kind === 'helper' || u.kind === 'chat' || u.kind === 'evani' || u.kind === 'leftover' ? (u.programs.length ? ` [${u.programs.join(', ')}]` : '') : ''
  const owner = u.ownerOnly ? ` (only you can change this: ${u.ownerOnly})` : ''
  return `${u.name}: ${parts.join(', ')}${progs}${owner}`
}

/** "12–15" or "0, 4, 12–15": logical processor numbers, runs of three or more shortened. */
export function rangeWords(ids: readonly number[]): string {
  const out: string[] = []
  const sorted = [...ids].sort((a, b) => a - b)
  for (let i = 0; i < sorted.length; ) {
    let j = i
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++
    out.push(j - i >= 2 ? `${sorted[i]}–${sorted[j]}` : sorted.slice(i, j + 1).join(', '))
    i = j + 1
  }
  return out.join(', ')
}

/** resource_check's lines: the top users of each, by name. */
export function namedUseLines(n: NamedUse): string[] {
  const lines: string[] = []
  const window = n.sinceMs ? ` over the ${Math.max(1, Math.round(n.sinceMs / 60_000))} min before` : ''
  if (n.top.cpu.length) lines.push(`Who uses the processor${window} (${n.cores} threads): ${n.top.cpu.map((u) => userLine(u, n.at, 'cpu')).join('; ')}.`)
  if (n.threads?.full.length)
    lines.push(`Threads fully busy: ${n.threads.full.length} of ${n.threads.busy.length} (${rangeWords(n.threads.full)}), while the whole processor averages ${n.busyCores === null ? '?' : Math.round((100 * n.busyCores) / Math.max(1, n.cores))}%.`)
  if (n.top.memory.length) lines.push(`Who uses the memory: ${n.top.memory.map((u) => userLine(u, n.at, 'memory')).join('; ')}.`)
  if (n.top.gpu.length) lines.push(`Who uses the graphics card: ${n.top.gpu.map((u) => userLine(u, n.at, 'gpu')).join('; ')}.`)
  else lines.push('Who uses the graphics card: nobody much right now (or this PC does not report it per program).')
  const ownerOnly = [...new Set(n.users.filter((u) => u.ownerOnly && ((u.cores ?? 0) >= 0.3 || u.memMb >= 1024)).map((u) => `${u.name} (${u.ownerOnly})`))]
  if (ownerOnly.length) lines.push(`Only the owner can change these (Evani.App names them and never changes them): ${ownerOnly.join('; ')}.`)
  return lines
}
