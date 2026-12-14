// "Use Remote Computer's Resources": whether this PC may run its own jobs on the PC it is linked to (the owner, 19 Nov
// 2026: "allow me to turn on and off computer sharing … And if I turn off the resources whilst jobs are already going,
// they find themselves a happy place to sit and they should report back the progress before they actually
// disconnect"; his card: "get to a suitable place in a quick timeframe and send the jobs back to the original
// project"). The words, the view and the drain's steps; no Electron, no React (tests/linkResources.test.mjs).
//
// The switch lives in the drop-down under the Evani.Link box at the top of the sidebar (LinkQuickSwitch.tsx). It is
// the outbound twin of the Settings card's "Let my other PC run jobs on this PC" (src/main/linkJobsGate.ts): that one
// lets the other PC send work here, this one lets this PC send its work there (Sync with…, docs/sync-with.md).
//   - On (the default, as before): Sync with… may place a prompt typed here on the other PC.
//   - Off: every prompt typed here runs here. Jobs that are on the other PC already are drained first
//     (src/main/linkResourcesCore.ts): each is asked to park (src/main/syncEngineCore.ts parkRemote, job.park): it stops
//     at a safe step, its answers, its helpers' last states and its changed files come back to this PC's project, and
//     only then is the switch off. A job that hadn't started there comes back and runs here. After DRAIN_LIMIT_MS the
//     switch is off whatever is still out, and the drop-down names every job that didn't report back; nothing of any
//     job is deleted on either PC (its work stays in its work folder there until this PC has its changes).
//   - Turning it on again doesn't start parked jobs again by themselves.

export type ResourcesState = 'on' | 'off' | 'draining'

// One job on its way back while the switch turns off. `saving`: asked to park, its progress isn't here yet;
// `files`: parked, its changed files are on their way; `back`: its progress (and files) are here, or it hadn't started
// there and came back; `offline`: its PC isn't answering; `refused`: its changes couldn't be taken here (that PC keeps
// them, and the job's card offers Try again).
export type DrainStep = 'saving' | 'files' | 'back' | 'offline' | 'refused'

export interface DrainJob {
  job: string // the job's id (the window shows only its title)
  projectId: string
  title: string // the prompt, shortened
  pc: string // the PC that has it
  step: DrainStep
}

export interface ResourcesView {
  state: ResourcesState
  jobs: DrainJob[] // while draining: every job on its way back
  missed: DrainJob[] // after the last drain: the jobs that didn't report back in time ([] when all did)
  until: number // while draining: when it stops waiting (ms since 1970); 0 otherwise
  failed: string // why the last change couldn't be saved ('' when it was)
}

export const EMPTY_RESOURCES_VIEW: ResourcesView = { state: 'on', jobs: [], missed: [], until: 0, failed: '' }

// How long the drain waits for every job to report back (the owner's confirmed default, 19 Nov 2026).
export const DRAIN_LIMIT_MS = 60_000
// How long a parked job's helpers get on the PC that runs it to reach a safe step before they are ended there: well
// inside the drain's own limit, so their changed files can still come back in it.
export const PARK_SAFE_MS = 30_000

export const RESOURCES_LABEL = 'Use Remote Computer’s Resources'
export const SCREEN_SHARE_BUTTON = 'View Screen Share'

// The line under the switch: what it does, with the linked PC's name.
export function resourcesLine(pc: string): string {
  return pc ? `Run tasks on ${pc} (GPU, CPU, RAM, etc.)` : 'Run tasks on your other PC (GPU, CPU, RAM, etc.)'
}
export const RESOURCES_INFO =
  'On: a project you sync with your other PC can run its prompts there. Off: everything you type runs on this PC. Jobs already running there stop at a safe step and send their progress and changed files back here first.'
export const RESOURCES_OFF_LINE = 'Off. Everything you type runs on this PC.'
export const RESOURCES_NEEDS_LINK = 'Link your other PC first.'

export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

// The switch while it drains (the owner's assumption, 19 Nov 2026): it can't be clicked again until it is off.
export function turningOffWords(n: number): string {
  return `Turning off… ${plural(n, 'job')} saving progress`
}

export function stepWords(j: Pick<DrainJob, 'step' | 'pc'>): string {
  switch (j.step) {
    case 'saving':
      return 'Saving its progress…'
    case 'files':
      return 'Bringing its changed files back…'
    case 'back':
      return 'Back on this PC'
    case 'offline':
      return `${j.pc || 'Your other PC'} isn’t answering`
    case 'refused':
      return `Its changed files couldn’t be taken here; ${j.pc || 'your other PC'} still holds them`
  }
}

// After the drain: the jobs that didn't report back, in plain words. '' when every one did.
export function missedLine(missed: DrainJob[]): string {
  if (!missed.length) return ''
  const pcs = [...new Set(missed.map((j) => j.pc).filter(Boolean))]
  const where = pcs.length === 1 ? pcs[0] : 'your other PC'
  return `${plural(missed.length, 'job')} didn’t report back in time. Nothing was deleted: ${missed.length === 1 ? 'its work stays' : 'their work stays'} on ${where}, and ${missed.length === 1 ? 'its card' : 'their cards'} in the chat ${missed.length === 1 ? 'says' : 'say'} where ${missed.length === 1 ? 'it is' : 'they are'}.`
}

export const shortTitle = (text: string, max = 80): string => {
  const t = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}

// What a job typed here stands at in the drain, from this PC's own record of it (syncEngineCore.ts JobRec): `park` is
// the request and the other PC's answer, `back` its changed files, `state` 'ended' once its last answers and helper
// states are in this PC's copy of the log. `linked`: its PC is linked now.
export interface ParkRec {
  state: string
  park?: { done: boolean; ran: boolean; files: boolean }
  back?: { state: string } | null
}
export function parkStep(r: ParkRec, linked: boolean): DrainStep {
  const p = r.park
  const back = r.back?.state ?? ''
  if (p?.done && !p.ran) return 'back' // it hadn't started there: it came back and runs here
  if (back === 'refused') return 'refused'
  const ended = r.state === 'ended'
  const away = (step: DrainStep): DrainStep => (linked ? step : 'offline')
  if (back === 'kept' || back === 'brought') return ended ? 'back' : away('saving')
  if (back === 'expected' || back === 'again') return away('files')
  if (!p?.done) return away('saving')
  if (p.files) return away('files')
  return ended ? 'back' : away('saving')
}

// ---- The window's one shared copy (src/renderer/src/linkResourcesStore.ts wraps it; no React here) ----

export interface LinkResourcesApi {
  linkResourcesRead?(): Promise<ResourcesView>
  linkResourcesSet?(on: boolean): Promise<ResourcesView>
  onLinkResources?(cb: (v: ResourcesView) => void): () => void
}

export interface ResourcesStoreState {
  view: ResourcesView | null // null until the main side answers (or in a window without it)
  going: boolean | null // a click under way: where the switch is going (it shows that at once and can't be clicked again)
  failed: string // what the last click couldn't do
}

const isResources = (x: unknown): x is ResourcesView => !!x && typeof (x as ResourcesView).state === 'string' && Array.isArray((x as ResourcesView).jobs)

export function createLinkResourcesStore(api: LinkResourcesApi, errorText: (e: unknown) => string = (e) => (e instanceof Error ? e.message : String(e))) {
  let state: ResourcesStoreState = { view: null, going: null, failed: '' }
  const listeners = new Set<() => void>()
  let detach: (() => void) | null = null
  const set = (patch: Partial<ResourcesStoreState>): void => {
    state = { ...state, ...patch }
    for (const l of [...listeners]) l()
  }
  const attach = (): void => {
    if (detach) return
    let live = true
    const off = api.onLinkResources?.((x) => live && isResources(x) && set({ view: x }))
    detach = () => {
      live = false
      off?.()
    }
    api.linkResourcesRead?.().then(
      (x) => live && isResources(x) && set({ view: x }),
      () => {}
    )
  }
  return {
    get: (): ResourcesStoreState => state,
    subscribe(l: () => void): () => void {
      listeners.add(l)
      attach()
      return () => {
        listeners.delete(l)
        if (!listeners.size && detach) {
          detach()
          detach = null
        }
      }
    },
    // The owner's click. A second click while one is under way, or while it drains, does nothing.
    async set(on: boolean): Promise<void> {
      if (state.going !== null || state.view?.state === 'draining' || !api.linkResourcesSet) return
      set({ going: on, failed: '' })
      try {
        const v = await api.linkResourcesSet(on)
        set({ view: isResources(v) ? v : state.view, going: null, failed: isResources(v) ? v.failed : '' })
      } catch (e) {
        set({ going: null, failed: errorText(e) })
      }
    }
  }
}

// What the switch shows: where a click is going, else the main side's state ('draining' shows as going off).
export function resourcesShownOn(s: ResourcesStoreState): boolean {
  if (s.going !== null) return s.going
  return (s.view?.state ?? 'on') === 'on'
}

// The line a parked job's card adds, on the PC it was typed on ('' when it wasn't parked).
export function parkLine(r: ParkRec, pc: string): string {
  const p = r.park
  if (!p) return ''
  const name = pc || 'the other PC'
  if (!p.done) return ` You turned off Use Remote Computer’s Resources: ${name} stops it at a safe step and sends its progress back here.`
  if (!p.ran) return ` You turned off Use Remote Computer’s Resources before it started on ${name}, so it came back to this PC.`
  const back = r.back?.state ?? ''
  if (p.files && back !== 'kept' && back !== 'brought') return ` Parked on ${name} when you turned off Use Remote Computer’s Resources; its changed files are on their way back.`
  return ` Parked on ${name} when you turned off Use Remote Computer’s Resources: its progress${p.files ? ' and changed files are' : ' is'} here. It doesn’t start again by itself.`
}
