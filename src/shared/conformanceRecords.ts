// Stage 6 T11 (docs/refactor/stage6-tools.md 7.4 and T11 (1)): the conformance records. One record per engine and model
// family, each from one source: `scripted` (the build's own `npm run tools:conformance`, Evani-side only), `smoke` (the
// post-update check: the build's own runtimes against stand-in models in the hidden copy) or `live` (a real model's run of
// the same jobs, only on the owner's request). The newest record of a family and source wins. Only `live` records speak for a
// model; a known gap is Evani-side and never marks a model (its job is kept, flagged `gap`, and doesn't count).
// The 2026-10-28 Evani Cloud live test (capabilities.ts CLOUD_LIVE_TESTS) seeds the first live records.
//
// Pure: no fs, no Electron. The store is src/main/conformanceStore.ts; start routing reads it through conformanceRouting.ts.

import { CLOUD_LIVE_TESTS, cloudModelKey, type Engine, type LiveTest } from './capabilities'

export type ConformanceSource = 'scripted' | 'smoke' | 'live'
export const SOURCES: readonly ConformanceSource[] = ['scripted', 'smoke', 'live']

// The smoke's jobs (T11 (3), MODELS-050's kinds of tool): plan and report, a decision card, ask the orchestrator, find a tool it
// wasn't shown, a report in prose, and the keys list. Their ids are the shared test jobs' (tests/conformance/jobs.mjs).
export const SMOKE_JOBS: readonly { id: string; title: string }[] = [
  { id: 'J1', title: 'plan and report' },
  { id: 'J2', title: 'a decision card' },
  { id: 'J6', title: 'ask the orchestrator' },
  { id: 'J14', title: 'find a tool it wasn’t shown' },
  { id: 'J16', title: 'a report in prose' },
  { id: 'keys', title: 'the keys list' }
]

export interface JobResult {
  id: string
  pass: boolean
  gap?: boolean // an Evani-side known gap: never marks the model
  note?: string // what differed, in a few words (never a prompt, a card's words or a secret)
}

export interface ConformanceRecord {
  engine: Engine
  family: string // familyOf(): what the record speaks for
  model?: string // the model it ran on (a stand-in for the smoke)
  server?: string // a model of the owner's own: its server
  source: ConformanceSource
  at: string // when it ran (ISO)
  runtime?: string // the runtime and its version: "Claude Code 2.1.302", "codex-cli 0.130.0 (app-server)"
  jobs: JobResult[]
  context?: number // tokens the run used, when measured
  note?: string
}

const lower = (s: string | undefined) => String(s ?? '').trim().toLowerCase()

/**
 * The family a model's record speaks for: Claude by family (opus, sonnet, haiku); OpenAI by model id (a dated build counts as
 * its model); each Evani Cloud model by its one key; each model of the owner's own by server and model.
 */
export function familyOf(engine: Engine, model: string | undefined, server?: string): string {
  const m = lower(model)
  if (engine === 'claude') return /opus/.test(m) ? 'opus' : /sonnet/.test(m) ? 'sonnet' : /haiku/.test(m) ? 'haiku' : m || 'claude'
  if (engine === 'codex') return m.replace(/^codex\s+/, '').replace(/-\d{4}-?\d{2}-?\d{2}$/, '') || 'openai'
  if (engine === 'cloud') return cloudModelKey(model) || m || 'cloud'
  return `${lower(server) || 'server'}/${m || 'model'}`
}

export const recordKey = (r: Pick<ConformanceRecord, 'engine' | 'family' | 'source'>): string => `${r.engine}:${r.family}:${r.source}`

const ENGINES: readonly Engine[] = ['claude', 'codex', 'local', 'cloud']
const isoOk = (s: unknown): s is string => typeof s === 'string' && Number.isFinite(Date.parse(s))

/** A saved list read leniently: anything that isn't a whole record is left out. */
export function parseRecords(raw: unknown): ConformanceRecord[] {
  const list = Array.isArray((raw as { records?: unknown })?.records) ? (raw as { records: unknown[] }).records : Array.isArray(raw) ? raw : []
  const out: ConformanceRecord[] = []
  for (const r of list as Partial<ConformanceRecord>[]) {
    if (!r || typeof r !== 'object' || !ENGINES.includes(r.engine as Engine) || !SOURCES.includes(r.source as ConformanceSource) || !isoOk(r.at) || typeof r.family !== 'string' || !r.family) continue
    const jobs = (Array.isArray(r.jobs) ? r.jobs : []).filter((j): j is JobResult => !!j && typeof j.id === 'string' && typeof j.pass === 'boolean').map((j) => ({ id: j.id, pass: j.pass, ...(j.gap ? { gap: true } : {}), ...(typeof j.note === 'string' && j.note ? { note: j.note.slice(0, 200) } : {}) }))
    out.push({
      engine: r.engine as Engine, family: r.family, source: r.source as ConformanceSource, at: r.at, jobs,
      ...(typeof r.model === 'string' && r.model ? { model: r.model } : {}),
      ...(typeof r.server === 'string' && r.server ? { server: r.server } : {}),
      ...(typeof r.runtime === 'string' && r.runtime ? { runtime: r.runtime } : {}),
      ...(Number.isFinite(r.context) && (r.context as number) > 0 ? { context: r.context } : {}),
      ...(typeof r.note === 'string' && r.note ? { note: r.note.slice(0, 300) } : {})
    })
  }
  return out
}

/** The list with `add` merged in: the newest record of each family and source wins (an older one never replaces a newer). */
export function mergeRecords(list: readonly ConformanceRecord[], add: readonly ConformanceRecord[]): ConformanceRecord[] {
  const by = new Map<string, ConformanceRecord>()
  for (const r of [...list, ...add]) {
    const k = recordKey(r)
    const had = by.get(k)
    if (!had || Date.parse(r.at) >= Date.parse(had.at)) by.set(k, r)
  }
  return [...by.values()].sort((a, b) => recordKey(a).localeCompare(recordKey(b)))
}

/** Every job that isn't an Evani-side known gap passed (a record with no counted job proves nothing: not passed). */
export function recordPassed(r: Pick<ConformanceRecord, 'jobs'>): boolean {
  const counted = r.jobs.filter((j) => !j.gap)
  return counted.length > 0 && counted.every((j) => j.pass)
}

const jobTitle = (id: string) => SMOKE_JOBS.find((j) => j.id === id)?.title ?? id

/** "5 of 6 jobs (a decision card failed)" */
export function recordLine(r: Pick<ConformanceRecord, 'jobs'>): string {
  const counted = r.jobs.filter((j) => !j.gap)
  const failed = counted.filter((j) => !j.pass)
  const gaps = r.jobs.length - counted.length
  return `${counted.length - failed.length} of ${counted.length} jobs${failed.length ? ` (${failed.map((j) => `${jobTitle(j.id)} failed${j.note ? `: ${j.note}` : ''}`).join('; ')})` : ''}${gaps ? `, ${gaps} known gap${gaps === 1 ? '' : 's'}` : ''}`
}

/** The newest live record of a model's family, as the capability record's live test; null when there is none. */
export function liveTestOf(records: readonly ConformanceRecord[], engine: Engine, model: string | undefined, server?: string): LiveTest | null {
  const family = familyOf(engine, model, server)
  let best: ConformanceRecord | null = null
  for (const r of records) if (r.source === 'live' && r.engine === engine && r.family === family && (!best || Date.parse(r.at) > Date.parse(best.at))) best = r
  if (!best) return null
  const passed = recordPassed(best)
  return { at: best.at.slice(0, 10), result: passed ? 'works' : 'fails', note: best.note || (passed ? recordLine(best) : `its helper jobs failed: ${recordLine(best)}`) }
}

// Stage 6 T11b: the first `npm run tools:smoke-live` run (2026-10-30, the owner's go): Claude Haiku 4.5 at low effort on the
// owner's own Claude account, the smoke's five jobs and key_list, all six passing in 26 s (304 043 tokens, nearly all of them
// read from the prompt cache).
export const LIVE_SMOKE_SEEDS: readonly ConformanceRecord[] = [
  {
    engine: 'claude', family: 'haiku', model: 'claude-haiku-4-5', source: 'live', at: '2026-10-30T21:44:53.189Z', runtime: 'Claude Code 2.1.302', context: 304_043,
    jobs: [
      { id: 'keys', pass: true },
      { id: 'J1', pass: true, note: 'submit_report not offered (tools.reports is not on): the report came as prose (J16)' },
      { id: 'J2', pass: true },
      { id: 'J6', pass: true },
      { id: 'J14', pass: true, note: 'in its list' },
      { id: 'J16', pass: true }
    ]
  }
]

/** The first live records: the 2026-10-28 Evani Cloud live test (and DeepSeek's gateway check of 2026-10-19), and T11b's live smoke. */
export function seedRecords(): ConformanceRecord[] {
  return [
    ...Object.entries(CLOUD_LIVE_TESTS).map(([id, t]) => ({
      engine: 'cloud' as const, family: cloudModelKey(id), model: id, source: 'live' as const, at: `${t.at}T12:00:00.000Z`, runtime: 'Claude Code through the Evani Cloud proxy',
      // The worker tool test's six steps, as one job: it worked, or failed at its first request.
      jobs: [{ id: 'live-test', pass: t.result === 'works', note: t.note }],
      note: t.note
    })),
    ...LIVE_SMOKE_SEEDS.map((r) => ({ ...r, jobs: r.jobs.map((j) => ({ ...j })) }))
  ]
}

/** Which engines the owner uses, from EVANI_SMOKE_ENGINES ("claude,codex"); null when the updater didn't say. */
export function enginesInUse(env: string | undefined): Engine[] | null {
  if (env === undefined || env === null) return null
  const list = String(env).split(/[\s,]+/).map((x) => x.trim().toLowerCase()).filter((x): x is Engine => (ENGINES as readonly string[]).includes(x))
  return [...new Set(list)]
}
