// The evani_dev_tab_status tool: a look at the Evani.dev tab for agents, so nobody has to
// open desktop control on Evani.App's own window (which is refused). It returns the tab's state
// (the window's DevView: state, error, fix, errorKind, liveApi, engine), the asset shown on its own
// if any, a time, and the last kit review cards (kitReviewLogCore.ts). With `picture: true` it adds
// a PNG of the Evani.dev panel taken offscreen from the app's own view. It never acts on the tab:
// it opens nothing, switches nothing, clicks nothing, and takes no mouse or keyboard.
// With `start: true` (and only then) it starts the engine in the background for a worker that needs
// it: the engine no longer runs by itself, and stops when unused (evaniDevIdleCore.ts).
// No Electron here: evaniDev.ts supplies the snapshot and the picture (evaniDevStatusTool.ts).

import { z } from 'zod'
import type { DevView } from '../shared/evaniDev'
import type { DevAssetFocus } from '../shared/evaniDevAssets'
import type { KitLogEntry } from './kitReviewLogCore'

export const DEV_STATUS_TOOL_NAME = 'evani_dev_tab_status'
export const DEV_STATUS_TOOL_FULL_NAME = `mcp__vibedeck__${DEV_STATUS_TOOL_NAME}`

export const DEV_STATUS_DESCRIPTION =
  "What Evani.App's Evani.dev tab shows for a project, as JSON. Use it instead of desktop control on Evani.App's own window (refused). " +
  'The engine only runs while someone needs it: if the engine’s live tools say the live server isn’t running, call this with start: true; ' +
  'it starts the engine in the background (waits up to 45 s) and keeps it while you use it; unused, it stops by itself after about 15 minutes. ' +
  'Returns open (the tab is open for that project) and onScreen, then state (idle, checking, starting, loading, up, error), ' +
  'game ("running", also while another tab is on screen, or "paused (window minimised)" and the like when Windows paused the page, so live commands wait until it is back), error, fix, errorKind, ' +
  'liveApi (what Evani.App and the engine speak), engine (folder, game, whether it is connected), the asset shown on its own (focus), a build problem if any, ' +
  'a timestamp, and the last kit review cards shown or sent back (time, app, card hash, shown or sent_back, failing item names). ' +
  'Set picture: true for a PNG of the Evani.dev panel (the game drawn into it); it is only taken while that tab is on screen. ' +
  'Without start it never starts anything, and it never opens, switches tabs or clicks.'

export const devStatusShape = {
  project: z.string().optional().describe("The project's id or name. Default: this project."),
  picture: z.boolean().optional().describe('Also return a PNG of the Evani.dev panel (only while its tab is on screen).'),
  kit_reviews: z.number().int().min(0).max(50).optional().describe('How many of the latest kit review log entries to include (default 10, 0 for none).'),
  start: z.boolean().optional().describe('Start the engine in the background if it is not running (you need its live tools). It stops by itself when unused.')
}

// What evaniDev.ts hands over (a copy of its state; reading it changes nothing).
export interface DevSnapshot {
  view: DevView
  tabOpen: string | null // the project whose tab is open (kept connecting)
  shown: string | null // the project whose tab was last on screen
  visible: boolean // the game page is placed and visible now
  connected: boolean // the page is up and the engine is answering
  paused?: string | null // "paused (window minimised)" etc. when Windows paused the page (shared/evaniDevHidden.ts)
  pausedNote?: string
  background?: string | null // the project a worker started the engine for, while its tab isn't open
}

export type DevPicture = { ok: true; png: string; what: string } | { ok: false; reason: string }

export interface DevStatusDesk {
  snapshot(): DevSnapshot
  picture(): Promise<DevPicture>
  kitReviews(n: number): KitLogEntry[]
  start?(projectId: string): Promise<void> // a worker needs the engine: start it in the background (waits a while)
  touch?(): void // a worker looked: the running engine counts as used
}

export type StatusResult = { content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]; isError?: boolean }

const clip = (s: string | undefined, n: number): string | undefined => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s)

export interface DevStatusJson {
  project: { id: string; name: string }
  at: string
  open: boolean
  onScreen: boolean
  background?: boolean // running for workers in the background (start: true), no tab open
  state: string
  game?: string // "running", or "paused (...)": Windows paused the page, so live commands can't be answered now
  pausedNote?: string
  error?: string
  fix?: string
  errorKind?: string
  action?: string
  liveApi?: DevView['liveApi']
  engine?: { root: string; game: string | null; via: string; connected: boolean; started: boolean; liveApiVersion: number | null | undefined }
  focus?: Pick<DevAssetFocus, 'id' | 'name' | 'kind' | 'path' | 'view'> | null
  engineNote?: string
  target?: string // which game this engine serves and how to aim it at another; with a pause, the route that never pauses
  buildIssue?: { kind: string; error?: string }
  note?: string
  kitReviews?: KitLogEntry[]
}

// The tab's state for one project. A tab that is closed for that project says so and nothing else
// (the page's state belongs to whichever project has it open).
export function devStatusJson(o: { snap: DevSnapshot; project: { id: string; name: string }; now: number; kitReviews: KitLogEntry[] }): DevStatusJson {
  const { snap, project } = o
  const open = snap.tabOpen === project.id
  const onScreen = open && snap.shown === project.id && snap.visible
  // Started for a worker (start: true) while no tab is open: its state is reported like an open tab's.
  const background = !open && !snap.tabOpen && !!snap.background && snap.background === project.id
  const base = { project: { id: project.id, name: project.name }, at: new Date(o.now).toISOString(), open, onScreen, ...(background ? { background: true } : {}) }
  const kit = { kitReviews: o.kitReviews }
  if (!open && !background) {
    return {
      ...base,
      state: 'closed',
      note: `The Evani.dev tab is not open for ${project.name}. Call again with start: true if you need the engine (it starts in the background and stops by itself when unused); this tool never opens the tab.`,
      ...kit
    }
  }
  const v = snap.view
  const api = v.liveApi
  return {
    ...base,
    state: v.state,
    ...(v.state === 'up' ? { game: snap.paused || 'running' } : {}),
    ...(v.state === 'up' && snap.paused && snap.pausedNote ? { pausedNote: snap.pausedNote } : {}),
    ...(v.error ? { error: v.error } : {}),
    ...(v.error && v.fix ? { fix: v.fix } : {}),
    ...(v.error && v.errorKind ? { errorKind: v.errorKind } : {}),
    ...(v.error && v.action ? { action: v.action } : {}),
    ...(api ? { liveApi: api } : {}),
    ...(v.engine ? { engine: { root: v.engine.root, game: v.engine.game, via: v.engine.via, connected: snap.connected, started: v.started, liveApiVersion: api ? api.engine : undefined } } : {}),
    focus: v.focus ? { id: v.focus.id, name: v.focus.name, kind: v.focus.kind, path: v.focus.path, view: v.focus.view } : null,
    ...(v.engineNote ? { engineNote: clip(v.engineNote, 200) } : {}),
    ...(v.state === 'up' && v.engine ? { target: targetNote(v.engine.game, snap.paused ?? null) } : {}),
    ...(v.buildIssue ? { buildIssue: v.buildIssue.kind === 'failed' ? { kind: 'failed', error: clip(v.buildIssue.error, 300) } : { kind: v.buildIssue.kind } } : {}),
    ...(api && api.engine === null && api.note ? { note: api.note } : {}),
    ...kit
  }
}

// Ivy & Soot, 5 Dec 2026: the background session was "paused (window covered)" and serving the project's main game,
// not the one under test, and nothing said how to reach the right one. Now the status names the game and the two ways on.
export function targetNote(game: string | null, paused: string | null): string {
  const serving = game ? `the game "${game}"` : 'this project’s own game'
  const other = `It serves ${serving}. To play another game in this project, call evani_dev_show_game with game: "<its folder under apps/>" (start: true starts only the project’s own game).`
  if (!paused) return other
  return `${other} It is ${paused}: Windows pauses it while Evani.App’s window is covered or minimised, so live commands wait. For checks that must run hidden whatever the window does, open the game’s built index.html with html_preview action "measure" (its own headless, muted browser at full frame rate; device for a phone).`
}

const unavailable: StatusResult = { content: [{ type: 'text', text: 'The Evani.dev tab status is not available right now.' }], isError: true }

// The tool's answer. `projects` are the app's projects; `caller` is the asking project's id.
export async function runDevStatus(o: {
  desk: DevStatusDesk | null
  args: { project?: string; picture?: boolean; kit_reviews?: number; start?: boolean }
  caller: string
  projects: { id: string; name: string }[]
  now: () => number
}): Promise<StatusResult> {
  if (!o.desk) return unavailable
  const want = (o.args.project ?? '').trim()
  const lower = want.toLowerCase()
  const project = want
    ? (o.projects.find((p) => p.id === want) ?? o.projects.find((p) => p.name.toLowerCase() === lower))
    : o.projects.find((p) => p.id === o.caller)
  if (!project) return { content: [{ type: 'text', text: `No project "${want}". Known projects: ${o.projects.map((p) => p.name).join(', ') || 'none'}.` }], isError: true }
  const n = o.args.kit_reviews ?? 10
  // Only an explicit start: true starts the engine; any other look just counts as using a running one.
  if (o.args.start === true && o.desk.start) {
    try {
      await o.desk.start(project.id)
    } catch (e) {
      return { content: [{ type: 'text', text: `Couldn't start the engine (${(e as Error).message}).` }], isError: true }
    }
  } else o.desk.touch?.()
  let json: DevStatusJson
  try {
    json = devStatusJson({ snap: o.desk.snapshot(), project, now: o.now(), kitReviews: n > 0 ? o.desk.kitReviews(n) : [] })
  } catch (e) {
    return { content: [{ type: 'text', text: `Couldn't read the Evani.dev tab (${(e as Error).message}).` }], isError: true }
  }
  const content: StatusResult['content'] = [{ type: 'text', text: JSON.stringify(json, null, 2) }]
  if (o.args.picture) {
    if (!json.onScreen) {
      content.push({ type: 'text', text: `No picture: the Evani.dev tab is not on screen for ${project.name}${json.open ? ' (it is open in the background)' : ''}. This tool never switches tabs.` })
    } else {
      const pic = await o.desk.picture().catch((e) => ({ ok: false as const, reason: (e as Error).message }))
      if (pic.ok) content.push({ type: 'image', data: pic.png, mimeType: 'image/png' }, { type: 'text', text: pic.what })
      else content.push({ type: 'text', text: `No picture: ${pic.reason}` })
    }
  }
  return { content }
}
