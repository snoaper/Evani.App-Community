// One part of the merge line's check, run so that it outlives Evani.App (docs/merge-line.md "Through a restart"; MERGE-04).
//
// 8 Dec 2026: three of the owner's six Restart & updates landed in the middle of a merge check. The check was a plain child
// of the app, so it died with it, and the restarted line checked the branch again from zero: about 58 minutes of the line's
// time lost in one day, waited for by every branch behind it. Now Evani.App starts each part detached, outside its own
// process group (the way the helper host and the Evani.Link agent run), and the part keeps a record of its own in a folder
// keyed to the line's entry, the exact candidate commit and the exact main tip it stands on:
//
//   state.json    who runs it (its process id, when it started, the candidate, the tip, the part, which attempt)
//   beat          touched every few seconds while it runs: a record whose beat is old and that has no result is gone
//   output.log    everything the part printed
//   result.json   its exit code and time, written once as it ends (with the candidate and tip again)
//   progress-<n>.txt   each attempt's per-file record (scripts/test.mjs --progress: S/P/F/E lines)
//   types.json    the type-check's pass on exactly this commit (scripts/test-quick.mjs --types-record)
//
// The restarted app reads the record: a result is acted on (once: the line's own entry carries it to the merge or sends
// it back); a part that still beats is taken back and waited for; a part that is gone runs again, and then only the files
// that had not yet passed on exactly this candidate and tip (and the type-check if it had not passed). A record whose
// candidate or tip is not the one asked for is never used. Electron-free: tests/mergeCheckSurvives.test.mjs.
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const PART_RECORD_VERSION = 1
export const PART_BEAT_MS = 5_000
/** A running part's beat older than this, with no result: its process is gone (the line lock's number). */
export const PART_STALE_MS = 35_000

const here = fileURLToPath(new URL('./', import.meta.url))
const norm = (p) => String(p).replace(/\\/g, '/')
const SAFE = /[^A-Za-z0-9._-]/g

/**
 * The record's folder for one part of one check: the line's entry, the candidate commit and the main tip it stands on.
 * Short prefixes keep Windows paths short; the whole hashes are in state.json and result.json and are checked on read.
 */
export function partRecordDir(lineDir, { entryId, candidate, tip, part }) {
  return path.join(lineDir, 'checks', String(entryId).replace(SAFE, '_'), `${String(candidate).slice(0, 16)}-${String(tip).slice(0, 16)}`, String(part).replace(SAFE, '_'))
}
/** Every record of one entry (removed when it leaves the line). */
export const entryRecordsDir = (lineDir, entryId) => path.join(lineDir, 'checks', String(entryId).replace(SAFE, '_'))

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }
const mtime = (file) => { try { return fs.statSync(file).mtimeMs } catch { return 0 } }
export const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e?.code === 'EPERM' }
}

/**
 * What a part's record says, for exactly this candidate, tip and part:
 *   { kind: 'none' }                       nothing ran here yet (or a record for another candidate or tip: never used)
 *   { kind: 'done', result, state }        it finished: its exit code and time
 *   { kind: 'running', state }             it still beats and its process is alive: take it back
 *   { kind: 'gone', state, stillAlive? }   it stopped beating or its process ended, and it left no result
 */
export function readPartRecord(dir, expect, { now = Date.now(), alive = pidAlive, staleMs = PART_STALE_MS } = {}) {
  const matches = (j) => !!j && j.v === PART_RECORD_VERSION && j.candidate === expect.candidate && j.tip === expect.tip && j.part === expect.part
  const state = readJson(path.join(dir, 'state.json'))
  const result = readJson(path.join(dir, 'result.json'))
  if (result && matches(result) && Number.isInteger(result.attempt) && (!state || !matches(state) || result.attempt >= state.attempt)) return { kind: 'done', result, ...(matches(state) ? { state } : {}) }
  if (!matches(state)) return { kind: 'none' }
  const beat = Math.max(mtime(path.join(dir, 'beat')), Number(state.startedAt) || 0)
  if (!alive(state.pid)) return { kind: 'gone', state }
  if (now - beat <= staleMs) return { kind: 'running', state }
  return { kind: 'gone', state, stillAlive: true }
}

/** The end of what a part printed (its output.log), for the line's notice and the merge gate's look at the check. */
export function partOutput(dir, keep = 64 * 1024) {
  try {
    const file = path.join(dir, 'output.log')
    const size = fs.statSync(file).size
    const fd = fs.openSync(file, 'r')
    try {
      const n = Math.min(size, keep)
      const buf = Buffer.alloc(n)
      fs.readSync(fd, buf, 0, n, size - n)
      return buf.toString('utf8')
    } finally { fs.closeSync(fd) }
  } catch {
    return ''
  }
}

/**
 * The test files that passed in earlier attempts of exactly this part (every progress file in its folder: only a runner
 * that found its checkout at the candidate writes one). A file passed when it finished ("E") and nothing in it failed.
 */
export function passedSoFar(dir, root) {
  const passed = new Set()
  let names = []
  try { names = fs.readdirSync(dir).filter((n) => /^progress-\d+\.txt$/.test(n)) } catch { return passed }
  for (const name of names) {
    let text = ''
    try { text = fs.readFileSync(path.join(dir, name), 'utf8') } catch { continue }
    // A run stopped before it folded its live record in leaves it beside the progress file: its lines count too.
    try { text += fs.readFileSync(path.join(dir, `${name}.live`), 'utf8') } catch { /* folded, or none */ }
    const failed = new Set()
    const ended = new Set()
    for (const line of text.split('\n')) {
      const [kind, file] = line.split('\t')
      if (!file) continue
      const f = norm(path.isAbsolute(file.trim()) ? path.relative(root, file.trim()) : file.trim())
      if (kind === 'F') failed.add(f)
      if (kind === 'E') ended.add(f)
    }
    for (const f of ended) if (!failed.has(f)) passed.add(f)
  }
  return passed
}

const gitHead = (root) => {
  const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true })
  return r.status === 0 ? String(r.stdout).trim() : null
}

/**
 * Runs one part of the plan in the line's checkout `root` (the candidate) with its record in `dir`, and resolves its exit
 * code. Started detached by Evani.App (src/main/mergeLine.ts), so nothing it prints reaches a pipe: all of it goes to
 * output.log. `candidate`: the commit the checkout must be at (anything else is refused: a record is only ever of it).
 */
export async function runRecordedPart(root, plan, part, { dir, candidate, env = process.env, now = () => Date.now(), smoke = [], limits = [] } = {}) {
  fs.mkdirSync(dir, { recursive: true })
  const startedAt = now()
  const tip = plan.base
  const earlier = fs.readdirSync(dir).filter((n) => /^progress-\d+\.txt$/.test(n)).map((n) => Number(n.match(/\d+/)[0]))
  const prior = readJson(path.join(dir, 'state.json'))
  const attempt = Math.max(0, ...earlier, Number(prior?.attempt) || 0) + 1
  const out = fs.openSync(path.join(dir, 'output.log'), 'a')
  const say = (line) => { try { fs.writeSync(out, `${line}\n`) } catch { /* the record only */ } }
  const finish = (code) => {
    const at = now()
    const r = { v: PART_RECORD_VERSION, code, ms: at - startedAt, at, candidate, tip, part, attempt }
    try { fs.writeFileSync(path.join(dir, 'result.json.tmp'), JSON.stringify(r)); fs.renameSync(path.join(dir, 'result.json.tmp'), path.join(dir, 'result.json')) } catch { /* the app reads it as gone and runs it again */ }
    try { fs.closeSync(out) } catch { /* closed */ }
    return code
  }
  const head = gitHead(root)
  if (!candidate || head !== candidate) {
    say(`[line] not run: the line's checkout is at ${head ? head.slice(0, 10) : 'no commit'}, not at the candidate ${String(candidate).slice(0, 10)}`)
    return finish(1)
  }
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ v: PART_RECORD_VERSION, pid: process.pid, startedAt, candidate, tip, part, attempt }))
  const beatFile = path.join(dir, 'beat')
  const beat = () => { try { fs.writeFileSync(beatFile, String(now())) } catch { /* the next one */ } }
  beat()
  const beating = setInterval(beat, PART_BEAT_MS)
  // Earlier attempts of exactly this part, candidate and tip: what passed stays passed (never a core smoke check).
  const smokeSet = new Set(smoke.map(norm))
  const passed = [...passedSoFar(dir, root)].filter((f) => !smokeSet.has(f))
  if (attempt > 1) say(`[line] attempt ${attempt} of this check of ${candidate.slice(0, 10)} on ${String(tip).slice(0, 10)}: carried on after an interruption${passed.length ? `; ${passed.length} test file(s) passed already and are not run again` : ''}`)
  const progress = path.join(dir, `progress-${attempt}.txt`)
  const typesFile = path.join(dir, 'types.json')
  const node = process.execPath
  const start = (args, extraEnv = {}) => new Promise((resolve) => {
    let child
    try { child = spawn(node, args, { cwd: root, stdio: ['ignore', out, out], windowsHide: true, env: { ...env, ...extraEnv } }) } catch { resolve(1); return }
    child.on('error', () => resolve(1))
    child.on('close', (code) => resolve(Number.isInteger(code) ? code : 1))
  })
  let code
  try {
    if (part === 'types') {
      const kept = readJson(typesFile)
      if (kept?.passed === true && kept.head === candidate) { say('[line] the type-check passed earlier on exactly this commit: not run again'); code = 0 }
      else {
        code = await start([path.join(here, 'test-quick.mjs'), '--only-types'])
        if (code === 0) try { fs.writeFileSync(typesFile, JSON.stringify({ passed: true, head: candidate, at: now() })) } catch { /* it runs again next time */ }
      }
    } else if (part === 'tests') {
      const files = [...plan.run.filter((f) => !passed.includes(norm(f))), ...plan.smoke]
      if (!files.length) { say(`[line] every one of the ${plan.run.length} test file(s) passed earlier on exactly this candidate: nothing left to run`); code = 0 }
      else {
        const list = path.join(dir, `files-${attempt}.txt`)
        fs.writeFileSync(list, files.join('\n') + '\n')
        const light = (plan.parts ?? []).find((p) => p.part === 'tests')?.concurrency === 1
        code = await start([path.join(here, 'test.mjs'), '--files-from', list, '--progress', progress, ...limits], light ? { EVANI_TEST_CONCURRENCY: '1' } : {})
      }
    } else if (part === 'full') {
      const carried = path.join(dir, `passed-${attempt}.txt`)
      if (passed.length) fs.writeFileSync(carried, passed.join('\n') + '\n')
      code = await start([path.join(here, 'test-quick.mjs'), '--base', plan.base, '--no-share', ...limits, '--progress', progress, '--types-record', typesFile, ...(passed.length ? ['--passed-from', carried] : [])])
    } else code = 2
  } finally {
    clearInterval(beating)
  }
  // The checkout must still be the candidate: a result is only ever of the files it names.
  const after = gitHead(root)
  if (code === 0 && after !== candidate) { say(`[line] not green: the line's checkout moved to ${after ? after.slice(0, 10) : 'no commit'} while it was checked`); code = 1 }
  return finish(code)
}
