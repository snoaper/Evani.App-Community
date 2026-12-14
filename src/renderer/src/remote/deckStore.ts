// The phone stream deck on the phone (docs/phone-stream-deck.md; shapes in src/shared/streamDeck.ts). The phone is a
// plain surface: it keeps the last deck the PC sent (so it shows at once next time), asks for a newer one on every
// (re)connection and when the PC says the deck changed, draws from the small state the PC pushes, and sends presses.
//
//   - deck.sync [its revision]: the PC answers with the deck only when its own is newer, the state, and its clock (so a
//     press is stamped in the PC's time and the PC's replay window works whatever the phone's clock says).
//   - deck.image [hash]: each picture once, by its content hash, kept on the phone.
//   - deck.press [{ button, action, revision, seq, at }]: the button only; seq rises with every press.
//   - Keeping the screen awake while live (and only then): the Android app hears "evani-remote:awake:on" on the
//     console (no JavaScript bridge, as for the theme), again every 20 s while live, and "…:off" when the stream
//     ends or the PC goes; a browser uses the Screen Wake Lock where it has one.

import { DECK_AWAKE_TAG, checkDeck, cleanDeckState, type Deck, type DeckState } from '../../../shared/streamDeck'
import { client } from './remoteApi'

const DECK_KEY = 'evani.remote.deck'
const SEQ_KEY = 'evani.remote.deckSeq'
const IMG_KEY = 'evani.remote.deckImg.'

export interface DeckSnapshot {
  deck: Deck | null
  state: DeckState
  project: string | null
  connected: boolean
  synced: boolean // the PC has answered since this connection
  images: Record<string, string>
  error: string
}

const read = (key: string): string | null => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
const write = (key: string, value: string | null): void => {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch {
    // Private mode or full: kept for this visit only.
  }
}

function cachedDeck(): Deck | null {
  try {
    const c = checkDeck(JSON.parse(read(DECK_KEY) ?? 'null'))
    return c.ok ? c.deck : null
  } catch {
    return null
  }
}

const hashesOf = (deck: Deck | null): string[] => {
  const out = new Set<string>()
  for (const b of deck?.buttons ?? []) {
    if (b.look?.image) out.add(b.look.image)
    for (const s of b.states ?? []) if (s.look.image) out.add(s.look.image)
  }
  return [...out]
}

let snap: DeckSnapshot = { deck: cachedDeck(), state: {}, project: null, connected: client.status().kind === 'ready', synced: false, images: {}, error: '' }
for (const h of hashesOf(snap.deck)) {
  const src = read(IMG_KEY + h)
  if (src) snap.images[h] = src
}
let offset = 0 // the PC's clock minus this phone's
const listeners = new Set<() => void>()
const set = (patch: Partial<DeckSnapshot>) => {
  snap = { ...snap, ...patch }
  for (const fn of listeners) fn()
  awake()
}

async function fetchImages(deck: Deck): Promise<void> {
  const want = hashesOf(deck)
  // Pictures no button uses any more go.
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i)
      if (k?.startsWith(IMG_KEY) && !want.includes(k.slice(IMG_KEY.length))) localStorage.removeItem(k)
    }
  } catch {
    // Nothing to tidy.
  }
  for (const h of want) {
    if (snap.images[h]) continue
    try {
      const r = (await client.call('deck.image', [h])) as { hash?: unknown; src?: unknown } | null
      if (r && r.hash === h && typeof r.src === 'string' && /^data:image\/(png|jpeg|webp);base64,/.test(r.src)) {
        write(IMG_KEY + h, r.src)
        set({ images: { ...snap.images, [h]: r.src } })
      }
    } catch {
      // Drawn with its label until it comes.
    }
  }
}

let syncing: Promise<void> | null = null
export function syncDeck(): Promise<void> {
  if (syncing) return syncing
  syncing = (async () => {
    try {
      const r = (await client.call('deck.sync', [snap.deck?.revision ?? null])) as { revision?: unknown; deck?: unknown; state?: unknown; now?: unknown; project?: unknown } | null
      if (typeof r?.now === 'number') offset = r.now - Date.now()
      let deck = snap.deck
      if (r?.deck) {
        const c = checkDeck(r.deck)
        if (c.ok) {
          deck = c.deck
          write(DECK_KEY, JSON.stringify(deck))
        }
      }
      set({ deck, state: cleanDeckState(r?.state), project: typeof r?.project === 'string' ? r.project : null, synced: true, error: '' })
      if (deck) void fetchImages(deck)
    } catch (e) {
      set({ error: e instanceof Error ? e.message : 'The deck couldn’t be loaded.' })
    } finally {
      syncing = null
    }
  })()
  return syncing
}

let started = false
export function startDeck(): void {
  if (started) return
  started = true
  client.on('remote:ready', () => {
    set({ connected: true, synced: false })
    void syncDeck()
  })
  client.onStatus((s) => {
    const connected = s.kind === 'ready'
    if (connected !== snap.connected) set({ connected, ...(connected ? {} : { synced: false }) })
  })
  client.on('deck:state', (state, project) => set({ state: cleanDeckState(state), project: typeof project === 'string' ? project : snap.project }))
  client.on('deck:config', (revision) => {
    if (revision !== snap.deck?.revision) void syncDeck()
  })
  if (client.status().kind === 'ready') void syncDeck()
  setInterval(awake, 20_000) // the app's own watch lets the screen sleep if this stops saying "on"
  document.addEventListener('visibilitychange', () => {
    wakeLock = null // the browser lets go of it when the page is hidden; asked again when it shows
    awake()
  })
}

export const subscribeDeck = (fn: () => void): (() => void) => {
  listeners.add(fn)
  return () => listeners.delete(fn)
}
export const deckSnapshot = (): DeckSnapshot => snap

// Live, and the PC is connected: the screen stays on. Anything else: it sleeps as usual.
export const shouldStayAwake = (s: Pick<DeckSnapshot, 'connected' | 'synced' | 'state'>): boolean => s.connected && s.synced && s.state['stream.live'] === true

let saidAwake: boolean | null = null
let wakeLock: { release(): Promise<void> } | null = null
function awake(): void {
  const on = shouldStayAwake(snap)
  // The app: said again every 20 s while on (its watch drops the flag when it stops hearing it), once when off.
  if (on || saidAwake !== false) console.log(`${DECK_AWAKE_TAG}${on ? 'on' : 'off'}`)
  saidAwake = on
  const nav = navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<{ release(): Promise<void> }> } }
  if (on && !wakeLock && nav.wakeLock && document.visibilityState === 'visible') {
    nav.wakeLock.request('screen').then(
      (l) => {
        if (shouldStayAwake(snap)) wakeLock = l
        else void l.release()
      },
      () => {}
    )
  } else if (!on && wakeLock) {
    void wakeLock.release().catch(() => {})
    wakeLock = null
  }
}

// ---- A press ----

const nextSeq = (): number => {
  const last = Number(read(SEQ_KEY) ?? 0)
  const seq = Math.max(Math.round(Date.now() + offset), (Number.isSafeInteger(last) ? last : 0) + 1)
  write(SEQ_KEY, String(seq))
  return seq
}

export type PressAnswer = { ok: true; words: string } | { ok: false; error: string }

export async function pressButton(buttonId: string): Promise<PressAnswer> {
  const deck = snap.deck
  const b = deck?.buttons.find((x) => x.id === buttonId)
  if (!deck || !b) return { ok: false, error: 'That button isn’t on the deck any more.' }
  try {
    const r = (await client.call('deck.press', [{ button: b.id, action: b.action.id, revision: deck.revision, seq: nextSeq(), at: Math.round(Date.now() + offset) }])) as { ok?: unknown; words?: unknown; error?: unknown; code?: unknown } | null
    if (r?.code === 'stale-deck' || r?.code === 'clock') void syncDeck()
    if (r?.ok === true) return { ok: true, words: typeof r.words === 'string' ? r.words : '' }
    return { ok: false, error: typeof r?.error === 'string' ? r.error : 'That didn’t work.' }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'That didn’t work.' }
  }
}
