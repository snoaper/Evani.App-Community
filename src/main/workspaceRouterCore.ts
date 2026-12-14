import { categoryInfo } from '../shared/diskCategories'
import type { DiskAllScan, WorkspaceCopyDecision } from '../shared/diskAll'
import { weeklySkip } from '../shared/diskDecide'
import { classInfo, type DiskItem } from '../shared/diskRetention'
import { COPY_FREE_MIN_BYTES, COPY_FREE_MIN_SHARE } from '../shared/fileDesk'

export const WORKSPACE_INVENTORY_MAX_AGE_MS = 30 * 60_000

// Disk Clean Up persists the labels of its decision groups. Match those labels, including the class
// fallback used for older rows without a category, while keeping the original decisions intact.
const workspaceKinds = new Set([
  categoryInfo('worktree').label, categoryInfo('build-cache').label, categoryInfo('build').label,
  categoryInfo('dev-work').label, classInfo('copy').label, classInfo('build').label
])

export function formatWorkspaceCleanupPreview(scan?: Pick<DiskAllScan, 'at' | 'projects'>, now = Date.now()) {
  return {
    checkedAt: scan?.at ?? null,
    stale: !scan || now < scan.at || now - scan.at > WORKSPACE_INVENTORY_MAX_AGE_MS,
    projects: (scan?.projects ?? []).map((p) => ({
      projectId: p.projectId, name: p.name,
      ready: p.decided?.remove.filter((row) => workspaceKinds.has(row.kind)) ?? [],
      kept: p.decided?.keep.filter((row) => workspaceKinds.has(row.kind)) ?? [],
      workingCopies: p.workspaceCopies ?? null
    }))
  }
}

export function workspaceCopyDecisions(items: readonly DiskItem[]): WorkspaceCopyDecision[] {
  return items.flatMap((item) => {
    const decision = item.decision
    if (item.source !== 'copy' || item.listOnly || !decision || decision.rule === 'not-ours') return []
    const { verdict, reason, until } = decision
    return [{
      path: item.path, bytes: item.bytes, verdict, reason,
      ...(until ? { until } : {}),
      ...(verdict === 'delete' && weeklySkip(item) ? { manualOnly: true } : {})
    }]
  })
}

export interface Checkout {
  path: string
  bytes?: number
}

export function workspaceBuilds(items: readonly Pick<DiskItem, 'path' | 'bytes' | 'partial' | 'category' | 'rebuild'>[]) {
  return items.filter(item => item.rebuild === 'cargo' || item.category === 'build-cache' || item.category === 'build' || item.category === 'dev-work')
    .map(({ path, bytes, partial }) => ({ path, bytes, ...(partial ? { partial: true } : {}) }))
}

export function additionalBuildBytes(
  checkouts: readonly Checkout[], builds: readonly Checkout[], pathKey: (path: string) => string
): number {
  const tree = (folder: string) => pathKey(folder).replace(/\\/g, '/').replace(/\/$/, '')
  const covered = new Map<string, number>()
  for (const { path, bytes } of [...checkouts, ...builds]) {
    if (bytes === undefined) continue
    const key = tree(path) + '/'
    covered.set(key, Math.max(covered.get(key) ?? 0, bytes))
  }
  // An output folder can be listed twice across projects or be inside an already measured worktree.
  // Use the larger of the parent measurement and the subtotal of its separately measured children.
  const folderStack: { key: string; bytes: number; children: number }[] = []
  let total = 0
  const closeFolder = () => {
    const folder = folderStack.pop()!
    const bytes = Math.max(folder.bytes, folder.children)
    const parent = folderStack.at(-1)
    if (parent) parent.children += bytes
    else total += bytes
  }
  for (const key of [...covered.keys()].sort()) {
    while (folderStack.length && !key.startsWith(folderStack.at(-1)!.key)) closeFolder()
    folderStack.push({ key, bytes: covered.get(key)!, children: 0 })
  }
  while (folderStack.length) closeFolder()
  const checkoutBytes = checkouts.reduce((sum, item) => sum + (item.bytes ?? 0), 0)
  return Math.max(0, total - checkoutBytes)
}

export interface WorkspaceInventory {
  checkedAt: number | null
  checkouts: Checkout[]
  complete: boolean
  additionalBuildBytes?: number
}

export interface WorkspaceRequest {
  repository: string
  destination: string
  requestId: string
  bytes: number
}

interface WorkspaceAdmissionDeps {
  inventory(verifyRegistrations: boolean): Promise<WorkspaceInventory>
  checkouts(repository: string): Promise<string[]>
  space(destination: string): Promise<{ resolved?: string; volume: string; free: number; total: number }>
  pathKey(path: string): string
  now?(): number
}

export type WorkspaceAdmission = { ok: true } | { ok: false; reason: string }
const unavailable: WorkspaceAdmission = { ok: false, reason: 'Evani could not verify the requested checkout or the free space on its drive. Check the destination and try again.' }
const RESERVATION_MAX_MS = 15 * 60_000

// The all-project inventory is a report, never a prerequisite for work. Use the actual destination
// volume and account for simultaneous writes there until Git has finished allocating the space.
export function createWorkspaceAdmission(d: WorkspaceAdmissionDeps) {
  const pending = new Map<string, WorkspaceRequest & { until: number; volume: string }>()
  const now = d.now ?? Date.now
  let turn = Promise.resolve()

  function expire() {
    const at = now()
    for (const [id, request] of pending) if (request.until <= at) pending.delete(id)
  }

  async function report(verifyRegistrations = true) {
    const inventory = await d.inventory(verifyRegistrations)
    const measured = new Map(inventory.checkouts.map((item) => [d.pathKey(item.path), item.bytes]))
    const measuredCheckoutBytes = [...measured.values()].reduce<number>((sum, value) => sum + (value ?? 0), 0)
    const measuredBuildBytes = inventory.additionalBuildBytes ?? 0
    const measuredBytes = measuredCheckoutBytes + measuredBuildBytes
    expire()
    const reservedBytes = [...pending.values()].reduce((sum, r) => sum + r.bytes, 0)
    return { ...inventory, budgetBytes: null, measuredBytes, measuredCheckoutBytes, measuredBuildBytes, reservedBytes }
  }

  async function check(request: WorkspaceRequest, reserve: boolean): Promise<WorkspaceAdmission> {
    try {
      if (!Number.isSafeInteger(request.bytes) || request.bytes < 0 || !request.repository || !request.destination || (reserve && !request.requestId)) return unavailable
      expire()
      const repository = d.pathKey(request.repository)
      const copies = await d.checkouts(request.repository)
      const { volume, free, total, resolved = request.destination } = await d.space(request.destination)
      if (!volume || !Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(free) || free < 0 || free > total) return unavailable
      const destination = d.pathKey(resolved)
      if (pending.has(request.requestId) || [...pending.values()].some(r => d.pathKey(r.destination) === destination || d.pathKey(r.repository) === repository)) {
        return { ok: false, reason: 'A checkout is being prepared for this repository or destination. Retry when creation finishes.' }
      }
      const requested = d.pathKey(request.destination)
      if (copies.some(copy => d.pathKey(copy) === destination || d.pathKey(copy) === requested)) {
        return { ok: false, reason: 'Git already has a working copy at this destination. Choose a new folder.' }
      }
      const reserved = [...pending.values()].reduce((sum, r) => sum + (r.volume === volume ? r.bytes : 0), 0)
      const keep = Math.max(COPY_FREE_MIN_BYTES, total * COPY_FREE_MIN_SHARE)
      if (free - reserved - request.bytes < keep) {
        const gib = (n: number) => (n / 1024 ** 3).toFixed(1)
        return { ok: false, reason: `Not enough free space on the checkout drive. ${gib(free)} GiB free, ${gib(reserved + request.bytes)} GiB needed for pending copies and ${gib(keep)} GiB must stay free.` }
      }
      if (reserve) pending.set(request.requestId, { ...request, destination: resolved, until: now() + RESERVATION_MAX_MS, volume })
      return { ok: true }
    } catch { return unavailable }
  }

  return {
    report,
    preview(request: WorkspaceRequest): Promise<WorkspaceAdmission> { return turn.then(() => check(request, false)) },
    admit(request: WorkspaceRequest): Promise<WorkspaceAdmission> {
      const next = turn.then(() => check(request, true))
      turn = next.then(() => undefined, () => undefined)
      return next
    },
    settle(requestId: string) {
      // Completed or partial files already reduce the next live free-space reading.
      pending.delete(requestId)
    }
  }
}
