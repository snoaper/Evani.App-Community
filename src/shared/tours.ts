// First-use walkthroughs (src/renderer/src/components/Tours.tsx): the tours as plain
// data. Each step points at a real control with a stable data-tour="…" id in the
// window's own markup, and says in a sentence or two what it is for. No tour text
// lives in any view: add a tour or a step here (tests/toursSeen.test.mjs checks that
// every target id exists in the source).
//
// A step's target is a data-tour id. Three families are made by the code around them:
//   settings-nav-<section>   a Settings section's button in the left list
//   setting-<id>             a Settings row (its id in SETTINGS_INDEX)
//   tab-<id>                 a project tab's button (ProjectPanel.tsx; the ids in projectTabs.ts)
// A step whose target isn't on screen is skipped, or uses its `fallback` if that is: a tab you
// hid, a Pause button while nothing is running, a sidebar part with nothing in it.
// Choosing the look is the first step of first-time setup (components/FirstRun.tsx LookStep),
// so no tour repeats it. Tour cards have no separate "Do this" box: a step that asks you to do
// something says so in its own words.
//
// Each tab also has its own first-open card (TAB_CARDS below; the tabs tour plays the same words).
//
// Five tours. Set up Evani.App starts by itself, once. Settings plays one Settings tab's steps the first
// time that tab is clicked. Chat controls and cards, Your project's tabs and Around the sidebar (`auto: false`) are there when
// you want them, from Settings › General › Show tutorials. Premium has no card yet: payments aren't live.

import type { SettingsSection } from './settingsSections'
import { aiTourStep, type AiSetup } from './aiReady'
import { EVANI_AI_TABS, PROJECT_TABS } from './projectTabs'

// 'helper': the one card the Evani helper opens (src/shared/helperTips.ts helperCard); not in TOURS.
export type TourId = 'setup' | 'chat' | 'tabs' | 'sidebar' | 'settings' | 'live' | 'helper'

export interface TourStepText {
  target: string
  title: string
  body: string // one or two plain sentences, saying what to do when there is something to do
}

// A tab's first-open card (TAB_CARDS): the same words as a tour step, without a target.
export interface TabCardText {
  title: string
  body: string
  // Built-in cards only (left out: 1). See the note above TAB_CARDS.
  version?: number
}

export interface TourStep extends TourStepText {
  // Used instead when the main target isn't on screen (e.g. no project is open yet).
  fallback?: TourStepText
  // Settings tour: open this section before pointing at the target.
  section?: SettingsSection
  // Live Stream tour: open this step of the tab's step-by-step setup first (LiveStreamPanel.tsx
  // listens for it; src/shared/liveGoLive.ts LIVE_STEPS).
  liveStep?: 'share' | 'banner' | 'numbers' | 'golive'
  // The tour version that added this step. Someone who finished an older version sees only the
  // steps added since, as "New in the tour" (newStepsOnly in toursSeen.ts). Left out: from the start.
  since?: number
}

export interface Tour {
  id: TourId
  title: string
  blurb: string // one line, shown under Settings › General › Show tutorials
  // Bump it to show the tour once more to everyone who has already seen an older one.
  version: number
  // 'app': after sign-in, over the main window. 'settings': the first time Settings opens.
  host: 'app' | 'settings'
  // false: it never starts by itself, only from Show tutorials. Left out: it starts once.
  auto?: boolean
  steps: readonly TourStep[]
}

// The longest a card's words may be (tests/toursSeen.test.mjs).
export const CARD_MAX_CHARS = 260

// The step about the AI account: its words depend on which accounts are connected (tourFor).
export const AI_STEP_TARGET = 'claude-status'

const CLAUDE_WORDS = aiTourStep({ mix: 'claude' })

// The Keys card. Two kinds of key, both true to it: the keys folder (key_list shows every project
// the names, never the values; key_get asks "Just this once" or "Use it freely in this project",
// main/keyFolderGate.ts) and the encrypted keys added here, which go only to the projects you pick.
export const KEYS_CARD =
  'Every project can see which API keys you have, but not the keys themselves. When one needs a key it asks, and you can allow it once or always. Keys you add here are encrypted and go only to the projects you pick.'

// The 5 Whys card (the setup tour and the Evani helper, src/shared/helperTips.ts). Its tick box only shows on a
// brief for a problem, so the tour step falls back to the prompt engineer's sparkle button.
export const FIVE_WHYS_CARD: TourStepText = {
  target: 'pe-fivewhys',
  title: '5 Whys',
  body: 'When you report a problem, the prompt engineer’s brief has a 5 Whys box. Ticked, the first agent finds out why it happens, with evidence, before changing anything, and shows you a “What we found” card.'
}

// "Your project's tabs": one card per tab, in the tab bar's order (shared/projectTabs.ts). The
// tab's button carries data-tour="tab-<id>" (ProjectPanel.tsx), so a hidden tab has no card.
const noProject: TourStepText = {
  target: 'project-empty',
  title: 'Your project’s tabs',
  body: 'Once you open a project, this side shows its tabs: threads, files, git, mail and more. Open a project, then play this tour again.'
}

// One short card per tab: the words the first-open card shows (components/TabCards.tsx, seen-state in
// toursSeen.ts) and the "Your project's tabs" tour plays, so there is one place to change them. Keyed by
// tab id: every id in shared/projectTabs.ts, and EVANI AI's own "every" (tests/toursSeen.test.mjs checks
// each one has a card whose title is the tab's name). A custom tab's card is made from its own manifest:
// customTabCard below.
// `version` (left out: 1): raise a card's version ONLY for a significant change to what that tab does. Everyone who has
// closed that card sees it once more (and no other card); never raise it for wording tweaks or small changes.
export const TAB_CARDS: Readonly<Record<string, TabCardText>> = {
  threads: {
    title: 'Threads',
    body: 'Every agent shows up here as a thread: Running, Quiet, Stuck or Waiting; Check now says why. In a project synced across your PCs, a row shows which PC asked for it. Tests and builds take turns in the Computer queue: reorder, pause or press ⚡ to put jobs first.',
    version: 3
  },
  mail: {
    title: 'Evani.Mail',
    body: 'Read, search and send email for this project, and let agents help sort it. The list keeps itself up to date and says when; what you do while the mailbox is out of reach waits, then happens. Needs an email account on your own domain (Premium).'
  },
  website: {
    title: 'Evani.app',
    body: 'The Evani website inside your project: browse the library and download playgrounds and models into it. This tab always stays on.'
  },
  evanidev: {
    title: 'Evani.dev',
    body: 'A live game engine to build and try small games and worlds, with a chat to your orchestrator right under it. Load in Evani.dev opens library items here from any project; Games shows what is loaded and running, with Stop.'
  },
  motion: {
    title: 'Evani.Motion',
    body: 'Choose a model for your film when several are available. Ask for an animation, preview it here and refine it in the same conversation. Shape the soundtrack in the Music editor, then save a video or GIF.'
    // 0.7.7: words only (songs, the Music editor and the live decks); the version stays 1.
  },
  live: {
    title: 'Evani.live',
    body: 'Stream a screen, window, game or camera to YouTube Live from three tabs: Live Studio (preview, scenes, live chat, music, Review & go live), Project Setup and Computer Setup. Plan streams and schedule them on YouTube. Nothing goes live until you say yes.',
    // 2 (0.4.0): the step-by-step setup, the health word, Be right back, banner locks and live numbers.
    // 3 (0.7.0): receive another PC’s screen through Evani.Link, the intro video, the phone stream deck.
    // 0.7.1: words only (the sound mixer, banners that play games with chat); the version stays 3.
    // 0.7.2: words only (each stream's chat log is kept); the version stays 3.
    // 0.7.6: words only (the stream size picker); the version stays 3.
    // 4 (0.8.0): the redesign into three tabs, the live chat and music player, the planner scheduling on YouTube.
    version: 4
  },
  files: {
    title: 'Files',
    body: 'See which files agents are reading or editing right now, browse the project’s files and open any of them.'
  },
  git: {
    title: 'Git',
    body: 'Your project’s saved history: new and changed files waiting to be saved, and the recent changes already saved.'
  },
  github: {
    title: 'GitHub',
    body: 'Sign in to GitHub to put this project online as a repository and upload new changes. Only if you use GitHub.'
  },
  mcp: {
    title: 'MCP & plugins',
    body: 'Extra tools agents can use, such as connections to other services. Add one once, from a pasted instruction or an Add to Evani.App button, and sign in on each AI account here; each project starts only the ones it uses or you switch on.'
  },
  viewer: {
    title: 'Viewer',
    body: 'Look at the 3D models, textures and scenes the agents make, and approve each one, ask for changes or reject it. Progress shows the screenshots helpers save as they work, by task.'
  },
  next: {
    title: 'Next steps',
    body: 'A ranked to-do list for this project. Send a step to the orchestrator when you are ready, and its work shows in Threads. Done and dismissed steps are kept and counted.'
  },
  workflows: {
    title: 'Evani.Workflows',
    body: 'Recipes for work Evani does often, shown as boxes and arrows. Helpers look here first and follow a recipe that fits, one step at a time, so it is done the same way every time. Click a box to read it or ask for your own; a recipe gives no permissions.'
    // 0.7.7: words only (helpers reuse a clear match straight away); the version stays 1.
  },
  map: {
    title: 'Evani.Map',
    body: 'A map of this project: its files in groups that belong together, the files most others lean on, and questions worth asking. Click a group, type a name to see what uses it, or right-click a thing and ask What is this?. EVANI AI’s map covers every project.'
    // 0.8.0: words only (right-click What is this?, EVANI AI's map of every project); the version stays 1.
  },
  design: {
    title: 'Design',
    body: 'See this project’s parts as previews. Pick another project from the list to follow its design system, or paste a claude.ai/design link; the master’s look is shared. It also shows which accounts may use Claude Design.',
    // 2: the shared master design system (0.2.11).
    version: 2
  },
  studio: {
    title: 'App Studio',
    body: 'Design a phone or tablet app in a device frame, or compare an existing app before and after a change, then approve it or ask for changes.'
  },
  collab: {
    title: 'Evani.Collaborate',
    body: 'Work on this project with other Evani users, PC to PC, no cloud copy. Agents share one folder, one writer per file; share files in the group chat or pause the link. All that arrives is scanned first; your private folder and own chat stay on this PC.'
  },
  costs: {
    title: 'Costs',
    body: 'An estimate of what this project’s work has used, worked out from list prices, so there are no surprises.'
  },
  disk: {
    title: 'Disk clean-up',
    body: 'EVANI AI’s own tab shows Keep and Remove for all projects. Clean up now removes files without asking again, and you can turn off weekly clean-up in Settings. If space allows, you can put held files back for up to two days.',
    // 0.7.2: words only (the automatic clean-up ships on; DiskAutoOnNote says so once), so the version stayed 1.
    // 2 (2 Dec 2026): it left the projects and lives in EVANI AI only (the owner's word), so the card shows once more.
    // 3: Clean up now no longer waits for a separate confirmation.
    version: 3
  },
  browser: {
    title: 'Browser',
    body: 'Open a web page for this project, such as your dev server, and mark parts of it with notes to send to the orchestrator.'
  },
  x: {
    title: 'X',
    body: 'This project’s own X account. Agents can draft posts for you, with videos you can play before you decide; nothing is posted unless you approve it.'
  },
  every: {
    title: 'Every project',
    body: 'EVANI AI’s own tab: all your projects at once, so you can see what is running and what needs you.'
  }
}

// The ids that need a card: every project tab, then EVANI AI's own (Disk clean-up, then "every").
export const TAB_CARD_IDS: readonly string[] = [...PROJECT_TABS.map((t) => t.id), ...EVANI_AI_TABS.map((t) => t.id), 'every']

// A tab with no card yet (a new tab someone forgot to add above) gets no step rather than crashing the
// window at start-up: tests/toursSeen.test.mjs still fails until its card is written.
const tabStep = (id: string): TourStep[] => {
  const card = TAB_CARDS[id]
  return card ? [{ target: 'tab-' + id, title: card.title, body: card.body }] : []
}

// A custom tab's card, from its own manifest (src/shared/customTabs.ts): its name and description as plain
// text (never HTML, length-capped), a plain line when it has no description, and the same fixed line about
// agents on every one. The words are drawn as text, so nothing in them can become markup.
export const CUSTOM_CARD_NO_DESCRIPTION = 'A tab of your own: it works like a small web page inside Evani.App, in every project.'
export const CUSTOM_CARD_AGENTS = 'Agents can use its actions only once you allow it.'
const DESCRIPTION_MAX = 170
const NAME_MAX = 40

// Control characters, invisible spaces and text-direction marks (by number, so no odd character sits in this file).
const invisible = (c: number): boolean => c < 32 || (c >= 0x7f && c <= 0x9f) || (c >= 0x200b && c <= 0x200f) || (c >= 0x2028 && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)

export function plainText(raw: unknown, max: number): string {
  const s = typeof raw === 'string' ? raw : ''
  const clean = s
    .replace(/<[/!?a-zA-Z][^>]*>?/g, ' ') // tags, including an unfinished one
    .split('')
    .map((ch) => (invisible(ch.charCodeAt(0)) ? ' ' : ch))
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
  if (clean.length <= max) return clean
  return clean.slice(0, max - 1).replace(/\s+\S*$/, '').replace(/[\s.,;:!?-]+$/, '') + '…'
}

export function customTabCard(tab: { name?: unknown; description?: unknown }): TabCardText {
  const title = plainText(tab.name, NAME_MAX) || 'Your tab'
  const description = plainText(tab.description, DESCRIPTION_MAX)
  const first = description ? (/[.!?…]$/.test(description) ? description : description + '.') : CUSTOM_CARD_NO_DESCRIPTION
  return { title, body: `${first} ${CUSTOM_CARD_AGENTS}` }
}

export const TOURS: readonly Tour[] = [
  {
    id: 'setup',
    title: 'Set up Evani.App',
    blurb: 'Add a project, check your AI account is ready, and say what you want. About a minute.',
    // 2: the prompt engineer (what, on or off) and custom tabs. People who saw version 1 are shown
    // only the steps marked since: 2, as "New in the tour".
    // 3 (0.2.11): 5 Whys, the "/" picker and chat search.
    version: 3,
    host: 'app',
    steps: [
      {
        target: 'project-add',
        title: 'Add a project',
        body: 'A project is a folder Evani.App works in. Press + above the list to start a new one, or to add a folder you already have.'
      },
      {
        target: AI_STEP_TARGET,
        ...CLAUDE_WORDS.main,
        fallback: { target: 'chat-start', ...CLAUDE_WORDS.fallback }
      },
      {
        target: 'chat-orchestrator',
        title: 'Your orchestrator',
        body: 'Every project has one orchestrator. It is who you talk to: it plans the work and hands tasks to agents.'
      },
      {
        target: 'chat-orchestrator',
        title: 'Who wrote what',
        body: 'Messages between AIs, such as an agent’s report to the orchestrator, sit in a pale blue box. Your own messages and the orchestrator’s replies to you look as before.',
        since: 3
      },
      {
        target: 'chat-box',
        title: 'Say what you want',
        body: 'Type what you would like done, in your own words. Enter sends it. You can add pictures, or type @ to point at another project.'
      },
      {
        target: 'chat-prompt-engineer',
        title: 'The prompt engineer',
        body: 'Say it casually: the prompt engineer turns each message into a clear brief. You confirm it before the orchestrator gets it, or send your own words as they are. With “Two send buttons” on (Settings › AI & replies), blue sends via it, pink sends straight.',
        since: 2
      },
      {
        target: 'chat-prompt-engineer',
        title: 'Switch it on or off',
        body: 'Press this sparkle button to turn it on or off for this project. Settings › Chat & agents sets the default. On suits big or vague jobs; off suits quick fixes you can state exactly.',
        since: 2
      },
      {
        ...FIVE_WHYS_CARD,
        since: 3,
        fallback: { ...FIVE_WHYS_CARD, target: 'chat-prompt-engineer' }
      },
      {
        target: 'chat-box',
        title: 'Pick a tool with /',
        body: 'Type / in any message box to pick one of your switched-on tools or plugins, such as Gmail, and the agent uses it for that request.',
        since: 3
      },
      {
        target: 'chat-orchestrator',
        title: 'Search the chat',
        body: 'Use the search box at the top of the chat, or press Ctrl+F, to find words in it. Each match is highlighted, and the arrows jump between them.',
        since: 3
      },
      {
        target: 'tab-threads',
        title: 'Watch the work',
        body: 'Each agent the orchestrator starts shows up as a thread here, with what it is doing and what it found. The other tabs hold files, git, mail and more.',
        fallback: {
          target: 'project-empty',
          title: 'Watch the work',
          body: 'When you open a project, this side shows its threads: each agent the orchestrator starts, what it is doing and what it found, plus tabs for files, git, mail and more.'
        }
      },
      {
        target: 'tab-threads',
        title: 'Build your own tabs',
        body: 'Ask your orchestrator for a tab of your own: a dashboard, a tool, anything that works as a web page. It appears in every project, and your orchestrator and its agents can change it any time you ask. Agents can use your tab’s actions too, once you allow it.',
        since: 2,
        fallback: {
          target: 'project-empty',
          title: 'Build your own tabs',
          body: 'Once a project is open, ask your orchestrator for a tab of your own: a dashboard, a tool, anything that works as a web page. It appears in every project.'
        }
      },
      {
        target: 'tab-threads',
        title: 'Boxed in and safe',
        body: 'A custom tab can only use the Evani features it lists, such as reading your Next steps, and only after you press Allow. It can never send, post or delete anything.',
        since: 2,
        fallback: {
          target: 'project-empty',
          title: 'Boxed in and safe',
          body: 'A custom tab can only use the Evani features it lists, and only after you press Allow. It can never send, post or delete anything.'
        }
      },
      {
        target: 'sidebar-evani-ai',
        title: 'EVANI AI',
        body: 'Your assistant for every project at once. Ask it what is running or what needs you, or press Ctrl+J from anywhere (and again to go back).'
      },
      {
        target: 'sidebar-settings',
        title: 'Settings',
        body: 'Accounts, keys, voice, theme and more live here. The first time you click each Settings tab, a short tour of that tab starts.'
      }
    ]
  },
  {
    id: 'chat',
    title: 'Chat controls and cards',
    blurb: 'The buttons around the message box, the usage numbers, and the cards agents show you.',
    version: 1,
    host: 'app',
    auto: false,
    steps: [
      {
        target: 'chat-permissions',
        title: 'Permissions',
        body: 'Ask permissions checks risky steps, and Always allow remembers a choice for this project. Choose Investigate only to read files without edits, or Temporary question to ask separately. CEO applies to the next job only.'
      },
      {
        target: 'chat-model',
        title: 'Model',
        body: 'Picks the AI model the orchestrator and the prompt engineer use; its agents choose their own. Which models you can pick is set in Settings › Chat & agents.'
      },
      {
        target: 'chat-effort',
        title: 'Effort',
        body: 'How hard the orchestrator thinks. More effort is slower and uses more of your plan. Its agents pick their own, and some models have no effort setting.'
      },
      {
        target: 'chat-mic',
        title: 'Dictate',
        body: 'Press the mic, talk, and your words are typed at the cursor; nothing is sent. Speech is recognised on this computer, so no audio leaves it. Esc cancels.'
      },
      {
        target: 'pe-concept',
        title: 'Concept review',
        body: 'Tick it in the brief for a quick, low-cost concept of the idea first: one HTML page you can open and try, such as a mock-up. Another form only if a page can’t show it. The agent waits for your OK before the full build.',
        fallback: { target: 'chat-prompt-engineer', title: 'Concept review', body: 'In the prompt engineer’s brief, Concept review asks for a quick, low-cost concept first, usually one HTML page you can open and try. The agent waits for your OK before the full build.' }
      },
      {
        target: 'pe-qqloop',
        title: 'QQloop',
        body: 'A separate reviewer checks each finished chunk while the worker fixes what it finds. They agree whether it needs a code review, a look at pictures, or both; you can choose. Ticks itself for visual work; uses extra plan usage.',
        fallback: { target: 'chat-prompt-engineer', title: 'QQloop', body: 'In the brief, QQloop has a separate reviewer check each finished chunk while the worker fixes what it finds: the code, pictures of the work, or both, agreed between them unless you choose. It uses extra plan usage.' }
      },
      {
        target: 'pe-egm',
        title: 'Game Builder',
        body: 'Tick EGM in the brief to build a game step by step: a game spec, concept pictures of play, a picture per asset, then a first playable Evani.dev game that swaps in each finished model. Off unless you tick it.',
        fallback: { target: 'chat-prompt-engineer', title: 'Game Builder', body: 'In the prompt engineer’s brief, the EGM tick builds a game step by step: a spec, concept pictures, a picture per asset, then a first playable Evani.dev game. Off unless you tick it.' }
      },
      {
        target: 'threads-menu',
        title: 'Usage menu',
        body: 'The ⋯ in the Threads header shows “This conversation: X% of session”: all this conversation has used so far, against one 5-hour window. So it can read over 100%. That is normal.',
        fallback: { target: 'tab-threads', title: 'Usage menu', body: 'In the Threads header, the ⋯ menu shows “This conversation: X% of session”: all it has used so far, against one 5-hour window. So it can read over 100%. That is normal.' }
      },
      {
        target: 'chat-orchestrator',
        title: 'Decision card',
        body: 'An agent asking you to choose. It lists the options, marks the one it recommends and says why. Pick one or write your own answer; work only waits when it truly needs you.'
      },
      {
        target: 'chat-orchestrator',
        title: 'Prior art card',
        body: 'Before building something new, a research worker looks at what others have made, on GitHub and elsewhere. If a ready-made project fits, it asks whether to use it, adapt it or just take ideas. Tick what to use, or press Build fresh.'
      },
      {
        target: 'chat-orchestrator',
        title: 'What we found card',
        body: 'For a problem you report: five Whys down to the root cause, each with its evidence (a guess says “Likely, not proven”), then the fix and how it was checked. It is for your information: the work carries on, and your comment goes to that agent.'
      },
      {
        target: 'chat-orchestrator',
        title: 'Ready to check card',
        body: 'When an agent finishes, three lines say what is different, what to check and what it means. Then press Looks good, or Needs changes and say what is wrong; your words go to that agent.'
      },
      {
        target: 'chat-orchestrator',
        title: 'Compare before & after',
        body: 'Opens from a ready card that changed web pages. It shows the old and new page side by side at desktop, tablet or phone width, with changed words highlighted. Then give your verdict.'
      }
    ]
  },
  {
    id: 'tabs',
    title: 'Your project’s tabs',
    blurb: 'What each tab on the project side is for, from Threads to X.',
    // 2 (0.2.12): drag tabs into your own order. 3 (0.7.0): workspaces, pins, More and the launcher (Ctrl+K).
    version: 3,
    host: 'app',
    auto: false,
    steps: [
      {
        target: 'tab-threads',
        title: 'Needs you',
        body: 'A number on the Threads tab means an agent is waiting for you, for example with a question. Open it to see which.',
        fallback: noProject
      },
      {
        target: 'work-buttons',
        title: 'Pause and Stop',
        body: 'Pause stops work at a safe point and loses nothing; Resume carries on. Stop ends it for good, then asks whether to remove what it did.'
      },
      // One card per tab, from the same words as the first-open card (TAB_CARDS).
      ...PROJECT_TABS.filter((t) => t.id !== 'threads').flatMap((t) => tabStep(t.id)),
      ...EVANI_AI_TABS.flatMap((t) => tabStep(t.id)),
      ...tabStep('every'),
      {
        target: 'tab-threads',
        title: 'Put tabs in your order',
        body: 'Drag a tab to a new place, or press Ctrl+Shift+Left or Right on it. The order is saved in the workspace, and a tab you turn back on returns to its old spot.',
        since: 2,
        fallback: noProject
      },
      {
        target: 'workspace-button',
        title: 'Workspaces, pins and the launcher',
        body: 'The button after Evani.Mail picks a workspace, the set of tabs on the bar; switching closes nothing. Tabs that don’t fit are under More, Ctrl+K finds any tab, and right-click pins one.',
        since: 3,
        fallback: noProject
      },
      {
        target: 'tab-threads',
        title: 'Hide tabs you don’t use',
        body: 'Right-click a project, then Customize tabs, to hide tabs. Nothing is deleted, and Threads and Evani.app always stay.'
      }
    ]
  },
  {
    id: 'sidebar',
    title: 'Around the sidebar',
    blurb: 'The project menu, chats, devices, “I’m away”, usage, schedules and pausing everything.',
    // 2 (0.2.12): Chats replaced the Lobby.
    version: 2,
    host: 'app',
    auto: false,
    steps: [
      {
        target: 'project-menu',
        title: 'The project menu',
        body: 'Right-click a project to pause, rename, set a goal, pick a robot, hide tabs (Customize tabs), group it or move its folder (Change path). Shred project, in red, removes it from this PC once you type its name; the folder goes to the Recycle Bin, nothing online.'
      },
      {
        target: 'sidebar-chats',
        title: 'Chats',
        body: 'Quick chats that are not tied to a project. Press + to pick which AI to chat with, and the chat opens like a project’s orchestrator. Double-click to rename one; × takes it off the list.',
        since: 2
      },
      {
        target: 'sidebar-devices',
        title: 'Devices',
        body: 'Phones and tablets that agents can test on. One agent uses a device at a time; the others wait their turn. Right-click one to set who may use it or its unlock PIN.'
      },
      {
        target: 'sidebar-away',
        title: 'I’m away',
        body: 'Switch this on when you step out. Questions that wait too long get their recommended choice, and at Full auto so do steps that can be undone, like a merge or a commit. Installing, publishing, deleting, paying and pushing always wait for you.'
      },
      {
        target: 'usage-toggle',
        title: 'AI Capacity',
        body: 'Shows how many of your AI accounts are available. Click it to open AI Usage & Capacity: each account’s own limits, such as weekly or Fable weekly, how much is used, when each resets, any unused resets and which account is in use.'
      },
      {
        target: 'whatsnew-button',
        title: 'What’s New',
        body: 'See what changed in each update. A new version shows a short video of what is new once; watch it again here. A dot means there is something you have not read yet.'
      },
      {
        target: 'pause-and-quit',
        title: 'Pause all and quit',
        body: 'Every agent finishes its current step, your work is saved, and then Evani.App closes. It carries on the next time you open it.'
      },
      {
        target: 'sidebar-schedules',
        title: 'Schedules',
        body: 'Send a prompt at a set time, when your usage resets, or after work finishes. Helpers can make schedules too; each one says which helper made it.'
      }
    ]
  },
  {
    id: 'settings',
    title: 'Settings',
    blurb: 'A look at every group: accounts and keys, AI, safety, usage, voice, the computer, your phone and mail, and the app.',
    // 3: Settings became a sidebar of eight groups (Design 1), so the cards point at the new groups.
    // 4: the three phone-remote cards (switch, pair, paired phones).
    version: 4,
    host: 'settings',
    // Never starts when Settings opens: clicking a Settings tab plays that tab's steps once
    // (settingsTabTour in toursSeen.ts). Show tutorials still plays all of it.
    auto: false,
    steps: [
      {
        target: 'settings-search',
        title: 'Search every setting',
        body: 'Search for “helpers” to limit how many helpers can work on a request. You can also set time, token and spending limits. Zero switches a limit off.',
        section: 'accounts'
      },
      {
        target: 'settings-nav-accounts',
        title: 'Accounts & plan',
        body: 'Connect Claude, ChatGPT or your own model and choose which account runs each project’s chat and agents. Under Google, sign in and turn on Gemini helpers for this project. ChatGPT threads can also save pictures in the project’s generated-images folder.',
        section: 'accounts'
      },
      {
        target: 'setting-localModels',
        title: 'Local models and tools',
        body: 'Each model or tool on this computer says what it is for and what it is not. Before a helper uses one, Evani.App checks that, and says what to use instead if it is the wrong job.',
        section: 'accounts'
      },
      {
        target: 'setting-evaniAccount',
        title: 'Evani account',
        body: 'One account for Evani.App and the evani.app website. Sign in to one and you are signed in to the other.',
        section: 'accounts'
      },
      {
        target: 'setting-keyVault',
        title: 'Keys',
        body: KEYS_CARD,
        section: 'accounts'
      },
      {
        target: 'setting-evaniItems',
        title: 'Evani library',
        body: 'Download ready-made playgrounds and models into a project, or share your own through the Evani library. Your X and GitHub accounts are here too.',
        section: 'accounts'
      },
      {
        target: 'settings-nav-models',
        title: 'AI & replies',
        body: 'Which AI does the work, which models helpers may use, who reviews their work (QQloop’s code and visual review), how much it writes back, and the prompt engineer that turns quick requests into a clear brief.',
        section: 'models'
      },
      {
        target: 'settings-nav-safety',
        title: 'Safety & working alone',
        body: 'What agents may do without asking, your own safety rules, and the “I’m away” switch that keeps work going while you are gone.',
        section: 'safety'
      },
      {
        target: 'settings-nav-usage',
        title: 'Usage & limits',
        body: 'Pause before your plan runs out, move work when an account runs low, and see what each 1% of your weekly limit bought.',
        section: 'usage'
      },
      {
        target: 'settings-nav-voice',
        title: 'Voice',
        body: 'Talk to EVANI AI, dictate into any box, or turn on “Hey Evani”. Listening and speech recognition stay on this computer; the speech model is downloaded once.',
        section: 'voice'
      },
      {
        target: 'settings-nav-computer',
        title: 'Computer & browser',
        body: 'What agents may use on this computer: your Chrome browser and Windows apps, how many heavy jobs run at once, plus speed, Save power (moving pictures hold still so the PC works less) and the disk clean-up rules.',
        section: 'computer'
      },
      {
        target: 'setting-heavyJobsLimit',
        title: 'Heavy jobs take turns',
        body: 'Test runs, builds and dev servers from helpers take turns, so they never all start at once. Set how many run together; the rest wait in line and start by themselves. Pause the queue here too.',
        section: 'computer'
      },
      {
        target: 'setting-resourceBudget',
        title: 'Keep your computer fast',
        body: 'Work the agents start stays under this share of your memory, processor and graphics card, so a busy project never slows everything down. Seventy percent suits most computers.',
        section: 'computer'
      },
      {
        target: 'settings-nav-plus',
        title: 'Evani Plus',
        body: 'The Premium features in one place: pair a phone with a QR code to reach Evani from anywhere, share files from it, link your other PC (Evani.Link) and set up mail. Have a promo code? Enter it here.',
        section: 'plus'
      },
      {
        target: 'setting-remoteSwitch',
        title: 'Use Evani from your phone',
        body: 'Lets your phone open your projects, chats, threads and mail from anywhere, through Evani’s encrypted relay. It is off until you turn it on, and is part of Premium.',
        section: 'plus',
        since: 4
      },
      {
        target: 'setting-remotePair',
        title: 'Pair a phone',
        body: 'Open the Evani Remote app and scan the code shown here, then allow the phone only if the same number shows on both. The code runs out quickly and locks after 3 wrong tries.',
        section: 'plus',
        since: 4
      },
      {
        target: 'setting-remoteDevices',
        title: 'Paired phones',
        body: 'Each paired phone is listed with when it was last seen and what it may do. Revoke cuts one off at once, and it has to pair again.',
        section: 'plus',
        since: 4
      },
      {
        target: 'settings-nav-tabs',
        title: 'Tabs',
        body: 'Choose which tabs show in every project or just one, switch on Labs features such as Evani.Collaborate, and make or share your own custom tabs. Hiding a tab never deletes anything in it.',
        section: 'tabs'
      },
      {
        target: 'settings-nav-app',
        title: 'App & projects',
        body: 'Where your projects live, crash reports, updates, and going back to the previous version if an update goes wrong.',
        section: 'app'
      },
      {
        target: 'setting-helper',
        title: 'The Evani helper',
        body: 'Now and then a little “?” points at a feature; click it to read that feature’s card. Press Ctrl+Shift+H to call it any time, or switch it off here.',
        section: 'app'
      },
      {
        target: 'setting-tutorials',
        title: 'Show tutorials',
        body: 'Missed one? Replay any tour from here, or show them all again. The sun, moon or star button at the top of a chat changes your look any time.',
        section: 'app'
      }
    ]
  },
  {
    // The Evani.live tab's "?" (How to set up) button plays it over the tab's real controls
    // (LiveStreamPanel.tsx, LiveDevices.tsx, LiveSteps.tsx, LiveLayoutPanel.tsx). Never by itself.
    // A step's liveStep scrolls the page to the part it points into. Version 2: part locks, live
    // numbers and the Get ready checklist. Version 3 (2026-11-07): one page, no steps: Cameras and
    // Mics with Set and Use, Screen share, Layout (where the camera turns on and off).
    // Version 4 (0.7.0): the Screen share step lists another PC's screen from Evani.Link.
    // Version 5 (0.8.0): the tab's three tabs (Live Studio, Project Setup, Computer Setup): cameras and mics
    // in Computer Setup, Share source, Readiness, Edit details and Review & go live.
    id: 'live',
    title: 'Set up a live stream',
    blurb: 'The Evani.live tab’s three tabs: Live Studio for the preview, scenes, this stream and Review & go live; Project Setup for the layout, banner and scenes; Computer Setup for cameras, mics and YouTube.',
    version: 5,
    host: 'app',
    auto: false,
    steps: [
      {
        target: 'live-camera',
        title: 'Cameras and mics',
        body: 'Cameras and mics are set up once for every project in Computer Setup › Devices. Use puts one on the stream; Set gives it a shortcut such as Ctrl+Alt+C that switches to it from any app while you are live.',
        since: 5,
        fallback: { target: 'tab-live', title: 'Cameras and mics', body: 'In the Evani.live tab, Computer Setup › Devices lists every camera and mic, for all your projects: Use picks one, Set gives it a shortcut. Press the ? at the tab’s top left to replay this tour.' }
      },
      {
        target: 'live-mic',
        title: 'Mics',
        body: 'Beside the cameras: Use picks the microphone your viewers hear, and Set gives it a shortcut that switches to it (it never mutes). Untick Microphone on to turn it off. An unplugged one keeps its shortcut, marked missing.',
        since: 3
      },
      {
        target: 'live-share',
        title: 'Share source',
        body: 'Share source picks a screen or window to show; a PC linked through Evani.Link that shares its screen is listed first. It never turns your camera off: the two go out together.',
        liveStep: 'share',
        since: 5
      },
      {
        target: 'live-arrange',
        title: 'Layout',
        body: 'The preview is exactly what goes out, camera included. In Project Setup, place the screen and the camera with one click, or drag their boxes in the preview.',
        liveStep: 'banner',
        since: 5
      },
      {
        target: 'live-layers',
        title: 'Layer order',
        body: 'Drag a row up or down to choose what sits in front: the camera, the shared screen or the banner.',
        liveStep: 'banner'
      },
      {
        target: 'live-banner',
        title: 'Banner',
        body: 'Turn on a strip with your title, tagline or live numbers. Pick a template, load one, or ask the AI to make one: it shows you a draft first, and nothing changes until you approve it.',
        liveStep: 'banner'
      },
      {
        target: 'live-locks',
        title: 'Lock what matters',
        body: 'Set each part of the banner to Locked, Position locked or Free. The AI can only change the parts you leave open, and its draft says what it left alone.',
        liveStep: 'banner',
        since: 2
      },
      {
        target: 'live-scenes',
        title: 'Scenes and their keys',
        body: 'Each scene keeps a whole setup: what is shared, the camera, the banner and the layout. Click one, or press Ctrl+Alt+1 to 9 in any app, even while live. Project Setup makes and changes them.',
        liveStep: 'banner',
        since: 5
      },
      {
        target: 'live-numbers',
        title: 'Live numbers',
        body: 'Pick what each number on the banner shows: YouTube viewers or subscribers, a number you type, or a goal. Every number says whether it is live, late or not connected.',
        liveStep: 'numbers',
        since: 2
      },
      {
        target: 'live-ready',
        title: 'Readiness',
        body: 'Live Studio’s Readiness list ticks each thing the stream needs. A line that needs you says why, with a button to fix it; Check again looks once more.',
        liveStep: 'golive',
        since: 5
      },
      {
        target: 'live-privacy',
        title: 'Who can watch',
        body: 'Unlisted: only people with the link. Public: anyone on YouTube. Private: only you, and you can change it any time, even while live.',
        liveStep: 'golive'
      },
      {
        target: 'live-more',
        title: 'Edit details, and YouTube',
        body: 'Edit details sets the title, description, category and tags, and can schedule the stream on YouTube. Sign in with Google once in Computer Setup › YouTube connections so Evani.App can go live on your channel.',
        liveStep: 'golive',
        since: 5
      },
      {
        target: 'live-go',
        title: 'Review & go live',
        body: 'Review & go live shows what will go out and asks you first. While you are live, one word says how it is going, YouTube’s problems are named in plain words, and End stream is at the top.',
        liveStep: 'golive',
        since: 5
      },
      {
        target: 'live-help',
        title: 'See this again',
        body: 'Press How to set up any time to replay this tour.'
      }
    ]
  }
]

export const tourById = (id: string): Tour | undefined => TOURS.find((t) => t.id === id)

// The tour as this person sees it: the AI step in words that are true for the accounts they
// have (shared/aiReady.ts). With Claude, the words are the same as TOURS has.
export function tourFor(id: string, ai: AiSetup): Tour | undefined {
  const tour = tourById(id)
  if (!tour || !tour.steps.some((s) => s.target === AI_STEP_TARGET)) return tour
  const words = aiTourStep(ai)
  return {
    ...tour,
    steps: tour.steps.map((s) => (s.target === AI_STEP_TARGET ? { ...s, ...words.main, ...(s.fallback ? { fallback: { ...s.fallback, ...words.fallback } } : {}) } : s))
  }
}

// Every target id a tour step can point at, main and fallback (for the tests).
export function tourTargets(tour: Tour): string[] {
  return tour.steps.flatMap((s) => [s.target, ...(s.fallback ? [s.fallback.target] : [])])
}
