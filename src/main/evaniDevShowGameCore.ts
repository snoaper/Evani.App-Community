// The evani_dev_show_game tool: launch an Evani.dev game in its own project's Evani.dev tab (the owner's
// rule, src/shared/evaniDevGames.ts). What it does, without Electron (tests/evaniDevShowGame.test.mjs):
//   - the game's project is the caller's (or the one named); the Evani.dev tab must be shown there (a tab
//     the user hid stays hidden: the reply says so and offers request_tab or the browser);
//   - the project must hold a game the tab can load (an Evani.Dev game project, the same engine the tab
//     uses); else the reply says it can't load there and offers the default browser, which never opens by itself;
//   - then the desk makes Evani.dev that project's open tab: shown at once when the user is on that
//     project, else only remembered in its saved view, so it is open when they next go there. The user's
//     project, window and focus never change;
//   - where: "browser" (only when the user asked for the browser, for that one launch) opens the game in
//     the default browser through the app's existing open-external path. Nothing is saved: Evani.dev
//     stays the default next time.
// evaniDev.ts supplies the desk (evaniDevShowGameTool.ts registers the tool).

import { z } from 'zod'
import { isTabShown } from '../shared/projectTabs'
import { SHOW_GAME_TOOL_NAME, gameBrowserReply, gameCantLoadReply, gameLabel, gameLoadedReply, gameTabHiddenReply } from '../shared/evaniDevGames'
import { SHOW_GAME_REPLY_EXAMPLE } from '../shared/bible/tools' // words: the Evani Bible

export { SHOW_GAME_TOOL_NAME }

export const SHOW_GAME_DESCRIPTION =
  'Launch an Evani.dev game in its project’s Evani.dev tab (the default place for every Evani.dev game). ' +
  'If the user is on that project the tab opens there; if they are on another project nothing on their screen changes: the game’s project just opens on its Evani.dev tab the next time they go to it. ' +
  'It never switches the user’s project, window or focus. Returns JSON with loaded, where, viewing and a reply line: tell the user that line ' +
  `(${SHOW_GAME_REPLY_EXAMPLE}). ` +
  'If the game can’t load there (not an Evani.dev game) or the tab is hidden in that project, loaded is false and the reply says so and offers the browser; never open the browser on your own. ' +
  'where: "browser" opens it in the user’s default browser instead: only when the user asked for that, for that one launch (Evani.dev stays the default). ' +
  'For a game that isn’t an Evani.dev game, where: "browser" needs url (its local http://localhost:PORT/ address).'

export const showGameShape = {
  project: z.string().optional().describe("The game's project (id or name). Default: this project."),
  game: z.string().optional().describe('Which game when the project holds several: its folder name under apps/ (e.g. "sky-race"). Default: the project’s own game.'),
  where: z.enum(['tab', 'browser']).optional().describe('"tab" (default): the Evani.dev tab. "browser": the default browser, only when the user asked for it.'),
  url: z.string().optional().describe('Only with where: "browser" for a game the Evani.dev tab can’t load: its local address (http://localhost:PORT/...).')
}

export interface ShowProject {
  id: string
  name: string
}

export type Loadable = { ok: true; game: string | null } | { ok: false; reason: string }

export interface ShowGameDesk {
  projects(): ShowProject[]
  viewing(): string | null // the project the user is on now (selectedProjectId)
  hiddenTabs(projectId: string): string[] // the tabs hidden in that project (Customize tabs, Settings › Tabs)
  loadable(projectId: string, game: string | null): Loadable // can the Evani.dev tab load it, and which game
  // Make Evani.dev the project's open tab and load the game (shown now only when the user is on it).
  showInTab(projectId: string, game: string | null, viewing: boolean): Promise<void>
  // The default browser (the app's open-external path): the game's engine page, or `url` when given.
  openBrowser(projectId: string, game: string | null, url: string | null): Promise<{ ok: true; url: string } | { ok: false; reason: string }>
}

export interface ShowGameJson {
  loaded: boolean
  where: 'evani.dev-tab' | 'browser' | null
  project: { id: string; name: string }
  game: string
  viewing: boolean // the user is on this project now (the tab opened in front of them)
  switchedProject: false // never: the user's project, window and focus are left alone
  reply: string // say this to the user
  note?: string // for the agent only
  url?: string
}

export type ShowGameResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

const text = (s: string, isError = false): ShowGameResult => ({ content: [{ type: 'text', text: s }], ...(isError ? { isError: true } : {}) })
const json = (j: ShowGameJson): ShowGameResult => text(JSON.stringify(j, null, 2))

// A loopback page only: the browser path never opens an outside site for an agent.
export function localGameUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const u = new URL(raw.trim())
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    return ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname.toLowerCase()) ? u.toString() : null
  } catch {
    return null
  }
}

const GAME_NAME = /^[a-z0-9_-]{1,64}$/i

// Can the Evani.dev tab load this project's game? `mine`: the project as an Evani.Dev game project
// (evaniDevCore.ts engineOfProject), `tab`: the engine the tab would use for it (resolveEngine),
// `games`: that engine's games (apps/<name> with an evani.toml), `game`: the one asked for, if any.
// `outside`: the games kept outside the engine in the project folder (evaniDevCore.ts outsideGamesOf), used
// when it isn't a game inside an engine; the tab's target then must be that game's folder (its appDir).
export function loadabilityOf(o: {
  mine: { root: string; game: string | null } | null
  tab: { ok: true; root: string; appDir?: string | null; game?: string | null } | { ok: false; reason: string }
  outside?: readonly { appDir: string; id: string }[]
  games: readonly string[]
  game: string | null
  sameFolder: (a: string, b: string) => boolean
}): Loadable {
  if (!o.mine) {
    const outside = o.outside ?? []
    if (outside.length > 1) return { ok: false, reason: `its project holds several Evani.dev games kept outside the engine (${outside.slice(0, 6).map((g) => g.id).join(', ')}), and the tab runs one game per project folder` }
    const one = outside[0]
    if (!one) return { ok: false, reason: 'it isn’t an Evani.dev game: its project has no evani.toml, neither inside an Evani.Dev engine nor in a game kept beside one (apps/<name>/evani.toml at its top or one folder down)' }
    if (o.game && o.game.toLowerCase() !== one.id) return { ok: false, reason: `“${o.game}” isn’t this project’s game (it holds ${one.id})` }
    if (!o.tab.ok) return { ok: false, reason: o.tab.reason }
    if (!o.tab.appDir || !o.sameFolder(o.tab.appDir, one.appDir)) return { ok: false, reason: 'the Evani.dev tab is set to another engine folder in its settings' }
    return { ok: true, game: o.tab.game ?? `apps/${one.id}` }
  }
  if (!o.tab.ok) return { ok: false, reason: o.tab.reason }
  if (!o.sameFolder(o.tab.root, o.mine.root)) return { ok: false, reason: 'the Evani.dev tab is set to another engine folder in its settings' }
  if (o.game) {
    if (!o.games.includes(o.game)) return { ok: false, reason: `“${o.game}” isn’t one of this engine’s games${o.games.length ? ` (${o.games.slice(0, 8).join(', ')})` : ''}` }
    return { ok: true, game: `apps/${o.game}` }
  }
  return { ok: true, game: o.mine.game }
}

export async function runShowGame(o: {
  desk: ShowGameDesk | null
  args: { project?: string; game?: string; where?: 'tab' | 'browser'; url?: string }
  caller: string
}): Promise<ShowGameResult> {
  if (!o.desk) return text('Launching games in the Evani.dev tab is not available right now.', true)
  const projects = o.desk.projects()
  const want = (o.args.project ?? '').trim()
  const project = want ? (projects.find((p) => p.id === want) ?? projects.find((p) => p.name.toLowerCase() === want.toLowerCase())) : projects.find((p) => p.id === o.caller)
  if (!project) return text(`No project "${want}". Known projects: ${projects.map((p) => p.name).join(', ') || 'none'}.`, true)
  const rawGame = (o.args.game ?? '').trim().replace(/^apps\//, '')
  if (rawGame && !GAME_NAME.test(rawGame)) return text('game is a folder name under apps/ (letters, digits, - and _).', true)
  const viewing = o.desk.viewing() === project.id
  const base = { project: { id: project.id, name: project.name }, viewing, switchedProject: false as const }
  const where = o.args.where ?? 'tab'
  const check = o.desk.loadable(project.id, rawGame || null)
  const game = gameLabel(check.ok ? check.game : rawGame, project.name)

  if (where === 'browser') {
    const url = o.args.url === undefined ? null : localGameUrl(o.args.url)
    if (o.args.url !== undefined && !url) return text('url must be a local address (http://localhost:PORT/...).', true)
    if (!check.ok && !url) return json({ ...base, loaded: false, where: null, game, reply: gameCantLoadReply(game, check.reason), note: 'Not an Evani.dev game: give where: "browser" with its local url (http://localhost:PORT/) to open it in the browser.' })
    const opened = await o.desk.openBrowser(project.id, check.ok ? check.game : null, url).catch((e) => ({ ok: false as const, reason: (e as Error).message }))
    if (!opened.ok) return json({ ...base, loaded: false, where: null, game, reply: `I couldn't open ${game} in your default browser (${opened.reason}).` })
    return json({ ...base, loaded: true, where: 'browser', game, url: opened.url, reply: gameBrowserReply(game), note: 'This launch only: the next launch goes to the Evani.dev tab again.' })
  }

  if (!isTabShown(o.desk.hiddenTabs(project.id), 'evanidev')) {
    return json({ ...base, loaded: false, where: null, game, reply: gameTabHiddenReply(game, project.name), note: 'The Evani.dev tab is hidden in that project and stays hidden: offer request_tab (tab "evanidev") or the default browser; do neither unless the user picks it.' })
  }
  if (!check.ok) {
    return json({ ...base, loaded: false, where: null, game, reply: gameCantLoadReply(game, check.reason), note: 'Nothing was opened. Open the default browser only if the user says yes (where: "browser" with its local url).' })
  }
  try {
    await o.desk.showInTab(project.id, check.game, viewing)
  } catch (e) {
    return text(`Couldn't load the game in the Evani.dev tab (${(e as Error).message}).`, true)
  }
  return json({
    ...base,
    loaded: true,
    where: 'evani.dev-tab',
    game,
    reply: gameLoadedReply(game, project.name),
    note: viewing
      ? 'The Evani.dev tab is open in front of the user.'
      : 'The user is on another project and stays there: no switch, no pop-up. The game’s project now opens on its Evani.dev tab when they next go to it; your reply is the only notice.'
  })
}
