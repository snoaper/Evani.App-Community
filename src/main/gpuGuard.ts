// Drawing without the graphics card when it keeps failing (the rule is in
// gpuGuardCore.ts). Imported by index.ts straight after health.ts, so the
// decision for this start is made before Electron is ready (it can only be
// made then). The graphics process's failures are watched once it's ready.
//
// Its file: userData/gpu-guard.json. It also keeps the graphics card choice
// applied for helpers (gpuPickNow.ts, from the PC's cards in gpuCards.ts) and
// writes userData/gpu-window.json, which the Rust shell reads when it sets up
// WebView2 (rust-shell/shell/src/window.rs: --disable-gpu).

import { app, Notification, powerMonitor, screen } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { headless } from './health'
import { healthLog } from './freezeWatch'
import { GPU_SWITCH_NOTICE, displayChangeTracker, gpuAtStart, parseGpuState, recordGpuGone, setGpuChoice, type GpuChoice, type GpuDecision, type GpuGuardState } from './gpuGuardCore'
import { cardIdOf, cardLabel, gpuChoiceOptions, normalizeGpuChoice, resolveGpuPick, type GpuCard } from '../shared/gpuPick'
import { probeCards, readCardsCache } from './gpuCards'
import { gpuEnvKeptByUser, setGpuPickNow } from './gpuPickNow'

const file = () => path.join(app.getPath('userData'), 'gpu-guard.json')
const cardsFile = () => path.join(app.getPath('userData'), 'gpu-cards.json')
const windowFile = () => path.join(app.getPath('userData'), 'gpu-window.json')

function load(): GpuGuardState {
  try {
    return parseGpuState(JSON.parse(fs.readFileSync(file(), 'utf8')))
  } catch {
    return parseGpuState(null)
  }
}

function save(state: GpuGuardState): void {
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true })
    fs.writeFileSync(`${file()}.tmp`, JSON.stringify(state, null, 2))
    fs.renameSync(`${file()}.tmp`, file())
  } catch {
    // Next time.
  }
}

// ---- This start ----

let state = load()
const decision: GpuDecision = gpuAtStart(state, Date.now())
if (decision.state !== state) {
  state = decision.state
  save(state)
}
if (decision.software) {
  try {
    app.disableHardwareAcceleration()
  } catch {
    // Too late (Electron already started), or the Rust shell (gpu-window.json below): next time.
  }
}

// The Rust shell's window: drawn with the card or without. The shell reads this once
// per run when it sets up WebView2, which can be before this runs, so it always holds
// what the next start should do (for this start that's the decision above).
function syncWindowFile(): void {
  try {
    fs.mkdirSync(path.dirname(windowFile()), { recursive: true })
    fs.writeFileSync(`${windowFile()}.tmp`, JSON.stringify({ software: gpuAtStart(state, Date.now()).software }))
    fs.renameSync(`${windowFile()}.tmp`, windowFile())
  } catch {
    // Next time.
  }
}
syncWindowFile()

// ---- Which card helpers use (shared/gpuPick.ts) ----

let cards: GpuCard[] = readCardsCache(cardsFile())?.cards ?? []
let cardsLooked = false
let looking: Promise<void> | null = null

const applyPick = (): void => setGpuPickNow(resolveGpuPick(state.choice, cards, state.cardName))
applyPick()

// Look at the PC's cards again (once per start, in the background; Settings waits for it).
export function lookAtCards(): Promise<void> {
  looking ??= probeCards(cardsFile())
    .then((found) => {
      if (found) cards = found
      // A chosen card found again under the same id: keep its name fresh.
      const id = cardIdOf(state.choice)
      const card = id ? cards.find((c) => c.id === id) : undefined
      if (card && state.cardName !== card.name) {
        state = { ...state, cardName: card.name }
        save(state)
      }
      applyPick()
    })
    .catch(() => {})
    .finally(() => void (cardsLooked = true))
  return looking
}

export const gpuStartDecision = (): GpuDecision => decision

// ---- While it runs ----

let watching = false
let told = false
// What else is rendering on the graphics card right now (the computer queue's GPU jobs and outside test browsers), or null.
let cardBusyNow: () => string | null = () => null
export function setGpuCardBusy(fn: () => string | null): void {
  cardBusyNow = fn
}

export function watchGpu(note: (text: string) => void): void {
  if (watching) return
  watching = true
  note(decision.why)
  // Not at the very start: a second's PowerShell then would only slow it down.
  setTimeout(() => void lookAtCards(), 8000).unref?.()
  // Displays coming and going (a monitor unplugged, switched or woken, the PC waking): a stop just after one is
  // the display's doing (gpuGuardCore.ts displayChange).
  const display = displayChangeTracker()
  try {
    screen.on('display-added', () => display.see('a display was connected', Date.now()))
    screen.on('display-removed', () => display.see('a display was disconnected', Date.now()))
    screen.on('display-metrics-changed', () => display.see('a display changed', Date.now()))
    powerMonitor.on('resume', () => display.see('the PC woke from sleep', Date.now()))
  } catch {
    // No display events here (a test copy): stops are judged as before.
  }
  app.on('child-process-gone', (_e, d) => {
    if (d.type !== 'GPU') return
    let busy: string | null = null
    try {
      busy = cardBusyNow()?.slice(0, 200) || null
    } catch {
      busy = null
    }
    const displayChange = display.recent(Date.now())
    if (busy) note(`Graphics: the graphics process stopped while the graphics card was busy with ${busy}; that doesn't count against the card.`)
    else if (displayChange) note(`Graphics: the graphics process stopped just after ${displayChange}; that doesn't count against the card.`)
    const result = recordGpuGone(state, { at: Date.now(), reason: d.reason, ...(Number.isFinite(d.exitCode) ? { exitCode: d.exitCode } : {}), ...(busy ? { cardBusy: busy } : {}), ...(displayChange ? { displayChange } : {}) }, Date.now())
    state = result.state
    save(state)
    // In the health log (and so in the stop's crash report, crashReport.ts): what the guard made of it.
    // softwareNow: this run draws without the card; retryAt only while a software period runs (gpuGuardCore.ts parseGpuState).
    healthLog('gpu-guard', { reason: d.reason, cardBusy: busy, displayChange, remembered: state.events.length, switched: result.switched, softwareNow: decision.software, softwareNext: gpuAtStart(state, Date.now()).software, ...(state.safeSince !== undefined && state.retryAt ? { retryAt: new Date(state.retryAt).toISOString() } : {}) })
    if (result.switched) syncWindowFile()
    if (!result.switched || told) return
    told = true
    note(`Graphics: ${state.safeReason ?? 'the graphics process kept failing'} The next start draws without the graphics card.`)
    if (!headless && Notification.isSupported()) new Notification({ title: 'Evani.App', body: GPU_SWITCH_NOTICE }).show()
  })
}

// ---- Settings › Computer & browser › Speed ----

export interface GpuStatus {
  choice: GpuChoice
  softwareNow: boolean // this start draws without the graphics card
  softwareNext: boolean // the next start will
  why: string
  since?: number
  retryAt?: number
  failures: number // graphics process failures remembered
  cards: GpuCard[] // this PC's graphics cards (empty: none found)
  cardsLooked: boolean // looked this start (false: from the last start's list)
  options: { value: string; label: string }[] // the dropdown
  cardName?: string // the chosen card
  cardMissing?: boolean // chosen but not found now (works as Automatic)
  keptEnv: string[] // the user's own CUDA variables, kept
}

export function gpuStatus(): GpuStatus {
  const next = gpuAtStart(state, Date.now())
  const pick = resolveGpuPick(state.choice, cards, state.cardName)
  return {
    choice: state.choice ?? 'auto',
    cards,
    cardsLooked,
    options: gpuChoiceOptions(cards, state.choice, state.cardName),
    ...(pick.card ? { cardName: cardLabel(pick.card) } : pick.missingName ? { cardName: pick.missingName, cardMissing: true } : {}),
    keptEnv: gpuEnvKeptByUser(),
    softwareNow: decision.software,
    softwareNext: next.software,
    why: next.why,
    ...(state.safeSince !== undefined ? { since: state.safeSince } : {}),
    ...(state.retryAt !== undefined ? { retryAt: state.retryAt } : {}),
    failures: state.events.length
  }
}

// Settings asks after the cards have been looked at (once per start).
export async function gpuStatusFresh(): Promise<GpuStatus> {
  await lookAtCards()
  return gpuStatus()
}

export function setGpu(choice: unknown): GpuStatus {
  const c = normalizeGpuChoice(choice)
  if (!c) throw new Error('Unknown graphics setting.')
  const id = cardIdOf(c)
  const card = id ? cards.find((k) => k.id === id) : undefined
  if (id && !card && cardIdOf(state.choice) !== id) throw new Error('That graphics card isn’t on this PC.')
  state = setGpuChoice(state, c, card?.name ?? state.cardName)
  save(state)
  applyPick()
  syncWindowFile()
  return gpuStatus()
}
