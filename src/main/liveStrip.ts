// Evani.Live's reserved strip, the processes (liveStripCore.ts says what it is; liveStream.ts uses it).
// Plain Node, no Electron: scripts/live-strip-check.mjs drives the same code against the real program.
//
//   - reserve: evani-strip.exe holds the strip (its own process: it gives the strip back when its input
//     closes, when told to, or when Evani.App's process ends, even if Evani.App is killed);
//   - panels: a second evani-strip.exe draws the panels in the strip (a crash there never touches
//     the strip); its buttons come back as page events;
//   - release: both told to stop, the strip given back and the work area checked; recover runs for
//     anything left (a crash), at start too.

import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { STRIP_PAGE_HTML, stripEventOf, type Box, type StripEvent, type StripFeed } from './liveStripCore'

export type Reserved = Extract<StripEvent, { event: 'reserved' }>

export interface StripDeps {
  exe: string | null
  dir: string // its own folder: the state file, the page, the panels' WebView2 data
  parentPid?: number
  log: (s: string) => void
  onEvent: (e: StripEvent, from: 'bar' | 'panels') => void
  test?: boolean // the panels take test lines (a synthetic click): checks only
}

export interface Strip {
  reserve(device: string, width?: number): Promise<Reserved | { error: string }>
  panels(rect: Box): Promise<{ excluded: boolean } | { error: string }>
  post(feed: StripFeed): void
  send(line: Record<string, unknown>): void // to the panels (tests: eval)
  topmost(on: boolean): void
  closePanels(): Promise<void> // the panels' window only (the strip stays kept): before they are opened again
  held(): Reserved | null
  panelsUp(): boolean
  barUp(): boolean // the strip program that holds the strip is running
  // Asks the strip program what Windows says now (is the strip still kept, where, the screen's work
  // area): the dynamic display's watch while live (liveStream.ts checkStrip). Null: no answer.
  status(ms?: number): Promise<Extract<StripEvent, { event: 'status' }> | null>
  release(): Promise<{ ok: boolean; repaired: boolean; words: string | null }>
  recover(force?: boolean): Promise<Extract<StripEvent, { event: 'recovered' }> | { event: 'recovered'; ok: false; error: string }>
  stateFile(): string
  pids(): number[]
}

const READY_MS = 8000
const PANELS_MS = 25_000 // WebView2's first start can take a while
const RELEASE_MS = 5000

function lines(p: ChildProcess, on: (e: StripEvent) => void, log: (s: string) => void): void {
  if (!p.stdout) return
  const rl = readline.createInterface({ input: p.stdout })
  rl.on('line', (l) => {
    const e = stripEventOf(l)
    if (e) on(e)
    else if (l.trim()) log(`strip: ${l.slice(0, 200)}`)
  })
  p.stderr?.on('data', (d) => log(`strip: ${String(d).slice(0, 300)}`))
}

const write = (p: ChildProcess | null, v: Record<string, unknown>) => {
  try {
    if (p && p.exitCode === null && p.stdin && !p.stdin.destroyed) p.stdin.write(`${JSON.stringify(v)}\n`)
  } catch {
    // Gone: its exit is handled.
  }
}

const exited = (p: ChildProcess, ms: number): Promise<boolean> =>
  p.exitCode !== null || p.signalCode !== null
    ? Promise.resolve(true)
    : new Promise((res) => {
        const t = setTimeout(() => res(false), ms)
        p.once('exit', () => {
          clearTimeout(t)
          res(true)
        })
      })

export function createStrip(d: StripDeps): Strip {
  let bar: ChildProcess | null = null
  let panels: ChildProcess | null = null
  let reserved: Reserved | null = null
  let releasing: Promise<{ ok: boolean; repaired: boolean; words: string | null }> | null = null
  // The give-back after the strip program ended by itself: a new reserve waits for it, or its recover
  // would read the new program's note and take the new strip away again.
  let afterExit: Promise<unknown> = Promise.resolve()
  const asking: Array<(e: Extract<StripEvent, { event: 'status' }> | null) => void> = []
  const state = path.join(d.dir, 'strip-state.json')
  const parent = String(d.parentPid ?? process.pid)
  const opts = { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'] }

  const runOnce = (args: string[], ms: number): Promise<StripEvent[]> =>
    new Promise((res) => {
      if (!d.exe) return res([])
      const got: StripEvent[] = []
      const p = spawn(d.exe, args, { ...opts, windowsHide: true })
      lines(p, (e) => got.push(e), d.log)
      p.stdin?.end()
      const t = setTimeout(() => p.kill(), ms)
      p.on('error', () => res(got))
      p.on('exit', () => {
        clearTimeout(t)
        res(got)
      })
    })

  const strip: Strip = {
    stateFile: () => state,
    held: () => reserved,
    panelsUp: () => !!panels && panels.exitCode === null,
    barUp: () => !!bar && bar.exitCode === null && !!reserved,

    status(ms = 2000) {
      const b = bar
      if (!b || b.exitCode !== null || !reserved) return Promise.resolve(null)
      return new Promise((res) => {
        let done = false
        const answer = (e: Extract<StripEvent, { event: 'status' }> | null) => {
          if (done) return
          done = true
          clearTimeout(t)
          const i = asking.indexOf(answer)
          if (i >= 0) asking.splice(i, 1)
          res(e)
        }
        const t = setTimeout(() => answer(null), ms)
        asking.push(answer)
        write(b, { op: 'status' })
      })
    },
    pids: () => [bar?.pid, panels?.pid].filter((n): n is number => typeof n === 'number'),

    async reserve(device, width) {
      if (!d.exe) return { error: 'The strip program isn’t in this copy of Evani.App.' }
      if (bar && bar.exitCode === null && reserved) return reserved
      await afterExit
      fs.mkdirSync(d.dir, { recursive: true })
      const args = ['reserve', '--device', device, '--state', state, '--parent', parent, ...(width ? ['--width', String(width)] : [])]
      const p = spawn(d.exe, args, { ...opts, windowsHide: true })
      bar = p
      p.stdin?.on('error', () => undefined)
      return await new Promise<Reserved | { error: string }>((res) => {
        let done = false
        const finish = (v: Reserved | { error: string }) => {
          if (done) return
          done = true
          clearTimeout(t)
          res(v)
        }
        const t = setTimeout(() => {
          finish({ error: 'Windows didn’t answer about the strip in time.' })
          write(p, { op: 'release' })
        }, READY_MS)
        lines(
          p,
          (e) => {
            if (e.event === 'reserved') {
              reserved = e
              finish(e)
            } else if (e.event === 'error') finish({ error: e.error })
            else if (e.event === 'status' && bar === p) for (const a of [...asking]) a(e)
            d.onEvent(e, 'bar')
          },
          d.log
        )
        p.on('error', (err) => finish({ error: `The strip program couldn’t start (${err.message}).` }))
        p.on('exit', (code) => {
          finish({ error: `The strip program stopped (code ${code}).` })
          const was = reserved
          if (bar === p) bar = null
          reserved = null
          // It ended without being asked (a crash, killed): give the strip back at once.
          if (was && !releasing) {
            afterExit = strip.recover(true).then((r) => d.log(`strip: ended by itself; recover ${JSON.stringify(r)}`))
            d.onEvent({ event: 'closed' }, 'bar')
          }
        })
      })
    },

    async panels(rect) {
      if (!d.exe) return { error: 'The strip program isn’t in this copy of Evani.App.' }
      if (panels && panels.exitCode === null) {
        write(panels, { op: 'rect', ...rect })
        return { excluded: true }
      }
      fs.mkdirSync(d.dir, { recursive: true })
      const page = path.join(d.dir, 'panels.html')
      fs.writeFileSync(page, STRIP_PAGE_HTML)
      const args = ['panels', '--rect', `${rect.x},${rect.y},${rect.width},${rect.height}`, '--page', page, '--data', path.join(d.dir, 'webview'), '--parent', parent, ...(d.test ? ['--test'] : [])]
      const p = spawn(d.exe, args, { ...opts, windowsHide: true })
      panels = p
      p.stdin?.on('error', () => undefined)
      return await new Promise((res) => {
        let done = false
        const finish = (v: { excluded: boolean } | { error: string }) => {
          if (done) return
          done = true
          clearTimeout(t)
          res(v)
        }
        const t = setTimeout(() => {
          finish({ error: 'The panels took too long to start.' })
          // never left behind half-started
          write(p, { op: 'quit' })
          p.stdin?.end()
          setTimeout(() => p.exitCode === null && p.kill(), 2000).unref?.()
          if (panels === p) panels = null
        }, PANELS_MS)
        lines(
          p,
          (e) => {
            if (e.event === 'shown') finish({ excluded: e.excluded })
            else if (e.event === 'error') finish({ error: e.error })
            d.onEvent(e, 'panels')
          },
          d.log
        )
        p.on('error', (err) => finish({ error: `The panels couldn’t start (${err.message}).` }))
        p.on('exit', () => {
          finish({ error: 'The panels closed.' })
          if (panels === p) panels = null
        })
      })
    },

    post: (feed) => write(panels, { op: 'post', data: feed }),
    send: (line) => write(panels, line),
    topmost: (on) => write(panels, { op: 'topmost', on }),

    async closePanels() {
      const pp = panels
      panels = null
      if (!pp || pp.exitCode !== null) return
      write(pp, { op: 'quit' })
      pp.stdin?.end()
      if (!(await exited(pp, RELEASE_MS))) pp.kill()
    },

    release() {
      if (releasing) return releasing
      releasing = (async () => {
        // Both told at once, the strip first (a quit may not wait for anything after this).
        const b = bar
        const said =
          b && b.exitCode === null
            ? new Promise<Extract<StripEvent, { event: 'released' }> | null>((res) => {
                const t = setTimeout(() => res(null), RELEASE_MS)
                const rl = b.stdout ? readline.createInterface({ input: b.stdout }) : null
                rl?.on('line', (l) => {
                  const e = stripEventOf(l)
                  if (e?.event === 'released') {
                    clearTimeout(t)
                    res(e)
                  }
                })
              })
            : null
        if (said && b) {
          write(b, { op: 'release' })
          b.stdin?.end()
        }
        const pp = panels
        panels = null
        if (pp && pp.exitCode === null) {
          write(pp, { op: 'quit' })
          pp.stdin?.end()
        }
        if (pp && pp.exitCode === null && !(await exited(pp, RELEASE_MS))) pp.kill()
        let result: { ok: boolean; repaired: boolean; words: string | null } = { ok: true, repaired: false, words: null }
        if (said && b) {
          const r = await said
          if (!(await exited(b, 2000))) b.kill()
          if (r) result = { ok: r.ok, repaired: r.repaired, words: r.ok ? null : 'Your screen’s right-hand part may still be kept. Press “Restore my screen” in the Live tab.' }
        }
        bar = null
        reserved = null
        // Anything left (the program killed, a note on disk): recover now.
        if (fs.existsSync(state)) {
          const r = await strip.recover(true)
          result = { ok: r.ok, repaired: result.repaired || ('repaired' in r && r.repaired), words: r.ok ? null : 'Your screen’s right-hand part couldn’t be given back. Press “Restore my screen” in the Live tab, or sign out of Windows and back in.' }
        }
        return result
      })().finally(() => {
        releasing = null
      })
      return releasing
    },

    async recover(force = false) {
      if (!d.exe) return { event: 'recovered', ok: false, error: 'The strip program isn’t in this copy of Evani.App.' }
      if (!fs.existsSync(state) && !force) return { event: 'recovered', ok: true, nothing: true, held: false, repaired: false }
      const got = await runOnce(['recover', '--state', state, ...(force ? ['--force'] : [])], 8000)
      const r = got.find((e): e is Extract<StripEvent, { event: 'recovered' }> => e.event === 'recovered')
      return r ?? { event: 'recovered', ok: false, error: 'The strip program didn’t answer.' }
    }
  }
  return strip
}
