// A paused project's Windows background jobs (owner's opt-in, 1 Nov: "Yes,
// pause them too and restart them on unpause"). Pausing a project in
// Evani.App stops its chats and threads (workPauseCore.ts); a helper may also
// have left Windows scheduled tasks behind that keep a project's servers going
// (Broadside3D's game and sheets servers re-run every 5 minutes). Those kept
// running, and showing windows, while the project said Paused.
//
//   Hold     the scheduled tasks whose action or working folder points inside
//            the project's folder are disabled (never deleted). A running
//            task's servers are stopped only when provably the project's: the
//            process tree Task Scheduler started for that task (its command
//            line matches the task's action) with a program or command line
//            inside the project's folder. Anything else is left running and
//            noted. Exactly what was disabled and stopped is written down.
//   Release  on Resume (or Stop while paused): exactly those tasks are enabled
//            again, and each one that was running is run once, so its servers
//            start again as before.
//
// Plain logic: everything it touches (PowerShell, stopping a tree, the saved
// file) is passed in (tests/projectOsTasks.test.mjs).

export interface OsTaskAction {
  execute: string
  arguments: string
  workingDirectory: string
}

export interface OsTask {
  path: string // folder in Task Scheduler, like "\" or "\Evani\"
  name: string
  state: string // Ready, Running, Disabled, Queued, Unknown
  actions: OsTaskAction[]
}

export interface OsProc {
  pid: number
  ppid: number
  name: string
  commandLine: string
  exe?: string
  created: string // ISO time: with the pid, says it's the same process
}

export interface OsSnapshot {
  tasks: OsTask[]
  // Task Scheduler's processes and everything they started (the only ones a task can own).
  procs: OsProc[]
  schedulePid: number
}

export interface HeldTask {
  path: string
  name: string
  wasRunning: boolean // run it once on release, so its servers start again
}

export interface HeldProc {
  pid: number
  name: string
  commandLine: string
  created: string
  task: string // the task's full name
}

export interface OsHold {
  projectId: string
  projectName?: string
  projectPath: string
  heldAt: number
  tasks: HeldTask[]
  stopped: HeldProc[] // stopped at hold time (their task starts them again)
  left: HeldProc[] // a held task's processes that weren't provably the project's: left running
  log: string[]
}

export interface OsHoldFile {
  version: 1
  holds: OsHold[]
}

// Evani.App's own task (winTask.ts TASK_NAME) is never a project's.
const OWN_TASKS = new Set(['\\vibedeck\\scheduled start', '\\evani.app\\scheduled start'])

export const fullName = (t: { path: string; name: string }) => `${t.path.endsWith('\\') ? t.path : `${t.path}\\`}${t.name}`

const norm = (s: string) => String(s ?? '').replace(/\//g, '\\').toLowerCase()

// A folder Evani.App would hold tasks for: a real folder at least two levels
// deep (never a drive root, C:\VibeArea or the user's home).
export function holdableFolder(folder: string, home = ''): string | null {
  const f = norm(folder).replace(/\\+$/, '')
  if (!/^[a-z]:\\[^\\]+\\[^\\]/.test(f) && !/^\\\\[^\\]+\\[^\\]+\\[^\\]/.test(f)) return null
  if (home && f === norm(home).replace(/\\+$/, '')) return null
  return f
}

// The text names a path inside `folder` (the folder itself or below it; never
// "C:\VibeArea\Broadside3D-old" for "C:\VibeArea\Broadside3D").
export function pointsInto(text: string, folder: string): boolean {
  const f = holdableFolder(folder)
  if (!f) return false
  const t = norm(text)
  let at = t.indexOf(f)
  while (at >= 0) {
    const before = at === 0 ? '' : t[at - 1]
    const after = t[at + f.length] ?? ''
    if ((before === '' || /[\s"'=(]/.test(before)) && (after === '' || /[\\\s"';)]/.test(after))) return true
    at = t.indexOf(f, at + 1)
  }
  return false
}

// The project's tasks: an action's program, arguments or working folder inside its folder.
// Tasks already disabled aren't Evani.App's to hold (or to enable later).
export function projectTasks(tasks: OsTask[], folder: string): OsTask[] {
  if (!holdableFolder(folder)) return []
  return tasks.filter(
    (t) =>
      !OWN_TASKS.has(norm(fullName(t))) &&
      !norm(t.path).startsWith('\\microsoft\\') &&
      t.state !== 'Disabled' &&
      t.actions.some((a) => pointsInto(a.execute, folder) || pointsInto(a.arguments, folder) || pointsInto(a.workingDirectory, folder))
  )
}

const squash = (s: string) => norm(s).replace(/"/g, '').replace(/\s+/g, ' ').trim()
const baseName = (s: string) => {
  const b = squash(s).split('\\').pop() ?? ''
  return b.endsWith('.exe') ? b : `${b}.exe`
}

// The processes Task Scheduler started for a running task: its direct
// children whose program and arguments are the task's action, and everything
// they started.
export function taskTrees(task: OsTask, snap: OsSnapshot): { root: OsProc; tree: OsProc[] }[] {
  if (task.state !== 'Running' || !snap.schedulePid) return []
  const kids = new Map<number, OsProc[]>()
  for (const p of snap.procs) {
    if (!kids.has(p.ppid)) kids.set(p.ppid, [])
    kids.get(p.ppid)!.push(p)
  }
  const roots = (kids.get(snap.schedulePid) ?? []).filter((p) =>
    task.actions.some((a) => {
      if (baseName(p.exe || p.name) !== baseName(a.execute)) return false
      const args = squash(a.arguments)
      return !args || squash(p.commandLine).includes(args)
    })
  )
  return roots.map((root) => {
    const tree: OsProc[] = []
    const seen = new Set<number>()
    const walk = (p: OsProc) => {
      if (seen.has(p.pid)) return
      seen.add(p.pid)
      tree.push(p)
      for (const k of kids.get(p.pid) ?? []) if (k.pid !== p.pid) walk(k)
    }
    walk(root)
    return { root, tree }
  })
}

export interface HoldPlan {
  tasks: HeldTask[]
  stop: { task: string; root: OsProc; tree: OsProc[] }[] // provably the project's: stop the tree
  leave: { task: string; tree: OsProc[] }[] // not provably: leave running
}

export function planHold(snap: OsSnapshot, folder: string): HoldPlan {
  const plan: HoldPlan = { tasks: [], stop: [], leave: [] }
  for (const t of projectTasks(snap.tasks, folder)) {
    const trees = taskTrees(t, snap)
    plan.tasks.push({ path: t.path, name: t.name, wasRunning: t.state === 'Running' })
    for (const { root, tree } of trees) {
      const mine = tree.some((p) => pointsInto(p.commandLine, folder) || pointsInto(p.exe ?? '', folder))
      if (mine) plan.stop.push({ task: fullName(t), root, tree })
      else plan.leave.push({ task: fullName(t), tree })
    }
  }
  return plan
}

const heldProc = (task: string, p: OsProc): HeldProc => ({ pid: p.pid, name: p.name, commandLine: p.commandLine.slice(0, 400), created: p.created, task })

// ---- PowerShell (each script is run hidden: SAFE-16) ----

const psq = (s: string) => `'${String(s).replace(/'/g, "''")}'`

// Every task outside \Microsoft\, and Task Scheduler's process tree, as JSON.
export const SNAPSHOT_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  '$tasks = @(Get-ScheduledTask | Where-Object { $_.TaskPath -notlike "\\Microsoft\\*" } | ForEach-Object { [pscustomobject]@{ path = [string]$_.TaskPath; name = [string]$_.TaskName; state = [string]$_.State; actions = @($_.Actions | Where-Object { $_.CimClass.CimClassName -eq "MSFT_TaskExecAction" } | ForEach-Object { [pscustomobject]@{ execute = [string]$_.Execute; arguments = [string]$_.Arguments; workingDirectory = [string]$_.WorkingDirectory } }) } })',
  '$sch = [int](Get-CimInstance Win32_Service -Filter "Name=\'Schedule\'").ProcessId',
  '$all = @(Get-CimInstance Win32_Process)',
  '$byParent = @{}; foreach ($p in $all) { $k = [int]$p.ParentProcessId; if (-not $byParent.ContainsKey($k)) { $byParent[$k] = New-Object System.Collections.ArrayList }; [void]$byParent[$k].Add($p) }',
  '$out = New-Object System.Collections.ArrayList; $seen = @{}; $todo = New-Object System.Collections.Queue; if ($sch) { $todo.Enqueue($sch) }',
  'while ($todo.Count) { $id = [int]$todo.Dequeue(); if ($byParent.ContainsKey($id)) { foreach ($c in $byParent[$id]) { $cid = [int]$c.ProcessId; if ($cid -eq $id -or $seen.ContainsKey($cid)) { continue }; $seen[$cid] = 1; [void]$out.Add([pscustomobject]@{ pid = $cid; ppid = [int]$c.ParentProcessId; name = [string]$c.Name; commandLine = [string]$c.CommandLine; exe = [string]$c.ExecutablePath; created = $(if ($c.CreationDate) { $c.CreationDate.ToUniversalTime().ToString("o") } else { "" }) }); $todo.Enqueue($cid) } } }',
  '[Console]::Out.Write(([pscustomobject]@{ tasks = $tasks; procs = @($out); schedulePid = $sch } | ConvertTo-Json -Compress -Depth 6))'
].join('\n')

// One line per task: "ok <full name>" or "fail <full name>: <why>".
function eachTask(tasks: { path: string; name: string }[], body: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    ...tasks.map(
      (t) =>
        `try { $p = ${psq(t.path)}; $n = ${psq(t.name)}; ${body}; [Console]::Out.WriteLine('ok ' + $p + $n) } catch { [Console]::Out.WriteLine('fail ' + $p + $n + ': ' + $_.Exception.Message) }`
    )
  ].join('\n')
}
export const disableScript = (tasks: { path: string; name: string }[]) => eachTask(tasks, 'Disable-ScheduledTask -TaskPath $p -TaskName $n | Out-Null')
export const endScript = (tasks: { path: string; name: string }[]) => eachTask(tasks, 'Stop-ScheduledTask -TaskPath $p -TaskName $n | Out-Null')
export const enableScript = (tasks: { path: string; name: string }[]) => eachTask(tasks, 'Enable-ScheduledTask -TaskPath $p -TaskName $n | Out-Null')
export const runScript = (tasks: { path: string; name: string }[]) => eachTask(tasks, 'Start-ScheduledTask -TaskPath $p -TaskName $n | Out-Null')

export function taskResults(out: string): { ok: Set<string>; failed: Map<string, string> } {
  const ok = new Set<string>()
  const failed = new Map<string, string>()
  for (const line of String(out ?? '').split(/\r?\n/)) {
    const m = /^(ok|fail) (.+?)(?:: (.*))?$/.exec(line.trim())
    if (!m) continue
    if (m[1] === 'ok') ok.add(m[2].toLowerCase())
    else failed.set(m[2].toLowerCase(), m[3] ?? 'failed')
  }
  return { ok, failed }
}

export function parseSnapshot(json: string): OsSnapshot {
  const raw = JSON.parse(String(json || '{}').replace(/^\uFEFF/, ''))
  const list = <T>(v: unknown): T[] => (Array.isArray(v) ? v : v ? [v] : []) as T[]
  return {
    tasks: list<any>(raw.tasks).map((t) => ({
      path: String(t.path ?? '\\'),
      name: String(t.name ?? ''),
      state: String(t.state ?? ''),
      actions: list<any>(t.actions).map((a) => ({ execute: String(a.execute ?? ''), arguments: String(a.arguments ?? ''), workingDirectory: String(a.workingDirectory ?? '') }))
    })),
    procs: list<any>(raw.procs).map((p) => ({ pid: Number(p.pid), ppid: Number(p.ppid), name: String(p.name ?? ''), commandLine: String(p.commandLine ?? ''), exe: String(p.exe ?? ''), created: String(p.created ?? '') })),
    schedulePid: Number(raw.schedulePid) || 0
  }
}

// ---- Hold and release ----

export interface OsTaskDeps {
  ps(script: string): Promise<string> // runs a PowerShell script hidden, resolves with its output
  killTree(pid: number): Promise<boolean>
  load(): OsHoldFile | null
  save(file: OsHoldFile): void
  now(): number
  log?(line: string): void
}

export function createOsTaskHolder(d: OsTaskDeps) {
  const read = (): OsHold[] => (d.load()?.holds ?? []).filter((h) => h?.projectId)
  const write = (holds: OsHold[]) => d.save({ version: 1, holds })
  const say = (h: OsHold, line: string) => {
    h.log.push(`${new Date(d.now()).toISOString()} ${line}`)
    if (h.log.length > 60) h.log.splice(0, h.log.length - 60)
    d.log?.(`${h.projectName ?? h.projectId}: ${line}`)
  }
  let chain: Promise<unknown> = Promise.resolve()
  const queued = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn)
    chain = next.catch(() => {})
    return next
  }

  // Holds the project's tasks (again: a task that appeared since is added). Safe to call twice.
  function hold(project: { id: string; name?: string; path: string }): Promise<OsHold | null> {
    return queued(async () => {
      if (!holdableFolder(project.path)) return null
      const snap = parseSnapshot(await d.ps(SNAPSHOT_SCRIPT))
      const plan = planHold(snap, project.path)
      const holds = read()
      let h = holds.find((x) => x.projectId === project.id)
      if (!plan.tasks.length && !h) return null
      if (!h) {
        h = { projectId: project.id, ...(project.name ? { projectName: project.name } : {}), projectPath: project.path, heldAt: d.now(), tasks: [], stopped: [], left: [], log: [] }
        holds.push(h)
      }
      const fresh = plan.tasks.filter((t) => !h!.tasks.some((x) => fullName(x).toLowerCase() === fullName(t).toLowerCase()))
      if (fresh.length) {
        const res = taskResults(await d.ps(disableScript(fresh)))
        for (const t of fresh) {
          const key = fullName(t).toLowerCase()
          if (res.ok.has(key)) {
            h.tasks.push(t)
            say(h, `disabled scheduled task ${fullName(t)}${t.wasRunning ? ' (was running)' : ''}`)
          } else say(h, `couldn't disable ${fullName(t)}: ${res.failed.get(key) ?? 'no answer'}`)
        }
      }
      // Its servers: only the trees of tasks it now holds, provably the project's.
      const heldNames = new Set(h.tasks.map((t) => fullName(t).toLowerCase()))
      for (const s of plan.stop.filter((x) => heldNames.has(x.task.toLowerCase()))) {
        const ok = await d.killTree(s.root.pid)
        for (const p of s.tree) h.stopped.push(heldProc(s.task, p))
        say(h, `${ok ? 'stopped' : 'tried to stop'} ${s.task}'s servers: ${s.tree.map((p) => `${p.name} ${p.pid}`).join(', ')}`)
      }
      for (const s of plan.leave.filter((x) => heldNames.has(x.task.toLowerCase()))) {
        for (const p of s.tree) if (!h.left.some((x) => x.pid === p.pid && x.created === p.created)) h.left.push(heldProc(s.task, p))
        say(h, `left running (not provably this project's): ${s.tree.map((p) => `${p.name} ${p.pid}`).join(', ')}`)
      }
      // Task Scheduler still counts the stopped ones as running: end those instances.
      const ended = h.tasks.filter((t) => t.wasRunning && plan.stop.some((s) => s.task.toLowerCase() === fullName(t).toLowerCase()))
      if (ended.length) await d.ps(endScript(ended)).catch(() => '')
      write(holds)
      return h
    })
  }

  // Enables exactly what it held and runs each task that was running once.
  function release(projectId: string): Promise<OsHold | null> {
    return queued(async () => {
      const holds = read()
      const h = holds.find((x) => x.projectId === projectId)
      if (!h) return null
      if (h.tasks.length) {
        const res = taskResults(await d.ps(enableScript(h.tasks)))
        for (const t of h.tasks) {
          const key = fullName(t).toLowerCase()
          say(h, res.ok.has(key) ? `enabled scheduled task ${fullName(t)}` : `couldn't enable ${fullName(t)}: ${res.failed.get(key) ?? 'no answer'}`)
        }
        const again = h.tasks.filter((t) => t.wasRunning && res.ok.has(fullName(t).toLowerCase()))
        if (again.length) {
          const ran = taskResults(await d.ps(runScript(again)))
          for (const t of again) {
            const key = fullName(t).toLowerCase()
            say(h, ran.ok.has(key) ? `ran ${fullName(t)} once to start its servers again` : `couldn't run ${fullName(t)}: ${ran.failed.get(key) ?? 'no answer'}`)
          }
        }
      }
      write(holds.filter((x) => x !== h))
      return h
    })
  }

  return {
    hold,
    release,
    holds: read,
    holdOf: (projectId: string) => read().find((h) => h.projectId === projectId) ?? null
  }
}

export type OsTaskHolder = ReturnType<typeof createOsTaskHolder>
