// "Update phone screens" without Electron (shared/phonePages.ts, docs/remote.md "Phone screens on the relay"):
// one update at a time, plain words for each step, and the availability check. The real deploy
// (relay/scripts/deploy.mjs --page-only, at below-normal priority) is injected by phonePages.ts, so tests mock it.
// Nothing here reads, keeps or prints a secret: availability only asks whether a section named `evani` exists.

import { PAGES_WORDS as W, type PagesOrder, type PagesState } from '../shared/phonePages'

// How a deploy ended: true (through), false (failed, no known reason), or the known reasons its exit code gives.
export type DeployOutcome = boolean | 'server-down' | 'disk-full' | 'page-failed'

// relay/scripts/deploy.mjs's exit codes (DEPLOY_EXIT in relay/scripts/aws.mjs): 3 = the relay server's
// Systems Manager link is down (it needs a restart), 4 = the relay server's disk is (nearly) full, 5 = the new page
// failed its check on the server, so the old one was put back.
export function deployOutcome(code: number | null): DeployOutcome {
  if (code === 0) return true
  if (code === 3) return 'server-down'
  if (code === 4) return 'disk-full'
  if (code === 5) return 'page-failed'
  return false
}

const FAILED_LINE: Record<Exclude<DeployOutcome, boolean>, string> = { 'server-down': W.serverDown, 'disk-full': W.diskFull, 'page-failed': W.pageFailed }

export interface PagesDeps {
  available(): boolean // can this PC update the server (script, server login, tools)?
  relay(): PagesOrder // what the last look said: the server's copy against this PC's
  // A fresh look just before deploying, so an older copy never goes over a newer one:
  // 'ok' (the server's is older or unknown), 'same' (nothing to do) or 'newer' (refuse).
  guard(): Promise<'ok' | 'same' | 'newer'>
  deploy(): Promise<DeployOutcome> // runs the page-only deploy; true when it went through
  afterDone(): Promise<void> | void // look at the relay's build again so the notice clears
  onChange(): void // the state changed: tell Settings
}

export interface PagesUpdater {
  state(): PagesState
  start(): Promise<PagesState> // the one entry: never two at a time, never when unavailable
}

export function createPagesUpdater(deps: PagesDeps): PagesUpdater {
  let phase: PagesState['phase'] = 'idle'
  let line = ''
  const set = (p: PagesState['phase'], l: string) => {
    phase = p
    line = l
    try {
      deps.onChange()
    } catch {
      // A courtesy.
    }
  }
  const state = (): PagesState => {
    const available = (() => {
      try {
        return deps.available()
      } catch {
        return false
      }
    })()
    // A finished run's line stays until the next one starts.
    return { available, phase, line: !available && phase !== 'running' ? W.unavailable : line, relay: deps.relay() }
  }
  return {
    state,
    async start() {
      if (phase === 'running') return { ...state(), line: W.already }
      if (!state().available) return state()
      // Newer already (said by the last look): refuse before anything runs.
      if (deps.relay() === 'newer') {
        set('idle', W.newer)
        return state()
      }
      set('running', W.running)
      let seen: 'ok' | 'same' | 'newer' = 'ok'
      try {
        seen = await deps.guard()
      } catch {
        seen = 'ok' // can't look: the page-only deploy still only ever writes this PC's own page
      }
      if (seen === 'newer') {
        set('idle', W.newer)
        return state()
      }
      if (seen === 'same') {
        set('done', W.done)
        return state()
      }
      let ok: DeployOutcome = false
      try {
        ok = await deps.deploy()
      } catch {
        ok = false
      }
      if (ok !== true) {
        set('failed', ok === false ? W.failed : FAILED_LINE[ok])
        return state()
      }
      try {
        await deps.afterDone()
      } catch {
        // The deploy went through; the next check clears the notice.
      }
      set('done', W.done)
      return state()
    }
  }
}

// Does an AWS credentials or config file have a section for `profile`? Only the headers are looked at.
export function hasAwsProfile(texts: readonly string[], profile: string): boolean {
  const name = profile.replace(/[^\w.-]/g, '')
  const re = new RegExp(`^\\s*\\[(?:profile\\s+)?${name}\\]\\s*$`, 'm')
  return texts.some((t) => re.test(t))
}

// The relay's page-only deploy helpers the button runs (the same list as rust-shell/scripts/relayFiles.mjs
// RELAY_PAGE_FILES, which the packager copies into the install; tests/phonePagesPackaged.test.mjs keeps them equal).
export const RELAY_PAGE_FILES = ['server.mjs', 'pack-page.mjs', 'scripts/deploy.mjs', 'scripts/aws.mjs'] as const

// Where the helpers are: <app>/relay when the app runs from the source folder, <app>/resources/relay in an
// install (package.mjs puts them there: a folder the fast Restart & update swaps). The first folder holding
// all of them, or null. `exists` is injected so tests can look at a packaged file listing.
export function relayDeployDir(appDir: string, exists: (p: string) => boolean, join: (...p: string[]) => string): string | null {
  for (const dir of [join(appDir, 'relay'), join(appDir, 'resources', 'relay')]) {
    if (RELAY_PAGE_FILES.every((f) => exists(join(dir, ...f.split('/'))))) return dir
  }
  return null
}

// The Node that runs the deploy: one on PATH, else the app's own (the installed app runs on a bundled
// node.exe, so a PC without Node still works). Electron's own binary is never used (it isn't plain Node).
export function deployNode(onPath: string | null, execPath: string, electron: boolean): string | null {
  if (onPath) return onPath
  return !electron && execPath ? execPath : null
}

export interface AvailabilityIn {
  script: boolean // the relay's page-only deploy helpers (relayDeployDir) are in this app's folder
  renderer: boolean // this PC's own built phone page (the one it serves) is there
  node: boolean
  aws: boolean // the AWS command line
  profile: boolean // a section named `evani` in the AWS files
}

export const pagesAvailable = (a: AvailabilityIn): boolean => a.script && a.renderer && a.node && a.aws && a.profile

// The deploy's command line: run-low (below-normal priority) runs node on deploy.mjs with this PC's own page.
export function deployArgs(o: { runLow: string; node: string; deploy: string; renderer: string }): { file: string; args: string[] } {
  return { file: o.node, args: [o.runLow, o.node, o.deploy, '--renderer', o.renderer, '--page-only'] }
}

// ---- By itself after an update (owner's card answer, 2026-11-09: "Yes, refresh it by itself"; his words: "if you
// update the Evani app, it updates the phone screen. It doesn't even ask.") ----
// When a look at the relay finds its phone screens older than this PC's (which happens after a Restart & update), the
// PC refreshes them itself, with no Yes/No anywhere, then tells connected phones ('page:changed') so they reload by
// themselves. Only where the update is possible (this PC has the relay's deploy helpers and its `evani` login: the
// owner's own PC), never in a hidden test copy, never over a newer copy (the updater's own guard looks again first),
// never while one runs, and once per pair of builds per run of the app: a failure isn't retried in a loop (the next
// start, or "Update phone screens", tries again).
export interface AutoRefreshIn {
  state: PagesOrder // the last look: the relay's copy against this PC's
  available: boolean
  phase: PagesState['phase']
  pc: string | null
  relay: string | null
  headless: boolean
  tried: ReadonlySet<string> // autoRefreshKey of each pair already tried this run
}

export const autoRefreshKey = (relay: string, pc: string): string => `${relay}>${pc}`

export function shouldAutoRefresh(o: AutoRefreshIn): boolean {
  if (o.headless || o.state !== 'stale' || !o.available || o.phase === 'running' || !o.pc || !o.relay) return false
  return !o.tried.has(autoRefreshKey(o.relay, o.pc))
}
