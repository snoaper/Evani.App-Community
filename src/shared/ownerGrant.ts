// The owner's typed word is the approval (Stage 6 T4, docs/refactor/stage6-tools.md section 6).
//
// When a message carrying the owner header arrives (typed in Evani.App's window, a thread's box, a card answer or on
// the paired phone), Evani.App reads it here, deterministically (no model), for approvals: "publish it", "use the
// Cloudflare key", "restart and update now". Each is a GRANT for exactly that action and target, recorded on the job it
// belongs to; the card desk (src/main/ownerGrants.ts) checks a step against the grants in force before it raises a card.
//
// The reader is narrow on purpose (stage6-tools.md risk 4: "any doubt shows the card"):
//   - one sentence at a time; an action word from each action's own list, said as an instruction ("publish it",
//     "please publish it", "you can publish it", "go ahead and publish it"), never reported ("I told it to publish"),
//     past ("I published it") or hoped for ("maybe publish it later");
//   - a target named in that clause, or "it", "this", "that" meaning the job the message is about;
//   - NO grant for a negation ("don't publish yet"), a question ("should we publish?"), a condition ("publish if the
//     tests pass"), quoted or pasted text (quote marks, "> " lines, code), or one action with two targets in one
//     sentence ("publish the castle and the meadow");
//   - it never widens: "publish it" is one publish of this job's item; "use the Cloudflare key" is that key only.
// Text from anywhere else (web pages, files, tool results, other agents, Evani.App's own notices, away decisions) never
// reaches this reader: only the owner-message intake calls it (src/main/ownerGrants.ts), and that intake is fed only by
// the places Evani.App itself marks as the owner's (src/shared/ownerWord.ts). Pure: no Electron, no imports with effects.

import type { GrantAction } from './toolRegistry'
import { ownerAskedForPhone, ownerPartOf } from './phoneApproval'
import { stripOwnerHeader } from './ownerWord'

// 'download': an Allow-card step the owner can name by its own verb (the library's download); it neither spends nor
// publishes. The cards' own yeses the owner can name (the owner, 2026-10-30: every card for an action they asked for):
// 'show-tab' (a hidden or optional tab's Show or Install), 'allow-site' (a website in the Browser tab), 'reduce-load'
// (the heavy-load card's pause), 'take-device' (take the test device from the project using it). Every other action is
// the registry's (toolRegistry.ts GrantAction). 'desktop-app': desktop control of another app on this PC (see SAFE-07):
// the desktop card's This time, for the job (the owner, 2026-12-08: "I shouldn't have to press allow").
export type OwnerAction = GrantAction | 'download' | 'show-tab' | 'allow-site' | 'reduce-load' | 'take-device' | 'desktop-app'
export const OWNER_ACTIONS: readonly OwnerAction[] = ['publish', 'send', 'post', 'delete', 'install', 'pay', 'use-paid-model', 'use-key', 'restart', 'pause-quit', 'real-input', 'move-provider', 'phone-approval', 'stream', 'download', 'show-tab', 'allow-site', 'reduce-load', 'take-device', 'desktop-app']

export type GrantTarget = { kind: 'this-job' } | { kind: 'named'; text: string; words: string[] }
export type GrantUses = 'once' | 'job'
export interface ReadGrant {
  action: OwnerAction
  target: GrantTarget
  amount?: { credits: number }
  uses: GrantUses
  words: string // the owner's own sentence it came from (shown on the timeline and the card)
}

// Actions whose grant holds for the whole job (one key, the real mouse, desktop apps, one model, the phone): the rest are one step.
const JOB_WIDE: ReadonlySet<OwnerAction> = new Set(['use-key', 'real-input', 'desktop-app', 'use-paid-model', 'phone-approval'])
// Money: an amount in money other than credits is a doubt (no grant).
const MONEY: ReadonlySet<OwnerAction> = new Set(['pay', 'use-paid-model'])

// ---- Preparing the text: only the owner's own typed words ----

const QUOTE_MARKS = /["“”„«»`]|(?:^|\s)'[^']{2,}'(?:\s|$|[.,!?;:])/
// Polite or sequencing words that aren't conditions: "when you're done", "once it's finished", "at the end".
// "… to see if you can turn Bluetooth back on": the purpose of the instruction, not a condition on it (the owner's own
// words, 2026-12-08). Only "see/check/find out if you can", said of the one asked: "check if the tests pass" stays one.
const PURPOSE = /\b(?:and\s+|to\s+)?(?:see|check|find out|try and see|try to see|test)\s+(?:if|whether)\s+(?:you|we|it|claude)\s+(?:can|could)\b/g
const SEQUENCING = /\b(?:when|once|after)\s+(?:you(?:'re| are)|it(?:'s| is)|that(?:'s| is)|everything(?:'s| is)|we(?:'re| are)|the work(?:'s| is)|all(?:'s| is))\s+(?:done|finished|complete|completed|ready)\b|\b(?:when|once)\s+(?:done|finished|complete|ready)\b|\bat the end\b|\bafterwards\b|\bafter that\b/g
const NEGATION = /\b(?:don't|dont|do not|doesn't|does not|didn't|did not|never|not|no|nope|stop|cancel|hold off|hold on|wait|without|avoid|refrain|nothing|nobody|neither|nor|won't|wont|shouldn't|can't|cannot|mustn't|isn't|aren't)\b/
const CONDITION = /\b(?:if|unless|once|when|whenever|before|until|till|provided|providing|assuming|in case|as soon as|only after|after|whether|otherwise)\b/
const QUESTION_START = /^(?:should|shall|do (?:you|we|i|they)|does|did|is|are|was|were|what|why|how|which|who|where|whether|would it|can we|could we|may we)\b/
const HEDGE = /\b(?:maybe|perhaps|might|probably|possibly|later|tomorrow|next week|eventually|someday|some day|at some point|consider|considering|think about|thinking about|plan to|planning|prepare|preparing|ready to|get ready|pretend|imagine|for example|e\.g\.|for instance|hypothetically)\b/
// The safety net (6.3): running the updater or an installer by hand, the launcher, the switches' keys, signing: the
// owner's own click only, never a typed grant (Q-UPDATE-06 "block it", Framework rule 8).
const SAFETY_NET = /\b(?:updater|installer|uninstall\w*|switch-over|switchover|safety net|launcher|signing|sign the|signed file|the switches)\b/
const REPORTED = /\b(?:said|says|told|tells|telling|asked|wanted|meant|mentioned|wrote|quoted|claims?|claimed|according to|approves|approved by|relayed|forwarded)\b/
// What may come before the action word in its clause: nothing, or a plain way of asking or allowing.
const LEAD = /^(?:(?:please|pls|now|just|so|ok|okay|yes|yeah|yep|sure|right|kindly|then|also|go ahead|let's|lets|do|and|alright|great|good|perfect|fine|cool)\s*)*(?:(?:you can|you may|you could|you're allowed to|you are allowed to|you have my permission to|you have permission to|i give you permission to|permission to|i authori[sz]e you to|you're authori[sz]ed to|you are authori[sz]ed to|feel free to|i want you to|i'd like you to|i would like you to|i need you to|can you|could you|would you|will you|ok to|okay to|fine to|go ahead and|please do|i'm happy for you to|i am happy for you to|happy for you to)\s*)?(?:(?:please|now|just|also|go ahead and|then)\s*)*$/

/** Only the words the owner typed: no header, no card question in front, no quoted lines, no code, no pasted blocks. */
export function ownerWordsOf(text: string): string {
  let t = stripOwnerHeader(String(text ?? '')).slice(0, 8000)
  t = ownerPartOf(t)
  t = t.replace(/```[\s\S]*?(?:```|$)/g, '\n') // code, pasted
  return t
    .split(/\r?\n/)
    .filter((line) => !/^\s*>/.test(line) && !/^\s*Replying to \d+ parts? of the conversation:?\s*$/i.test(line))
    .join('\n')
}

const norm = (s: string) => s.replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase()

/** The sentences of the owner's words (a full stop inside "evani.app" or an address doesn't end one). */
export function sentencesOf(text: string): string[] {
  return ownerWordsOf(text)
    .split(/\n+|(?<=[.!?;])\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

// ---- Actions: their words, said as an instruction ----

// Whole phrases first (they contain "and" or several words), turned into one token each so the clause split keeps them.
const PHRASES: Array<[RegExp, string]> = [
  [/\bpause\s+(?:all\s+|everything\s+|it all\s+|all work\s+|the work\s+)?(?:and|&|then)\s+quit\b/g, ' ⟨pause-quit⟩ '],
  [/\brestart\s+(?:and|&)\s+update\b/g, ' ⟨restart⟩ '],
  [/\bupdate\s+(?:now|evani(?:\.app)?|the app|yourself)\b/g, ' ⟨restart⟩ now '],
  [/\b(?:go|be)\s+live\s+(?:on|to)\s+(?=youtube|twitch|kick|facebook|tiktok|x\b|the stream)/g, ' ⟨stream⟩ on '],
  [/\bstart\s+(?:the\s+)?(?:live\s*)?stream(?:ing)?\b/g, ' ⟨stream⟩ '],
  [/\b(?:go live|push it live|put it live|make it live|push this live|put this live|make this live)\b/g, ' ⟨publish⟩ it '],
  // Desktop control of other apps ("use computer use", "use desktop control", "use the desktop tools"): any app this job
  // needs (never a browser or money app unless named: desktopControlCore.ts desktopClaims). Before the real mouse's
  // phrase, which "use computer" would otherwise read.
  [/\b(?:use|using|try|with)\s+(?:the\s+)?(?:computer[\s-]use|computer[\s-]control|desktop[\s-]control|desktop\s+(?:app\s+)?tools?)\b/g, ' ⟨desktop-app⟩ '],
  // One named app: "use the Settings app", "open the Notepad app", "control the Bluetooth settings app".
  [/\b(?:use|control|drive|operate|open)\s+(?:the\s+|my\s+)?(?=[a-z0-9][a-z0-9.+-]*(?:\s+[a-z0-9][a-z0-9.+-]*){0,2}\s+app\b)/g, ' ⟨desktop-named⟩ '],
  [/\b(?:use|take over|control|move)\s+(?:my\s+)?(?:real\s+)?(?:mouse|keyboard|cursor|mouse and keyboard|keyboard and mouse|screen|pc|computer)\b/g, ' ⟨real-input⟩ '],
  [/\bspend\s+(?:the\s+|my\s+)?(?:\d+(?:\.\d+)?\s+)?credits?\s+on\b/g, ' ⟨use-paid-model⟩ '],
  [/\bpay\s+for\b/g, ' ⟨pay⟩ '],
  // "show the Website tab", "unhide the Mail tab", "install the Motion tab": that tab's card (its name is the target).
  [/\b(?:show|unhide|un-hide|bring back|open|add|install)\s+(?=(?:the\s+|my\s+)?[a-z0-9][a-z0-9.+-]*(?:\s+[a-z0-9][a-z0-9.+-]*){0,2}\s+tab\b)/g, ' ⟨show-tab⟩ '],
  // "allow example.com", "let it use example.com", "open example.com": that website in the Browser tab (never "… key").
  [/\b(?:allow|open|visit|browse|let\s+(?:it|them|the\s+helpers?|helpers?|the\s+agents?|claude)\s+(?:use|open|visit|browse|read))\s+(?:the\s+)?(?:(?:web)?site\s+)?(?=(?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:\/\S*)?(?:\s|$)(?!\s*(?:api\s+)?(?:key|keys|token|tokens|password|secret)\b))/g, ' ⟨allow-site⟩ '],
  // The heavy-load card's pause: "reduce the load", "free up some memory", "pause some jobs to reduce the load".
  [/\b(?:pause\s+(?:some\s+|the\s+|a\s+few\s+)?(?:heavy\s+)?(?:jobs?|work|helpers?)\s+to\s+)?(?:reduce|lower|lighten|ease|cut)\s+(?:the\s+|some\s+of\s+the\s+)?(?:load|strain)\b|\bfree\s+up\s+(?:some\s+)?(?:ram|memory|cpu|gpu)\b/g, ' ⟨reduce-load⟩ '],
  // The test device another project holds: "take the phone", "grab the test tablet", "use the test device".
  [/\b(?:take|grab)\s+(?:over\s+)?(?=(?:the\s+|my\s+)?(?:test\s+)?(?:phone|tablet|device|pixel|ipad|galaxy|headset)\b)|\buse\s+(?=(?:the\s+|my\s+)?test\s+(?:phone|tablet|device|headset)\b)/g, ' ⟨take-device⟩ ']
]

const VERBS: Record<string, OwnerAction> = {
  publish: 'publish', deploy: 'publish', upload: 'publish', ship: 'publish',
  send: 'send', email: 'send', 'e-mail': 'send', mail: 'send',
  post: 'post', tweet: 'post',
  delete: 'delete', remove: 'delete', trash: 'delete', erase: 'delete', wipe: 'delete', purge: 'delete', bin: 'delete',
  install: 'install',
  pay: 'pay', buy: 'pay', purchase: 'pay',
  use: 'use-paid-model', // a key, the real mouse or a model: decided by what follows
  restart: 'restart',
  stream: 'stream',
  move: 'move-provider', switch: 'move-provider',
  download: 'download'
}
const TOKEN = /⟨([a-z-]+)⟩/
// Put in front of the rest of a "use the <name> app" clause, so targetOf knows a name follows.
const NAMED_MARK = '⟨named⟩'

// Words that only fill out a target: they don't name it ("publish the playground" is this job's playground).
const FILLER = new Set(
  ('the a an my our your this that these those its their it them his her new latest current final finished whole entire ' +
    'please now right away straight today again too also as well for me thanks thank you just one ' +
    'playground playgrounds game games site website web page pages app apps item items asset assets model models project ' +
    'projects folder folders file files thing things work result results build builds version versions copy copies ' +
    'library evani evani.app cloud key keys token tokens api secret password credentials stuff').split(' ')
)
const PRONOUN = /^(?:it|this|that|them|these|those|this one|that one|the result|the results|the work|the build|what you made|what you built|everything you made)\b/
const DESTINATION = /\s(?:to|on|onto|into|in|at|via|using|with|from|for|through)\s/

const wordsOf = (s: string): string[] => norm(s).replace(/[^a-z0-9@._+-]+/g, ' ').split(' ').map((w) => w.replace(/^[._-]+|[._-]+$/g, '')).filter((w) => w.length > 1 && !FILLER.has(w))

function targetOf(action: OwnerAction, rest: string): GrantTarget | 'doubt' | null {
  const r = rest.replace(/\b(?:now|please|right now|straight away|today|for me|thanks|thank you|again)\b/g, ' ').replace(/\s+/g, ' ').trim()
  if (/\bor\b/.test(r)) return 'doubt'
  if (action === 'send' || action === 'move-provider') {
    const to = /(?:^|\s)to\s+(.+)$/.exec(` ${r}`)
    if (!to) return action === 'send' ? { kind: 'this-job' } : null
    const words = wordsOf(to[1])
    return words.length ? { kind: 'named', text: to[1].trim(), words } : action === 'send' ? { kind: 'this-job' } : null
  }
  if (action === 'use-key') {
    const k = /^(.*?)\b(?:api\s+)?(?:key|keys|token|tokens|password|secret|credentials)\b/.exec(r)
    const words = wordsOf(k ? k[1] : r)
    return words.length ? { kind: 'named', text: (k ? k[1] : r).trim(), words } : null
  }
  if (action === 'use-paid-model') {
    const object = r.split(/\s(?:on|for|with|to|in|via)\s/)[0]
    const words = wordsOf(object)
    return words.length ? { kind: 'named', text: object.trim(), words } : null
  }
  if (action === 'real-input' || action === 'pause-quit' || action === 'phone-approval' || action === 'reduce-load') return { kind: 'this-job' }
  if (action === 'desktop-app') {
    // "⟨named⟩ settings app …": that app by its name; no mark ("use computer use …"): any app this job needs.
    if (!r.startsWith(NAMED_MARK)) return { kind: 'this-job' }
    const m = /^(.+?)\s+app\b/.exec(r.slice(NAMED_MARK.length).trim())
    const words = m ? m[1].split(/\s+/).filter((w) => w.length > 1 && !/^(?:the|my|this|that|an?)$/.test(w)) : []
    return m && words.length ? { kind: 'named', text: m[1], words } : null
  }
  if (action === 'show-tab') {
    // The tab's own name ("Website", "Mail" are names here, not filler); "the tab" alone names none.
    const m = /^(?:the\s+|my\s+)?(.+?)\s+tab\b/.exec(r)
    const words = m ? m[1].split(/\s+/).filter((w) => w.length > 0 && !/^(?:the|my|hidden|optional)$/.test(w)) : []
    return m && words.length ? { kind: 'named', text: m[1], words } : null
  }
  if (action === 'allow-site') {
    // One site, by its address ("www." left off, so it names the site whichever way the card writes it).
    const hosts = [...new Set([...r.matchAll(/(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z0-9-]+)(?::\d+)?/g)].map((x) => x[1].replace(/^www\./, '')))]
    return hosts.length === 1 ? { kind: 'named', text: hosts[0], words: [hosts[0]] } : hosts.length ? 'doubt' : null
  }
  if (action === 'take-device') {
    // "the phone", "the test tablet", "the Pixel": the device's kind or name ("test" and "device" alone name none).
    const words = wordsOf(` ${r} `.split(/\s(?:from|off|away|now|for)\s/)[0]).filter((w) => !/^(?:test|device|over)$/.test(w))
    return words.length ? { kind: 'named', text: r, words } : { kind: 'this-job' }
  }
  if (!r || PRONOUN.test(r)) return { kind: 'this-job' }
  const object = ` ${r} `.split(DESTINATION)[0].trim()
  const words = wordsOf(object)
  if (action === 'restart') return !words.length || words.every((w) => /^(?:evani|app|yourself)$/.test(w)) ? { kind: 'this-job' } : { kind: 'named', text: object, words }
  return words.length ? { kind: 'named', text: object, words } : { kind: 'this-job' }
}

// A clause with no action word that names another thing for the action before it ("…, the meadow", "… and the docs").
function secondTarget(clause: string): boolean {
  if (!wordsOf(clause).length) return false
  if (/^(?:the|a|an|my|our|your|this|that|these|those|both|all|its|their)\b/.test(clause)) return true
  return wordsOf(clause).length <= 2 && !/^(?:it|i|we|you|they|he|she|that's|it's|this is|looks?|thanks|great|perfect|nice|good|cool|ok|okay|well done|lovely)\b/.test(clause)
}

function amountOf(sentence: string): { credits: number } | 'doubt' | undefined {
  if (/[$£€]\s*\d|\d\s*(?:dollars?|usd|pounds?|gbp|euros?|eur)\b/.test(sentence)) return 'doubt'
  const m = /(\d+(?:\.\d+)?)\s*credits?\b/.exec(sentence)
  return m ? { credits: Number(m[1]) } : undefined
}

/**
 * The approvals in one owner message (an empty list when there are none, or any doubt). `firstPrompt`: the message
 * that started its job; permission given there holds for the whole job (the owner, 2026-10-28: "unless within the
 * initial prompt the user already expressively gave the permission").
 */
export function readOwnerGrants(text: string, o: { firstPrompt?: boolean } = {}): ReadGrant[] {
  const out: ReadGrant[] = []
  for (const raw of sentencesOf(text)) {
    if (raw.length > 300) continue // a pasted paragraph, not an instruction
    if (/\?\s*$/.test(raw)) continue // a question
    if (QUOTE_MARKS.test(raw)) continue // quoted text
    let s = norm(raw).replace(/[.!;:]+$/, '')
    const phone = ownerAskedForPhone(raw)
    s = s.replace(SEQUENCING, ' ').replace(PURPOSE, ' ')
    if (NEGATION.test(s) || CONDITION.test(s) || QUESTION_START.test(s) || HEDGE.test(s) || REPORTED.test(s) || SAFETY_NET.test(s)) continue
    const amount = amountOf(s)
    for (const [re, token] of PHRASES) s = s.replace(re, token)
    const found: ReadGrant[] = []
    let doubled = false
    let last: ReadGrant | null = null
    for (const clause of s.split(/\s*(?:,|\band then\b|\bthen\b|\band also\b|\band\b|&|\bplus\b)\s*/).map((c) => c.trim()).filter(Boolean)) {
      const tok = TOKEN.exec(clause)
      let action: OwnerAction | undefined
      let lead = ''
      let rest = ''
      if (tok) {
        const named = tok[1] === 'desktop-named'
        action = (named ? 'desktop-app' : tok[1]) as OwnerAction
        lead = clause.slice(0, tok.index).trim()
        rest = `${named ? `${NAMED_MARK} ` : ''}${clause.slice(tok.index + tok[0].length).trim()}`
      } else {
        const m = /\b(publish|deploy|upload|ship|send|email|e-mail|mail|post|tweet|delete|remove|trash|erase|wipe|purge|bin|install|pay|buy|purchase|use|restart|stream|move|switch|download)\b/.exec(clause)
        if (m) {
          action = VERBS[m[1]]
          lead = clause.slice(0, m.index).trim()
          rest = clause.slice(m.index + m[0].length).trim()
        }
      }
      if (!action) {
        // A clause with no action word after one that had one, naming a thing: a second target for the same action
        // ("publish the castle and the meadow"), so that action is in doubt. ("publish it, it looks great" is not.)
        if (last && secondTarget(clause)) doubled = true
        continue
      }
      if (!LEAD.test(lead)) {
        last = null
        continue
      }
      if (action === 'use-paid-model' && !tok) {
        if (/\b(?:key|keys|token|tokens|password|secret|credentials)\b/.test(rest)) action = 'use-key'
      }
      if (phone && (action === 'send' || action === 'publish' || action === 'post')) action = 'phone-approval'
      const target = targetOf(action, rest)
      if (!target || target === 'doubt') {
        last = null
        continue
      }
      const g: ReadGrant = { action, target, uses: o.firstPrompt || JOB_WIDE.has(action) ? 'job' : 'once', words: raw.slice(0, 300) }
      if (MONEY.has(action)) {
        if (amount === 'doubt') continue
        if (amount) g.amount = amount
      }
      found.push(g)
      last = g
      // "use computer use … with the mouse": the real mouse too, for the drags desktop control asks about one by one.
      if (action === 'desktop-app' && /\b(?:with|using|use)\s+(?:my\s+|the\s+)?(?:real\s+)?(?:mouse|cursor)\b/.test(rest)) found.push({ action: 'real-input', target: { kind: 'this-job' }, uses: 'job', words: g.words })
    }
    if (doubled) continue
    // One action with two different targets in one sentence: no grant for that action.
    const byAction = new Map<OwnerAction, ReadGrant[]>()
    for (const g of found) byAction.set(g.action, [...(byAction.get(g.action) ?? []), g])
    for (const [, gs] of byAction) {
      const keys = new Set(gs.map((g) => (g.target.kind === 'this-job' ? 'this-job' : g.target.words.join(' '))))
      if (keys.size === 1) out.push(gs[0])
    }
  }
  return out
}

// ---- Wait or stop: a newer message takes back what an earlier one approved ----

// A sentence that starts by holding everything back ("wait", "stop", "hold on", "not yet", "cancel that"), or says not
// to do an action ("don't publish yet", "do not deploy it", "hold off on publishing").
const HOLD_START = /^(?:(?:no|nope|ok|okay|oh|actually|sorry|hang on|hmm|um|erm)[\s,]+)*(?:wait|stop|halt|hold on|hold off|hold it|hold up|hold that|pause(?!\s+(?:all\s+|everything\s+|it all\s+|all work\s+|the work\s+)?(?:and|&|then)\s+quit|\s+(?:some\s+|the\s+|a\s+few\s+)?(?:heavy\s+)?(?:jobs?|work|helpers?)\s+to\s+(?:reduce|lower|lighten|ease|cut)\b)|cancel|abort|never ?mind|not yet|not now|scrap that|belay that|don't|dont|do not)\b/
const HOLD_ACTION = /\b(?:don't|dont|do not|not yet|hold off(?: on)?|cancel|stop|wait (?:before|with|on))\s+(?:\w+\s+){0,2}?(publish\w*|deploy\w*|upload\w*|ship\w*|send\w*|email\w*|post\w*|tweet\w*|delet\w*|remov\w*|trash\w*|eras\w*|wip\w*|install\w*|pay\w*|buy\w*|purchas\w*|restart\w*|updat\w*|stream\w*|go(?:ing)? live|push\w* it live|put\w* it live)\b/
const HOLD_VERB: Array<[RegExp, OwnerAction]> = [
  [/^(?:publish|deploy|upload|ship|go(?:ing)? live|push|put)/, 'publish'],
  [/^(?:send|email)/, 'send'],
  [/^(?:post|tweet)/, 'post'],
  [/^(?:delet|remov|trash|eras|wip)/, 'delete'],
  [/^install/, 'install'],
  [/^(?:pay|buy|purchas)/, 'pay'],
  [/^(?:restart|updat)/, 'restart'],
  [/^stream/, 'stream']
]
export interface ReadHold {
  actions: OwnerAction[] | null // null: everything the owner approved earlier
  words: string
}
/**
 * The owner taking back an earlier approval: "wait", "stop", "hold on", "not yet", "don't publish yet". Null when the
 * message holds nothing back. When it names actions only those are held ("don't publish yet" keeps a key's approval);
 * a bare "wait" or "stop" holds everything. Any doubt holds (the card then shows again, never the other way round).
 */
export function readOwnerHold(text: string): ReadHold | null {
  const actions = new Set<OwnerAction>()
  let all = false
  let words = ''
  for (const raw of sentencesOf(text)) {
    if (raw.length > 300 || QUOTE_MARKS.test(raw)) continue
    const s = norm(raw).replace(/[.!;:?]+$/, '')
    if (REPORTED.test(s)) continue
    const named = HOLD_ACTION.exec(s)
    if (named) {
      const verb = named[1]
      const a = HOLD_VERB.find(([re]) => re.test(verb))?.[1]
      if (a) actions.add(a)
      else all = true
      words ||= raw.slice(0, 160)
      continue
    }
    if (HOLD_START.test(s)) {
      all = true
      words ||= raw.slice(0, 160)
    }
  }
  if (!all && !actions.size) return null
  return { actions: all ? null : [...actions], words }
}

// ---- A yes on a card: the card's own question, as the instruction the owner said yes to ----

const ASKING = /^(?:(?:should|shall|can|could|may) (?:i|we)|do you want me to|would you like me to|are you happy for me to|happy for me to|is it ok(?:ay)? (?:if i|to)|ok(?:ay)? (?:if i|to)|ready to|want me to|go ahead and)\s+/
/**
 * The question a card asked, read as the instruction a bare "Yes" on it gives ("Should I publish the castle to the
 * library?" → "publish the castle to the library"), or '' when it isn't one plain ask for one thing. Its last sentence
 * only; anything else in it (a negation, a condition, quotes, two targets) still gives no grant.
 */
export function questionAsInstruction(question: string): string {
  const last = sentencesOf(question).at(-1) ?? ''
  if (!/\?\s*$/.test(last)) return ''
  const q = norm(last).replace(/\?+\s*$/, '')
  const m = ASKING.exec(q)
  return m ? q.slice(m[0].length) : ''
}

// ---- A card's own Comment box: an approval word is that card's Allow ----

const APPROVAL = /^(?:yes|yep|yeah|ok|okay|allow|allowed|approve|approved|go ahead|do it|sure|go for it)(?:[\s,]+(?:please|it|this|that|go ahead|do it|allow it|approve it|thanks|thank you|now|yes|ok|okay))*$/
/** "allow", "yes", "ok", "approve" (and their plain variants, "yes please", "ok go ahead"), the whole comment and nothing else. */
export function isApprovalWord(text: string): boolean {
  const t = norm(ownerWordsOf(text)).replace(/[.!]+$/, '').trim()
  return t.length > 0 && t.length <= 40 && APPROVAL.test(t)
}

// The one plain Yes among a card's choices ("Allow", "Approve", "Publish", "Restart now" …), or null when there is none
// or more than one (an approval word in the card's Comment box then answers nothing: it goes as a comment, as today).
const YES_CHOICE = /^(?:allow|approve|publish|yes|ok|okay|go ahead|restart|use it|use|send|confirm|accept|continue|start|run|do it|install|pay|spend|delete for good|move to trash)\b/
const NO_CHOICE = /\b(?:no|not|don't|dont|never|deny|decline|reject|cancel|later|skip|stop|wait|keep|leave)\b/
export function affirmativeOption(options: readonly string[]): number | null {
  const hits = options.map((o, i) => [norm(String(o ?? '')), i] as const).filter(([o]) => YES_CHOICE.test(o) && !NO_CHOICE.test(o))
  return hits.length === 1 ? hits[0][1] : null
}

// ---- What a step claims: the action and target the owner's word must name ----

export interface StepClaim {
  action: OwnerAction
  target: string // the step's own target in words ('' for a step on this job's own item, like Restart & update)
  credits?: number
}

/** The words of a step's target, for matching ("C:/x/evani/meadow-castle" → meadow, castle). */
export const targetWords = (s: string): string[] => {
  const plain = String(s ?? '').replace(/[\\/]+/g, ' ')
  // Both as written ("OpenAI") and with joined words parted ("meadowCastle" → meadow, castle).
  return [...new Set([...wordsOf(plain), ...wordsOf(plain.replace(/([a-z])([A-Z])/g, '$1 $2'))])]
}

/** Whether the grant's target covers the step's: this job's own item, or every word the owner named in the step's own. */
export function targetCovers(g: GrantTarget, claimTarget: string, claimAction: OwnerAction): boolean {
  if (g.kind === 'this-job') return true
  if (!g.words.length) return false
  // A step on this job's own item (Restart & update, Pause all and quit, a claude.ai page) has no name to match.
  if (!claimTarget) return false
  // A tab's or a site's name is matched as written: "Website", "Mail" or "evani.app" name it here, they aren't filler.
  const raw = claimAction === 'show-tab' || claimAction === 'allow-site'
  const listed = raw ? norm(claimTarget).split(/[^a-z0-9@._+-]+/).map((w) => w.replace(/^[._-]+|[._-]+$/g, '')).filter((w) => w.length > 0) : targetWords(claimTarget)
  const have = new Set(listed)
  for (const w of listed) for (const part of w.split(/[@._+-]/)) if (part.length > 1) have.add(part)
  return g.words.every((w) => have.has(w) || w.split(/[@._+-]/).filter((p) => p.length > 1).every((p) => have.has(p)))
}

// ---- The words ----

export const hhmm = (at: number): string => {
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
const ACTION_WORDS: Record<OwnerAction, string> = {
  publish: 'publish', send: 'send', post: 'post', delete: 'delete', install: 'install', pay: 'pay', 'use-paid-model': 'use the paid model',
  'use-key': 'use the key', restart: 'restart and update', 'pause-quit': 'pause all and quit', 'real-input': 'use your mouse and keyboard',
  'move-provider': 'move the project', 'phone-approval': 'send it to your phone', stream: 'go live', download: 'download',
  'show-tab': 'show the tab', 'allow-site': 'let helpers use the site', 'reduce-load': 'pause jobs to reduce the load', 'take-device': 'take the test device',
  'desktop-app': 'use apps on your computer'
}
export const actionWords = (a: OwnerAction): string => ACTION_WORDS[a]
/** What a step's result and its card say when the owner's message approved it. */
export const APPROVED_BY_MESSAGE = (at: number): string => `Approved by your message at ${hhmm(at)}.`
/** The timeline line when a message is recorded as an approval. */
export const GRANT_RECORDED = (g: Pick<ReadGrant, 'action' | 'target' | 'uses' | 'words'>, at: number): string =>
  `Your message at ${hhmm(at)} (“${g.words.slice(0, 160)}”) is your approval to ${actionWords(g.action)} ${g.target.kind === 'this-job' ? 'this job’s own item' : `“${g.target.text.slice(0, 80)}”`}, ${g.uses === 'job' ? 'for this job' : 'once'}.`
/** The timeline line when a step went ahead on it: what, and the owner's own words it went ahead on. */
export const GRANT_USED = (action: OwnerAction, tool: string, at: number, words = ''): string =>
  `${actionWords(action)[0].toUpperCase()}${actionWords(action).slice(1)} (${tool}) went ahead with no card: approved by your message${words ? ` “${words.slice(0, 120)}”` : ''} at ${hhmm(at)}.`
/** The timeline line when a newer message took an approval back. */
export const GRANT_HELD = (g: Pick<ReadGrant, 'action' | 'words'>, holdWords: string, at: number): string =>
  `Your message at ${hhmm(at)} (“${holdWords.slice(0, 120)}”) took back your earlier approval to ${actionWords(g.action)} (“${g.words.slice(0, 120)}”): that step asks you again.`
