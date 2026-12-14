// The project-work exception to the orchestrator's delegation rule. An owner message can
// narrow the route, but neither a prompt nor tool arguments can grant it. The
// native hook still runs every permission, folder, journal and safety check.
import { greetingOnly, continuationOnly } from '../shared/conversationIntent'
import { directProject } from '../shared/directProjectWork'
import type { PermissionMark } from '../shared/jobPermission'
import type { PeerThreadsResult } from '../shared/peerThreads'
import type { Project, Settings } from '../shared/types'
import type { SendOptions } from './chat'
import type { RequestById } from './completionRequestBridge'

const reads = new Set(['Read', 'Grep', 'Glob'])
const changes = new Set(['Edit', 'Write', 'MultiEdit', 'Bash', 'PowerShell'])
export const projectStep = (tool: string) => reads.has(tool) || changes.has(tool)

export interface DirectInput {
  project: Project
  settings: Settings
  options: SendOptions
  request?: RequestById
  mark?: PermissionMark | null
  current: PermissionMark | null
  engineered: boolean
}

export function ownerProjectWork({ project: p, settings, options: o, request, mark, current, engineered }: DirectInput): boolean {
  if (!directProject(p, settings) || engineered || o.owner !== 'chat' || o.auto || o.resume || o.recoveryOf ||
      o.thread !== undefined || o.continueWorkerModelJob || o.revisionUpdate || o.safeguardAttempt || o.continueQQTask ||
      o.qqTaskId || !o.submissionId || !o.workerModelJob || !request || request.suspended || request.qqTaskId) return false
  const { submissionId, projectId, text } = request.request
  const job = o.workerModelJob
  if (submissionId !== o.submissionId || projectId !== p.id || request.workerModelJob !== job ||
      p.workerModelJobs?.[job]?.length !== 0 || p.workerAccountJobs?.[job]?.length !== 0) return false
  if (!mark || !current || mark.job || mark.mode !== current.mode || mark.ceo !== current.ceo ||
      !['default', 'acceptEdits', 'bypassPermissions'].includes(mark.mode)) return false
  if (!text.trim() || text.trimStart().startsWith('/') || greetingOnly(text) || continuationOnly(text)) return false
  // Keep explicit handoffs and consequential operations on the managed path.
  return !/\b(?:delegate|run_worker|(?:use|assign to|run (?:on|with)) (?:a |the )?(?:worker|agent|subagent|opus|sonnet|haiku|fable|codex|astra|claude|gpt|account)|independent review|code review|qqloop|deploy|publish|release to|push to|production migration)\b|^(?:worker|usage account):/im.test(text)
}

// Only a complete, empty working-thread list from each linked PC means clear.
// The payload is untrusted data and never goes into a prompt.
export function peersClear(result: PeerThreadsResult): boolean {
  return result.state === 'ok' && result.pcs.length > 0 &&
    result.pcs.every(pc => pc.state === 'answered' && !pc.isError && pc.text?.trim() === '[]')
}

export interface DirectTurn {
  identity: object
  busy: boolean
  readOnly?: boolean
}
type LiveTurn = (projectId: string) => DirectTurn | undefined
type PeerCheck = (projectId: string) => Promise<PeerThreadsResult> | null
let live: LiveTurn | undefined
let peers: PeerCheck | undefined
export function bindDirectWork(source: LiveTurn): () => void {
  const previous = live
  live = source
  return () => { if (live === source) live = previous }
}
export function bindDirectPeers(source: PeerCheck): () => void {
  const previous = peers
  peers = source
  return () => { if (peers === source) peers = previous }
}

// Repeated permission callbacks for the same turn share a single peer lookup.
// A new turn always rechecks. Projects without sync don't make a network call.
const checks = new WeakMap<object, { at: number; clear: Promise<boolean> }>()
const writing = new WeakSet<object>()
export function directWorkActive(projectId: string): boolean {
  const turn = live?.(projectId)
  return !!turn && writing.has(turn.identity)
}

export async function directWorkDecision(projectId: string | undefined, tool: string): Promise<string | null | undefined> {
  if (!projectId || !projectStep(tool) || !live) return undefined
  try {
    const turn = live(projectId)
    if (!turn) return undefined
    if (reads.has(tool)) return null
    if (turn.readOnly) return 'This request is for advice only. Answer without changing the project or launching work.'
    if (turn.busy) return 'Another task is working in this project. Coordinate with its worker or delegate in a separate work copy.'
    if (!peers) return undefined
    // Let a peer's incoming query see this writer before awaiting its own reply.
    writing.add(turn.identity)
    let check = checks.get(turn.identity)
    if (!check || Date.now() - check.at > 30_000) {
      const lookup = peers(projectId)
      if (!lookup) return null
      check = { at: Date.now(), clear: lookup.then(peersClear).catch(() => false) }
      checks.set(turn.identity, check)
    }
    if (!await check.clear) {
      writing.delete(turn.identity)
      return 'The other PC may be working here. Check its threads and delegate in a separate work copy.'
    }
    const now = live(projectId)
    if (!now || now.identity !== turn.identity || now.busy || now.readOnly) return 'This request changed during the project check. Recheck the current request.'
    return null
  } catch {
    return 'Evani could not verify this project request for direct work. Use a worker.'
  }
}
