// Evani.commons: what the bridge (index.ts, step A-12) stands on in the running app, as three small adapters:
//
//   hostOver(call)    the starter's helper host, over Evani.App's own helper host (tabAbilitiesCore.ts `call`): the
//                     only place a commons helper is started, woken or stopped
//   gitRepo(dir, run) the project's repository, as far as a build's proof is checked against it (read only); `run` is
//                     Evani.App's own git runner (src/main/git.ts gitRunIn), so no git is started here
//   siteOver(client)  Evani.app as the hand-in and sync see it (site.ts CommonsSite), over the signed-in library client
//
// No Electron here; tests give each a stand-in for what is under it.

import { ROUND_GREP } from './adopt.ts'
import type { FlowRepo } from './index.ts'
import type { CommonsSite, SiteReply, SiteUpload } from './site.ts'
import type { HostRefusal, HostStart, HostStarted, HostState, StarterHost } from './starter.ts'
import { HOST_FAILED } from './starter.ts'

// One call of the helper host for the Evani.commons tab in one project.
export type AbilityReply = { result: unknown } | { error: { code: number; message: string; data?: Record<string, unknown> } }
export type AbilityCall = (method: string, params: Record<string, unknown>) => Promise<AbilityReply>

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
// The host's answer for a helper it has no record of (customTabs.ts RPC.invalidParams).
const INVALID_PARAMS = -32602
const numberOf = (column: string): number => Number(column.slice(column.lastIndexOf(':') + 1))

function refusalOf(r: Extract<AbilityReply, { error: unknown }>): HostRefusal {
  const data = isObj(r.error.data) ? r.error.data : {}
  return {
    ok: false,
    code: typeof r.error.code === 'number' ? r.error.code : HOST_FAILED,
    words: typeof r.error.message === 'string' && r.error.message ? r.error.message : 'The helper host refused',
    ...(typeof data.reason === 'string' ? { reason: data.reason } : {}),
    ...(typeof data.agentId === 'string' && data.agentId ? { agentId: data.agentId } : {}),
    ...(typeof data.carrier === 'string' && data.carrier ? { carrier: data.carrier } : {}),
    ...(typeof data.retryAfterMs === 'number' ? { retryAfterMs: data.retryAfterMs } : {}),
    ...(data.usage === true || data.reason === 'room' ? { usage: true } : {})
  }
}
function startedOf(r: AbilityReply, fallback: string): HostStarted | HostRefusal {
  if ('error' in r) return refusalOf(r)
  const v = isObj(r.result) ? r.result : {}
  const agentId = typeof v.agentId === 'string' && v.agentId ? v.agentId : fallback
  if (!agentId) return { ok: false, code: HOST_FAILED, words: 'The helper host answered without the helper’s id' }
  return { ok: true, agentId, ...(typeof v.state === 'string' ? { state: v.state } : {}), ...(v.duplicate === true ? { duplicate: true } : {}), ...(v.columnLive === true ? { columnLive: true as const } : {}), ...(v.reused === true ? { reused: true as const } : {}) }
}

export function hostOver(call: AbilityCall): StarterHost {
  const ask = async (method: string, params: Record<string, unknown>): Promise<AbilityReply> => {
    try {
      return await call(method, params)
    } catch (error) {
      return { error: { code: HOST_FAILED, message: `The helper host could not be asked: ${String((error as Error)?.message ?? error).slice(0, 200)}` } }
    }
  }
  return {
    async start(spec: HostStart) {
      const n = numberOf(spec.column)
      return startedOf(
        await ask('evani/agents/start', {
          title: spec.title,
          brief: spec.brief,
          role: spec.role,
          requestId: spec.requestId,
          placement: spec.placement,
          // One Threads row per column: its helpers (author, reviewer, each one's replacements) sit under it.
          parent: { key: `cc-${n}`, title: `Evani.commons column ${n}` },
          ...(spec.continues ? { continues: spec.continues } : {}),
          // A fresh start's own name, so the host's one helper per kind never wakes the seat's earlier helper for it.
          ...(spec.key ? { key: spec.key } : {}),
          ...(spec.worker ? { worker: spec.worker } : {}),
          ...(spec.topic ? { topic: spec.topic } : {}),
          // 2 Dec 2026: a seat on a ChatGPT or model provider's model (workshopModels.ts), on the account that runs it. The
          // tab's own gate decides as for any start (an account that spends money asks the owner first).
          ...(spec.route ? { account: spec.route.account, ...(spec.route.model ? { model: spec.route.model } : {}), ...(spec.route.effort ? { effort: spec.route.effort } : {}) } : {}),
          // 4 Dec 2026: a Claude seat moved to another account of the owner's Claude bundle with room for its model (starter.ts
          // moveSeat). A Claude subscription joins the tab's run with no card; it never names an OpenAI or paid account.
          ...(!spec.route && spec.account ? { account: spec.account } : {})
        }),
        ''
      )
    },
    async wake(agentId: string, text: string) {
      return startedOf(await ask('evani/agents/send', { agentId, text }), agentId)
    },
    async stop(agentId: string) {
      const r = await ask('evani/agents/stop', { agentId })
      return 'error' in r ? refusalOf(r) : { ok: true }
    },
    // The host's own look at the helper (agents.status): its Threads row says working, done, stopped or failed. A helper
    // this tab never started (or has no row for any more) is gone; anything else the host cannot say is unknown, never an end.
    async state(agentId: string): Promise<HostState> {
      const r = await ask('evani/agents/status', { agentId })
      if ('error' in r) return r.error.code === INVALID_PARAMS ? { state: 'ended', cause: 'gone' } : { state: 'unknown' }
      const v = isObj(r.result) ? r.result : {}
      const cause = typeof v.cause === 'string' ? v.cause : undefined
      // The helper type it runs on (agents.status's `worker`): a seat moved to another model or effort lets it go.
      const worker = typeof v.worker === 'string' && v.worker !== '' ? { worker: v.worker } : {}
      if (v.state === 'working' || v.state === 'starting') return { state: 'working', ...worker }
      if (v.state === 'done') return { state: 'idle', ...worker }
      if (v.state === 'stopped' || v.state === 'failed') return { state: 'ended', ...(cause ? { cause } : {}), ...worker }
      return { state: 'unknown', ...worker }
    }
  }
}

// ---- The repository ----
const COMMIT_RE = /^[0-9a-f]{40}$/
// One git command in a folder: its exit code and what it printed. Evani.App gives its own runner (git.ts), which keeps
// an inherited GIT_DIR or GIT_WORK_TREE from sending the command to another repository and ends it after a time limit.
export type GitRun = (dir: string, args: string[]) => Promise<{ code: number | null; out: string }>
// Read only: it never checks out, fetches or writes anything.
export function gitRepo(dir: string, run: GitRun): FlowRepo {
  const git = (folder: string, args: string[]): ReturnType<GitRun> => run(folder, args).catch(() => ({ code: null, out: '' }))
  return {
    async commit(sha) {
      return COMMIT_RE.test(sha) && (await git(dir, ['cat-file', '-e', `${sha}^{commit}`])).code === 0
    },
    async ancestor(base, commit) {
      return COMMIT_RE.test(base) && COMMIT_RE.test(commit) && (await git(dir, ['merge-base', '--is-ancestor', base, commit])).code === 0
    },
    async files(base, commit) {
      if (!COMMIT_RE.test(base) || !COMMIT_RE.test(commit)) return null
      const r = await git(dir, ['diff-tree', '-r', '--no-renames', '-z', base, commit])
      if (r.code !== 0) return null
      // ":<mode> <mode> <blob before> <blob after> <status>" NUL "<path>" NUL, for each file.
      const parts = r.out.split('\0')
      const out: Record<string, string> = {}
      for (let i = 0; i + 1 < parts.length; i += 2) {
        const m = /^:\d+ \d+ [0-9a-f]{40} ([0-9a-f]{40}) [A-Z]/.exec(parts[i])
        if (!m || !parts[i + 1]) return null
        out[parts[i + 1]] = m[1]
      }
      return out
    },
    async mergeBase(a, b) {
      if (!COMMIT_RE.test(a) || !COMMIT_RE.test(b)) return null
      const r = await git(dir, ['merge-base', a, b])
      const sha = r.out.trim()
      return r.code === 0 && COMMIT_RE.test(sha) ? sha : null
    },
    async roundCommits(column) {
      if (!Number.isInteger(column) || column < 1 || column > 100_000) return []
      const r = await git(dir, ['log', '--all', '--fixed-strings', `--grep=${ROUND_GREP(column)}`, '--format=%H%x09%cI%x09%s', '-n', '500'])
      if (r.code !== 0) return []
      return r.out
        .split(/\r?\n/)
        .map((l) => l.split('\t'))
        .filter((p) => p.length >= 3 && COMMIT_RE.test(p[0]))
        .map((p) => ({ commit: p[0], at: p[1], subject: p.slice(2).join(' ') }))
    },
    async head() {
      const r = await git(dir, ['rev-parse', 'HEAD'])
      const sha = r.out.trim()
      return r.code === 0 && COMMIT_RE.test(sha) ? sha : null
    },
    async joinedFrom(commit) {
      if (!COMMIT_RE.test(commit) || (await git(dir, ['merge-base', '--is-ancestor', commit, 'HEAD'])).code !== 0) return null
      const shas = (out: string): string[] => out.split(/\r?\n/).filter((x) => COMMIT_RE.test(x))
      const parentOf = async (c: string): Promise<string | null> => {
        const r = await git(dir, ['rev-parse', '--verify', '--quiet', `${c}^1`])
        const sha = r.out.trim()
        return r.code === 0 && COMMIT_RE.test(sha) ? sha : null
      }
      // The main line since the commit (newest first), and every commit that holds it: the oldest of the main line that
      // holds it is where it joined (2026-11-24, column 77: "Join asset-studio/col77-… into m1-foundation").
      const line = await git(dir, ['rev-list', '--first-parent', `${commit}..HEAD`])
      const holders = await git(dir, ['rev-list', '--ancestry-path', `${commit}..HEAD`])
      if (line.code !== 0 || holders.code !== 0) return null
      const after = new Set(shas(holders.out))
      const main = shas(line.out)
      let joined: string | null = null
      for (let i = main.length - 1; i >= 0 && joined === null; i--) if (after.has(main[i])) joined = main[i]
      // Made on the main line itself (or the branch is at it): its own parent is where its work started.
      const before = joined === null ? null : await parentOf(joined)
      if (joined === null || before === null || before === commit) return parentOf(commit)
      const r = await git(dir, ['merge-base', before, commit])
      const sha = r.out.trim()
      return r.code === 0 && COMMIT_RE.test(sha) && sha !== commit ? sha : null
    },
    async blob(commit, file) {
      if (!COMMIT_RE.test(commit) || typeof file !== 'string' || file === '' || file.startsWith('-') || file.includes('..')) return null
      const r = await git(dir, ['rev-parse', '--verify', '--quiet', `${commit}:${file}`])
      const id = r.out.trim()
      return r.code === 0 && /^[0-9a-f]{40}$/.test(id) ? id : null
    },
    async branch() {
      const r = await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])
      const name = r.out.trim()
      return r.code === 0 && name && name !== 'HEAD' ? name : 'main'
    }
  }
}

// ---- Evani.app ----
// What the library client gives the flow (src/main/evaniPlatformCore.ts): each of these answers, and never throws.
export interface RawSite {
  // One request. `/v1/public/…` is asked unsigned; everything else as the signed-in account. Status 0: unreachable;
  // 401: nobody is signed in.
  commonsRequest(method: string, path: string, o?: { body?: unknown; query?: Record<string, string>; headers?: Record<string, string> }): Promise<SiteReply>
  commonsPut(upload: SiteUpload, bytes: Buffer): Promise<boolean>
  // A file of the website: one of its own paths, or a transfer link it gave. null: not there, unreachable, or too big.
  commonsFile(url: string, maxBytes: number): Promise<Buffer | null>
}
export function siteOver(client: () => RawSite | null): CommonsSite {
  return {
    async request(method, path, body, query, headers) {
      const c = client()
      if (c === null) return { status: 0, data: null }
      try {
        return await c.commonsRequest(method, path, { ...(body === undefined ? {} : { body }), ...(query ? { query } : {}), ...(headers ? { headers } : {}) })
      } catch {
        return { status: 0, data: null }
      }
    },
    async put(upload, bytes) {
      const c = client()
      if (c === null) return false
      try {
        return (await c.commonsPut(upload, bytes)) === true
      } catch {
        return false
      }
    },
    async download(url, maxBytes) {
      const c = client()
      if (c === null) return null
      try {
        return await c.commonsFile(url, maxBytes)
      } catch {
        return null
      }
    }
  }
}
