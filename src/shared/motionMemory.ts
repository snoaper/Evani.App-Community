// How much memory an Evani.Motion export may use, and what happens when the computer runs short. Pure, no DOM and
// no Electron: tests/motionMemory.test.mjs.
//
// Why (2026-12-08, "Satoshi's Deep": .evani/tmp/window-memory/findings.md). One 90-second 1080p export ran in six
// sections at once; each hidden stage grew about 1 GB a minute (every frame copied all 16 of the scene's large
// pictures, 15 of them hidden), the window went from about 3 GB to 36 GB, the PC fell to 148 MB free, the stages died
// ten times and were reloaded to grow again, and nothing warned the owner. The sections were chosen by processor cores
// only and the computer queue counted cores only. Now:
//   - sections are chosen by free memory as well as cores (sectionsForMemory, segmentWorkers' `memorySections`), within
//     the owner's computer budget (Settings, 80% by default: resourceBudget.ts);
//   - the computer queue admits an export only with room for its expected memory (exportMemoryNeed), always, whatever
//     the "Hold heavy jobs" switch says about the processor (computerQueueCore.ts memRoom);
//   - while it runs, a watch (createExportMemoryWatch) reads each stage's own memory: a stage past STAGE_CEILING_BYTES
//     is swapped for a fresh one at its next frame; over the budget, one section fewer runs; short of memory for
//     long, the export stops cleanly with plain words (memoryStopMessage).

export const MB = 1024 * 1024
export const GB = 1024 * MB

// A stage page is swapped for a fresh one (at a frame boundary: no frame lost or taken twice) once its own process
// holds this much. Why 1.5 GB: a freshly loaded stage of a heavy scene (16 large pictures decoded, their copies as
// data addresses, the page itself) measured about 0.4–0.6 GB, so 1.5 GB is roughly three times that, enough that a
// normal scene never pays for a reload (a reload is a few seconds), yet six sections at the ceiling stay near 9 GB,
// under a quarter of a 64 GB PC and inside the budget of a 32 GB one. Tonight's stages passed it in under two minutes.
export const STAGE_CEILING_BYTES = 1.5 * GB
// A stage is swapped once it passes this mark, below the ceiling: the watch looks every WATCH_MS and a stage grows
// between looks (measured on the 2026-12-08 fixture: about 10 MB a frame, under 2 frames a second each with six
// sections, so up to ~0.15 GB between looks), so swapping at the ceiling itself let stages touch 1.6 GB. 0.3 GB of
// margin keeps every stage under the ceiling.
export const STAGE_REFRESH_BYTES = STAGE_CEILING_BYTES - 0.3 * GB
// What one section may be expected to hold at most: its stage, at the ceiling.
export const SECTION_MEMORY_BYTES = STAGE_CEILING_BYTES
// What the export needs besides its sections: the window's encoders, the sound mix, the encoded video so far and the
// export's own first stage (it makes the sound).
export const EXPORT_BASE_BYTES = 1 * GB

// The memory an export of `sections` sections is expected to need at most.
export const exportMemoryNeed = (sections: number): number => EXPORT_BASE_BYTES + Math.max(1, Math.floor(sections) || 1) * SECTION_MEMORY_BYTES

export interface MemoryNow {
  totalBytes: number
  availBytes: number // what can be had without the system struggling (systemMemory.ts memoryNow)
}

const budgetOf = (budget: number): number => (Number.isFinite(budget) && budget > 0 ? Math.min(100, budget) : 80)

// Memory that can still be used before the PC passes the owner's budget (0 when it already has).
export function memoryRoom(m: MemoryNow, budget: number): number {
  if (!(m.totalBytes > 0) || !Number.isFinite(m.availBytes)) return 0
  const reserve = m.totalBytes * (1 - budgetOf(budget) / 100)
  return Math.max(0, m.availBytes - reserve)
}

// How many sections fit in that room (0: not even one, beside the export's base).
export function sectionsForMemory(room: number): number {
  if (!(room > 0)) return 0
  return Math.max(0, Math.floor((room - EXPORT_BASE_BYTES) / SECTION_MEMORY_BYTES))
}

// The PC's memory in use, 0-100.
export const usedPercent = (m: MemoryNow): number => (m.totalBytes > 0 ? Math.round(1000 * (1 - Math.max(0, m.availBytes) / m.totalBytes)) / 10 : 0)

// "Short of memory": in use at least this much, or under MEMORY_FLOOR_BYTES free, whatever the budget. Over the
// budget the export runs fewer sections; short like this for a while, it stops.
export const MEMORY_FLOOR_BYTES = 1.5 * GB
export const criticalPercent = (budget: number): number => Math.min(97, Math.max(95, budgetOf(budget) + 10))
export const isMemoryShort = (m: MemoryNow, budget: number): boolean => m.totalBytes > 0 && (m.availBytes < MEMORY_FLOOR_BYTES || usedPercent(m) >= criticalPercent(budget))

// The plain words when an export ends because memory ran short (or a section's page died twice, which is what
// running out of memory does to it). `seconds`: how much of the video had been made.
export function memoryStopMessage(seconds: number): string {
  const s = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0))
  return `This video needs more memory than this PC has free. Evani.Motion stopped the export at ${s} second${s === 1 ? '' : 's'}; nothing is lost. Close other work, or export again and it will be made in fewer parts.`
}
export const isMemoryStopMessage = (text: string): boolean => /^This video needs more memory than this PC has free\./.test(text)

// ---- The watch while an export runs ----

// One stage page's process and what it holds (private memory, the part Windows has to find room for).
export interface StageMemory {
  pid: number
  bytes: number
}

export interface WatchReading extends MemoryNow {
  budget: number // the owner's budget, percent
  stages: StageMemory[] // the export's stage pages now
  sections: number // sections working now
}

export interface WatchStep {
  exportBytes: number // all the export's stages together
  biggest: number // the fullest stage
  recycle: number // stages past the ceiling: swap that many of the fullest for fresh ones
  shed: boolean // run one section fewer
  stop: boolean // end the export (memoryStopMessage)
  why: string // for the log, '' when nothing is done
}

// How often the watch looks while an export runs (one small process listing each time).
export const WATCH_MS = 8_000

// Looks short of memory in a row before the export stops: with one section left, LOOKS_TO_STOP_ONE; while sections
// are still being shed, LOOKS_TO_STOP (shedding had its chance and memory is still short).
export const LOOKS_TO_STOP_ONE = 2
export const LOOKS_TO_STOP = 4
// The export counts toward the PC's memory enough to shed a section for it only above this.
export const SHED_MIN_BYTES = 1 * GB

const gb = (b: number): string => `${(b / GB).toFixed(1)} GB`

// Fed one reading every few seconds while an export runs; says what to do. Never stops on one bad look.
export function createExportMemoryWatch(refreshAt = STAGE_REFRESH_BYTES) {
  let shortLooks = 0
  return {
    look(r: WatchReading): WatchStep {
      const stages = r.stages.filter((s) => Number.isFinite(s.bytes) && s.bytes > 0)
      const exportBytes = stages.reduce((n, s) => n + s.bytes, 0)
      const biggest = stages.reduce((n, s) => Math.max(n, s.bytes), 0)
      const recycle = stages.filter((s) => s.bytes >= refreshAt).length
      const used = usedPercent(r)
      const short = isMemoryShort(r, r.budget)
      shortLooks = short ? shortLooks + 1 : 0
      const over = used >= budgetOf(r.budget)
      const shed = (over || short) && r.sections > 1 && exportBytes >= SHED_MIN_BYTES
      const stop = short && (shortLooks >= LOOKS_TO_STOP || (r.sections <= 1 && shortLooks >= LOOKS_TO_STOP_ONE))
      const why = [
        recycle ? `${recycle} stage${recycle === 1 ? '' : 's'} past ${gb(refreshAt)} (fullest ${gb(biggest)}; ceiling ${gb(STAGE_CEILING_BYTES)}): fresh stage${recycle === 1 ? '' : 's'}` : '',
        shed && !stop ? `memory ${used}% (budget ${budgetOf(r.budget)}%), export ${gb(exportBytes)}: one section fewer` : '',
        stop ? `memory ${used}%, ${gb(Math.max(0, r.availBytes))} free for ${shortLooks} looks: export stopped` : ''
      ]
        .filter(Boolean)
        .join('; ')
      return { exportBytes, biggest, recycle: stop ? 0 : recycle, shed: shed && !stop, stop, why }
    },
    reset(): void {
      shortLooks = 0
    }
  }
}

// ---- Which processes are the export's stages ----

// A WebView2 (or Chromium) page process, as the process list shows it.
export interface PageProc {
  pid: number
  privBytes: number
  cmd: string
}

export const isRendererCmd = (cmd: string): boolean => /--type=renderer\b/.test(cmd) && !/--extension-process\b/.test(cmd)

// The export's stages are the page processes that were not already showing something when the export was admitted:
// each stage is its own page process (its own loopback address), and the window, its tabs and the preview were there
// before. Chromium keeps one spare, empty page process ready and hands it to the next page that opens, so the first
// stage usually takes over a process that already existed: one that was small then (SPARE_MAX_BYTES: an empty page
// holds tens of MB, a page showing anything hundreds) counts as a stage too. `before`: each process's memory then.
export const SPARE_MAX_BYTES = 128 * MB
export function stagesOf(procs: readonly PageProc[], before: ReadonlyMap<number, number>): StageMemory[] {
  return procs
    .filter((p) => isRendererCmd(p.cmd) && (!before.has(p.pid) || before.get(p.pid)! < SPARE_MAX_BYTES))
    .map((p) => ({ pid: p.pid, bytes: Math.max(0, p.privBytes) }))
}
