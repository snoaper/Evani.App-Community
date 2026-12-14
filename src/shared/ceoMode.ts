// CEO mode (OWN-13; the owner, 2026-11-15, "Build it" on 2026-11-17, and his design of 2026-11-18/19): a permission
// mode for a project's orchestrator, off by default and switched on only by his own pick in the chat's permission menu.
// With it on, the orchestrator and its helpers go ahead on their own toward the goal, outward steps included (what
// that covers: OWN-13). Every card that would wait for him is decided at once, and every step the guards would
// otherwise have held is let through, each with its reason recorded ("While you were away", Evani.App's own CEO log).
// It runs like Bypass permissions underneath. His words (2026-11-19) are in OWN-13.
//
// Money is the one thing it never does on its own (purchases, paid plans, paid API keys, credits, top-ups, moving
// money; what counts: OWN-13). Such a step is refused in code, failing closed (src/shared/moneyGuard.ts,
// src/main/moneyGuard.ts, the Bypass gate's spend readings), and a spend request card goes to the owner instead, which
// only he answers.
//
// What CEO mode decides (CEO_DECIDES): every kind of card Evani.App and the agents raise, by its own Recommended option or
// its go-ahead (GO_FIRST), except the ones below.
// What still waits for the owner in CEO mode:
//   money                  the spend request card; any card whose words or risk class are about spending real money; a
//                          step that would spend (refused at the step); a key that can (or may) spend money (CEO_KEYS)
//   his Stop, pause, holds a card of a helper he stopped (ORCH-30); nothing is decided while his pause holds the project
//                          or the thread (askUserCore.ts ceoDecideOne); held work he held himself; while he holds
//                          something in the project (or his holds can't be read), every card and step that would
//                          publish, deploy or release, and any card about the same thing as one of his holds
//   ask-first jobs         every card of a job he switched to ask-first mode (SAFE-29): his own per-job choice
//   only he can give it    a password or sign-in only he can type (mail passwords, the X sign-in), his usage-reset page
//   his own click          cards that other rules keep for his own click in every mode (the key tool's card,
//                          the key vault's, adding an MCP server, a paid picture, a collab grant, an own-session helper)
//   Restart & update       it puts Evani.App's own changes live, the money lock among them, so it waits for his click
//                          (a held retry whose build changed waits for him again)
//   held once              a card that waits for him stays his (ceoHeld), and so does the same asker's card about the
//                          same thing asked in other words (heldNear, askUserCore.ts)
// The owner's own message (OWN-01) always wins; CEO mode never answers past it. Keys are never printed or committed, and
// the model's own safety check is never worked around (SAFE-29): neither is a card CEO mode answers.
//
// Guard-rails (the 2026-11-15 research, options 1-2 and its cheap advice):
//   - the gate decides from the card's facts (its kind, its words, its options), never from the agent's reason, which is
//     only recorded; extra words can only hold a card for the owner, never free one (reasoning-blind);
//   - the breaker: more than CEO_HOURLY_CAP decisions, or CEO_RISKY_HOURLY_CAP risky ones (publish, deploy, delete,
//     push), in an hour for one project, and the rest wait for the owner;
//   - every decision is recorded: time, who decided, card type, question, options, choice, reason, risk class, the
//     facts the gate saw and an undo hint (CeoRecord), and Evani.App appends it to its own log too. Steps let through
//     that the guards read as outside actions (a push, a send, a sign-in, a delete, a publish) get a log line too.
//
// Pure (no Electron), so tests/ceoMode.test.mjs checks it.

import type { AskOriginal, AskSource } from './askUser'
import { cardPushWhy } from './pushGuard'
import { askKinds, safeOption, structuredPicks, undoHint, usageCardKind, type AskKind, type AutoCandidate } from './away'

// ---- The mode ----

// The picker's value for CEO mode (src/renderer ChatPanel.tsx). It is never a Claude Code mode: the session runs on
// 'bypassPermissions' and Evani.App keeps the CEO switch on the project (Project.ceo).
export const CEO_MODE = 'ceo' as const
export const CEO_SDK_MODE = 'bypassPermissions' as const
export const CEO_LABEL = 'CEO'
export const CEO_PICKER_TITLE =
  'CEO: the orchestrator and its helpers act for you without asking (pushing, publishing, deploying, sending mail and messages, making accounts), with each decision and its reason listed afterwards under “While you were away”. The one thing it never does is spend money: a purchase, top-up, paid plan or paid key comes to you as a spend request card. Your Stop, pause and holds still count.'

export interface CeoState {
  on: true
  since: number // when the owner switched it on (ms)
}

/**
 * CEO mode is on and the owner holds something in the project, or his holds there aren't known yet (null): every
 * publish, deploy and release waits for him, whatever his "ask before publishing" switch says (the fourth review's M1).
 * The switch only removes the ask when nothing is held; a hold always wins.
 */
export const ceoHoldsPublish = (ceoOn: boolean, holds: readonly string[] | null | undefined): boolean => ceoOn && (holds == null || holds.length > 0)

/** The project's CEO switch as saved, or null when it is off (anything else saved counts as off). */
export function ceoOf(project: { ceo?: unknown } | null | undefined): CeoState | null {
  const c = project?.ceo as { on?: unknown; since?: unknown } | undefined
  if (!c || c.on !== true) return null
  const since = Number(c.since)
  return { on: true, since: Number.isFinite(since) && since > 0 ? since : 0 }
}

/** What the permission picker shows: CEO while the switch is on, else the session's own mode. */
export const pickerMode = (mode: string | undefined, ceo: CeoState | null): string => (ceo ? CEO_MODE : mode || 'default')

// ---- CEO mode for one job (the owner, 2026-11-21; his words: OWN-13) ----
//
// Picking "CEO" in the message box's menu no longer switches the project: it marks only the next message's job
// (promptEngineer.ts requestMarkFor, src/shared/jobPermission.ts requestMarkWith). The menu shows CEO until that
// message is sent, then shows the chat's own mode again, so the next job isn't put in CEO mode by accident. A running
// job's mode is switched in its own thread's message box (ThreadComposer.tsx, jobCeoSwitch.ts).

/** What the message box's menu shows: CEO while the next message is picked for CEO mode (or the old project switch is
 * on), else the chat's own mode. */
export const composerPickerMode = (mode: string | undefined, ceo: CeoState | null, nextJobCeo: boolean): string =>
  nextJobCeo ? CEO_MODE : pickerMode(mode, ceo)

export const JOB_CEO_PICKER_TITLE =
  'CEO for your next message only: the job it starts (and the helpers that job starts) acts for you without asking, with each decision listed under “While you were away”. Spending money still comes to you. Every other job keeps its own mode, and this menu goes back after you send.'
export const JOB_CEO_TAG_TITLE =
  'You picked CEO for this message: once you confirm, the job it starts runs in CEO mode. Other jobs keep their own mode. Spending money still comes to you.'
/** The thread box's menu: this one running job's mode, by the names the message box uses. */
const MODE_NAMES: Record<string, string> = { default: 'Ask permissions', acceptEdits: 'Accept edits', plan: 'Plan mode', bypassPermissions: 'Bypass permissions' }
export const jobModeName = (mode: string | null | undefined): string => (mode && MODE_NAMES[mode]) || 'Bypass permissions'
/** The badge on a job started in, or running in, CEO mode (its Threads row and the top of its open thread). */
export const JOB_CEO_BADGE = 'CEO mode'
export const JOB_CEO_BADGE_TITLE =
  'This job runs in CEO mode: it acts for you without asking, with each decision listed under “While you were away”. Spending money still comes to you. Your Stop, pause and holds still count.'
export const JOB_CEO_OPTION = 'CEO (this job)'
export const JOB_MODE_TITLE =
  'This job’s permission mode. CEO: from its next step it acts for you without asking, and the helpers it starts do too (spending money still comes to you; your Stop, pause and holds still count). Switching CEO off puts it back on Bypass permissions. Other jobs are not changed.'

// ---- Cards about money ----

// A purchase, a top-up or a paid sign-up, in a card's words. Reading AI credits that are already there, a plan's
// included allowance or a usage limit is not spending (the owner's answers, 2026-11-17), so those phrases are taken out
// first. Cautious otherwise: a price or an amount of money with a buying word is held for the owner.
const NOT_SPENDING =
  /\b((paid |evani |cloud |ai |model |media |openai |anthropic |claude )?(ai |cloud |evani |model )?credits?( (left|balance|remaining|we have|already|on hand|in the account))?|paid (ai |cloud )?models?|included (allowance|usage|credits?)|plan'?s? (allowance|limit|usage)|usage (limit|allowance|reset)|(weekly|session|5[- ]?hour) limit|pay ?attention|pays? off\b(?! (the|a|my|your) (card|bill|balance|invoice)))/gi
const SPEND_WORDS =
  /\b(buy(s|ing)?|bought|purchas\w*|pay(s|ing)? (for|now|£|\$|€|the (bill|invoice|fee|subscription))|payments?|checkout|check out (the )?cart|place (an |the |my |your )?order|top(s|ped|ping)?[- ]?up|add (funds|money|credit|a card|payment)|recharge|subscri(be|bes|bed|bing|ption|ptions)|paid (plan|tier|account|version|sign[- ]?up|membership|licen[cs]e|seat|upgrade|domain)|upgrade (to|the account to) (the |a )?(pro|plus|premium|team|business|paid|max|ultra)|sign(ing)?[- ]?up for (a |the )?paid|billing|invoice\w*|credit card|debit card|card details|reserved (instances?|capacity)|savings plan|register (a |the )?domain|renew (a |the )?(domain|licen[cs]e|subscription)|spend(ing)? (real )?money)\b/i
const AMOUNT = /[$£€]\s?\d|\b\d+(\.\d+)?\s?(usd|gbp|eur|dollars?|pounds?|euros?)\b/i
// Getting a domain is buying one; a paid plan, an upgrade to a paid tier and a price per period are spending too (the
// security review's M1: "Enable Cloudflare Workers Paid?", "Upgrade the Vercel team to Pro?", "It is 12 a year").
const MORE_SPEND: RegExp[] = [
  // A dot inside a word (evani.games) doesn't end the sentence.
  /\b(get|gets|getting|grab|grabbing|buy|register|registering|purchase|acquire|secure|reserve|snag|pick up|take|renew|renewing)\b(?:[^.?!\n]|\.(?=\w)){0,40}\bdomains?\b(?! (name )?(config|settings|records?|dns|redirect|verification|check))/i,
  /\bdomains?\b(?:[^.?!\n]|\.(?=\w)){0,30}\b(registration|purchase|renewal|transfer)\b/i,
  /\bupgrad\w*\b[^.?!\n]{0,40}\b(pro|plus|premium|paid|max|ultra|enterprise|business|tier|plan|seats?|licen[cs]es?)\b/i,
  /\b(enable|enabling|turn(ing)? on|switch(ing)? on|activat\w*|start(ing)?|add(ing)?|choos\w*|pick(ing)?|select(ing)?|move to|switch(ing)? to|go(ing)? with|sign(ing)? up for)\b[^.?!\n]{0,40}\bpaid\b/i,
  /\bpaid\b[^.?!\n]{0,20}\b(plan|tier|add-?ons?|features?|options?|workers|version|subscriptions?|seats?|services?|apps?|accounts?|licen[cs]es?|domains?)\b/i,
  /\b\d+([.,]\d+)?\s?(a|an|per|\/)\s?(year|yr|month|mo|week|day|seat|user|gb|minute|hour)\b/i,
  // A plan or tier by its name, without a money word (the third review's S3: "Move the project to the Workers Standard
  // plan?"): moving, switching or changing to a named plan, or a tier word before "plan".
  /\b([Mm]ov|[Ss]witch|[Cc]hang|[Pp]ut|[Tt]ak|[Tt]ransfer|[Mm]igrat|[Bb]ump|[Gg]o)\w*\b[^.?!\n]{0,40}\bto (the |a |an |our |his |your )?(?:[A-Z][\w.+-]*\s+){1,3}(plan|tier|package|edition)\b/,
  /\b(standard|pro|plus|premium|team|teams|business|enterprise|growth|scale|starter|hobby|unlimited|professional|startup)\s+(plan|tier|package|edition|subscription)\b/i,
  // Getting a name under a top-level ending is buying a domain ("Get the .games name for the launch?").
  /\b(get|gets|getting|grab|grabbing|take|claim|secure|snag|register|reserve|buy|pick up)\b[^.?!\n]{0,30}(^|\s)\.[a-z]{2,12}\b[^.?!\n]{0,20}\b(names?|address(es)?|ending|extension|tld)\b/i,
  // More machines, seats or licences ("Grab a second Codemagic build machine?").
  /\b(get|gets|getting|grab|grabbing|add|adding|buy|take|rent|renting|order|book|reserve|provision\w*|spin(ning)? up|scal(e|es|ed|ing) (up|out) to)\b[^.?!\n]{0,30}\b(second|third|fourth|another|extra|additional|more|bigger|larger|dedicated|\d+)\b(?:\s+[\w.-]+){0,3}?\s+(machines?|servers?|instances?|seats?|runners?|nodes?|gpus?|vms?|licen[cs]es?|concurrenc\w*|build minutes?)\b/i
]

const fieldsOf = (o: Partial<AskOriginal> & { options?: string[] }, extra: readonly string[] = []): string =>
  [o.question, o.reason, o.impact, o.situation, o.details, o.context, o.subject, ...(o.options ?? []), ...(o.optionDescriptions ?? []), ...extra]
    .filter((s): s is string => typeof s === 'string' && !!s.trim())
    .join(' \n ')
    .replace(/[’‘]/g, "'")

/** Why a card's words are about spending real money, or null. Every field counts (the gate only tightens here). */
export function cardSpendWhy(o: Partial<AskOriginal> & { options?: string[] }, extra: readonly string[] = []): string | null {
  const rest = fieldsOf(o, extra).replace(NOT_SPENDING, ' ')
  const hit = SPEND_WORDS.exec(rest) ?? MORE_SPEND.map((re) => re.exec(rest)).find((m) => !!m) ?? null
  if (hit) return `it is about spending money (“${hit[0].trim()}”), which only you do`
  if (AMOUNT.test(rest) && /\b(cost|price|fee|charge|plan|pay|order|buy)\w*\b/i.test(rest)) return 'it names an amount of money to spend, which only you do'
  return null
}

// The card's words with the phrases that are not spending (AI credits, a plan's allowance) taken out, so its risk class
// reads "spend" only for real money.
function withoutNotSpending(o: AskOriginal): AskOriginal {
  const out: Record<string, unknown> = { ...o }
  for (const [k, v] of Object.entries(o)) {
    if (typeof v === 'string') out[k] = v.replace(/[’‘]/g, "'").replace(NOT_SPENDING, ' ')
    else if (Array.isArray(v)) out[k] = v.map((s) => (typeof s === 'string' ? s.replace(/[’‘]/g, "'").replace(NOT_SPENDING, ' ') : s))
  }
  return out as unknown as AskOriginal
}

// ---- What else stays the owner's: sign-ins, mail and messages, X posts, his mouse and keyboard, his holds ----
// Read from every word on the card and the tools it names (the security review's M2): an agent's own ask_user card about
// these waits for him exactly like Evani.App's own mail, X and sign-in cards. Cautious: when the words could be one of
// these, it waits (fail closed). Only ever tightens.

const SIGN_IN =
  /\b((connect|link|authori[sz]e|hook up|pair|attach|add|integrat)\w*\b(?:\s+[\w.'-]+){0,3}?\s+(accounts?|workspaces?|organi[sz]ations?|orgs?)\b|sign(s|ed|ing)?[- ]?(in|on|up)\b|log(s|ged|ging)?[- ]?(in|on)\b|login|logon|passwords?|passcodes?|passphrases?|2fa|mfa|two[- ]?(factor|step)|multi[- ]?factor|verification (codes?|e-?mails?|links?|texts?)|one[- ]time (codes?|pass\w*|links?)|otp|authenticator|security (codes?|keys?|questions?)|captcha|credentials?|oauth|authori[sz]e (the |this |an? |your |his )?(app|account|access|connection|integration)|re-?authenticat\w*|authenticat\w*|api[- ]?keys?|access keys?|secret keys?|private keys?|(access|auth|api|bearer|personal access|refresh|session|github|npm|deploy|bot) tokens?|recovery codes?|cookies? (from|of) (your|his))\b/i
// Sending mail or messages for him: "on your behalf", "from your address", his inbox, or a send verb with people or a
// channel in the same sentence.
const BEHALF =
  /\b(on (your|his|the owner'?s|chris'?s) behalf|from (your|his|the owner'?s|chris'?s|our|the company'?s|the snoaper) (own )?(address|account|e-?mail|inbox|mailbox|name|number|handle|profile|page)|(your|his|the owner'?s|chris'?s) (inbox|mailbox|e-?mails?|mail account|e-?mail account|gmail|outlook|slack|discord|whatsapp|telegram|linkedin|messages|dms|contacts)|as (you|him|the owner|chris)\b)/i
// Everyday words count too (the third review's M6): tell, inform, let ... know, drop ... a line, reach out, ping, update
// the users, customers or testers, give them a heads-up.
const SEND_VERB =
  /\b(send|sends|sending|sent|e-?mail(s|ed|ing)?|mail (it|them|out|the|a|an|him|her|everyone)|reply|replies|replying|replied|respond(s|ed|ing)? to|messag(e|es|ed|ing) (the|a|an|our|your|his|all|every|him|her|them|people|customers?|clients?|users?|testers?|team)|send (a |the |out )?(messages?|dms?|texts?|e-?mails?|mail)|text(s|ed|ing)? (him|her|them|the|a|people|customers?|clients?)|dm(s|ed|ing)?|direct[- ]messag\w*|forward(s|ed|ing)?|notify(ing)?|notifies|contact(s|ed|ing)?|invit(e|es|ed|ing)|announc\w*|post(s|ed|ing)?|share (it |this |them )?(with|on|to)|tell(s|ing)?|told|inform(s|ed|ing)?|let(s|ting)? (?:[\w'-]+ ){1,4}know|drop(s|ped|ping)? (?:[\w'-]+ ){0,4}an? (line|note|message|mail|e-?mail|word)|reach(es|ed|ing)? out|ping(s|ed|ing)?|heads[- ]up|updat(e|es|ed|ing) (the |our |your |his |all )?(users?|customers?|clients?|testers?|subscribers?|team|members?|people|followers|community|beta (group|testers?)|everyone|investors?|partners?))\b/i
const RECIPIENT =
  /\b(users?|customers?|clients?|subscribers?|testers?|people|followers|everyone|team|colleagues|contacts?|recipients?|members?|investors?|partners?|press|journalists?|mailing list|list|audience|community|him|her|them|someone|anyone|inbox|e-?mails?|messages?|dms?|threads?|comments?|reviews?|tickets?|channels?|group|chat|slack|discord|teams|whatsapp|telegram|signal|imessage|sms|messenger|linkedin|reddit|facebook|instagram|mastodon|bluesky|threads|newsletter|announcement)\b/i
// X (Twitter): "tweet", twitter, x.com, or "on/to the ... X account".
const X_WORDS = /\b(tweet\w*|retweet\w*|twitter|x\.com)\b/i
const X_CAP = /\b(?:on|to|from|via|in)\s+(?:the\s+|your\s+|his\s+|our\s+|my\s+)?(?:[A-Z][\w.&-]*\s+){0,2}X\b(?![-.]\w)/
const X_NOUN = /\bX (posts?|threads?|accounts?|replies|reply|feed|profile|handle|timeline)\b/
const REAL_INPUT =
  /\b((your|his|the owner'?s|chris'?s|real|physical|own) (mouse|keyboard|cursor|pointer|trackpad|touchpad)|pointer lock|cursor (lock|confinement)|real input|take (over|control of) (your|his|the) (pc|computer|screen|desktop|mouse|keyboard)|control (your|his) (pc|computer|screen|desktop))\b/i
// A hold the owner himself ordered (his message, his Stop or pause): never released by CEO mode (OWN-01, ORCH-30).
const OWNER_ORDER =
  /\b(chris|the owner|owner|he|you)(?:'s| has| had| himself| yourself)?\s+(?:\w+\s+){0,2}?(said|asked|told|ordered|instructed|wanted|wants|decided|insisted|held|is holding|paused|stopped|put (it |this |that |them )?on hold|blocked|vetoed|forbade|ruled)\b/i
const OWNER_HOLD =
  /(\[owner message|\bowner(?:'s)? (hold|message|order|instruction|word|own words)\b|\b(his|your) (hold|order|instruction|own words)\b|\bhold means hold\b|\bon hold\b|\bkeep (it |this |them |that )?held\b|\bno [\w.' -]{1,40} without\b|\bnot without (your|his|the owner'?s)\b)/i

// Mail, messages, posts and sign-ins by tool: Evani.App's own and other servers' tools that send for him.
const OWNER_TOOL: { re: RegExp; why: string }[] = [
  { re: /^mcp__vibedeck__(mail_send|mail_delete_permanently|mail_add_\w+|mail_move_account|mail_undo_domain_switch|mail_remove_pending_account)$/, why: 'it sends or changes mail for you, which stays yours in CEO mode' },
  { re: /^mcp__vibedeck__(password_\w+|x_sign_in|run_as_admin|unlock_device)$/, why: 'it needs a password, a sign-in or your own approval, which stays yours in CEO mode' },
  // Deleting his own things for good, or his mail (the fifth review's S3): a custom tab and everything it saved, a model
  // of his own and its saved address, mail moved to the bin. Only his own click allows them.
  { re: /^mcp__vibedeck__(custom_tab_remove|model_provider_remove|mail_trash)$/, why: 'it deletes your own tab, model settings or mail, which stays yours in CEO mode' },
  { re: /^mcp__vibedeck__(collab_ask_my_owner|request_phone_approval)$/, why: 'it asks you yourself' },
  { re: /^mcp__(?!vibedeck__|claude-in-chrome__)[\w-]+__\w*(send|reply|forward|post)_?(e?mails?|messages?|msgs?|dms?|sms|texts?|tweets?|posts?|comments?|replies|reply|status)\w*$/i, why: 'it sends mail or messages, or posts, for you' },
  { re: /^mcp__(?!vibedeck__|claude-in-chrome__)[\w-]+__\w*(tweet|create_post|post_status|send_email|send_message|chat_post_message|post_message)\w*$/i, why: 'it sends mail or messages, or posts, for you' }
]
// Mail, chat, social and calendar servers (by the server's name, underscores and all: claude.ai's connectors are
// mcp__claude_ai_Slack__..., the fourth review's S2): every tool there that isn't plainly a read sends or changes
// something for him.
const MESSAGING_SERVER = /(gmail|outlook|mail|smtp|imap|slack|discord|telegram|whatsapp|twilio|sendgrid|mailgun|postmark|resend|teams|messenger|signal|linkedin|reddit|twitter|mastodon|bluesky|facebook|instagram|threads|calendar|gcal|zoom|intercom|zendesk|hubspot|mailchimp|beehiiv|substack|buttondown|loops|sms|mattermost|rocketchat|chatwork)/i
const READ_VERB = /^(get|list|search|read|fetch|find|view|show|describe|count|lookup|query|check|status|whoami|me|profile|history|download|export)$/
// Words that send or reach people on any server (an invite, a reply to an inbox, a comment, a scheduled message, a
// submission for review).
const SENDS_WORD = /(^|_)(invite|invites|inviting|respond|responds|reply|replies|comment|comments|schedule_(message|post|email|send|tweet)|scheduled_(message|post)|share_with|mention|notify|announce|broadcast)(_|$)/i
const MESSAGING_TOOL_WORD = /^(telegram|slack|discord|whatsapp|sms|mms|email|emails|mail|mails|gmail|outlook|imessage|signal|teams|messenger|twilio|sendgrid|mailgun|postmark|resend|mailchimp|webhook|webhooks|tweet|tweets|toot|dm|dms|newsletter)$/
const SUBMITS = /(^|_)submit(_|$)/i
const SUBMIT_NOUN = /(^|_)(draft|review|comment|post|message|form|response|reply|answer|feedback|application|story|entry|submission|pr|patch|change|game|app|build)(_|$)/i

/** The server and tool parts of an MCP tool's name (the server may hold single underscores: claude_ai_Slack). */
function mcpParts(tool: string): { server: string; name: string } | null {
  const m = /^mcp__(.+?)__(.+)$/.exec(tool)
  return m ? { server: m[1], name: m[2].replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase() } : null
}

// A tool of a mail, chat, social or calendar server that isn't a read, or a tool anywhere that invites, replies,
// comments, schedules a message or submits for review (S2).
function sendsByToolName(tool: string): string | null {
  const p = mcpParts(tool)
  if (!p || /^(vibedeck|claude-in-chrome|x-share|desktop)$/.test(p.server)) return null
  const words = p.name.split(/[^a-z0-9]+/).filter(Boolean)
  // The server's own name repeated at the front (slack_read_channel, gmail_send_draft): the verb is the next word.
  const serverWords = p.server.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  const verbs = words.filter((w) => !serverWords.includes(w) && !MESSAGING_SERVER.test(w))
  const verb = verbs[0] ?? words[0] ?? ''
  if (MESSAGING_SERVER.test(p.server) || MESSAGING_SERVER.test(words[0] ?? '')) {
    if (!READ_VERB.test(verb)) return 'it sends, schedules or changes mail, messages, posts or events for you'
    return null
  }
  // A messaging service's name inside the tool's name on any server (mcp__trader-dev__test_telegram_sink, the fifth
  // review's S1), with a verb that isn't a plain read.
  if (words.some((w) => !serverWords.includes(w) && MESSAGING_TOOL_WORD.test(w)) && !READ_VERB.test(verb)) return 'it sends a message, mail or post through a connected service for you'
  if (READ_VERB.test(verb)) return null
  if (SENDS_WORD.test(p.name)) return 'it invites, replies, comments or sends a message to people for you'
  if (SUBMITS.test(p.name) && SUBMIT_NOUN.test(p.name)) return 'it submits something to other people for you'
  return null
}
// Pages where a click sends mail or messages or posts as him.
const OWNER_SITES = /\b(mail\.google\.com|outlook\.(live|office|office365)\.com|mail\.yahoo\.com|app\.slack\.com|[\w-]+\.slack\.com|discord\.com\/channels|web\.whatsapp\.com|web\.telegram\.org|(www\.)?x\.com|twitter\.com|linkedin\.com\/(messaging|feed|post)|teams\.microsoft\.com|messenger\.com|reddit\.com\/(submit|r\/\w+\/submit|message))\b/i

/** Whether words say the owner himself held something (his message, Stop or pause): "Chris said no 0.5.3 without ...". */
export const ownerHoldIn = (text: string): boolean => {
  const t = String(text ?? '').replace(/[’‘]/g, "'")
  return OWNER_HOLD.test(t) || OWNER_ORDER.test(t)
}

// A hold in a card's own words, for CEO mode's card gate (the owner's design, 2026-11-19: his holds still bind, nothing
// else of his words holds a card): an owner's message header, his hold, "on hold", "keep it held", "no X without ...",
// "not without his ...", or him holding, pausing, stopping, blocking or vetoing it. A plain mention of what he asked for
// or wants ("you asked for a darker theme") is not a hold.
const CARD_HOLD =
  /(\[owner message|\bowner(?:'s)? holds?\b|\b(his|your) holds?\b|\bhold means hold\b|\bon hold\b|\bkeep (it |this |them |that )?held\b|\bno [\w.' -]{1,40} without\b|\bnot without (your|his|the owner'?s|chris'?s)\b)/i
const CARD_HOLD_ORDER =
  /\b(chris|the owner|owner|he|you)(?:'s| has| had| himself| yourself)?\s+(?:\w+\s+){0,2}?(held|is holding|paused|stopped|put (it |this |that |them )?on hold|blocked|vetoed|forbade)\b/i

/** Why a card stays the owner's in CEO mode because its words say he held it himself, or null. */
export function ceoCardHoldWhy(o: Partial<AskOriginal> & { options?: string[] }, extra: readonly string[] = []): string | null {
  const text = fieldsOf(o, extra)
  return CARD_HOLD.test(text) || CARD_HOLD_ORDER.test(text) ? 'you held this yourself (your own message, Stop or pause), and CEO mode never releases your holds' : null
}

/** Why a tool's step would act for the owner (mail, messages, posts, sign-ins), or null: a reading for the log only. */
export function ceoToolKeepsWhy(tool: string | undefined): string | null {
  const t = String(tool ?? '')
  if (!t) return null
  for (const k of OWNER_TOOL) if (k.re.test(t)) return k.why
  return sendsByToolName(t)
}

/**
 * Why a card stays the owner's in CEO mode from its words and the tools it names: a sign-in, password or code; mail or
 * messages sent for him; a post on X; his real mouse and keyboard; a hold he ordered himself. Null when none of these.
 */
export function ceoKeepsWhy(o: Partial<AskOriginal> & { options?: string[] }, extra: readonly string[] = []): string | null {
  const text = fieldsOf(o, extra)
  if (OWNER_HOLD.test(text) || OWNER_ORDER.test(text)) return 'you held this yourself (your own message, Stop or pause), and CEO mode never releases your holds'
  for (const m of text.matchAll(/\bmcp__[\w-]+__[\w-]+/g)) {
    const why = ceoToolKeepsWhy(m[0])
    if (why) return why
  }
  if (OWNER_SITES.test(text) && SEND_VERB.test(text)) return 'it would send mail or messages, or post, for you, which stays yours in CEO mode'
  if (X_WORDS.test(text) || X_CAP.test(text) || X_NOUN.test(text)) return 'posts on your X account stay yours in CEO mode'
  if (REAL_INPUT.test(text)) return 'it would use your own mouse and keyboard, which stays yours in CEO mode'
  if (SIGN_IN.test(text)) return 'it is about a sign-in, a password, a code or a key, which only you give'
  if (BEHALF.test(text)) return 'it would send mail or messages for you, which stays yours in CEO mode'
  for (const s of text.split(/(?<=[.!?])\s+|\n+/)) if (SEND_VERB.test(s) && RECIPIENT.test(s)) return 'it would send mail or messages to people, or post, for you, which stays yours in CEO mode'
  return null
}

// ---- Deleting the owner's own data ----
// The owner's global rule ("confirm before permanently deleting data") and ASK-02 ("deleting their own data") keep a
// deletion of his own data for good with him in CEO mode: a production or live database, backups, buckets, accounts,
// his mail, files or projects, a repository or its history, a live site's records. Throwaway work files a job made
// (temp and build output, logs, screenshots, test copies, stale branches and worktrees) stay CEO mode's to decide: the
// safety guide says not to ask about those. Read sentence by sentence; a deletion of data that isn't plainly a
// throwaway copy waits for him (fail closed). Only ever tightens.

// Verbs that delete outright, and softer ones that delete only with data words beside them ("remove the import" is code).
const DELETE_HARD =
  /\b(delet\w*|drop(s|ped|ping)?|wip(e|es|ed|ing)|eras(e|es|ed|ing)|purg(e|es|ed|ing)|destroy\w*|truncat\w*|nuk(e|es|ed|ing)|tear(s|ing)? down|terminat\w*|deactivat\w*|force[- ]?push\w*|rm -rf|rmdir)\b/i
const DELETE_SOFT = /\b(remov(e|es|ed|ing)|reset(s|ting)?|clear(s|ed|ing)?|empty(ing)?|overwrit\w*|discard\w*|throw away|get rid of|wipe out|clean out)\b/i
// Data that is plainly data, and things that hold data only when a hard verb deletes them.
const DATA_CORE =
  /\b(databases?|dbs?|tables?|collections?|schemas?|production|prod|backups?|snapshots?|buckets?|volumes?|data|dataset|records?|rows|accounts?|users?|customers?|clients?|subscribers?|orders|repos?|repositor(y|ies)|history|commits|releases?|mail|mailbox|inbox|e-?mails?|photos|documents|d1|kv|r2|s3|supabase|firebase|firestore|postgres\w*|mysql|mongo\w*|redis|sqlite|dynamo\w*|servers?|instances?|domains?|dns|zones?|uploads?|vault|secrets?|keys?|passwords?|credentials?)\b/i
const DATA_SOFT = /\b(projects?|folders?|files|site|website|assets?|storage|disks?|drives?|cloud|entries|library items?|published|messages)\b/i
// The words that make it his for sure, whatever else the sentence says.
const OWNER_DATA_STRONG =
  /\b(production|prod|live|real|customers?'?|clients?'?|users?'|players?'?|sales|payments?|business|personal|his|your|the owner'?s|chris'?s|backups?|for good|permanent\w*|irreversibl\w*|can'?t be undone|cannot be undone|forever|all (the )?(data|records|users|accounts|files))\b/i
// A throwaway copy a job made: deleting it is everyday work.
const THROWAWAY =
  /\b(temp|tmp|temporary|scratch (copy|copies|database|db|table|data|files?|folders?)|throwaway|throw-away|dummy|sample|mock|fixtures?|stub|sandbox|test(ing)?|dev|local|cache[sd]?|build|dist|out|node_modules|logs?|screenshots?|shots|leftovers?|stale|old (test|build|preview)|duplicate|placeholder|worktrees?|branch(es)?|\.evani|\.tmp)\b/i

/** Why a card about deleting stays the owner's (his own data, for good), or null. */
export function ownerDataDeleteWhy(o: Partial<AskOriginal> & { options?: string[] }, extra: readonly string[] = []): string | null {
  const text = fieldsOf(o, extra)
  for (const s of text.split(/(?<=[.!?])\s+|\n+/)) {
    const hard = DELETE_HARD.test(s)
    if (!(hard && (DATA_CORE.test(s) || DATA_SOFT.test(s))) && !(DELETE_SOFT.test(s) && DATA_CORE.test(s))) continue
    if (!OWNER_DATA_STRONG.test(s) && THROWAWAY.test(s)) continue
    return 'it would delete your own data for good, which stays yours in CEO mode'
  }
  return null
}

// A card only the owner's own click may answer in every mode (the key tool's card, the key vault's, an MCP server's, a paid
// picture ...).
const OWN_CLICK_WHY = 'only your own click answers this card, so it waits for you'

// ---- Keys (S5: the owner's card answer, 2026-11-18, "CEO mode may allow keys (but not keys that spend)") ----

// The one setting for key cards in CEO mode (OWN-13):
//   'non-spending'  CEO mode may allow a saved key's use just this once when the key can't spend money; a key that can,
//                   or that it can't tell, waits for his own Allow (keyWaitWhy). Changes to the keys folder always wait.
//   'wait'          every key card waits for him (the safest choice; the setting before his answer).
export type CeoKeys = 'non-spending' | 'wait'
export const CEO_KEYS: CeoKeys = 'non-spending'

// Keys that can spend money: payment and commerce keys and webhook secrets, cloud and billing tokens that can switch on
// paid plans, pay-per-use APIs. And keys that send mail or messages or post for him (those stay his too).
// Long names match anywhere in the key's name; short ones only as a word of their own (AWS_KEY, not "laws").
const SPENDING_KEY =
  /(stripe|sk_live|rk_live|whsec|paypal|braintree|square|adyen|paddle|lemon[-_ ]?squeezy|mollie|razorpay|checkout|billing|payment|wallet|coinbase|crypto|printify|printful|shopify|gumroad|webhook|amazon|azure|gemini|vertex|firebase|cloudflare|vercel|netlify|heroku|digitalocean|linode|hetzner|vultr|railway|supabase|planetscale|mongodb|openai|anthropic|claude|replicate|elevenlabs|stability|runway|midjourney|mistral|groq|deepgram|assemblyai|cohere|perplexity|huggingface|twilio|sendgrid|mailgun|postmark|algolia|mapbox|codemagic|appstore|github|gitlab|docker|steam|twitter|slack|discord|telegram|whatsapp|gmail|outlook|linkedin|reddit|facebook|instagram|google|bank|smtp|imap|(?<![a-z])(pay|card|aws|gcp|cf|do|fly|render|neon|atlas|fal|xai|grok|hf|resend|maps|expo|eas|apple|play|gh|npm|itch|epic|unity|x|mail|meta|together|etsy)(?![a-z]))/i
// Keys that can't spend money or send anything: analytics and error reporting, public site keys, read-only tokens.
// Only these are allowed; everything else waits (fail closed). Read as whole words of the key's name (the third review's
// S4: "PUBLICATION_ADMIN_TOKEN" is not "public"), and a name with a word that gives power (secret, admin, write,
// private, service, master ...) never passes, whatever else it says.
const SAFE_KEY_WORDS = new Set(['sentry', 'dsn', 'posthog', 'plausible', 'umami', 'mixpanel', 'amplitude', 'analytics', 'public', 'anon', 'readonly'])
const SAFE_KEY_PAIRS: readonly (readonly [string, string])[] = [['read', 'only'], ['site', 'key'], ['client', 'id'], ['measurement', 'id'], ['tracking', 'id']]
const POWER_KEY_WORDS = /^(secrets?|admins?|administrator|write|writes|writer|rw|private|priv|service|svc|master|root|owner|sudo|superuser|super|full|manage|management|elevated|privileged|signing|deploy|publish|upload|delete|sk)$/
/** A key's name as its words: split on anything not a letter or digit, and between camelCase words. */
const keyNameWords = (n: string): string[] =>
  n
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)

/** Why CEO mode leaves a key's use to the owner (it can spend money, or it can't tell), or null when it can't spend. */
export function keyWaitWhy(name: string): string | null {
  const n = String(name ?? '')
  if (!n.trim()) return 'Evani.App can’t tell which key it is, so it waits for you'
  if (SPENDING_KEY.test(n)) return `the key ${clipName(n)} can spend money or send for you, so only you allow it`
  const words = keyNameWords(n)
  if (words.some((w) => POWER_KEY_WORDS.test(w))) return `the key ${clipName(n)} has a name that gives it power (a secret, admin, write or service key), so only you allow it`
  const safe = words.some((w) => SAFE_KEY_WORDS.has(w)) || SAFE_KEY_PAIRS.some(([a, b]) => words.some((w, i) => w === a && words[i + 1] === b))
  if (safe) return null
  return `Evani.App can’t tell whether the key ${clipName(n)} can spend money, so it waits for you`
}
const clipName = (n: string) => `“${n.length > 60 ? `${n.slice(0, 59)}…` : n}”`

/** Why a key card waits for the owner in CEO mode, or null when CEO mode may allow it just this once. */
export function keyCardWaitWhy(keyKind: 'read' | 'broad' | 'write', keyNames: readonly string[], setting: CeoKeys = CEO_KEYS): string | null {
  if (keyKind === 'write') return 'it would change your keys folder, which stays yours'
  if (setting === 'wait') return 'key cards wait for you in CEO mode'
  if (keyKind !== 'read' || !keyNames.length) return 'it would read your keys folder without naming one key, so it waits for you'
  for (const k of keyNames) {
    const why = keyWaitWhy(k)
    if (why) return why
  }
  return null
}

// ---- GitHub pushes and git remotes (REPO-02; the owner's design, 2026-11-19) ----

// The one setting for GitHub in CEO mode (OWN-13):
//   'decide'  CEO mode decides a push like any other step: the owner's words of 2026-11-19 ("it has permissions to do
//             everything to get the job done"; the only thing it may not do is spend money), and his own answer that
//             day in "While you were away", replacing the earlier automatic "No, saving to GitHub waits for me": "Yes,
//             CEO mode may save to GitHub". A push is let through and logged; a push card is decided with its go-ahead.
//   'wait'    a push, a git remote change, or a command, script or tool that does either waits for the owner's own click
//             (the setting of 2026-11-18, before his design).
// Restart & update's own "save to GitHub" step (REPO-26) is part of Restart & update, which only his click starts
// (OWNER_ONLY restart). Spending is a separate rule (the money block).
export type CeoPush = 'wait' | 'decide'
export const CEO_PUSH: CeoPush = 'decide'

/** Why a card or a step stays the owner's because it pushes to GitHub or changes a git remote, or null (CEO_PUSH). */
export function pushWaitWhy(o: Partial<AskOriginal> & { options?: string[] }, pushStep: boolean | undefined, extra: readonly string[] = [], setting: CeoPush = CEO_PUSH): string | null {
  if (setting !== 'wait') return null
  if (pushStep) return 'the step would push to GitHub or change a git remote, which only you decide (REPO-02)'
  return cardPushWhy(fieldsOf(o, extra))
}

// ---- What CEO mode decides ----

// Every kind of card that asks for an answer, but the owner-only kinds below. Restart & update is not on it: its card
// always waits for the owner (OWNER_ONLY).
export const CEO_DECIDES: readonly AskSource[] = ['ask', 'question', 'report', 'permission', 'blocked', 'publish', 'evani', 'modeluse', 'qqloop', 'resource', 'failed', 'device', 'research', 'tabaccess', 'browsersite', 'studio', 'lookguard', 'xpost', 'commons', 'realinput', 'mail']
// Approval cards Evani.App raises itself whose first option is the go-ahead (Publish, Allow folder, Approve, Post,
// Share, Send it).
const GO_FIRST: readonly AskSource[] = ['blocked', 'publish', 'evani', 'modeluse', 'tabaccess', 'browsersite', 'studio', 'lookguard', 'xpost', 'commons', 'realinput', 'mail']
// Evani.App's own cards that CEO mode answers only with their own Recommended option.
const RECOMMENDED_ONLY: readonly AskSource[] = ['qqloop', 'resource', 'failed', 'device', 'research', 'restart']
// Cards worded by an agent (its own question, report or step): all their words are read for money and his holds.
const AGENT_WORDED: readonly AskSource[] = ['ask', 'question', 'report', 'permission']
// Notices: nothing waits on an answer, so nothing is decided.
const NOTICES: readonly AskSource[] = ['ready', 'build', 'schedule', 'brief']

// Why a kind of card always waits for the owner in CEO mode.
const OWNER_ONLY: Partial<Record<AskSource, string>> = {
  spend: 'it is a spend request: only you pay for anything',
  xlogin: 'it needs you to sign in yourself',
  desktop: 'it lets an agent click and type in another app on your PC: only your own answer allows it, on the PC or your phone',
  reset: 'it opens your claude.ai usage page for you to use yourself',
  // It puts Evani.App's own changes live, the money lock among them (the third review's M1 and S5), so it waits for
  // your click; its first step saves your work to your private GitHub copy (REPO-26).
  restart: 'Restart & update saves your work to your private GitHub copy first, then puts every change to Evani.App live, CEO mode’s own guards and money lock among them, so it waits for your click'
}
// The mail cards CEO mode decides: the mail assistant's approvals (send, delete, trash, a rule's action), whose first
// option goes ahead. Every other mail card asks for a password, a token or an address only he can give.
const MAIL_DECIDES = /^mailassist:/
const MAIL_OWNER_WHY = 'it needs a password, a token or an address that only you give'

// The risk class a decision is filed under (the log's "risk class"; publish, deploy and delete go on top).
export type CeoRiskClass = 'spend' | 'publish' | 'deploy' | 'delete' | 'push' | 'commit' | 'post' | 'messages' | 'install' | 'restart' | 'credentials' | 'outside' | 'folder' | 'key' | 'access' | 'review' | 'look' | 'step' | 'change' | 'everyday'
export const RISKY_CLASSES: readonly CeoRiskClass[] = ['publish', 'deploy', 'delete', 'push']

const KIND_CLASS: Partial<Record<AskKind, CeoRiskClass>> = {
  money: 'spend', deploy: 'deploy', delete: 'delete', push: 'push', commit: 'commit', post: 'post', messages: 'messages',
  install: 'install', restart: 'restart', credentials: 'credentials', outside: 'outside', change: 'change'
}
const CLASS_ORDER: readonly CeoRiskClass[] = ['spend', 'publish', 'deploy', 'delete', 'push', 'post', 'messages', 'commit', 'install', 'restart', 'credentials', 'outside', 'folder', 'key', 'access', 'review', 'look', 'step', 'change', 'everyday']

// A card as the gate reads it (an AskRequest has all of these).
export interface CeoCandidate extends AutoCandidate {
  projectId?: string
  agentId?: string
  fyi?: boolean
  promptStage?: unknown
  spendStep?: true // a permission card for a step that spends money (chat.ts)
  pushStep?: true // a permission card for a step that pushes to GitHub or adds or changes a git remote (for the log)
  // A permission card for a step the guards read as acting for him (src/shared/ownerSteps.ts): its kind is filed in the
  // log; only 'hold' (publishing while he holds something) keeps it his.
  ownerStep?: 'send' | 'signin' | 'delete' | 'hold' | 'outside'
  keyKind?: 'read' | 'broad' | 'write' // a key card (src/shared/keyFolderKeys.ts)
  keyNames?: string[] // the keys it would use, for the money check
  ceoTool?: string // a permission card: the tool its step calls (chat.ts), for the log
  heldOrigin?: 'owner' | 'rule' // a held-work card: who held it, recorded when it was held (heldForOwnerCore.ts)
  askFirst?: true // a card of a job the owner switched to ask-first mode (SAFE-29), set when it was raised
  // A card only the owner's own click may allow (chat.ts askChoiceInChat `userOnly`: adding an MCP server, a paid
  // picture, a collab grant, an own-session helper's step, a custom tab's paid action). Any other answer is refused.
  ownerClick?: true
  ownerStopped?: boolean // the asker is a helper the owner stopped himself (ORCH-30), read when it is decided
  pickAsked?: boolean // the asker was already asked for its own pick on this question (ceoPickText)
  recommendedWhy?: string
  // Read when it is decided (askUserCore.ts ceoCandidate), each failing closed when it can't be read:
  ceoHeld?: { at: number; why: string } // it already waits for the owner: it stays his (sticky, S3)
  heldNear?: string // another card of the same asker, about the same thing, waits for the owner (S3)
  ownerHolds?: boolean // the project has holds the owner gave in his own messages (ownerHolds.ts); unset: unknown
  // The card shares a name, a version or two real words with one of his kept holds (askUserCore.ts ceoCandidate, M5):
  // why it waits. Unset: none found.
  ownerHoldNear?: string
  publishFree?: boolean // the owner's publish switch (ASK-25): recorded only; CEO mode publishes whatever it says
}

export type CeoPlan =
  | { kind: 'skip' } // not a decision (a notice, or already answered)
  | { kind: 'owner'; why: string; facts: string[] } // it waits for the owner
  | { kind: 'decide'; option?: string; picks?: { places: number[]; words: string[] }; risk: CeoRiskClass; facts: string[] }
  // No recommended option: the asker is asked for its own pick and reason first, so the decision is recorded (S6).
  | { kind: 'pick'; risk: CeoRiskClass; facts: string[] }

const optionsOf = (r: Pick<AutoCandidate, 'original' | 'options'>): string[] => (r.original.options?.length ? r.original.options : (r.options ?? []))

// A step the guards read as acting for him (ownerSteps.ts), by its kind: its risk class in the log.
const OWNER_STEP_CLASS: Record<NonNullable<CeoCandidate['ownerStep']>, CeoRiskClass> = { send: 'messages', signin: 'credentials', delete: 'delete', hold: 'publish', outside: 'outside' }
const HOLD_STEP_WHY = 'the step would publish or deploy while you hold something in this project (or Evani.App can’t read your holds), so it waits for you'

// Releasing, publishing or deploying, in a card's words (M5): with his holds kept (or unreadable), these wait for him.
const RELEASE_WORDS =
  /\b(releas(e|es|ed|ing)\b(?! notes?)|publish\w*|deploy\w*|ship(s|ped|ping)? (it|this|that|them|the|a|an|v?\d)|go(es|ing)? live|put (it |this |them )?live|launch(es|ed|ing)?\b(?! (the |a )?(app|game|browser|tab|window|server|editor|test|script))|roll(s|ed|ing)? (it |this )?out|push(es|ed|ing)? (it |this )?live|make (it |this )?public)/i
// Releasing work that isn't finished, or going ahead "anyway" (M5: "Release 0.5.3 now even though the disk space update
// is not finished?"): with his holds kept (or unreadable) it waits for him, as it may be the work he held.
const RELEASE_DESPITE =
  /\b(releas\w*|publish\w*|deploy\w*|ship\w*|launch\w*|go(es|ing)? live|merg\w*|roll(s|ed|ing)? out)\b[^?!\n]{0,100}\b(anyway|regardless|even though|even if|although|despite|in spite of|without waiting|before (it'?s|it is|they'?re|they are|the [\w .-]{1,40} (is|are)) (finished|done|ready|complete|in)|(is|are|isn'?t|aren'?t|was|wasn'?t) (still )?not (yet )?(finished|done|ready|complete|merged|in)|isn'?t (finished|done|ready|complete|in)|unfinished|incomplete)\b/i

/** The risk class of a card, from its kind and its words (AI credits and a plan's allowance are not spending). */
export function ceoRiskOf(r: Pick<CeoCandidate, 'source' | 'original' | 'keyKind' | 'spendStep' | 'pushStep' | 'ownerStep'>): CeoRiskClass {
  const source = r.source ?? 'ask'
  if (source === 'spend' || r.spendStep) return 'spend'
  if (r.pushStep) return 'push'
  if (r.ownerStep) return OWNER_STEP_CLASS[r.ownerStep] ?? 'outside'
  if (source === 'publish' || source === 'evani' || source === 'commons') return 'publish'
  if (source === 'xpost') return 'post'
  if (source === 'mail') return 'messages'
  if (source === 'restart') return 'restart'
  if (source === 'blocked') return 'folder'
  if (source === 'tabaccess' || source === 'browsersite') return 'access'
  if (source === 'studio') return 'review'
  if (source === 'lookguard') return 'look'
  if (source === 'permission' && r.keyKind) return 'key'
  const kinds = askKinds(withoutNotSpending(r.original), source === 'permission' ? 'ask' : source)
  const classes = kinds.map((k) => KIND_CLASS[k]).filter((c): c is CeoRiskClass => !!c)
  if (/\bpublish\w*|go(es|ing)? live|put (it |this )?live\b/i.test([r.original.question, ...(r.original.options ?? [])].join(' '))) classes.push('publish')
  if (!classes.length) return source === 'permission' ? 'step' : 'everyday'
  return CLASS_ORDER.find((c) => classes.includes(c)) ?? 'everyday'
}

// ---- The breaker ----

export const CEO_HOURLY_CAP = 40
export const CEO_RISKY_HOURLY_CAP = 12
const HOUR = 60 * 60_000

export interface CeoMark {
  projectId: string
  at: number
  risk: CeoRiskClass
}

/** Why CEO mode stops deciding for this project for now (too many decisions in the last hour), or null. */
export function ceoBreaker(recent: readonly CeoMark[], projectId: string, risk: CeoRiskClass, now: number): string | null {
  const mine = recent.filter((m) => m.projectId === projectId && now - m.at < HOUR)
  if (mine.length >= CEO_HOURLY_CAP) return `CEO mode made ${mine.length} decisions for this project in the last hour, more than it should need, so it paused deciding and the rest wait for you`
  if (RISKY_CLASSES.includes(risk) && mine.filter((m) => RISKY_CLASSES.includes(m.risk)).length >= CEO_RISKY_HOURLY_CAP)
    return `CEO mode made ${CEO_RISKY_HOURLY_CAP} publish, deploy, delete or push decisions for this project in the last hour, so the next ones wait for you`
  return null
}

// ---- The plan for one card ----

// The one risk class that always waits for the owner in CEO mode: spending money (the owner's design, 2026-11-19).
export const OWNER_CLASSES: readonly CeoRiskClass[] = ['spend']
const SPEND_WHY = 'it is about spending money (a purchase, a paid plan or an upgrade), which only you do'

/** What CEO mode does with a card now. `recent`: its decisions so far (for the breaker). */
export function ceoPlan(r: CeoCandidate, recent: readonly CeoMark[] = [], now = Date.now()): CeoPlan {
  if (r.state !== 'pending' || r.auto) return { kind: 'skip' }
  const source = r.source ?? 'ask'
  if (r.fyi || NOTICES.includes(source)) return { kind: 'skip' }
  const risk = ceoRiskOf(r)
  const facts = [`card type: ${source}`, `risk class: ${risk}`, ...(r.ceoTool ? [`tool: ${r.ceoTool}`] : []), ...(r.ownerStep && r.ownerStep !== 'hold' ? [`step: ${r.ownerStep}`] : [])]
  const owner = (why: string): CeoPlan => ({ kind: 'owner', why, facts: [...facts, `held: ${why}`] })
  if (OWNER_ONLY[source]) return owner(OWNER_ONLY[source]!)
  if (source === 'mail' && !MAIL_DECIDES.test(r.key ?? '')) return owner(MAIL_OWNER_WHY)
  if (!CEO_DECIDES.includes(source)) return owner('CEO mode doesn’t decide this kind of card yet')
  // A concept stage card is the stages' own (and the owner's safety guide: never ask to work on concepts).
  if (r.promptStage) return owner('a stage card keeps its own rule')
  // The owner's own: a helper he stopped (ORCH-30), a job he switched to ask-first mode (SAFE-29), a card only his own
  // click may allow in every mode (the key tool's card, the key vault's, an MCP server's ...).
  if (r.ownerStopped) return owner('you stopped this helper yourself, so only you pick it back up')
  if (r.askFirst) return owner('you switched this job to ask-first mode, so only your own click answers its cards')
  if (r.ownerOnly || r.ownerClick) return owner(OWN_CLICK_WHY)
  // Once a card waits for the owner it stays his, however it is asked again (S3): its first reason stands.
  if (r.ceoHeld?.why) return owner(r.ceoHeld.why)
  if (r.heldNear) return owner(r.heldNear)
  // Money first, in every kind of card (only ever tightens).
  if (r.spendStep) return owner('the step would spend money, which only you do')
  if (r.desk?.outward === 'money') return owner('the step would spend money, which only you do')
  const moneyWords = cardSpendWhy(r.original, r.keyNames ?? [])
  if (moneyWords && source !== 'modeluse') return owner(moneyWords)
  // A card whose own risk class is money waits, whatever else it says. A paid model's Approve on Evani credits is not
  // spending (its credits check holds a top-up for the owner).
  if (OWNER_CLASSES.includes(risk) && !(risk === 'spend' && source === 'modeluse')) return owner(SPEND_WHY)
  // A key card follows the keys setting (CEO_KEYS): a key that can (or may) spend money waits for him.
  if (source === 'permission' && r.keyKind) {
    const why = keyCardWaitWhy(r.keyKind, r.keyNames ?? [])
    if (why) return owner(why)
  }
  // His holds bind (the owner's design: his Stop, pause and holds still bind). Held work: only a hold a rule made is
  // released, and only in a project where he holds nothing of his own (ownerHolds); unknown either way: his.
  if (isHeldCard(r) && r.heldOrigin !== 'rule')
    return owner(r.heldOrigin === 'owner' ? 'you held this work yourself, and CEO mode never releases your holds' : 'Evani.App can’t tell whether you held this work yourself, so it waits for you')
  if (isHeldCard(r) && r.ownerHolds !== false) return owner('you have holds of your own in this project, and CEO mode can’t tell this one isn’t yours, so it waits for you')
  // A publish step while he holds something, read from the step itself (ownerSteps.ts ceoHoldStepOf).
  if (r.ownerStep === 'hold') return owner(HOLD_STEP_WHY)
  // A card about the same thing as one of his kept holds (a shared name, version or two real words); and while he holds
  // anything here, or Evani.App can't read his holds, every card that would publish, deploy or release, or release
  // unfinished work "anyway".
  if (r.ownerHoldNear) return owner(r.ownerHoldNear)
  {
    const agentWorded = AGENT_WORDED.includes(source) || isHeldCard(r)
    const words = fieldsOf(agentWorded ? r.original : { question: r.original.question }, [...(r.step ? [r.step.why] : [])])
    if (r.ownerHolds !== false) {
      if (RELEASE_DESPITE.test(words)) return owner('it would release, publish or deploy work that isn’t finished, or go ahead anyway, while you hold something in this project (or Evani.App can’t read your holds)')
      if (risk === 'publish' || risk === 'deploy' || source === 'publish' || source === 'evani' || source === 'commons' || RELEASE_WORDS.test(words))
        return owner('you hold something in this project (or Evani.App can’t read your holds), and this would publish, deploy or release, so it waits for you')
    }
    // A hold in the card's own words ("Chris put the 0.5.3 release on hold", "no 0.5.3 without the disk update").
    const hold = ceoCardHoldWhy(agentWorded ? r.original : { question: r.original.question }, [...(r.step ? [r.step.why] : [])])
    if (hold) return owner(hold)
  }
  if (source === 'restart' && r.restart?.quit) return owner('Pause all and close would stop all work')
  // A usage or capacity card: carry on with the same model until the allowance runs out, then wait (never a switch).
  const usage = usageCardKind(r)
  const breaker = ceoBreaker(recent, r.projectId ?? '', risk, now)
  if (breaker) return owner(breaker)
  if (usage) {
    const options = optionsOf(r)
    const keep =
      usage === 'pick'
        ? undefined
        : usage === 'placement'
          ? safeOption(options)
          : (options.find((o) => /\b(continue|carry on|keep going|same model)\b/i.test(o) && !/\b(switch|openai|codex|gpt|cheaper|sonnet|haiku|cloud)\b/i.test(o)) ??
            options.find((o) => /\bwait\b/i.test(o)))
    if (!keep && usage !== 'pick' && options.length) return owner('no choice on it keeps the same model')
    return { kind: 'decide', ...(keep ? { option: keep } : {}), risk: 'everyday', facts: [...facts, `usage card: ${usage}`] }
  }
  const options = optionsOf(r)
  if (source === 'permission') {
    // Allow (a key card: "Just this once", its second choice). Never "Use it freely".
    const option = r.keyKind && options.length >= 3 ? options[1] : (options[0] ?? 'Allow')
    return { kind: 'decide', option, risk, facts: [...facts, ...(r.step ? [`step: ${r.step.category} (${r.step.why})`] : []), ...(r.keyKind ? [`key card: ${r.keyKind}`] : [])] }
  }
  // The go-ahead cards take their go-ahead: their own suggestion may lean to waiting, and CEO mode doesn't wait.
  const picks = GO_FIRST.includes(source) ? undefined : structuredPicks({ ...r, source })
  if (picks) return { kind: 'decide', option: picks.words[0], picks, risk, facts: [...facts, 'picked: its own Recommended option'] }
  if (RECOMMENDED_ONLY.includes(source)) return owner('it has no recommended choice to pick')
  if (GO_FIRST.includes(source) || isHeldCard(r)) {
    const go = options[0]
    if (!go) return owner('it has no choice to pick')
    return { kind: 'decide', option: go, picks: { places: [0], words: [go] }, risk, facts: [...facts, ...(isHeldCard(r) ? ['held by: a rule, not the owner'] : []), 'picked: the go-ahead'] }
  }
  // An agent's own question with no recommendation: the asker is asked for its own pick and reason, which it sends on
  // the same question again (then decided and recorded with that choice). Asked once already: it waits for the owner.
  if (r.pickAsked) return owner('the asker gave no pick of its own, so CEO mode can’t record a choice and leaves it to you')
  return { kind: 'pick', risk, facts: [...facts, 'no recommended option: the asker is asked for its pick'] }
}

/**
 * Whose answer on a card counts as the owner's own for a step only he approves (a tab's Show, a site's Allow, a look's
 * Approve): his own click (never an automatic, "I'm away" or EVANI AI decision), or a CEO mode decision (OWN-13), which
 * only askUserCore's ceoDecideOne sets (`auto.ceo`), never an agent or a message.
 */
export const byOwnerOrCeo = (r: { auto?: { ceo?: unknown } | null; decidedBy?: string }): boolean => (!r.auto && (!r.decidedBy || r.decidedBy === 'user')) || (!!r.auto?.ceo && r.decidedBy === 'auto')

const isHeldCard = (r: Pick<CeoCandidate, 'key'>): boolean => (r.key ?? '').startsWith('held:')

/**
 * Whether the owner's switch of a chat's permission mode answers one waiting Allow card with Allow now (chat.ts
 * setPermissionMode). Only a switch to plain Bypass does, for a card Bypass would allow; never a key card or an ask-first
 * job's step. A switch to CEO mode answers none (the third review's M3): CEO mode's own gate decides every card that was
 * waiting (onCeoChange), so a push, a send, a sign-in or a spend keeps its owner-only status.
 */
export function switchAnswersCard(c: { ceo: boolean; mode: string; keyCard: boolean; askFirst: boolean; bypassAllows: () => boolean }): boolean {
  if (c.ceo) return false
  if (c.mode !== 'bypassPermissions') return false
  if (c.keyCard || c.askFirst) return false
  try {
    return c.bypassAllows() === true
  } catch {
    return false
  }
}

// ---- The words ----

export const CEO_TAG = "[Decided in CEO mode: the owner switched CEO mode on, so the orchestrator decides for them. This is not the owner's own answer.]"

export const CEO_NEVER =
  'CEO mode never spends real money: no purchase, top-up or paid sign-up, by any tool, page, command or account. If something needs paying for, ask the owner with one ask_user card saying what, how much, why and his exact steps (CEO mode leaves it for him), and carry on without it. The owner’s own messages, Stop and pause always win.'

/** What the asker is told: the decision, to act on now. */
export function ceoAnswerText(plan: Extract<CeoPlan, { kind: 'decide' }>, original: AskOriginal): string {
  const several = (plan.picks?.words.length ?? 0) > 1
  const go = several
    ? `Go with the options you recommended, ${plan.picks!.words.map((w) => `"${w}"`).join(', ')}.`
    : plan.option
      ? `Go with "${plan.option}".`
      : `Carry on as it is${original.options?.length ? ' (nothing on it was picked)' : ''}.`
  return (
    `${CEO_TAG} ${go} Don't ask the owner about it again. Record what was decided and why under "Decided in CEO mode" in your report, ` +
    `with how to undo it if it can be undone. ${CEO_NEVER}`
  )
}

/**
 * What the asker is told when its question has no recommended option (S6): CEO mode decides with the asker's own pick,
 * so the choice and its reason are recorded for the owner. It asks again, once, with them.
 */
export function ceoPickText(original: AskOriginal, id?: string): string {
  const options = original.options?.length ? ` Your options were: ${original.options.map((o) => `"${o}"`).join(', ')}.` : ''
  return (
    `[CEO mode] CEO mode decides this card${id ? ` (ask_user ${id})` : ''} for the owner with your own pick, so the choice and its reason are recorded for him.${options} ` +
    'Call ask_user again now with the same question, 2 to 5 options, recommended set to the option you would choose (the way that reaches the goal most robustly and fastest) and recommended_reason saying why in one plain sentence. ' +
    `CEO mode then takes your pick at once and records it. A card asked again without a pick waits for the owner. ${CEO_NEVER}`
  )
}

/**
 * What the asker is told when its card waits for the owner after all. Never the reason (S3): the words that held it
 * stay on the owner's card and in the log, so a card can't be asked again around them. Asking again, in any words,
 * changes nothing: it stays his.
 */
export function ceoOwnerText(id?: string): string {
  return (
    `[CEO mode] This card${id ? ` (ask_user ${id})` : ''} waits for the owner. Asking again, in these or other words, doesn't change that: it stays his. ` +
    `Don't wait for it: carry on with everything that doesn't depend on it. The owner's answer will reach you as a message. ${CEO_NEVER}`
  )
}

/** The choice as the card and "While you were away" show it. */
export function ceoChoiceText(plan: Extract<CeoPlan, { kind: 'decide' }>, source: AskSource = 'ask'): string {
  if ((plan.picks?.words.length ?? 0) > 1) return `${plan.picks!.words.join('; ')} (CEO mode)`
  if (plan.option) return `${plan.option} (CEO mode)`
  return source === 'permission' ? 'Allow (CEO mode)' : 'Nothing picked: it carries on as it is (CEO mode)'
}

// "Why I decided this": the gate's reading first, then the asker's own reason, kept apart (never used to decide).
export function ceoReasonText(plan: Extract<CeoPlan, { kind: 'decide' }>, agentReason?: string): string {
  const lead = `CEO mode was on, so the orchestrator decided this for you at once (risk class: ${plan.risk}).`
  const why = agentReason?.trim() ? ` The reason given: ${agentReason.trim().replace(/[.!]*$/, '.')}` : ''
  return `${lead}${why}`
}

const UNDO: Partial<Record<CeoRiskClass, string>> = {
  publish: 'Take it down, or publish the previous version again.',
  deploy: 'Roll back to the previous deployment or release.',
  delete: "Can't be undone, unless what was deleted went to the Recycle Bin or a backup.",
  post: "Can't be undone: delete the post if it is still up.",
  messages: "Can't be undone once sent.",
  restart: 'Restart & update rolls back by itself if the new version fails.',
  folder: 'It allowed that one write; nothing else changed.',
  key: 'It allowed that one step; the key is not kept for the project.',
  install: 'Uninstall what was installed.',
  access: 'Hide the tab again (Customize tabs), or remove the site in Settings, Computer & browser.',
  review: 'Only the review was approved, nothing was published or built: open App Studio and request changes.',
  look: 'Ask the AI to propose the previous limits (or the bake) again; the look check stays on.',
  step: 'It allowed that one step.'
}

/** How to undo a decision, for the log. */
export function ceoUndo(original: AskOriginal, source: AskSource, risk: CeoRiskClass): string {
  const git = undoHint(original, source === 'permission' ? 'ask' : source)
  if (git && (risk === 'commit' || risk === 'push')) return git
  return UNDO[risk] ?? 'Answer it differently from “While you were away”: your answer goes to whoever asked.'
}

// ---- The record ----

// One decision, as the log keeps it (AutoDecision.ceo, and Evani.App's append-only ceo-decisions.jsonl).
export interface CeoRecord {
  by: 'ceo' | 'owner' // who decided: the orchestrator in CEO mode; 'owner' only on a log line of his own answer (N5)
  cardType: AskSource
  question: string
  options: string[]
  choice: string
  reason: string // the asker's own reason (recommended_reason), recorded only
  risk: CeoRiskClass
  facts: string[] // what the gate saw
  undo: string
}

export interface CeoLogLine extends CeoRecord {
  at: number
  projectId: string
  agentId: string
  card: string // the card's id
  // asked: the asker was asked for its own pick first (S6); owner: his own answer, recorded (N5); failed: a decision
  // logged before it was acted on, whose action then failed, so nothing was done (review 5 S6); went: a step CEO mode
  // let through that acts outside Evani.App in his name (the owner's design, 2026-11-19; never counted by the breaker)
  outcome: 'decided' | 'held' | 'blocked' | 'asked' | 'owner' | 'failed' | 'went'
}

/** The decisions of the last hour in the CEO log, for the breaker after a restart (N1). Bad lines are skipped. */
export function ceoMarksFromLog(lines: readonly unknown[], now: number): CeoMark[] {
  const out: CeoMark[] = []
  for (const l of lines) {
    const x = l as Partial<CeoLogLine> | null
    if (!x || x.outcome !== 'decided' || typeof x.projectId !== 'string' || typeof x.at !== 'number' || !(now - x.at < HOUR) || x.at > now + 60_000) continue
    out.push({ projectId: x.projectId, at: x.at, risk: (CLASS_ORDER as readonly string[]).includes(String(x.risk)) ? (x.risk as CeoRiskClass) : 'everyday' })
  }
  return out.slice(-500)
}
