// The Evani.Link setup card's switches, the part without Electron (src/main/linkPair.ts wires it in beside pairing; the
// words are in src/shared/linkSetup.ts; tests/linkSetup.test.mjs drives it against a stand-in agent client).
//
//   - Who may ask: the same as pairing (linkPairCore.ts senderAllowed: Evani.App's own window, its top frame only).
//   - The agent: the same checked client as pairing (connect(): the pipe's server is checked on every request, the token
//     never leaves the main process). Every action connects afresh, so an agent that restarted is checked again.
//   - Every OFF-to-ON (screen sharing, jobs from another PC) waits for the main process's own Windows box (ask: No
//     first and the default), naming the PCs it lets in, and is sent only if the paired PCs are still the ones the box
//     named. Every ON-to-OFF goes at once, with no box. Nothing turns on by itself.
//   - The state shown is the one read back: the agent's answer to the change (screen, "Open to jobs"), the saved gate
//     (jobs). A change that fails or doesn't take says so (couldntSwitchOff / couldntSwitchOn) and never shows the
//     state that was asked for.
//   - A new link starts with everything off (newLink, called when pairing ends in "Linked"): screen sharing is switched
//     off and the jobs gate closed; Evani.Link itself starts a new PC not allowed to use this one.
//   - Reach: only an agent that has Evani.Link 0.6.1's `link_scope` (in GET /v1/settings) is ever sent it; an older one
//     is left alone (the card says the choice comes with the next Evani.Link update) and its status line warns about a
//     link that isn't on the home network. With link_scope, "local" is set once, the first time Evani.App sees such an
//     agent (firstSight: linkAgent.ts calls it when its agent answers, card open or not), and recorded in
//     reachChoiceStore; a plain read never writes it after that. An agent that reads "internet" without the owner's
//     pick is shown so, in the alert tone (reachFrom 'outside'), never switched back silently; a relay-trial PC keeps it
//     when Evani.App first sees it, and only then (reachFrom 'trial', shared/linkSetup.ts relayTrialOf: its own
//     introductions server, every address a secure https one; review F3). A choice file that can't be read counts as
//     not seen: "local" is set once more and a fresh record saved, never taken as a pick (review F1). "Over the internet" waits for the Windows box; "Same
//     network only" goes at once, except that ending the relay trial waits for its own box (trialEndQuestion).
//   - Switching on and pairing never overlap (security review S1): a switch-on checks for a pairing before its box,
//     after the Yes and just before the change, and pairing doesn't start while one is in progress (switchingOn).
//   - Unlinking a PC closes the look at it and its Live source, and switches screen sharing off if it was watching this
//     screen (security review S2); a read that finds a PC gone closes them too.
//   - The window gets a LinkSetupView only: names, places and states; never a device id.

import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { PairClient } from './linkPairCore'
import type { JobsGateRecord } from './linkJobsGate'
import type { LinkPairProblem, OwnerQuestion } from '../shared/linkPair'
import { cleanName } from '../shared/linkPair'
import { isLinkSourceId, linkDeviceOf } from '../shared/liveLink'
import {
  AGENT_JOBS_WHAT,
  EMPTY_SETUP_VIEW,
  JOBS_WHAT,
  NEEDS_LINK,
  NEEDS_POWER,
  SCREEN_WHAT,
  CANT_READ,
  LIST_CHANGED,
  NEEDS_PAIRING_DONE,
  SETUP_VIEW_KEYS,
  couldntSwitchOff,
  couldntSwitchOn,
  driveOf,
  hasLinkScope,
  jobsQuestion,
  openLimits,
  placeOfPath,
  reachOf,
  reachQuestion,
  REACH_INTERNET_WHAT,
  REACH_NEXT_UPDATE,
  REACH_WHAT,
  REACH_RESTART_NOTE,
  relayTrialOf,
  screenQuestion,
  trialEndQuestion,
  unlinkedWatcherNote,
  type LinkSetupPeer,
  type LinkSetupView,
  type ReachFrom,
  type ReachScope,
  type ReachSupport
} from '../shared/linkSetup'
import { EMPTY_PERIPHERALS, type PeripheralsView } from '../shared/linkPeripherals'

export interface SetupDeps {
  enabled(): boolean // Evani.App's own Evani.Link runs and the owner's switch is on (pairingEnabled)
  connect(): Promise<PairClient | { problem: LinkPairProblem; why: string }>
  ask(q: OwnerQuestion): Promise<boolean> // the main process's Windows box: true only for Yes
  log(line: string): void
  changed(v: LinkSetupView): void
  // shown: what the switch reads (on for a PC a project is synced with, unless the owner switched it off); refusedBy: the
  // names of linked PCs whose own switch is off for this one (the mirrored line). Left out: the saved record's On, none.
  gate: { offered(): boolean; read(): JobsGateRecord; write(on: boolean, peers: string[], by?: 'owner' | 'auto'): JobsGateRecord; shown?(): boolean; refusedBy?(): string[] }
  // The sharper picture: one setting for the whole link on this PC (linkSharpCore.ts); write applies it at once.
  sharp?: { read(): boolean; write(on: boolean): boolean }
  // "Look at it": the other PC's screen inside Evani.App's own window (linkView.ts linkLookOpen). Look only.
  // looking: the PC the look shows now (createLinkLook looking), so unlinking it closes the look at once (S2).
  look?: { open(id: string, name: string): Promise<LookAnswer>; close(): void; looking?(): { id: string } | null }
  // The Live tab's capture and preview of a PC's screen (liveLink.ts linkStopDevice): stopped when that PC is unlinked.
  stopSource?(deviceId: string): void
  // A pairing is under way on this PC, counting one being started (LinkPairFlow.underWay): no switch-on until it has
  // ended (security review M1, S1).
  pairing?(): boolean
  // The paired PCs Evani.App has seen (knownPcsStore): one it hasn't is a new link, even if Evani.App didn't watch
  // the pairing (another window, a restart between the two Yeses): screen sharing off, jobs gate closed.
  known?: KnownStore
  // How the PCs reach each other, as Evani.App recorded it (reachChoiceStore); none recorded: never seen a 0.6.x agent.
  reachChoice?: ReachStore
  // A PC was unlinked here: it leaves the note of what was shared before Evani.Link's switch went off (linkAgent.ts
  // linkSharingForget), so switching it on again never ticks it (the switch's put-back, security review S4).
  unlinked?(id: string): unknown
  // "Allow peripherals" (linkPeripheralsCore.ts): the one switch, mirrored on the other PC. newLink: a new PC was
  // linked, so it goes off for both PCs (a new link starts with everything off).
  peripherals?: { view(): PeripheralsView & { failed: string }; set(on: unknown): Promise<PeripheralsView & { failed: string }>; newLink(): Promise<void>; listen?(on: unknown): PeripheralsView & { failed: string } }
}

// What Evani.App recorded about link_scope, the scope and who set it (the owner on this card, Evani.App's one-time
// default, the relay trial kept). An agent at "internet" with a "local" record is an outside change ('outside').
export interface ReachRecord {
  scope: ReachScope
  from: Exclude<ReachFrom, 'outside'>
}
// read(): the record; null: no file (never seen); 'unreadable': there, but it can't be read or isn't a record. An
// unreadable one counts as never seen (firstSight sets "local" once more), never as a pick (review F1).
export interface ReachStore {
  read(): ReachRecord | null | 'unreadable'
  write(r: ReachRecord): void
}
const fromOf = (v: unknown, scope: ReachScope): ReachRecord['from'] => (v === 'owner' || v === 'default' || v === 'trial' ? v : scope === 'internet' ? 'owner' : 'default')

// A saved record, or 'unreadable' for anything else: not an object, a scope that isn't exactly "local" or "internet",
// a "from" this version doesn't know. A record without "from" (the card's first version saved only the scope) reads
// as before.
export function reachRecordOf(j: unknown): ReachRecord | 'unreadable' {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return 'unreadable'
  const { scope, from } = j as { scope?: unknown; from?: unknown }
  if (scope !== 'local' && scope !== 'internet') return 'unreadable'
  if (from !== undefined && from !== 'owner' && from !== 'default' && from !== 'trial') return 'unreadable'
  return { scope, from: fromOf(from, scope) }
}

// <data>\evani-link\reach.json. No file: Evani.App has never seen an agent with link_scope (firstSight sets "local").
// A file that can't be read, isn't JSON or isn't a record: 'unreadable', so firstSight sets "local" once more and
// saves a fresh record (review F1); it is never taken as the owner's pick.
export function reachChoiceStore(file: string): ReachStore {
  return {
    read() {
      let text: string
      try {
        text = fs.readFileSync(file, 'utf8')
      } catch (e) {
        return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? null : 'unreadable'
      }
      try {
        return reachRecordOf(JSON.parse(text))
      } catch {
        return 'unreadable'
      }
    },
    write(r) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      const scope = reachOf(r?.scope)
      fs.writeFileSync(tmp, JSON.stringify({ scope, from: fromOf(r?.from, scope), at: new Date().toISOString() }, null, 2))
      fs.renameSync(tmp, file)
    }
  }
}

// What known-pcs.json gave: the ids, null (never saved: the first look) or 'unreadable' (there, but damaged: every PC
// paired now counts as new, security review S5).
export type KnownRead = string[] | null | 'unreadable'
export interface KnownStore {
  read(): KnownRead
  write(ids: string[]): void
}

// <data>\evani-link\known-pcs.json: the device ids of the PCs paired when Evani.App last looked.
export function knownPcsStore(file: string): KnownStore {
  return {
    read() {
      let text: string
      try {
        text = fs.readFileSync(file, 'utf8')
      } catch (e) {
        return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? null : 'unreadable'
      }
      try {
        const j = JSON.parse(text)
        return Array.isArray(j?.ids) ? j.ids.map((x: unknown) => String(x).toLowerCase()).filter((x: string) => DEVICE_ID.test(x)) : 'unreadable'
      } catch {
        return 'unreadable'
      }
    },
    write(ids) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ ids: [...new Set(ids)], at: new Date().toISOString() }, null, 2))
      fs.renameSync(tmp, file)
    }
  }
}

export type LookAnswer = { ok: true; url: string; name: string } | { ok: false; error: string }

const DEVICE_ID = /^[0-9a-f]{64}$/i

// The requests the window may make, each by name (registered with linkPairCore.ts wireOwnWindowHandlers: Evani.App's own
// window, its top frame only, as pairing).
export function setupHandlers(flow: LinkSetupFlow): Record<string, (...args: unknown[]) => unknown> {
  return {
    'linkSetup:read': () => flow.read(),
    'linkSetup:screen': (on) => flow.setScreen(on),
    'linkSetup:jobs': (on) => flow.setJobs(on),
    'linkSetup:closeAgentJobs': () => flow.closeAgentJobs(),
    'linkSetup:unlink': (h) => flow.unlink(h),
    'linkSetup:sharp': (on) => flow.setSharp(on),
    'linkSetup:peripherals': (on) => flow.setPeripherals(on),
    'linkSetup:listen': (on) => flow.listen(on),
    'linkSetup:reach': (scope) => flow.setReach(scope),
    'linkSetup:look': (h) => flow.look(h),
    'linkSetup:lookSource': (id) => flow.lookSource(id),
    'linkSetup:lookStop': () => flow.lookStop()
  }
}
const newHandle = (): string => randomBytes(12).toString('hex')
const isClient = (c: unknown): c is PairClient => typeof (c as PairClient)?.call === 'function'
const errCode = (e: unknown): string => String((e as { code?: unknown })?.code ?? (e as { status?: unknown })?.status ?? 'error')

export class LinkSetupFlow {
  private d: SetupDeps
  private v: LinkSetupView = { ...EMPTY_SETUP_VIEW }
  private ids: string[] = [] // the agent's device ids from the last read: never in the view
  // The rows' handles (security review S1): a fresh random value per row on every read, mapped here to its PC's id; the
  // window only ever has the handle. The read before is kept too, so a click just after a re-read still works, but only
  // for a PC that is still paired.
  private handles = new Map<string, string>()
  private prevHandles = new Map<string, string>()
  private asking = false
  // A switch-on in progress (from before its box to its change): pairing doesn't start meanwhile (security review S1).
  private switching = 0
  // Without a store (tests), the reach record is kept here for this run only.
  private memo: ReachRecord | null = null
  private sighting: Promise<void> | null = null
  private sighted = false // a reach record exists: firstSight has nothing left to do

  constructor(deps: SetupDeps) {
    this.d = deps
  }

  // The setup card is switching something on: LinkPairFlow doesn't start a pairing (PairDeps.setupBusy).
  switchingOn(): boolean {
    return this.switching > 0
  }

  private pairingNow(): boolean {
    try {
      return this.d.pairing?.() === true
    } catch {
      return true
    }
  }

  // Runs a switch-on with the switching mark set, so no pairing starts until it has ended.
  private async switchOn(run: () => Promise<LinkSetupView>): Promise<LinkSetupView> {
    this.switching++
    try {
      return await run()
    } finally {
      this.switching--
    }
  }

  private record(): ReachRecord | null {
    const r = this.stored()
    // Unreadable: what the card shows is "Same network only", Evani.App's default, never a pick.
    return r === 'unreadable' ? { scope: 'local', from: 'default' } : r
  }
  // The record as stored: null (never seen), or 'unreadable' for a damaged file, a store that throws or anything but a
  // record (an older store's plain scope included; review F1). A record saved in this run stands in when the store
  // can't show it (its write failed), so reads don't set "local" again and again; the next start sets it once more.
  private stored(): ReachRecord | null | 'unreadable' {
    if (!this.d.reachChoice) return this.memo
    let got: ReachRecord | null | 'unreadable'
    try {
      const r: unknown = this.d.reachChoice.read()
      got = r === null || r === undefined ? null : reachRecordOf(r)
    } catch {
      got = 'unreadable'
    }
    return got !== null && got !== 'unreadable' ? got : (this.memo ?? got)
  }
  private seen(): boolean {
    const r = this.stored()
    return r !== null && r !== 'unreadable'
  }
  private saveRecord(r: ReachRecord): void {
    this.memo = r
    this.sighted = true
    try {
      this.d.reachChoice?.write(r)
    } catch {}
  }

  // The first time Evani.App sees an agent with link_scope (security review S3), from the main process whether or not the
  // card is open (linkAgent.ts calls it when its agent answers; read() too): "local" once and recorded, unless the
  // agent is on the owner's relay trial ("internet" with his own introductions server: kept, recorded as the trial).
  // After that, nothing is written on a read. An older agent (no link_scope) gets nothing and nothing is recorded. A
  // choice file that can't be read counts as not seen (review F1).
  async firstSight(): Promise<void> {
    if (this.sighted) return
    if (this.seen()) {
      this.sighted = true
      return
    }
    if (this.sighting) return this.sighting
    this.sighting = (async () => {
      const c = await this.client()
      if (!c) return
      let settings: any = null
      try {
        settings = await c.call('GET', '/v1/settings')
      } catch {
        return
      }
      await this.sight(c, settings)
    })().finally(() => {
      this.sighting = null
    })
    return this.sighting
  }

  // "Same network only" settled: recorded once (firstSight, run now if it hasn't been), or the agent has no
  // link_scope at all (an older one: nothing to set). Evani.Link's switch puts the shared mouse and keyboard back only
  // after this (the put-back's security review S5). Unknown (no answer): not settled.
  async reachSettled(): Promise<boolean> {
    try {
      await this.firstSight()
    } catch {}
    if (this.record() !== null) return true
    const c = await this.client()
    if (!c) return false
    try {
      const s = await c.call('GET', '/v1/settings')
      return !!s && typeof s === 'object' && !hasLinkScope(s)
    } catch {
      return false
    }
  }

  // The scope in force after the first sight (the agent's own answer when it isn't the first).
  private async sight(c: PairClient, settings: any): Promise<unknown> {
    const said = settings?.link_scope
    if (!settings || typeof settings !== 'object' || !hasLinkScope(settings)) return said
    const was = this.stored()
    if (was !== null && was !== 'unreadable') {
      this.sighted = true
      return said
    }
    // A choice file that can't be read (review F1): seen before, but what was chosen isn't known, so this fails toward
    // "Same network only", a relay trial included (the owner can pick Over the internet again, after its box).
    if (was === 'unreadable') this.d.log('[evani-link] setup: the saved link choice couldn’t be read; Same network only is set once more')
    if (was === null && said === 'internet' && relayTrialOf(settings)) {
      this.saveRecord({ scope: 'internet', from: 'trial' })
      this.d.log('[evani-link] setup: links stay over the internet on this PC (the relay trial)')
      return said
    }
    if (said === 'local') {
      this.saveRecord({ scope: 'local', from: 'default' })
      return said
    }
    try {
      const s = await c.call('PUT', '/v1/settings', { link_scope: 'local' })
      if (s?.link_scope === 'local') {
        this.saveRecord({ scope: 'local', from: 'default' })
        this.d.log('[evani-link] setup: links set to the same network once (the first Evani.Link with this choice)')
        return 'local'
      }
      this.d.log('[evani-link] setup: Evani.Link didn’t take Same network only; asked again next time')
    } catch (e) {
      this.d.log(`[evani-link] setup: couldn't set links to the same network (${errCode(e)}); asked again next time`)
    }
    return said
  }

  // A PC no longer linked: the look at it closes and its Live source stops, at once (security review S2).
  private forget(id: string): void {
    try {
      if (this.d.look?.looking?.()?.id === id) {
        this.d.look.close()
        this.d.log('[evani-link] setup: the look at a PC that is no longer linked was closed')
      }
    } catch {}
    try {
      this.d.stopSource?.(id)
    } catch {}
  }

  view(): LinkSetupView {
    const out: Record<string, unknown> = {}
    for (const k of SETUP_VIEW_KEYS) out[k] = (this.v as unknown as Record<string, unknown>)[k]
    const v = out as unknown as LinkSetupView
    const pv = v.peripherals ?? EMPTY_PERIPHERALS
    return {
      ...v,
      watchers: [...v.watchers],
      peers: v.peers.map((p) => ({ ...p })),
      agentJobs: v.agentJobs ? { ...v.agentJobs, limits: [...v.agentJobs.limits] } : null,
      peripherals: { ...pv, peers: pv.peers.map((p) => ({ ...p })) }
    }
  }

  // The switch as the peripherals flow holds it now (never its failure line: that goes in `failed` only after a click).
  private periph(): PeripheralsView {
    try {
      const x = this.d.peripherals?.view()
      if (!x) return EMPTY_PERIPHERALS
      const { failed: _f, ...pv } = x
      return { ...EMPTY_PERIPHERALS, ...pv, peers: pv.peers.map((p) => ({ name: p.name, stand: p.stand, pending: p.pending === true, problem: p.problem ?? '' })) }
    } catch {
      return EMPTY_PERIPHERALS
    }
  }

  // The peripherals flow changed (a message from the other PC, a link that came back): the card is told.
  peripheralsChanged(): LinkSetupView {
    return this.set({})
  }

  private set(patch: Partial<LinkSetupView>): LinkSetupView {
    this.v = { ...this.v, ...patch, peripherals: this.periph() }
    const v = this.view()
    this.d.changed(v)
    return v
  }

  private sharpState(): Pick<LinkSetupView, 'sharp'> {
    try {
      return { sharp: this.d.sharp?.read() === true }
    } catch {
      return { sharp: false }
    }
  }

  private gateState(): Pick<LinkSetupView, 'jobs' | 'jobsOffered' | 'jobsOwnerOff' | 'jobsRefusedBy'> {
    let on = false
    let ownerOff = false
    let refusedBy: string[] = []
    try {
      const g = this.d.gate.read()
      ownerOff = g.ownerOff === true
      on = this.d.gate.shown ? this.d.gate.shown() === true : g.on === true
    } catch {}
    try {
      refusedBy = (this.d.gate.refusedBy?.() ?? []).map((n) => cleanName(n)).filter(Boolean)
    } catch {}
    return { jobs: on ? 'on' : 'off', jobsOffered: this.d.gate.offered() === true, jobsOwnerOff: ownerOff, jobsRefusedBy: refusedBy }
  }

  // Sync with… heard from another PC whether it takes jobs from this one, or a project's sync changed: the card's
  // jobs row is read again (nothing is asked of the agent).
  jobsChanged(): LinkSetupView {
    return this.set(this.gateState())
  }

  private async client(): Promise<PairClient | null> {
    if (!this.d.enabled()) return null
    const c = await this.d.connect().catch(() => null)
    return isClient(c) ? c : null
  }

  // Reads everything the card shows, from the agent (and the gate). Every answer is read first; the ids, the rows'
  // handles and the names are set together at the end, after the last await (security review S2), so a box can never
  // name one PC while the ids behind it are another's.
  async read(): Promise<LinkSetupView> {
    // Evani.Link switched off: its agent isn't running, so nothing is shared (it also switches sharing off at every start).
    if (!this.d.enabled()) return this.set({ ...EMPTY_SETUP_VIEW, ...this.gateState(), ...this.sharpState(), screen: 'off', failed: '' })
    const c = await this.client()
    // On, but the agent couldn't be asked: what it shares is not known (security review M2), never "Off".
    if (!c) return this.set({ ...EMPTY_SETUP_VIEW, ...this.gateState(), ...this.sharpState(), screen: 'unknown', failed: CANT_READ })
    try {
      let share = await c.call('GET', '/v1/screen/share')
      const status = await c.call('GET', '/v1/status')
      const peers: any[] = (await c.call('GET', '/v1/peers'))?.peers ?? []
      let settings: any = null
      let settingsRead = false
      try {
        settings = await c.call('GET', '/v1/settings')
        settingsRead = !!settings && typeof settings === 'object'
      } catch (e) {
        // The card then says "Couldn't check this choice just now": the log says why (it was silent before).
        this.d.log(`[evani-link] setup: reading the link settings failed (${errCode(e)})`)
      }
      // The mouse and keyboard (the hotkeys) and who shares a screen now: read when the agent has them.
      let input: any = null
      try {
        input = await c.call('GET', '/v1/input')
      } catch {}
      let sharing = new Set<string>()
      try {
        const src: any[] = (await c.call('GET', '/v1/screen/sources'))?.sources ?? []
        sharing = new Set(src.map((x) => String(x?.peer?.id ?? '').toLowerCase()))
      } catch {}
      const ids = peers.map((p) => String(p?.id ?? '').toLowerCase())
      // A PC Evani.App hasn't seen is a new link, even if it didn't watch the pairing (security review M1).
      const fresh = await this.newPcsOff(c, ids)
      if (fresh.share) share = fresh.share
      // The jobs gate keeps only PCs still paired (security review S5).
      this.trimGate(ids)
      // A PC that is gone (unlinked here or on its side): its look and Live source end (security review S2).
      let looked: { id: string } | null = null
      try {
        looked = this.d.look?.looking?.() ?? null
      } catch {}
      if (looked && !ids.includes(looked.id)) this.forget(looked.id)
      for (const old of this.ids) if (!ids.includes(old)) this.forget(old)
      const reach = await this.reach(c, settingsRead ? settings : null)
      // ---- no await after this line: ids, handles and names together ----
      const mouse = input?.enabled === true
      const inputOf = (id: string): any => (Array.isArray(input?.peers) ? input.peers.find((x: any) => String(x?.id ?? '').toLowerCase() === id) : null)
      const handles = new Map<string, string>()
      const list: LinkSetupPeer[] = peers.map((p, n) => {
        const id = ids[n]
        const h = newHandle()
        handles.set(h, id)
        const ip = inputOf(id)
        const linked = String(p?.link ?? '') === 'ready'
        return {
          h,
          name: cleanName(p?.name) || 'Your other PC',
          linked,
          place: placeOfPath(p?.path),
          mismatch: String(p?.link ?? '') === 'update_needed',
          sharing: linked && sharing.has(id),
          hotkey: cleanName(ip?.switch_hotkey).slice(0, 40),
          drive: ip ? driveOf(ip.state, mouse) : mouse ? 'unknown' : 'mouse_off',
          mayUseThis: ip?.allowed === true
        }
      })
      this.ids = ids
      this.prevHandles = this.handles
      this.handles = handles
      const open = status?.open
      const screen = share?.sharing === true ? 'on' : share?.sharing === false ? 'off' : 'unknown'
      return this.set({
        ready: true,
        screen,
        watchers: screen === 'on' && Array.isArray(share?.watchers) ? share.watchers.map((w: any) => cleanName(w?.name) || 'Your other PC') : [],
        ...this.gateState(),
        ...this.sharpState(),
        agentJobs: open && typeof open === 'object' ? { open: open.open === true, text: cleanName(open.text), limits: openLimits(open.conditions) } : null,
        ...reach,
        peers: list,
        mouse,
        sharpOffered: true,
        failed: fresh.failed ?? (screen === 'unknown' ? CANT_READ : this.v.failed === CANT_READ ? '' : this.v.failed)
      })
    } catch (e) {
      this.d.log(`[evani-link] setup: reading the agent failed (${errCode(e)})`)
      return this.set({ ...EMPTY_SETUP_VIEW, ...this.gateState(), ...this.sharpState(), screen: 'unknown', failed: CANT_READ })
    }
  }

  // A paired PC that isn't on the known list: screen sharing switched off and read back, the jobs gate closed, then the
  // list saved. If sharing can't be made sure off, the list isn't saved (the next read tries again) and the card says so.
  private async newPcsOff(c: PairClient, ids: string[]): Promise<{ share?: any; failed?: string }> {
    const store = this.d.known
    if (!store) return {}
    let read: KnownRead = 'unreadable'
    try {
      read = store.read()
    } catch {}
    const save = () => {
      try {
        store.write(ids)
      } catch {}
    }
    if (read === null) {
      save() // the first look: the PCs paired now are the starting list
      return {}
    }
    // A list that is there but can't be read (security review S5): every PC paired now counts as new, so sharing goes
    // off and the gate closes before the list is saved again (never a damaged file taken as a first look).
    if (read === 'unreadable') this.d.log('[evani-link] setup: the list of known PCs couldn’t be read: every linked PC counts as new')
    const known: string[] = read === 'unreadable' ? [] : read
    const added = ids.filter((id) => DEVICE_ID.test(id) && !known.includes(id))
    if (!added.length) {
      if (known.length !== ids.length || known.some((id) => !ids.includes(id))) save()
      return {}
    }
    this.d.log(`[evani-link] setup: ${added.length} newly linked PC(s): screen sharing, jobs and Allow peripherals off`)
    try {
      await this.d.peripherals?.newLink()
    } catch {}
    try {
      this.d.gate.write(false, [])
    } catch {}
    try {
      await c.call('PUT', '/v1/screen/share', { sharing: false })
      const share = await c.call('GET', '/v1/screen/share')
      if (share?.sharing === false) {
        save()
        return { share }
      }
    } catch (e) {
      this.d.log(`[evani-link] setup: switching screen sharing off for a new link failed (${errCode(e)})`)
    }
    return { share: null, failed: `${couldntSwitchOff(SCREEN_WHAT)} A newly linked PC may see this screen.` }
  }

  // The jobs gate lists only PCs still paired; off when none is left.
  private trimGate(ids: string[]): void {
    try {
      const g = this.d.gate.read()
      const rest = g.peers.filter((p) => ids.includes(p))
      if (rest.length !== g.peers.length) {
        this.d.gate.write(g.on && rest.length > 0, rest)
        this.d.log('[evani-link] setup: the jobs gate dropped PCs that are no longer linked')
      }
    } catch {}
  }

  // A row's handle (from this read or the one before) to its PC's id, only while that PC is still paired; else null
  // ("The list changed").
  private idOf(h: unknown): string | null {
    if (typeof h !== 'string') return null
    const id = this.handles.get(h) ?? this.prevHandles.get(h)
    return id && DEVICE_ID.test(id) && this.ids.includes(id) ? id : null
  }

  // Evani.Link 0.6.1's link_scope, only when the agent has it (null settings: couldn't be read; no field: an older
  // agent, left alone). A plain read writes nothing once Evani.App has seen such an agent (firstSight, security review
  // S3): it shows what the agent reads back and why. "internet" the owner picked here, or the relay trial kept at first
  // sight: shown as chosen. "internet" with neither: shown as it is, in the alert tone ('outside'), never put back
  // silently. The agent back at "local" (or an answer it doesn't explain): "Same network only", and the record follows
  // the agent.
  // The relay trial is taken only at first sight (review F3). Link 0.6.2 moves a settings file to "internet" only when it
  // predates 0.6.2, names its own introductions server and doesn't say "local" (scope.rs saved_scope); a "local" record
  // here means the agent read back "local", so Link never moves it afterwards. A trial-shaped "internet" after that is
  // an outside change.
  private async reach(c: PairClient, settings: any): Promise<Pick<LinkSetupView, 'reach' | 'reachSupport' | 'reachEnforced' | 'reachFrom'>> {
    const local = (reachSupport: ReachSupport, reachEnforced = false, reachFrom: ReachFrom = 'default') => ({ reach: 'local' as const, reachSupport, reachEnforced, reachFrom })
    if (!settings) return local('unknown')
    if (!hasLinkScope(settings)) return local('update')
    const said = await this.sight(c, settings)
    const rec = this.record() ?? { scope: 'local', from: 'default' }
    if (said === 'internet') {
      if (rec.scope === 'internet') return { reach: 'internet', reachSupport: 'yes', reachEnforced: false, reachFrom: rec.from }
      return { reach: 'internet', reachSupport: 'yes', reachEnforced: false, reachFrom: 'outside' }
    }
    // The agent went back to "local" (or says something else): the record follows it, never the other way.
    if (rec.scope === 'internet') this.saveRecord({ scope: 'local', from: 'default' })
    const from: ReachFrom = rec.scope === 'local' && rec.from === 'owner' ? 'owner' : 'default'
    return local('yes', said === 'local', from)
  }

  // The card's "Same network only" / "Over the internet". Only an agent that has link_scope is sent it; an older one
  // gets nothing and the card says the choice comes with the next Evani.Link update. "Same network only" goes at once
  // (ending the relay trial waits for its own box); "Over the internet" waits for the Windows box (No first, naming the
  // PCs paired now). The state shown is read back.
  async setReach(scope: unknown): Promise<LinkSetupView> {
    if (scope !== 'local' && scope !== 'internet') return this.view()
    if (!this.d.enabled()) return this.set({ failed: NEEDS_POWER, note: '' })
    const c = await this.client()
    if (!c) return this.set({ failed: CANT_READ, note: '' })
    let settings: any = null
    try {
      settings = await c.call('GET', '/v1/settings')
    } catch {}
    if (!settings || typeof settings !== 'object') return this.set({ failed: CANT_READ, note: '' })
    if (!hasLinkScope(settings)) {
      await this.read()
      return this.set({ failed: '', note: REACH_NEXT_UPDATE })
    }
    await this.sight(c, settings)
    const rec = this.record()
    const agentInternet = reachOf(settings.link_scope) === 'internet'
    if (scope === 'local') {
      // The owner's relay trial ends only on his click and its own Windows box (No first). Only the trial recorded at first
      // sight counts (review F3): a trial-shaped outside change goes back at once, as any outside change does.
      const trial = agentInternet && rec?.from === 'trial'
      if (trial && !(await this.askOnce(trialEndQuestion()))) {
        this.d.log('[evani-link] setup: the relay trial stays on (the Windows box wasn’t answered Yes)')
        return this.set({ failed: '', note: '' })
      }
      // The pick first: even if the agent doesn't answer, it is never shown as the owner's internet pick.
      this.saveRecord({ scope: 'local', from: 'owner' })
      let ok = false
      try {
        ok = (await c.call('PUT', '/v1/settings', { link_scope: 'local' }))?.link_scope === 'local'
        this.d.log('[evani-link] setup: links kept on the same network (link_scope local, from the card)')
      } catch (e) {
        this.d.log(`[evani-link] setup: couldn't keep links on the same network (${errCode(e)})`)
      }
      const v = await this.read()
      return ok && v.reach === 'local' ? this.set({ failed: '', note: '' }) : this.set({ failed: couldntSwitchOn(REACH_WHAT), note: '' })
    }
    if (agentInternet && rec?.scope === 'internet') return this.read()
    if (this.pairingNow()) return this.set({ failed: '', note: NEEDS_PAIRING_DONE })
    return this.switchOn(async () => {
      // A PC is linked on the same network first: the box names the PCs it lets reach this one (pairing itself is
      // refused while Over the internet is on, REPO-35: linkPairCore.ts start).
      await this.read()
      if (!this.ids.length) return this.set({ failed: '', note: NEEDS_LINK })
      const ids = await this.yesFor(reachQuestion, c)
      if (!ids) {
        this.d.log('[evani-link] setup: links stay on the same network (the Windows box wasn’t answered Yes)')
        return this.set({ failed: '', note: '' })
      }
      // A pairing that started while the box was up: nothing widens until it has ended (security review S1).
      if (this.pairingNow()) {
        this.d.log('[evani-link] setup: not changed (a pairing started while the Windows box was up)')
        return this.set({ failed: '', note: NEEDS_PAIRING_DONE })
      }
      // The pick before the change, so a read in between shows it as the owner's; undone if the agent doesn't take it.
      const before = this.record() ?? { scope: 'local' as const, from: 'default' as const }
      this.saveRecord({ scope: 'internet', from: 'owner' })
      let ok = false
      try {
        ok = (await c.call('PUT', '/v1/settings', { link_scope: 'internet' }))?.link_scope === 'internet'
        this.d.log('[evani-link] setup: links may go over the internet (link_scope internet, after Yes)')
      } catch (e) {
        this.d.log(`[evani-link] setup: couldn't let links go over the internet (${errCode(e)})`)
      }
      if (!ok) this.saveRecord(before.scope === 'internet' ? { scope: 'local', from: 'default' } : before)
      const v = await this.read()
      if (!(ok && v.reach === 'internet')) return this.set({ failed: couldntSwitchOn(REACH_INTERNET_WHAT), note: '' })
      // Evani.Link turns its relay and introductions on only at its next start (security review S8).
      return this.set({ failed: '', note: agentInternet ? '' : REACH_RESTART_NOTE })
    })
  }

  // One Windows box with no PCs to name (ending the relay trial): one at a time; a box that throws is a No.
  private async askOnce(q: OwnerQuestion): Promise<boolean> {
    if (this.asking) return false
    this.asking = true
    try {
      return (await this.d.ask(q)) === true
    } catch {
      return false
    } finally {
      this.asking = false
    }
  }

  // One Windows box at a time, for exactly the PCs paired now: the box's names and the ids it lets in come from one
  // answer (GET /v1/peers), and after Yes the same ids with the same names must still be paired (security review S2).
  // The ids when Yes was pressed and they are still the same; else null.
  private async yesFor(q: (peers: Pick<LinkSetupPeer, 'name'>[]) => OwnerQuestion, c: PairClient): Promise<string[] | null> {
    if (this.asking) return null
    const snap = async (): Promise<{ ids: string[]; names: string[] } | null> => {
      try {
        const peers: any[] = (await c.call('GET', '/v1/peers'))?.peers ?? []
        return { ids: peers.map((p) => String(p?.id ?? '').toLowerCase()), names: peers.map((p) => cleanName(p?.name) || 'Your other PC') }
      } catch {
        return null
      }
    }
    this.asking = true
    try {
      const before = await snap()
      if (!before || !before.ids.length || before.ids.some((id) => !DEVICE_ID.test(id))) return null
      let yes = false
      try {
        yes = (await this.d.ask(q(before.names.map((name) => ({ name }))))) === true
      } catch {
        yes = false
      }
      if (!yes) return null
      const now = await snap()
      if (!now || JSON.stringify(now) !== JSON.stringify(before)) {
        this.d.log('[evani-link] setup: not changed (the linked PCs changed while the Windows box was up)')
        return null
      }
      return before.ids
    } finally {
      this.asking = false
    }
  }

  // "Allow peripherals": one switch for keyboard, mouse, screen, camera and mic, both ways, mirrored on the other PC
  // (linkPeripheralsCore.ts). On waits for its Windows box there and never overlaps a pairing (switchOn); off goes at once.
  async setPeripherals(on: unknown): Promise<LinkSetupView> {
    if (typeof on !== 'boolean' || !this.d.peripherals) return this.view()
    if (!this.d.enabled()) return this.set({ failed: NEEDS_POWER, note: '' })
    const run = async () => {
      const r = await this.d.peripherals!.set(on)
      return this.set({ failed: r.failed, note: '' })
    }
    if (!on) return run()
    if (this.pairingNow()) return this.set({ failed: '', note: NEEDS_PAIRING_DONE })
    return this.switchOn(run)
  }

  // Listen to the other PC's microphone here (Evani.Link 0.6.4), only while Allow peripherals is on; off at once.
  listen(on: unknown): LinkSetupView {
    if (typeof on !== 'boolean' || !this.d.peripherals?.listen) return this.view()
    if (on && !this.d.enabled()) return this.set({ failed: NEEDS_POWER, note: '' })
    this.d.peripherals.listen(on)
    return this.peripheralsChanged()
  }

  // "Let my other PC see this PC's screen" (PUT /v1/screen/share; on the card, part of Allow peripherals now).
  async setScreen(on: unknown): Promise<LinkSetupView> {
    if (typeof on !== 'boolean') return this.view()
    if (on) {
      if (this.pairingNow()) return this.set({ failed: '', note: NEEDS_PAIRING_DONE })
      return this.switchOn(async () => {
        await this.read()
        const c = await this.client()
        if (!c) return this.set({ failed: '', note: NEEDS_POWER })
        if (!this.ids.length) return this.set({ failed: '', note: NEEDS_LINK })
        if (this.v.screen === 'on') return this.view()
        const ok = await this.yesFor(screenQuestion, c)
        if (!ok) {
          this.d.log('[evani-link] setup: screen sharing not switched on (the Windows box wasn’t answered Yes)')
          return this.set({ failed: '', note: '' })
        }
        return this.putScreen(c, true)
      })
    }
    const c = await this.client()
    if (!c) return this.set({ failed: this.v.screen === 'off' ? '' : couldntSwitchOff(SCREEN_WHAT) })
    return this.putScreen(c, false)
  }

  private async putScreen(c: PairClient, on: boolean): Promise<LinkSetupView> {
    // Just before a switch-on goes out: a pairing that started meanwhile (while the box was up, or the paired list was
    // read again after Yes) stops it, so a new PC is never linked while this screen is shared (security review S1).
    if (on && this.pairingNow()) {
      this.d.log('[evani-link] setup: screen sharing not switched on (a pairing started meanwhile)')
      return this.set({ failed: '', note: NEEDS_PAIRING_DONE })
    }
    try {
      const s = await c.call('PUT', '/v1/screen/share', { sharing: on })
      const now = s?.sharing === true
      this.d.log(`[evani-link] setup: screen sharing ${now ? 'on' : 'off'}`)
      const watchers = (Array.isArray(s?.watchers) ? s.watchers : []).map((w: any) => cleanName(w?.name) || 'Your other PC')
      return this.set({ screen: now ? 'on' : 'off', watchers: now ? watchers : [], failed: now === on ? '' : on ? couldntSwitchOn(SCREEN_WHAT) : couldntSwitchOff(SCREEN_WHAT), note: '' })
    } catch (e) {
      this.d.log(`[evani-link] setup: switching screen sharing ${on ? 'on' : 'off'} failed (${errCode(e)})`)
      // Not read back: switching on shows off (it didn't take); switching off keeps the last state the agent gave.
      return this.set({ screen: on ? (this.v.screen === 'on' ? 'on' : 'off') : this.v.screen === 'off' ? 'off' : 'on', failed: on ? couldntSwitchOn(SCREEN_WHAT) : couldntSwitchOff(SCREEN_WHAT), note: '' })
    }
  }

  // The sharper picture (up to 1440p) for every screen received from another PC: one setting for the whole link. Not a
  // widening (it only asks the other PC for a bigger picture of what it already shares), so no Windows box.
  async setSharp(on: unknown): Promise<LinkSetupView> {
    if (typeof on !== 'boolean' || !this.d.sharp) return this.view()
    try {
      const now = this.d.sharp.write(on) === true
      this.d.log(`[evani-link] setup: the sharper picture ${now ? 'on' : 'off'}`)
      return this.set({ sharp: now, failed: now === on ? '' : 'That didn’t save. Try again.', note: '' })
    } catch (e) {
      this.d.log(`[evani-link] setup: saving the sharper picture failed (${errCode(e)})`)
      return this.set({ ...this.sharpState(), failed: 'That didn’t save. Try again.' })
    }
  }

  // "Look at it": a linked PC's screen, by its row's handle (S1). Look only (it exposes nothing of this PC), so no
  // Windows box; the agent shows it only while that PC shares its screen.
  async look(h: unknown): Promise<LookAnswer> {
    if (!this.d.enabled()) return { ok: false, error: NEEDS_POWER }
    const id = this.idOf(h)
    if (!id) return { ok: false, error: LIST_CHANGED }
    return this.openLook(id, this.v.peers[this.ids.indexOf(id)]?.name || 'your other PC')
  }

  // The Live tab's "Look at it": a source it lists (link:<device id>.<name>), only for a PC paired now.
  async lookSource(sourceId: unknown): Promise<LookAnswer> {
    if (!this.d.enabled()) return { ok: false, error: NEEDS_POWER }
    if (!isLinkSourceId(sourceId)) return { ok: false, error: 'That PC isn’t linked.' }
    const id = linkDeviceOf(sourceId) ?? ''
    await this.read()
    const i = this.ids.indexOf(id)
    if (i < 0 || !DEVICE_ID.test(id)) return { ok: false, error: 'That PC isn’t linked.' }
    return this.openLook(id, this.v.peers[i]?.name || 'your other PC')
  }

  private async openLook(id: string, name: string): Promise<LookAnswer> {
    if (!this.d.look || !this.d.enabled()) return { ok: false, error: NEEDS_POWER }
    try {
      return await this.d.look.open(id, name)
    } catch (e) {
      this.d.log(`[evani-link] setup: looking at a screen failed (${errCode(e)})`)
      return { ok: false, error: 'Evani.Link couldn’t show it here. Try again.' }
    }
  }

  lookStop(): boolean {
    try {
      this.d.look?.close()
    } catch {}
    return true
  }

  // "Let my other PC run jobs on this PC" (Evani.App's gate, linkJobsGate.ts): on by default for a PC a project is
  // synced with; the owner's Off at once and kept; his On only after the Windows box.
  async setJobs(on: unknown): Promise<LinkSetupView> {
    if (typeof on !== 'boolean') return this.view()
    if (!this.d.gate.offered()) return this.set(this.gateState())
    if (!on) {
      try {
        this.d.gate.write(false, [], 'owner')
        this.d.log('[evani-link] setup: jobs from other PCs off')
        return this.set({ ...this.gateState(), failed: '', note: '' })
      } catch (e) {
        this.d.log(`[evani-link] setup: saving jobs off failed (${errCode(e)})`)
        return this.set({ ...this.gateState(), failed: couldntSwitchOff(JOBS_WHAT) })
      }
    }
    if (this.pairingNow()) return this.set({ failed: '', note: NEEDS_PAIRING_DONE })
    return this.switchOn(async () => {
      await this.read()
      const c = await this.client()
      if (!c) return this.set({ failed: '', note: NEEDS_POWER })
      if (!this.ids.length) return this.set({ failed: '', note: NEEDS_LINK })
      const ids = await this.yesFor(jobsQuestion, c)
      if (!ids) {
        this.d.log('[evani-link] setup: jobs from other PCs not switched on (the Windows box wasn’t answered Yes)')
        return this.set({ failed: '', note: '' })
      }
      // A pairing that started while the box was up: the gate stays closed (security review S1).
      if (this.pairingNow()) {
        this.d.log('[evani-link] setup: jobs from other PCs not switched on (a pairing started meanwhile)')
        return this.set({ failed: '', note: NEEDS_PAIRING_DONE })
      }
      try {
        const r = this.d.gate.write(true, ids, 'owner')
        this.d.log(`[evani-link] setup: jobs from other PCs ${r.on ? 'on' : 'off'}`)
        return this.set({ ...this.gateState(), failed: r.on ? '' : couldntSwitchOn(JOBS_WHAT), note: '' })
      } catch (e) {
        this.d.log(`[evani-link] setup: saving jobs on failed (${errCode(e)})`)
        return this.set({ ...this.gateState(), failed: couldntSwitchOn(JOBS_WHAT) })
      }
    })
  }

  // Evani.Link's own "Open to jobs": closed at once (PUT /v1/open). Evani.App never opens it.
  async closeAgentJobs(): Promise<LinkSetupView> {
    const c = await this.client()
    if (!c) return this.set({ failed: couldntSwitchOff(AGENT_JOBS_WHAT) })
    try {
      const s = await c.call('PUT', '/v1/open', { open: false })
      const open = s?.open === true
      this.d.log(`[evani-link] setup: Evani.Link's own jobs ${open ? 'still open' : 'closed'}`)
      return this.set({ agentJobs: { open, text: cleanName(s?.text), limits: openLimits(s?.conditions) }, failed: open ? couldntSwitchOff(AGENT_JOBS_WHAT) : '' })
    } catch (e) {
      this.d.log(`[evani-link] setup: closing Evani.Link's own jobs failed (${errCode(e)})`)
      return this.set({ failed: couldntSwitchOff(AGENT_JOBS_WHAT) })
    }
  }

  // "Unlink a PC" (DELETE /v1/peers/{id}): the PC by its row's handle (security review S1: never by a place in a list
  // that may have moved); a handle that no longer names a paired PC changes nothing. It also leaves the jobs gate.
  async unlink(h: unknown): Promise<LinkSetupView> {
    const id = this.idOf(h)
    if (!id) {
      await this.read()
      return this.set({ failed: LIST_CHANGED, note: '' })
    }
    const name = this.v.peers[this.ids.indexOf(id)]?.name
    const c = await this.client()
    if (!c) return this.set({ failed: `Couldn’t unlink ${name || 'that PC'}. Try again.` })
    // Is it watching this screen now? Asked before and after the unlink: its watch may not end with the unlink itself
    // (security review S2), so sharing is switched off if it was (a narrowing: no box). Unknown counts as watching.
    const watching = async (): Promise<boolean> => {
      try {
        const s = await c.call('GET', '/v1/screen/share')
        if (s?.sharing === false) return false
        if (s?.sharing !== true) return true
        return Array.isArray(s?.watchers) && s.watchers.some((w: any) => String(w?.id ?? '').toLowerCase() === id)
      } catch {
        return this.v.screen !== 'off'
      }
    }
    const watchedBefore = await watching()
    try {
      const r = await c.call('DELETE', `/v1/peers/${id}`)
      this.d.log('[evani-link] setup: a PC was unlinked')
      // Its look and its Live source end at once.
      this.forget(id)
      try {
        await this.d.unlinked?.(id)
      } catch {}
      try {
        const g = this.d.gate.read()
        if (g.peers.includes(id)) {
          const rest = g.peers.filter((p) => p !== id)
          this.d.gate.write(g.on && rest.length > 0, rest)
        }
      } catch {}
      let note = cleanName(r?.text) || `${name || 'That PC'} was unlinked.`
      let failed = ''
      if (watchedBefore || (await watching())) {
        let off = false
        try {
          await c.call('PUT', '/v1/screen/share', { sharing: false })
          off = (await c.call('GET', '/v1/screen/share'))?.sharing === false
        } catch (e) {
          this.d.log(`[evani-link] setup: switching screen sharing off after an unlink failed (${errCode(e)})`)
        }
        this.d.log(`[evani-link] setup: screen sharing ${off ? 'switched off' : 'still on'} so the unlinked PC stops seeing this screen`)
        if (off) note = unlinkedWatcherNote(name || 'That PC')
        else failed = couldntSwitchOff(SCREEN_WHAT)
      }
      await this.read()
      return this.set({ failed, note })
    } catch (e) {
      this.d.log(`[evani-link] setup: unlinking failed (${errCode(e)})`)
      await this.read()
      return this.set({ failed: `Couldn’t unlink ${name || 'that PC'}. Try again.` })
    }
  }

  // A new link starts with everything off: called when pairing reaches "Linked".
  async newLink(): Promise<void> {
    try {
      this.d.gate.write(false, [])
    } catch {}
    const c = await this.client()
    if (c) {
      try {
        await c.call('PUT', '/v1/screen/share', { sharing: false })
      } catch (e) {
        this.d.log(`[evani-link] setup: switching screen sharing off for the new link failed (${errCode(e)})`)
      }
    }
    try {
      await this.d.peripherals?.newLink()
    } catch {}
    this.d.log('[evani-link] setup: a new link: screen sharing, jobs and Allow peripherals off')
    const v = await this.read()
    if (v.screen !== 'off') this.set({ failed: couldntSwitchOff(SCREEN_WHAT) })
  }
}
