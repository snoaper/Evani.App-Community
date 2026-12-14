// "Let my other PC run jobs on this PC" (the setup card's jobs switch, src/shared/linkSetup.ts): Evani.App's own PC-wide
// gate for work another PC sends to this one. No Electron (tests/linkSetup.test.mjs, tests/linkJobsSwitch.test.mjs).
//
// Why Evani.App's own gate and not Evani.Link's "Open to jobs" (PUT /v1/open): the work another PC sends Evani.App is
// "Sync with…"'s, and Sync with… carries it as app messages, not Evani.Link jobs (docs/sync-with-link-contract.md rule 4:
// "Open to jobs" is not needed). Opening Evani.Link's job engine would let a linked PC start Evani.Link's own job kinds
// (Blender renders, self-tests) here as well, which the switch doesn't say, so Evani.App never opens it.
//
// How Sync with… uses it (projectSync.ts):
//   - at load: offerJobsSwitch(), and setJobsSyncSource() names the PCs a project is synced with (both PCs said yes in
//     a Windows box; paired through Evani.Link now) and the PCs whose own switch is off for this one;
//   - before it takes a job from another PC: jobsAllowedFrom(<that PC's Evani.Link device id>), on top of the project's
//     own Yes. false refuses it, and the hello to that PC says so, so its card shows the mirrored line.
// On by default for a PC a project is synced with (the owner, 19 Nov 2026: syncing a project is the Yes). The owner's
// Off is kept (ownerOff) until his own On, which waits for the Windows box (linkSetupCore.ts setJobs); Off is at once.
// An On from the box also lists the PCs it named: a PC linked later is not let in by it (a new link writes the list
// empty, newLink() in linkSetupCore.ts), only by a project synced with it, which asked on this PC first.

import fs from 'node:fs'
import path from 'node:path'

export interface JobsGateRecord {
  on: boolean // the box's On for the PCs it named
  peers: string[] // the Evani.Link device ids (64 hex, lower case) the owner's Yes named
  at: string // when it was last changed (ISO)
  ownerOff: boolean // the owner switched it off: nothing is taken from any PC until his own On
}

const OFF: JobsGateRecord = { on: false, peers: [], at: '', ownerOff: false }
// A saved gate that can't be read is closed, as if the owner had switched it off (it fails closed).
const CLOSED: JobsGateRecord = { ...OFF, ownerOff: true }
const DEVICE_ID = /^[0-9a-f]{64}$/

let offered = false
let file: string | null = null
// Evani.App's own Evani.Link is on and running (security review S5: the gate fails closed while it is off). Tests that
// don't name it get "on".
let agentOn: () => boolean = () => true
let rec: JobsGateRecord = { ...OFF }
// From Sync with…: the PCs a project is synced with (paired now), and the names of PCs that don't take jobs from this
// one (their own switch is off). Left out: none.
let synced: () => string[] = () => []
let refusedBy: () => string[] = () => []
// Whether that PC's last word named the same Evani account as this PC (Sync with… knows it from its hello). Left out
// (tests of the box alone): yes.
let sameAccount: (id: string) => boolean = () => true
const listeners = new Set<(why: 'gate' | 'peers') => void>()

// The saved gate, as read: no file is the default (on for synced PCs); anything unreadable or malformed is closed.
export function parseJobsGate(text: string | null): JobsGateRecord {
  if (text === null) return { ...OFF }
  try {
    const j = JSON.parse(text)
    if (!j || typeof j !== 'object' || Array.isArray(j)) return { ...CLOSED }
    const peers = Array.isArray(j.peers) ? j.peers.map((p: unknown) => String(p).toLowerCase()).filter((p: string) => DEVICE_ID.test(p)) : []
    // A record before the owner could use the switch (only the automatic "off" for a new link wrote it) has no
    // ownerOff: it is the default, never the owner's Off.
    return { on: j.on === true && peers.length > 0, peers, at: typeof j.at === 'string' ? j.at.slice(0, 40) : '', ownerOff: j.ownerOff === true }
  } catch {
    return { ...CLOSED }
  }
}

// Where the gate is kept (<data>\evani-link\jobs-from-other-pcs.json, beside Evani.Link's settings.json). Read once.
// on: whether Evani.App's own Evani.Link is on now (linkPair.ts: pairingEnabled).
export function initJobsGate(where: string, on?: () => boolean): void {
  file = where
  if (on) agentOn = on
  let text: string | null = null
  try {
    text = fs.readFileSync(where, 'utf8')
  } catch (e) {
    // No file: the default. Any other error: closed.
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') text = '{'
  }
  rec = parseJobsGate(text)
}

// Sync with… calls this when it is in this Evani.App.
export function offerJobsSwitch(): void {
  offered = true
}
export function jobsSwitchOffered(): boolean {
  return offered
}

// Sync with… names the PCs a project is synced with, and the PCs that refuse jobs from this one.
export function setJobsSyncSource(src: { synced: () => string[]; refusedBy: () => string[]; sameAccount?: (id: string) => boolean }): void {
  synced = src.synced
  refusedBy = src.refusedBy
  if (src.sameAccount) sameAccount = src.sameAccount
}

// 'gate': this PC's switch changed (Sync with… tells the other PCs at once). 'peers': what the other PCs said changed
// (the card reads again). Returns a function that stops listening.
export function onJobsGateChange(fn: (why: 'gate' | 'peers') => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}
export function jobsGateChanged(why: 'gate' | 'peers'): void {
  for (const fn of listeners) {
    try {
      fn(why)
    } catch {}
  }
}

const syncedNow = (): string[] => {
  try {
    return (synced() ?? []).map((p) => String(p).toLowerCase()).filter((p) => DEVICE_ID.test(p))
  } catch {
    return []
  }
}

export function jobsGate(): JobsGateRecord {
  return { ...rec, peers: [...rec.peers] }
}

// What the card shows: On while the owner hasn't switched it off and a PC may send work here (a project synced with
// it, or the box's On).
export function jobsSwitchShownOn(): boolean {
  return !rec.ownerOff && ((rec.on && rec.peers.length > 0) || syncedNow().length > 0)
}

// The names of linked PCs whose own switch is off for this one: work typed here doesn't go there (the mirrored line).
export function jobsRefusedBy(): string[] {
  try {
    return [...new Set((refusedBy() ?? []).map((n) => String(n)).filter(Boolean))].slice(0, 8)
  } catch {
    return []
  }
}

// Saves first, then counts: a gate that couldn't be saved switched ON stays off; switched OFF it is off in memory at
// once whatever the disk says, and the error is passed on so the card can say it may come back after a restart.
// by 'owner': his click (Off is kept until his own On). 'auto' (a new link, a PC unlinked): the owner's Off stays.
export function setJobsGate(on: boolean, peers: string[] = [], by: 'owner' | 'auto' = 'auto'): JobsGateRecord {
  const ids = [...new Set(peers.map((p) => String(p).toLowerCase()).filter((p) => DEVICE_ID.test(p)))]
  const ownerOff = by === 'owner' ? !on : rec.ownerOff
  const at = new Date().toISOString()
  const next: JobsGateRecord = on && ids.length && !ownerOff ? { on: true, peers: ids, at, ownerOff: false } : { ...OFF, at, ownerOff }
  if (!on) rec = next
  try {
    if (file) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2))
      fs.renameSync(tmp, file)
    }
    rec = next
  } finally {
    jobsGateChanged('gate')
  }
  return jobsGate()
}

// The one question Sync with… asks before taking work from another PC: for every job, on top of the project's own Yes
// (the jobs box promises "each project still needs its own Yes"; docs/sync-with-link-contract.md). Closed while
// Evani.Link is off and after the owner's Off; the setup card's every read drops PCs no longer paired from the box's
// list (linkSetupCore.ts trimGate), and Sync with… names only PCs paired now.
export function jobsAllowedFrom(peerId: string): boolean {
  const id = String(peerId ?? '').toLowerCase()
  let on = false
  try {
    on = agentOn() === true
  } catch {}
  if (!offered || !on || rec.ownerOff || !DEVICE_ID.test(id)) return false
  if (syncedNow().includes(id)) return true // the default: synced, paired now, the same Evani account
  let same = false
  try {
    same = sameAccount(id) === true
  } catch {}
  return rec.on && rec.peers.includes(id) && same // the box's On, for the PCs it named, on the same account too
}

// Tests only: back to a fresh start.
export function resetJobsGateForTests(): void {
  offered = false
  file = null
  agentOn = () => true
  rec = { ...OFF }
  synced = () => []
  refusedBy = () => []
  sameAccount = () => true
  listeners.clear()
}
