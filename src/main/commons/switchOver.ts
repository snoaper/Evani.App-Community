// Evani.commons: the migration and the switch-over as commands of the running app (the clean rebuild's steps M-2, M-3
// and X-2; the plan's DESIGN 10 and BUILD_ORDER wave 9).
//
// Three commands, taken through the flow's own `cmd` call (src/main/commonsFlow.ts), so Evani.App reads its own old
// stores and nobody has to copy them anywhere:
//
//   { type: 'migration', mode: 'dry-run' }        reads the old stores, writes only the report, changes nothing.
//                                                 From the owner or the orchestrator, under either flow, at any time.
//   { type: 'migration', mode: 'real', why }      the importer's real run into the ledger: columns stopped, Hold all on.
//   { type: 'switch', to: 'new' | 'old', why }    sets commons.flow. To "new" only on a migrated ledger whose checks pass.
//
// The last two were closed until the owner decided the switch-over; his answer ("Yes, switch over", 2026-11-24) opened
// them (src/shared/commons.ts COMMONS_SWITCH_OPEN, tab 1.5.130). With `open` false both answer "not-open" and touch
// nothing. They are the owner's, or the orchestrator's with the owner's own words (`why`), never a helper's; the real
// run needs the old flow (the new one holds the ledger), and nothing here ever lifts Hold all.
//
// Both start only on a quiet old flow (the owner's "Freeze the old one, then replace it"; `busyProblem` below): no old
// board, in any project, shows a column whose helper is at work, and no old store changes in a short quiet window.
// Otherwise they answer "old-flow-busy", naming the columns or files, and write nothing (2026-11-23: a column of
// Evani.App's own project tab saved its board inside the real run, and the fifth check failed).
//
// The way back (DESIGN 10: the old stores and the old tab's storage stay as they are, a backup):
// - the old stores are only ever read, so `switch` to "old" brings the old flow back as it was (still held);
// - before a real run writes anything, the ledger's log as it was is kept beside the report
//   (<reportDir>/ledger-backups/events.before-<time>.jsonl; every record is made again from the log), and the report
//   and the answer say so in a "Way back" line;
// - running either command again writes nothing that is already there (a round's id comes from its old name), so they
//   are safe to run twice; going back to "old" lets the running flow go of the ledger (`closeFlow`), so a later switch
//   to "new" can bring it over again.
// No Electron here; tests load this file directly.

import fs from 'node:fs'
import path from 'node:path'
import { LOG_FILE, replay } from './ledger.ts'
import { migrate, oldFlowAtWork, storesChanged, storeStamps, type MigrateSources, type MigrationCheck, type MigrationReport } from './migrate.ts'

export interface SwitchDeps {
  open: boolean
  flow(): 'old' | 'new'
  setFlow(flow: 'old' | 'new'): void | Promise<void>
  // The running new flow lets go of the ledger (its one writer's lock), after the switch back to "old".
  closeFlow?(): void | Promise<void>
  // This PC's old stores, as the app itself reads them.
  sources(): MigrateSources | Promise<MigrateSources>
  ledgerDir: string
  // Where a report is written: <reportDir>/MIGRATION_REPORT.md (the dry run's) and MIGRATION_REPORT.real.md; the
  // ledger's backups in <reportDir>/ledger-backups.
  reportDir: string
  install: string
  now(): number
  // The real run's quiet window (the old stores must not change for this long before it starts); default 3 seconds.
  quietMs?: number
  // Waits that long (a test passes its own); default a timer.
  wait?(ms: number): Promise<void>
}
export type SwitchAnswer =
  | { ok: true; type: 'migration'; mode: 'dry-run' | 'real'; passed: boolean; words: string; report: string; checks: MigrationCheck[]; totals: MigrationReport['totals']; written: MigrationReport['written']; problems: string[]; backup?: string | null; rollback?: string }
  | { ok: true; type: 'switch'; flow: 'old' | 'new'; already: boolean; words: string; hold?: boolean }
  | { ok: false; code: string; words: string }

const no = (code: string, words: string): SwitchAnswer => ({ ok: false, code, words: words.replace(/\s+/g, ' ').slice(0, 380) })
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export const isSwitchCmd = (cmd: unknown): boolean => isObj(cmd) && (cmd.type === 'migration' || cmd.type === 'switch')

// Who may: the owner, or the orchestrator. For what changes something, the orchestrator brings the owner's own words.
function whoProblem(by: string, why: unknown, changes: boolean): SwitchAnswer | null {
  if (by !== 'owner' && by !== 'orchestrator') return no('not-the-owner', 'The migration and the switch-over are the owner’s, or the orchestrator’s on his words: a helper’s call changes nothing')
  if (changes && by === 'orchestrator' && (typeof why !== 'string' || why.trim().length < 3)) return no('not-the-owner', 'Nothing was changed: the orchestrator does this only with the owner’s own words, and none came with this call')
  return null
}
const NOT_OPEN = 'is not open yet: it waits for the owner’s decision on the switch-over. A dry run of the migration changes nothing and can be made now'

// The ledger's log as it is now, kept beside the report before a real run writes anything; null: there is no ledger
// yet (the first run), so nothing can be lost. A backup is never written over.
async function backupLedger(deps: SwitchDeps): Promise<string | null> {
  let bytes: Buffer
  try {
    bytes = await fs.promises.readFile(path.join(deps.ledgerDir, LOG_FILE))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error(`the ledger could not be read for its backup (${(error as Error).message}): nothing was brought over`)
  }
  const dir = path.join(deps.reportDir, 'ledger-backups')
  await fs.promises.mkdir(dir, { recursive: true })
  const stamp = new Date(deps.now()).toISOString().replace(/[:.]/g, '-')
  let file = path.join(dir, `events.before-${stamp}.jsonl`)
  for (let n = 2; fs.existsSync(file); n++) file = path.join(dir, `events.before-${stamp}-${n}.jsonl`)
  await fs.promises.writeFile(file, bytes, { flag: 'wx' })
  return file
}
const wayBack = (backup: string | null): string =>
  `Way back: switch to "old" (the old flow runs as before: the old stores were only read)${backup ? `; the ledger before this run is kept at ${backup}` : '; the ledger was new before this run, so setting its folder aside undoes it'}`

// The old flow must be quiet before a real run writes anything (the owner's "Freeze the old one, then replace it": the
// two never run side by side; 2026-11-23 a column of Evani.App's own project tab saved its board inside the real run
// and the fifth check failed). Two looks, both read only: no old board shows a column whose helper is at work, and no
// old store changes during a quiet window (a tab's own save as it opens is let pass: up to three windows are tried).
// Otherwise the answer says what is at work, and nothing is written: no backup, no ledger, no report.
// The window is short and taken once per command, so a real run or a switch stays well inside a tab action's 30 seconds.
export const QUIET_MS = 2_000
const QUIET_TRIES = 3
async function busyProblem(deps: SwitchDeps, src: MigrateSources, quiet = true): Promise<SwitchAnswer | null> {
  const busy = await oldFlowAtWork(src)
  if (busy.length > 0) {
    const listed = busy.slice(0, 3).map((b) => `${b.project_name} column ${b.column} (${b.name}): ${b.why}`)
    return no('old-flow-busy', `Not started, and nothing was written: the old flow is still at work in ${listed.join('; ')}${busy.length > 3 ? `; and ${busy.length - 3} more` : ''}. Stop those columns (or let their helpers finish) in that project’s Evani.commons tab, then run it again`)
  }
  if (!quiet) return null
  const dirs = [src.boardsDir, src.globalDir]
  const ms = Math.max(1_000, deps.quietMs ?? QUIET_MS)
  const wait = deps.wait ?? ((t: number) => new Promise<void>((resolve) => setTimeout(resolve, t)))
  let changed: string[] = []
  for (let i = 0; i < QUIET_TRIES; i++) {
    const a = storeStamps(dirs)
    await wait(ms)
    changed = storesChanged(a, storeStamps(dirs), dirs)
    if (changed.length === 0) return null
  }
  return no('old-flow-busy', `Not started, and nothing was written: an old store was still being written in each of ${QUIET_TRIES} quiet windows of ${ms / 1000} seconds (${changed.slice(0, 3).join('; ')}). An old Evani.commons tab is still saving: stop its columns, then run it again`)
}

type RunOut = { report: MigrationReport; file: string; backup: string | null; rollback: string }
// `src`: the sources already read (the switch reads them once); `quiet`: false when the caller has just made the quiet
// look itself (the switch, before its dry run). A real run always looks again for helpers at work.
async function run(deps: SwitchDeps, dryRun: boolean, opts: { src?: MigrateSources; quiet?: boolean } = {}): Promise<RunOut | { refused: SwitchAnswer }> {
  const file = path.join(deps.reportDir, `MIGRATION_REPORT${dryRun ? '' : '.real'}.md`)
  const src = opts.src ?? (await deps.sources())
  if (!dryRun) {
    const busy = await busyProblem(deps, src, opts.quiet !== false)
    if (busy) return { refused: busy }
  }
  const backup = dryRun ? null : await backupLedger(deps)
  const report = await migrate(src, { dryRun, at: new Date(deps.now()).toISOString(), install: deps.install, ledgerDir: deps.ledgerDir, reportFile: file })
  const rollback = wayBack(backup)
  if (!dryRun) await fs.promises.appendFile(file, `\n## Way back\n\n${rollback}.\n`)
  return { report, file, backup, rollback }
}
const short = (checks: MigrationCheck[]): MigrationCheck[] => checks.map((c) => ({ ...c, misses: c.misses.length > 20 ? [...c.misses.slice(0, 20), `… and ${c.misses.length - 20} more (all are in the report)`] : c.misses }))
// Hold all as the ledger's log says it (a read only: the running flow may hold the ledger's lock).
async function holdOn(deps: SwitchDeps): Promise<boolean> {
  try {
    return (await replay(deps.ledgerDir)).gate?.hold?.on === true
  } catch {
    return false
  }
}

export async function switchCmd(deps: SwitchDeps, cmd: unknown, by: string): Promise<SwitchAnswer> {
  if (!isObj(cmd)) return no('bad-call', 'The command is not an object')
  try {
    if (cmd.type === 'migration') {
      if (cmd.mode !== 'dry-run' && cmd.mode !== 'real') return no('bad-call', 'A migration command says its mode: “dry-run” or “real”')
      const real = cmd.mode === 'real'
      const who = whoProblem(by, cmd.why, real)
      if (who) return who
      if (real && !deps.open) return no('not-open', `The migration’s real run ${NOT_OPEN}`)
      if (real && deps.flow() !== 'old') return no('flow-on', 'The new flow already runs on this ledger: the migration’s real run is made before the switch-over, under the old flow')
      const ran = await run(deps, !real)
      if ('refused' in ran) return ran.refused
      const { report, file, backup, rollback } = ran
      return { ok: true, type: 'migration', mode: real ? 'real' : 'dry-run', passed: report.ok, words: report.words, report: file, checks: short(report.checks), totals: report.totals, written: report.written, problems: report.problems.slice(0, 20), ...(real ? { backup, rollback: rollback.slice(0, 380) } : {}) }
    }
    if (cmd.type === 'switch') {
      if (cmd.to !== 'new' && cmd.to !== 'old') return no('bad-call', 'A switch command says where to: “new” or “old”')
      const who = whoProblem(by, cmd.why, true)
      if (who) return who
      if (!deps.open) return no('not-open', `The switch-over ${NOT_OPEN}`)
      if (deps.flow() === cmd.to) return { ok: true, type: 'switch', flow: cmd.to, already: true, words: `Evani.commons already runs the ${cmd.to} flow`, ...(cmd.to === 'new' ? { hold: await holdOn(deps) } : {}) }
      if (cmd.to === 'old') {
        await deps.setFlow('old')
        await deps.closeFlow?.()
        return { ok: true, type: 'switch', flow: 'old', already: false, words: 'Evani.commons is back on the old flow, which stays held. The ledger is kept as it is' }
      }
      // To "new": only on a migrated ledger whose checks pass. A dry run first, so a switch that cannot be made writes
      // nothing; then the importer itself, which writes nothing that is there already and sets Hold all if it is not on.
      // An old flow still at work stops it before even the dry run's report is written.
      const src = await deps.sources()
      const busy = await busyProblem(deps, src)
      if (busy) return busy
      for (const dryRun of [true, false]) {
        const ran = await run(deps, dryRun, { src, quiet: false })
        if ('refused' in ran) return ran.refused
        const { report, file } = ran
        if (report.ok) continue
        const failed = report.checks.filter((c) => c.ok === false)
        return no('checks-failed', `The switch-over was not made: ${failed.length > 0 ? `${failed.length} of the migration’s checks failed (${failed.map((c) => c.words).join('; ')})` : report.problems[0] ?? 'the migration has a problem'}. The report: ${file}`)
      }
      // The switch never lifts anything: the ledger must say Hold all is on before the new flow may run on it.
      if (!(await holdOn(deps))) return no('hold-off', 'The switch-over was not made: the ledger does not say Hold all is on, and the new flow starts only held')
      await deps.setFlow('new')
      return { ok: true, type: 'switch', flow: 'new', already: false, hold: true, words: 'Evani.commons now runs the new flow on the migrated ledger. Hold all is on and every column is stopped: nothing starts until the owner lifts it' }
    }
    return no('bad-call', 'That is not a migration or a switch command')
  } catch (error) {
    return no('error', `Nothing more was done: ${(error as Error)?.message ?? String(error)}`)
  }
}
