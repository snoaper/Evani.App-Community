// browser_make_image (src/shared/googlePictures.ts): one call makes a picture with Google AI Mode in a tab of its
// own in the project's Browser tab, hidden (never the active tab, so nothing shows over the user's page and nothing
// takes focus), and saves the full-size picture into the project. No Electron: the page is reached through `deps.page`
// (googlePictureDesk.ts wires it to browser.ts, the same path the browser_* tools use, so the hidden-tab keep-running
// of browserPages.ts covers it), and tests/googlePicture.test.mjs drives it against a fake page.
//
// The steps, each sent as soon as the page is ready for it, finished-ness read from the page (no fixed sleeps):
//   1. open its tab on AI Mode with the style as the first turn (in the address: no typing round before it)
//   2. stop at once on a consent page, a bot check or a signed-out page, saying what appeared
//   3. the template: chosen in the page's own file field (or pasted into the box when it has none), then its turn
//   4. the request; wait for a new big picture and for the answer to stop changing
//   5. read the picture's own bytes (what Google sent, full size), save, read Google's words, close its tab
// One picture at a time on this PC and GOOGLE_PICTURE_LIMITS.perHour an hour; it never retries by itself.

import path from 'node:path'
import { generatedImageFileName, imageNameWords } from '../shared/generatedImages'
import {
  GOOGLE_AI_MODE_URL,
  GOOGLE_PICTURE_LIMITS,
  GOOGLE_TEXT,
  QUIET_MS,
  capText,
  pageStateOf,
  pictureExt,
  resultText,
  saveFolderOf,
  settledSince,
  stepTexts,
  stopTextOf,
  type PageSnapshot
} from '../shared/googlePictures'

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
export type OpResult = { text: string; isError?: boolean }

export interface GooglePage {
  open(url: string): { key: string } | { error: string } // a new tab that is never made the active one
  op(key: string, op: Record<string, unknown>): Promise<OpResult> // a browser_* page request on that tab only
  close(key: string): void
}

export interface GooglePictureDeps {
  on(): boolean // the Settings switch
  siteRefusal(url: string): string | null // the AI's browser policy: off or blocked (a site card is not asked: the switch is the OK)
  projectPath(projectId: string): string | null
  page: GooglePage
  files: {
    realpath(p: string): string
    isFile(p: string): boolean
    size(p: string): number
    read(p: string): Uint8Array
    exists(p: string): boolean
    write(p: string, bytes: Uint8Array): void // makes its folder
  }
  fetchUrl?(url: string): Promise<{ bytes: Uint8Array; type?: string } | null> // a picture the page couldn't read itself
  now(): number
  sleep(ms: number): Promise<void>
  log?(line: string): void
}

// ---- One at a time on this PC, and the hourly cap ----

export function createGoogleLimiter(perHour: number = GOOGLE_PICTURE_LIMITS.perHour) {
  let running = false
  let starts: number[] = []
  return {
    start(now: number): { ok: true; done: () => void } | { ok: false; text: string } {
      if (running) return { ok: false, text: GOOGLE_TEXT.busy }
      starts = starts.filter((t) => now - t < 3_600_000)
      if (starts.length >= perHour) return { ok: false, text: capText(perHour, Math.ceil((starts[0] + 3_600_000 - now) / 60_000)) }
      running = true
      starts.push(now)
      let ended = false
      return {
        ok: true,
        done: () => {
          if (ended) return
          ended = true
          running = false
        }
      }
    },
    get running() {
      return running
    }
  }
}

export type GoogleLimiter = ReturnType<typeof createGoogleLimiter>

// ---- The page scripts (run in Google's page through the browser_eval path) ----

// What the page shows now, and marks: the message box (data-evani-box), big pictures (data-evani-pic), the file field (data-evani-file).
export const SNAPSHOT = `(() => {
  const q = (s) => Array.from(document.querySelectorAll(s));
  const vis = (el) => { if (!el || !el.getBoundingClientRect) return false; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
  const text = (document.body && document.body.innerText) || '';
  const tail = text.slice(-600);
  const signedIn = q('a[href*="accounts.google.com/SignOutOptions"], [aria-label^="Google Account"], a[aria-label*="Google Account"]').length > 0;
  const signInLink = q('a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/v3/signin"], a[href*="accounts.google.com/signin"]').some(vis);
  const consentForm = location.hostname.indexOf('consent.') === 0 || q('form[action*="consent.google"]').length > 0 || (/Before you continue to Google/i.test(text) && /Accept all|Reject all/i.test(text));
  const captcha = q('iframe[src*="recaptcha"], iframe[title*="reCAPTCHA"], #captcha-form, form[action*="/sorry/"]').length > 0;
  const unusualText = /unusual traffic|I'm not a robot|not a robot/i.test(text.slice(0, 6000));
  const asks = q('textarea[aria-label="Ask anything"]').filter(vis);
  const boxes = asks.length ? asks : q('textarea, [contenteditable="true"][role="textbox"], div[contenteditable="true"]').filter((el) => vis(el) && !el.closest('[aria-hidden="true"]'));
  const box = boxes[boxes.length - 1];
  q('[data-evani-box]').forEach((el) => { if (el !== box) el.removeAttribute('data-evani-box'); });
  if (box) box.setAttribute('data-evani-box', '1');
  const boxOk = !!box && !box.disabled && box.getAttribute('aria-disabled') !== 'true';
  const send = q('button[aria-label="Send"]').filter(vis).pop();
  q('[data-evani-send]').forEach((el) => { if (el !== send) el.removeAttribute('data-evani-send'); });
  if (send) send.setAttribute('data-evani-send', '1');
  const busy = q('button[aria-label*="Stop" i], [aria-label*="Stop generating" i], [role="progressbar"]').some(vis) || /(Creating|Generating|Making) (your |the |an |a )?(image|picture)/i.test(tail);
  let n = window.__evaniPicN || 0;
  const pictures = q('img').filter((i) => i.complete && i.naturalWidth >= 256 && i.naturalHeight >= 256 && (vis(i) || /AI generated image/i.test(i.alt || '')) && !i.closest('header, [role="banner"]')).map((i) => { if (!i.dataset.evaniPic) { n += 1; i.dataset.evaniPic = 'p' + n; } const src = i.currentSrc || i.src || ''; return { id: i.dataset.evaniPic, w: i.naturalWidth, h: i.naturalHeight, made: /AI generated image/i.test(i.alt || ''), data: src.indexOf('data:') === 0 }; });
  window.__evaniPicN = n;
  return JSON.stringify({ url: location.href, title: document.title, ready: document.readyState !== 'loading', signedIn, signInLink, consentForm, captcha, unusualText, box: boxOk, busy, textLen: text.length, pictures, attached: q('img[src^="blob:"], img[src^="data:image"]').filter(vis).length, sendButton: !!send });
})()`

// Attaching the template the way a person does (Add files, then Add images), with the page's file chooser caught:
// when the page asks a file field to open, it gets id evani-file-in (and joins the page if it was loose) instead of
// opening a window, so the file is chosen in it directly (browser_act upload's path). Marks the Add files button.
export const ARM_ATTACH = `(() => {
  if (!window.__evaniArmed) {
    window.__evaniArmed = true;
    const own = HTMLInputElement.prototype.click;
    HTMLInputElement.prototype.click = function () {
      if (this.type === 'file') { this.id = 'evani-file-in'; if (!this.isConnected) { this.style.display = 'none'; document.body.appendChild(this); } return; }
      return own.apply(this, arguments);
    };
  }
  const btn = Array.from(document.querySelectorAll('button, [role="button"]')).filter((b) => /add files|add image|upload/i.test(b.getAttribute('aria-label') || '')).pop();
  document.querySelectorAll('[data-evani-attach]').forEach((e) => e.removeAttribute('data-evani-attach'));
  if (!btn || btn.tagName === 'LABEL' || btn.querySelector('input[type="file"]')) return 'none';
  btn.setAttribute('data-evani-attach', '1');
  return 'armed';
})()`

// The menu's "Add images" item, marked (never one that is a file field or its label itself: that would open a window).
export const MARK_ADD_IMAGES = `(() => {
  const items = Array.from(document.querySelectorAll('[role="menuitem"], [role="option"], li, button, [role="button"], div[tabindex]')).filter((el) => /^\\s*(add|upload) (images?|photos?)\\s*$/i.test(el.innerText || '') && el.getBoundingClientRect().height > 0);
  const item = items.pop();
  document.querySelectorAll('[data-evani-addimg]').forEach((e) => e.removeAttribute('data-evani-addimg'));
  if (!item || item.tagName === 'LABEL' || item.tagName === 'INPUT' || item.querySelector('input[type="file"], label')) return 'none';
  item.setAttribute('data-evani-addimg', '1');
  return 'found';
})()`
export const HAS_FILE_FIELD = `(() => (document.getElementById('evani-file-in') ? 'found' : 'none'))()`

// The template's bytes, pasted into the box as a picture (for a page with no file field). Sent in pieces first.
export const pastePiece = (piece: string, first: boolean) => `(() => { window.__evaniTpl = ${first ? "''" : 'window.__evaniTpl'} + ${JSON.stringify(piece)}; return window.__evaniTpl.length; })()`
export const pasteTemplate = (name: string, type: string) => `(() => {
  const b64 = window.__evaniTpl || ''; window.__evaniTpl = '';
  const bin = atob(b64); const bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const file = new File([bytes], ${JSON.stringify(name)}, { type: ${JSON.stringify(type)} });
  const box = document.querySelector('[data-evani-box]'); if (!box) return 'no box';
  const dt = new DataTransfer(); dt.items.add(file);
  box.focus();
  box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  return 'pasted';
})()`

// The picture's own bytes (full size, as Google sent them), kept in the page for reading in pieces.
export const holdPicture = (id: string) => `(async () => {
  const img = document.querySelector('img[data-evani-pic=${JSON.stringify(id)}]');
  if (!img) return JSON.stringify({ error: 'The picture went away before it could be saved.' });
  const src = img.currentSrc || img.src;
  try {
    const r = await fetch(src, { credentials: 'include' });
    if (!r.ok) throw new Error('status ' + r.status);
    const b = await r.blob();
    const data = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result)); fr.onerror = () => rej(fr.error); fr.readAsDataURL(b); });
    window.__evaniOut = data.slice(data.indexOf(',') + 1);
    return JSON.stringify({ len: window.__evaniOut.length, type: b.type, w: img.naturalWidth, h: img.naturalHeight });
  } catch (e) {
    return JSON.stringify({ url: /^https?:/.test(src) ? src : '', w: img.naturalWidth, h: img.naturalHeight, error: String(e && e.message || e) });
  }
})()`
export const PIECE = 19_000 // under the eval answer's 20 000-character cap (browserAgentCore.ts CAP.evalResult)
export const readPiece = (at: number) => `(() => (window.__evaniOut || '').slice(${at}, ${at + PIECE}))()`
export const DROP_PICTURE = `(() => { window.__evaniOut = ''; return 'ok'; })()`

// Google's words after the request (its reply), at most 1200 characters.
export const replyAfter = (anchor: string) => `(() => {
  const text = (document.body && document.body.innerText) || '';
  const at = text.lastIndexOf(${JSON.stringify(anchor)});
  const rest = (at >= 0 ? text.slice(at + ${anchor.length}) : text.slice(-1500)).replace(/AI Mode response is ready[\\s\\S]*$/, '');
  return rest.replace(/\\s+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 1200);
})()`

// ---- The run ----

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })
const TEMPLATE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }
const TEMPLATE_MAX = 10 * 1024 * 1024
const PASTE_PIECE = 45_000 // under the eval code's 50 000-character cap
const POLL_MS = 250

class Stop extends Error {
  readonly answer: ToolResult
  constructor(answer: ToolResult) {
    super('stop')
    this.answer = answer
  }
}

export interface GoogleArgs {
  style: string
  request: string
  template?: string
  save_to?: string
}

export function parseGoogleArgs(raw: unknown): GoogleArgs | { error: string } {
  const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const style = typeof a.style === 'string' ? a.style.trim() : ''
  const request = typeof a.request === 'string' ? a.request.trim() : ''
  if (!style) return { error: 'Say the art style first (style): Google is told the style before anything else.' }
  if (!request) return { error: 'Say what the picture should be (request).' }
  if (style.length > 4000 || request.length > 8000) return { error: 'The style or the request is too long (style up to 4000 characters, request up to 8000).' }
  if (a.template !== undefined && (typeof a.template !== 'string' || !a.template.trim())) return { error: 'template must be a path to a picture inside the project.' }
  if (a.save_to !== undefined && typeof a.save_to !== 'string') return { error: 'save_to must be a folder inside the project, like generated-images/my-sheet.' }
  return { style, request, ...(typeof a.template === 'string' ? { template: a.template.trim() } : {}), ...(typeof a.save_to === 'string' && a.save_to.trim() ? { save_to: a.save_to.trim() } : {}) }
}

// A template inside the project: its real path and type, or why not.
export function resolveTemplate(files: GooglePictureDeps['files'], root: string, rel: string): { abs: string; type: string } | { error: string } {
  let realRoot: string
  let abs: string
  try {
    realRoot = files.realpath(root)
    abs = files.realpath(path.resolve(realRoot, rel))
  } catch {
    return { error: `There is no file "${rel}" in the project folder.` }
  }
  const inside = path.relative(realRoot, abs)
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return { error: `"${rel}" is outside the project folder. Give a picture inside it.` }
  if (!files.isFile(abs)) return { error: `"${rel}" isn’t a file.` }
  const type = TEMPLATE_TYPES[path.extname(abs).toLowerCase()]
  if (!type) return { error: `"${rel}" isn’t a PNG, JPEG or WebP picture.` }
  if (files.size(abs) > TEMPLATE_MAX) return { error: `"${rel}" is over 10 MB; give a smaller picture.` }
  return { abs, type }
}

const b64ToBytes = (b64: string): Uint8Array => new Uint8Array(Buffer.from(b64, 'base64'))
const bytesToB64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')

export async function makeGooglePicture(deps: GooglePictureDeps, limiter: GoogleLimiter, projectId: string, raw: unknown, signal?: AbortSignal): Promise<ToolResult> {
  if (!deps.on()) return text(GOOGLE_TEXT.off, true)
  const args = parseGoogleArgs(raw)
  if ('error' in args) return text(args.error, true)
  const refused = deps.siteRefusal(GOOGLE_AI_MODE_URL)
  if (refused) return text(refused, true)
  const root = deps.projectPath(projectId)
  if (!root) return text('This project isn’t open in Evani.App.', true)
  const template = args.template ? resolveTemplate(deps.files, root, args.template) : null
  if (template && 'error' in template) return text(template.error, true)
  const words = imageNameWords(args.request)
  const folder = saveFolderOf(args.save_to, words)
  if (!folder) return text('save_to must be a folder inside the project with no hidden (".") parts, like generated-images/my-sheet.', true)

  const slot = limiter.start(deps.now())
  if (!slot.ok) return text(slot.text, true)
  const t0 = deps.now()
  const ms = { open: 0, ready: 0, firstSent: 0, drawing: 0, total: 0 }
  const steps = stepTexts({ style: args.style, request: args.request, template: !!template })
  const url = `${GOOGLE_AI_MODE_URL}&hl=en&q=${encodeURIComponent(steps[0])}`
  const opened = deps.page.open(url)
  if ('error' in opened) {
    slot.done()
    return text(/too many|full/i.test(opened.error) ? GOOGLE_TEXT.tabsFull : `The Browser tab couldn’t open a tab for the picture: ${opened.error}`, true)
  }
  const key = opened.key
  ms.open = ms.firstSent = deps.now() - t0
  const log = (line: string) => deps.log?.(`${projectId}: ${line}`)

  const evalIn = async (code: string, timeoutMs = 10_000): Promise<string> => {
    const r = await deps.page.op(key, { op: 'eval', code, timeoutMs })
    if (r.isError) throw new Error(r.text)
    return r.text
  }
  const cancelled = () => {
    if (signal?.aborted) throw new Stop(text('Stopped: the picture request was cancelled.', true))
  }
  const snapshot = async (): Promise<PageSnapshot> => {
    const raw = await evalIn(SNAPSHOT)
    try {
      return JSON.parse(raw) as PageSnapshot
    } catch {
      return { url: '' }
    }
  }
  const stopOn = (s: PageSnapshot) => {
    const why = stopTextOf(pageStateOf(s))
    if (why) throw new Stop(text(`${why}\nWhat appeared: ${s.title ? `"${String(s.title).slice(0, 120)}" ` : ''}${safeUrl(s.url)}`, true))
  }
  // Until the answer stops changing (and, for the picture, until a new big picture showed).
  // `from`: the page before a turn was sent; nothing counts until the page changed from it (Google took the turn).
  const settle = async (limitMs: number, o: { quietMs: number; before?: Set<string>; from?: PageSnapshot }): Promise<PageSnapshot> => {
    const until = deps.now() + limitMs
    let quiet: { key: string; since: number } | null = null
    let last: PageSnapshot = { url: '' }
    const fromKey = o.from ? settledSince(null, o.from, 0).key : null
    let moved = !o.from
    let silent = 0
    while (deps.now() < until) {
      cancelled()
      try {
        last = await snapshot()
        silent = 0
      } catch (e) {
        // The page is between loads: look again. A page that keeps not answering is frozen: say so plainly.
        if (/didn.t answer in time|timed out/i.test((e as Error).message) && ++silent >= 3) throw new Stop(text(GOOGLE_TEXT.frozen, true))
        await deps.sleep(POLL_MS)
        continue
      }
      stopOn(last)
      const state = pageStateOf(last)
      quiet = settledSince(quiet, last, deps.now())
      if (!moved && quiet.key !== fromKey) moved = true
      const fresh = o.before ? (last.pictures ?? []).filter((p) => !o.before!.has(p.id)) : []
      const quietFor = deps.now() - quiet.since
      if (moved && state === 'ready' && quietFor >= o.quietMs && (!o.before || fresh.length > 0)) return last
      // The picture turn ended with words and no picture: say so instead of waiting the whole time.
      if (moved && o.before && state === 'ready' && !fresh.length && quietFor >= 25_000) return last
      await deps.sleep(POLL_MS)
    }
    if (!o.before) throw new Stop(text(`Google didn’t finish answering within ${Math.round(limitMs / 1000)} seconds, so this stopped. Try again later, or use generate_image.`, true))
    return last
  }
  // Type the words, then press the box's Send button (Enter when it has none).
  const send = async (words: string) => {
    const r = await deps.page.op(key, { op: 'type', selector: '[data-evani-box]', text: words, clear: true })
    if (r.isError) throw new Stop(text(`Couldn’t type into Google’s message box: ${r.text}`, true))
    const now = await snapshot()
    const go = now.sendButton ? await deps.page.op(key, { op: 'click', selector: '[data-evani-send]' }) : await deps.page.op(key, { op: 'key', keys: 'Enter', selector: '[data-evani-box]' })
    if (go.isError) throw new Stop(text(`Couldn’t send the words to Google: ${go.text}`, true))
  }
  const click = async (selector: string) => !(await deps.page.op(key, { op: 'click', selector })).isError

  try {
    // 1. The style went with the address. The page opens; stop at once on consent, a bot check or no sign-in.
    let s = await settle(GOOGLE_PICTURE_LIMITS.readyWaitMs + GOOGLE_PICTURE_LIMITS.stepWaitMs, { quietMs: QUIET_MS.text })
    ms.ready = deps.now() - t0
    log(`page ready in ${ms.ready} ms`)

    // 2. The template, then its turn.
    if (template && !('error' in template)) {
      const before = s
      // Add files, then its Add images item; the file field the page then asks for is caught (never opened).
      let field = false
      if ((await evalIn(ARM_ATTACH)).includes('armed') && (await click('[data-evani-attach]'))) {
        const until = deps.now() + 5_000
        while (!field && deps.now() < until) {
          cancelled()
          if ((await evalIn(MARK_ADD_IMAGES)).includes('found') && (await click('[data-evani-addimg]'))) field = (await evalIn(HAS_FILE_FIELD)).includes('found')
          if (!field) await deps.sleep(POLL_MS)
        }
      }
      if (field) {
        const r = await deps.page.op(key, { op: 'upload', selector: '#evani-file-in', files: [template.abs] })
        if (r.isError) throw new Stop(text(`Couldn’t give Google the template: ${r.text}`, true))
      } else {
        const b64 = bytesToB64(deps.files.read(template.abs))
        for (let at = 0; at < b64.length; at += PASTE_PIECE) await evalIn(pastePiece(b64.slice(at, at + PASTE_PIECE), at === 0))
        const r = await evalIn(pasteTemplate(path.basename(template.abs), template.type))
        if (!r.includes('pasted')) throw new Stop(text('Couldn’t give Google the template: its message box wasn’t there.', true))
      }
      // Until the attached picture shows by the box (Google has it), then its turn.
      const until = deps.now() + 15_000
      for (;;) {
        cancelled()
        s = await snapshot()
        stopOn(s)
        if ((s.attached ?? 0) > (before.attached ?? 0) && s.box && !s.busy) break
        if (deps.now() > until) throw new Stop(text('Google didn’t take the template picture (it never showed by the message box), so the request wasn’t sent.', true))
        await deps.sleep(POLL_MS)
      }
      const sentFrom = s
      await send(steps[1])
      s = await settle(GOOGLE_PICTURE_LIMITS.stepWaitMs, { quietMs: QUIET_MS.text, from: sentFrom })
    }

    // 3. The request, and the picture.
    const before = new Set((s.pictures ?? []).map((p) => p.id))
    const asked = deps.now()
    const request = steps[steps.length - 1]
    const sentFrom = s
    await send(request)
    s = await settle(GOOGLE_PICTURE_LIMITS.pictureWaitMs, { quietMs: QUIET_MS.picture, before, from: sentFrom })
    ms.drawing = deps.now() - asked
    const reply = await evalIn(replyAfter(request.slice(-60))).catch(() => '')
    const fresh = (s.pictures ?? []).filter((p) => !before.has(p.id))
    if (!fresh.length) return text(`${GOOGLE_TEXT.noPicture}${reply ? `\nGoogle’s reply: ${reply}` : ''}`, true)
    // Google's own picture ("AI generated image") whose bytes are in the page is the full-size copy; else the biggest.
    const rank = (p: (typeof fresh)[number]) => (p.made ? 2 : 0) + (p.data ? 1 : 0)
    const pic = fresh.reduce((a, b) => (rank(b) > rank(a) || (rank(b) === rank(a) && b.w * b.h > a.w * a.h) ? b : a))

    // 4. Its own bytes, full size.
    const held = JSON.parse(await evalIn(holdPicture(pic.id), 30_000)) as { len?: number; type?: string; w?: number; h?: number; url?: string; error?: string }
    let bytes: Uint8Array | null = null
    let said = held.type
    if (typeof held.len === 'number' && held.len > 0) {
      let b64 = ''
      while (b64.length < held.len) {
        cancelled()
        const piece = await evalIn(readPiece(b64.length))
        if (!piece) break
        b64 += piece
      }
      await evalIn(DROP_PICTURE).catch(() => '')
      if (b64.length !== held.len) throw new Stop(text('The picture came out of the page incomplete, so it wasn’t saved. Try once more.', true))
      bytes = b64ToBytes(b64)
    } else if (held.url && deps.fetchUrl) {
      const got = await deps.fetchUrl(held.url)
      if (got) {
        bytes = got.bytes
        said = got.type
      }
    }
    if (!bytes?.length) throw new Stop(text(`Google made the picture but it couldn’t be read out of the page${held.error ? ` (${held.error})` : ''}, so it wasn’t saved.`, true))
    const ext = pictureExt(bytes, said)
    if (!ext) throw new Stop(text('What came out of the page isn’t a picture, so it wasn’t saved.', true))

    // 5. Saved inside the project (a new name each time).
    const at = new Date(deps.now())
    let rel = ''
    for (let n = 1; n < 100; n++) {
      rel = `${folder}/${generatedImageFileName(words, at, n).replace(/\.png$/, `.${ext}`)}`
      if (!deps.files.exists(path.join(root, rel))) break
    }
    const full = path.join(root, rel)
    deps.files.write(full, bytes)
    ms.total = deps.now() - t0
    log(`saved ${rel} (${bytes.length} bytes) in ${ms.total} ms; drawing ${ms.drawing} ms`)
    return text(resultText({ rel, full, width: pic.w, height: pic.h, reply, ms }))
  } catch (e) {
    if (e instanceof Stop) return e.answer
    log(`failed: ${(e as Error).message}`)
    if (/didn.t answer in time|timed out/i.test((e as Error).message)) return text(GOOGLE_TEXT.frozen, true)
    return text(`The picture with Google didn’t work: ${(e as Error).message}`, true)
  } finally {
    try {
      deps.page.close(key)
    } catch {
      // Its tab is already gone.
    }
    slot.done()
  }
}

// An address to show: scheme, host and path only (no query: it may hold the words sent).
function safeUrl(url: string): string {
  try {
    const u = new URL(url)
    return `${u.protocol}//${u.host}${u.pathname}`
  } catch {
    return ''
  }
}
