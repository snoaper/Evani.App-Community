// The "quiet spots" where Evani.App waits on you but used to say nothing, each now a
// "needs you" item (or a heads-up) with a notification, and no model calls:
//   deviceNeeds / deviceItem   a test phone needs you (tap Allow, plug it in again) or
//                              a project has waited a while for it
//   buildItem                  an App Studio build or publish finished (a heads-up) or failed
//   briefItem                  a confirmed-brief card landed on a project you aren't viewing
//   awayReturnText             one notification when you come back from "I'm away"
// Pure: no Electron. src/main/attentionSpots.ts wires them to the real things;
// tests/needs-you.test.mjs checks them.

import type { AskRequest } from '../shared/askUser'
import { plainOr } from '../shared/plainWords'
import { isVisibleText } from '../shared/cardContract'
import { isHeldKey } from '../shared/heldForOwner'
import { deviceKindShort, type DeviceKind, type DeviceView } from '../shared/devices'
import type { RaiseInput } from './askUserCore'

const oneLine = (text: string) => text.replace(/`+/g, '').replace(/\s+/g, ' ').trim()
const clip = (text: string, max: number) => {
  const t = oneLine(text)
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`
}
const noStop = (text: string) => text.replace(/[\s.!?…]+$/, '')
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

// ---- 1. Test devices ----

// A project that has waited this long for a device is asked whether to take it.
export const DEVICE_QUEUE_MS = 2 * 60_000

export const DEVICE_TAKE = 'Yes, take it'
export const DEVICE_WAIT = 'Keep waiting'

export type DeviceProblem = 'trust' | 'offline' | 'unplugged' | 'queue' | 'pin'

// One thing about a device that needs you. `id` names it (the same while it lasts), so a card
// is raised once per episode and settled when the need is gone (attentionSpots.ts).
export interface DeviceNeed {
  id: string
  problem: DeviceProblem
  serial: string
  deviceName: string
  kind: DeviceKind
  projectId: string // the project the card is for
  holder?: string // 'queue': the project using it now
  holderId?: string
  waitedMs?: number // 'queue': how long this project has waited
}

// What needs you, from the planners' current view: only what the existing detection already knows
// (nothing here reads a device). `checked`: adb has been read at least once and answered, so "not
// plugged in" is known and not just "not looked at yet".
export function deviceNeeds(devices: readonly DeviceView[], now: number, o: { checked: boolean }): DeviceNeed[] {
  const out: DeviceNeed[] = []
  for (const d of devices) {
    const base = { serial: d.serial, deviceName: d.name, kind: d.kind }
    const holder = d.holder
    if (holder && !d.connected) {
      if (d.state === 'unauthorized') out.push({ ...base, id: `${d.serial}|trust|${holder.projectId}`, problem: 'trust', projectId: holder.projectId })
      else if (d.state) out.push({ ...base, id: `${d.serial}|offline|${holder.projectId}`, problem: 'offline', projectId: holder.projectId })
      else if (o.checked) out.push({ ...base, id: `${d.serial}|unplugged|${holder.projectId}`, problem: 'unplugged', projectId: holder.projectId })
    }
    // A step found it locked and there's no PIN to unlock it with: asked once, until a PIN is saved.
    if (holder && d.connected && d.needsPin && !d.hasPin) out.push({ ...base, id: `${d.serial}|pin|${holder.projectId}`, problem: 'pin', projectId: holder.projectId })
    if (holder) {
      for (const q of d.queue) {
        const waited = now - q.at
        if (q.projectId === holder.projectId || waited < DEVICE_QUEUE_MS) continue
        out.push({ ...base, id: `${d.serial}|queue|${q.projectId}|${q.at}`, problem: 'queue', projectId: q.projectId, holder: holder.projectName, holderId: holder.projectId, waitedMs: waited })
      }
    }
  }
  return out
}

export const deviceKey = (needId: string, episode: number) => `device:${needId}:${episode}`

export function deviceItem(need: DeviceNeed, episode: number): RaiseInput {
  // "phone", "tablet", or "headset" for a Meta Quest.
  const kind = deviceKindShort(need.kind)
  const name = need.deviceName
  const base = { source: 'device' as const, key: deviceKey(need.id, episode), projectId: need.projectId, agentId: 'orchestrator', thread: name }
  switch (need.problem) {
    case 'trust':
      // A Meta Quest asks inside the headset, so it has to be put on.
      if (need.kind === 'quest')
        return {
          ...base,
          original: {
            question: 'Your headset is asking to trust this computer. Put it on and choose Always allow.',
            reason: `${name} shows a question inside the headset asking if this computer may connect. Tick “Always allow from this computer” and choose Allow.`,
            impact: "The test can't carry on until you do."
          }
        }
      return {
        ...base,
        original: {
          question: `Your ${kind} is asking to trust this computer. Tap Allow on the ${kind}.`,
          reason: `${name} shows a prompt asking if this computer may connect. Tap Allow on its screen.`,
          impact: "The test can't carry on until you do."
        }
      }
    case 'offline':
      return {
        ...base,
        original: {
          question: `Your ${kind} isn't responding. Unplug its cable and plug it in again.`,
          reason: `${name} is connected but not answering this computer.`,
          impact: "The test can't carry on until it answers."
        }
      }
    case 'unplugged':
      return {
        ...base,
        original: {
          question: `Your ${kind} isn't plugged in. Plug it into this computer with its cable.`,
          reason: `${name} is reserved for a test but this computer can't see it.`,
          impact: "The test can't carry on until it's plugged in."
        }
      }
    case 'pin':
      return {
        ...base,
        original: {
          question: `Your ${kind} is locked. Add its PIN: right-click ${name} in Devices and choose Set PIN.`,
          reason: `The test needs ${name} unlocked. Evani.App can unlock it for you, but only with a PIN you save. It is kept locked away on this computer and the AI never sees it.`,
          impact: `The test can't use the ${kind} until it's unlocked.`
        }
      }
    default: {
      const minutes = Math.max(1, Math.round((need.waitedMs ?? DEVICE_QUEUE_MS) / 60_000))
      const holder = need.holder ?? 'Another project'
      return {
        ...base,
        original: {
          question: `This project has waited ${plural(minutes, 'minute')} for ${name}. ${holder} is still using it. Take it now?`,
          reason: 'Test devices are shared, one project at a time.',
          impact: `If you take it, ${holder} is told and stops using it.`,
          // The device's kind and name, so the owner's "take the phone" names this card (ownerGrantsCore.ts claimOfCard).
          context: `${name} is a test ${kind}.`,
          options: [DEVICE_TAKE, DEVICE_WAIT]
        },
        recommended: 1,
        recommendedWhy: 'The other project may be in the middle of a test.'
      }
    }
  }
}

// Keeps the cards in step with the needs. Each need is raised once for its stretch (a new
// episode when it comes back later, since a settled card is never raised again), and cards
// whose need is gone are settled. Call it with every change; it does nothing it already did.
export function createDeviceSync(d: { raise(item: RaiseInput): unknown; settleOthers(keep: ReadonlySet<string>, why: string): void }) {
  const episodes = new Map<string, number>()
  return (needs: readonly DeviceNeed[], now: number): void => {
    const here = new Set(needs.map((n) => n.id))
    for (const id of [...episodes.keys()]) if (!here.has(id)) episodes.delete(id)
    const keys = new Set<string>()
    for (const need of needs) {
      if (!episodes.has(need.id)) episodes.set(need.id, now)
      const item = deviceItem(need, episodes.get(need.id)!)
      keys.add(item.key)
      d.raise(item)
    }
    d.settleOthers(keys, 'It is sorted now.')
  }
}

// The device serial a card's key stands for (the answer "Yes, take it" releases that device).
export function deviceSerialOf(key: string | undefined): string {
  const id = String(key ?? '').slice('device:'.length)
  return id.slice(0, id.lastIndexOf(':')).split('|')[0]
}

// ---- 3. App Studio builds ----

export type BuildTarget = 'android' | 'web'

export const buildKeyPrefix = (projectId: string, appKey: string) => `build:${projectId}:${appKey}:`

// A build (or publish) of an app or design ended. `ok`: a heads-up that nothing waits on; failed: it waits on you.
export function buildItem(b: {
  projectId: string
  appKey: string // the attached app's id, or the design's id
  appId?: string // an attached app: "Open in App Studio" goes to its review
  appName: string
  target: BuildTarget
  startedAt: number
  ok: boolean
  reason?: string
  detail?: string
}): RaiseInput {
  const name = clip(b.appName || 'the app', 60)
  const android = b.target === 'android'
  const base = {
    source: 'build' as const,
    key: `${buildKeyPrefix(b.projectId, b.appKey)}${b.startedAt}`,
    projectId: b.projectId,
    agentId: 'orchestrator',
    thread: 'App Studio',
    ...(b.appId ? { studioApp: { id: b.appId, name } } : {})
  }
  if (b.ok) {
    return {
      ...base,
      fyi: true,
      original: {
        question: android ? `The Android build of ${name} finished, ready to try in App Studio.` : `Publishing ${name} to the web finished, ready to look at in App Studio.`,
        reason: 'It finished while you were elsewhere.',
        impact: 'Nothing is waiting on you.'
      }
    }
  }
  // The face keeps the reason only when it is plain words (cardContract.ts); a raw error goes under Details.
  const plain = noStop(clip(plainOr(b.reason, 'it did not finish', true), 150))
  const said = isVisibleText(plain) ? plain : 'it stopped with an error (the exact message is under Details)'
  const why = /^[A-Z][a-z]/.test(said) ? said[0].toLowerCase() + said.slice(1) : said
  const raw = b.reason && noStop(oneLine(b.reason)) !== said ? `Error: ${clip(b.reason, 400)}` : ''
  const context = [raw, b.detail ? clip(b.detail, 1200) : ''].filter(Boolean).join('\n')
  return {
    ...base,
    original: {
      question: `The ${android ? 'Android build' : 'web publish'} of ${name} failed: ${why}.`,
      reason: 'Open it in App Studio to see where it stopped.',
      impact: 'Nothing new was finished.',
      ...(context ? { context } : {})
    }
  }
}

// ---- 4. A confirmed-brief card on a project you aren't viewing ----

export type BriefSource = 'composer' | 'voice' | 'other'

export const briefKey = (projectId: string, cardId: string, round: number) => `brief:${projectId}:${cardId}:${round}`
export const briefKeyPrefix = (projectId: string, cardId: string) => `brief:${projectId}:${cardId}:`

export function briefItem(b: { projectId: string; cardId: string; round: number; source: BriefSource; text: string }): RaiseInput {
  const said = clip(b.text, 70)
  const who = b.source === 'voice' ? 'The brief you asked for by voice' : b.source === 'other' ? 'The brief EVANI AI started for you' : 'Your brief'
  return {
    source: 'brief',
    key: briefKey(b.projectId, b.cardId, b.round),
    projectId: b.projectId,
    agentId: 'orchestrator',
    thread: 'Brief',
    original: {
      question: `${who} is ready to confirm${said ? `: “${said}”` : ''}.`,
      reason: "It's in that project's chat. Read it, then confirm.",
      impact: "Nothing starts until you confirm it."
    }
  }
}

// ---- 5. Back from "I'm away" ----

// What "While you were away" said about plan approvals counts: a plan (ExitPlanMode) approved for you.
const decidedFor = (list: readonly AskRequest[]) => list.filter((r) => r.auto && !r.auto.seen)

// The one notification when you return, or null when there is nothing to say.
export function awayReturnText(list: readonly AskRequest[]): { title: string; body: string } | null {
  const unseen = decidedFor(list)
  const waiting = list.filter((r) => r.state === 'pending' && (r.auto || r.tessHeld)).length
  // Finished work held for your yes (ORCH-33): never decided while you're away, so it is named on its own.
  const held = list.filter((r) => r.state === 'pending' && isHeldKey(r.key) && !r.auto && !r.tessHeld).length
  const heldNote = held ? ` ${held === 1 ? '1 finished job still waits' : `${held} finished jobs still wait`} for your yes.` : ''
  if (!unseen.length && !waiting) return held ? { title: 'Welcome back', body: `While you were away: nothing was decided for you.${heldNote}` } : null
  const plans = unseen.filter((r) => r.auto?.plan).length
  const made = unseen.length
  const first = made
    ? `${plural(made, 'decision')} ${made === 1 ? 'was' : 'were'} made for you`
    : 'nothing was decided for you'
  const rest = waiting ? `, ${waiting} ${waiting === 1 ? 'is' : 'are'} waiting` : ''
  const planNote = plans ? ` ${plans === 1 ? '1 was a plan approval' : `${plans} were plan approvals`}.` : ''
  return { title: 'Welcome back', body: `While you were away: ${first}${rest}.${planNote}${heldNote}` }
}
