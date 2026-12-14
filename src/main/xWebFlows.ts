// What Evani.App does in a project's X page (src/main/xWeb.ts), step by step,
// through a small "driver": look at the page (scripts run in an isolated world,
// so the page's own scripts can't see or change them), click like a mouse and
// type like a keyboard (trusted input through the page's DevTools protocol
// connection), one step at a time at a human pace.
//
//   signIn       fill X's login form with the project's saved login, only on
//                X's own login page and only into the field that has focus;
//                a verification code, puzzle or unusual-login check is never
//                attempted: it comes back as "needs you"
//   readPosts    the home feed, your mentions or your own posts, a few at a time
//   publish      type an approved post (or reply) in X's composer, check the
//                text is exactly what was approved, attach media, then press
//                Post, after asking `stillApproved` one last time
//   showDraft    the same composer filling for a draft you want to post
//                yourself (Show draft), stopping before Post: you press it
//   judgeWatch   after Show draft: did the page show the post going out (X's
//                "sent" toast, the post request, or the new post on the page),
//                or was the box closed without posting?
//
// No Electron here: xWeb.ts gives the real driver; tests give a scripted one.
// The saved password only ever goes to driver.insertText, never into a script.

import {
  CHALLENGE_TEXT,
  canFillLogin,
  X_SEARCH_MAX,
  classifyPage,
  cleanFeedItems,
  cleanHandle,
  isXPage,
  parseStatusUrl,
  searchPath,
  textSimilarity,
  type XChallenge,
  type XFeedItem,
  type XPageKind,
  type XPageProbe
} from '../shared/xweb'

export interface XDriver {
  url(): string
  goto(url: string): Promise<void>
  // Runs `code` in an isolated world of the page's main frame and returns its value.
  eval<T = unknown>(code: string): Promise<T>
  // A trusted mouse click at viewport CSS pixels.
  click(x: number, y: number): Promise<void>
  // Trusted text input into the focused field.
  insertText(text: string): Promise<void>
  key(key: 'Enter' | 'Escape'): Promise<void>
  // Files for a file input (media for a post).
  setFiles(selectors: string[], files: string[]): Promise<void>
  sleep(ms: number): Promise<void>
}

export interface Pace {
  step: [number, number] // between steps
  key: [number, number] // between typed chunks
  scroll: [number, number] // between scrolls while reading
  poll: number // how often to look at the page while waiting
}

export const HUMAN_PACE: Pace = { step: [450, 1100], key: [35, 120], scroll: [700, 1400], poll: 350 }
export const FAST_PACE: Pace = { step: [5, 15], key: [0, 2], scroll: [20, 40], poll: 50 } // tests only

export interface FlowOptions {
  base: string
  pace: Pace
  random?: () => number
  timeoutScale?: number // tests shorten the waits
}

export type XFlowErrorCode = 'signed-out' | 'not-found' | 'mismatch' | 'timeout' | 'x-error' | 'cancelled' | 'not-x' | 'covered' | 'interrupted' | 'needs-you'

export class XFlowError extends Error {
  code: XFlowErrorCode
  constructor(code: XFlowErrorCode, message: string) {
    super(message)
    this.name = 'XFlowError'
    this.code = code
  }
}

const between = ([a, b]: [number, number], random: () => number) => Math.round(a + (b - a) * random())

// ---- Page scripts (constants or JSON-quoted values only: nothing secret) ----

// The sign-in boxes, in X's classic two-step form (/i/flow/login) and its newer
// one-page dialog (/i/jf/onboarding/web: "Email or username", then the password).
export const USERNAME = 'input[autocomplete~="username"], input[name="username_or_email"], input[name="username"]'
export const PASSWORD = 'input[type="password"]'

// Really visible: not inert, hidden, see-through or tiny (X keeps a hidden
// password box in its newer sign-in dialog until you've given the username).
const VISIBLE = `const visible = (el) => {
    if (!el || el.closest('[inert], [aria-hidden="true"]')) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) < 0.05) return false;
    }
    return true;
  };`

export const PROBE = `(() => {
  const q = (s) => document.querySelector(s);
  ${VISIBLE}
  // The side bar's profile link; in a narrow window X moves it to the drawer button.
  const profile = q('a[data-testid="AppTabBar_Profile_Link"]') || q('a[data-testid="DashButton_ProfileIcon_Link"]');
  const switcher = q('[data-testid="SideNav_AccountSwitcher_Button"]');
  let handle = '';
  if (profile) { const m = /^\\/([A-Za-z0-9_]{1,15})(?:[/?#]|$)/.exec(profile.getAttribute('href') || ''); if (m) handle = m[1]; }
  if (!handle && switcher) { const m = /@([A-Za-z0-9_]{1,15})/.exec(switcher.innerText || ''); if (m) handle = m[1]; }
  const signedIn = !!profile || !!switcher || !!q('a[data-testid="AppTabBar_Home_Link"]');
  const user = [...document.querySelectorAll(${JSON.stringify(USERNAME)})].find((el) => visible(el) && !el.disabled);
  const pass = [...document.querySelectorAll(${JSON.stringify(PASSWORD)})].find(visible);
  const ocf = q('input[data-testid="ocfEnterTextTextInput"]');
  const otp = q('input[autocomplete="one-time-code"]');
  const captcha = q('iframe[src*="arkoselabs"], iframe[id*="arkose" i], #arkose_iframe, iframe[title*="captcha" i], iframe[src*="captcha"]');
  const text = ((document.body && document.body.innerText) || '').slice(0, 4000);
  const signInPage = /^\\/(login|i\\/flow\\/|i\\/jf\\/)/.test(location.pathname);
  // Another box to fill in on a sign-in page: a code or an identity check.
  const other = signInPage && [...document.querySelectorAll('input:not([type=hidden]):not([type=password]):not([type=checkbox]):not([type=radio])')].find((el) => visible(el) && !el.matches(${JSON.stringify(USERNAME)}));
  let challenge = null;
  if (!signedIn) {
    if (captcha && visible(captcha)) challenge = 'captcha';
    else if (visible(ocf) || visible(otp)) challenge = /code/i.test(text) ? 'code' : 'verify';
    else if (other && /verification code|confirmation code|enter (the|your) code|check your (email|phone|inbox)|authenticat|two-factor|2fa/i.test(text)) challenge = 'code';
    else if (other && /unusual|suspicious|confirm (it.?s|your) (you|identity)|verify (it.?s|your)|phone (number )?or (user)?name/i.test(text)) challenge = 'verify';
    else if (/your account (is|has been) (locked|suspended)|account is temporarily locked/i.test(text)) challenge = 'locked';
  }
  const alertEl = q('[role="alert"]');
  const alert = alertEl ? (alertEl.innerText || '').trim().slice(0, 200) : '';
  return {
    url: location.href,
    signedIn,
    handle: handle || undefined,
    signedOutMarks: !!q('[data-testid="loginButton"], [data-testid="login"], a[href="/login"], a[href="/i/flow/login"]'),
    usernameField: !!user && !pass,
    passwordField: !!pass,
    challenge,
    alert: alert || undefined,
    composer: !!q('[data-testid="tweetTextarea_0"]')
  };
})()`

export interface ElementSpec {
  selector: string
  text?: string | string[] // the element's own text must be (one of) this (buttons)
  statusId?: string // inside the post with this id (digits)
  within?: string // inside this container
  enabled?: boolean // skip disabled buttons (default true)
  focus?: boolean // give it the keyboard directly instead (when a click didn't)
}

// Where to click an element (its centre, scrolled into view), or null. If
// something else is on top of that point (a cookie notice, a pop-up), it says
// so instead ({ covered: true }): a click there would press that instead.
export function rectScript(spec: ElementSpec): string {
  return `(() => {
  const spec = ${JSON.stringify({ ...spec, statusId: spec.statusId && /^\d{1,25}$/.test(spec.statusId) ? spec.statusId : undefined })};
  ${VISIBLE}
  let scope = document;
  if (spec.statusId) {
    const re = new RegExp('/status/' + spec.statusId + '(?:[/?#]|$)');
    const article = [...document.querySelectorAll('article[data-testid="tweet"]')].find((a) => {
      const t = a.querySelector('time');
      const link = t && t.closest('a');
      return !!link && re.test(link.getAttribute('href') || '');
    });
    if (!article) return null;
    scope = article;
  } else if (spec.within) {
    scope = document.querySelector(spec.within);
    if (!scope) return null;
  }
  const texts = spec.text === undefined ? null : [].concat(spec.text);
  const all = [...scope.querySelectorAll(spec.selector)].filter(visible);
  const el = texts ? all.find((b) => texts.includes((b.innerText || b.textContent || '').trim())) : all[0];
  if (!el) return null;
  if (spec.enabled !== false && (el.getAttribute('aria-disabled') === 'true' || el.disabled)) return null;
  el.scrollIntoView({ block: 'center', inline: 'center' });
  if (spec.focus) { el.focus(); return { focused: true }; }
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return null;
  const x = Math.round(r.left + Math.min(r.width / 2, 40));
  const y = Math.round(r.top + Math.min(r.height / 2, 16));
  const top = document.elementFromPoint(x, y);
  const mine = !!top && (top === el || el.contains(top) || top.contains(el) || (!!el.labels && [...el.labels].some((l) => l.contains(top))) || (!!top.closest && !!top.closest('label') && top.closest('label').contains(el)));
  return mine ? { x, y } : { covered: true };
})()`
}

// Whether the focused element is (inside) one matching `selector`, in the page itself (not a frame).
export const focusScript = (selector: string) => `(() => {
  const a = document.activeElement;
  if (!a || a === document.body || a.tagName === 'IFRAME') return false;
  return !!(a.matches(${JSON.stringify(selector)}) || a.closest(${JSON.stringify(selector)}));
})()`

const EDITOR = '[data-testid="tweetTextarea_0"]'
const DIALOG_EDITOR = `[role="dialog"] ${EDITOR}`
const POST_BUTTONS = ['[role="dialog"] [data-testid="tweetButton"]', '[data-testid="tweetButton"]', '[data-testid="tweetButtonInline"]']
const BUTTONS = 'button, [role="button"], input[type="submit"]'

export const EDITOR_TEXT = `(() => {
  const all = [...document.querySelectorAll('${EDITOR}')];
  const el = all.find((e) => e.closest('[role="dialog"]')) || all[0];
  return el ? el.innerText : null;
})()`

export const POST_BUTTON_READY = `(() => {
  const sels = ${JSON.stringify(POST_BUTTONS)};
  for (const s of sels) {
    const b = document.querySelector(s);
    if (b) return b.getAttribute('aria-disabled') !== 'true' && !b.disabled;
  }
  return false;
})()`

// After pressing Post: done once the composer has closed or X shows the "sent" toast.
export const POST_OUTCOME = `(() => {
  const link = document.querySelector('[data-testid="toast"] a[href*="/status/"]');
  const alertEl = document.querySelector('[role="alert"]');
  const alert = alertEl ? (alertEl.innerText || '').trim().slice(0, 200) : '';
  const dialogEditor = document.querySelector('${DIALOG_EDITOR}');
  const anyEditor = document.querySelector('${EDITOR}');
  const editorEmpty = !anyEditor || !(anyEditor.innerText || '').trim();
  return { link: link ? link.getAttribute('href') : null, alert, open: !!dialogEditor, editorEmpty };
})()`

export const ATTACHMENTS = `document.querySelectorAll('[data-testid="attachments"] img, [data-testid="attachments"] video, [data-testid="attachments"] [data-testid="tweetPhoto"]').length`

export const ARTICLE_COUNT = `document.querySelectorAll('article[data-testid="tweet"]').length`

export const SCROLL = `(() => { window.scrollBy(0, Math.round(window.innerHeight * 0.8)); return true; })()`

// The posts on the page, raw (checked again by cleanFeedItems).
export const EXTRACT = `(() => [...document.querySelectorAll('article[data-testid="tweet"]')].slice(0, 80).map((a) => {
  const time = a.querySelector('time');
  const link = time && time.closest('a');
  const name = a.querySelector('[data-testid="User-Name"]');
  const handleLink = name && [...name.querySelectorAll('a[href^="/"]')].find((x) => (x.textContent || '').trim().startsWith('@'));
  const textEl = a.querySelector('[data-testid="tweetText"]');
  const social = a.querySelector('[data-testid="socialContext"]');
  const metric = (id) => { const b = a.querySelector('[data-testid="' + id + '"]'); return b ? (b.getAttribute('aria-label') || b.innerText || '').trim() : ''; };
  return {
    href: link ? link.getAttribute('href') : '',
    author: name ? (name.innerText || '').split('\\n')[0] : '',
    handle: handleLink ? (handleLink.textContent || '').trim() : '',
    time: time ? time.getAttribute('datetime') : '',
    text: textEl ? textEl.innerText : '',
    context: social ? social.innerText : '',
    replies: metric('reply'),
    reposts: metric('retweet'),
    likes: metric('like'),
    media: !!a.querySelector('[data-testid="tweetPhoto"], [data-testid="videoPlayer"]')
  };
}))()`

// ---- Helpers ----

export async function probe(d: XDriver): Promise<XPageProbe | null> {
  try {
    return await d.eval<XPageProbe>(PROBE)
  } catch {
    return null
  }
}

async function waitFor<T>(d: XDriver, o: FlowOptions, check: () => Promise<T | null | undefined | false>, timeoutMs: number): Promise<T | null> {
  const limit = timeoutMs * (o.timeoutScale ?? 1)
  let waited = 0
  for (;;) {
    let value: T | null | undefined | false = null
    try {
      value = await check()
    } catch {
      // The page is between documents: look again.
    }
    if (value) return value
    if (waited >= limit) return null
    await d.sleep(o.pace.poll)
    waited += o.pace.poll
  }
}

async function waitKind(d: XDriver, o: FlowOptions, wanted: XPageKind[], timeoutMs: number, stopOnAlert = false): Promise<{ kind: XPageKind; page: XPageProbe | null }> {
  let last: XPageProbe | null = null
  let alertFor = 0 // ms an error message has been showing
  const found = await waitFor(
    d,
    o,
    async () => {
      last = await probe(d)
      const kind = classifyPage(last)
      if (wanted.includes(kind)) return { kind, page: last }
      // An error message that stays: wrong password, unknown account...
      if (stopOnAlert && last?.alert) {
        alertFor += o.pace.poll
        if (alertFor > 1500 * (o.timeoutScale ?? 1)) return { kind: 'loading' as XPageKind, page: last }
      } else alertFor = 0
      return null
    },
    timeoutMs
  )
  return found ?? { kind: classifyPage(last), page: last }
}

// Click it, if it's there and nothing covers it (a click on a cookie notice or
// pop-up would press that instead, so that's never done).
async function tryClick(d: XDriver, spec: ElementSpec): Promise<'clicked' | 'missing' | 'covered'> {
  const at = await d.eval<{ x: number; y: number; covered?: boolean } | null>(rectScript(spec)).catch(() => null)
  if (at?.covered) return 'covered'
  if (!at || !Number.isFinite(at.x) || !Number.isFinite(at.y)) return 'missing'
  await d.click(at.x, at.y)
  return 'clicked'
}

const COVERED = "Something on X's page is in the way (probably its cookie notice or a pop-up). Close it in the X tab, then try again. Nothing was posted."

async function clickOn(d: XDriver, spec: ElementSpec): Promise<boolean> {
  const r = await tryClick(d, spec)
  if (r === 'covered') throw new XFlowError('covered', COVERED)
  return r === 'clicked'
}

async function step(d: XDriver, o: FlowOptions): Promise<void> {
  await d.sleep(between(o.pace.step, o.random ?? Math.random))
}

// Text in small pieces (words, and long words split up), Enter for new lines.
export function typingChunks(text: string): string[] {
  const out: string[] = []
  text.split('\n').forEach((line, i) => {
    if (i > 0) out.push('\n')
    for (const piece of line.match(/\S+\s*|\s+/g) ?? []) {
      // By characters, not UTF-16 units: an emoji is never split in two.
      const chars = Array.from(piece)
      if (chars.length <= 6) out.push(piece)
      else for (let j = 0; j < chars.length; j += 4) out.push(chars.slice(j, j + 4).join(''))
    }
  })
  return out
}

// `still()` is asked before every piece: if the field lost the keyboard or the
// page went elsewhere (a click, a pop-up), typing stops there.
async function typeLikeAPerson(d: XDriver, o: FlowOptions, text: string, still: () => Promise<boolean>): Promise<void> {
  for (const chunk of typingChunks(text)) {
    if (!(await still().catch(() => false))) throw new XFlowError('interrupted', 'The page changed while Evani.App was typing, so it stopped.')
    if (chunk === '\n') await d.key('Enter')
    else await d.insertText(chunk)
    await d.sleep(between(o.pace.key, o.random ?? Math.random))
  }
}

const focusedIn = (d: XDriver, selector: string) => d.eval<boolean>(focusScript(selector)).catch(() => false)

// Give a box the keyboard: click it like a person; if the page didn't take that
// click (it happens right after a page loads), click once more, then focus it
// directly. 'focused' only when the box really has the keyboard.
async function focusField(d: XDriver, o: FlowOptions, spec: ElementSpec): Promise<'focused' | 'missing' | 'covered' | 'unfocused'> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await tryClick(d, spec)
    if (r !== 'clicked') return r
    if (await focusedIn(d, spec.selector)) return 'focused'
    await d.sleep(Math.max(150, o.pace.poll))
  }
  await d.eval(rectScript({ ...spec, focus: true })).catch(() => null)
  return (await focusedIn(d, spec.selector)) ? 'focused' : 'unfocused'
}

// Press the first of these buttons that's there (else Enter), and wait for the
// page to become one of `wanted`. If nothing happened (the page didn't take
// the press), press once more, only if the button is still there.
async function pressUntil(d: XDriver, o: FlowOptions, specs: ElementSpec[], wanted: XPageKind[], timeoutMs: number): Promise<{ kind: XPageKind; page: XPageProbe | null } | 'covered'> {
  const press = async (): Promise<'clicked' | 'missing' | 'covered'> => {
    for (const spec of specs) {
      const r = await tryClick(d, spec)
      if (r !== 'missing') return r
    }
    return 'missing'
  }
  const first = await press()
  if (first === 'covered') return 'covered'
  if (first === 'missing') await d.key('Enter')
  const soon = await waitKind(d, o, wanted, 4000, true)
  if (wanted.includes(soon.kind) || soon.page?.alert) return soon
  const again = await press()
  if (again === 'covered') return 'covered'
  return waitKind(d, o, wanted, timeoutMs, true)
}

const normal = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim()

// ---- Signing in ----

export type SignInResult =
  | { state: 'signed-in'; handle?: string }
  | { state: 'needs-you'; challenge: XChallenge; note: string }
  | { state: 'no-login' }
  | { state: 'failed'; note: string }

// Words from the page never carry the login: anything that looks like it (in
// any case) is hidden.
export function scrub(text: string | undefined, secrets: string[]): string {
  let t = (text ?? '').slice(0, 200)
  // Longest first, so the username inside a password doesn't break up the password.
  for (const s of [...secrets].sort((x, y) => y.length - x.length)) if (s && s.length >= 3) t = t.replace(new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[hidden]')
  return t
}

export async function signIn(d: XDriver, o: FlowOptions, login: () => { username: string; password: string } | null): Promise<SignInResult> {
  const first = await probe(d)
  if (classifyPage(first) === 'signed-in') return { state: 'signed-in', handle: first?.handle }
  const creds = login()
  if (!creds) return { state: 'no-login' }
  const secrets = [creds.username, creds.password]
  const needsYou = (challenge: XChallenge): SignInResult => ({ state: 'needs-you', challenge, note: CHALLENGE_TEXT[challenge] })
  const notX = (): SignInResult => ({ state: 'failed', note: "The login page isn't X's own page, so the saved login wasn't used." })
  // Before every piece typed: still X's own sign-in page, still that box.
  const stillIn = (selector: string) => async () => canFillLogin(d.url(), o.base) && (await focusedIn(d, selector))

  try {
    if (!canFillLogin(d.url(), o.base)) await d.goto(`${o.base}/i/flow/login`)
    let { kind, page } = await waitKind(d, o, ['login-username', 'login-password', 'challenge', 'signed-in'], 25_000)

    if (kind === 'login-username') {
      if (!canFillLogin(d.url(), o.base)) return notX()
      await step(d, o)
      const box = await focusField(d, o, { selector: USERNAME })
      if (box === 'covered') return needsYou('blocked')
      if (box === 'missing') return { state: 'failed', note: "Couldn't find the username box on X's login page." }
      if (box === 'unfocused') return { state: 'failed', note: "The username box didn't take the keyboard." }
      await typeLikeAPerson(d, o, creds.username, stillIn(USERNAME))
      await step(d, o)
      // Next (the classic form) or Continue (the newer dialog); else Enter.
      const after = await pressUntil(d, o, [{ selector: BUTTONS, text: ['Next', 'Continue', 'Log in', 'Sign in'] }], ['login-password', 'challenge', 'signed-in'], 25_000)
      if (after === 'covered') return needsYou('blocked')
      ;({ kind, page } = after)
    }

    if (kind === 'login-password') {
      if (!canFillLogin(d.url(), o.base)) return notX()
      await step(d, o)
      const box = await focusField(d, o, { selector: PASSWORD })
      if (box === 'covered') return needsYou('blocked')
      if (box === 'missing') return { state: 'failed', note: "Couldn't find the password box on X's login page." }
      // Only into X's own password box, in the page itself (not a frame).
      if (box === 'unfocused') return { state: 'failed', note: "The password box didn't take the keyboard, so nothing was typed." }
      await typeLikeAPerson(d, o, creds.password, stillIn(PASSWORD))
      await step(d, o)
      const after = await pressUntil(
        d,
        o,
        [{ selector: '[data-testid="LoginForm_Login_Button"]' }, { selector: BUTTONS, text: ['Log in', 'Sign in', 'Continue', 'Next'] }],
        ['signed-in', 'challenge'],
        30_000
      )
      if (after === 'covered') return needsYou('blocked')
      ;({ kind, page } = after)
      if (kind === 'signed-in') return { state: 'signed-in', handle: page?.handle }
      if (kind === 'challenge' && page?.challenge) return needsYou(page.challenge)
      const said = scrub(page?.alert, secrets)
      if (said) return { state: 'failed', note: `X said: ${said}` }
      // Still on X's sign-in pages, with something Evani.App doesn't know: yours to finish.
      if (canFillLogin(d.url(), o.base)) return needsYou('unknown')
    }

    if (kind === 'signed-in') return { state: 'signed-in', handle: page?.handle }
    if (kind === 'challenge' && page?.challenge) return needsYou(page.challenge)
    const said = scrub(page?.alert, secrets)
    return { state: 'failed', note: said ? `X said: ${said}` : 'Signing in to X did not finish. Try signing in by hand in the X tab.' }
  } catch (e) {
    // Typing stopped because the page changed: nothing more was typed.
    if ((e as XFlowError)?.code === 'interrupted') return { state: 'failed', note: (e as Error).message }
    throw e
  }
}

// ---- Reading ----

export type ReadWhich = 'feed' | 'mentions' | 'mine' | 'profile' | 'search'

// For 'profile' (another account's posts) and 'search' (recent posts for a search, or the top ones).
export interface ReadTarget {
  handle?: string
  query?: string
  top?: boolean
}

export async function readPosts(
  d: XDriver,
  o: FlowOptions,
  which: ReadWhich,
  count: number,
  read: ReadTarget = {}
): Promise<{ items: XFeedItem[]; handle?: string; returnTo?: string }> {
  // Checked before touching the page: only a real handle, or a sensible search.
  const other = which === 'profile' ? cleanHandle(read.handle) : null
  if (which === 'profile' && !other) throw new XFlowError('not-found', "That isn't an X handle (letters, digits and _ only, e.g. threejs).")
  const search = which === 'search' ? searchPath(read.query, read.top) : null
  if (which === 'search' && !search) throw new XFlowError('not-found', `Give a search of 1 to ${X_SEARCH_MAX} characters.`)
  const page = await probe(d)
  if (classifyPage(page) !== 'signed-in') throw new XFlowError('signed-out', 'Not signed in to X in this project. Call x_sign_in first (or ask the user to sign in in the X tab).')
  const handle = page?.handle
  if (which === 'mine' && !handle) throw new XFlowError('not-found', "Couldn't tell which account is signed in.")
  const path =
    which === 'feed' ? '/home' : which === 'mentions' ? '/notifications/mentions' : which === 'profile' ? `/${other}` : which === 'search' ? search! : `/${handle}`
  const target = `${o.base}${path}`
  const before = d.url()
  const here = (() => {
    if (which === 'search') return false // always a fresh search
    try {
      return new URL(before).pathname.replace(/\/$/, '') === path
    } catch {
      return false
    }
  })()
  if (!here) await d.goto(target)
  const loaded = await waitFor(d, o, async () => (await d.eval<number>(ARTICLE_COUNT)) > 0, 15_000)
  const items: XFeedItem[] = []
  if (loaded) {
    const seen = new Set<string>()
    for (let scrolls = 0; scrolls <= 8 && items.length < count; scrolls++) {
      if (scrolls) {
        await d.eval(SCROLL)
        await d.sleep(between(o.pace.scroll, o.random ?? Math.random))
      }
      const raw = await d.eval<unknown>(EXTRACT).catch(() => [])
      let fresh = cleanFeedItems(raw, 80, o.base, seen)
      if (which === 'mine') fresh = fresh.filter((p) => p.handle.toLowerCase() === handle!.toLowerCase() && !/reposted/i.test(p.context ?? ''))
      items.push(...fresh.slice(0, count - items.length))
    }
  }
  return { items, handle, ...(!here && isXPage(before, o.base) ? { returnTo: before } : {}) }
}

// ---- Publishing an approved post ----

export interface PublishInput {
  kind: 'post' | 'reply'
  text: string
  media: string[]
  replyTo?: string // the post's address (replies)
}

// Close the composer without posting. X then asks "Save post?": Discard is its
// cancel button (Save would keep it in X's unsent posts).
async function discardComposer(d: XDriver, o: FlowOptions): Promise<void> {
  try {
    await d.key('Escape')
    await step(d, o)
    await tryClick(d, { selector: '[data-testid="confirmationSheetCancel"]' })
  } catch {
    // Best effort: the composer stays for you to close.
  }
}

// Open X's post box (or the reply box under the post), type the text exactly,
// check it, and attach the media. It never presses Post: publish does that
// after it, and Show draft leaves it to you. `media`: 'required' (publish:
// nothing is posted without them) or 'best-effort' (Show draft: the text stays
// and you're told which files to add yourself).
async function fillComposer(d: XDriver, o: FlowOptions, input: PublishInput, media: 'required' | 'best-effort'): Promise<{ mediaMissing: string[] }> {
  if (input.kind === 'reply') {
    const target = parseStatusUrl(input.replyTo ?? '', o.base)
    if (!target) throw new XFlowError('not-found', "That isn't the address of a post on X.")
    await d.goto(target.url)
    const there = await waitFor(d, o, () => d.eval<{ x: number; y: number } | null>(rectScript({ selector: '[data-testid="reply"]', statusId: target.id })), 20_000)
    if (!there) throw new XFlowError('not-found', "Couldn't find that post on X (deleted, or not visible to this account). Nothing was posted.")
    await step(d, o)
    if (!(await clickOn(d, { selector: '[data-testid="reply"]', statusId: target.id }))) throw new XFlowError('not-found', "Couldn't open the reply box. Nothing was posted.")
  } else {
    await d.goto(`${o.base}/compose/post`)
  }
  const editorSpec: ElementSpec = { selector: EDITOR, within: '[role="dialog"]' }
  const editor = await waitFor(d, o, async () => (await d.eval(rectScript(editorSpec))) || (await d.eval(rectScript({ selector: EDITOR }))), 20_000)
  if (!editor) throw new XFlowError('not-found', "X's post box didn't open. Nothing was posted.")
  await step(d, o)
  let box = await focusField(d, o, editorSpec)
  if (box === 'missing') box = await focusField(d, o, { selector: EDITOR })
  if (box === 'covered') throw new XFlowError('covered', COVERED)
  if (box === 'missing') throw new XFlowError('not-found', "Couldn't click into X's post box. Nothing was posted.")
  if (box === 'unfocused') throw new XFlowError('not-found', "X's post box didn't take the keyboard. Nothing was posted.")
  try {
    await typeLikeAPerson(d, o, input.text, () => focusedIn(d, EDITOR))
  } catch {
    await discardComposer(d, o)
    throw new XFlowError('interrupted', "X's post box lost the keyboard while Evani.App was typing, so it stopped. Nothing was posted.")
  }
  await step(d, o)

  // Exactly what was approved, or nothing.
  const typed = await d.eval<string | null>(EDITOR_TEXT).catch(() => null)
  if (normal(typed) !== normal(input.text)) {
    await discardComposer(d, o)
    throw new XFlowError('mismatch', "The text in X's post box didn't match the approved text, so it wasn't posted.")
  }

  if (input.media.length) {
    let attached: boolean | null = null
    try {
      await d.setFiles(['[role="dialog"] input[data-testid="fileInput"]', 'input[data-testid="fileInput"]'], input.media)
      attached = await waitFor(d, o, async () => (await d.eval<number>(ATTACHMENTS)) >= input.media.length, 60_000)
    } catch (e) {
      if (media === 'required') throw e
    }
    if (!attached) {
      if (media === 'best-effort') return { mediaMissing: [...input.media] }
      await discardComposer(d, o)
      throw new XFlowError('timeout', "X didn't take the media. Nothing was posted.")
    }
  }
  return { mediaMissing: [] }
}

// The draft in X's post box for you: signed in (else 'signed-out'; a code or
// check X asks for is 'needs-you'), the box open with the text exactly as
// drafted, media attached where X takes them. Post is never pressed here.
export async function showDraft(d: XDriver, o: FlowOptions, input: PublishInput): Promise<{ mediaMissing: string[] }> {
  const { kind, page } = await waitKind(d, o, ['signed-in', 'challenge', 'signed-out', 'login-username', 'login-password'], 15_000)
  if (kind === 'challenge' && page?.challenge) throw Object.assign(new XFlowError('needs-you', CHALLENGE_TEXT[page.challenge]), { challenge: page.challenge })
  if (kind !== 'signed-in') throw new XFlowError('signed-out', 'Not signed in to X in this project.')
  return fillComposer(d, o, input, 'best-effort')
}

export async function publish(d: XDriver, o: FlowOptions, input: PublishInput, stillApproved: () => boolean): Promise<{ url?: string }> {
  const page = await probe(d)
  if (classifyPage(page) !== 'signed-in') throw new XFlowError('signed-out', 'Not signed in to X in this project, so nothing was posted. Sign in in the X tab, then approve it again.')
  await fillComposer(d, o, input, 'required')

  const ready = await waitFor(d, o, () => d.eval<boolean>(POST_BUTTON_READY), input.media.length ? 180_000 : 30_000)
  if (!ready) {
    await discardComposer(d, o)
    throw new XFlowError('timeout', "X's Post button didn't become available (the text may be too long for this account). Nothing was posted.")
  }
  await step(d, o)
  if (!stillApproved()) {
    await discardComposer(d, o)
    throw new XFlowError('cancelled', 'It was cancelled before it was sent. Nothing was posted.')
  }
  const pressPost = async (): Promise<boolean> => {
    for (const selector of POST_BUTTONS) if (await clickOn(d, { selector })) return true
    return false
  }
  if (!(await pressPost())) throw new XFlowError('not-found', "Couldn't press X's Post button. Nothing was posted.")

  const settled = async () => {
    const r = await d.eval<{ link: string | null; alert: string; open: boolean; editorEmpty: boolean }>(POST_OUTCOME)
    if (r.link) return r
    if (r.alert && /went wrong|already said|try again|limit|not allowed|failed/i.test(r.alert)) return r
    if (!r.open && r.editorEmpty) return r
    return null
  }
  let outcome = await waitFor(d, o, settled, 4000)
  if (!outcome) {
    // Nothing happened: the page may not have taken the press (right after it loaded). Press
    // once more only if the composer is exactly as it was: still open, the same approved
    // text, and Post still available (X disables it the moment a post is on its way).
    const unchanged = (await d.eval<boolean>(POST_BUTTON_READY).catch(() => false)) && normal(await d.eval<string | null>(EDITOR_TEXT).catch(() => null)) === normal(input.text)
    if (unchanged && stillApproved()) await pressPost()
    outcome = await waitFor(d, o, settled, 30_000)
  }
  if (!outcome) throw new XFlowError('timeout', "X didn't confirm the post. Check the X tab before trying again: it may or may not have been sent.")
  if (!outcome.link && outcome.alert && /went wrong|already said|try again|limit|not allowed|failed/i.test(outcome.alert)) throw new XFlowError('x-error', `X said: ${outcome.alert}`)
  const link = outcome.link ? parseStatusUrl(new URL(outcome.link, o.base).href, o.base) : null
  return link ? { url: link.url } : {}
}

// ---- After Show draft: watching for you to post it ----

// What the page shows, looked at every second or so in the isolated world (it
// only reads). The post box: X's dialog, or the page's own box with text in it.
export const WATCH_LOOK = `(() => {
  const dialogEditor = document.querySelector('${DIALOG_EDITOR}');
  const anyEditor = document.querySelector('${EDITOR}');
  const editor = dialogEditor || anyEditor;
  const text = editor ? editor.innerText : null;
  const toast = document.querySelector('[data-testid="toast"]');
  const link = toast && toast.querySelector('a[href*="/status/"]');
  const posts = [...document.querySelectorAll('article[data-testid="tweet"]')].slice(0, 30).map((a) => {
    const time = a.querySelector('time');
    const l = time && time.closest('a');
    const t = a.querySelector('[data-testid="tweetText"]');
    return { href: l ? l.getAttribute('href') || '' : '', text: t ? t.innerText : '', time: time ? time.getAttribute('datetime') || '' : '' };
  });
  return {
    url: location.href,
    composerOpen: !!dialogEditor || (!!anyEditor && !!(anyEditor.innerText || '').trim()),
    text,
    sent: !!toast && /was sent/i.test(toast.innerText || ''),
    link: link ? link.getAttribute('href') : null,
    posts
  };
})()`

export interface WatchLook {
  url: string
  composerOpen: boolean
  text: string | null // what the post box shows
  sent: boolean // X's "Your post was sent" toast
  link: string | null // its View link
  posts: { href: string; text: string; time: string }[] // posts on the page
}

export interface WatchTiming {
  closedGraceMs: number // the box closed with nothing sent: wait this long for the post request or toast before giving up
  linkWaitMs: number // sent: wait this long for the post's link
  maxMs: number // stop watching after this (the draft stays waiting)
}

export const WATCH_TIMING: WatchTiming = { closedGraceMs: 8000, linkWaitMs: 6000, maxMs: 15 * 60_000 }

export interface PostWatch {
  text: string // the draft as shown
  handle?: string // the account the page is signed in to
  since: number
  known: string[] // posts already on the page when the watch began (addresses)
  sawComposer: boolean
  lastText?: string // what the box last showed (you may have edited it)
  closedAt?: number
  sentAt?: number // the "sent" toast appeared
  networkAt?: number // the page's request that sends a post finished
}

export type WatchVerdict =
  | { done: 'posted'; url?: string; text: string; edited: boolean; how: 'network' | 'toast' | 'page' }
  | { done: 'closed' }
  | { done: 'timeout' }

export function newPostWatch(text: string, handle: string | undefined, since: number, look: WatchLook | null, base: string): PostWatch {
  const known = (look?.posts ?? []).map((p) => statusOf(p.href, base)?.url).filter((u): u is string => !!u)
  return { text, ...(handle ? { handle } : {}), since, known, sawComposer: !!look?.composerOpen, ...(look?.composerOpen && look.text !== null ? { lastText: look.text } : {}) }
}

const statusOf = (href: string, base: string) => {
  try {
    return parseStatusUrl(new URL(href, base).href, base)
  } catch {
    return null
  }
}

// One look at the page (null: it didn't answer, e.g. between pages), and what
// it means. Updates `w`. Posted: X said it was sent, or the post request went
// out and the box closed, or a new post of the account's with (nearly) the
// same words is on the page. Edits of yours still count as this draft.
export function judgeWatch(w: PostWatch, look: WatchLook | null, now: number, t: WatchTiming, base: string): WatchVerdict | null {
  if (look) {
    if (look.composerOpen) {
      w.sawComposer = true
      w.closedAt = undefined
      if (look.text !== null) w.lastText = look.text
    } else if (w.sawComposer && w.closedAt === undefined) w.closedAt = now
    if (look.sent && w.sentAt === undefined) w.sentAt = now
  }
  const typed = w.lastText ?? w.text
  const edited = normal(typed) !== normal(w.text)
  const posted = (how: 'network' | 'toast' | 'page', url?: string): WatchVerdict => ({ done: 'posted', ...(url ? { url } : {}), text: typed, edited, how })
  const toastUrl = look?.link ? statusOf(look.link, base)?.url : undefined
  const onPage = look?.posts.find((p) => {
    const s = statusOf(p.href, base)
    if (!s || w.known.includes(s.url)) return false
    if (w.handle && s.handle.toLowerCase() !== w.handle.toLowerCase()) return false
    const at = Date.parse(p.time)
    if (Number.isFinite(at) && at < w.since - 60_000) return false
    return textSimilarity(p.text, typed) >= 0.5 || textSimilarity(p.text, w.text) >= 0.5
  })
  const pageUrl = onPage ? statusOf(onPage.href, base)?.url : undefined
  const sentAt = w.sentAt ?? (w.networkAt !== undefined && look && !look.composerOpen ? w.networkAt : undefined)
  if (sentAt !== undefined) {
    const url = toastUrl ?? pageUrl
    if (url || now - sentAt >= t.linkWaitMs) return posted(w.sentAt !== undefined ? 'toast' : 'network', url)
    return null
  }
  if (pageUrl) return posted('page', pageUrl)
  if (now - w.since >= t.maxMs) return { done: 'timeout' }
  if (w.closedAt !== undefined && w.networkAt === undefined && now - w.closedAt >= t.closedGraceMs) return { done: 'closed' }
  return null
}
