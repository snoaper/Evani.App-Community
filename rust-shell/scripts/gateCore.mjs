// The automatic check a new version must pass before it counts as good (Stage 2
// safety net, docs/spec/update.md UPDATE-051). The list is rust-shell/safety/checks.json
// (versioned, part of the safety net: changing it needs the owner's click); the checks
// themselves are src/main/safetyGate.ts, run in the hidden smoke test (health.ts).
// Plain JavaScript so the updater (shell-updater.mjs, which carries this file) and
// the app (through gateCore.d.mts) share it.
//
//   runChecks    runs every check in the list with its own time limit, inside the
//                whole budget, and never throws: each check ends passed, failed,
//                skipped (not applicable on this PC, with the reason) or timed out.
//   gateVerdict  what the updater decides: every required check of the list it holds
//                the version to (the last good version's own copy, when there is one)
//                must have passed or been skipped with a reason; a required check
//                missing from the results counts as failed, so a new version can't
//                drop a check to pass.

export const GATE_FILE = 'smoke-gate.json'

export function parseCheckList(raw) {
  const o = raw
  if (!o || typeof o !== 'object' || !Number.isInteger(o.version) || !Array.isArray(o.checks)) throw new Error('the check list is not a check list')
  const checks = o.checks.map((c) => {
    if (!c || typeof c.id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(c.id)) throw new Error(`a check has no proper id: ${JSON.stringify(c)}`)
    if (c.level !== 'required' && c.level !== 'wanted') throw new Error(`check ${c.id}: level is required or wanted`)
    return { id: c.id, level: c.level, timeoutMs: Number.isFinite(c.timeoutMs) && c.timeoutMs > 0 ? c.timeoutMs : 15_000, what: String(c.what ?? '') }
  })
  if (new Set(checks.map((c) => c.id)).size !== checks.length) throw new Error('the check list names a check twice')
  return { version: o.version, budgetMs: Number.isFinite(o.budgetMs) && o.budgetMs > 0 ? o.budgetMs : 60_000, checks }
}

const firstLine = (e) => String(e?.message ?? e).split('\n')[0].slice(0, 300)

// Runs the checks in order (later ones may use what earlier ones set up). A check with no
// implementation fails: the list asks for something this version doesn't do.
export async function runChecks(list, impls, o = {}) {
  const now = o.now ?? Date.now
  const started = now()
  const results = []
  for (const c of list.checks) {
    if (o.only && !o.only.includes(c.id)) continue
    const t0 = now()
    const left = list.budgetMs - (t0 - started)
    const fn = impls[c.id]
    if (!fn) {
      results.push({ id: c.id, level: c.level, status: 'failed', ms: 0, detail: 'this version has no such check' })
      continue
    }
    if (left <= 0) {
      // Never started: say which check used the time up, so the report names the slow one, not this one (29 Nov 2026:
      // game-engine, a 2 ms check, read as failed when helper-claude had taken 40 of the 60 s). Still a failure.
      const slowest = results.reduce((a, r) => (!a || r.ms > a.ms ? r : a), null)
      const by = slowest && slowest.ms > 0 ? ` (${slowest.id} took ${Math.round(slowest.ms / 1000)} s)` : ''
      results.push({ id: c.id, level: c.level, status: 'timed-out', ms: 0, detail: `the whole check ran out of its ${Math.round(list.budgetMs / 1000)} s before this one could start${by}` })
      continue
    }
    const limit = Math.min(c.timeoutMs, left)
    let timer
    // A check that runs out of its time is told to stop (its signal): left running, its work (a Claude Code turn, a
    // dry run) went on beside the checks after it and slowed them, so they ran out of the budget too (29 Nov 2026).
    const ac = new AbortController()
    const timeout = new Promise((resolve) => (timer = setTimeout(() => resolve('timeout'), limit)))
    try {
      const r = await Promise.race([Promise.resolve().then(() => fn(ac.signal)), timeout])
      if (r === 'timeout') ac.abort(new Error(`no answer within ${Math.round(limit / 1000)} s`))
      if (r === 'timeout') results.push({ id: c.id, level: c.level, status: 'timed-out', ms: now() - t0, detail: `no answer within ${Math.round(limit / 1000)} s` })
      else if (r && typeof r === 'object' && 'skipped' in r) results.push({ id: c.id, level: c.level, status: 'skipped', ms: now() - t0, detail: String(r.skipped) })
      else results.push({ id: c.id, level: c.level, status: 'passed', ms: now() - t0, detail: String(r ?? '') })
    } catch (e) {
      results.push({ id: c.id, level: c.level, status: 'failed', ms: now() - t0, detail: firstLine(e) })
    } finally {
      clearTimeout(timer)
    }
  }
  return { list: list.version, startedAt: new Date(started).toISOString(), ms: now() - started, results }
}

// `holdTo`: the list the version is held to (the last good version's copy; else its own).
export function gateVerdict(gate, holdTo) {
  const byId = new Map((gate?.results ?? []).map((r) => [r.id, r]))
  const failed = []
  const warnings = []
  for (const c of holdTo.checks) {
    const r = byId.get(c.id) ?? { id: c.id, level: c.level, status: 'failed', ms: 0, detail: gate ? "the new version didn't run this check" : 'the new version reported no check results' }
    if (r.status === 'passed' || r.status === 'skipped') continue
    if (c.level === 'required') failed.push({ ...r, level: 'required' })
    else warnings.push({ ...r, level: 'wanted' })
  }
  const passed = holdTo.checks.filter((c) => byId.get(c.id)?.status === 'passed').length
  const skipped = holdTo.checks.filter((c) => byId.get(c.id)?.status === 'skipped').length
  const summary = failed.length
    ? `the new version failed ${failed.length} required check${failed.length === 1 ? '' : 's'}: ${failed.map((f) => `${f.id} (${f.detail})`).join('; ')}`
    : `passed ${passed} of ${holdTo.checks.length} checks${skipped ? `, ${skipped} not applicable here` : ''}${warnings.length ? `; ${warnings.length} wanted check${warnings.length === 1 ? '' : 's'} to look at: ${warnings.map((w) => w.id).join(', ')}` : ''}`
  return { ok: failed.length === 0, failed, warnings, summary }
}

// Stage 6 T11: the conformance smoke's records (src/main/conformanceSmoke.ts), carried out of the hidden test copy in its
// results file (`conformance`), kept in the data folder's conformance/records.json (src/main/conformanceStore.ts reads it):
// the newest record of each engine, model family and source wins. Written through a temporary file and a rename. Returns how
// many records it kept; never throws.
export function saveSmokeRecords(file, records, fsMod, pathMod) {
  try {
    const list = (Array.isArray(records) ? records : []).filter((r) => r && typeof r.engine === 'string' && typeof r.family === 'string' && typeof r.source === 'string' && Number.isFinite(Date.parse(r.at)) && Array.isArray(r.jobs))
    if (!list.length) return 0
    let saved = []
    try {
      const raw = JSON.parse(fsMod.readFileSync(file, 'utf8'))
      saved = Array.isArray(raw?.records) ? raw.records : []
    } catch {
      saved = []
    }
    const key = (r) => `${r.engine}:${r.family}:${r.source}`
    const by = new Map()
    for (const r of [...saved, ...list]) {
      const had = by.get(key(r))
      if (!had || Date.parse(r.at) >= Date.parse(had.at)) by.set(key(r), r)
    }
    const out = { about: 'Stage 6 conformance records (docs/refactor/stage6-tools.md 7.4): one per engine, model family and source; written by Evani.App only.', records: [...by.values()].sort((a, b) => key(a).localeCompare(key(b))) }
    fsMod.mkdirSync(pathMod.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fsMod.writeFileSync(tmp, JSON.stringify(out, null, 2))
    fsMod.renameSync(tmp, file)
    return list.length
  } catch {
    return 0
  }
}
