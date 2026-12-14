// "I'm away": while you're away, questions that would otherwise sit waiting
// for you are decided for you after a wait, so work carries on. One global
// setting (Settings > Chat & agents, the sidebar switch, the Burn mode dialog):
//
//   on           the switch. Off by default: nothing is ever decided for you
//                unless you turn it on, and then only once the wait has passed
//                (counted from when the question came in, or from when you
//                switched it on, whichever is later), so you can still answer.
//   level        how much may be decided (the slider):
//                  none  None: always wait for me (nothing is decided)
//                  low   Low-risk only: easy-to-undo everyday choices
//                  most  Most decisions: low and medium risk, and unclear ones
//                  full  Full auto: as Most, and risky questions get the safe
//                        answer ("not now") so work carries on
//   waitMinutes  how long a question waits for you first (default 10)
//
// Every question is sorted into low, medium, high or unknown risk (classifyAsk).
// Unknown means no risky words were found but it couldn't be placed either: you
// chose to have those answered anyway (faster) from Most decisions up, by EVANI AI
// (src/shared/tessDecides.ts), still bound by the never-approves list below; at
// Low-risk only they wait. A card with its own "Recommended" option (and Evani.App's own
// cards that recommend one: RECOMMENDED_SOURCES) gets that option as it is, in every
// project, once its lane allows it, within your safety level and guide (no EVANI AI needed);
// cards without one wait for her or for you. Each risk class is an oversight lane: a timeout
// paired with a default action (continue, reject, or stay queued; see
// awayLanes). Fixed, whatever the slider says:
//   - risky (high) questions are never decided by judgement: they wait for you,
//     or (Full auto) get the safe answer, which says don't do it now and leave
//     it ready for you; the question itself stays open for you;
//   - an auto-answer never approves committing, pushing, deploying, publishing,
//     posting, sending messages, deleting data, installing programs, tools, plugins
//     or models, spending money or restarting
//     Evani.App (the words sent to the agent say so every time), except at Full auto with the safety level
//     "Allow all except what can't be undone": then what can be undone (commits, merges, Restart & update)
//     goes ahead with its Recommended option (undoableAway, below);
//   - an auto-answer is never your own answer or permission: it is marked as
//     Evani.App's, in what the agent gets and on the card;
//   - X posts, X sign-ins, blocked writes, missed schedules and threads ready
//     to check are never decided for you (AUTO_SOURCES).
//
// Plain data and functions, no imports but types, so the main process, the
// window and the Node tests (tests/away.test.mjs) all use it.
// src/main/askUserCore.ts applies it (autoDecide); the window shows it
// (AwayControls.tsx, the cards in AskUser.tsx).

import type { AskOriginal, AskSource } from './askUser'
import type { SafetyCategory, SafetyLevel } from './safety'

export type AwayLevel = 'none' | 'low' | 'most' | 'full'
export const AWAY_LEVELS: readonly AwayLevel[] = ['none', 'low', 'most', 'full']

export interface AwaySettings {
  on: boolean
  level: AwayLevel
  waitMinutes: number
  since?: number // when it was switched on (ms); only while on
}

export const DEFAULT_AWAY_LEVEL: AwayLevel = 'most'
export const DEFAULT_AWAY_WAIT_MINUTES = 10
export const MIN_AWAY_WAIT_MINUTES = 1
export const MAX_AWAY_WAIT_MINUTES = 240

// The slider's stops, in plain words.
export const AWAY_LEVEL_INFO: Record<AwayLevel, { label: string; short: string; description: string }> = {
  none: {
    label: 'None: always wait for me',
    short: 'Nothing decided',
    description: 'Nothing is decided for you. Every question waits for your answer, as it does when you are here.'
  },
  low: {
    label: 'Low-risk only',
    short: 'Low-risk only',
    description: 'Small, easy-to-undo choices (wording, looks, which approach to take) are decided for you. Everything else waits for you.'
  },
  most: {
    label: 'Most decisions',
    short: 'Most decisions',
    description:
      'Everyday and medium-risk choices are decided for you, and so are unclear ones: EVANI AI decides them the way you would. Risky questions wait for you.'
  },
  full: {
    label: 'Full auto',
    short: 'Full auto',
    description:
      'As "Most decisions", and risky questions get the safe answer (don\'t do it now, leave it ready for you), so nothing sits blocked. The risky part still waits for you.'
  }
}

const clampWait = (value: unknown): number => {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_AWAY_WAIT_MINUTES
  return Math.min(Math.max(Math.round(n), MIN_AWAY_WAIT_MINUTES), MAX_AWAY_WAIT_MINUTES)
}

// The setting as saved (Settings.away), with defaults for anything missing or broken.
export function awayOf(settings: { away?: Partial<AwaySettings> | null } | null | undefined): AwaySettings {
  const a = settings?.away && typeof settings.away === 'object' ? settings.away : {}
  const on = a.on === true
  const level = AWAY_LEVELS.includes(a.level as AwayLevel) ? (a.level as AwayLevel) : DEFAULT_AWAY_LEVEL
  const since = on && Number.isFinite(Number(a.since)) && Number(a.since) > 0 ? Number(a.since) : undefined
  return { on, level, waitMinutes: clampWait(a.waitMinutes), ...(since ? { since } : {}) }
}

// A change from the window (any of on, level, waitMinutes), checked. Switching
// it on starts the clock (since); switching it off forgets it.
export function awayChange(prev: AwaySettings, change: unknown, now: number): AwaySettings {
  const c = change && typeof change === 'object' ? (change as Record<string, unknown>) : {}
  const next: AwaySettings = { on: prev.on, level: prev.level, waitMinutes: prev.waitMinutes, ...(prev.since ? { since: prev.since } : {}) }
  if ('on' in c) next.on = c.on === true
  if ('level' in c && AWAY_LEVELS.includes(c.level as AwayLevel)) next.level = c.level as AwayLevel
  if ('waitMinutes' in c) next.waitMinutes = clampWait(c.waitMinutes)
  if (next.on && (!prev.on || !next.since)) next.since = now
  if (!next.on) delete next.since
  return next
}

// "On · Most decisions after 10 min" / "Off"
export function awayStatusText(a: AwaySettings): string {
  if (!a.on) return 'Off'
  if (a.level === 'none') return 'On · nothing is decided for you'
  return `On · ${AWAY_LEVEL_INFO[a.level].short} after ${a.waitMinutes} min`
}

// ---- How risky a question is ----

export type AskRisk = 'low' | 'medium' | 'high' | 'unknown'

export const RISK_LABEL: Record<AskRisk, string> = { low: 'Low risk', medium: 'Medium risk', high: 'Risky', unknown: 'Unclear' }

export interface AskRiskCheck {
  risk: AskRisk
  why: string // plain words: what makes it that risky
}

// What kind of question it is, for the lessons you teach Evani.App
// (src/shared/awayLessons.ts): the risky things in it, else an install, another
// change to how things are built, an everyday choice, or unclear.
export type AskKind =
  | 'commit'
  | 'push'
  | 'deploy'
  | 'post'
  | 'delete'
  | 'money'
  | 'messages'
  | 'restart'
  | 'credentials'
  | 'outside'
  | 'install'
  | 'change'
  | 'choice'
  | 'unclear'

// Things that are never approved for you, and what they'd do, in plain words.
// The first rule is two kinds (commit, and push or merge): see askKinds.
const HIGH: { re: RegExp; words: string; kind: AskKind }[] = [
  {
    re: /\b(commit(s|ted|ting)?|push(es|ed|ing)?|force[- ]push\w*|merg(e|es|ed|ing)|rebas(e|es|ed|ing)|cherry[- ]pick\w*|squash\w*)\b(?![- ]notifications?)/,
    words: 'it would commit, push or merge changes',
    kind: 'commit'
  },
  {
    re: /\b(deploy\w*|publish\w*|releas(e|es|ed|ing)|go(es|ing)? live|(make|put|take) (it |this |them )?live|ship(ping|ped|s)? (it|this|them|the)|production|prod|app store|play store|google play|testflight)\b/,
    words: 'it would deploy, publish or release something',
    kind: 'deploy'
  },
  {
    re: /\b(tweet\w*|retweet\w*)\b|\b(post|share|announce)\w*\b[^.?!]{0,30}\b(on|to)\s+(x|twitter|reddit|discord|slack|linkedin|facebook|instagram|youtube|tiktok|mastodon|bluesky|hacker news|product hunt|social media|the blog)\b/,
    words: 'it would post or share something publicly',
    kind: 'post'
  },
  {
    re: /\b(delet\w*|wip(e|es|ed|ing)|purg\w*|eras(e|es|ed|ing)|truncat\w*|drop (the )?\w+ (table|database|collection)|overwrit\w*|reset (the )?(database|db|data|history|branch)|discard\w* (the |all |any |my |your |uncommitted |local )*(changes|work|edits)|git (clean|reset)|rm -rf|lose (the |any |all |unsaved )*(work|data|changes|progress))\b/,
    words: 'it would delete or overwrite data',
    kind: 'delete'
  },
  {
    // "Pay" as a figure of speech ("only games that use 3D models pay it", about a download's
    // size) isn't money: "pay it/this/that" counts only with a money word after it (now, back, in full...).
    re: /\b(pay(s|ing)?(?! (it|this|that)\b)|pay(s|ing)? (it|this|that) (now|today|off|back|upfront|up front|in full|monthly|yearly)|(i|we|you|me|to|should|shall|can|could) pay (it|this|that)|paid|payments?|purchas\w*|buy|buying|refund\w*|subscription\w*|subscribe|billing|invoice\w*|fees?|credit card|charg(e|es|ed|ing) (the |a |my |your )?(card|customers?|users?|account)|spend(ing)? (real )?money|paid (plan|tier|version))\b|[$£€]\s?\d/,
    words: 'it involves money or payments',
    kind: 'money'
  },
  {
    re: /\bsend\w* (out )?(an? |the )?(e-?mails?|newsletters?|sms|texts?|text messages?|invites?|invitations?)\b|\b(e-?mail|message|notify|contact) (the |all |our |your )?(users|customers|subscribers|clients|team|people|followers|everyone)\b/,
    words: 'it would send messages to people',
    kind: 'messages'
  },
  {
    re: /\brestart (and|&) update\b|\b(restart|quit|close|update|reinstall)(ing)? (vibedeck|evani(\.app)?)\b|\bpause (all )?and quit\b/,
    words: 'it would restart or update Evani.App',
    kind: 'restart'
  },
  {
    // Installing is the owner's, like publishing: "install/sideload/set up ...", or add, get, download or
    // pull in a program, package, tool, plugin, extension, library, dependency or model. "Add a button"
    // or "add a model to the scene" is a design choice, not an install.
    re: /\b(install\w*|sideload\w*|(add|adding|get|getting|grab|download\w*|pull(ing)? in|bring(ing)? in|set(ting)? up)\s+(?:(?:two|three|four|five|some|any|a|an|the|these|those|another|new|extra|more|few|several|free|open[- ]source|\d+)\s+){0,3}(?:[\w-]+\s+){0,2}(?:(?:tools?|helpers?|models?)\b(?!\s+(?:to|into|onto|in|on|at)\b)|(?:plug-?ins?|extensions?|add-?ons?|programs?|packages?|librar(?:y|ies)|dependenc(?:y|ies)|software|binar(?:y|ies)|sdks?|clis?|modules?|npm|pip)\b))/,
    words: 'it would install or download a program, package, tool, plugin or model',
    kind: 'install'
  },
  {
    re: /\b(passwords?|api[- ]?keys?|(access|auth|api) tokens?|credentials?|secrets?|sign(ing)?[- ]?in|log(ging)?[- ]?in|2fa|two[- ]factor|verification codes?|one[- ]time codes?|captcha)\b/,
    words: 'it needs your login, a key or a code',
    kind: 'credentials'
  },
  {
    re: /\b(outside (the|this) (project|folder)|another project|other projects?|system (settings|files|folders?)|registry|admin(istrator)? (rights|access)|firewall|antivirus)\b/,
    words: 'it reaches outside this project',
    kind: 'outside'
  }
]

// Choices that change how things are built or set up, but can be undone.
const MEDIUM =
  /\b(install\w*|dependenc\w*|packages?|librar(y|ies)|upgrad\w*|downgrad\w*|migrat\w*|refactor\w*|rewrit\w*|restructur\w*|renam\w*|remov\w*|replac\w*|mov(e|ing) (the |these |those |all )?(files?|folders?)|architecture|schemas?|databases?|config\w*|settings?|costs?|spend\w*|usage|budget|breaking|disabl\w*|turn(ing)? off|switch(ing)? (to|over)|licen[cs]e\w*|api|scope|bigger|larger|performance|security|privacy|backups?|branch\w*)\b/

// Everyday choices that are easy to change later.
const LOW =
  /\b(colou?rs?|wording|words?|text|copy|labels?|titles?|names?|naming|called|fonts?|icons?|layout|spacing|padding|margins?|styles?|styling|themes?|looks?|design|order|sizes?|position|placement|which (one|option|approach|version|design|style|layout|way)|prefer\w*|either|continue|carry on|proceed|go ahead|keep going|next|tests?|docs?|documentation|comments?|readme|examples?|placeholders?|defaults?|or)\b/

const clean = (text: string) =>
  text
    .toLowerCase()
    .replace(/[“”"`*_]/g, '')
    .replace(/’/g, "'")
    .replace(/\s+/g, ' ')
    .trim()

// "Nothing was committed", "I didn't push": a risky word the text itself denies.
const NEGATED = /(\bno|\bnot|\bnothing|\bnever|\bwithout|n't|\bnor)\b[^.!?]{0,30}$/

// Risky words in an agent's own surrounding words (a report, the end of a reply),
// skipping ones it says it didn't or won't do.
function contextHits(text: string): { rule: (typeof HIGH)[number]; match: string }[] {
  const found: { rule: (typeof HIGH)[number]; match: string }[] = []
  for (const rule of HIGH) {
    const re = new RegExp(rule.re.source, 'g')
    for (const m of text.matchAll(re)) {
      const before = text.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0)
      if (!NEGATED.test(before)) {
        found.push({ rule, match: m[0] })
        break
      }
    }
  }
  return found
}

// ask_user calls: the agent's own question, reason and impact. Others: Evani.App wrote the reason, so only the question.
const mainText = (original: AskOriginal, source: AskSource): string =>
  clean([...(source === 'ask' ? [original.question, original.reason, original.impact] : [original.question]), ...(original.options ?? [])].join('. '))

// The first rule's two kinds: committing, and pushing or merging.
const COMMIT = /\bcommit(s|ted|ting)?\b/g
const INSTALL = /\b(install\w*|dependenc\w*|packages?|librar(y|ies)|upgrad\w*|downgrad\w*)\b/

// What kind of question it is (the same reading as classifyAsk): every risky
// thing in it; else an install, another change, an everyday choice, or unclear.
// Permission prompts have none (lessons never answer them).
export function askKinds(original: AskOriginal, source: AskSource = 'ask'): AskKind[] {
  if (source === 'permission') return []
  const main = mainText(original, source)
  const kinds = new Set<AskKind>()
  const add = (rule: (typeof HIGH)[number], text: string) => {
    if (rule.kind !== 'commit') return void kinds.add(rule.kind)
    if (new RegExp(COMMIT.source).test(text)) kinds.add('commit')
    if (rule.re.test(text.replace(COMMIT, ' '))) kinds.add('push')
  }
  for (const rule of HIGH) if (rule.re.test(main)) add(rule, main)
  for (const hit of original.context ? contextHits(clean(original.context)) : []) add(hit.rule, hit.match)
  if (kinds.size) return [...kinds].sort()
  if (MEDIUM.test(main)) return [INSTALL.test(main) ? 'install' : 'change']
  return [LOW.test(main) ? 'choice' : 'unclear']
}

// How risky a question is. Cautious: a risky word anywhere in the question,
// its options or (for questions Evani.App found in a report or reply) the words
// around it makes it risky; a question it can't place is unclear (no risky words,
// but not clearly everyday either).
export function classifyAsk(original: AskOriginal, source: AskSource = 'ask'): AskRiskCheck {
  if (source === 'permission') return { risk: 'high', why: 'a step on this computer needs your permission' }
  const main = mainText(original, source)
  const risky = HIGH.filter((r) => r.re.test(main)).map((r) => r.words)
  for (const { rule } of original.context ? contextHits(clean(original.context)) : []) if (!risky.includes(rule.words)) risky.push(rule.words)
  if (risky.length) return { risk: 'high', why: joinWords(risky) }
  if (MEDIUM.test(main)) return { risk: 'medium', why: 'it changes how something is built or set up, but can be undone' }
  if (LOW.test(main)) return { risk: 'low', why: "it's an everyday choice that's easy to change later" }
  return { risk: 'unknown', why: "it has no risky actions in it, but Evani.App couldn't tell what kind of choice it is" }
}

const joinWords = (parts: string[]) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`)

// ---- What happens to a question while you're away ----

// Where a question can block work and may be decided for you. Never: X posts and
// sign-ins (only you publish or sign in), blocked writes (the write was already
// refused; allowing a folder is yours), missed schedules and threads ready to check
// (nothing waits on them).
export const AUTO_SOURCES: readonly AskSource[] = ['ask', 'question', 'report', 'permission']

// Evani.App's own fixed-choice cards that come with a "Recommended" option: picked for you
// only when they have one, only that option, and only when it isn't risky (else they wait).
// A review's suggested change (qqloop), a busy computer (resource), a job that couldn't finish
// (failed), a shared test device (device), a Prior art pick (research: its top pick, the report's
// #1). Never: the real mouse and keyboard (realinput: only your own click allows it) or a usage
// reset (reset: Evani.App never uses one by itself).
export const RECOMMENDED_SOURCES: readonly AskSource[] = ['qqloop', 'resource', 'failed', 'device', 'research']

// ---- Decisions and notices ----
//
// What a card is, for "I'm away":
//   decision  something waits on an answer: it may be decided for you (its lane, its recommended
//             option, your safety level and guide still apply)
//   notice    a heads-up or finished work to look at: nothing waits on an answer, so it stays
//             queued for you, never answered or dismissed for you
//   yours     only your own click: publishing, posting, signing in, paying for a model, restarting,
//             the real mouse and keyboard, letting an agent into a folder, site or tab, entering a
//             secret. Never decided for you, whatever the slider says.
export type AwayCardKind = 'decision' | 'notice' | 'yours'

const NOTICE_SOURCES: readonly AskSource[] = ['ready', 'build', 'schedule']
const YOURS_SOURCES: readonly AskSource[] = [
  'xpost',
  'xlogin',
  'publish',
  'evani',
  'modeluse',
  'adminjob',
  'realinput',
  'desktop', // desktop control of another app: only your own answer, on the PC or your phone
  'reset',
  'restart',
  'lookguard',
  'blocked',
  'tabaccess',
  'browsersite',
  'mail',
  'studio',
  'register',
  'spend' // CEO mode's spend request (OWN-13): only the owner pays for anything
]

export function awayCardKind(r: { source?: AskSource; fyi?: boolean }): AwayCardKind {
  const source = r.source ?? 'ask'
  if (r.fyi || NOTICE_SOURCES.includes(source)) return 'notice'
  if (YOURS_SOURCES.includes(source)) return 'yours'
  return 'decision'
}

// The note on a decision "I'm away" leaves for you because it has no recommended option to pick.
export const NO_RECOMMENDED_WHY = 'it has no recommended choice to pick, so only you can choose'

// Oversight lanes (the idea of HiveMQ's "human oversight" lanes; our own code):
// each risk class is a lane that pairs a timeout with a default action, taken
// once the timeout passes with no answer from you:
//   continue  EVANI AI decides it for you, the way you would (src/shared/tessDecides.ts),
//             or a lesson you taught does; if she can't, it waits for you
//   reject    the safe answer: don't do it now, leave it ready for you (work
//             carries on without it; the question stays open for you)
//   queue     nothing happens: it waits for you
// "I'm away" off, or the None stop: every lane queues (today's behaviour). Risky
// lanes never continue, whatever the slider says.
export type AwayLaneAction = 'continue' | 'reject' | 'queue'
export type AutoAction = Exclude<AwayLaneAction, 'queue'>

export interface AwayLane {
  action: AwayLaneAction
  afterMinutes: number // the timeout before the default action
}

const LANE_ACTIONS: Record<AwayLevel, Record<AskRisk, AwayLaneAction>> = {
  none: { low: 'queue', medium: 'queue', high: 'queue', unknown: 'queue' },
  low: { low: 'continue', medium: 'queue', high: 'queue', unknown: 'queue' },
  most: { low: 'continue', medium: 'continue', high: 'queue', unknown: 'continue' },
  full: { low: 'continue', medium: 'continue', high: 'reject', unknown: 'continue' }
}

export const AWAY_RISKS: readonly AskRisk[] = ['low', 'medium', 'high', 'unknown']

// The lanes as they stand now: each risk class's default action and timeout.
export function awayLanes(away: AwaySettings): Record<AskRisk, AwayLane> {
  const actions = away.on ? LANE_ACTIONS[away.level] : LANE_ACTIONS.none
  const lane = (risk: AskRisk): AwayLane => {
    let action = actions[risk]
    // Fixed, whatever the table above says: risky never continues.
    if (risk === 'high' && action === 'continue') action = 'reject'
    return { action, afterMinutes: away.waitMinutes }
  }
  return { low: lane('low'), medium: lane('medium'), high: lane('high'), unknown: lane('unknown') }
}

// What a slider stop does with a question of a given risk once its timeout has
// passed (null: it stays queued for you).
export function awayAction(level: AwayLevel, risk: AskRisk): AutoAction | null {
  const action = awayLanes({ on: true, level, waitMinutes: DEFAULT_AWAY_WAIT_MINUTES })[risk].action
  return action === 'queue' ? null : action
}

export const LANE_WORDS: Record<AwayLaneAction, string> = {
  continue: 'decided by EVANI AI',
  reject: 'safe answer (not now), still waits for you',
  queue: 'waits for you'
}

// ---- Usage and capacity cards: while away, always "Continue" on the same model ----
//
// The owner's rule (2026-10-25): with "I'm away" on, a usage or capacity card (the bundle is nearly
// used or out, work would be moved or switched, "Pause other work to make room" / "Continue until
// usage runs out" and the like) is answered with Continue: carry on on the same model until usage
// runs out, then wait for the reset. Never an option that changes the model (Opus to Sonnet or
// Haiku), the provider (Claude to OpenAI or Evani Cloud) or the worker's level, and no EVANI AI
// judgement or lesson in between. Moving between the owner's own Claude accounts on the same model
// is not a model change: placement does that by itself, not through a card. No Continue option on the
// card: the option that keeps the model and waits; none of those: a bundle or placement card waits
// for the owner, an agent's own question gets the same instruction in words.
//   bundle     "May Evani use another?" (bundle-fallback:<id>, src/main/bundleFallback.ts)
//   pick       "Which running work should pause to make room?" (bundle-fallback:<id>:pause): nothing is
//              ticked, so nothing pauses
//   placement  leaving the Claude bundle for OpenAI (claude-placement:): never a Yes
//   ask        an agent's own question about usage that offers a switch (ask_user, a report)
// Labels of the bundle card, kept equal to bundleFallbackCore.ts (tests/awayUsageCards.test.mjs).
export const BUNDLE_CONTINUE_LABEL = 'Continue until usage runs out (all jobs)'
// A bundle card raised before the rewording (2026-11-29).
const BUNDLE_CONTINUE_BEFORE = 'Continue until usage runs out'
export const BUNDLE_KEEP_LABEL = 'Keep paused and wait for my bundle'
export const BUNDLE_KEY_PREFIX = 'bundle-fallback:'
export const BUNDLE_PICK_SUFFIX = ':pause'
export const PLACEMENT_KEY_PREFIX = 'claude-placement:'
export const SAME_MODEL_CHOICE = 'Continued on the same model (you were away)'
export const NOTHING_PAUSED_ANSWER = 'Paused nothing (you were away)'
export type UsageCardKind = 'bundle' | 'pick' | 'placement' | 'ask'

const USAGE_TERM =
  /\b(usage|capacity|rate[- ]?limits?|quota|(session|weekly|week|5[- ]?hour|plan) limits?|limits? (reached|hit)|(ran|run|running) out|used up|out of (usage|room|capacity|credits)|nearly (used|out|full)|bundle)\b/i
const SWITCH_TERM =
  /\b(switch\w*|downgrad\w*|step(ping)? down|fall ?back|move (to|over)|moving to|change (the |its )?(model|worker|account|provider|level|effort)|cheaper|smaller|lighter|sonnet|haiku|opus|openai|codex|gpt|cloud credits|continue until|carry on|keep (going|waiting|paused)|wait for (the )?(reset|usage|room|limit))\b/i
const CONTINUE_OPTION = /\b(continue|carry on|keep going|go on|keep (it )?running|stay on|same model|until (usage|it|the (limit|usage)) runs? out)\b/i
const WAIT_OPTION = /\b(wait|hold (off|on)|keep (it )?(paused|waiting)|until (the )?(reset|room|usage))\b/i
// Words that change the model, the provider or the level (or spend credits to do so).
const CHANGES_MODEL = /\b(switch\w*|downgrad\w*|step(ping)? down|fall ?back|cheaper|smaller|lighter|lower|openai|codex|gpt|cloud|credits|sonnet|haiku|opus|move (to|over)|use (a|another))\b/i
const SWITCHY = /\b(switch\w*|downgrad\w*|step(ping)? down|fall ?back|cheaper|smaller|lighter|lower|openai|codex|gpt|cloud|credits|move (to|over)|use (a|another))\b/i
const keepsModel = (o: string): boolean => !CHANGES_MODEL.test(o) || (/\bsame model\b/i.test(o) && !SWITCHY.test(o))

// What kind of usage or capacity card this is, or null when it isn't one.
export function usageCardKind(r: { key?: string; source?: AskSource; original?: AskOriginal | null }): UsageCardKind | null {
  const key = r.key ?? ''
  if (key.startsWith(BUNDLE_KEY_PREFIX)) return key.endsWith(BUNDLE_PICK_SUFFIX) ? 'pick' : 'bundle'
  if (key.startsWith(PLACEMENT_KEY_PREFIX)) return 'placement'
  const source = r.source ?? 'ask'
  if (!['ask', 'question', 'report'].includes(source) || !r.original) return null
  const o = r.original
  const text = [o.question, o.reason, o.impact, ...(o.options ?? [])].filter(Boolean).join(' ')
  return USAGE_TERM.test(text) && SWITCH_TERM.test(text) ? 'ask' : null
}

// The option that keeps the model: Continue first, else one that waits; undefined when there is none.
function keepModelOption(kind: UsageCardKind, options: string[] | undefined): string | undefined {
  const list = options ?? []
  if (kind === 'bundle') return list.find((o) => o === BUNDLE_CONTINUE_LABEL || o === BUNDLE_CONTINUE_BEFORE) ?? list.find((o) => o === BUNDLE_KEEP_LABEL)
  if (kind === 'pick') return undefined // nothing ticked
  if (kind === 'placement') return safeOption(list) // "No" / "Not now": never the Yes that leaves Claude
  return list.find((o) => CONTINUE_OPTION.test(o) && keepsModel(o)) ?? list.find((o) => WAIT_OPTION.test(o) && keepsModel(o))
}

// The plan for a usage card, or null when it waits for the owner (not away, wait not over, or no
// option on a fixed card that keeps the model).
export function sameModelPlan(r: AutoCandidate, away: AwaySettings, now: number): AutoPlan | null {
  const kind = usageCardKind(r)
  if (!kind || !away.on || away.level === 'none') return null
  if (r.state !== 'pending' || r.auto || awayCardKind(r) !== 'decision') return null
  if (now < awayDeadline(r.createdAt, away)) return null
  const option = keepModelOption(kind, r.original.options?.length ? r.original.options : r.options)
  if (!option && (kind === 'bundle' || kind === 'placement')) return null
  return {
    action: 'continue',
    risk: 'low',
    riskWhy: 'carrying on with the same model is easy to change later',
    sameModel: kind,
    ...(option ? { option } : {})
  }
}

// ---- Full auto with "Allow all except what can't be undone": anything that can be undone goes ahead ----
//
// The owner's rule (2026-10-30, "all im away questions should be answered in the effort to progress so that we do
// not hang around"): with "I'm away" at Full auto and the safety level "Allow all except what can't be undone", a
// waiting decision whose risky part CAN be undone is answered after the wait with its Recommended option (else EVANI
// AI decides it, within the same limits), not given the safe answer: commits, merges and rebases on this computer,
// and Restart & update (it rolls back by itself when the new version fails; its card's choice is "Restart when jobs
// finish"). Still held for the owner, whatever the slider says: deleting data, money, deploying or publishing, posting,
// sending messages, logins and keys, installing, reaching outside the project, pushing changes out, and closing
// Evani.App (Pause all and close). Every other setting keeps the lanes above exactly as they were.
export const undoableAway = (away: AwaySettings, safety: SafetyLevel | undefined): boolean => away.on && away.level === 'full' && safety === 'all'

// The kinds that stay with the owner even then (pushing is checked by its own word: "merge" alone can be undone).
export const HELD_WHEN_UNDOABLE: readonly AskKind[] = ['delete', 'money', 'deploy', 'post', 'messages', 'credentials', 'install', 'outside']
const PUSH_WORD = /\b(force[- ]?push\w*|push(es|ed|ing)?)\b(?![- ]notifications?)/
const CLOSES_APP = /\b(quit|clos(e|es|ing)|shut(ting)? down|reinstall\w*|uninstall\w*)\b/

// Why a question's risky part can't be undone (so it stays with the owner), or null when everything risky in it can
// be undone (commits, merges, Restart & update). Only meaningful under undoableAway.
export function notUndoable(original: AskOriginal, source: AskSource = 'ask'): string | null {
  if (source === 'permission') return 'a step on this computer needs your permission'
  const kinds = askKinds(original, source)
  const held = kinds.filter((k) => HELD_WHEN_UNDOABLE.includes(k))
  if (held.length) return `it involves ${kindsAbout(held)}, which can't be undone`
  const text = mainText(original, source) + (original.context ? ` ${clean(original.context)}` : '')
  if (kinds.includes('push') && PUSH_WORD.test(text.replace(/\bpush notifications?\b/g, ''))) return "it would push changes out, which can't be undone here"
  if (kinds.includes('restart') && CLOSES_APP.test(text)) return 'it would close Evani.App, so nothing could carry on'
  return null
}

// What the agent is told it still may not do, under the rule above.
const NEVER_APPROVES_UNDOABLE =
  "The user's standing rule while away: anything that can be undone goes ahead (commits, merges and rebases on this computer, Restart & update). " +
  'It never approves pushing changes out, deploying, publishing, posting, sending messages, deleting data, installing or downloading programs, tools, plugins or models, ' +
  'spending money or closing Evani.App: leave any of those ready for the user.'

// How to undo it, for "While you were away" (its Undo button sends this to whoever asked), or undefined when it isn't
// something to undo by hand (a restart rolls back by itself; an everyday choice is answered differently instead).
export function undoHint(original: AskOriginal, source: AskSource = 'ask'): string | undefined {
  if (source === 'restart' || source === 'permission') return undefined
  const kinds = askKinds(original, source)
  if (!kinds.includes('commit') && !kinds.includes('push')) return undefined
  return (
    'Please undo what you did for this decision: revert the commit or merge it led to (a new revert commit; never a reset or force-push, ' +
    'nothing deleted), check the build still works, and tell me when it is done.'
  )
}

export interface AutoPlan {
  action: AutoAction
  risk: AskRisk
  riskWhy: string
  // Decided under the "anything that can be undone goes ahead" rule (undoableAway): its words to the agent allow the
  // undoable part (a commit, a merge, Restart & update) and still rule out the rest.
  undoable?: boolean
  sameModel?: UsageCardKind // a usage or capacity card: Continue on the same model (sameModelPlan)
  option?: string // the agent's own words for the option chosen, if one is
  lesson?: AppliedLesson // decided from a lesson you taught (src/shared/awayLessons.ts)
  // The card's own "Recommended" option(s), picked as they are (no EVANI AI): their places in the
  // options and the agent's words for each. Several only on a multi card that recommends several.
  picks?: { places: number[]; words: string[] }
}

// A lesson you taught, as used for one decision (src/shared/awayLessons.ts).
export interface AppliedLesson {
  ids: string[]
  action: 'go' | 'safe'
  at: number // when you taught it (the newest, if more than one)
  where: string // "Nesty" or "all projects"
  about: string // what kind of question, in plain words ("commits")
  kinds: AskKind[] // the kinds of question it covers
  answer?: string // what you said you'd have done
  example?: string // the question you taught it on
}

// Each kind of question in plain words: what it's about, and the doing (for
// "it never approves ...").
export const KIND_INFO: Record<AskKind, { about: string; doing?: string }> = {
  commit: { about: 'commits', doing: 'committing' },
  push: { about: 'pushing or merging', doing: 'pushing or merging' },
  deploy: { about: 'deploying, publishing or releasing', doing: 'deploying or publishing' },
  post: { about: 'posting publicly', doing: 'posting' },
  messages: { about: 'sending messages to people', doing: 'sending messages' },
  delete: { about: 'deleting or overwriting data', doing: 'deleting data' },
  money: { about: 'spending money', doing: 'spending money' },
  restart: { about: 'restarting or updating Evani.App', doing: 'restarting Evani.App' },
  credentials: { about: 'passwords, keys and codes', doing: 'entering passwords or keys' },
  outside: { about: 'things outside the project', doing: 'reaching outside the project' },
  install: { about: 'installing things', doing: 'installing or downloading programs, tools, plugins or models' },
  change: { about: 'changes to how things are built' },
  choice: { about: 'everyday choices' },
  unclear: { about: 'unclear questions' }
}

// "commits", "commits and pushing or merging"
export const kindsAbout = (kinds: readonly AskKind[]): string => joinWords(kinds.map((k) => KIND_INFO[k].about))

// "questions about commits", "everyday choices", "unclear questions": reads naturally for every kind
// (the last two already say what they are, so no "questions about unclear questions").
export const kindsQuestions = (kinds: readonly AskKind[]): string => {
  const own = kinds.filter((k) => k === 'choice' || k === 'unclear')
  const rest = kinds.filter((k) => k !== 'choice' && k !== 'unclear')
  const parts = [...(rest.length ? [`questions about ${kindsAbout(rest)}`] : []), ...own.map((k) => KIND_INFO[k].about)]
  return joinWords(parts)
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
// "9 Oct"
export const shortDate = (at: number): string => {
  const d = new Date(at)
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`
}

const RECOMMENDED = /\b(recommended|recommend|suggested|preferred|safest|default)\b/i
const SAFE_OPTION =
  /^\s*(no\b|nope|don'?t|do not|not (now|yet)|skip|wait|leave (it|them|this|that|as)|keep (it|them|things|the current|as|what)|cancel|hold (off|on)|later|stop|neither|none|ask me later|draft)/i

export const recommendedOption = (options: string[] | undefined): string | undefined => options?.find((o) => RECOMMENDED.test(o))
export const safeOption = (options: string[] | undefined): string | undefined => options?.find((o) => SAFE_OPTION.test(o.replace(/[’]/g, "'")))

// When a lane's timeout ends: counted from when the question came in or from
// when you switched "I'm away" on, whichever is later.
export const awayDeadline = (createdAt: number, away: AwaySettings, minutes = away.waitMinutes): number =>
  Math.max(createdAt, away.since ?? 0) + minutes * 60_000

export interface AutoCandidate {
  state: string
  key?: string // the waiting thing the card stands for (usage cards: usageCardKind)
  source?: AskSource
  createdAt: number
  original: AskOriginal
  choicesOnly?: boolean
  auto?: unknown
  step?: { category: SafetyCategory; why: string } // permission requests: what kind of step (src/shared/safety.ts)
  // A card of the one card desk (Stage 6 T3): whether it spends money or publishes. Only those wait for you.
  desk?: { outward: 'money' | 'publish' | null }
  // A step of a job the owner switched to ask-first mode (src/shared/askFirst.ts, SAFE-29): only his own click answers it.
  ownerOnly?: boolean
  recommended?: number // the card's "Recommended" option: its place in the options (askUser.ts)
  recommendedList?: number[] // several recommended at once (a multi card): all their places
  multi?: boolean // the card takes several options (ask_user multi)
  options?: string[] // the plain labels, when the agent's own options are missing
  restart?: { quit?: boolean; live?: boolean; disruptive?: boolean } // a Restart & update card (source 'restart'): Pause all and close, or a window-only update
}

// Something "I'm away" already gave the safe answer to, still open for you (an ask_user question): looked at again
// when the "can be undone" rule now lets it go ahead (a card from before the rule, or from before you set Full auto).
const safeAnswered = (r: Pick<AutoCandidate, 'auto'>): boolean => (r.auto as { action?: string } | undefined)?.action === 'reject'

// A Restart & update card (or its pre-flight wait's card): its own Recommended option once the wait has passed, only
// under the "can be undone" rule; Pause all and close never (nothing could carry on).
const RESTART_UNDO_WHY = 'Restart & update can be undone: it checks the new version starts and rolls back by itself if it fails'
function restartPlan(r: AutoCandidate, away: AwaySettings, now: number, safety: SafetyLevel | undefined): AutoPlan | null {
  if (!undoableAway(away, safety) || r.auto || r.restart?.quit) return null
  const options = r.original.options?.length ? r.original.options : (r.options ?? [])
  const i = r.recommended
  if (typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= options.length) return null
  if (now < awayDeadline(r.createdAt, away)) return null
  return { action: 'continue', risk: 'high', riskWhy: RESTART_UNDO_WHY, undoable: true, option: options[i], picks: { places: [i], words: [options[i]] } }
}

// The card's own "Recommended" option(s) (askUser.ts recommendationsOf), as places and the agent's
// words: one, or (a multi card) every one it recommends, in the card's order. Only for questions to
// you and Evani.App's own cards that recommend one (RECOMMENDED_SOURCES); never a permission.
export function structuredPicks(
  r: Pick<AutoCandidate, 'source' | 'choicesOnly' | 'recommended' | 'recommendedList' | 'multi' | 'original' | 'options'>
): { places: number[]; words: string[] } | undefined {
  const source = r.source ?? 'ask'
  const ownCard = RECOMMENDED_SOURCES.includes(source)
  if ((r.choicesOnly && !ownCard) || !(['ask', 'question', 'report'].includes(source) || ownCard)) return undefined
  const options = r.original.options?.length ? r.original.options : (r.options ?? [])
  const valid = (i: unknown): i is number => typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < options.length
  const first = valid(r.recommended) ? [r.recommended] : []
  const listed = r.multi && Array.isArray(r.recommendedList) ? r.recommendedList.filter(valid) : []
  const places = [...new Set([...first, ...listed])]
  if (!places.length) return undefined
  const picked = r.multi ? places.sort((a, b) => a - b) : places.slice(0, 1)
  return { places: picked, words: picked.map((i) => options[i]) }
}

// The card's own "Recommended" option (the first, if several), in the agent's words.
export function structuredRecommended(
  r: Pick<AutoCandidate, 'source' | 'choicesOnly' | 'recommended' | 'recommendedList' | 'multi' | 'original' | 'options'>
): string | undefined {
  return structuredPicks(r)?.words[0]
}

// Which kinds of step a safety level allows by itself (src/shared/safety.ts; kept
// here as plain data so this file needs no imports but types).
const SAFETY_ALLOWS: Record<SafetyLevel, readonly SafetyCategory[]> = {
  ask: [],
  low: ['read', 'edit'],
  most: ['read', 'edit', 'command', 'web'],
  all: ['read', 'edit', 'command', 'web', 'outside']
}
export const safetyAllows = (level: SafetyLevel | undefined, category: SafetyCategory | undefined): boolean =>
  !!level && !!category && category !== 'irreversible' && (SAFETY_ALLOWS[level] ?? []).includes(category)

// What to do with a question now, or null to leave it for you. `safety`: your
// safety level (unset: "Ask me for everything", as before).
export const DESK_AWAY_WHY = 'only spending money and publishing wait for you while you’re away; this step does neither'
export function planAuto(r: AutoCandidate, away: AwaySettings, now: number, safety?: SafetyLevel): AutoPlan | null {
  if (!away.on) return null
  if (r.state !== 'pending') return null
  // Restart & update's card: yours, except under the "can be undone" rule (restartPlan).
  if (r.source === 'restart') return restartPlan(r, away, now, safety)
  // Already decided, unless it only got the safe answer and the "can be undone" rule now lets it go ahead.
  const reopen = !!r.auto && safeAnswered(r) && undoableAway(away, safety)
  if (r.auto && !reopen) return null
  const plan = planAutoOnce(r, away, now, safety)
  return reopen && !(plan?.action === 'continue' && plan.undoable) ? null : plan
}

function planAutoOnce(r: AutoCandidate, away: AwaySettings, now: number, safety?: SafetyLevel): AutoPlan | null {
  // Only decisions: notices stay queued for you, and what only your click can do stays yours.
  if (awayCardKind(r) !== 'decision') return null
  // Usage and capacity cards: Continue on the same model, or wait for you; nothing else decides them.
  if (usageCardKind(r)) return sameModelPlan(r, away, now)
  const source = r.source ?? 'ask'
  const ownCard = RECOMMENDED_SOURCES.includes(source)
  if (!AUTO_SOURCES.includes(source) && !ownCard) return null
  if (r.choicesOnly && source !== 'permission' && !ownCard) return null
  // A step of a job you switched to ask-first mode (SAFE-29): an automatic check had refused a step there and you chose
  // to be asked, so every one of its steps waits for your own click, at every level. And the memory warning's Stop
  // (memoryWarnCore.ts): it stops a job, so only your own click ever answers it.
  if (r.ownerOnly) return null
  // A card of the one card desk (Stage 6 T3): "Only money and publishing" wait for you (the owner, 2026-10-28); every
  // other one is decided by the rules once the wait has passed (not at the None stop), whatever its risk.
  if (source === 'permission' && r.desk) {
    if (r.desk.outward || away.level === 'none') return null
    if (now < awayDeadline(r.createdAt, away)) return null
    return { action: 'continue', risk: 'low', riskWhy: DESK_AWAY_WHY }
  }
  // A permission request your safety level allows: allowed once the wait has
  // passed (not at the None stop: then nothing is decided for you).
  if (source === 'permission' && away.level !== 'none' && safetyAllows(safety, r.step?.category)) {
    if (now < awayDeadline(r.createdAt, away)) return null
    return { action: 'continue', risk: 'low', riskWhy: `your safety level allows it: ${r.step!.why}` }
  }
  const { risk, why } = classifyAsk(r.original, source)
  // Full auto with "Allow all except what can't be undone": a risky question whose risky part can be undone (a
  // commit, a merge, Restart & update) goes ahead like a medium one (undoableAway).
  const undoable = risk === 'high' && source !== 'permission' && undoableAway(away, safety) && !notUndoable(r.original, source)
  const lane = undoable ? { action: 'continue' as const, afterMinutes: away.waitMinutes } : awayLanes(away)[risk]
  if (lane.action === 'queue' || now < awayDeadline(r.createdAt, away, lane.afterMinutes)) return null
  const action = lane.action
  const riskWhy = undoable ? `${why}, which can be undone` : why
  const marks = undoable ? { undoable: true as const } : {}
  // A permission prompt is only ever refused (the safe answer), never allowed.
  if (source === 'permission') return action === 'reject' ? { action, risk, riskWhy: why } : null
  // The card's own "Recommended" option(s): picked as they are once the wait has passed.
  const picks = action === 'continue' ? structuredPicks(r) : undefined
  if (picks) return { action, risk, riskWhy, option: picks.words[0], picks, ...marks }
  // Evani.App's own cards are only ever given their recommended option; anything else waits for you.
  if (ownCard) return null
  // Else an option that says it's recommended (for EVANI AI to weigh), or the safe one.
  const option = action === 'continue' ? recommendedOption(r.original.options) : safeOption(r.original.options)
  return { action, risk, riskWhy, ...(option ? { option } : {}), ...marks }
}

// A decision "I'm away" leaves for you although its wait has passed, because it has no recommended
// option to pick: the short note it gets (shown on the card), or null when that isn't the reason.
// Only Evani.App's own cards and confirm cards (a Prior art pick, a brief): questions from agents
// with no recommendation keep going to EVANI AI and their lanes, as before.
export function awayLeaveWhy(r: AutoCandidate & { fyi?: boolean }, away: AwaySettings, now: number): string | null {
  if (!away.on || away.level === 'none' || r.state !== 'pending' || r.auto) return null
  if (awayCardKind(r) !== 'decision') return null
  const source = r.source ?? 'ask'
  if (AUTO_SOURCES.includes(source)) return null
  if (now < awayDeadline(r.createdAt, away)) return null
  return structuredPicks(r) ? null : NO_RECOMMENDED_WHY
}

// An answer "I'm away" gave by picking the card's own Recommended option(s): not EVANI AI's judgement,
// not a lesson, not the safe answer. A stage gate (a concept approval, a task's research pick) takes it
// as that card's answer, marked as decided while away (promptStagesRuntimeCore.ts answers, research.ts).
export function awayPickedRecommended(r: {
  state?: string
  decidedBy?: 'user' | 'tess' | 'auto'
  auto?: { action?: string; tess?: unknown; lesson?: unknown; option?: string; sameModel?: boolean }
}): boolean {
  return r.state === 'answered' && r.decidedBy === 'auto' && r.auto?.action === 'continue' && !r.auto.tess && !r.auto.lesson && !r.auto.sameModel && !!r.auto.option
}

// A usage card answered while away with Continue on the same model (plan.sameModel in askUserCore.ts):
// the only away answer the bundle card acts on (src/main/bundleFallback.ts answerBundleFallback).
export function awayContinuedSameModel(r: { state?: string; decidedBy?: 'user' | 'tess' | 'auto'; auto?: { action?: string; sameModel?: boolean } }): boolean {
  return r.state === 'answered' && r.decidedBy === 'auto' && r.auto?.action === 'continue' && r.auto.sameModel === true
}

// ---- The words ----

// At the start of everything an agent gets from an auto-decision.
export const AUTO_TAG = "[Decided by Evani.App while the user is away. This is not the user's own answer or permission.]"

const NEVER_APPROVES =
  'It never approves committing, pushing, deploying, publishing, posting, sending messages, deleting data, installing or downloading programs, tools, plugins or models, spending money or restarting Evani.App: leave any of those ready for the user.'

// The user's quality bar for anything decided without them (also used by burn mode).
import { AWAY_QUALITY_BAR } from './bible/tess' // words: the Evani Bible
export { AWAY_QUALITY_BAR }

const minutesText = (m: number) => `${m} minute${m === 1 ? '' : 's'}`

// The user's safety guide, after what the agent is told ('' when there's none).
const withGuide = (text: string, guideNote?: string) => (guideNote ? `${text}\n\n${guideNote}` : text)

// What the agent is told. `guideNote`: the user's safety guide, as agents get it (src/shared/safety.ts).
export function autoAnswerText(plan: AutoPlan, original: AskOriginal, minutes: number, guideNote?: string): string {
  return withGuide(autoAnswerBody(plan, original, minutes), guideNote)
}

// At the start of what an agent gets from a decision made from one of your lessons.
export const LESSON_TAG =
  "[Decided by Evani.App while the user is away, from a lesson the user taught it with their own clicks in Evani.App's window. It is not the user's own answer to this question.]"

// The never-approves line, less what a lesson you taught allows.
function neverApproves(allowed: readonly AskKind[]): string {
  const doing = (Object.keys(KIND_INFO) as AskKind[]).filter((k) => KIND_INFO[k].doing && !allowed.includes(k)).map((k) => KIND_INFO[k].doing!)
  const list = doing.length < 2 ? doing.join('') : `${doing.slice(0, -1).join(', ')} or ${doing[doing.length - 1]}`
  return `Apart from that, it never approves ${list}: leave any of those ready for the user.`
}

function lessonAnswerBody(plan: AutoPlan, lesson: AppliedLesson, minutes: number): string {
  const waited = `The user is away and didn't answer within ${minutesText(minutes)}.`
  const taught = `On ${shortDate(lesson.at)} the user taught Evani.App what to do with ${lesson.kinds?.length ? kindsQuestions(lesson.kinds) : `questions about ${lesson.about}`} in ${lesson.where} while they are away`
  if (plan.action === 'reject') {
    return (
      `${LESSON_TAG} ${waited} ${taught}: give the safe answer. So don't do it now. Leave it ready for the user to review, carry on with anything that doesn't depend on it, ` +
      `and list it under "Waiting for the user" in your report. The question stays open for the user; if they answer it later, their answer reaches you as a message.`
    )
  }
  const example = lesson.example ? ` Asked "${lesson.example}", they said they would have answered: "${lesson.answer ?? 'Yes, go ahead'}".` : ``
  const go = plan.option
    ? `So go with "${plan.option}"`
    : lesson.answer
      ? `So answer this one the way they would, using their words above as your guide`
      : `So go ahead`
  return (
    `${LESSON_TAG} ${waited} ${taught}.${example} ${go}, unless something has changed that makes it unsafe now; if so, don't, and list it under "Waiting for the user". ` +
    `${AWAY_QUALITY_BAR} Record what you did under "Decided while you were away" in your report, and say it followed the user's lesson. ${neverApproves(lesson.kinds)}`
  )
}

// What an agent's own usage question gets while the user is away: Continue on the same model.
function sameModelBody(plan: AutoPlan, minutes: number): string {
  const go = plan.option ? `Go with "${plan.option}" (it keeps the same model)` : 'Carry on with the same work on the same model'
  return (
    `${AUTO_TAG} The user is away and didn't answer within ${minutesText(minutes)}. This is a usage or capacity question, and the user's standing answer to those is Continue: ` +
    `${go} until usage runs out, then wait for the usage reset and carry on. Do not change the model (for example Opus to Sonnet or Haiku), the provider (Claude to OpenAI or Evani Cloud) or the worker's level, ` +
    `and do not spend credits. Moving between the user's own Claude accounts on the same model is fine. ` +
    `Record what you did under "Decided while you were away" in your report. ${NEVER_APPROVES}`
  )
}

function autoAnswerBody(plan: AutoPlan, original: AskOriginal, minutes: number): string {
  if (plan.sameModel) return sameModelBody(plan, minutes)
  if (plan.lesson) return lessonAnswerBody(plan, plan.lesson, minutes)
  const waited = `The user is away and didn't answer within ${minutesText(minutes)}.`
  if (plan.action === 'continue') {
    const options = original.options?.length ? ` (your options were: ${original.options.map((o) => `"${o}"`).join(', ')})` : ''
    const several = (plan.picks?.words.length ?? 0) > 1
    const decide = several
      ? `Go with the options you recommended, ${joinWords(plan.picks!.words.map((w) => `"${w}"`))}, unless you now see a safer reasonable choice.`
      : plan.option
        ? `Go with the option you recommended, "${plan.option}", unless you now see a safer reasonable choice.`
        : `Decide using your best judgement${options}.`
    // Unclear questions: answered anyway (the user's choice), with the risky way out ruled out once more.
    const unclear =
      plan.risk === 'unknown'
        ? ' Evani.App could not tell what kind of choice this is: if any answer would lead to one of the risky things listed below, pick one that does not.'
        : ''
    return (
      `${AUTO_TAG} ${waited} ${decide}${unclear} ${AWAY_QUALITY_BAR} Among those, avoid risk, prefer choices that are easy to undo, and carry on. ` +
      `Record what you decided and why under "Decided while you were away" in your report, so the user can change it later. ${plan.undoable ? NEVER_APPROVES_UNDOABLE : NEVER_APPROVES}`
    )
  }
  const chosen = plan.option ? ` (Chosen option: "${plan.option}".)` : ''
  return (
    `${AUTO_TAG} ${waited} Evani.App treats this question as risky (${plan.riskWhy}), so it gave the safe answer: don't do it now.${chosen} ` +
    `Leave it ready for the user to review, carry on with anything that doesn't depend on it, and list it under "Waiting for the user" in your report. ` +
    `The question stays open for the user; if they answer it later, their answer reaches you as a message.`
  )
}

// What a permission prompt refused while you're away tells the agent.
export function autoDenyText(minutes: number): string {
  return (
    `${AUTO_TAG} The user is away and didn't answer within ${minutesText(minutes)}, and the user's safety level doesn't let Evani.App allow this kind of step by itself, ` +
    "so this step was not allowed. Carry on without it if you can, and list it under \"Waiting for the user\" in your report."
  )
}

// What the card and the summary show you: what was chosen.
export function autoChoiceText(plan: AutoPlan, who: string, source: AskSource = 'ask'): string {
  if (source === 'permission') return plan.action === 'continue' ? 'Allow (your safety level allows it)' : "Don't allow (for now)"
  if (plan.sameModel) return SAME_MODEL_CHOICE
  if (plan.lesson) {
    if (plan.action === 'reject') return 'Not now: left ready for you to decide (as you taught me)'
    const chosen = plan.option ?? plan.lesson.answer
    return chosen ? `${chosen} (as you taught me)` : 'Go ahead (as you taught me)'
  }
  if (plan.action === 'reject') return plan.option ? `${plan.option} (the safe answer: not now)` : 'Not now: left ready for you to decide'
  if ((plan.picks?.words.length ?? 0) > 1) return `${plan.picks!.words.join('; ')} (its own recommendations)`
  return plan.option ? `${plan.option} (its own recommendation)` : `Left to the ${who}'s best judgement (it notes what it chose in its report)`
}

// ...and why.
// `why`: the card's own reason for its recommendation, if it has one.
export function autoReasonText(plan: AutoPlan, minutes: number, why?: string): string {
  const label = RISK_LABEL[plan.risk].toLowerCase()
  const waited = `You were away and didn't answer within ${minutesText(minutes)}.`
  if (plan.riskWhy.startsWith('your safety level allows it')) return `${waited} It was allowed because ${plan.riskWhy}.`
  if (plan.sameModel)
    return `${waited} It was a usage or capacity question, so it carried on with the same model until usage runs out, then it waits for the reset. Away mode never changes the model, the provider or the level for you.`
  if (plan.lesson) {
    const where = `${shortDate(plan.lesson.at)} (${plan.lesson.where}, ${plan.lesson.about})`
    return plan.action === 'reject'
      ? `${waited} You taught me to give these the safe answer on ${where}, so it still waits for you.`
      : `${waited} You taught me this on ${where}.`
  }
  if (plan.action === 'reject') return `${waited} It looked ${plan.risk === 'unknown' ? 'unclear' : 'risky'}: ${plan.riskWhy}. Risky things are never approved for you, so it got the safe answer and still waits for you.`
  if (plan.undoable) {
    const what = (plan.picks?.words.length ?? 0) > 1 ? 'its Recommended options were' : plan.picks ? 'its Recommended option was' : 'it was decided'
    return `${waited} ${plan.riskWhy.charAt(0).toUpperCase()}${plan.riskWhy.slice(1)}, and at Full auto with "Allow all except what can't be undone" anything that can be undone goes ahead, so ${what} picked${why ? ` (${why.replace(/[.!]+$/, '')})` : ''}.`
  }
  if (plan.picks) {
    const what = plan.picks.words.length > 1 ? 'its Recommended options were' : 'its Recommended option was'
    return `${waited} It was ${label}: ${plan.riskWhy}, so ${what} picked${why ? ` (${why.replace(/[.!]+$/, '')})` : ''}.`
  }
  return `${waited} It was ${label}: ${plan.riskWhy}.`
}

// Your own later answer to something decided while you were away, for the agent.
export function followUpText(question: string, id: string, text: string, by: 'EVANI AI' | 'Evani.App' = 'Evani.App'): string {
  return (
    `[From the user, about a decision made while they were away] Your question "${question}" (ask_user ${id}) was decided by ${by} ` +
    `while the user was away. The user has now answered it themselves: ${text}\nFollow this instead, and change what you did if it needs to.`
  )
}

// Plans (ExitPlanMode) approved for you as a reading step, among decisions you haven't looked at yet.
export const plansApproved = (list: readonly { auto?: { plan?: boolean; seen?: boolean } }[]): number => list.filter((r) => r.auto?.plan && !r.auto.seen).length
