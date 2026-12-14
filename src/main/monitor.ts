// Monitor: watching one Browser-tab page (mainly a 3D web game) as cheaply as
// possible and writing a monitor packet into its project for the orchestrator
// (what's in it: monitorCore.ts). Runs wherever the pages run (browserPages.ts:
// the browser host, or inside Evani.App), so the page's data never crosses to
// Evani.App: only a small live status does, once a second.
//
// Where the figures come from, cheapest first:
//   - the in-page probe (monitorProbe.ts), collected once a second with one
//     Runtime.evaluate (no Runtime.enable: console calls are never serialised
//     for us, so a page that logs a lot isn't slowed);
//   - the page's DevTools connection, only Monitor's own domains: Page (to add
//     the probe to new documents), Log (the browser's own messages: failed
//     requests, graphics warnings), Performance (getMetrics every 2 s) and,
//     only for Deep record, Tracing. Never Network (it would carry every
//     WebSocket message's contents and each request's headers) and never
//     anything the screen-size emulation uses;
//   - Electron: app.getGPUInfo('basic') once, app.getAppMetrics() every 5 s,
//     the page's crashes and hangs, the graphics process stopping.
//
// Screenshots only at bad moments (monitorCore screenshotWanted): half size,
// JPEG quality 40. Everything is written every 5 s; summary.md and env.json at
// the start, every 5 minutes and when Monitor stops.

import { app, type WebContents } from 'electron'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { MonitorStatus } from '../shared/browser'
import { cpuScale } from './browserHostCore'
import { probeSource } from './monitorProbe'
import {
  FRAMES_HEADER,
  METRICS_HEADER,
  MONITOR_LIMITS as L,
  createSession,
  gitignorePlan,
  latestText,
  packetName,
  parseProbeBatch,
  rotationPlan,
  validMonitorRoot
} from './monitorCore'
import { attachSafely, pageUsable } from './pageGuardCore'

// Deep record's trace: what the browser does, frame by frame, with JavaScript samples.
const TRACE_CATEGORIES = [
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.frame',
  'disabled-by-default-devtools.timeline.stack',
  'toplevel',
  'v8.execute',
  'blink.user_timing',
  'latencyInfo',
  'gpu',
  'disabled-by-default-v8.cpu_profiler'
]

export interface MonitorDeps {
  wc: WebContents
  // The page is on its way out (closed or ended): Monitor still writes its report, but asks the page
  // nothing more and never attaches to its debugger again (pageGuardCore.ts: a late attach can end
  // the main process).
  gone?(): boolean
  root: string // <project>/.vibedeck/monitor
  deep: boolean
  where: 'browser host' | 'inside Evani.App'
  emit(status: MonitorStatus): void
  device(): string | null // the phone or tablet the page is seen as, if any
  keepAttached(): boolean // the screen-size emulation still needs the DevTools connection
  url(): string
  title(): string
  log?(text: string): void
}

export interface Monitor {
  readonly active: boolean
  deep(): void
  stop(why?: string): Promise<void>
}

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), ms)
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e)
      }
    )
  })

export function startMonitor(deps: MonitorDeps): Monitor {
  if (!validMonitorRoot(deps.root)) throw new Error('Monitor needs the project’s .vibedeck/monitor folder.')
  const { wc } = deps
  const dbg = wc.debugger
  const startedAt = Date.now()
  fs.mkdirSync(deps.root, { recursive: true })
  let name = packetName(new Date(startedAt))
  for (let i = 2; fs.existsSync(path.join(deps.root, name)); i++) name = `${packetName(new Date(startedAt))}-${i}`
  const dir = path.join(deps.root, name)
  fs.mkdirSync(path.join(dir, 'screenshots'), { recursive: true })
  const file = (f: string) => path.join(dir, f)
  fs.writeFileSync(file('frames.csv'), FRAMES_HEADER + '\n')
  fs.writeFileSync(file('metrics.csv'), METRICS_HEADER + '\n')
  fs.writeFileSync(file('events.jsonl'), '')

  const session = createSession({ startedAt, url: deps.url(), title: deps.title(), deep: deps.deep })
  const key = `__vdmon_${randomBytes(6).toString('hex')}`
  const source = probeSource({ key })
  const log = (t: string) => deps.log?.(`monitor: ${t}`)
  let active = true
  let scriptId: string | null = null
  let polling = false
  let lastInject = 0
  let reattachTries = 0
  let gpuInfo: unknown = null
  let gitignore: 'added' | 'covered' | 'none' = 'none'
  let appLatest: { pageCpu: number | null; pageMb: number | null; gpuCpu: number | null; gpuMb: number | null } | null = null
  let writes: Promise<void> = Promise.resolve()
  let trace: { state: 'recording' | 'saving' | 'saved' | 'failed'; started: number; timer?: NodeJS.Timeout; note?: string } | null = null
  let traceDone: ((stream: string | null) => void) | null = null
  const timers: NodeJS.Timeout[] = []
  const unavailable: string[] = []

  // A page on its way out is asked nothing more (its report is still written from what Monitor has).
  const alive = () => pageUsable(wc, !!deps.gone?.())
  const mayAttach = alive
  const send = (method: string, params: Record<string, unknown> = {}, ms = 5000): Promise<any> =>
    alive() && dbg.isAttached() ? withTimeout(dbg.sendCommand(method, params), ms) : Promise.reject(new Error('not attached'))
  const queue = (fn: () => Promise<void>) => {
    writes = writes.then(fn).catch((e) => log(`write: ${(e as Error).message}`))
    return writes
  }

  // ---- The DevTools connection: only Monitor's own domains ----

  async function attach(): Promise<void> {
    if (!mayAttach() || !attachSafely(wc, { dbg })) return
    await send('Page.enable')
    await send('Log.enable')
    await send('Performance.enable', { timeDomain: 'timeTicks' })
    scriptId = (await send('Page.addScriptToEvaluateOnNewDocument', { source }).catch(() => null))?.identifier ?? null
    await inject()
  }

  // The probe in the document open now (new documents get it from the browser).
  async function inject(): Promise<void> {
    lastInject = Date.now()
    if (!/^https?:/i.test(wc.getURL())) return
    await send('Runtime.evaluate', { expression: source, returnByValue: true, silent: true }).catch(() => {})
  }

  const onMessage = (_e: unknown, method: string, params: any) => {
    if (!active) return
    if (method === 'Log.entryAdded') session.ingestLog(params?.entry ?? {}, Date.now())
    else if (method === 'Tracing.tracingComplete') traceDone?.(typeof params?.stream === 'string' ? params.stream : null)
  }
  const onDetach = () => {
    if (!active || !mayAttach()) return
    // Something else dropped the connection (or the page changed process): back on, a moment later
    // (never from inside this event: during a page's close that loops for ever, pageGuardCore.ts).
    if (reattachTries++ > 20) return
    setTimeout(() => {
      if (active && mayAttach() && !dbg.isAttached()) attach().catch((e) => log(`reattach: ${(e as Error).message}`))
    }, 1000)
  }
  const onCrash = (_e: unknown, details: { reason?: string; exitCode?: number }) => {
    session.crash(`${details?.reason ?? 'crashed'}${details?.exitCode ? ` (exit code ${details.exitCode})` : ''}`, Date.now())
  }
  const onUnresponsive = () => session.unresponsive(Date.now())
  const onResponsive = () => session.responsive(Date.now())
  const onNavigate = (_e: unknown, url: string) => session.setPage(url, wc.getTitle())
  const onTitle = (_e: unknown, title: string) => session.setTitle(title)
  const onGone = (_e: unknown, details: { type?: string; reason?: string }) => {
    if (details?.type === 'GPU') session.gpuProcessGone(details.reason ?? 'stopped', Date.now())
  }

  dbg.on('message', onMessage)
  dbg.on('detach', onDetach)
  wc.on('render-process-gone', onCrash)
  wc.on('unresponsive', onUnresponsive)
  wc.on('responsive', onResponsive)
  wc.on('did-navigate', onNavigate)
  wc.on('page-title-updated', onTitle)
  app.on('child-process-gone', onGone)

  // ---- Collecting ----

  async function poll(): Promise<void> {
    if (polling || !active || !alive()) return
    polling = true
    try {
      const r = await send('Runtime.evaluate', { expression: `(() => { const p = window[${JSON.stringify(key)}]; return p ? p.take() : '' })()`, returnByValue: true, silent: true }, 3000)
      const text = r?.result?.value
      if (typeof text === 'string' && text) {
        const batch = parseProbeBatch(text)
        if (batch) session.ingestProbe(batch, Date.now())
        else session.badBatch()
      } else if (text === '' && Date.now() - lastInject > 5000) await inject()
    } catch {
      // Busy or between pages: next time.
    } finally {
      polling = false
    }
    await screenshot()
    status()
  }

  async function perf(): Promise<void> {
    if (!active || !alive()) return
    try {
      const r = await send('Performance.getMetrics', {}, 3000)
      const app = appLatest
      appLatest = null
      session.ingestPerf(Array.isArray(r?.metrics) ? r.metrics : [], Date.now(), app ?? {})
    } catch {
      // Next time.
    }
  }

  function appMetrics(): void {
    if (!active || !alive()) return
    try {
      const pid = wc.getOSProcessId()
      const scale = cpuScale(process.platform, os.cpus().length)
      const all = app.getAppMetrics()
      const own = all.find((m) => m.pid === pid)
      const gpu = all.find((m) => m.type === 'GPU')
      const r1 = (x: number) => Math.round(x * 10) / 10
      appLatest = {
        pageCpu: own ? r1(own.cpu.percentCPUUsage * scale) : null,
        pageMb: own ? Math.round(own.memory.workingSetSize / 1024) : null,
        gpuCpu: gpu ? r1(gpu.cpu.percentCPUUsage * scale) : null,
        gpuMb: gpu ? Math.round(gpu.memory.workingSetSize / 1024) : null
      }
    } catch {
      // Next time.
    }
  }

  async function screenshot(): Promise<void> {
    const want = session.screenshotWanted(Date.now())
    if (!want || !alive()) return
    try {
      const at = Date.now()
      const image = await withTimeout(wc.capturePage(), 3000)
      if (image.isEmpty()) return
      const size = image.getSize()
      const jpeg = image.resize({ width: Math.max(1, Math.round(size.width / 2)), height: Math.max(1, Math.round(size.height / 2)), quality: 'good' }).toJPEG(40)
      const rel = session.screenshotName(at, want.cause)
      await queue(async () => {
        await fsp.writeFile(file(rel), jpeg)
        if (want.replace) await fsp.rm(file(want.replace.file), { force: true })
      })
      session.addScreenshot({ file: rel, at, cause: want.cause, severity: want.severity, bytes: jpeg.length }, want.replace)
    } catch (e) {
      log(`screenshot: ${(e as Error).message}`)
    }
  }

  // ---- Writing ----

  function flush(): Promise<void> {
    const d = session.drain()
    return queue(async () => {
      if (d.frames.length) await fsp.appendFile(file('frames.csv'), d.frames.join('\n') + '\n')
      if (d.metrics.length) await fsp.appendFile(file('metrics.csv'), d.metrics.join('\n') + '\n')
      if (d.events.mode === 'rewrite') await fsp.writeFile(file('events.jsonl'), d.events.lines.join('\n') + '\n')
      else if (d.events.lines.length) await fsp.appendFile(file('events.jsonl'), d.events.lines.join('\n') + '\n')
    })
  }

  function envJson(endedAt: number | null): string {
    const p = session.probeEnv()
    const page = session.pageInfo()
    const env = {
      monitor: { version: 1, packet: name, startedAt: new Date(startedAt).toISOString(), endedAt: endedAt ? new Date(endedAt).toISOString() : null, deepRecord: !!trace, pagesRun: deps.where },
      page: { url: page.url, title: page.title, device: deps.device() },
      screen: p.probe ? { width: p.probe.vw, height: p.probe.vh, devicePixelRatio: p.probe.dpr } : null,
      graphics: {
        webglContexts: p.contexts[0],
        webgpuContexts: p.contexts[1],
        webgpuAvailable: p.probe?.webgpu ?? null,
        threeRevision: p.probe?.three || null,
        featureStatus: (() => {
          try {
            return app.getGPUFeatureStatus()
          } catch {
            return null
          }
        })(),
        gpuInfo
      },
      measured: p.observes ? { longAnimationFrames: p.observes.loaf, inputTiming: p.observes.events, resourceTiming: p.observes.resources } : null,
      app: {
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
        v8: process.versions.v8,
        platform: process.platform,
        arch: process.arch,
        os: os.release(),
        cpus: os.cpus().length,
        cpuModel: os.cpus()[0]?.model ?? '',
        memoryGB: Math.round(os.totalmem() / 1073741824)
      }
    }
    const text = JSON.stringify(env, null, 2)
    return text.length > 40_000 ? JSON.stringify({ ...env, graphics: { ...env.graphics, gpuInfo: '(too large)' } }, null, 2) : text
  }

  function writeSummary(final: boolean): Promise<void> {
    const endedAt = Date.now()
    const summary = session.summary({
      endedAt,
      final,
      gitignore,
      device: deps.device(),
      trace: trace?.state === 'saved' ? 'trace.json.gz' : null,
      traceNote: trace?.note,
      unavailable
    })
    const env = envJson(final ? endedAt : null)
    return queue(async () => {
      await fsp.writeFile(file('summary.md'), summary)
      await fsp.writeFile(file('env.json'), env)
    })
  }

  async function housekeeping(): Promise<void> {
    // The newest 10 packets stay, nothing over 7 days old.
    try {
      const names = (await fsp.readdir(deps.root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name)
      for (const old of rotationPlan(names, Date.now(), { current: name })) await fsp.rm(path.join(deps.root, old), { recursive: true, force: true })
    } catch (e) {
      log(`rotation: ${(e as Error).message}`)
    }
  }

  function status(): void {
    const live = session.live()
    deps.emit({
      state: 'on',
      fps: live.fps,
      errors: live.errors,
      warnings: live.warnings,
      name,
      folder: dir,
      deep: trace?.state ?? null,
      deepSeconds: trace?.state === 'recording' ? Math.round((Date.now() - trace.started) / 1000) : undefined
    })
  }

  // ---- Deep record: a Chrome trace, at most 30 s and 30 MB, gzipped ----

  async function startTrace(): Promise<void> {
    if (!active || trace?.state === 'recording' || trace?.state === 'saving') return
    trace = { state: 'recording', started: Date.now() }
    session.event('deep-record', Date.now(), { state: 'started' })
    status()
    try {
      await send('Tracing.start', {
        transferMode: 'ReturnAsStream',
        streamFormat: 'json',
        streamCompression: 'gzip',
        traceConfig: { recordMode: 'recordUntilFull', traceBufferSizeInKb: 150_000, includedCategories: TRACE_CATEGORIES }
      })
      trace.timer = setTimeout(() => void endTrace(), L.traceSeconds * 1000)
    } catch (e) {
      trace = { state: 'failed', started: trace.started, note: `Deep record couldn’t start (${(e as Error).message}).` }
      session.event('deep-record', Date.now(), { state: 'failed', reason: (e as Error).message })
      status()
    }
  }

  async function endTrace(): Promise<void> {
    const t = trace
    if (!t || t.state !== 'recording') return
    if (t.timer) clearTimeout(t.timer)
    t.state = 'saving'
    status()
    const seconds = Math.round((Date.now() - t.started) / 1000)
    try {
      const done = new Promise<string | null>((resolve) => (traceDone = resolve))
      await send('Tracing.end', {}, 10_000)
      const stream = await withTimeout(done, 60_000)
      traceDone = null
      if (!stream) throw new Error('no trace came back')
      const out = fs.createWriteStream(file('trace.json.gz'))
      let written = 0
      let cut = false
      for (;;) {
        const chunk = await send('IO.read', { handle: stream, size: 1 << 20 }, 30_000)
        const buf = Buffer.from(String(chunk?.data ?? ''), chunk?.base64Encoded ? 'base64' : 'utf8')
        if (written + buf.length > L.traceBytes) {
          cut = true
          break
        }
        written += buf.length
        if (!out.write(buf)) await new Promise<void>((r) => out.once('drain', () => r()))
        if (chunk?.eof) break
      }
      await send('IO.close', { handle: stream }).catch(() => {})
      await new Promise<void>((resolve) => out.end(resolve))
      t.state = 'saved'
      t.note = cut ? 'The trace reached 30 MB and was cut short there.' : `Deep record: ${seconds} s.`
      session.event('deep-record', Date.now(), { state: 'saved', seconds, mb: Math.round(written / 104857.6) / 10, cut })
    } catch (e) {
      traceDone = null
      t.state = 'failed'
      t.note = `Deep record couldn’t be saved (${(e as Error).message}).`
      session.event('deep-record', Date.now(), { state: 'failed', reason: (e as Error).message })
      await fsp.rm(file('trace.json.gz'), { force: true }).catch(() => {})
    }
    status()
  }

  // ---- Start ----

  session.event('start', startedAt, { url: session.pageInfo().url, deepRecord: deps.deep })
  void (async () => {
    try {
      gpuInfo = await withTimeout(app.getGPUInfo('basic'), 3000)
    } catch {
      unavailable.push('Graphics card details (the browser didn’t say).')
    }
  })()
  try {
    const projectDir = path.dirname(path.dirname(deps.root))
    const gi = path.join(projectDir, '.gitignore')
    const plan = gitignorePlan(fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : null)
    if (plan.action === 'add' && plan.next !== undefined) {
      fs.writeFileSync(gi, plan.next)
      gitignore = 'added'
    } else gitignore = plan.action === 'covered' ? 'covered' : 'none'
  } catch (e) {
    log(`gitignore: ${(e as Error).message}`)
  }
  fs.writeFileSync(path.join(deps.root, 'latest'), latestText(name))
  void housekeeping()
  attach()
    .then(() => (deps.deep ? startTrace() : undefined))
    .catch((e) => log(`attach: ${(e as Error).message}`))
  timers.push(setInterval(() => void poll(), L.pollMs))
  timers.push(setInterval(() => void perf(), L.metricsMs))
  timers.push(setInterval(appMetrics, L.appMetricsMs))
  timers.push(setInterval(() => void flush(), L.flushMs))
  timers.push(setInterval(() => void writeSummary(false), L.summaryMs))
  setTimeout(() => {
    if (active) void writeSummary(false)
  }, 3000)
  status()

  return {
    get active() {
      return active
    },
    deep: () => void startTrace(),
    async stop(why = 'stopped') {
      if (!active) return
      // The last second's figures and the trace, then put the page back as it was.
      if (trace?.state === 'recording') await endTrace()
      await poll().catch(() => {})
      await perf().catch(() => {})
      active = false
      for (const t of timers) clearInterval(t)
      deps.emit({ state: 'saving', name, folder: dir })
      dbg.removeListener('message', onMessage)
      dbg.removeListener('detach', onDetach)
      wc.removeListener('render-process-gone', onCrash)
      wc.removeListener('unresponsive', onUnresponsive)
      wc.removeListener('responsive', onResponsive)
      wc.removeListener('did-navigate', onNavigate)
      wc.removeListener('page-title-updated', onTitle)
      app.removeListener('child-process-gone', onGone)
      if (alive() && dbg.isAttached()) {
        await send('Runtime.evaluate', { expression: `window[${JSON.stringify(key)}]?.stop()`, silent: true }, 2000).catch(() => {})
        if (scriptId) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId }, 2000).catch(() => {})
        await send('Log.disable', {}, 2000).catch(() => {})
        await send('Performance.disable', {}, 2000).catch(() => {})
        await send('Page.disable', {}, 2000).catch(() => {})
        try {
          if (!deps.keepAttached() && dbg.isAttached()) dbg.detach()
        } catch {
          // Already gone.
        }
      }
      session.event('stop', Date.now(), { why })
      await flush()
      await writeSummary(true)
      await queue(async () => {
        await fsp.writeFile(path.join(deps.root, 'latest'), latestText(name))
      })
      await housekeeping()
      deps.emit({ state: 'saved', name, folder: dir, deep: trace?.state ?? null })
    }
  }
}
