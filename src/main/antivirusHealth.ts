// The antivirus health check, wired into Evani.App (logic: antivirusHealthCore.ts; words:
// src/shared/antivirusHealth.ts; the card: Settings › Computer & browser › Antivirus,
// AntivirusHealthSettings.tsx). Owner's card, 2026-11-09: "Evani.App shows when the antivirus blocks its
// files, and offers, only if you choose, to move its work folder to Windows' faster drive."
//
//   - Windows only. The first check runs a few minutes after start, then every 6 hours, at idle priority;
//     Settings shows the last answer and has "Check now" (at most once a minute). Headless test copies
//     never run it.
//   - A block Evani.App hasn't told the owner about yet raises one Needs-you information card; when all is
//     fine nothing is raised.
//   - The Dev Drive: only on the owner's own click does Evani.App send its new bulky work (builds, test
//     copies: scripts/devWork.mjs's EVANI_DEV_WORK) to <Dev Drive>\Evani.App-dev. Nothing is moved or
//     deleted, and "Switch back" undoes it. Evani.App never creates the drive or touches Defender.

import { app, shell } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { EMPTY_VIEW, devDriveWorkFolder, needsYouNote, type AntivirusBlock, type AntivirusView } from '../shared/antivirusHealth'
import { userProjects } from '../shared/assistant'
import { blocksFrom, checkArgs, devVolumesFrom, errorWords, parseCheck, volumeOf, type AvRoot } from './antivirusHealthCore'
import { runBounded } from './boundedRunCore'
import { appExe } from './appExe'
import { headless } from './health'
import { hostDir } from './helperHostKept'
import { getState } from './store'
import { worktreesOf } from './workFolders'
import { raiseAttention } from './askUserControl'
import { writeFileAtomicSync } from './atomicWriteCore'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

const FIRST_CHECK_MS = 4 * 60_000
const EVERY_MS = 6 * 60 * 60_000
const MANUAL_GAP_MS = 60_000
const RUN_LIMIT_MS = 90_000
const NOTED_MAX = 500
const AGENT = 'antivirus-health'
const THREAD = 'Antivirus'

interface Saved {
  devDriveWork?: string | null // the Dev Drive folder the owner chose for new work
  noted?: string[] // blocks already told about (one Needs-you card each)
  last?: AntivirusView
}

const isWindows = process.platform === 'win32'
const fileOf = (): string => path.join(app.getPath('userData'), 'antivirus-health.json')
let saved: Saved = {}
let view: AntivirusView = { ...EMPTY_VIEW, platform: isWindows ? 'windows' : 'other' }
let running: Promise<AntivirusView> | null = null
let lastRunAt = 0
const envWorkAtStart = process.env.EVANI_DEV_WORK // the owner's own setting, put back on "Switch back"

function load(): void {
  try {
    saved = JSON.parse(fs.readFileSync(fileOf(), 'utf8')) as Saved
  } catch {
    saved = {}
  }
  if (saved.last && isWindows) view = { ...saved.last, checking: false }
}

function save(): void {
  try {
    writeFileAtomicSync(fileOf(), JSON.stringify({ ...saved, last: view }, null, 2))
  } catch {
    // a lost save only means a check runs again
  }
}

// Builds, test copies and other bulk: scripts/devWork.mjs's base.
function workBase(): string {
  const local = process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local')
  return process.env.EVANI_DEV_WORK ? path.resolve(process.env.EVANI_DEV_WORK) : path.join(local, 'Evani.App-dev')
}

function applyChoice(): void {
  const chosen = saved.devDriveWork
  if (chosen && volumeOf(chosen) && fs.existsSync(volumeOf(chosen) as string)) process.env.EVANI_DEV_WORK = chosen
  else if (envWorkAtStart) process.env.EVANI_DEV_WORK = envWorkAtStart
  else delete process.env.EVANI_DEV_WORK
}

/** Evani.App's own folders (when they overlap, the longest match names the folder). */
function roots(): AvRoot[] {
  const local = process.env.LOCALAPPDATA || ''
  const out: AvRoot[] = []
  const add = (p: string | undefined | null, label: string) => {
    if (p && path.isAbsolute(p) && !out.some((r) => r.path.toLowerCase() === p.toLowerCase())) out.push({ path: p, label })
  }
  const program = path.dirname(appExe())
  add(program, 'Evani.App’s program folder')
  if (local) {
    add(path.join(local, 'Evani.App'), 'Evani.App’s program folder')
    add(path.join(local, 'Evani.App Beta'), 'Evani.App’s program folder')
  }
  add(app.getPath('userData'), 'Evani.App’s data folder')
  add(hostDir(), 'Evani.App’s helper host')
  add(local ? path.join(local, 'Evani.App-dev') : null, 'Evani.App’s work folder')
  add(workBase(), 'Evani.App’s work folder')
  if (saved.devDriveWork) add(saved.devDriveWork, 'Evani.App’s work folder')
  for (const p of userProjects(getState().projects)) {
    for (const wt of worktreesOf(p.path)) add(wt, `a helper’s copy of ${p.name}`)
  }
  return out
}

function devDriveState(volumes: string[]): AntivirusView['devDrive'] {
  const workFolder = workBase()
  const vol = volumeOf(workFolder)
  return { volumes, workFolder, onDevDrive: !!vol && volumes.includes(vol), chosen: saved.devDriveWork ?? null }
}

function noteNew(blocks: AntivirusBlock[]): void {
  const noted = new Set(saved.noted ?? [])
  const fresh = blocks.filter((b) => !noted.has(b.key))
  if (!fresh.length) return
  saved.noted = [...noted, ...fresh.map((b) => b.key)].slice(-NOTED_MAX)
  const note = needsYouNote(fresh)
  const s = getState()
  const projects = userProjects(s.projects)
  const projectId = projects.find((p) => p.id === s.selectedProjectId)?.id ?? projects[0]?.id
  if (!note || !projectId) return
  raiseAttention({ source: 'resource', key: `antivirus:${fresh[0].key}`, projectId, agentId: AGENT, thread: THREAD, fyi: true, original: note })
}

async function runCheck(): Promise<AntivirusView> {
  if (!isWindows) return (view = { ...EMPTY_VIEW, platform: 'other', checkedAt: Date.now() })
  const list = roots()
  view = { ...view, checking: true }
  const r = await runBounded('powershell.exe', checkArgs(), { timeoutMs: RUN_LIMIT_MS, maxBytes: 8 * 1024 * 1024, env: { ...process.env, EVANI_AV_ROOTS: JSON.stringify(list.map((x) => x.path)) } })
  const raw = r.timedOut || r.error ? { error: 'no-answer' } : parseCheck(r.stdout)
  const now = Date.now()
  const blocks = blocksFrom(raw, list, now)
  view = { platform: 'windows', checkedAt: now, checking: false, error: errorWords(raw), blocks, devDrive: devDriveState(devVolumesFrom(raw)) }
  noteNew(blocks)
  save()
  return view
}

function check(): Promise<AntivirusView> {
  if (!running) {
    lastRunAt = Date.now()
    running = runCheck()
      .catch(() => (view = { ...view, checking: false, error: 'Evani.App couldn’t finish the check this time. It tries again later.' }))
      .finally(() => {
        running = null
      })
  }
  return running
}

const current = (): AntivirusView => (view.devDrive ? { ...view, devDrive: devDriveState(view.devDrive.volumes) } : view)

async function useDevDrive(volume: unknown): Promise<AntivirusView> {
  const v = String(volume || '').toUpperCase()
  if (!isWindows || !view.devDrive?.volumes.includes(v)) return current()
  const folder = devDriveWorkFolder(v)
  try {
    fs.mkdirSync(folder, { recursive: true })
  } catch {
    return { ...current(), error: `Evani.App couldn’t make ${folder}. Nothing was changed.` }
  }
  saved.devDriveWork = folder
  applyChoice()
  save()
  return current()
}

function switchBack(): AntivirusView {
  saved.devDriveWork = null
  applyChoice()
  save()
  return current()
}

export function registerAntivirusHealth(handle: Handle): void {
  load()
  applyChoice()
  // Settings › Computer & browser › Antivirus. Registered on every start (the updater's smoke test checks
  // every channel); a headless test copy answers with the empty view and never reads Defender.
  handle('antivirus:view', () => current())
  handle('antivirus:check', async () => {
    if (headless) return current()
    if (running) return running
    if (Date.now() - lastRunAt < MANUAL_GAP_MS) return current()
    return check()
  })
  handle('antivirus:useDevDrive', (volume: unknown) => (headless ? current() : useDevDrive(volume)))
  handle('antivirus:switchBack', () => (headless ? current() : switchBack()))
  // The Windows page where the owner makes a Dev Drive himself (it needs administrator rights).
  handle('antivirus:openDevDriveSettings', async () => {
    if (!isWindows || headless) return false
    await shell.openExternal('ms-settings:disksandvolumes')
    return true
  })
  if (headless || !isWindows) return
  const first = setTimeout(() => void check(), FIRST_CHECK_MS)
  first.unref?.()
  const every = setInterval(() => void check(), EVERY_MS)
  every.unref?.()
}
