// The suggested choice ("Recommended") on Evani.App's own fixed cards: permissions (Allow / Don't
// allow, key cards, custom tab changes, the direct step card, EVANI AI's and the tools' yes/no cards),
// publish cards (claude.ai and the Evani library), Restart & update and its wait, the folder lock, hidden
// tabs, look approvals, X posts, mail, desktop control, phone pairing and the website's sign-in link.
// Each card marks exactly one of its own options with a short plain reason. You can still pick any
// option: nothing is picked for you, and the buttons, their order and what each does stay as they are.
//
// Zero-token rules over facts the card already has (no model calls). The safety rules:
//   - Thin facts: the safe option (deny, not now, keep as is).
//   - Anything that deletes, installs, pushes, deploys, publishes, sends, posts or pays, touches keys
//     or passwords, or reaches outside the project gets the safe option, unless the card's own facts
//     show it is ready and matches what was asked (a game build whose checks all pass, from your own
//     Publish click, for your own work).
//   - Ordinary reversible work inside the project (its tests, typecheck or build, reading or listing
//     files, editing a file in it, reading a web page) gets Allow, so the suggestion is not a reflex No.
//   - Where both "once" and "always" exist: once.
// "I'm away" never picks these (src/shared/away.ts RECOMMENDED_SOURCES leaves every one of them out).
//
// Pure, so the main process, the window, the phone and the tests share it (tests/cardSuggest.test.mjs).

import type { AskSource } from './askUser'
import type { DesktopApprovalRequest, DesktopChoice } from './desktopControl'
import type { EvaniPublishCard } from './evaniPlatform'
import type { PublishCard } from './publishGuard'
import type { ChatItem } from './types'
import { stepCategory, type SafetyCategory, type SafetyStep } from './safety'
import { REASONS, classifyCommand } from './tessCommand'
import { RESTART_NOW, RESTART_WHEN_DONE } from './restartAsk'

export type PermissionPick = 'allow' | 'once' | 'decline'
// A chat permission card's suggestion (src/main/chat.ts): which of its buttons, and why.
export interface PermissionSuggestion {
  pick: PermissionPick
  why: string
}
// A chat permission item with its suggestion riding along (chat.ts sends it; ChatMessages.tsx and the
// "needs you" item read it). A side-car field, so the chat item's own type stays as it is.
export type SuggestedPermissionItem = Extract<ChatItem, { kind: 'permission' }> & { suggest?: PermissionSuggestion }
export const permissionSuggestionOf = (item: ChatItem | undefined): PermissionSuggestion | undefined =>
  item?.kind === 'permission' ? (item as SuggestedPermissionItem).suggest : undefined
// An option card's suggestion: its place in the options (from 0), and why.
export interface OptionSuggestion {
  index: number
  why: string
}

// ---- The reasons, in plain words (each passes isVisibleText: src/shared/cardContract.ts) ----

export const SUGGEST_WHY = {
  // Permissions: the safe side
  key: 'It would use one of your saved keys. Allow it only if you asked for this.', // the key vault's card
  collabSecret: 'Someone put a secret in the shared folder. Allow it only if you trust them and asked for this.', // the shared folder's first-use card (TOOL-25)
  // The keys folder's cards (src/shared/keyFolderKeys.ts keyCardOf), by what the step really does:
  keyRead: 'It would hand one of your saved keys to the helper. Allow it only if the reason matches what you asked for.',
  keyFolder: 'It could see every key in your keys folder. Allow it only if you asked for this.',
  keyChange: 'It would change your keys folder, and saved keys could be lost.',
  keyIncidental: 'This step doesn’t need your keys, so the safe choice is No.',
  keyNoReason: 'The helper didn’t say which key it needs or why, so the safe choice is No.',
  outside: 'It reaches outside this project’s folder.',
  outsideEdit: 'It changes a file outside this project’s folder.',
  deletes: 'This deletes files and can’t be undone.',
  outward: 'This sends something off your computer.',
  history: 'This changes the project’s saved history.',
  installs: 'It installs software, which changes more than this project.',
  starts: 'It starts a program that keeps running.',
  download: 'It downloads from the internet.',
  irreversible: 'This can’t be undone. Allow it only if you asked for it.',
  unknownStep: 'Evani.App can’t tell what this step does, so the safe choice is No.',
  unknownCommand: 'Evani.App doesn’t recognise this command, so the safe choice is No.',
  browserAct: 'It would click or type in your browser, which can send things.',
  // Permissions: ordinary work in the project
  look: 'It only checks or looks at the project; nothing is changed or sent.',
  checks: 'It runs the project’s own checks or build; nothing leaves your computer.',
  writes: 'It changes files in this project only, which can be undone.',
  read: 'It only reads files in this project.',
  edit: 'It edits a file in this project, which can be undone.',
  web: 'It only reads a web page; nothing is sent or changed.',
  plan: 'Approving the plan lets it start work in this project.',
  helper: 'It hands part of the work to a helper in this project.',
  ownRequest: 'It’s part of the work you asked for, and it stays on this computer.',
  // EVANI AI's and the tools' yes/no cards
  credits: 'It spends your Evani credits. Allow it only if you asked for this.',
  removeTab: 'This deletes the tab and what it saved, and can’t be undone.',
  removeProvider: 'This removes a model account; you would have to add it again.',
  device: 'Using the test phone only affects the test phone, and you can stop it any time.',
  generator: 'This tool may not suit this job, so the safe choice is No.',
  otherAccount: 'It would use another account, which may cost money.',
  // Publish cards
  publish: 'Check it first; publishing puts it on claude.ai for others to see.',
  publishDelete: 'This removes it from claude.ai.',
  publishForce: 'It would replace a newer version on claude.ai.',
  evaniReady: 'The checks all pass and it is your own work.',
  evaniWarnings: 'Some things need fixing first.',
  evaniOrigin: 'It isn’t clear yet whose work this is.',
  evaniCheck: 'Look at the preview first; publishing makes it public.',
  // Restart & update
  restartLive: 'Only the window changes; nothing running is paused.',
  restart: 'Restarting pauses running work; pick a moment that suits you.',
  restartWhenDone: 'This update has to pause work, so running jobs finish first and nothing is cut off.',
  restartNow: 'Your helpers keep working through it, so there is nothing to wait for.',
  quit: 'Closing pauses all running work.',
  waitDone: 'It updates by itself once the work is done.',
  keepWaiting: 'Updating now may fail while work is unfinished.',
  askFix: 'Fixing it first lets the update go ahead safely.',
  // Other cards
  folder: 'It would save files outside this project’s folder.',
  tab: 'You hid this tab; it stays hidden unless you want it back.',
  lookStricter: 'These limits only get stricter; nothing gets looser.',
  lookLooser: 'It makes the look check looser.',
  lookBake: 'Look at the bake yourself first; the check flagged it.',
  xpost: 'Read it first; approving posts it publicly.',
  mailSend: 'Sending can’t be undone; read it first.',
  mailDelete: 'Deleting for good can’t be undone.',
  mailTrash: 'Nothing is lost if you keep it; you can still trash it later.',
  mailRule: 'Nothing changes if you skip it.',
  mailOpen: 'It only opens the message.',
  // The domain inbox cards' own reasons (src/main/mailInboxCore.ts sets them; the same words here).
  mailSwitch: 'It’s what you asked for, and it can be undone.',
  mailUndo: 'It was asked for.',
  desktopLook: 'It would read another app’s screen, which may show private things.',
  desktopUse: 'It would click and type in another app on your computer.',
  desktopPointer: 'It moves your real mouse.',
  desktopFront: 'It only brings the window forward briefly; your pointer never moves.',
  desktopAsked: 'You asked for this in your message.',
  pairing: 'Allow it only if your phone shows the same number.',
  signIn: 'Say yes only if you just clicked the button on the website.',
  safe: 'The safe choice; nothing changes.'
} as const

// ---- Permission steps ----

// What a permission card knows about its step. `reasons`: what the command reader said about a
// command (unset: not read, so a command can't be placed with confidence).
export interface PermissionFacts {
  category: SafetyCategory
  tool?: string
  input?: unknown
  reasons?: readonly string[]
  key?: boolean // a key card (src/shared/keyFolderKeys.ts)
  // A keys-folder card: what the step does ('incidental': a listing next to the folder that needs no
  // key) and whether the helper gave its own reason. Left out: the plain key reason (the vault's card).
  keyKind?: 'read' | 'broad' | 'write' | 'incidental'
  keyReason?: boolean
  outsideEdit?: boolean // an edit outside the project (src/shared/editGrant.ts)
  hasOnce?: boolean // the card has a "once" option next to "always"
}

// Why "Don't" on a key card: the helper gave no reason, else what the step would really do.
function keyWhy(f: PermissionFacts): string {
  if (!f.keyKind) return SUGGEST_WHY.key
  if (f.keyKind === 'incidental') return SUGGEST_WHY.keyIncidental
  if (!f.keyReason) return SUGGEST_WHY.keyNoReason
  return f.keyKind === 'read' ? SUGGEST_WHY.keyRead : f.keyKind === 'broad' ? SUGGEST_WHY.keyFolder : SUGGEST_WHY.keyChange
}

const SHELLS = new Set(['Bash', 'PowerShell'])
// Command reader reasons that are ordinary in-project work: running its own scripts, changing its files.
const ORDINARY_REASONS = new Set<string>([REASONS.script, REASONS.writes])
// Chrome steps that only open or read a page.
const CHROME_READS = new Set(['tabs_context_mcp', 'tabs_create_mcp', 'navigate', 'read_page', 'get_page_text', 'find', 'read_console_messages', 'read_network_requests', 'list_connected_browsers', 'shortcuts_list'])
const CHROME_LOOKS = new Set(['screenshot', 'scroll', 'zoom', 'hover', 'wait', 'scroll_to'])

const chromeReads = (tool: string, input: unknown): boolean => {
  const name = tool.replace(/^mcp__claude-in-chrome__/, '')
  if (CHROME_READS.has(name)) return true
  const action = input && typeof input === 'object' ? String((input as Record<string, unknown>).action ?? '') : ''
  return name === 'computer' && CHROME_LOOKS.has(action)
}

// The facts for a step as Claude Code asks it (tool and input), from the safety sorter and the command reader.
export function permissionFactsOf(tool: string, input: unknown, projectPath: string, extra: Pick<PermissionFacts, 'key' | 'keyKind' | 'keyReason' | 'outsideEdit' | 'hasOnce'> = {}): PermissionFacts {
  const step = stepCategory(tool, input, projectPath)
  const facts: PermissionFacts = { category: step.category, tool, input, ...extra }
  if (SHELLS.has(tool)) {
    const command = String((input as Record<string, unknown> | null)?.command ?? '')
    const verdict = classifyCommand(command, { shell: 'powershell', cwd: projectPath })
    // Too long for the command reader: what it does isn't known in detail, so it never reads as "only looks".
    if (!(verdict.tier === 'refused' && verdict.refusals?.includes('tooLong'))) facts.reasons = verdict.reasons
  }
  return facts
}

const allowOr = (f: PermissionFacts, why: string): PermissionSuggestion => ({ pick: f.hasOnce ? 'once' : 'allow', why })
const decline = (why: string): PermissionSuggestion => ({ pick: 'decline', why })

// Why a step that can't be undone or goes outward gets No, from what the command reader said.
function irreversibleWhy(reasons: readonly string[] | undefined): string {
  const r = reasons ?? []
  if (r.includes(REASONS.deletes) || r.includes(REASONS.discards)) return SUGGEST_WHY.deletes
  if (r.includes(REASONS.outward)) return SUGGEST_WHY.outward
  if (r.includes(REASONS.git)) return SUGGEST_WHY.history
  if (r.includes(REASONS.installs)) return SUGGEST_WHY.installs
  return SUGGEST_WHY.irreversible
}

// The rule table for a permission step (first match wins):
//   key card                                   → decline  (keys and passwords)
//   edit outside the project                   → decline  (never "Allow edits in <folder>")
//   outside the project                        → decline
//   can't be undone or goes outward            → decline  (deletes, pushes, deploys, publishes, sends)
//   a shell command: installs / unknown program / starts a program / downloads / not read → decline
//   a shell command that only looks            → allow (once)
//   a shell command running the project's own scripts or changing its files → allow (once)
//   a web page read (web tools, Chrome reads)  → allow (once); anything else in the browser → decline
//   reading in the project                     → allow (once)
//   editing in the project                     → allow (once)
//   anything else                              → decline  (can't be placed with confidence)
export function suggestPermission(f: PermissionFacts): PermissionSuggestion {
  if (f.key) return decline(keyWhy(f))
  if (f.outsideEdit) return decline(SUGGEST_WHY.outsideEdit)
  const tool = f.tool ?? ''
  if (f.category === 'outside') return decline(SUGGEST_WHY.outside)
  if (f.category === 'irreversible') return decline(tool && !SHELLS.has(tool) && !f.reasons ? SUGGEST_WHY.unknownStep : irreversibleWhy(f.reasons))
  const shell = SHELLS.has(tool) || f.category === 'command'
  if (shell && (f.category === 'command' || f.category === 'web')) {
    if (!f.reasons) return decline(SUGGEST_WHY.unknownCommand)
    if (f.reasons.includes(REASONS.installs)) return decline(SUGGEST_WHY.installs)
    if (f.reasons.includes(REASONS.network)) return decline(SUGGEST_WHY.download)
    if (f.reasons.includes(REASONS.starts)) return decline(SUGGEST_WHY.starts)
    if (f.reasons.some((r) => !ORDINARY_REASONS.has(r))) return decline(SUGGEST_WHY.unknownCommand)
    if (!f.reasons.length) return allowOr(f, SUGGEST_WHY.look)
    return allowOr(f, f.reasons.includes(REASONS.script) ? SUGGEST_WHY.checks : SUGGEST_WHY.writes)
  }
  if (f.category === 'web') {
    if (tool === 'WebFetch' || tool === 'WebSearch') return allowOr(f, SUGGEST_WHY.web)
    if (/^mcp__claude-in-chrome__/.test(tool)) return chromeReads(tool, f.input) ? allowOr(f, SUGGEST_WHY.web) : decline(SUGGEST_WHY.browserAct)
    return decline(SUGGEST_WHY.unknownStep)
  }
  if (f.category === 'read') {
    if (tool === 'ExitPlanMode') return allowOr(f, SUGGEST_WHY.plan)
    if (tool === 'Task' || tool === 'Agent') return allowOr(f, SUGGEST_WHY.helper)
    return allowOr(f, SUGGEST_WHY.read)
  }
  if (f.category === 'edit') return allowOr(f, SUGGEST_WHY.edit)
  return decline(SUGGEST_WHY.unknownStep)
}

// EVANI AI's and the tools' yes/no cards (chat.ts askInChat): Allow / Deny, by the tool asking.
//   cloud media (spends credits)  → decline     custom tab remove (deletes) → decline
//   model provider remove         → decline     a local generator not suited to the job → decline
//   a worker on another account   → decline     EVANI AI's actions that can't be undone → decline
//   a test phone (request_device) → allow       anything else → decline
export function suggestAskInChat(tool: string): PermissionSuggestion {
  const name = tool.split('__').pop() ?? ''
  if (/cloud_media/.test(name)) return decline(SUGGEST_WHY.credits)
  if (/custom_tab_remove/.test(name)) return decline(SUGGEST_WHY.removeTab)
  if (/model_provider_remove/.test(name)) return decline(SUGGEST_WHY.removeProvider)
  if (/video_clip|local_gen/.test(name)) return decline(SUGGEST_WHY.generator)
  if (/^run_worker(?:_on_account)?$/.test(name)) return decline(SUGGEST_WHY.otherAccount)
  if (name === 'request_device') return { pick: 'allow', why: SUGGEST_WHY.device }
  return decline(SUGGEST_WHY.irreversible)
}

// A permission suggestion as a place in an option list: 2 options are [allow, decline],
// 3 are [allow freely, once, decline]. Scoped tool cards place the app-wide choice
// after once and before decline (chat.ts askChoiceInChat).
export function permissionIndex(s: PermissionSuggestion, count: number): number | undefined {
  if (count < 2) return undefined
  if (s.pick === 'decline') return count - 1
  if (s.pick === 'once') return count >= 3 ? 1 : 0
  return 0
}

// ---- Publish cards ----

// claude.ai (Claude Code's Artifact tool: src/shared/publishGuard.ts): [Publish, Don't publish].
// Always Don't publish: an agent asked, and nothing on the card shows you asked for it.
export function suggestArtifactPublish(card: Pick<PublishCard, 'kind' | 'force'> | undefined): OptionSuggestion {
  return { index: 1, why: card?.kind === 'delete' ? SUGGEST_WHY.publishDelete : card?.force ? SUGGEST_WHY.publishForce : SUGGEST_WHY.publish }
}

// The Evani library: [Publish, Not now]. Publish only when the card shows it is ready and asked for:
// raised by your own Publish click (its game build is on it), the build is not blocked with no failed
// checks, nothing would hold it unlisted, and it is your own work. Otherwise Not now.
export function suggestEvaniPublish(card: Pick<EvaniPublishCard, 'build' | 'warnings' | 'origin'> | undefined): OptionSuggestion {
  if (!card) return { index: 1, why: SUGGEST_WHY.evaniCheck }
  const b = card.build
  if (b && (b.blocked || b.failed.length)) return { index: 1, why: SUGGEST_WHY.evaniWarnings }
  if (card.warnings?.length) return { index: 1, why: SUGGEST_WHY.evaniWarnings }
  if (card.origin?.type !== 'own') return { index: 1, why: card.origin ? SUGGEST_WHY.evaniCheck : SUGGEST_WHY.evaniOrigin }
  if (!b) return { index: 1, why: SUGGEST_WHY.evaniCheck }
  return { index: 0, why: SUGGEST_WHY.evaniReady }
}

// ---- Option cards raised as "needs you" items (askUserCore raise) ----

export interface CardFacts {
  source: AskSource
  options: readonly string[]
  fyi?: boolean
  step?: SafetyStep
  publish?: Pick<PublishCard, 'kind' | 'force'>
  evani?: Pick<EvaniPublishCard, 'build' | 'warnings' | 'origin'>
  restart?: { quit?: boolean; live?: boolean; disruptive?: boolean }
  lookGuard?: { kind: 'limits' | 'bake'; rows: readonly { looser?: boolean }[] }
}

// The sources whose fixed cards get a suggestion here (and show it: askUser.ts recommendationsOf).
export const SUGGESTED_SOURCES: readonly AskSource[] = ['permission', 'blocked', 'publish', 'evani', 'restart', 'tabaccess', 'browsersite', 'lookguard', 'xpost', 'mail']

const at = (options: readonly string[], label: string): number => options.findIndex((o) => o.trim().toLowerCase() === label.toLowerCase())
const pickLabel = (options: readonly string[], label: string, why: string): OptionSuggestion | undefined => {
  const i = at(options, label)
  return i >= 0 ? { index: i, why } : undefined
}

// Mail cards by their own options (src/shared/mailAgent.ts, src/main/mailInboxCore.ts).
export const MAIL_SUGGEST: readonly { options: readonly [string, string]; pick: string; why: string }[] = [
  { options: ['Send it', 'Don’t send'], pick: 'Don’t send', why: SUGGEST_WHY.mailSend },
  { options: ['Delete for good', 'Keep it'], pick: 'Keep it', why: SUGGEST_WHY.mailDelete },
  { options: ['Move to Trash', 'Keep it'], pick: 'Keep it', why: SUGGEST_WHY.mailTrash },
  { options: ['Do it', 'Skip'], pick: 'Skip', why: SUGGEST_WHY.mailRule },
  { options: ['Open', 'Dismiss'], pick: 'Open', why: SUGGEST_WHY.mailOpen },
  // Moving a domain's mail into the Mail tab: raised only by your own inbox request, saved first so
  // it can be put back; its card already recommended yes before this file existed.
  { options: ['Yes, move it', 'No, leave it as it is'], pick: 'Yes, move it', why: SUGGEST_WHY.mailSwitch },
  { options: ['Yes, put it back', 'No, keep it as it is'], pick: 'Yes, put it back', why: SUGGEST_WHY.mailUndo }
]

// Labels that mean "nothing changes", for a card whose options no table names (the safe fallback).
const SAFE_LABELS = ["don't allow", 'don’t allow', 'not now', 'keep hidden', 'later', 'reject', 'keep it', 'don’t send', "don't send", 'skip', 'cancel', 'deny', 'decline', "don't publish", 'don’t publish', 'no, leave it as it is', 'no, keep it as it is', "don't use it", 'don’t use it']
function safeFallback(options: readonly string[]): OptionSuggestion | undefined {
  const i = options.findIndex((o) => SAFE_LABELS.includes(o.trim().toLowerCase()))
  return i >= 0 ? { index: i, why: SUGGEST_WHY.safe } : undefined
}

// The suggestion for a "needs you" card, or undefined (a heads-up, no options, or a source this doesn't cover).
//   permission → the last option, Don't allow (the chat card passes its own step's suggestion instead)
//   blocked    → Don't allow                 publish → Don't publish
//   evani      → suggestEvaniPublish         tabaccess → Keep hidden
//   restart    → Restart & update: Restart now (a disruptive update: Restart when jobs finish); Update now when only the window changes; else Later;
//                the update's wait card: its first option (wait, keep waiting, or ask for a fix)
//   browsersite → Not now
//   lookguard  → Approve only for limits that get no looser; else Not now
//   xpost      → Reject                      mail → MAIL_SUGGEST
export function suggestCard(f: CardFacts): OptionSuggestion | undefined {
  const o = f.options
  if (f.fyi || o.length < 2 || !SUGGESTED_SOURCES.includes(f.source)) return undefined
  switch (f.source) {
    case 'permission':
      return { index: o.length - 1, why: SUGGEST_WHY.unknownStep }
    case 'blocked':
      return pickLabel(o, "Don't allow", SUGGEST_WHY.folder) ?? { index: o.length - 1, why: SUGGEST_WHY.folder }
    case 'publish':
      return { ...suggestArtifactPublish(f.publish), index: Math.min(1, o.length - 1) }
    case 'evani':
      return suggestEvaniPublish(f.evani)
    case 'tabaccess':
      return pickLabel(o, 'Keep hidden', SUGGEST_WHY.tab) ?? pickLabel(o, 'Not now', 'An optional tab: nothing is installed unless you want it.') ?? safeFallback(o)
    case 'browsersite':
      return pickLabel(o, 'Not now', 'A helper wants to use a website; nothing happens unless you allow it.') ?? safeFallback(o)
    case 'restart': {
      // Restart & update's card: Restart now, since nothing waits for work (the owner, 2026-11-01, REPO-16); only a
      // disruptive update's card offers, and suggests, Restart when jobs finish (src/shared/restartAsk.ts).
      const whenDone = pickLabel(o, RESTART_WHEN_DONE, SUGGEST_WHY.restartWhenDone)
      if (whenDone && !f.restart?.quit && !f.restart?.live) return whenDone
      const now = pickLabel(o, RESTART_NOW, SUGGEST_WHY.restartNow)
      if (now && !f.restart?.quit && !f.restart?.live) return now
      if (o.length >= 3) {
        const first = o[0].toLowerCase()
        return { index: 0, why: /keep waiting/.test(first) ? SUGGEST_WHY.keepWaiting : /fix/.test(first) ? SUGGEST_WHY.askFix : SUGGEST_WHY.waitDone }
      }
      if (f.restart?.live && !f.restart.quit) return { index: 0, why: SUGGEST_WHY.restartLive }
      return { index: o.length - 1, why: f.restart?.quit ? SUGGEST_WHY.quit : SUGGEST_WHY.restart }
    }
    case 'lookguard': {
      const stricter = f.lookGuard?.kind === 'limits' && !f.lookGuard.rows.some((r) => r.looser)
      if (stricter) return pickLabel(o, 'Approve', SUGGEST_WHY.lookStricter)
      return pickLabel(o, 'Not now', f.lookGuard?.kind === 'limits' ? SUGGEST_WHY.lookLooser : SUGGEST_WHY.lookBake) ?? safeFallback(o)
    }
    case 'xpost':
      return pickLabel(o, 'Reject', SUGGEST_WHY.xpost) ?? safeFallback(o)
    case 'mail': {
      const row = MAIL_SUGGEST.find((m) => m.options.length === o.length && m.options.every((x, i) => at(o, x) === i))
      return row ? pickLabel(o, row.pick, row.why) : safeFallback(o)
    }
  }
  return undefined
}

// ---- Cards with their own buttons in the window ----

// Desktop control (src/shared/desktopControl.ts): This time / Always / Don't allow.
//   one mouse drag (real pointer) → Don't allow      click and type in another app → Don't allow
//   look only (browsers, money apps) → Don't allow   bring a window forward for typing → This time
//   the owner's own message asked for it → This time (the owner, 2026-12-08: never "Don't allow" for what he asked)
// Never Always.
export function suggestDesktop(r: Pick<DesktopApprovalRequest, 'kind' | 'viewOnly' | 'ownerAsked'>): { choice: DesktopChoice; why: string } {
  if (r.ownerAsked) return { choice: 'session', why: SUGGEST_WHY.desktopAsked }
  if (r.kind === 'pointer') return { choice: 'deny', why: SUGGEST_WHY.desktopPointer }
  if (r.kind === 'foreground') return { choice: 'session', why: SUGGEST_WHY.desktopFront }
  if (r.viewOnly) return { choice: 'deny', why: SUGGEST_WHY.desktopLook }
  return { choice: 'deny', why: SUGGEST_WHY.desktopUse }
}

// A phone asking to pair (Settings › Phone): Allow / Don't allow. Only you can compare the numbers: Don't allow.
export const PAIRING_SUGGEST = { pick: 'reject' as const, why: SUGGEST_WHY.pairing }
// The website's "Open in Evani.App" sign-in link: Sign in / Not now. Only you know you clicked it: Not now.
export const SIGN_IN_LINK_SUGGEST = { pick: 'no' as const, why: SUGGEST_WHY.signIn }
