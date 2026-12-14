// Evani.Map's "What is this?" behind the window's two calls (src/shared/evaniMapWhat.ts has the rules): the facts for
// one item gathered from the map that is already read (no deep scan, no file contents), the answer desk, and "Look into
// it" acting only on an issue this side found itself. Electron-free (tests/evaniMapWhat.test.mjs); the app's own
// wiring is evaniMapWhat.ts.

import type { MapAnswer, MapClusterDetail, MapStatus } from '../shared/evaniMap'
import { cleanWhatTarget, createLookDesk, createWhatDesk, type MapLookResult, type MapWhatAnswer, type MapWhatContext, type MapWhatTarget } from '../shared/evaniMapWhat'

export interface MapWhatDeps {
  status(projectId: string): Promise<MapStatus>
  cluster(projectId: string, id: number): Promise<MapClusterDetail | null>
  ask(projectId: string, query: { query: 'explain' | 'references' | 'report'; target?: string; limit?: number }): Promise<MapAnswer>
  /** The project's open next steps (title and detail). */
  openSteps(projectId: string): { title: string; detail: string }[]
  /** The project's helpers that failed lately (their task and plain reason). */
  recentFailures(projectId: string): { task: string; reason: string }[]
  /** The one-off AI question (no tools, Claude bundle only); resolves with the reply's text. */
  model(projectId: string, q: { system: string; prompt: string }): Promise<string>
  /** Start the read-only helper through the app's own start path. */
  startHelper(projectId: string, o: { title: string; brief: string; key: string }): Promise<{ ok: true; agentId: string } | { ok: false; error: string }>
  helperRunning(projectId: string, agentId: string): boolean
  now?: () => number
}

const base = (p: string): string => p.slice(p.lastIndexOf('/') + 1)
const stem = (p: string): string => base(p).replace(/\.[^.]+$/, '')
// A step, failure or link that names the item: by its full name, its file name or its stem (3+ letters).
function naming(words: string[]): (text: string) => boolean {
  const needles = [...new Set(words.filter((w) => w && w.length >= 3).map((w) => w.toLowerCase()))]
  return (text) => {
    const t = text.toLowerCase()
    return needles.some((n) => t.includes(n))
  }
}

/** The facts for one item, from the map already read: a few names and numbers, never a file's contents. */
export async function gatherWhatContext(d: Pick<MapWhatDeps, 'cluster' | 'ask' | 'openSteps' | 'recentFailures'>, projectId: string, target: MapWhatTarget): Promise<MapWhatContext> {
  const report = await d.ask(projectId, { query: 'report' }).catch(() => null)
  const unresolved = report && report.ok && report.kind === 'report' ? report.unresolved : []
  const ctx: MapWhatContext = { target, known: { brokenLinks: [], nextSteps: [], recentErrors: [] } }
  let names: string[] = []
  if (target.kind === 'group') {
    const detail = await d.cluster(projectId, target.id)
    if (!detail || detail.cluster.id !== target.id) throw new Error('That group is no longer on the map. Press Update now, then try again.')
    const members = new Set(detail.files.map((f) => f.path))
    const broken = unresolved.filter((u) => members.has(u.path)).map((u) => `${u.path} → ${u.spec}`)
    ctx.group = {
      label: detail.cluster.label,
      files: detail.total,
      share: detail.cluster.rank,
      topFiles: detail.files.slice(0, 12).map((f) => f.path),
      neighbours: (detail.cluster.links ?? []).slice(0, 6).map((l) => l.label),
      unresolved: broken
    }
    ctx.known.brokenLinks = broken
    names = [detail.cluster.label, base(detail.cluster.label), ...detail.files.slice(0, 6).map((f) => stem(f.path))]
  } else {
    const [explain, refs] = await Promise.all([d.ask(projectId, { query: 'explain', target: target.key }), d.ask(projectId, { query: 'references', target: target.key, limit: 8 }).catch(() => null)])
    if (!explain.ok) throw new Error(explain.reason === 'ambiguous' || explain.reason === 'not-found' ? 'The map can’t find that any more. Press Update now, then try again.' : 'The map can’t answer just now. Try again in a moment.')
    if (explain.kind !== 'explain') throw new Error('The map can’t answer just now. Try again in a moment.')
    const total = refs && refs.ok && refs.kind === 'references' ? refs.total : explain.referrers.length
    const at = explain.target.path
    const broken = unresolved.filter((u) => u.path === at).map((u) => `${u.path} → ${u.spec}`)
    ctx.thing = {
      key: explain.target.key,
      kind: explain.target.kind,
      usedBy: total,
      users: explain.referrers.slice(0, 8).map((r) => r.path),
      uses: explain.uses.slice(0, 8).map((u) => u.to?.key ?? u.spec),
      ...(explain.cluster ? { group: explain.cluster.label } : {}),
      unresolved: broken
    }
    ctx.known.brokenLinks = broken
    names = [explain.target.name, at ? base(at) : '', at ? stem(at) : '']
  }
  const names2 = naming(names)
  ctx.known.nextSteps = d
    .openSteps(projectId)
    .filter((s) => names2(`${s.title} ${s.detail}`))
    .slice(0, 5)
    .map((s) => s.title)
  ctx.known.recentErrors = d
    .recentFailures(projectId)
    .filter((f) => names2(`${f.task} ${f.reason}`))
    .slice(0, 5)
    .map((f) => `${f.task}: ${f.reason}`)
  return ctx
}

export function createMapWhat(d: MapWhatDeps) {
  const desk = createWhatDesk({
    stamp: async (projectId) => {
      const s = await d.status(projectId)
      return `${s.rev}:${s.updatedAt}`
    },
    context: (projectId, target) => gatherWhatContext(d, projectId, target),
    ask: (projectId, q) => d.model(projectId, q),
    ...(d.now ? { now: d.now } : {})
  })
  const looks = createLookDesk({ start: d.startHelper, running: d.helperRunning })
  return {
    /** The window's "What is this?" (again: "Ask again"). */
    async explain(projectId: string, rawTarget: unknown, again = false): Promise<MapWhatAnswer> {
      const target = cleanWhatTarget(rawTarget)
      if (!target) return { ok: false, error: 'Evani.Map didn’t understand what was picked.' }
      const s = await d.status(projectId).catch(() => null)
      if (!s || s.state === 'off') return { ok: false, error: 'Evani.Map is switched off in Settings.' }
      return desk.explain(projectId, target, { again })
    },
    /**
     * The owner's "Look into it": one read-only helper for that item, only for an issue this side found and remembered
     * (nothing the window sends can claim one), and never a second while the first runs.
     */
    async lookInto(projectId: string, rawTarget: unknown): Promise<MapLookResult> {
      const target = cleanWhatTarget(rawTarget)
      if (!target) return { ok: false, error: 'Evani.Map didn’t understand what was picked.' }
      const kept = desk.keptOf(projectId, target)
      if (!kept?.issue) return { ok: false, error: 'Nothing was spotted here to look into. Ask "What is this?" again first.' }
      return looks.look(projectId, target, kept.issue, kept.ctx)
    }
  }
}
