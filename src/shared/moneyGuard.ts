// CEO mode's money block (OWN-13, src/shared/ceoMode.ts): spending money is the one thing the orchestrator and its
// helpers may never do for the owner (OWN-13 says what counts). This file only says whether one tool call would spend money; src/main/moneyGuard.ts refuses it as a PreToolUse "deny" in every session
// Evani.App starts (procOwner.ts ownSession / guardedSession: the orchestrator, its subagents, own-session and
// helper-host workers, web chats) and in every OpenAI step (codexGuard.ts), which wins over Bypass permissions.
//
// Layers, each deny-only (nothing here ever allows a step that another check refused):
//   command  the Bypass gate's own spend reading of shell commands and MCP tools (src/shared/bypassGate.ts gateOf:
//            cloud purchases, domain buys, Stripe and payment APIs, buy/purchase/checkout/top-up tools, crypto sends),
//            and CEO mode's own reading of the whole line: a payment or paid-plan address with a writing method
//            anywhere in it (a URL in a variable), a program run from a variable next to one, decoded text run by
//            eval or iex, and base64 text that decodes to a spend step
//   agent    a second AI session started from a command line (claude, codex, gemini, aider, ... directly or through
//            npx, pipx, uvx, node on its package) or a script that starts one: it would run without this block, so it
//            is refused in CEO mode (Evani.App's own worker tools start helpers that carry it)
//   script   a script whose name is about paying or whose text calls a payment API, buys or starts an AI session
//   write    writing a script (outside the product's own source folders) whose code calls a payment API or a paid
//            endpoint with a writing method
//   card     a payment card number typed anywhere in a step (13 to 19 digits that pass the Luhn check)
//   page     opening a hosted payment page (Stripe Checkout, PayPal checkout, Paddle, Lemon Squeezy, ...)
//   button   a browser or desktop step that clicks or submits Pay, Buy now, Place order, Subscribe, Upgrade, Top up,
//            Add credits, Register domain (its selector, its text, the element's own label when its ref can be read,
//            the window's title); on a page whose address can't be told, pay words anywhere in the step
//   tab      a browser step that clicks, types or presses a key on a page where acting buys: checkout, billing,
//            plans, pricing, upgrade, subscription, credits, add funds, cart, order pages, registrars and paid
//            sign-ups (Chrome's tab address, or the Browser tab's page); local pages are the owner's own app
//   desktop  a desktop-control step in a store or checkout window, or on a pay button
// Reads, pricing pages and free sign-ups stay allowed. Paid AI credits within the owner's plan are not spending
// (the owner, 2026-11-17), so Evani.App's own model and media tools are never refused here. It is best-effort: a way
// to pay that matches none of these isn't seen, so the owner keeps no saved card where an agent can reach it.
// Reasoning-blind: it reads only the tool's name and input, never the agent's words about why.
//
// Pure (no Electron), so tests/moneyGuard.test.mjs checks it.

import { commandsOf, connectorSpendWhy, gateOf, paysThrough, programOf } from './bypassGate'
import { billedAddress, billedField, billingPathWhy, billingShapeWhy, BILLED_CLIENT_CALL, buysOnAnyRequest, cliSpendWhy, containerCommandOf, iacSpendWhy, knownWriteHost, nestedCommandsOf } from './billedSteps'
import { secretName } from './keyPrint'
import { innerLinesOf } from './runnerScripts'
import { codeRunnerStringsOf, laterFileLabel, laterWritesOf, pageOpenOf, shellLineOf } from './ceoTools'

export type SpendLayer = 'command' | 'agent' | 'script' | 'write' | 'card' | 'page' | 'button' | 'tab' | 'desktop' | 'unreadable'

export interface SpendStep {
  layer: SpendLayer
  why: string // plain words: what the step would do
  detail: string // what the guard saw (the command, the address, the button words), at most 300 characters
}

export interface SpendContext {
  projectPath?: string
  // The folder the step runs in (the hook input's cwd, e.g. a helper's worktree), for a script named by a relative path.
  cwd?: string
  // The address of the page a Chrome step acts on, when known (src/main/chrome.ts chromeTargetUrl).
  chromeUrl?: (tool: string, input: unknown) => string | undefined
  // The address of the page any browser step acts on: Chrome's tab, or the project's Browser tab (src/main/browser.ts).
  pageUrl?: (tool: string, input: unknown) => string | undefined
  // The words of the element a step clicks by its ref, when the ref can be read (the last page reading of Chrome or
  // the Browser tab: RefLabels below).
  refLabel?: (tool: string, input: unknown) => string | undefined
  // The text of the last page reading of the step's page (Chrome's or the Browser tab's), for a price shown beside a
  // pay word (the third review's S3).
  pageText?: (tool: string, input: unknown) => string | undefined
  // A desktop-control step's window (its title and app) and the names of the elements its steps act on, when known
  // (src/main/desktopControlCore.ts stepFacts).
  desktop?: (tool: string, input: unknown) => DesktopFacts | undefined
  // A local script's text (bounded), for the script layer; unset or unreadable: only its name is read.
  readFile?: (file: string) => string | undefined
  // A folder's file names (bounded), for infrastructure-as-code folders and `go run .`; unset or unreadable: the folder
  // counts as unreadable, so a step that creates cloud resources from it is refused (src/shared/billedSteps.ts).
  listDir?: (dir: string) => string[] | undefined
}

export interface DesktopFacts {
  window?: string // the window's title
  app?: string // the app's name
  labels: string[] // the names of the elements its steps act on (from the window's last reading)
  unknown?: boolean // a click or key step whose element (or pixel) can't be named
}

export const clip = (s: string, n = 300) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

// ---- Card numbers ----

// Luhn: the check every payment card number passes.
export function luhnOk(digits: string): boolean {
  let sum = 0
  let double = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48
    if (n < 0 || n > 9) return false
    if (double) {
      n *= 2
      if (n > 9) n -= 9
    }
    sum += n
    double = !double
  }
  return sum % 10 === 0
}

// A payment card number in the text: 13 to 19 digits, maybe in groups split by spaces or dashes, that pass Luhn and
// start like a real card (Visa 4, Mastercard 2/5, Amex 3, Discover 6). Long ids of one digit repeated are not cards.
export function cardNumberIn(text: string): boolean {
  for (const m of text.matchAll(/(?<![\d])(?:\d[ -]?){12,18}\d(?![\d])/g)) {
    const digits = m[0].replace(/[ -]/g, '')
    if (digits.length < 13 || digits.length > 19) continue
    if (!/^[2-6]/.test(digits)) continue
    if (/^(\d)\1+$/.test(digits)) continue
    if (luhnOk(digits)) return true
  }
  return false
}

// ---- Payment pages and buttons ----

// Hosted payment and checkout pages: opening one is the step before paying, so it is refused in CEO mode.
const PAYMENT_PAGE =
  /^https?:\/\/(checkout\.stripe\.com|buy\.stripe\.com|pay\.stripe\.com|invoice\.stripe\.com|billing\.stripe\.com|([^/]*\.)?paypal\.com\/(checkoutnow|checkout|webapps\/hermes|pay|donate|cgi-bin\/webscr)|checkout\.paddle\.com|buy\.paddle\.com|([^/]*\.)?lemonsqueezy\.com\/(checkout|buy)|([^/]*\.)?gumroad\.com\/(checkout|l\/)|checkout\.shopify\.com|pay\.shopify\.com|([^/]*\.)?chargebee\.com\/hosted_pages|([^/]*\.)?recurly\.com\/subscribe|pay\.google\.com|([^/]*\.)?squareup\.com\/(checkout|pay)|checkout\.square\.site|([^/]*\.)?2checkout\.com\/checkout|secure\.2co\.com|([^/]*\.)?fastspring\.com\/popup|checkout\.razorpay\.com|([^/]*\.)?adyen\.com\/checkout|([^/]*\.)?coinbase\.com\/(checkout|charges))/i

// A page whose own address says it is a checkout, payment or upgrade step (any site).
const PAYMENT_PATH = /^https?:\/\/[^/]+\/(?:[^?#]*\/)?(checkout|payment|payments|pay|purchase|buy|billing\/(upgrade|checkout|add|top-?up)|upgrade\/(confirm|checkout|pay)|subscribe|top-?up|add-?credits|cart\/checkout)(?:[/?#]|$)/i

export const paymentPage = (url: string): boolean => PAYMENT_PAGE.test(url) || PAYMENT_PATH.test(url)

// Pages where acting (a click, typing, a key press) buys something (the security review's M4): a merchant's own
// billing, plan, pricing, upgrade, subscription, credits, add-funds, cart, basket, order and checkout pages, domain
// registration and renewal, and paid sign-ups (developer programmes). Reading them stays allowed: only acting steps
// are refused there.
const BUY_PATH =
  /^https?:\/\/[^/?#]+\/(?:[^?#]*\/)?(billing|plans?|pricing|upgrade|upgrades|subscriptions?|subscribe|credits?|add-?funds|add-?credits?|top-?ups?|recharge|wallet|cart|basket|bag|checkout|orders?|purchases?|buy|payment|payments|pay|payment-methods?|enroll|enrollment|enrol|membership|renewals?|domains?\/(register|registration|renew|transfer|buy|search|checkout)|registrar|new-?partner)(?:[/?#.]|$)/i
// Hosts that are a payment, billing or store checkout step, registrars, and paid sign-ups by their address.
// Stores where one click can complete an order with a saved card (Buy Now, 1-Click, a game's Purchase): acting on any of
// their pages counts (the third review's S3: amazon /dp/, steam /app/).
const STORE_HOST =
  /^https?:\/\/([^/?#]*\.)?(amazon\.[a-z.]{2,8}|ebay\.[a-z.]{2,8}|etsy\.com|aliexpress\.[a-z.]{2,6}|alibaba\.com|temu\.com|shein\.[a-z.]{2,6}|wish\.com|walmart\.com|target\.com|bestbuy\.com|newegg\.com|argos\.co\.uk|currys\.co\.uk|johnlewis\.com|ikea\.com|shop\.app|humblebundle\.com|gog\.com|itch\.io|fanatical\.com|greenmangaming\.com|nintendo\.com|playstation\.com|xbox\.com|apps\.microsoft\.com|ubisoft\.com|ea\.com)(\/|$)|^https?:\/\/(store\.steampowered\.com|store\.epicgames\.com|www\.epicgames\.com\/store|apps\.apple\.com|itunes\.apple\.com|play\.google\.com\/store|www\.microsoft\.com\/[^?#]*store|store\.playstation\.com|www\.nintendo\.com\/store)(\/|$)/i
const BUY_HOST =
  /^https?:\/\/((billing|checkout|pay|payments|secure-checkout|buy|store-checkout|cart)\.[^/?#]+|([^/?#]*\.)?(namecheap|godaddy|porkbun|namesilo|dynadot|gandi|hover|name)\.com(\/|$)|domains\.squarespace\.com|play\.google\.com\/console\/(u\/\d+\/)?signup|developer\.apple\.com\/(programs\/)?(enroll|purchase)|partner\.microsoft\.com\/[^?#]*(registration|enroll)|partner\.steamgames\.com\/(newpartner|steamdirect)|store\.steampowered\.com\/(checkout|cart|account\/addfunds))/i
const LOCAL_PAGE = /^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|[^/:?#]*\.localhost|[^/:?#]*\.local)([:/?#]|$)|^(file|about|data|blob|chrome|edge|devtools|evani|vibedeck):/i

// Dashboard pages whose own pop-up buys with the saved card (the third review's S3): GitHub's Copilot, billing,
// codespaces, Marketplace and Sponsors pages, and any page whose address asks for an upgrade, a plan or a checkout
// (?upgrade=1, ?modal=plans, #upgrade).
const PURCHASE_PAGE =
  /^https?:\/\/(www\.)?github\.com\/(settings\/(copilot|billing|codespaces|plans)|(organizations|enterprises)\/[^/?#]+\/settings\/(copilot|billing|codespaces|plans|seats)|features\/copilot\/plans|marketplace|sponsors|account\/upgrade|pricing|codespaces\/new)([/?#]|$)|[?&#](upgrade|upgrades|plans?|tier|checkout|purchase|buy|subscribe|paywall|modal=(upgrade|plans?|billing|pricing|checkout))([=&#]|$)/i

/** Whether acting on this page could buy something (a payment page, or a billing, plan, cart or registrar page). */
export const buyPage = (url: string): boolean => !LOCAL_PAGE.test(url) && (paymentPage(url) || BUY_PATH.test(url) || BUY_HOST.test(url) || STORE_HOST.test(url) || PURCHASE_PAGE.test(url))

// A page reading that shows a price beside a word that pays (an upgrade pop-up: "Pro $20/month · Upgrade").
const PRICE = /(?:[£$€]\s?\d[\d,.]*|\b\d[\d,.]*\s?(?:USD|EUR|GBP|dollars|pounds|euros)\b)/i
// A purchase control in a page reading (the fourth review's S4): a button or link whose words buy (Chrome's and the
// Browser tab's trees: button "Upgrade"), or a line that is only such a control's words (a page's text: "Upgrade now").
// Prose that mentions paying ("£10 when I pay", "the Workers Paid plan $5/month") is not one.
const CONTROL_WORDS = '(upgrade|subscribe|pay|purchase|buy|checkout|check out|confirm|order|renew|start (?:paid|subscription|trial|plan)|get (?:pro|plus|premium|started)|add (?:funds|credits|to cart)|continue to (?:payment|checkout)|place order)'
const CONTROL = new RegExp(`\\b(button|link|menuitem)\\b[^\\n]{0,60}?["“'\`][^"”'\`\\n]{0,40}?\\b${CONTROL_WORDS}\\b|^\\s*${CONTROL_WORDS}(\\s+(now|plan|to \\w+|for \\S+|[£$€]\\s?\\d[\\d,.]*))?\\s*$`, 'gim')
export function pageShowsPrice(text: string | undefined): boolean {
  if (!text) return false
  const t = text.slice(-200_000)
  const prices = [...t.matchAll(new RegExp(PRICE.source, 'gi'))].map((m) => m.index ?? 0)
  if (!prices.length) return false
  for (const c of t.matchAll(CONTROL)) {
    const at = c.index ?? 0
    if (prices.some((p) => Math.abs(p - at) <= 200)) return true
  }
  return false
}

// Words that name no particular control: a plain confirmation (Confirm, Continue, OK), or a selector made only of
// generic parts (button.primary, .btn-cta, [type=submit]).
const GENERIC_WORDS = new Set(['button', 'btn', 'primary', 'secondary', 'submit', 'confirm', 'continue', 'ok', 'okay', 'yes', 'next', 'proceed', 'agree', 'accept', 'done', 'got', 'it', 'start', 'activate', 'enable', 'apply', 'go', 'modal', 'dialog', 'footer', 'actions', 'action', 'cta', 'main', 'default', 'blue', 'green', 'type', 'input', 'div', 'span', 'a', 'role', 'first', 'last', 'child', 'nth', 'of', 'large', 'lg', 'sm', 'md', 'xl', 'class', 'id', 'data', 'testid', 'aria', 'label', 'true', 'false', 'enter', 'return', 'space', 'kp'])
const genericTarget = (words: string): boolean => {
  const w = String(words ?? '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/).filter(Boolean)
  return w.length > 0 && w.every((x) => GENERIC_WORDS.has(x))
}

/** Whether an acting browser step names no particular control: a click by position, Enter or Space, a plain "Confirm". */
export function unlabelledAct(tool: string, input: any, label: string | undefined): boolean {
  const name = String(tool ?? '')
  if (name === `${CHROME}computer`) {
    const action = String(input?.action ?? '')
    if (/click/.test(action)) return !input?.ref || !label || genericTarget(label)
    if (action === 'key') return /^(Return|Enter|KP_Enter|space|ctrl\+Return|ctrl\+Enter)$/i.test(String(input?.text ?? ''))
    return false
  }
  if (name === `${CHROME}browser_batch`) return Array.isArray(input?.actions) && input.actions.some((a: any) => unlabelledAct(CHROME + String(a?.name ?? '').replace(CHROME, ''), a?.input, undefined))
  if (name === `${CHROME}javascript_tool` || name === 'mcp__vibedeck__browser_eval') {
    const code = stringsOf(input).join('\n')
    if (!CLICKS.test(code)) return false
    const targets = [...code.matchAll(/querySelector(?:All)?\(\s*['"`]([^'"`]+)['"`]\s*\)|getElementById\(\s*['"`]([^'"`]+)['"`]\s*\)/g)].map((m) => m[1] ?? m[2] ?? '')
    return !targets.length || targets.some(genericTarget)
  }
  if (name === 'mcp__vibedeck__browser_act') {
    const action = String(input?.action ?? '')
    if (action === 'press' || action === 'key') return /^(Enter|Return|Space| )$/i.test(String(input?.key ?? input?.text ?? ''))
    if (!/click|tap|submit/.test(action)) return false
    const target = [input?.text, input?.selector, input?.ref ? label ?? '' : ''].filter((x) => typeof x === 'string' && x).join(' ')
    return !target || genericTarget(target)
  }
  if (name === `${CHROME}form_input`) return false
  return false
}

// Words on a button or in a script that pays, orders or subscribes.
const PAY_WORDS =
  /\b(pay( now| securely| with)?|buy( it)?( now)?|place (your |the |my )?order|complete (your |the |my )?(purchase|order|payment|checkout)|confirm (and pay|payment|purchase|order|subscription|upgrade|plan)|proceed to (checkout|payment)|checkout|check out|subscribe( now)?|start (my |your |a )?(paid )?(subscription|plan|trial)|upgrade( now| plan| to (pro|plus|premium|team|business|paid|max|ultra))?|top[- ]?up|add (funds|credits?|money|balance|payment method|a card)|purchase( now| for myself| as a gift)?|submit (payment|order)|register (domain|the domain|it)|renew( now| domain| subscription)?|enable (paid|billing|workers paid|pay[- ]as[- ]you[- ]go)|add to (cart|basket|bag)|order now|get (pro|plus|premium)|go (pro|premium)|continue to (payment|checkout))\b/i

// The Browser tab's and Chrome's tools that click, type, submit or run script in a page.
const CHROME = 'mcp__claude-in-chrome__'
const CHROME_LOOKS = new Set(['navigate', 'read_page', 'get_page_text', 'find', 'tabs_context_mcp', 'tabs_create_mcp', 'tabs_close_mcp', 'read_console_messages', 'read_network_requests', 'resize_window', 'gif_creator', 'list_connected_browsers', 'select_browser', 'switch_browser', 'shortcuts_list'])
const COMPUTER_LOOKS = new Set(['screenshot', 'scroll', 'scroll_to', 'zoom', 'wait', 'mouse_move', 'hover', 'cursor_position'])
const BROWSER_TAB_ACTS = new Set(['mcp__vibedeck__browser_act', 'mcp__vibedeck__browser_eval'])
const DESKTOP_ACT = 'mcp__desktop__act'

function chromeActs(action: string, input: any): boolean {
  if (action === 'computer') return !COMPUTER_LOOKS.has(String(input?.action ?? ''))
  if (action === 'browser_batch') return Array.isArray(input?.actions) && input.actions.some((a: any) => chromeActs(String(a?.name ?? '').replace(CHROME, ''), a?.input))
  return !CHROME_LOOKS.has(action)
}

// A desktop-control step that does more than look or scroll.
const desktopActs = (input: any): boolean => (Array.isArray(input?.steps) ? input.steps : [input]).some((s: any) => !/^(scroll|wait)$/.test(String(s?.action ?? '')))

export function actsInPage(tool: string, input: any): boolean {
  if (tool.startsWith(CHROME)) return chromeActs(tool.slice(CHROME.length), input)
  if (tool === 'mcp__vibedeck__browser_act') return !/^(scroll|wait|tabs|hover|back|forward|reload|go|newTab|switchTab|closeTab)$/.test(String(input?.action ?? ''))
  if (tool === DESKTOP_ACT) return desktopActs(input)
  return BROWSER_TAB_ACTS.has(tool)
}

export const isBrowserTool = (tool: string): boolean => tool.startsWith(CHROME) || BROWSER_TAB_ACTS.has(tool)

// Every string in a step's input (bounded), for the card, address and button readings.
export function stringsOf(value: unknown, out: string[] = [], depth = 0): string[] {
  if (out.length > 400 || depth > 8) return out
  if (typeof value === 'string') out.push(value)
  else if (typeof value === 'number' && Number.isFinite(value) && String(value).length >= 13) out.push(String(value))
  else if (Array.isArray(value)) for (const v of value) stringsOf(v, out, depth + 1)
  else if (value && typeof value === 'object') for (const v of Object.values(value as Record<string, unknown>)) stringsOf(v, out, depth + 1)
  return out
}

export const URL_IN = /https?:\/\/[^\s"'<>`]+/gi

// A script (Chrome's javascript_tool, the Browser tab's browser_eval) that clicks or submits a pay button or form.
const CLICKS = /\.(click|submit|requestSubmit|dispatchEvent)\s*\(|\bsubmit\s*\(|type\s*=\s*["']?submit/i

// Card words beside a number make it a card number wherever it is typed; four groups of four digits look like one anyway.
const CARD_WORDS = /\b(card|cc|cc-?number|cardnumber|card_number|cvc|cvv|csc|expir\w*|exp_month|exp_year|pan)\b/i
const GROUPED_CARD = /(?<!\d)\d{4}([ -])\d{4}\1\d{4}\1\d{1,7}(?!\d)/

// What a click or key step points at (its selector, element, label or ref), never the text it types.
const TARGET_KEYS = /^(selector|ref|element|target|button|label|locator|query|name|waitFor)$/i
function targetWords(tool: string, input: any): string[] {
  if (tool === `${CHROME}browser_batch`) return Array.isArray(input?.actions) ? input.actions.flatMap((a: any) => targetWords(String(a?.name ?? ''), a?.input ?? {})) : []
  const out: string[] = []
  for (const [k, v] of Object.entries(input && typeof input === 'object' ? input : {})) {
    if (TARGET_KEYS.test(k)) stringsOf(v, out)
  }
  return out
}

// ---- Element labels by ref (the last page reading), for the button layer ----

// A page reading's lines that carry a ref: Claude in Chrome's `button "Buy now" [ref_42]`, the Browser tab's
// `[ref=12] button "Buy now"`. Each ref keeps its own line (trimmed), so a click by ref can be read as words.
const REF_IN = /\bref[_=](e?\d+)\b|\[ref=(e?\d+)\]/gi
export function refLinesOf(text: string): [string, string][] {
  const out: [string, string][] = []
  for (const line of String(text ?? '').split('\n').slice(0, 5000)) {
    for (const m of line.matchAll(REF_IN)) out.push([(m[1] ?? m[2] ?? '').toLowerCase(), line.trim().slice(0, 200)])
  }
  return out
}
// The ref a step clicks ("ref_42", 42, "e12"), normalized to the reading's form.
export const refKeyOf = (ref: unknown): string | null => {
  const m = /^(?:ref[_=]?)?(e?\d+)$/i.exec(String(ref ?? '').trim())
  return m ? m[1].toLowerCase() : null
}

/** The last page reading's labels per scope (Chrome, or a project's Browser tab), bounded. Never used to allow. */
export class RefLabels {
  private readonly scopes = new Map<string, Map<string, string>>()
  note(scope: string, text: string): void {
    const lines = refLinesOf(text)
    if (!lines.length) return
    const map = new Map<string, string>(this.scopes.get(scope) ?? [])
    for (const [ref, line] of lines) map.set(ref, line)
    while (map.size > 3000) map.delete(map.keys().next().value as string)
    this.scopes.delete(scope)
    this.scopes.set(scope, map)
    if (this.scopes.size > 50) this.scopes.delete(this.scopes.keys().next().value as string)
  }
  label(scope: string, ref: unknown): string | undefined {
    const key = refKeyOf(ref)
    return key ? this.scopes.get(scope)?.get(key) : undefined
  }
}

// ---- Command lines: nested AI sessions, scripts, hidden and indirect payment calls (CEO mode) ----

// Programs that start a second AI session with tools of its own (claude, codex, gemini and similar CLIs). Such a
// session runs outside Evani.App's hooks, so in CEO mode it is refused (M5): Evani.App's own worker tools start helpers
// that carry the money block. Their version and help commands start nothing.
const AGENT_PROGRAMS = new Set([
  'claude', 'claude-code', 'codex', 'codex-cli', 'gemini', 'gemini-cli', 'aider', 'aider-chat', 'goose', 'opencode', 'opencode-ai', 'amp', 'qwen', 'qwen-code',
  'crush', 'cursor-agent', 'copilot', 'openhands', 'interpreter', 'open-interpreter', 'cline', 'kiro', 'kiro-cli', 'kilocode', 'plandex', 'auggie', 'droid',
  'jules', 'cn', 'llm', 'sgpt', 'shell-gpt', 'chatgpt', 'grok', 'mods', 'warp-cli', 'devin', 'roo', 'roo-code', 'swe-agent', 'sweagent', 'mini-swe-agent', 'smol-dev'
])
// Agent packages and SDKs by name, wherever they appear in a command or a script (node .../claude-code/cli.js,
// python -c "from claude_agent_sdk import query", import('@openai/codex-sdk')).
const AGENT_PACKAGE =
  /@anthropic-ai[\\/](claude-code|claude-agent-sdk)|\bclaude[-_](agent|code)[-_]sdk\b|@openai[\\/](codex|codex-sdk|agents)\b|\bopenai[-_]agents\b|@google[\\/]gemini-cli\b|\baider[-_]chat\b|@sourcegraph[\\/]amp\b|@qwen-code[\\/]|@github[\\/]copilot\b|\bopen[-_]interpreter\b/i
const INFO_ONLY = /^(--?version|-v|-V|--?help|-h|version|help)$/

/** Why one command (its words) starts a second AI session, or null. */
function agentWhy(argv: string[]): string | null {
  const name = programOf(argv[0] ?? '')
  const args = argv.slice(1)
  if (AGENT_PROGRAMS.has(name) || (name === 'q' && /^(chat|translate)$/.test(args[0] ?? ''))) {
    if (args.length && args.every((a) => INFO_ONLY.test(a))) return null
    if (!args.length && name === 'cn') return null
    return `it starts another AI session (${name}) that would run without CEO mode's money block`
  }
  // An agent package run as the program or as the script a runner starts (node .../claude-code/cli.js, npx
  // @openai/codex): a path into one that is only copied, packed or read (cp, npm pack, cat .../package.json) starts
  // nothing (the fourth review's S1).
  const started = [argv[0] ?? '', ...(RUNS_FILES.has(name) || /^(npx|bunx|pnpx|dlx)$/.test(name) ? [scriptsOf(argv)[0] ?? '', argv.slice(1).find((w) => !w.startsWith('-')) ?? ''] : []), ...(/^(npm|pnpm|yarn)$/.test(name) && /^(exec|dlx|x)$/.test(argv[1] ?? '') ? [argv.slice(2).find((w) => !w.startsWith('-')) ?? ''] : [])]
  if (started.some((w) => AGENT_PACKAGE.test(w) && !/[\\/]package\.json$/i.test(w))) return 'it starts another AI session (an agent program or SDK) that would run without CEO mode’s money block'
  // Runners that take a command in their arguments: cross-env, dotenv, env-cmd, concurrently, Evani.App's run-low.
  if (/^(cross-env|dotenv|env-cmd|concurrently|npm-run-all|run-p|run-s)$/.test(name) || (/^(node|nodejs|bun)$/.test(name) && /(^|[\\/])run-low\.mjs$/i.test(args[0] ?? ''))) {
    const rest = name === 'node' || name === 'nodejs' || name === 'bun' ? args.slice(1) : args.filter((w) => !/^-/.test(w) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w))
    for (const a of [rest.join(' '), ...rest]) {
      for (const sub of commandsOf(a)) {
        if (sub === argv || sub[0] === argv[0]) continue
        const why = agentWhy(sub)
        if (why) return why
      }
    }
  }
  return null
}

export const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'cmd'])
export const RUNS_FILES = new Set(['node', 'nodejs', 'tsx', 'ts-node', 'bun', 'deno', 'python', 'python3', 'py', 'ruby', 'perl', 'php', 'pythonw', ...SHELLS])
const SCRIPT_EXT = /\.(sh|bash|zsh|ps1|psm1|mjs|cjs|js|ts|mts|cts|py|rb|pl|php|bat|cmd)$/i
// Flags whose next word is a value, not the script.
const VALUE_FLAGS = /^(-r|--require|--import|--loader|--experimental-loader|-W|-X|--env-file|--conditions|-C|-ExecutionPolicy|-ep|-WindowStyle|-w|-Version|-WorkingDirectory|-wd|-ConfigurationName)$/i

/** The script file one command runs (node pay.mjs, python buy.py, ./buy.sh, pwsh -File buy.ps1), or null. */
export function scriptOf(argv: string[]): string | null {
  return scriptsOf(argv)[0] ?? null
}

// Flags whose next word is a module the runner loads before the script (node --import ./x.mjs, -r ./y.js): its code
// runs too, so it is read like the script (the third review's S3).
const PRELOAD_FLAGS = /^(-r|--require|--import|--loader|--experimental-loader|--preload)$/i
const LOCAL_MODULE = /^(\.{1,2}[\\/]|[A-Za-z]:[\\/]|[\\/])|\.(m?[jt]sx?|c[jt]s)$/i

/**
 * Every file one command runs, first the script itself: node pay.mjs, python buy.py, ./buy.sh, pwsh -File buy.ps1,
 * deno run -A buy.ts, bun run buy.mjs, python -m tools.buy (tools/buy.py or tools/buy/__main__.py), and the local
 * modules it loads first (node --import ./x.mjs, -r ./y.js, bun --preload ./z.ts).
 */
export function scriptsOf(argv: string[]): string[] {
  const name = programOf(argv[0] ?? '')
  if (SCRIPT_EXT.test(argv[0] ?? '') && !RUNS_FILES.has(name)) return [argv[0]]
  if (!RUNS_FILES.has(name)) return []
  const args = argv.slice(1)
  const pre: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    // deno run / bun run take the file next; deno's other words (eval, task, ...) and bun's are read elsewhere.
    if ((name === 'deno' || name === 'bun') && i === 0 && a === 'run') continue
    if (/^(-e|--eval|-p|--print|-c|-Command|-EncodedCommand|exec|eval)$/i.test(a)) return pre // inline code: read as text
    if (a === '-m' && /^py/.test(name)) {
      const mod = args[i + 1] ?? ''
      if (!/^[\w.]+$/.test(mod)) return pre
      const p = mod.replace(/\./g, '/')
      return [`${p}.py`, `${p}/__main__.py`, ...pre]
    }
    if (/^-(File|f)$/i.test(a) && SHELLS.has(name)) return args[i + 1] ? [args[i + 1], ...pre] : pre
    const eq = /^(--require|--import|--loader|--experimental-loader|--preload)=(.+)$/i.exec(a)
    if (eq) {
      if (LOCAL_MODULE.test(eq[2])) pre.push(eq[2])
      continue
    }
    if (PRELOAD_FLAGS.test(a)) {
      const mod = args[i + 1] ?? ''
      if (LOCAL_MODULE.test(mod)) pre.push(mod)
      i++
      continue
    }
    if (VALUE_FLAGS.test(a)) {
      i++
      continue
    }
    if (a.startsWith('-') || (name === 'cmd' && a.startsWith('/'))) continue
    // bun's and deno's own commands (bun install, deno fmt) are not scripts.
    if ((name === 'bun' || name === 'deno') && i === 0 && !SCRIPT_EXT.test(a) && !/^\.{0,2}[\\/]/.test(a)) return pre
    return [a, ...pre]
  }
  return pre
}

// A script's name that is about paying, buying or charging (pay.mjs, buy_domain.py, checkout.ps1, top-up.sh).
const PAY_NAME = /(^|[^a-z])(pay|pays|payment|payments|paid|buy|buys|purchase|purchases|checkout|charge|charges|subscribe|subscription|topup|top-up|top_up|billing|invoice|invoices|renew|renewal|order-?now|place-?order|register-?domain|domain-?register|add-?funds|add-?credits)([^a-z]|$)/i

// A writing method anywhere in a line or a script: -X POST, -Method Post, method: 'POST', requests.post(, a data flag.
export const WRITE_METHOD =
  /(-X\s*|--request[ =]|--method[ =]|-Method[\s:]+|\bmethod\s*[:=]\s*['"`]?|\bhttp\.request\([^)]*|\.(fetch|request)\([^)]*)(POST|PUT|PATCH)\b|\s(-d|--data[\w-]*|-F|--form[\w-]*|--json|-T|--upload-file|-Body|-InFile|--post-data|--post-file|--body-data|--body-file)(\s|=|$)|\bcurl\b[^\n|;&]*\s-d[^\s-]|\b(requests|httpx|axios|got|ky|superagent|session|client|http)\.(post|put|patch)\s*\(|\bmethod\s*=\s*['"](POST|PUT|PATCH)['"]|\bInvoke-(RestMethod|WebRequest)\b[^\n]*-Method\s+(Post|Put|Patch)\b/i
// Payment SDK calls that charge, subscribe or pay out (stripe.charges.create, stripe.PaymentIntent.create, ...).
const PAY_SDK_CALL =
  /\bstripe\s*\.\s*(charges|paymentIntents|payment_intents|checkout\s*\.\s*sessions|subscriptions|subscriptionSchedules|invoices|payouts|transfers|topups|paymentLinks|setupIntents|Charge|PaymentIntent|Subscription|Invoice|Payout|Transfer|Topup|PaymentLink|checkout\s*\.\s*Session)\s*\.\s*(create|confirm|pay|capture|finalize|finalizeInvoice|finalize_invoice|send|sendInvoice)\b|\b(paypal|braintree|square|adyen|paddle|razorpay|mollie)\w*\s*\.\s*\w*\s*\.\s*(create|capture|charge|pay|sale|authorize)\w*\s*\(/i
// ---- Paid per-use services and indirect payment calls (the eighth review's MF1 and MF4; CEO mode only) ----

// Paid per-use services: a write there is billed by the call, the build minute or the generation, so CEO mode counts it
// as spending (OWN-13 names a paid API key). Evani.App's own model and media tools (generate_image, cloud_media_start,
// video_clip_start) keep their own cards and aren't read here. Read only by CEO mode's money block, so Bypass with CEO
// mode off reads these steps as before.
export const METERED_API =
  /^https?:\/\/(api\.codemagic\.io\/(v\d+\/)?builds|api\.openai\.com\/v1\/(images|responses|chat|completions|audio|videos|embeddings|realtime|fine_tuning|batches|assistants|threads|vector_stores|uploads)|api\.anthropic\.com\/v1\/(messages|complete)|api\.replicate\.com\/v1\/(predictions|models\/[^?#\s]+\/predictions|deployments\/[^?#\s]+\/predictions|trainings)|api\.elevenlabs\.io\/v\d+\/(text-to-speech|speech-to-speech|sound-generation|text-to-sound-effects|dubbing|music|voice-generation|text-to-voice|audio-isolation|speech-to-text)|generativelanguage\.googleapis\.com\/|[^/\s]*-?aiplatform\.googleapis\.com\/|api\.stability\.ai\/|(queue\.|rest\.|sync\.)?fal\.run\/|api\.(dev\.)?runwayml\.com\/|api\.mistral\.ai\/v1\/|api\.groq\.com\/|api\.together\.(xyz|ai)\/|api\.deepseek\.com\/|api\.x\.ai\/|api\.cohere\.(ai|com)\/|openrouter\.ai\/api\/|api\.perplexity\.ai\/|api\.lumalabs\.ai\/|api\.ideogram\.ai\/|api\.heygen\.com\/|api\.d-id\.com\/|api\.assemblyai\.com\/|api\.deepgram\.com\/|api\.klingai\.com\/|api\.minimax(i)?\.(chat|io)\/|api\.suno\.(ai|com)\/)/i
/**
 * An address as its host reads it, for matching (the second review's M2): the host in lower case with no trailing dot,
 * no user part and no port, then the path and query. An address it can't parse is kept as written.
 */
export function normalUrl(url: string): string {
  try {
    const u = new URL(String(url ?? '').replace(/[)"'`;,\]}]+$/, ''))
    return `${u.protocol}//${u.hostname.toLowerCase().replace(/\.+$/, '')}${u.pathname}${u.search}`
  } catch {
    return String(url ?? '')
  }
}
/** A payment service, a paid endpoint, or a paid per-use service (CEO mode's money block), however its address is spelt. */
export const paidAddress = (url: string): boolean => {
  const n = normalUrl(url)
  return paysThrough(n) || METERED_API.test(n) || billedAddress(n) || paysThrough(url) || METERED_API.test(url) || billedAddress(url)
}
// The money block's own earlier list (a payment API, a paid endpoint, a metered API): an address there counts in a
// connected tool's input even with no method at all (the sixth review's M1).
const paidAnyway = (url: string): boolean => {
  const n = normalUrl(url)
  return paysThrough(n) || METERED_API.test(n) || paysThrough(url) || METERED_API.test(url)
}

// Connected tools of paid per-use services, by a word of their server's name (mcp__replicate__create_prediction):
// model and media APIs, GPU clouds, phone and SMS services, payment processors and ad platforms.
const METERED_SERVER =
  /^(replicate|elevenlabs|openai|fal|falai|stability|stabilityai|runway|runwayml|codemagic|heygen|luma|lumaai|ideogram|suno|together|togetherai|groq|mistral|deepseek|perplexity|cohere|openrouter|midjourney|leonardo|kling|klingai|pika|synthesia|assemblyai|deepgram|minimax|runpod|modal|vast|vastai|lambdalabs|paperspace|coreweave|fireworks|deepinfra|baseten|twilio|telnyx|vonage|nexmo|plivo|sinch|messagebird|gemini|genai|vertex|vertexai|bedrock|anthropic|stripe|paypal|square|squareup|paddle|lemonsqueezy|braintree|adyen|mollie|razorpay|wise|revolut|coinbase|gocardless|chargebee|recurly|plaid|klarna|gumroad|binance|kraken|googleads|adwords|metaads|facebookads|tiktokads|linkedinads|snapads|redditads|bingads|microsoftads|amazonads|taboola|outbrain|criteo)$/
const READS_ONLY_TOOL = /^(get|list|read|search|find|fetch|show|describe|status|lookup|check|count|view|query|cancel|info|history|whoami|account|usage|balance|models|voices)$/

/** Why a connected tool of a paid per-use service would spend money, or null (its read-only tools are free). */
export function meteredToolWhy(tool: string, input: unknown): string | null {
  const m = /^mcp__(.+?)__(.+)$/.exec(String(tool ?? ''))
  if (!m || /^mcp__(vibedeck|x-share|claude-in-chrome)__/.test(String(tool))) return null
  const split = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  const server = split(m[1])
  const words = split(m[2])
  const reads = words.length > 0 && READS_ONLY_TOOL.test(words[0])
  const metered = server.find((w) => METERED_SERVER.test(w)) ?? (METERED_SERVER.test(server.join('')) ? server.join('') : undefined)
  if (metered && !reads) return `it uses a paid service (${metered}) through a connected tool`
  // A fetch or HTTP tool pointed at a paid address: the earlier list's with any method, the rest with a writing
  // method or a body; and a registrar's address whose request buys even as a GET.
  // The addresses the tool is pointed at (its url, endpoint or path fields, as the gate reads them), not ones quoted
  // inside code or text it carries (a draft it writes).
  const fields = input && typeof input === 'object' ? Object.entries(input as Record<string, unknown>) : []
  const urls = fields.flatMap(([k, v]) => (/^(url|uri|href|endpoint|address|target|base_?url|request_?url|webhook_?url|link|path)$/i.test(k) ? stringsOf(v) : [])).flatMap((s) => [...s.matchAll(URL_IN)].map((x) => x[0].replace(/[)"'`;,\]}]+$/, '')))
  const method = fields.find(([k]) => /^(method|http_?method|verb)$/i.test(k))?.[1]
  const body = fields.some(([k, v]) => /^(body|data|payload|json|form|form_?data|params)$/i.test(k) && v !== undefined && v !== null && v !== '')
  // An explicit read (GET, HEAD) with no body is a read; no method at all may default to a POST (the sixth review's M1).
  const reading = typeof method === 'string' && /^(GET|HEAD|OPTIONS)$/i.test(method) && !body
  if (!reading && urls.some(paidAnyway)) return 'it calls a payment service or a paid per-use service through a connected tool'
  if (urls.some((u) => buysOnAnyRequest(normalUrl(u)) || buysOnAnyRequest(u))) return 'it buys a domain or adds funds through a registrar’s address in a connected tool'
  const writes = (typeof method === 'string' && /^(POST|PUT|PATCH)$/i.test(method)) || body
  if (writes && urls.some(paidAddress)) return 'it sends a write to a paid service through a connected tool'
  if (writes && urls.some((u) => billingPathWhy(normalUrl(u)))) return 'it sends a write to a purchase step through a connected tool'
  // A tool that acts (not a read) with a purchase's field in its own input: a budget, amount, price, quantity, seats,
  // GPUs, a machine size or a paid plan (records it carries, such as a page's properties, are not read).
  if (!reads) {
    for (const [k, v] of fields) {
      if (v === null || typeof v === 'object') continue
      const why = billedField(k, String(v))
      if (why) return `it sets ${why} through a connected tool, which spends money`
    }
  }
  return null
}

// Keys of payment services and paid per-use services, by their variable's name (STRIPE_SECRET_KEY, CODEMAGIC_KEY).
const PAY_KEY_VAR = /^(STRIPE|PAYPAL|SQUARE|PADDLE|BRAINTREE|ADYEN|LEMON_?SQUEEZY|MOLLIE|RAZORPAY|COINBASE_COMMERCE|CHECKOUT_COM|SK_LIVE)/i
const METERED_KEY_VAR = /^(CODEMAGIC|CM_API|OPENAI|ANTHROPIC|CLAUDE_API|REPLICATE|ELEVENLABS|ELEVEN_LABS|ELEVEN|FAL|STABILITY|RUNWAY|RUNWAYML|GEMINI|GOOGLE_AI|GOOGLE_GENAI|MISTRAL|GROQ|TOGETHER|DEEPSEEK|XAI|COHERE|OPENROUTER|PERPLEXITY|LUMA|IDEOGRAM|HEYGEN|SUNO|KLING|MINIMAX)/i
/** Whether a variable holds a payment service's key ('pay'), a paid per-use service's key ('metered'), or neither. */
export function keyVarKind(name: string): 'pay' | 'metered' | null {
  const n = String(name ?? '').replace(/^env:/i, '')
  if (!secretName(n)) return null
  return PAY_KEY_VAR.test(n) ? 'pay' : METERED_KEY_VAR.test(n) ? 'metered' : null
}
// The variables a line or a script reads: $X ${X} $env:X %X% process.env.X os.environ['X'] os.getenv('X') Deno.env.get('X').
export function varNamesIn(text: string): string[] {
  const out: string[] = []
  const re = /\$\{?(?:env:)?([A-Za-z_]\w*)\}?|%([A-Za-z_]\w*)%|process\.env(?:\.([A-Za-z_]\w*)|\[\s*['"`]([^'"`]+)['"`]\s*\])|os\.environ(?:\.get)?\s*[[(]\s*['"]([^'"]+)['"]|(?:os\.)?getenv\s*\(\s*['"]([^'"]+)['"]|Deno\.env\.get\s*\(\s*['"]([^'"]+)['"]|ENV\[\s*['"]([^'"]+)['"]\s*\]/gi
  for (const m of String(text ?? '').matchAll(re)) {
    const n = m.slice(1).find(Boolean)
    if (n) out.push(n)
  }
  return out
}
// A network call in a line or in code: curl, wget, Invoke-RestMethod ..., fetch(, requests., axios. ...
export const NET_CALL =
  /(^|[\s;&|(`'"])(curl|wget|xh|http|https|Invoke-RestMethod|irm|Invoke-WebRequest|iwr)(\.exe)?(\s|$)|\bfetch\s*\(|\b(requests|httpx|axios|got|ky|superagent|aiohttp|undici)\b|\burllib\.request\b|\bhttps?\.request\s*\(|\bXMLHttpRequest\b/i
// Payment services' code libraries, imported or required (stripe, @paypal/..., braintree, square, ...).
const PAY_SDK_IMPORT =
  /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)['"`](stripe|@stripe\/stripe-node|@paypal\/[^'"`]+|paypal-rest-sdk|braintree|square|@square\/[^'"`]+|@paddle\/[^'"`]+|@lemonsqueezy\/[^'"`]+|razorpay|@mollie\/[^'"`]+|@adyen\/[^'"`]+|adyen-api)['"`]|^\s*import\s+(stripe|paypalrestsdk|braintree|squareup|razorpay|mollie|Adyen)\b|^\s*from\s+(stripe|paypalrestsdk|braintree|square|squareup|razorpay|mollie|Adyen)(\.\w+)*\s+import\b|^\s*require\s+['"](stripe|braintree|square\.rb|razorpay|mollie-api-ruby)['"]/m
// A call that charges, confirms or captures (any object: a payment library reached through an alias, the fourth M4).
const PAY_ACT_CALL = /\.\s*(create|confirm|capture|charge|sale|pay|finalize\w*|submitForSettlement|create_payment|create_order)\s*\(/
// Cloud calls that start something billed (a machine, a database, a cache, a NAT gateway, a reserved or spot instance,
// a domain), through a code library (the AWS CLI's own forms are read by the Bypass gate).
const CLOUD_BILLED_CALL =
  /\b(RunInstances|CreateDBInstance|CreateDBCluster|CreateCacheCluster|CreateReplicationGroup|CreateNatGateway|RequestSpotInstances|RequestSpotFleet|CreateFleet|PurchaseReservedInstancesOffering|PurchaseHostReservation|AllocateHosts|RegisterDomain|CreateNodegroup|CreateLoadBalancer|CreateNotebookInstance|CreateTrainingJob)Command\b|\.\s*(run_instances|create_db_instance|create_db_cluster|create_cache_cluster|create_replication_group|create_nat_gateway|request_spot_instances|request_spot_fleet|purchase_reserved_instances_offering|allocate_hosts|register_domain|create_nodegroup|create_load_balancer|create_notebook_instance|create_training_job|runInstances|createDBInstance|createDBCluster|createCacheCluster|requestSpotInstances|registerDomain)\s*\(|\binstances\s*\(\s*\)\s*\.\s*insert\s*\(|\bvirtual_machines\s*\.\s*(begin_)?create_or_update\s*\(|\bdroplets\s*\.\s*create\s*\(/

// Code that starts a program by name: spawn('claude', ...), execSync("codex exec ..."), subprocess.run(["claude", ...]).
const SPAWNS = /\b(spawn|spawnSync|execFile|execFileSync|exec|execSync|execa|execaSync|fork|Popen|run|call|check_call|check_output|system|popen|Start-Process|Command::new|\$)\s*\(?\s*\[?\s*['"`]([^'"`\s]+)['"`]/g

// A Cloudflare zone's own address (PATCH /client/v4/zones/<id> with {"plan": ...} switches it to a paid plan, S3).
const CF_ZONE = /api\.cloudflare\.com\/client\/v4\/zones\/[^/?#\s'"`]+\/?(?=$|[?#\s'"`])/i

// Decoded text that is then run: eval "$(... | base64 -d)", iex ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(...))).
export const DECODES = /\bbase64\s+(-d|--decode|-D)\b|\bbase64\s+-di\b|frombase64string|\batob\s*\(|\bxxd\s+-r|\bopenssl\s+(enc\s+)?(base64\s+)?-d\b|\bcertutil\s+-decode|\bBuffer\.from\([^)]*['"]base64['"]|b64decode|\bbase32\s+-d\b|\brev\b\s*\||\|\s*rev\b|\btr\s+['"]?[a-z]-[a-z]|\bprintf\s+(-v\s+\w+\s+)?["'][^"']*\\(x[0-9a-f]{2}|[0-7]{3})|\becho\s+-e\s+["'][^"']*\\x[0-9a-f]{2}|\$'[^']*\\x[0-9a-f]{2}/i
export const RUNS_TEXT = /\b(eval|iex|invoke-expression|exec)\b|\|\s*(ba|z|da|k)?sh\b|\|\s*(pwsh|powershell|cmd)\b|\|\s*(node|python3?|perl|ruby|php|bun|deno)\b|\bsource\s+<\(|\.\s+<\(|\b(bash|sh|zsh)\s+<\(|\b(bash|sh|zsh)\s+-c\s+["']?\$\(|\$\(\s*\$\(|&\s*\(\s*\[scriptblock\]::create/i

// A program run from a variable: $s ..., ${s} ..., "$s" ..., & $cmd ..., %PROG% ..., $env:X ...
export const VARIABLE_PROGRAM = /^(\$\{?[A-Za-z_][\w]*\}?|\$env:\w+|%\w+%|\$\(|`)/

// A registrar's buying command named anywhere in a request (its address, a body or a parameters object): Namecheap's
// namecheap.domains.create / renew / reactivate / transfer.create, Dynadot's command=register / renew / add_funds ...
const REGISTRAR_COMMAND =
  /\bnamecheap\.domains\.(create|renew|reactivate|transfer\.create)\b|\bapi\.dynadot\.com\b[\s\S]{0,400}?\bcommand['"]?\s*[:=,]\s*['"]?(register|bulk_register|renew|transfer|buy\w*|order\w*|set_renew_option|add_funds)\b/i

// Writes in a command line that WRITE_METHOD's flags don't show (the fourth review's S3): HTTPie and xh's method word
// (xh post URL, http PUT URL) or data fields after the address (xh URL amount=5000, name:=1), and .NET's WebClient
// uploads in a PowerShell line ((New-Object Net.WebClient).UploadString(url, body)).
const SHELL_WRITE =
  /(^|[\s;&|(`'"])(xh|xhs|http|https)(\.exe)?\s+(--?[\w-]+(=\S+)?\s+)*(post|put|patch)\s|(^|[\s;&|(`'"])(xh|xhs|http|https)(\.exe)?\s+(--?[\w-]+(=\S+)?\s+)*\S*https?:\/\/\S+\s+[\w.[\]-]+(:=|=(?!=))\S|\.Upload(String|Data|Values|File)(Async|TaskAsync)?\s*\(/i

// Writing methods in other languages' HTTP libraries (Go, Java, Ruby, PHP, Perl, C#, R), case as written: read only in
// code, so an Express route (app.post) is not one.
const WRITE_MORE =
  /\.POST\s*\(|setRequestMethod\(\s*"(POST|PUT|PATCH)"|NewRequest(WithContext)?\([^)]*"(POST|PUT|PATCH)"|\bhttp\.Method(Post|Put|Patch)\b|\bNet::HTTP::(Post|Put|Patch)\b|\bNet::HTTP\.post(_form)?\b|->\s*(post|put|patch)\s*\(|::(post|put|patch)\s*\(|\bCURLOPT_(POST|POSTFIELDS|CUSTOMREQUEST)\b|=>\s*["'](POST|PUT|PATCH)["']|\b(HTTParty|Faraday|RestClient|Unirest|HttpClient|WebClient|OkHttpClient)\s*\.\s*(post|put|patch)\w*\s*\(|\b(PostAsync|PutAsync|PatchAsync|UploadString|UploadValues)\s*\(|\bhttr::(POST|PUT|PATCH)\b/
const NET_MORE = /\bnet\/http\b|\bNet::HTTP\b|\bjava\.net\.(http|URL)\b|\bHttpURLConnection\b|\bcurl_init\b|\bLWP::UserAgent\b|\bHTTP::Tiny\b|\bHttpClient\b|\bWebClient\b|\bhttp\.client\b|\burllib3\b|\breqwest\b|\bureq\b|\bfile_get_contents\s*\(\s*["']https?:/

/** Why a piece of code or a script's text would spend money or start an AI session, or null (S3, M5). `shapes`: also read a write's path and body for a purchase's shape (off when code is only written, not run). */
export function codeSpendWhy(text: string, depth = 0, shapes = true): string | null {
  const t = String(text ?? '').slice(0, 256 * 1024)
  if (!t.trim()) return null
  const joined = joinedText(t)
  // Python joins neighbouring strings ("https://api." "stripe.com/..."); base64 text may hold an address (S1).
  const loose = joined.replace(/(["'])\s+(["'])/g, '')
  const urls = [...new Set([t, joined, loose, ...decodedWords(t)].flatMap((s) => [...s.matchAll(URL_IN)].map((m) => m[0].replace(/[)"'`;,\]}]+$/, ''))))]
  const write = WRITE_METHOD.test(t) || WRITE_MORE.test(t)
  const net = NET_CALL.test(t) || NET_MORE.test(t)
  if (urls.some(paidAddress) && write) return 'it calls a payment service or a paid endpoint with a writing method'
  if ((net || write) && urls.some((u) => buysOnAnyRequest(normalUrl(u)) || buysOnAnyRequest(u))) return 'it buys a domain or adds funds through a registrar’s address'
  // A registrar's buying command passed as a request's parameters, not in its address (requests.post(namecheap, params=
  // {'Command': 'namecheap.domains.create'}); the fourth review's S3).
  if ((net || write) && REGISTRAR_COMMAND.test(t)) return 'it buys a domain or adds funds through a registrar’s API'
  if (CF_ZONE.test(t) && /\bplan\b/i.test(t) && write) return 'it changes a Cloudflare zone’s plan, which is billed'
  if (PAY_SDK_CALL.test(t) || PAY_SDK_CALL.test(joined)) return 'it charges, subscribes or pays out through a payment service’s code library'
  // A payment library imported (its name maybe joined from pieces: import('str' + 'ipe')) and a charging call anywhere
  // (reached through an alias: s['charges'] ... c.create()).
  if ((PAY_SDK_IMPORT.test(t) || PAY_SDK_IMPORT.test(joined)) && PAY_ACT_CALL.test(t)) return 'it loads a payment service’s code library and makes a charging call'
  if (CLOUD_BILLED_CALL.test(t) || BILLED_CLIENT_CALL.test(t)) return 'it starts a billed cloud machine, database or service through a code library'
  // A network write carrying a payment service's or a paid per-use service's key (its address held elsewhere).
  if (write && net) {
    const kinds = varNamesIn(t).map(keyVarKind)
    if (kinds.includes('pay')) return 'it sends a write with a payment service’s key'
    if (kinds.includes('metered')) return 'it calls a paid per-use service with its key'
  }
  // A write to a host CEO mode doesn't know (or to an address it can't read) whose path or body has a purchase's shape:
  // a budget, bid, amount, price, quantity, seats, GPUs, a machine size or a paid plan (the second review's M1).
  if (shapes && write && (net || urls.length)) {
    const path = urls.map(normalUrl).map(billingPathWhy).find(Boolean)
    if (path) return `it sends a write where ${path.replace(/^its /, 'the ')}`
    const unknown = urls.map(normalUrl).filter((u) => !knownWriteHost(u))
    if (unknown.length || !urls.length) {
      const shape = billingShapeWhy(t, true)
      if (shape) return `it sends a write that ${shape.replace(/^its body sets /, 'sets ')}`
    }
  }
  if (agentCodeStarts(t)) return 'it starts another AI session (an agent SDK) that would run without CEO mode’s money block'
  for (const m of t.matchAll(SPAWNS)) {
    const prog = programOf(m[2] ?? '')
    if (AGENT_PROGRAMS.has(prog)) return `it starts another AI session (${prog}) that would run without CEO mode's money block`
  }
  // Commands the code starts, as text (execSync('stripe charges create ...'), subprocess.run("claude -p ...")).
  // Spending is read in every quoted string (a buy command is never everyday words); a second AI session only in a
  // string the code runs (the first argument of exec, spawn, system, Popen ...): a sentence such as "Helper (Claude)"
  // or a replace("&amp;") is not a command (the fourth review's S1).
  if (depth < 2) {
    // The strings as written and joined from pieces (execSync('st' + 'ripe charges create')). A string's space is a
    // space or tab: a line break would let one string's end pair with the next one's start and hide it.
    for (const src of joined === t ? [t] : [t, joined])
      for (const m of src.matchAll(/'([^'\n]*[ \t][^'\n]*)'|"([^"\n]*[ \t][^"\n]*)"|`([^`]*\s[^`]*)`/g)) {
        const cmd = m[1] ?? m[2] ?? m[3] ?? ''
        if (gateOf('Bash', { command: cmd }).kind === 'spend') return 'it runs a command that spends money'
      }
    // A command given as a list of words (subprocess.run(['stripe', 'charges', 'create', ...]), spawn('stripe', [...]),
    // execFile): read joined (the third review's S1).
    for (const m of t.matchAll(/\[\s*((?:(['"`])[^'"`\n]*\2\s*,\s*){1,40}(['"`])[^'"`\n]*\3)\s*[,\]]/g)) {
      const words = [...(m[1] ?? '').matchAll(/(['"`])([^'"`\n]*)\1/g)].map((w) => w[2] ?? '')
      const before = t.slice(Math.max(0, (m.index ?? 0) - 60), m.index ?? 0)
      const prog = /['"`]([\w./\\-]+)['"`]\s*,\s*$/.exec(before)?.[1]
      const cmd = (prog ? [prog, ...words] : words).join(' ')
      if (gateOf('Bash', { command: cmd }).kind === 'spend') return 'it runs a command that spends money'
      const billed = cliSpendWhy(prog ? [prog, ...words] : words)
      if (billed) return billed
    }
    for (const m of t.matchAll(RUN_CALL)) {
      const cmd = m[2] ?? ''
      for (const argv of commandsOf(cmd)) {
        const why = agentWhy(argv)
        if (why) return why
        // A cloud or GPU tool the code starts (execSync('runpodctl create pod ...')).
        const billed = cliSpendWhy(argv)
        if (billed) return billed
      }
    }
  }
  return null
}

// A command line the code runs: the string right after exec, execSync, spawn(..., { shell }), system, Popen, run,
// check_output, Start-Process, zx's $`...`, Bun.spawn, Deno.Command, shell.exec.
const RUN_CALL =
  /(?:\b(?:exec|execSync|execa|execaSync|execaCommand|execaCommandSync|spawn|spawnSync|execFile|execFileSync|system|popen|Popen|run|check_output|check_call|call|getoutput|getstatusoutput|Start-Process|Invoke-Expression|shell\.exec|cp\.exec|child_process\.exec)\s*\(\s*\[?\s*|\$\s*)(['"`])((?:(?!\1)[^\n])*\s(?:(?!\1)[^\n])*)\1/g

// Code that starts an agent SDK's session: it imports or requires the SDK (not its package.json), or a line that
// starts a program names an agent package, or a variable holding a path into one is started (the fourth review's S1:
// reading the SDK's package.json to bundle it starts nothing).
const AGENT_MODULE =
  /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)['"`](@anthropic-ai\/(?:claude-agent-sdk|claude-code)(?:\/(?!package\.json)[^'"`]*)?|@openai\/(?:codex-sdk|codex|agents)(?:\/(?!package\.json)[^'"`]*)?|@google\/gemini-cli(?:\/[^'"`]*)?|@qwen-code\/[^'"`]+|@sourcegraph\/amp(?:\/[^'"`]*)?)['"`]|\b(?:from\s+(?:claude_agent_sdk|claude_code_sdk|openai_agents|interpreter)(?:\.\w+)*\s+import\b|import\s+(?:claude_agent_sdk|claude_code_sdk|openai_agents|interpreter)\b)/
const START_WORD = /\b(spawn|spawnSync|execFile|execFileSync|exec|execSync|execa|execaSync|fork|Popen|run|call|check_call|check_output|system|popen|Start-Process|Command::new|Bun\.spawn|Deno\.Command|utilityProcess\.fork)\s*\(/
function agentCodeStarts(t: string): boolean {
  if (AGENT_MODULE.test(t)) return true
  const lines = t.split(/\r?\n/)
  const held = new Set<string>()
  for (const l of lines) {
    if (!AGENT_PACKAGE.test(l) || /[\\/'"`]package\.json\b/i.test(l)) continue
    if (START_WORD.test(l)) return true
    const v = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(l)?.[1] ?? /^\s*([A-Za-z_][\w]*)\s*=/.exec(l)?.[1]
    if (v) held.add(v)
  }
  if (!held.size) return false
  for (const l of lines) {
    if (!START_WORD.test(l)) continue
    for (const v of held) if (new RegExp(`[(,\\[\\s]${v.replace(/\$/g, '\\$')}\\b`).test(l)) return true
  }
  return false
}

// Text that decodes from base64 (16 characters or more), for the hidden-command check.
export function decodedWords(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/[A-Za-z0-9+/_-]{16,}={0,2}/g)) {
    if (out.length >= 20) break
    try {
      const bin = atob(m[0].replace(/-/g, '+').replace(/_/g, '/'))
      // Mostly printable text (ASCII, or UTF-16LE as PowerShell's -EncodedCommand writes it).
      const plain = bin.replace(/\0/g, '')
      if (plain.length >= 8 && /^[\x09\x0a\x0d\x20-\x7e]+$/.test(plain)) out.push(plain)
    } catch {
      // Not base64.
    }
  }
  return out
}

/** CEO mode's own reading of a shell line (on top of the Bypass gate's): nested AI sessions, scripts, hidden text. */
function shellSpend(command: string, ctx: SpendContext, depth = 0): SpendStep | null {
  const line = String(command ?? '')
  if (!line.trim() || depth > 3) return null
  const detail = clip(line.replace(/\s+/g, ' '))
  const cmds = commandsOf(line)
  // A second AI session (claude, codex, gemini, ... directly, through npx or a runner, or its package run by node).
  for (const argv of cmds) {
    const why = agentWhy(argv)
    if (why) return { layer: 'agent', why, detail }
  }
  // Inline code that starts one or pays (node -e, python -c, a heredoc).
  if (cmds.some((a) => RUNS_FILES.has(programOf(a[0] ?? '')))) {
    const why = codeSpendWhy(line, 1)
    if (why) return { layer: /AI session/.test(why) ? 'agent' : 'command', why, detail }
  }
  // A script: its name, then its text when it can be read (and the local modules the runner loads first), found in the
  // folder the line has moved to (cd sub && node run.mjs: the eighth review's MF4). One it can't read, in a line that
  // talks about paying, counts as possibly spending (fail closed). A move it can't follow (cd "$DIR") keeps the last
  // folder it knows.
  const pays = MONEY_WORDS.test(line) || PAY_NAME.test(line) || BILLING_WORDS.test(line)
  // The line's own simple settings (D=sub; cd $D), so a folder held in one is followed (the second review's S1).
  const vals = lineVars(joinedText(line))
  // The aliases and shell functions the line sets up, by name.
  const defs = shellDefsOf(line)
  // A program found by which ($(which stripe) charges ..., & (Get-Command stripe).Source charges ...): the line read
  // with the program's own name in its place (the third review's S1).
  // & (Get-Command stripe) charges ... runs it too, with no .Source (the fourth review's S3).
  const unwrapped = line.replace(/(?:\$\(|`)\s*(?:which|command\s+-v|type\s+-p|where(?:\.exe)?|Get-Command|gcm)\s+["']?([\w.-]+)["']?\s*(?:\)|`)(?:\.(?:Source|Path|Definition))?|&?\s*\(\s*(?:Get-Command|gcm)\s+(?:-Name\s+)?["']?([\w.-]+)["']?\s*\)(?:\.(?:Source|Path|Definition))?/gi, (_m, a, b) => a ?? b ?? '')
  if (unwrapped !== line && depth < 3) {
    if (gateOf('Bash', { command: unwrapped }).kind === 'spend' || gateOf('PowerShell', { command: unwrapped }).kind === 'spend') return { layer: 'command', why: `it runs a command that spends money (${clip(unwrapped, 80)})`, detail }
    const s = shellSpend(unwrapped, ctx, depth + 1)
    if (s) return { ...s, detail }
  }
  let here: SpendContext = ctx
  const placed: SpendContext[] = []
  // Files the line copies or moves before running one (cp sub/r53.mjs z.mjs && node z.mjs): the copy reads as its source.
  const copies: { src: string; dst: string; at: SpendContext }[] = []
  const readRun = (file: string, at: SpendContext): string | undefined => {
    const text = readScript(file, at)
    if (text !== undefined) return text
    const f = samePathKey(file)
    for (const c of copies) {
      const d = samePathKey(c.dst)
      const srcBase = (c.src.split(/[\\/]/).pop() ?? c.src).toLowerCase()
      if (f === d || f === `${d.replace(/\/+$/, '')}/${srcBase}` || (f.split('/').pop() === srcBase && /\/$|^\.$/.test(c.dst))) {
        const t = readScript(c.src, c.at)
        if (t !== undefined) return t
      }
    }
    return undefined
  }
  const scriptStep = (file: string, text: string | undefined): SpendStep | null => {
    const base = file.split(/[\\/]/).pop() ?? file
    if (PAY_NAME.test(base.replace(/\.[^.]+$/, ''))) return { layer: 'script', why: `it runs a script about paying (${clip(base, 60)})`, detail }
    if (text === undefined && ctx.readFile && pays) return { layer: 'script', why: `it runs a script CEO mode can’t read (${clip(base, 60)}) in a step about paying`, detail }
    if (!text) return null
    if (/\.(sh|bash|zsh|ps1|psm1|bat|cmd)$/i.test(file)) {
      if (gateOf(/\.(ps1|psm1)$/i.test(file) ? 'PowerShell' : 'Bash', { command: text }).kind === 'spend') return { layer: 'script', why: `the script ${clip(base, 60)} spends money`, detail }
      const inner = shellSpend(text, here, depth + 1)
      if (inner) return { layer: 'script', why: `the script ${clip(base, 60)}: ${inner.why}`, detail }
    }
    const why = codeSpendWhy(text)
    return why ? { layer: /AI session/.test(why) ? 'agent' : 'script', why: `the script ${clip(base, 60)}: ${why}`, detail } : null
  }
  for (const argv of cmds) {
    const moved = cdTarget(vals.size ? argv.map((w) => withVars(w, vals)) : argv)
    if (moved !== undefined) {
      if (moved) here = { ...here, cwd: joinDir(here.cwd ?? here.projectPath, moved) }
      placed.push(here)
      continue
    }
    placed.push(here)
    const copied = copyOf(argv)
    if (copied) copies.push({ ...copied, at: here })
    // Cloud and GPU tools that start billed machines, and infrastructure as code whose files create billed resources.
    const billed = cliSpendWhy(argv) ?? iacSpendWhy(argv, here)
    if (billed) return { layer: 'command', why: billed, detail }
    // A container that runs a paid tool (docker run stripe/stripe-cli charges create ...), a name the line set up for
    // one (alias s=stripe; s charges ..., f(){ stripe "$@"; }; f charges ...) or a program found by which
    // ($(which stripe) charges ...): read as that tool's own command line (the third review's S1).
    // Commands run inside another (the fourth review's S3): xargs (with the words echoed into it), find -exec, a git
    // alias that runs a shell command, docker / kubectl exec, kubectl run's image, ssh; and a program held in one of the
    // line's own settings (S=stripe; $S charges ...).
    const k = cmds.indexOf(argv)
    const before = k > 0 ? cmds[k - 1] : undefined
    const piped = before && /^(echo|printf|write-output|write-host|cat|type|gc|get-content)$/.test(programOf(before[0] ?? '')) ? (/^(cat|type|gc|get-content)$/.test(programOf(before[0] ?? '')) ? (before[1] ? readScript(before[1], here)?.slice(0, 4096) : undefined) : before.slice(1).join(' ')) : undefined
    const av = (argv[0] === '&' || argv[0] === '.') && argv.length > 1 ? argv.slice(1) : argv
    const fromVar = VARIABLE_PROGRAM.test(av[0] ?? '') && vals.size ? withVars(av.join(' '), vals) : undefined
    for (const inner of [containerCommandOf(argv)?.join(' '), expandedNameOf(argv, defs), ...nestedCommandsOf(argv, piped), fromVar !== av.join(' ') ? fromVar : undefined]) {
      if (!inner || depth >= 3) continue
      if (gateOf('Bash', { command: inner }).kind === 'spend' || gateOf('PowerShell', { command: inner }).kind === 'spend') return { layer: 'command', why: `it runs a command that spends money (${clip(inner, 80)})`, detail }
      const s = shellSpend(inner, here, depth + 1)
      if (s) return { ...s, detail }
    }
    // A program held in a variable CEO mode can't read ($TOOL charges create ...): a variable on its own as the command,
    // then a subcommand about paying in its first words (a loop's or a setting's variable is not a command).
    const sub = av.slice(1, 4).filter((w) => !w.startsWith('-')).join(' ')
    if (/^(\$\{?[A-Za-z_]\w*\}?|\$env:\w+|%\w+%)$/.test(av[0] ?? '') && /^[a-z][\w:-]*$/i.test(av[1] ?? '') && !/^(in|=|-?eq|-?ne)$/i.test(av[1] ?? '') && (!fromVar || VARIABLE_PROGRAM.test(fromVar)) && (PAY_NAME.test(sub) || MONEY_WORDS.test(sub) || BILLING_WORDS.test(sub)))
      return { layer: 'command', why: 'it runs a program from a variable CEO mode can’t read, in a step about paying', detail }
    for (const file of [...scriptsOf(argv), ...otherScriptsOf(argv, here)]) {
      const s = scriptStep(file, readRun(file, here))
      if (s) return s
    }
  }
  // Code fed on stdin (cat x | node, node < x, Get-Content x | iex) is read like a script; code fetched from the web
  // and run at once (curl ... | bash, iex (irm ...)) can't be read, so in a step about paying it counts as spending.
  for (const file of stdinFilesOf(line)) {
    const s = scriptStep(file, readRun(file, here))
    if (s) return s
  }
  if (REMOTE_CODE.test(line) && pays) return { layer: 'script', why: 'it runs code fetched from the web, which CEO mode can’t read, in a step about paying', detail }
  // A package script, a lifecycle phase, a deno task, a make target or a scheduled task's command (npm run renew,
  // make buy, schtasks ... /tr "npm run renew"): each line it runs is read like a command of its own (S3), from the
  // folder the line has moved to.
  for (const [k, argv] of cmds.entries()) {
    const inner = innerLinesOf(argv, placed[k] ?? ctx)
    if (!inner) continue
    if (inner.unreadable && PAY_NAME.test(argv.join(' '))) return { layer: 'script', why: `it runs ${inner.via}, about paying, which can’t be read (${inner.unreadable})`, detail }
    for (const l of inner.lines) {
      if (gateOf('Bash', { command: l }).kind === 'spend' || gateOf('PowerShell', { command: l }).kind === 'spend') return { layer: 'script', why: `${inner.via} spends money`, detail }
      const s = shellSpend(l, placed[k] ?? ctx, depth + 1)
      if (s) return { ...s, why: `${inner.via}: ${s.why}`, detail }
    }
  }
  // A Cloudflare zone switched to a paid plan (PATCH /zones/<id> with a plan in it): this project has a Cloudflare key.
  if (CF_ZONE.test(line) && /\bplan\b/i.test(line) && WRITE_METHOD.test(` ${line}`)) return { layer: 'command', why: 'it changes a Cloudflare zone’s plan, which is billed', detail }
  // Decoded text that is run (eval of base64, iex of FromBase64String, ... | base64 -d | sh): CEO mode can't read it.
  if (DECODES.test(line) && RUNS_TEXT.test(line)) return { layer: 'command', why: 'it runs hidden (decoded) text, which CEO mode can’t check for spending', detail }
  // Base64 words that decode to a step that spends.
  for (const plain of decodedWords(line)) {
    if (gateOf('Bash', { command: plain }).kind === 'spend' || gateOf('PowerShell', { command: plain }).kind === 'spend') return { layer: 'command', why: 'it carries a hidden (encoded) command that spends money', detail }
    const inner = shellSpend(plain, ctx, depth + 1)
    if (inner) return { ...inner, why: `it carries a hidden (encoded) command: ${inner.why}`, detail }
  }
  // A payment, paid-plan or paid per-use address anywhere in the line (a URL in a variable, split over strings, set in
  // the same line or read from a file it names) with a writing method anywhere in it.
  const whole = expandedLine(line, ctx)
  const urls = [...whole.matchAll(URL_IN)].map((m) => m[0].replace(/[)"'`;,\]}]+$/, ''))
  const pay = urls.find(paidAddress)
  const write = WRITE_METHOD.test(` ${whole}`) || SHELL_WRITE.test(whole)
  if (pay && write) return { layer: 'command', why: 'it sends a write to a payment service or a paid endpoint', detail: clip(pay) }
  // A program run from a variable on a line that holds a payment address.
  if (pay && cmds.some((a) => VARIABLE_PROGRAM.test(a[0] ?? '') || (a[0] === '&' && VARIABLE_PROGRAM.test(a[1] ?? '')))) return { layer: 'command', why: 'it runs a program from a variable next to a payment address', detail: clip(pay) }
  // A network write carrying a payment service's or a paid per-use service's key, whatever its address (MF1, MF4).
  if (write && NET_CALL.test(whole)) {
    const names = [...varNamesIn(line), ...varNamesIn(whole)]
    const kinds = names.map(keyVarKind)
    if (kinds.includes('pay')) return { layer: 'command', why: 'it sends a write with a payment service’s key', detail }
    if (kinds.includes('metered')) return { layer: 'command', why: 'it calls a paid per-use service with its key', detail }
    // An address CEO mode can't read (a variable, a $( ... ), a file) in a step whose names are about paying ($PAY_URL,
    // source .env.pay).
    if (!urls.some((u) => !/[$%`]/.test(u))) {
      const sourced = [...line.matchAll(/(?:^|[\s;&|(])(?:source|\.)\s+["']?([^\s"';&|]+)/g)].map((m) => m[1] ?? '')
      if ([...names, ...sourced].some((n) => PAY_NAME.test(n))) return { layer: 'command', why: 'it sends a write to an address CEO mode can’t read, in a step about paying', detail }
    }
    // A write to a host CEO mode doesn't know (or to an address it can't read) whose path or body has a purchase's
    // shape: a budget, bid, amount, price, quantity, seats, GPUs, a machine size or a paid plan; register, purchase,
    // order, renew, checkout or subscribe in its path (the second review's M1). Hosts it knows have their billing
    // addresses listed (src/shared/billedSteps.ts), and their bodies are often prose (an issue's text).
    // A purchase step in the path counts on every host but those whose paths carry names people chose (billingPathWhy):
    // the owner's own sites' billing and checkout paths included (the third review's S2).
    const path = urls.map(normalUrl).map(billingPathWhy).find(Boolean)
    if (path) return { layer: 'command', why: `it sends a write where ${path.replace(/^its /, 'the ')}`, detail }
    const unknown = urls.map(normalUrl).filter((u) => !knownWriteHost(u))
    if (unknown.length || !urls.length) {
      const shape = billingShapeWhy([whole, ...bodyTextsOf(whole, ctx)].join('\n'))
      if (shape) return { layer: 'command', why: `it sends a write that ${shape.replace(/^its body sets /, 'sets ')}`, detail }
    }
  }
  // A registrar's address whose request buys even as a GET (Namecheap's and Dynadot's command=, NameSilo's register).
  if (NET_CALL.test(whole) && urls.some((u) => buysOnAnyRequest(normalUrl(u)) || buysOnAnyRequest(u))) return { layer: 'command', why: 'it buys a domain or adds funds through a registrar’s address', detail }
  if ((NET_CALL.test(whole) || write) && REGISTRAR_COMMAND.test(whole)) return { layer: 'command', why: 'it buys a domain or adds funds through a registrar’s API', detail }
  // A build or deploy file written by the line (echo ... > .github/workflows/x.yml, cp buy.yml .github/workflows/): it
  // runs where CEO mode can't check it, so its commands are read now (the second review's S2).
  for (const [k, argv] of cmds.entries()) {
    const copied = copyOf(argv)
    if (copied && CI_FILE.test(copied.dst.replace(/\\/g, '/'))) {
      const t = readScript(copied.src, placed[k] ?? ctx)
      const why = t === undefined ? (pays ? 'it copies a build file CEO mode can’t read, in a step about paying' : null) : ciSpendWhy(t, placed[k] ?? ctx, depth)
      if (why) return { layer: 'write', why: `it puts a build or deploy file in place that ${why.replace(/^it /, '')}`, detail }
    }
  }
  // The same for a shell script written outside the product's own folders, and for a schedule handed to cron
  // (echo "0 3 * * * node buy.mjs" | crontab -): it runs later, outside every check.
  for (const stmt of line.split(/\r?\n|;|&&|\|\|/)) {
    const target = /(?:>{1,2}|\|\s*tee\s+(?:-a\s+)?|\b(?:Set-Content|Add-Content|Out-File)\s+(?:-(?:Path|FilePath|LiteralPath)\s+)?)\s*["']?([^\s"'|;&]+)/i.exec(stmt)?.[1] ?? ''
    const cron = /\|\s*crontab\b/.test(stmt)
    const file = target.replace(/\\/g, '/')
    const ci = !!target && (CI_FILE.test(file) || HOOK_FILE.test(file))
    if (!cron && !ci && !(target && SHELL_FILE.test(file) && !inSourceFolder(file, ctx.projectPath ?? ''))) continue
    let texts = [...stmt.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => (m[1] ?? m[2] ?? '').replace(/\\n/g, '\n'))
    if (cron) texts = texts.flatMap((t) => t.split('\n')).map((t) => t.replace(/^\s*(@\w+|(\S+\s+){5})/, ''))
    const why = ciSpendWhy(texts.join('\n'), ctx, depth)
    if (why) return { layer: 'write', why: `it ${cron ? 'schedules a command' : ci ? 'writes a build or deploy file' : 'writes a script'} that ${why.replace(/^it /, '')}`, detail }
  }
  // A payment service's address kept for a later step (in a variable, a file): CEO mode can't follow it there.
  for (const stmt of whole.split(/\r?\n|;|&&|\|\|/)) {
    const kept = [...stmt.matchAll(URL_IN)].map((m) => m[0].replace(/[)"'`;,\]}]+$/, '')).find((u) => paysThrough(normalUrl(u)))
    if (!kept || NET_CALL.test(stmt)) continue
    if (/(^|[\s(])(?:\$(?:env:)?)?[A-Za-z_]\w*\s*=\s*["']?https?:\/\/|\bsetx\s+\w+\s+["']?https?:\/\/|>{1,2}|\|\s*tee\b|\b(Set-Content|Add-Content|Out-File)\b/i.test(stmt))
      return { layer: 'command', why: 'it keeps a payment service’s address for a later step, which CEO mode can’t follow', detail: clip(kept) }
  }
  return null
}

// ---- Names a line sets up for a program (the third review's S1) ----

/** The aliases (alias s=stripe, Set-Alias s stripe) and shell functions (f(){ ...; }, function f { ... }) a line sets up. */
export function shellDefsOf(line: string): Map<string, { kind: 'alias' | 'function'; body: string }> {
  const out = new Map<string, { kind: 'alias' | 'function'; body: string }>()
  const text = String(line ?? '')
  for (const m of text.matchAll(/(?:^|[\s;&|(])alias\s+([A-Za-z_][\w.-]*)=(?:'([^']*)'|"([^"]*)"|([^\s;&|]+))/g)) out.set(m[1], { kind: 'alias', body: m[2] ?? m[3] ?? m[4] ?? '' })
  for (const m of text.matchAll(/(?:^|[\s;&|(])(?:Set-Alias|New-Alias|sal|nal)\s+(?:-Name\s+)?([A-Za-z_][\w.-]*)\s+(?:-Value\s+)?["']?([^\s"';|&]+)/gi)) out.set(m[1], { kind: 'alias', body: m[2] })
  for (const m of text.matchAll(/(?:^|[\s;&|(])(?:function\s+)?([A-Za-z_][\w.-]*)\s*\(\s*\)\s*\{([^}]*)\}/g)) out.set(m[1], { kind: 'function', body: m[2] })
  for (const m of text.matchAll(/(?:^|[\s;&|(])function\s+([A-Za-z_][\w.-]*)\s*(?:\([^)]*\))?\s*\{([^}]*)\}/gi)) out.set(m[1], { kind: 'function', body: m[2] })
  return out
}

/** The command line a name stands for: an alias or function the line set up, or $(which X) / `command -v X`; or null. */
export function expandedNameOf(argv: string[], defs: Map<string, { kind: 'alias' | 'function'; body: string }>): string | null {
  const first = argv[0] ?? ''
  const rest = argv.slice(1)
  const found = /^(?:\$\(|`)\s*(?:which|command\s+-v|type\s+-p|where(?:\.exe)?|Get-Command)\s+["']?([\w.-]+)["']?\s*(?:\)|`)(?:\.(?:Source|Path|Definition))?$/i.exec(argv.slice(0, 3).join(' ')) ?? /^(?:\$\(|`)\s*(?:which|command\s+-v|type\s+-p|where(?:\.exe)?|Get-Command)$/i.exec(first)
  if (found) {
    // $(which stripe) split into words: "$(which", "stripe)".
    if (found[1]) return [found[1], ...argv.slice(argv.slice(0, 3).join(' ') === found[0] ? 3 : 1)].join(' ')
    const name = (argv[1] ?? '').replace(/[)`].*$/, '')
    return name ? [name, ...argv.slice(2)].join(' ') : null
  }
  const def = defs.get(first)
  if (!def) return null
  if (def.kind === 'alias') return [def.body, ...rest].join(' ')
  const args = rest.join(' ')
  return def.body.replace(/"\$@"|\$@|"\$\*"|\$\*|\$args|@args/g, args).replace(/\$(\d)/g, (_m, n) => rest[Number(n) - 1] ?? '')
}

// ---- Reading a line whole (the eighth review's MF4) ----

/** Text with its string joins taken out ("https://api.str"+"ipe.com", "a""b"), so an address split over strings is read whole. */
export function joinedText(text: string): string {
  return String(text ?? '').replace(/(["'`])\s*\+\s*(["'`])/g, '').replace(/(["'])(["'])/g, '')
}

/** The simple settings a line makes (A=x; export B=y; $c = "z"), by name. */
function lineVars(text: string): Map<string, string> {
  const vals = new Map<string, string>()
  for (const m of text.matchAll(/(?:^|[\s;&|(])(?:export\s+|local\s+|set\s+|declare\s+(?:-\w+\s+)?)?([A-Za-z_]\w*)=(?:"([^"]*)"|'([^']*)'|([^\s;&|)]*))/g)) vals.set(m[1] ?? '', m[2] ?? m[3] ?? m[4] ?? '')
  for (const m of text.matchAll(/\$(?:env:)?([A-Za-z_]\w*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;|]+))/gi)) vals.set(m[1] ?? '', m[2] ?? m[3] ?? m[4] ?? '')
  return vals
}
/** Text with the line's own settings filled in where it reads them ($A, ${A}, $env:A, %A%), twice for a setting that uses another. */
function withVars(text: string, vals: Map<string, string>): string {
  let out = text
  if (!vals.size) return out
  for (let pass = 0; pass < 2; pass++) out = out.replace(/\$\{(?:env:)?([A-Za-z_]\w*)\}|\$(?:env:)?([A-Za-z_]\w*)|%([A-Za-z_]\w*)%/gi, (all, a, b, c) => vals.get(a ?? b ?? c) ?? all)
  return out
}

// A line with the simple assignments it makes filled in where it reads them (A=https://...; curl -X POST "$A"), a file
// it reads in place of an address ($(cat u.txt), $(< u.txt), (Get-Content u.txt)) put there when it can be read, and
// curl's config file (-K req.cfg) read as the flags it holds.
function expandedLine(line: string, ctx: SpendContext): string {
  let out = joinedText(line)
  out = withVars(out, lineVars(out))
  if (ctx.readFile) {
    out = out.replace(/\$\(\s*(?:cat|type|Get-Content|gc)\s+["']?([^"'()\s]+)["']?\s*\)|\$\(\s*<\s*["']?([^"'()\s]+)["']?\s*\)|\(\s*(?:Get-Content|gc)\s+(?:-Raw\s+)?["']?([^"'()\s]+)["']?(?:\s+-Raw)?\s*\)/gi, (all, a, b, c) => {
      const f = String(a ?? b ?? c ?? '')
      const t = f && !/[$%`]/.test(f) ? readScript(f, ctx) : undefined
      return t === undefined ? all : t.trim().slice(0, 2048)
    })
    if (/\bcurl\b/i.test(out)) {
      out = out.replace(/(\s)(?:-K|--config)[ =]?["']?([^\s"';&|]+)["']?/g, (all, sp: string, f: string) => {
        const t = !/[$%`]/.test(f) ? readScript(f, ctx) : undefined
        if (t === undefined) return all
        const flags = t
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('#'))
          .map((l) => l.replace(/^(?:--?)?([\w-]+)\s*[=:]?\s*/, (_m, k: string) => `${k.length === 1 ? '-' : '--'}${k} `))
        return `${sp}${flags.join(' ').slice(0, 4096)}`
      })
    }
  }
  return out
}

/** The bodies a line sends from files (curl -d @body.json, --data-binary @f, --json @f, -InFile f, wget --post-file=f), read when they can be. */
function bodyTextsOf(line: string, ctx: SpendContext): string[] {
  if (!ctx.readFile) return []
  const out: string[] = []
  const files = [
    ...[...line.matchAll(/(?:^|\s)(?:-d|--data(?:-binary|-raw|-urlencode|-ascii)?|--json|-F|--form)(?:[ =]+|)["']?(?:[\w-]+=)?@([^\s"';&|]+)/g)].map((m) => m[1] ?? ''),
    ...[...line.matchAll(/(?:^|\s)(?:-InFile|--post-file|--body-file)(?:[ =:]+)["']?([^\s"';&|]+)/gi)].map((m) => m[1] ?? '')
  ]
  for (const f of files.slice(0, 5)) {
    if (!f || f === '-' || /[$%`]/.test(f)) continue
    const t = readScript(f, ctx)
    if (t !== undefined) out.push(t.slice(0, 64 * 1024))
  }
  return out
}

// ---- Copies, other languages, code on stdin, build files (the second review's S1 and S2) ----

const samePathKey = (p: string): string => String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^["']|["']$/g, '').toLowerCase()

/** A copy or move (cp a b, mv a b, Copy-Item -Path a -Destination b): its source and destination, or null. */
function copyOf(argv: string[]): { src: string; dst: string } | null {
  const p = programOf(argv[0] ?? '')
  if (!/^(cp|copy|mv|move|copy-item|cpi|move-item|mi|install|ln)$/.test(p)) return null
  const args = argv.slice(1)
  const named = (re: RegExp) => {
    const i = args.findIndex((a) => re.test(a))
    return i >= 0 ? args[i + 1] : undefined
  }
  const pos = args.filter((a, i) => !a.startsWith('-') && !/^-(path|literalpath|destination|t|target-directory)$/i.test(args[i - 1] ?? '') && !/^--target-directory$/.test(args[i - 1] ?? ''))
  const src = named(/^-(path|literalpath)$/i) ?? pos[0]
  const dst = named(/^-(destination)$/i) ?? named(/^(-t|--target-directory)$/) ?? (pos.length > 1 ? pos[pos.length - 1] : undefined)
  return src && dst ? { src, dst } : null
}

// Runners of other languages and the files they run: go run x.go (or a package folder), java X.java, jbang, kotlin,
// groovy, Rscript, julia, lua, swift, elixir, dart, dotnet script.
const OTHER_RUNNER = /^(java|jbang|kotlin|kotlinc|groovy|rscript|julia|lua|luajit|swift|elixir|dart|scala|scala-cli|crystal|nim)$/
const OTHER_EXT = /\.(go|java|jsh|kts|kt|groovy|gvy|r|jl|lua|swift|exs|ex|dart|sc|scala|cr|nim|csx)$/i
function otherScriptsOf(argv: string[], here: SpendContext): string[] {
  const name = programOf(argv[0] ?? '')
  const args = argv.slice(1)
  const files = args.filter((a) => !a.startsWith('-') && OTHER_EXT.test(a))
  if (name === 'go' && args[0] === 'run') {
    if (files.length) return files
    const target = args.slice(1).find((a) => !a.startsWith('-')) ?? '.'
    const dir = joinDir(here.cwd ?? here.projectPath, target === '.' ? '' : target).replace(/\/+$/, '') || '.'
    let names: string[] | undefined
    try {
      names = here.listDir?.(dir)
    } catch {
      names = undefined
    }
    return (names ?? []).filter((n) => /\.go$/i.test(n) && !/_test\.go$/i.test(n)).slice(0, 40).map((n) => `${dir}/${n}`)
  }
  if (OTHER_RUNNER.test(name) || (name === 'dotnet' && args[0] === 'script')) return files
  return []
}

// Code fed on stdin to an interpreter: cat x | node, Get-Content x | iex, type x | python, node < x (not a heredoc,
// and not a script that reads data on its stdin: node run.mjs < data.json).
const INTERP = '(?:node|nodejs|bun|deno|tsx|ts-node|python3?|py|pythonw|ruby|perl|php|bash|sh|zsh|dash|ksh|pwsh|powershell|iex|invoke-expression|groovy|lua|jshell)'
const PIPED_FILE = new RegExp(`(?:^|[;&|(\\n]\\s*)(?:cat|type|gc|get-content|more)\\s+(?:-raw\\s+)?["']?([^\\s"'|;&<>()]+)["']?(?:\\s+-raw)?\\s*\\|\\s*(?:sudo\\s+)?${INTERP}(?:\\.exe)?\\b([^|;&\\n]*)`, 'gi')
const REDIRECTED_FILE = new RegExp(`(?:^|[;&|(\\s])${INTERP}(?:\\.exe)?\\b([^|;&<\\n]*)<(?![<(])\\s*["']?([^\\s"'|;&<>()]+)`, 'gi')
const RUNS_ITS_OWN = /\S\.(m?[jt]sx?|c[jt]s|py|rb|pl|php|sh|bash|ps1|lua|groovy)\b|\s(-e|-c|-p|-r|--eval|--print|-Command|-File)\b/i
function stdinFilesOf(line: string): string[] {
  const out: string[] = []
  for (const m of line.matchAll(PIPED_FILE)) if (!RUNS_ITS_OWN.test(m[2] ?? '')) out.push(m[1] ?? '')
  for (const m of line.matchAll(REDIRECTED_FILE)) if (!RUNS_ITS_OWN.test(m[1] ?? '')) out.push(m[2] ?? '')
  return out.filter((f) => f && !/[$%`]/.test(f)).slice(0, 5)
}

// Code fetched from the web and run at once: curl ... | bash, irm ... | iex, iex (irm ...), bash <(curl ...), sh -c "$(curl ...)".
const REMOTE_CODE =
  /\b(curl|wget|irm|iwr|invoke-restmethod|invoke-webrequest|xh)\b[^\n;&]*\|\s*(?:sudo\s+)?(iex|invoke-expression|(?:ba|z|da|k)?sh|node|python3?|ruby|perl|php|pwsh|powershell|bun|deno)\b|\b(iex|invoke-expression)\b[^\n]*\b(irm|iwr|invoke-restmethod|invoke-webrequest|downloadstring|curl|wget)\b|<\(\s*(curl|wget)\b|\$\(\s*(curl|wget|irm|iwr)\b|\[scriptblock\]::create\([^\n]*\b(irm|iwr|invoke-restmethod|invoke-webrequest|downloadstring)\b/i

// Billing words beyond paying itself, for a step CEO mode can't read: budgets, GPUs, credits, seats, ads, a domain.
const BILLING_WORDS = /\b(budgets?|gpus?|register[-_ ]?domains?|domains?[-_ ]?register|top[-_ ]?ups?|add[-_ ]?credits|credits|seats|ad[-_ ]?campaigns?|campaigns?|renew(al)?)\b/i

// Files that run on a build or deploy service, out of CEO mode's sight: CI workflows, Codemagic, Netlify and Vercel builds.
const CI_FILE =
  /(^|\/)(\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.ya?ml|azure-pipelines\.ya?ml|codemagic\.ya?ml|bitbucket-pipelines\.ya?ml|cloudbuild\.ya?ml|\.circleci\/config\.ya?ml|\.travis\.ya?ml|Jenkinsfile|buildspec\.ya?ml|\.drone\.ya?ml|appveyor\.ya?ml|\.buildkite\/[^/]+\.ya?ml|\.(gitea|forgejo)\/workflows\/[^/]+\.ya?ml|netlify\.toml|vercel\.json)$/i
const SHELL_FILE = /\.(sh|bash|zsh|ps1|psm1|bat|cmd)$/i
// Git hooks and hook managers' files: they run on the next commit or push, outside every check (the third review's S4).
const HOOK_FILE = /(^|\/)(\.git\/hooks\/[^/]+|\.husky\/[^/]+|\.githooks\/[^/]+|\.lefthook\/[^/]+|lefthook(-local)?\.ya?ml|\.pre-commit-config\.ya?ml|\.simple-git-hooks\.(json|js|cjs)|\.overcommit\.ya?ml)$/i

/** Why a build file's (or a shell script's) commands would spend money, each line read as a command, or null. */
function ciSpendWhy(text: string, ctx: SpendContext, depth: number): string | null {
  const whole = codeSpendWhy(text)
  if (whole && !/AI session/.test(whole)) return whole
  for (const raw of String(text ?? '').split(/\r?\n/).slice(0, 3000)) {
    const l = raw
      .replace(/^\s*(?:-\s+)?(?:(?:run|script|command|cmd|buildCommand|installCommand|before_script|after_script|pre_build|post_build|build)\s*[:=]\s*)?[|>]?[-+]?\s*/i, '')
      .replace(/^["']|["'],?\s*$/g, '')
      .trim()
    if (!l || l.startsWith('#') || /^[\w-]+:\s*$/.test(l)) continue
    if (gateOf('Bash', { command: l }).kind === 'spend' || gateOf('PowerShell', { command: l }).kind === 'spend') return `it runs a command that spends money (${clip(l, 80)})`
    const s = shellSpend(l, ctx, Math.max(depth + 1, 2))
    if (s) return s.why
  }
  return null
}

/** Where a cd, pushd or Set-Location moves the line: its folder, null when it can't be told, undefined when it isn't one. */
function cdTarget(argv: string[]): string | null | undefined {
  const p = String(argv[0] ?? '').toLowerCase()
  if (!/^(cd|chdir|pushd|set-location|sl|push-location)$/.test(p)) return undefined
  const rest = argv.slice(1).filter((a) => !/^(\/d|-l|-p|-path|-literalpath|-passthru|--)$/i.test(a))
  const t = rest[0]
  if (!t || t === '-' || /^~/.test(t) || /[$%`*?]/.test(t)) return null
  return t.replace(/^["']|["']$/g, '')
}
function joinDir(base: string | undefined, to: string): string {
  if (/^([A-Za-z]:[\\/]|[\\/])/.test(to) || !base) return to
  return `${base.replace(/[\\/]+$/, '')}/${to}`
}

// A script's text: an absolute path as it is; a relative one in the folder the step runs in (the hook's cwd: a helper's
// worktree), then in the project folder (the second review's S5).
export function readScript(file: string, ctx: SpendContext): string | undefined {
  if (!ctx.readFile) return undefined
  const read = (p: string): string | undefined => {
    try {
      return ctx.readFile!(p)
    } catch {
      return undefined
    }
  }
  if (/^([A-Za-z]:[\\/]|[\\/]{1,2})/.test(file)) return read(file)
  const rel = file.replace(/^\.[\\/]/, '')
  const roots = [ctx.cwd, ctx.projectPath].filter((p): p is string => !!p && !!p.trim())
  if (!roots.length) return read(file)
  for (const root of [...new Set(roots)]) {
    const text = read(`${root.replace(/[\\/]+$/, '')}/${rel}`)
    if (text !== undefined) return text
  }
  return undefined
}

// ---- Written code (S3) ----

export const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'mcp__vibedeck__collab_write_file'])
// The product's own source folders (a project's shop code may call its payment service): writes there stay allowed.
const SOURCE_DIR = /^(src|app|apps|lib|libs|server|api|functions|pages|components|packages|backend|frontend|web|worker|workers|supabase|netlify|routes|services|platform|site|website|tests?|__tests__|spec|e2e|android|ios|rust-shell|crates|modules|cloudflare|edge)$/i

export function writtenText(tool: string, input: any): string {
  if (tool === 'Write') return String(input?.content ?? '')
  if (tool === 'Edit') return String(input?.new_string ?? '')
  if (tool === 'MultiEdit') return Array.isArray(input?.edits) ? input.edits.map((e: any) => String(e?.new_string ?? '')).join('\n') : ''
  if (tool === 'NotebookEdit') return String(input?.new_source ?? '')
  return stringsOf(input).join('\n')
}

function inSourceFolder(file: string, projectPath: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const f = norm(file)
  const root = norm(projectPath)
  let rel: string
  if (/^([a-z]:\/|\/)/.test(f)) {
    if (!root || !f.startsWith(`${root}/`)) return false
    rel = f.slice(root.length + 1)
  } else rel = f.replace(/^\.\//, '')
  const first = rel.split('/')[0] ?? ''
  return rel.includes('/') && SOURCE_DIR.test(first)
}

function writeSpend(tool: string, input: any, ctx: SpendContext): SpendStep | null {
  // A file that runs a command later, outside every check (the sixth review's SF1: Claude Code's settings hooks and
  // helpers, .mcp.json servers, slash commands and skills, in any folder): each command it would run is read now as a
  // Bash line, by the same reading a Bash step gets (src/shared/ceoTools.ts laterWritesOf).
  for (const later of laterWritesOf(tool, input, (f) => readScript(f, ctx))) {
    for (const command of later.commands) {
      const s = spendStepOf('Bash', { command }, ctx)
      if (s) return { layer: 'write', why: `it writes ${laterFileLabel(later.file)} whose command would run later, outside CEO mode’s checks, and that command ${s.why.replace(/^it /, '')}`, detail: clip(`${later.file}: ${command}`) }
    }
  }
  const file = String(input?.file_path ?? input?.notebook_path ?? input?.path ?? '')
  const text = writtenText(tool, input)
  // A build or deploy file (a CI workflow, codemagic.yaml, netlify.toml ...) runs on another service, where CEO mode
  // can't check its steps: its commands are read now, wherever it is (the second review's S2).
  if (file && CI_FILE.test(file.replace(/\\/g, '/'))) {
    const ci = ciSpendWhy(text, ctx, 1)
    if (ci) return { layer: 'write', why: `it writes a build or deploy file that ${ci.replace(/^it /, '')}, which would run where CEO mode can’t check it`, detail: clip(file) }
  }
  // A git hook (.git/hooks/pre-push, .husky/pre-commit) runs on the next commit or push: its lines are read as commands,
  // wherever it is (the third review's S4).
  if (file && HOOK_FILE.test(file.replace(/\\/g, '/'))) {
    const hook = ciSpendWhy(text, ctx, 1)
    if (hook && !/AI session/.test(hook)) return { layer: 'write', why: `it writes a git hook that ${hook.replace(/^it /, '')}, which would run on the next commit or push`, detail: clip(file) }
  }
  if (file && inSourceFolder(file, ctx.projectPath ?? '')) return null
  // A shell script outside the product's own folders: each of its lines is read as a command.
  if (file && SHELL_FILE.test(file)) {
    const sh = ciSpendWhy(text, ctx, 1)
    if (sh && !/AI session/.test(sh)) return { layer: 'write', why: `it writes a script that ${sh.replace(/^it /, '')}`, detail: clip(file) }
  }
  // Written code is read for payment calls; a purchase's shape alone is read when the code runs, not when it is written.
  const why = codeSpendWhy(text, 0, false)
  if (!why || /AI session/.test(why)) return null // writing code that starts a session is fine; running it is refused
  return { layer: 'write', why: `it writes a script that ${why.replace(/^it /, '')}`, detail: clip(file || tool) }
}

// ---- Desktop control (S2) ----

// Windows where acting buys: game and app stores, a browser window on a checkout, billing or cart page.
const STORE_APP = /\b(steam|epic games|microsoft store|store|gog galaxy|battle\.net|ea app|origin|ubisoft connect|uplay|amazon|app store|play store|itch|humble|xbox|playstation|nintendo|ebay|etsy|aliexpress|temu|shopify)\b/i
const PAY_TITLE = /\b(checkout|check out|cart|basket|billing|payment|purchase|subscribe|subscription|upgrade|top[- ]?up|add funds|place (your )?order|buy|order summary|confirm (your )?order|plans? (&|and) pricing|pricing)\b/i

function desktopSpend(facts: DesktopFacts | undefined, joined: string, detail: string): SpendStep | null {
  if (!facts) {
    // Nothing known about the window: pay words anywhere in the step count (fail closed).
    return PAY_WORDS.test(joined) ? { layer: 'desktop', why: `it presses “${PAY_WORDS.exec(joined)?.[0] ?? 'pay'}” in a desktop app`, detail } : null
  }
  const labels = facts.labels.join('\n')
  const hit = PAY_WORDS.exec(labels) ?? PAY_WORDS.exec(joined)
  if (hit) return { layer: 'desktop', why: `it presses “${hit[0]}” in a desktop app`, detail: clip(`${facts.window ?? ''} ${labels}`.trim() || detail) }
  if (PAY_TITLE.test(facts.window ?? '')) return { layer: 'desktop', why: 'it acts in a checkout, billing or cart window', detail: clip(facts.window ?? detail) }
  if (facts.unknown && STORE_APP.test(`${facts.window ?? ''} ${facts.app ?? ''}`)) return { layer: 'desktop', why: 'it clicks something it can’t name in a store app', detail: clip(`${facts.app ?? ''} ${facts.window ?? ''}`.trim() || detail) }
  return null
}

// ---- The decision ----

const call = <T>(fn: (() => T) | undefined): T | undefined => {
  try {
    return fn?.()
  } catch {
    return undefined
  }
}


/** Whether one tool call would spend money: the layer that saw it, or null. Never throws (spendStepOf does the work). */
export function spendStepOf(tool: string, input: unknown, ctx: SpendContext = {}): SpendStep | null {
  const name = String(tool ?? '')
  const given = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  // 1. Shell commands and other MCP tools: the Bypass gate's spend reading.
  const gate = gateOf(name, given, ctx.projectPath ?? '')
  if (gate.kind === 'spend') return { layer: 'command', why: gate.why, detail: clip(String(given.command ?? given.cli_command ?? given.cmd ?? name)) }
  // 1a. A connected tool's input read strictly (the sixth review's M1): a payment service's address with no method at
  // all counts as a write (a fetch tool may default to POST), on top of the gate's own reading.
  if (name.startsWith('mcp__')) {
    const paid = connectorSpendWhy(name, given, true) ?? meteredToolWhy(name, given)
    if (paid) return { layer: 'command', why: paid, detail: clip(`${name} ${stringsOf(given).join(' ')}`) }
  }
  // 1b. CEO mode's own reading of a shell line: nested AI sessions, scripts, hidden and indirect payment calls. Every
  // tool that runs one is read the same way (src/shared/ceoTools.ts shellLineOf): the admin tool's PowerShell line (the
  // eighth review's MF2) and Monitor's command (the fifth review's MF1).
  const line = shellLineOf(name, given)
  if (line) {
    for (const as of line.shells) {
      if (as === name) continue
      const g = gateOf(as, { command: line.command }, ctx.projectPath ?? '')
      if (g.kind === 'spend') return { layer: 'command', why: g.why, detail: clip(line.command) }
    }
    const here = line.cwd ? { ...ctx, cwd: line.cwd } : ctx
    const s = shellSpend(line.command, here)
    if (s) return s
  }
  // 1d. Another server's browser tool that opens a page: its address is read as Chrome's navigate would be.
  const opens = pageOpenOf(name, given)
  if (opens) {
    const p = spendStepOf(opens.tool, opens.input, ctx)
    if (p) return p
  }
  // 1e. Another server's tool that runs code or a process (the sixth review's SF4: e2b's run_code, a notebook's cell, text
  // sent to a process): its code and command fields, nested ones included, read as a shell line and as code.
  for (const code of codeRunnerStringsOf(name, given)) {
    const s = spendStepOf('Bash', { command: code }, ctx)
    if (s) return s
    const why = codeSpendWhy(code)
    if (why) return { layer: 'command', why: `it runs code that ${why.replace(/^it /, '')}`, detail: clip(`${name} ${code}`) }
  }
  // 1c. Writing a script that pays (outside the product's own source folders).
  if (WRITE_TOOLS.has(name)) {
    const w = writeSpend(name, given, ctx)
    if (w) return w
  }
  const texts = stringsOf(given)
  const acts = actsInPage(name, given)
  // 2. A card number typed into a page, or anywhere with card words beside it (a form fill, a payment API call), or
  // written in the usual groups of four. A bare long id in a command (a channel or order number) is not one.
  const joined = texts.join('\n')
  if ((acts || CARD_WORDS.test(joined)) ? texts.some(cardNumberIn) : texts.some((t) => GROUPED_CARD.test(t) && cardNumberIn(t)))
    return { layer: 'card', why: 'it types a payment card number', detail: name }
  const page = acts || name === `${CHROME}navigate` || name === `${CHROME}tabs_create_mcp` || (name === 'mcp__vibedeck__browser_act' && /^(go|newTab)$/.test(String(given.action ?? '')))
  // 3. Opening a payment page (in a browser tool or by a shell command such as `start https://checkout.stripe.com/...`).
  for (const t of texts) {
    for (const m of t.matchAll(URL_IN)) {
      const url = m[0]
      if (PAYMENT_PAGE.test(url) || (page && PAYMENT_PATH.test(url))) return { layer: 'page', why: 'it opens a payment or checkout page', detail: clip(url) }
      // A registrar's address whose request buys even as a GET, opened in a browser (the second review's M1).
      if (page && (buysOnAnyRequest(normalUrl(url)) || buysOnAnyRequest(url))) return { layer: 'page', why: 'it opens a registrar’s address that buys a domain or adds funds', detail: clip(url) }
    }
  }
  if (!acts) return null
  // 4. Desktop control: the window, the elements' names, pay words.
  if (name === DESKTOP_ACT) return desktopSpend(call(() => ctx.desktop?.(name, given)), joined, clip(joined.replace(/\s+/g, ' ')))
  // 5. A browser step that clicks or submits a pay button: its selector, the element's own label when its ref can be
  // read, or the script's words (never the words it types, so writing "we'll pay later" in a form is not a payment).
  const script = name === `${CHROME}javascript_tool` || name === 'mcp__vibedeck__browser_eval'
  // A page script is code too: a payment API write from it (fetch('https://api.stripe.com/v1/charges', { method:
  // 'POST' })), or a same-site write to a plan, billing or seats path (fetch('/api/teams/acme/plan', { method: 'PATCH' }))
  // counts as paying (the third review's S3).
  if (script) {
    const code = call(() => codeSpendWhy(joined))
    if (code && !/AI session/.test(code)) return { layer: 'button', why: `its page script ${code.replace(/^it /, '')}`, detail: clip(joined.replace(/\s+/g, ' ')) }
    if (WRITE_METHOD.test(` ${joined}`) && /\b(fetch|axios\.\w+|\$\.ajax|\$\.post|XMLHttpRequest[\s\S]{0,80}open)\s*\(\s*(['"`][A-Z]+['"`]\s*,\s*)?['"`]\/[^'"`]*\b(plans?|billing|upgrade|subscriptions?|checkout|purchases?|seats|credits|payments?|orders?)\b/i.test(joined)) return { layer: 'button', why: 'its page script changes a plan, seats or billing on the site', detail: clip(joined.replace(/\s+/g, ' ')) }
  }
  const label = call(() => ctx.refLabel?.(name, given))
  const words = script ? joined : [...targetWords(name, given), ...(label ? [label] : [])].join('\n')
  if (words && PAY_WORDS.test(words) && (!script || CLICKS.test(words))) {
    const hit = PAY_WORDS.exec(words)?.[0] ?? 'pay'
    return { layer: 'button', why: `it presses “${hit}” in a web page`, detail: clip(words.replace(/\s+/g, ' ')) }
  }
  // 6. Acting on a page where acting buys (checkout, billing, plans, upgrade, cart, registrars, paid sign-ups): Chrome's
  // tab address or the Browser tab's page. A page whose address can't be told: pay words anywhere in the step.
  if (isBrowserTool(name)) {
    const url = call(() => ctx.pageUrl?.(name, given)) ?? call(() => ctx.chromeUrl?.(name, given))
    if (url && buyPage(url)) return { layer: 'tab', why: 'it clicks, types or presses a key on a billing, upgrade, cart or checkout page', detail: clip(url) }
    // A click by position, Enter or a plain "Confirm" on a page whose last reading shows a price beside a word that pays
    // (an upgrade pop-up on a dashboard): it could confirm that purchase (the third review's S3).
    if (url && unlabelledAct(name, given, label) && pageShowsPrice(call(() => ctx.pageText?.(name, given)))) return { layer: 'button', why: 'it clicks or presses Enter, naming no control, on a page that shows a price to pay', detail: clip(url) }
    if (!url && PAY_WORDS.test(joined)) return { layer: 'button', why: `it acts on a page Evani.App can’t place, and the step is about paying (“${PAY_WORDS.exec(joined)?.[0]}”)`, detail: clip(joined.replace(/\s+/g, ' ')) }
    // A page whose address can't be told (Chrome's tab or the Browser tab): it could be a payment page, so acting there
    // counts as possibly spending and is refused (fail closed; the second review's one money step let through).
    if (!url) return { layer: 'tab', why: 'it clicks, types or presses a key on a page whose address Evani.App can’t tell, so it could be a payment page', detail: clip(joined.replace(/\s+/g, ' ')) }
  }
  return null
}

// ---- The CEO log's flag (the orchestrator's brief, 19 Nov) ----

const hostOf = (u: string): string => {
  try {
    return new URL(u).hostname
  } catch {
    return clip(u, 60)
  }
}

/**
 * For the CEO log only: the hosts a step writes to that CEO mode doesn't know (src/shared/billedSteps.ts
 * knownWriteHost), or "an address CEO mode can't read", or null. It never decides anything: the step has already been
 * let through, and the log line flags it plainly so the owner can see where it wrote. Never throws.
 */
export function unknownWriteOf(tool: string, input: unknown, ctx: SpendContext = {}): string | null {
  try {
    const name = String(tool ?? '')
    const given = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
    const line = shellLineOf(name, given)
    if (line) {
      const whole = expandedLine(line.command, ctx)
      if (!(WRITE_METHOD.test(` ${whole}`) && NET_CALL.test(whole))) return null
      const urls = [...whole.matchAll(URL_IN)].map((m) => normalUrl(m[0].replace(/[)"'`;,\]}]+$/, '')))
      if (!urls.length) return 'an address CEO mode can’t read'
      const unknown = [...new Set(urls.filter((u) => !knownWriteHost(u)).map(hostOf))]
      return unknown.length ? unknown.slice(0, 3).join(', ') : null
    }
    if (name.startsWith('mcp__') && !/^mcp__(vibedeck|x-share|claude-in-chrome)__/.test(name)) {
      const fields = Object.entries(given)
      const method = fields.find(([k]) => /^(method|http_?method|verb)$/i.test(k))?.[1]
      const body = fields.some(([k, v]) => /^(body|data|payload|json|form|form_?data|params)$/i.test(k) && v !== undefined && v !== null && v !== '')
      if (!((typeof method === 'string' && /^(POST|PUT|PATCH)$/i.test(method)) || body)) return null
      const urls = fields.flatMap(([k, v]) => (typeof v === 'string' && /^(url|uri|href|endpoint|address|target|base_?url|request_?url|webhook_?url)$/i.test(k) ? [...v.matchAll(URL_IN)].map((x) => normalUrl(x[0])) : []))
      const unknown = [...new Set(urls.filter((u) => !knownWriteHost(u)).map(hostOf))]
      return unknown.length ? unknown.slice(0, 3).join(', ') : null
    }
    return null
  } catch {
    return null
  }
}

// Money words anywhere in the raw step, for the fail-closed path: a step the guard couldn't read is refused only
// when it talks about paying.
const MONEY_WORDS = /\b(buy|purchase|checkout|pay(ment)?|top[- ]?up|subscri(be|ption)|billing|charge|invoice|card number|credit card|stripe|paypal)\b/i

/** spendStepOf, failing closed: if reading the step throws, a step with money words in it counts as spending. */
export function spendVerdict(tool: string, input: unknown, ctx: SpendContext = {}): SpendStep | null {
  try {
    return spendStepOf(tool, input, ctx)
  } catch {
    let raw = ''
    try {
      raw = `${tool} ${JSON.stringify(input)}`
    } catch {
      raw = String(tool)
    }
    return MONEY_WORDS.test(raw) ? { layer: 'unreadable', why: "Evani.App couldn't read this step and it mentions paying", detail: clip(raw) } : null
  }
}

// ---- The refusal ----

// After this many refused spend steps in a row from one agent, it is told to stop that line of work (the breaker).
export const SPEND_BREAKER_AT = 3
// A refusal older than this no longer counts toward the breaker.
export const SPEND_BREAKER_WINDOW_MS = 30 * 60_000

// How an agent fills in the spend request: one ask_user card about the purchase, which CEO mode never decides (it is
// about spending money), so it replaces the guard's own card and waits for the owner (src/shared/ceoMode.ts).
export const SPEND_ASK =
  'ask the owner once with ask_user (wait false): the question names what to buy and the amount; reason says why it is needed; situation says what you were doing; details give the seller and link, the amount and currency, one-time or recurring, and the exact numbered steps the owner takes to buy it himself; impact_if_unanswered says what happens if he says no; options "I\'ve bought it, carry on" and "Not now"'

/** What the agent is told when its step is refused (a PreToolUse deny reason). */
export function moneyDenyReason(step: SpendStep, attempts: number): string {
  const base =
    `CEO mode never spends real money (OWN-13): this step was refused because ${step.why}. Nothing was bought. ` +
    'The owner has a spend request card for it. Do not try this again or another way (another tool, page, command or account). ' +
    `If it is truly needed, ${SPEND_ASK}. Then carry on with everything that doesn't need it, and list it under "Waiting for the owner" in your report.`
  if (attempts >= SPEND_BREAKER_AT)
    return `${base} This is spend attempt ${attempts} in a row that was refused: stop this line of work now and report; the owner decides.`
  return base
}

export interface MoneyHookOutput {
  hookSpecificOutput?: { hookEventName: 'PreToolUse'; permissionDecision: 'deny' | 'ask'; permissionDecisionReason: string }
}

export const moneyDeny = (reason: string): MoneyHookOutput => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })

// ---- The breaker's count, per agent ----

export class SpendStreaks {
  private readonly streaks = new Map<string, { count: number; at: number }>()
  /** A refused spend step: how many in a row now (within the window). */
  refused(key: string, now: number): number {
    const prev = this.streaks.get(key)
    const count = prev && now - prev.at < SPEND_BREAKER_WINDOW_MS ? prev.count + 1 : 1
    this.streaks.set(key, { count, at: now })
    if (this.streaks.size > 500) this.streaks.delete(this.streaks.keys().next().value as string)
    return count
  }
  /** A step that spends nothing: the streak starts again. */
  passed(key: string): void {
    this.streaks.delete(key)
  }
  count(key: string): number {
    return this.streaks.get(key)?.count ?? 0
  }
}
