import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { app } from 'electron'
import { devWorkRoot } from '../../scripts/devWork.mjs'
import type { DiskAllScan } from '../shared/diskAll'
import { userProjects } from '../shared/assistant'
import { getState } from './store'
import { runBounded } from './boundedRunCore'
import { madeByStep } from './diskRecordCore'
import { sizeKey } from './diskFastScanCore'
import { additionalBuildBytes, createWorkspaceAdmission, formatWorkspaceCleanupPreview, WORKSPACE_INVENTORY_MAX_AGE_MS } from './workspaceRouterCore'
import { WORK_PLACE_ID } from './diskScanCore'

const UNVERIFIED = 'Evani could not verify this Git repository or estimate the checkout size. Check the repository and try again.'

async function git(cwd: string, args: string[], maxBytes = 2 << 20): Promise<string> {
  const result = await runBounded('git', ['--no-optional-locks', ...args], { cwd, timeoutMs: 12_000, maxBytes, maxErrBytes: 4096 })
  if (result.code !== 0 || result.cancelled || result.timedOut || result.tooLong || result.error) throw Error(UNVERIFIED)
  return result.stdout.trim()
}

async function commonDirectory(cwd: string): Promise<string> {
  return fs.realpath(await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']))
}

async function checkoutPaths(common: string): Promise<string[]> {
  const raw = await git(path.dirname(common), [`--git-dir=${common}`, 'worktree', 'list', '--porcelain', '-z'])
  const list = raw.split('\0\0').filter(record => record.startsWith('worktree ')).map(record => record.split('\0', 1)[0].slice(9))
  if (!list.length) throw Error(UNVERIFIED)
  return list
}

// New checkout folders rarely exist yet. Follow their actual parent volume, including mounted
// folders and junctions. Never mistake an inaccessible drive for a missing leaf on another drive.
async function checkoutSpace(destination: string) {
  let folder = path.resolve(destination)
  for (;;) {
    try {
      const real = await fs.realpath(folder)
      const st = await fs.stat(real, { bigint: true })
      if (!st.isDirectory()) throw Error('Checkout parent is not a directory')
      const disk = await fs.statfs(real, { bigint: true })
      const resolved = path.resolve(real, path.relative(folder, destination))
      return { resolved, volume: String(st.dev), free: Number(disk.bavail * disk.bsize), total: Number(disk.blocks * disk.bsize) }
    } catch (e) {
      const parent = path.dirname(folder)
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || parent === folder) throw e
      folder = parent
    }
  }
}

async function scan(): Promise<DiskAllScan | undefined> {
  try {
    const data = await fs.readFile(path.join(app.getPath('userData'), 'disk-all.json'), 'utf8')
    return (JSON.parse(data.replace(/^\uFEFF/, '')) as { scan?: DiskAllScan }).scan
  } catch { return undefined }
}

async function inventory(verifyRegistrations: boolean) {
  const report = await scan()
  const projects = userProjects(getState().projects).filter((project) => !!project.path)
  const rows = new Map((report?.projects ?? []).map((p) => [p.projectId, p]))
  const checkouts = new Map<string, { path: string; bytes?: number }>()
  const seen = new Set<string>()
  let complete = !!report && Date.now() >= report.at && Date.now() - report.at <= WORKSPACE_INVENTORY_MAX_AGE_MS
  for (const project of projects) {
    const row = rows.get(project.id)
    if (!row || sizeKey(row.path) !== sizeKey(project.path) || row.missing || row.partial ||
        (!row.sameAs && !row.workspaceBuilds)) complete = false
    for (const part of row?.parts ?? []) {
      if (part.kind !== 'worktree' && part.kind !== 'repo') continue
      const key = sizeKey(part.path)
      const prior = checkouts.get(key)
      if (!Number.isSafeInteger(part.bytes) || part.bytes < 0) {
        complete = false
        if (!prior) checkouts.set(key, { path: part.path })
        continue
      }
      checkouts.set(key, { path: part.path, bytes: Math.max(prior?.bytes ?? 0, part.bytes) })
    }
  }
  const registeredIds = new Set(projects.map(p => p.id))
  const buildRows = (report?.projects ?? []).filter(row => registeredIds.has(row.projectId) || row.projectId === WORK_PLACE_ID)
  if (buildRows.some(row => row.partial || (!row.sameAs && !row.workspaceBuilds))) complete = false
  const builds = buildRows.flatMap(row => row.workspaceBuilds ?? [])
  if (builds.some(build => build.partial || !Number.isSafeInteger(build.bytes) || build.bytes < 0)) complete = false
  const measuredBuilds = additionalBuildBytes([...checkouts.values()], builds.filter(build => Number.isSafeInteger(build.bytes) && build.bytes >= 0), sizeKey)
  const snapshot = () => ({ checkedAt: report?.at ?? null, complete, checkouts: [...checkouts.values()], additionalBuildBytes: measuredBuilds })
  if (!complete || !verifyRegistrations) return snapshot()

  // A fresh report can still predate an externally created checkout. Mark missing measurements
  // as incomplete for the report. Creating a checkout only needs its own repository and drive.
  for (const project of projects) {
    try {
      const common = await commonDirectory(project.path)
      if (seen.has(sizeKey(common))) continue
      seen.add(sizeKey(common))
      for (const folder of (await checkoutPaths(common)).slice(1)) {
        if (checkouts.get(sizeKey(folder))?.bytes === undefined) {
          checkouts.set(sizeKey(folder), { path: folder })
          complete = false
        }
      }
    } catch { if (rows.get(project.id)?.parts.some((part) => part.kind === 'repo' || part.kind === 'worktree')) complete = false }
  }
  return snapshot()
}

const admission = createWorkspaceAdmission({ inventory, checkouts: checkoutPaths, space: checkoutSpace, pathKey: sizeKey })
export const workspaceReport = admission.report

export async function workspaceCleanupPreview() {
  return formatWorkspaceCleanupPreview(await scan())
}

async function estimatedBytes(cwd: string, ref: string): Promise<number> {
  const listed = await git(cwd, ['ls-tree', '-r', '-l', '-z', ref], 32 << 20)
  let bytes = 0
  for (const entry of listed.split('\0')) {
    const match = /^\d+ blob [a-f0-9]+ +([0-9]+)\t/.exec(entry)
    if (match) bytes += Number(match[1])
  }
  return bytes
}

export async function reserveManagedWorkspace(root: string, destination: string, bytes: number) {
  try {
    const requestId = randomUUID()
    const result = await admission.admit({ repository: await commonDirectory(root), destination, requestId, bytes })
    return result.ok ? { settle: () => admission.settle(requestId) } : result.reason
  } catch { return UNVERIFIED }
}

export async function planWorkspace(root: string) {
  try {
    const bytes = await estimatedBytes(root, 'HEAD')
    const result = await admission.preview({ repository: await commonDirectory(root), destination: path.join(devWorkRoot(root), 'copies'), requestId: '', bytes })
    return { estimatedCheckoutBytes: bytes, ...result }
  } catch { return { ok: false as const, reason: UNVERIFIED } }
}

interface ToolStep {
  tool_name?: string
  tool_input?: unknown
  tool_use_id?: string
  cwd?: string
  agent_id?: string
  session_id?: string
}

const stepKey = (project: { id: string }, step: ToolStep): string => `${project.id}/${step.agent_id ?? step.session_id ?? 'chat'}/${step.tool_use_id ?? ''}`
const steps = new Map<string, { destination: string; command: string; requestId: string; until: number; decision: Promise<object> }>()
const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })

export async function workspaceStepStart(project: { id: string; path: string }, step: ToolStep): Promise<object> {
  const command = (step.tool_input as { command?: unknown } | null)?.command
  if (typeof command !== 'string' || !/\bworktree\b/i.test(command)) return {}
  const requests = madeByStep(step.tool_name ?? '', step.tool_input, step.cwd || project.path).filter((item) => item.kind === 'worktree')
  if (!requests.length) return {}
  if (requests.length !== 1 || !step.tool_use_id || (step.tool_input as { run_in_background?: boolean }).run_in_background) {
    return deny('Create one working copy in a foreground step so Evani can account for its disk reservation.')
  }
  const key = stepKey(project, step)
  for (const [id, prior] of steps) if (prior.until < Date.now()) steps.delete(id)
  const r = requests[0]
  const destination = path.resolve(r.cwd, r.raw)
  const prior = steps.get(key)
  if (prior) return prior.command === command && prior.destination === destination ? prior.decision : deny('This tool call already reserved a different working-copy command.')
  const requestId = randomUUID()
  const decision = (async () => {
    try {
      // HEAD estimates the direct command's size. Later checks read the space actually left on disk.
      const bytes = await estimatedBytes(r.cwd, 'HEAD')
      const result = await admission.admit({ repository: await commonDirectory(r.cwd), destination, bytes, requestId })
      if (result.ok && steps.get(key)?.requestId === requestId) return {}
      if (result.ok) {
        admission.settle(requestId)
        return deny('The working-copy command was cancelled before launch.')
      }
      if (steps.get(key)?.requestId === requestId) steps.delete(key)
      return deny(result.reason)
    } catch {
      if (steps.get(key)?.requestId === requestId) steps.delete(key)
      return deny(UNVERIFIED)
    }
  })()
  steps.set(key, { destination, command, requestId, until: Date.now() + 15 * 60_000, decision })
  return decision
}

export async function workspaceStepEnd(project: { id: string }, step: ToolStep): Promise<object> {
  const key = stepKey(project, step)
  const record = steps.get(key)
  if (!record) return {}
  steps.delete(key)
  admission.settle(record.requestId)
  return {}
}
