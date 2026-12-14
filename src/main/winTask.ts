// "Run even when Evani.App is closed" (opt-in, per schedule): a Windows Task
// Scheduler task that starts Evani.App a minute before the next such run is due.
// There is only ever one task (TASK_NAME); it's replaced whenever that time
// changes and deleted when no schedule needs it. Evani.App allows one instance
// per profile (health.ts), so if it's already open the task's start just
// brings the window forward and exits.
//
// This file only builds the task XML and the schtasks arguments, as strings;
// scheduleControl.ts runs schtasks. Plain logic, so tests check the output
// without ever touching Task Scheduler (tests/scheduler.test.mjs).

import type { Schedule } from '../shared/types'
import { isTimedTrigger } from '../shared/schedule'

export const TASK_NAME = '\\VibeDeck\\Scheduled start'
export const TASK_ARG = '--scheduled-start'
export const LEAD_MS = 60_000 // start Evani.App this long before the run is due

export interface Launch {
  command: string // the program to start
  args: string[]
  workingDir: string
}

// How to start this copy of Evani.App: the packaged app, or Electron with the
// source folder (which runs its out/ build, like the updater does).
export function launchFor(o: { isPackaged: boolean; execPath: string; appPath: string }): Launch {
  return o.isPackaged
    ? { command: o.execPath, args: [TASK_ARG], workingDir: dirname(o.execPath) }
    : { command: o.execPath, args: [o.appPath, TASK_ARG], workingDir: o.appPath }
}

function dirname(p: string): string {
  const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'))
  return i > 0 ? p.slice(0, i) : p
}

// When the task should start Evani.App: just before the earliest run of a
// schedule that asks for it. Null if none does.
export function wakeTime(schedules: Schedule[], now: number): number | null {
  let best: number | null = null
  for (const s of schedules) {
    if (!s.enabled || !s.runWhenClosed || !isTimedTrigger(s.trigger) || s.nextRunAt === undefined) continue
    const at = Math.max(s.nextRunAt - LEAD_MS, now + LEAD_MS)
    if (best === null || at < best) best = at
  }
  return best
}

const xmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')

// Windows command-line quoting for one argument (CommandLineToArgvW rules).
export function quoteArg(arg: string): string {
  if (arg && !/[\s"]/.test(arg)) return arg
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
}

// Local time without an offset, as Task Scheduler expects for a local trigger.
export function localIso(time: number): string {
  const d = new Date(time)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

// The task definition. One time trigger; runs only while you're signed in
// (Evani.App needs your desktop); no time limit (Task Scheduler would otherwise
// stop Evani.App after 3 days); doesn't wake the computer.
export function taskXml(o: { startAt: number; launch: Launch; userId?: string; createdAt?: number }): string {
  const user = o.userId ? `\n      <UserId>${xmlEscape(o.userId)}</UserId>` : ''
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Date>${localIso(o.createdAt ?? Date.now())}</Date>
    <Author>Evani.App</Author>
    <Description>Starts Evani.App for a scheduled run ("Run even when Evani.App is closed"). Evani.App replaces or removes this task itself.</Description>
  </RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <StartBoundary>${localIso(o.startAt)}</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">${user}
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>false</AllowHardTerminate>
    <StartWhenAvailable>false</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(o.launch.command)}</Command>
      <Arguments>${xmlEscape(o.launch.args.map(quoteArg).join(' '))}</Arguments>
      <WorkingDirectory>${xmlEscape(o.launch.workingDir)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`
}

// schtasks wants the XML file in UTF-16 with a byte order mark.
export function xmlFileBytes(xml: string): Uint8Array {
  const body = new Uint8Array(2 + xml.length * 2)
  body[0] = 0xff
  body[1] = 0xfe
  for (let i = 0; i < xml.length; i++) {
    const c = xml.charCodeAt(i)
    body[2 + i * 2] = c & 0xff
    body[3 + i * 2] = c >> 8
  }
  return body
}

export const createTaskArgs = (xmlFile: string) => ['/Create', '/TN', TASK_NAME, '/XML', xmlFile, '/F']
export const deleteTaskArgs = () => ['/Delete', '/TN', TASK_NAME, '/F']

// The whole command, for showing or logging (scheduleControl passes the args array, not this).
export const commandLine = (args: string[]) => ['schtasks.exe', ...args].map(quoteArg).join(' ')
