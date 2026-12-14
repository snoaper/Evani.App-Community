// Evani.dev is the default for game work in Evani.App (the owner's rule, 2026-10-26: "when anyone asks
// to make a game the default is to build an Evani.dev game ... and only builds something else if
// specifically asked"). Three parts, all pure (no Electron), tested in tests/evaniDevGames.test.mjs:
//   - the rule agents get (the Evani Bible, TOOL-07 and TOOL-20): build an Evani.dev
//     game unless the user names another target, launch it with evani_dev_show_game, and say where it loaded;
//   - the prompt engineer's line (promptEngineerCore.ts) and evaniFirstQuestions, which puts Evani.dev first
//     and recommended in its engine questions unless the user named another engine;
//   - the reply lines evani_dev_show_game returns (src/main/evaniDevShowGameCore.ts).
// An "Evani.dev game" is whatever the Evani.dev tab already loads (an apps/<name> folder with an
// evani.toml inside the Evani.Dev engine); games only, not other apps, websites, videos or animations.

import { humanGameChoice } from './gameEnginePolicy'
import { parseTabMap, withProjectTab } from './projectTabMemory'

import { SHOW_GAME_TOOL_NAME } from './bible/names' // words: the Evani Bible
export { SHOW_GAME_TOOL_NAME }
export const SHOW_GAME_TOOL_FULL_NAME = `mcp__vibedeck__${SHOW_GAME_TOOL_NAME}`

// What orchestrators and workers are told (one paragraph, so it fits every prompt's list).
import { EVANI_DEV_GAME_RULE } from './bible/tools' // words: the Evani Bible
export { EVANI_DEV_GAME_RULE }

// The prompt engineer's instruction line (buildPrompt's Instructions list).
export const EVANI_DEV_ENGINEER_RULE =
  '- Games: when the message asks to make, build or change a game and names no target or engine, the brief targets an Evani.dev game ' +
  '(Evani.App’s default), built so Evani.App’s Evani.dev tab loads it directly, and launched there. In any question about which engine, ' +
  'framework or target to use for a game, list "Evani.dev" first and recommend it (why: Evani.App builds games with Evani.dev by default). ' +
  'Only when the user explicitly names another target (a plain web page, Unity, Godot, Phaser…) brief that target instead. Games only: not other apps, websites, videos or animations.'

export const EVANI_DEV_OPTION = 'Evani.dev'
export const EVANI_DEV_WHY = 'Evani.App builds games with Evani.dev by default'

const EVANI_RE = /\bevani\s*\.?\s*dev\b/i
// Options that name another game engine or target: the question is an engine choice.
const OTHER_ENGINE_RE = /\b(?:unity|unreal|godot|phaser|three\.?js|babylon(?:\.?js)?|bevy|pygame|pixi(?:\.?js)?|plain\s+(?:html|web)|html5?\s+canvas|game\s*maker|construct|defold|love2d)\b/i

export interface EngineerQuestionLike {
  id: string
  text: string
  options: string[]
  recommended?: string
  recommendedWhy?: string
}

// Evani.dev first, and recommended, in the prompt engineer's engine questions: a question whose options
// name Evani.dev or another game engine. When the options name other engines only, Evani.dev is added
// first (keeping at most 5). Left alone when the user's own message chose another engine or opted out.
export function evaniFirstQuestions<Q extends EngineerQuestionLike>(questions: readonly Q[], original: string): Q[] {
  const choice = humanGameChoice(original, true)
  if (choice.optOut) return [...questions]
  const gameMessage = humanGameChoice(original).scope === 'game'
  return questions.map((q) => {
    const options = q.options ?? []
    const at = options.findIndex((o) => EVANI_RE.test(o))
    // Another engine in the options only counts for a game (a chart's "canvas or SVG" is no engine choice).
    const gameQuestion = gameMessage || /\b(?:game|gameplay|game\s+engine)\b/i.test(q.text)
    const engineQuestion = at >= 0 || (gameQuestion && options.some((o) => OTHER_ENGINE_RE.test(o)))
    if (!engineQuestion) return q
    const evani = at >= 0 ? options[at] : EVANI_DEV_OPTION
    const rest = options.filter((_, i) => i !== at)
    const next = [evani, ...rest].slice(0, 5)
    return { ...q, options: next, recommended: evani, recommendedWhy: EVANI_DEV_WHY }
  })
}

// ---- The reply lines evani_dev_show_game hands the agent ----

import { gameLoadedReply } from './bible/tools' // words: the Evani Bible
export { gameLoadedReply }

export const gameCantLoadReply = (game: string, why: string): string =>
  `${game} can't load in the Evani.dev tab (${why.replace(/[.\s]+$/, '')}). Would you like me to open it in your default browser instead?`

export const gameTabHiddenReply = (game: string, project: string): string =>
  `The Evani.dev tab is hidden in ${project}, so I haven't loaded ${game} there. I can ask you to show that tab, or open ${game} in your default browser instead. Which would you prefer?`

export const gameBrowserReply = (game: string): string => `I've opened ${game} in your default browser.`

// ---- The window's side of a launch (App.tsx, on the show-tab event) ----
// The saved per-project open tabs (localStorage "projectTabs", shared/projectTabMemory.ts) with Evani.dev
// as this project's tab: only that project changes, so a user on another project stays where they are and
// finds Evani.dev open when they next go there. The open-tab event that follows only reaches the project
// on screen (ProjectPanel.tsx ignores another project's), so nothing switches.
export function rememberEvaniDevTab(raw: string | null, projectId: string): string {
  return JSON.stringify(withProjectTab(parseTabMap(raw), projectId, 'evanidev'))
}

// A game's name for people: "apps/sky-race" -> "sky-race".
export const gameLabel = (game: string | null | undefined, fallback: string): string => {
  const g = (game ?? '').trim().replace(/^apps\//, '')
  return g || fallback
}

// OpenAI (Codex) workers get the same rule; their tool list may lack the launch tool.
import { EVANI_DEV_GAME_CODEX_RULE } from './bible/tools' // words: the Evani Bible
export { EVANI_DEV_GAME_CODEX_RULE }
