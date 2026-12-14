// "Link my other PC" (Settings › Evani Plus › Evani.Link and screen share): what the window is shown about pairing this PC
// with another one through the built-in Evani.Link agent, and every sentence of it. Pure: no Electron, no React
// (tests/linkPair.test.mjs). The main process drives the agent (src/main/linkPairCore.ts); the window only ever
// gets a LinkPairView: never the agent's token, its pipe, a pairing id or a ticket.
//
// How pairing works in Evani.Link 0.4.1 (its docs/API.md section 4, read from the carried source):
//   - one PC shows a one-time code (POST /v1/pairing/offer): a number 1–99 and two words, like 4-amber-kite, good
//     for 10 minutes and one try;
//   - the other PC types it (POST /v1/pairing/join), finds the first on the same network and they check the code;
//   - then BOTH PCs ask the person (state confirm_needed): each shows the other's name and fingerprint; Yes is
//     POST /v1/pairing/{id}/confirm, No is DELETE /v1/pairing/{id}. Nothing is ever confirmed by itself.
//
// The confirm step shows the same two lines on both PCs, in the same order (sorted by fingerprint, "this PC" marked),
// so the person can see at a glance that both screens match: the pattern of Bluetooth's numeric comparison and
// Signal's safety numbers, on top of Evani.Link's own code check (SPAKE2).

export type LinkPairStep =
  | 'idle' // the two starting choices
  | 'busy' // asking the agent (a moment)
  | 'showing' // the code is shown here, waiting for the other PC
  | 'entering' // the code was typed here, looking for the other PC
  | 'checking' // the two PCs found each other and check the code
  | 'confirm' // the person must say Yes or No here
  | 'waiting-other' // Yes here, waiting for the other PC's Yes
  | 'linked'
  | 'input' // the shared mouse and keyboard, and where the other PC sits
  | 'problem'

export type LinkPairProblem =
  | 'off' // Evani.Link is switched off in Settings
  | 'other-copy' // the Evani.Link installed by hand runs (Evani.App didn't take it over): Evani.App doesn't drive it
  | 'not-running' // the agent isn't running (or not answering)
  | 'unsafe' // the program on the pipe could not be checked as this user's Evani.Link: nothing was sent
  | 'firewall' // Windows' firewall rule for Evani.Link is missing
  | 'expired' // the code ran out
  | 'wrong-code' // the code didn't match (each code allows one try)
  | 'bad-code' // what was typed isn't a code at all
  | 'same-pc' // the code typed is the one shown on this PC
  | 'not-found' // the other PC wasn't found or didn't answer
  | 'two-codes' // two PCs on this network show a code with that number
  | 'no-direct' // they found each other but couldn't connect directly
  | 'version' // the other PC runs a different version
  | 'premium' // this build can't pair (no preview feature)
  | 'declined' // the other PC said No
  | 'stopped' // the other PC stopped, or the connection dropped
  | 'incomplete' // this PC saved the link but didn't hear the other did
  | 'not-on-network' // Same network only (Evani.Link 0.6.1 not_on_this_network): the other PC isn't on this network
  | 'sharing-on' // screen sharing (or jobs) couldn't be switched off before this PC's Yes: it wasn't sent
  | 'internet-on' // "Over the internet" is on (link_scope internet): no new pairing until Same network only (REPO-35)
  | 'setup-busy' // a setup switch is being switched on (its Windows box, then the change): no pairing meanwhile
  | 'failed' // anything else

export interface LinkPairPc {
  name: string
  fingerprint: string
  here: boolean // this PC
}

// Where the other PC sits, as Evani.Link keeps it (InputPeer.side): the edge of THIS screen that leads to it.
export type LinkPairSide = 'left' | 'right' | 'above' | 'below' | 'none'
export const SIDES: Exclude<LinkPairSide, 'none'>[] = ['left', 'right', 'above', 'below']

// The shared mouse and keyboard (GET /v1/input), as the window sees it: no device ids, each PC by its place (n).
export interface LinkPairInput {
  enabled: boolean // "Share mouse and keyboard" on this PC
  peers: { n: number; name: string; side: LinkPairSide; allowed: boolean; linked: boolean; text: string }[]
  text: string // Evani.Link's own sentence at the top
  problem: string // why it can't work right now ('' when it can)
}

export interface LinkPairView {
  step: LinkPairStep
  role: 'show' | 'enter' | null
  code: string // only while showing (the one-time code, as Evani.Link shows it)
  expiresAt: number // ms since 1970 when the code runs out (0 when none)
  peer: { name: string; fingerprint: string } | null // the other PC, once pairing knows it
  pcs: LinkPairPc[] // the confirm step's two lines, the same order on both PCs
  alreadyLinked: boolean // the other PC is already on this PC's linked list
  problem: LinkPairProblem | null
  linked: string[] // the PCs this PC is linked with now (names)
  firewallMissing: boolean
  thisPc: string // this PC's name in Evani.Link ('' when not known)
  input: LinkPairInput | null // only on the mouse-and-keyboard step
  sameName: boolean // the other PC calls itself what this PC is called: only the numbers tell them apart
}

export const IDLE_PAIR_VIEW: LinkPairView = {
  step: 'idle',
  role: null,
  code: '',
  expiresAt: 0,
  peer: null,
  pcs: [],
  alreadyLinked: false,
  problem: null,
  linked: [],
  firewallMissing: false,
  thisPc: '',
  input: null,
  sameName: false
}

// The keys a LinkPairView may carry, and nothing else (tests/linkPair.test.mjs checks every view sent to the window).
export const PAIR_VIEW_KEYS = Object.keys(IDLE_PAIR_VIEW).sort()

// ---- The code ----

// Evani.Link's own rule (link-trust code.rs PairCode::parse): a number 1–99 and two words, any letter case,
// separated by - _ . or spaces. The agent checks the words; this only tidies what was typed and catches what
// can't be a code, so a slip never uses up the other PC's one try.
export function normaliseCode(typed: string): string | null {
  const parts = String(typed ?? '')
    .trim()
    .toLowerCase()
    .split(/[-_.\s]+/)
    .filter(Boolean)
  if (parts.length !== 3) return null
  const [n, a, b] = parts
  if (!/^\d{1,2}$/.test(n) || Number(n) < 1 || Number(n) > 99) return null
  if (!/^[a-z]{2,12}$/.test(a) || !/^[a-z]{2,12}$/.test(b)) return null
  return `${Number(n)}-${a}-${b}`
}

// The code as shown: "4 · amber · kite" reads better across a desk than hyphens.
export function codeParts(code: string): string[] {
  return String(code ?? '')
    .split(/[-_.\s]+/)
    .filter(Boolean)
}

export function timeLeft(expiresAt: number, now: number): { seconds: number; text: string } {
  const s = Math.max(0, Math.ceil((expiresAt - now) / 1000))
  return { seconds: s, text: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` }
}

// ---- Evani.Link's answers, sorted into the outcomes a person can hit ----

// A failed pairing's own sentence (link-core pairing.rs) or an error answer, as one of the problems above.
export function problemOf(e: { status?: number; code?: string; message?: string; state?: string } | null | undefined): LinkPairProblem {
  const code = String(e?.code ?? '')
  const msg = String(e?.message ?? '').toLowerCase()
  if (e?.state === 'expired' || code === 'expired' || msg.includes('run out')) return 'expired'
  if (code === 'premium_needed') return 'premium'
  // Refused under Same network only: by this PC (its own sentence) or by the other PC (pairing.rs PEER_SAME_NETWORK_ONLY).
  if (code === 'not_on_this_network' || msg.includes('same network only: the other pc is not on this network') || msg.includes('same network only is on at the other pc')) return 'not-on-network'
  if (code === 'not_our_agent') return 'unsafe'
  // Another process serves the agent's pipe now (it restarted): a pairing under way ended with it.
  if (code === 'agent_changed') return 'stopped'
  if (e?.status === 0 || code === 'not_running' || code === 'unavailable') return 'not-running'
  // The only request with a body is the join: a 400 is the code (its form, a word not in the list, too long).
  if (code === 'bad_request') return 'bad-code'
  if (msg.includes('shown on this computer')) return 'same-pc'
  if (msg.includes('did not match') || msg.includes('did not have the right code')) return 'wrong-code'
  if (msg.includes('different version') || /runs evani\.link .* and this one runs/.test(msg)) return 'version'
  if (msg.includes('could not connect directly')) return 'no-direct'
  if (msg.includes('two computers on this network')) return 'two-codes'
  if (msg.includes("couldn't find a computer") || msg.includes("couldn't reach") || msg.includes('did not answer')) return 'not-found'
  if (msg.includes('other computer said no')) return 'declined'
  if (msg.includes('may be incomplete')) return 'incomplete'
  if (msg.includes('premium')) return 'premium'
  if (msg.includes('stopped') || msg.includes('dropped') || msg.includes('did not finish') || msg.includes('sent nothing')) return 'stopped'
  return 'failed'
}

// What each problem says, and what the person can do. No codes, routes or error numbers.
export interface ProblemWords {
  title: string
  text: string
  action: 'turn-on' | 'new-code' | 'try-again' | 'firewall' | 'back'
  button: string
}

export function problemWords(p: LinkPairProblem, peerName = ''): ProblemWords {
  const other = peerName || 'your other PC'
  const Other = peerName || 'Your other PC'
  switch (p) {
    case 'off':
      return { title: 'Evani.Link is switched off', text: 'Switch it on to link this PC with your other PC.', action: 'turn-on', button: 'Switch on Evani.Link' }
    case 'other-copy':
      return {
        title: 'The Evani.Link you installed by hand is running',
        text: 'Evani.App links PCs only through its own Evani.Link. Close the one you installed by hand from its tray icon, wait a few seconds, then try again.',
        action: 'try-again',
        button: 'Try again'
      }
    case 'not-running':
      return { title: 'Evani.Link isn’t running yet', text: 'Evani.Link isn’t running on this PC right now. Wait a few seconds, then try again.', action: 'try-again', button: 'Try again' }
    case 'unsafe':
      return { title: 'Evani.App couldn’t check Evani.Link', text: 'Evani.App couldn’t make sure it was talking to Evani.Link on this PC, so it sent nothing. Wait a few seconds, then try again.', action: 'try-again', button: 'Try again' }
    case 'firewall':
      return { title: 'Windows’ firewall would block your other PC', text: 'Press “Allow Evani.Link through Windows’ firewall” above first. Windows asks for an administrator’s Yes once.', action: 'firewall', button: 'I’ve allowed it, check again' }
    case 'expired':
      return { title: 'The code ran out', text: 'Each code lasts 10 minutes. Make a new code and type it on the other PC.', action: 'new-code', button: 'Start again' }
    case 'wrong-code':
      return { title: 'The code didn’t match', text: 'Nothing was linked. Each code works only once, so make a new code and type it carefully on the other PC.', action: 'new-code', button: 'Start again' }
    case 'bad-code':
      return { title: 'That isn’t a code', text: 'A code is a number and two words, like 4 amber kite. Look at the code on your other PC and type it again.', action: 'back', button: 'Type it again' }
    case 'same-pc':
      return { title: 'That code is on this PC', text: 'Type that code on your other PC, not this one.', action: 'back', button: 'Back' }
    case 'not-found':
      return {
        title: `${Other} wasn’t found`,
        text: 'Check that it still shows the code, that both PCs are on the same network (the same Wi‑Fi or router), and that both have the same version of Evani.App.',
        action: 'new-code',
        button: 'Start again'
      }
    case 'two-codes':
      return { title: 'Two PCs show a code', text: 'Two PCs on this network show a code with that number. Cancel the other code, then make a new one.', action: 'new-code', button: 'Start again' }
    case 'no-direct':
      return { title: 'The PCs couldn’t connect', text: `This PC found ${other} but couldn’t connect to it directly. Put both PCs on the same network, then try again.`, action: 'new-code', button: 'Start again' }
    case 'version':
      return { title: `${Other} has a different version`, text: 'Update Evani.App on both PCs (Restart & update on each), then link them.', action: 'back', button: 'Back' }
    case 'premium':
      return { title: 'This version can’t link PCs', text: 'This copy of Evani.App was built without linking. Update Evani.App on both PCs, then try again.', action: 'back', button: 'Back' }
    case 'declined':
      return { title: `${Other} said No`, text: 'Nothing was linked.', action: 'new-code', button: 'Start again' }
    case 'stopped':
      return { title: 'Linking stopped', text: `${Other} stopped before linking finished. Nothing was linked.`, action: 'new-code', button: 'Start again' }
    case 'not-on-network':
      // Honest about what is known: the link was refused as "not on this network", which can also happen when both PCs
      // are on the same Wi-Fi (a Mac without Local Network access; older Evani.Link on a home network with IPv6).
      // Pairing over the internet isn't offered, so it never sends the owner there (linkSetupFollowups test).
      return {
        title: `${Other} couldn’t be reached on this network`,
        text: 'You chose Same network only, so PCs link only on your own Wi‑Fi or router. If both PCs are on it and one is a Mac, switch on Evani.App under System Settings › Privacy & Security › Local Network on the Mac, then make a new code. If they’re on different networks, put both on the same one: linking a new PC over the internet isn’t available yet.',
        action: 'new-code',
        button: 'Start again'
      }
    case 'internet-on':
      return { title: 'Choose Same network only first', text: 'To link a new PC, choose Same network only first. Linking a new PC over the internet isn’t available yet.', action: 'back', button: 'Back' }
    case 'setup-busy':
      return { title: 'One moment', text: 'A switch on this card is being changed. Finish that first, then link the PC.', action: 'back', button: 'Back' }
    case 'sharing-on':
      return {
        title: 'Linking stopped to keep this screen private',
        text: 'Before a new PC is linked, Evani.App switches off screen sharing (and jobs) on this PC. It couldn’t make sure of that just now, so this PC didn’t say Yes and nothing was linked. Try again.',
        action: 'new-code',
        button: 'Start again'
      }
    case 'incomplete':
      return {
        title: 'Linking may not have finished',
        text: `This PC saved the link but didn’t hear back from ${other}. If the two don’t connect, link them again with a new code.`,
        action: 'back',
        button: 'Done'
      }
    default:
      return { title: 'Linking didn’t work', text: 'Nothing was linked. Make a new code and try again.', action: 'new-code', button: 'Start again' }
  }
}

// ---- Names from the other PC ----

// The longest name shown (Evani.Link's own cap: link-trust trust.rs clean_name).
export const NAME_MAX = 64

// A PC's name as it may be shown: the other PC chooses it, so control and format characters (direction marks,
// zero-width characters, the line and paragraph separators) go, runs of spaces become one, and it is cut to
// NAME_MAX characters. It is always shown as plain text in its own element (<bdi>), never as markup.
export function cleanName(raw: unknown): string {
  const s = String(raw ?? '')
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}\u2028\u2029]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = [...s]
  return chars.length > NAME_MAX ? `${chars.slice(0, NAME_MAX - 1).join('').trimEnd()}…` : s
}

// Two names a person could mistake for each other at a glance (letter case, width and compatibility forms aside).
export function sameLookingName(a: string, b: string): boolean {
  const k = (x: string) =>
    cleanName(x)
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[\s._-]+/g, '')
  return !!k(a) && k(a) === k(b)
}

// The other PC's name says it is this PC ("Desk PC (this PC)", "THIS  computer"): it can't be, so it is flagged.
export function claimsThisPc(name: string): boolean {
  const k = cleanName(name).normalize('NFKC').toLowerCase().replace(/[\s._-]+/g, ' ')
  return /\bthis ?(pc|computer)\b/.test(k)
}

// The other PC's name could pass for this PC's: the same-looking name, or a name that says "this PC" at all. Only the
// numbers tell them apart then.
export function nameLooksLikeHere(here: string, peer: string): boolean {
  return sameLookingName(here, peer) || claimsThisPc(peer)
}

// ---- The confirm step ----

// The two PCs in the same order on both screens (by fingerprint), this PC marked.
export function confirmPcs(here: { name: string; fingerprint: string } | null, peer: { name: string; fingerprint: string } | null): LinkPairPc[] {
  const list: LinkPairPc[] = []
  if (cleanName(here?.fingerprint)) list.push({ name: cleanName(here?.name) || 'This PC', fingerprint: cleanName(here?.fingerprint), here: true })
  if (cleanName(peer?.fingerprint)) list.push({ name: cleanName(peer?.name) || 'Your other PC', fingerprint: cleanName(peer?.fingerprint), here: false })
  return list.sort((a, b) => a.fingerprint.toLowerCase().localeCompare(b.fingerprint.toLowerCase()))
}

export const CONFIRM_CHECK = 'Look at your other PC now: it must show these same two names and numbers. Press Yes only if they match.'

// Yes is offered (and accepted by the main process) only with both lines there: this PC and the other one, each with
// a number, and the two numbers different.
export function pcsReady(pcs: LinkPairPc[] | null | undefined): boolean {
  if (!Array.isArray(pcs) || pcs.length !== 2) return false
  const [a, b] = pcs
  if (!a?.fingerprint?.trim() || !b?.fingerprint?.trim()) return false
  if (a.here === b.here) return false
  return a.fingerprint.trim().toLowerCase() !== b.fingerprint.trim().toLowerCase()
}

export const NO_NUMBERS = 'Evani.App can’t show both PCs’ numbers, so it won’t link them. Press No, then start again.'
export const SAME_NAME = 'Both PCs have the same name, so look at the numbers: they are what must match.'
export const NAME_SAYS_HERE = 'The other PC’s name says “this PC”, but it is the other PC. Look at the numbers: they are what must match.'

// The warning for the confirm step, '' when the names are plainly different.
export function nameWarning(v: Pick<LinkPairView, 'pcs'>): string {
  const here = v.pcs.find((p) => p.here)
  const other = v.pcs.find((p) => !p.here)
  if (!here || !other) return ''
  if (sameLookingName(here.name, other.name)) return SAME_NAME
  return claimsThisPc(other.name) ? NAME_SAYS_HERE : ''
}

// Who each line is: a fixed label, set apart from the name (the other PC chooses its name, so a name is never the
// marker).
export const HERE_LABEL = 'This PC'
export const OTHER_LABEL = 'Other PC'

// A name in the Windows box: in quotes, with any quote marks inside it made plain, so a name can't close its own
// quotes and look like a second label.
export function quotedName(name: string): string {
  return `“${cleanName(name).replace(/["“”„‟«»〝〞＂]/g, "'")}”`
}

// The main process's own last question, in a Windows box that a script in the window can't press
// (src/main/linkPair.ts): the pairing's Yes, switching sharing on, and letting a PC use this one.
export interface OwnerQuestion {
  title: string
  message: string
  detail: string
  yes: string
  no: string
}

export function confirmQuestion(v: Pick<LinkPairView, 'pcs' | 'peer'>): OwnerQuestion {
  // Each line starts with its fixed label; a name has no line breaks (cleanName), so it can't start a line of its own.
  const lines = v.pcs.map((p) => `${p.here ? HERE_LABEL : OTHER_LABEL}: ${quotedName(p.name)}, number ${p.fingerprint}`)
  const warn = nameWarning(v)
  return {
    title: 'Evani.Link',
    message: `Link this PC with the other PC, ${v.peer?.name ? quotedName(v.peer.name) : 'your other PC'}?`,
    detail: `Your other PC must show the same two names and numbers (there, “${HERE_LABEL}” and “${OTHER_LABEL}” are the other way round):\n\n${lines.join('\n')}\n\n${warn ? `${warn}\n\n` : ''}Once linked, nothing is shared until you switch on the mouse and keyboard.`,
    yes: 'Yes, link them',
    no: 'No'
  }
}

// Switching sharing on. `allowed`: the PCs already let use this one (the agent keeps that through off and on), whom
// this Yes lets in again, so the box names them and says it works both ways. With none, it says plainly that this Yes
// lets no PC in: each PC needs its own Yes for that (allowQuestion, a box of its own; a change carrying both grants
// is refused, linkPairCore.ts inputSet).
// Evani.Link 0.5.x (security review S4, .evani/tmp/link-05x-review/FINDINGS.md): when two PCs reach each other over the
// internet (not only through a relay: two PCs at home on global IPv6 count too), a PC let use this one also sees this
// screen while it drives it, even with "Share this screen" off (0.5.3: in its full-screen view at home too); and files dragged between the two are copied across.
// Every box that lets a PC in says so plainly.
export const INTERNET_SCREEN_LINE = 'A PC you let use this one also sees this PC’s screen while it does, even with screen sharing off: in its full-screen view (Alt+Shift and its number), and whenever your PCs are linked over the internet (some home networks do this).'

export function shareQuestion(allowed: string[] = []): OwnerQuestion {
  const names = allowed.map((n) => quotedName(n || 'your other PC'))
  const who = names.join(', ')
  if (!names.length) {
    return {
      title: 'Evani.Link',
      message: 'Share this PC’s mouse and keyboard with your linked PCs?',
      detail: 'This PC’s pointer can then move onto your linked PCs. It doesn’t let any other PC use this one: each PC needs its own Yes for that. Switch it off here, or press Ctrl+Alt+Esc, at any time.',
      yes: 'Yes, share',
      no: 'No'
    }
  }
  return {
    title: 'Evani.Link',
    message: `Share mouse and keyboard both ways with ${who}?`,
    detail: `Both ways: this PC’s pointer can move onto ${who}, and ${who} can move this PC’s pointer and type on it, because you already let ${names.length > 1 ? 'them' : 'it'} use this PC. ${INTERNET_SCREEN_LINE} Switch it off here, or press Ctrl+Alt+Esc, at any time.`,
    yes: 'Yes, share both ways',
    no: 'No'
  }
}

export function allowQuestion(name: string): OwnerQuestion {
  const n = name ? quotedName(name) : 'your other PC'
  return {
    title: 'Evani.Link',
    message: `Let ${n} use this PC with its mouse and keyboard?`,
    detail: `${n} will be able to move this PC’s pointer and type on it while sharing is on, and files dragged between the two PCs are copied across. ${INTERNET_SCREEN_LINE} Ctrl+Alt+Esc takes this PC back at any time.`,
    yes: 'Yes, let it',
    no: 'No'
  }
}

// The Windows box's buttons: No first. The Rust shell's box (rfd's TaskDialog, nDefaultButton 0) makes the FIRST
// button the default with the keyboard focus whatever defaultId says, so a stray Enter or Space lands on No; Esc and
// the close button answer No too (cancelId). Yes takes a deliberate click, or Tab then Enter.
export const OWNER_BOX_YES = 1
export function ownerBoxOptions(q: OwnerQuestion): { type: 'question'; title: string; message: string; detail: string; buttons: string[]; defaultId: number; cancelId: number; noLink: true } {
  return { type: 'question', title: q.title, message: q.message, detail: q.detail, buttons: [q.no, q.yes], defaultId: 0, cancelId: 0, noLink: true }
}
export function ownerBoxSaidYes(r: { response?: unknown } | null | undefined): boolean {
  return Number(r?.response) === OWNER_BOX_YES
}

// The plain line for each step that isn't a problem.
export function stepWords(v: LinkPairView): { title: string; text: string } {
  const other = v.peer?.name || 'your other PC'
  switch (v.step) {
    case 'busy':
      return { title: 'One moment…', text: '' }
    case 'showing':
      return { title: 'Type this code on your other PC', text: 'On your other PC open Settings › Evani Plus › Evani.Link and screen share, press “Link my other PC”, then “Already have a code? Type it”, and type this code.' }
    case 'entering':
      return { title: 'Looking for your other PC…', text: 'This takes a few seconds. Keep the code showing on the other PC.' }
    case 'checking':
      return { title: 'Checking the code…', text: `Found ${other}. Checking the code on both PCs.` }
    case 'confirm':
      return { title: v.peer?.name ? `Link with the other PC, ${quotedName(v.peer.name)}?` : 'Link with your other PC?', text: CONFIRM_CHECK }
    case 'waiting-other':
      return { title: `Waiting for ${other}`, text: `Now press Yes on ${other} too.` }
    case 'linked':
      return { title: `Linked with ${v.peer?.name || 'your other PC'}`, text: 'Last step: switch on the shared mouse and keyboard, and say where the other PC sits.' }
    case 'input':
      return { title: 'Mouse and keyboard', text: 'Move the pointer off the edge of this screen and it carries on on the other PC. Set the same on your other PC too.' }
    default:
      return { title: 'Link my other PC', text: 'Link this PC with your other PC, so one mouse and keyboard work on both. Both PCs need Evani.App with the same version, on the same network.' }
  }
}

// ---- The shared mouse and keyboard ----

export function sideWords(side: LinkPairSide, name: string): string {
  const n = name || 'Your other PC'
  switch (side) {
    case 'left':
      return `${n} is to the left of this screen`
    case 'right':
      return `${n} is to the right of this screen`
    case 'above':
      return `${n} is above this screen`
    case 'below':
      return `${n} is below this screen`
    default:
      return `Choose where ${n} sits`
  }
}

export const SIDE_LABEL: Record<Exclude<LinkPairSide, 'none'>, string> = { left: 'Left', right: 'Right', above: 'Above', below: 'Below' }

// GET /v1/input, for the window (no ids; peers in the agent's order, numbered).
export function inputOf(s: any): LinkPairInput {
  const side = (x: unknown): LinkPairSide => (['left', 'right', 'above', 'below'].includes(String(x)) ? (String(x) as LinkPairSide) : 'none')
  const peers: any[] = Array.isArray(s?.peers) ? s.peers : []
  return {
    enabled: s?.enabled === true,
    peers: peers.map((p, n) => ({ n, name: cleanName(p?.name) || 'Your other PC', side: side(p?.side), allowed: p?.allowed === true, linked: p?.linked === true, text: String(p?.text ?? '').slice(0, 200) })),
    text: String(s?.text ?? '').slice(0, 300),
    problem: String(s?.problem ?? '').slice(0, 300)
  }
}
