// Move a running job to the owner's other PC: the exchange on both sides (docs/job-handoff.md, section 2).
// Electron-free; the wiring is jobHandoff.ts. tests/jobHandoff.test.mjs runs two of these over the sync engine and
// the stand-in of Evani.Link.
//
// One owner at every moment. The sender (the PC the job runs on) owns it until it has saved "committed" for one PC
// and epoch; the receiver starts it only on `go`, and `go` is sent only after that save. So:
//   - anything that goes wrong before the commit (a refusal, the link dropping, no answer, the owner's Keep it here,
//     Stop or Pause) leaves it with the sender; the receiver, which never got `go`, never starts it;
//   - after the commit the sender never carries it on by itself; Take it back gets it back only when the receiver
//     answers the cancel with "never started".
// Every record is saved before the message that depends on it is sent.

import type { HandoffMsg, HandoffPhase, HandoffView } from '../shared/jobHandoff'
import { handoffLine, parseHandoff, waitingWords } from '../shared/jobHandoff'

export const HANDOFF_TIMES = {
  wantMs: 2 * 60_000, // no `want` after the offer
  readyMs: 10 * 60_000, // no `ready` after the offer
  awayMs: 60_000, // the chosen PC not among those that can take a job, while pending or before `want`
  shownMs: 10 * 60_000, // a failed or cancelled line stays on the row
  syncMs: 7 * 60_000, // setting up the project's sync first: both boxes answered (each closes by itself as No after 5 min)
  cancelForMs: 24 * 3600_000, // a cancel is sent again until answered, this long
  keepMs: 7 * 24 * 3600_000 // finished records
}

// A helper of the job, as the wiring sees it now.
export interface HelperNow {
  id: string
  // running: working; parking: asked to stop at the end of its step; parked: stopped there by the handoff, its
  // checkpoint saved; ended: finished (or never running); stopped: the owner stopped it; paused: the owner (or the
  // orchestrator) paused it.
  state: 'running' | 'parking' | 'parked' | 'ended' | 'stopped' | 'paused'
  safe: boolean // its saved checkpoint is a safe one (only meaningful when parked)
  inStep: boolean
}

export interface JobNow {
  title: string
  helpers: HelperNow[]
  turnBusy: boolean // the orchestrator's turn is still working on it
  stopped: boolean // the owner stopped the request
  wait: string[] // tied to this PC and still running: wait (plain words)
  refuse: string[] // tied to this PC: can't move (plain words)
}

export interface Offer {
  id: string
  epoch: number
  title: string
  fileId: string
  size: number
  sha256: string
  models: string[]
  helpers: number
}

export interface HandoffDeps {
  now(): number
  newId(): string // 32 hex digits
  load(): unknown
  save(v: unknown): void
  // The PCs that can take a job of this project now (shared/jobHandoff.ts handoffTargets): ids and names.
  targets(projectId: string): { pc: string; name: string; needsSync?: boolean }[]
  // A linked PC this project isn't synced with yet: where its sync stands, and the ordinary Sync with… set-up (both
  // PCs' yes; docs/job-handoff.md section 1a). Left out: such a PC is never offered.
  sync?: { state(projectId: string, pc: string): string; bind(projectId: string, pc: string): Promise<void> }
  send(pc: string, projectId: string, m: HandoffMsg): Promise<void> // through the sync engine; throws when it can't
  link: {
    expectFile(id: string, from: string, size: number, sha256: string): Promise<void>
    unexpectFile(id: string): Promise<void>
    sendFile(to: string, id: string, file: string, size: number, sha256: string): Promise<{ state: string; failed: string }>
    file(id: string): Promise<{ state: string; path: string; failed: string } | null>
    deleteFile(id: string): Promise<void>
  }
  sender: {
    job(projectId: string, jobKey: string): JobNow | null
    park(projectId: string, helperId: string, to: string): void // the job pause, by the handoff (`to`: the other PC's name)
    unpark(projectId: string, helperId: string): Promise<void> // carries it on here (only one the handoff parked)
    // Packs the job for that PC into one file Evani.Link can send (its name in Evani.Link's out folder).
    pack(projectId: string, jobKey: string, pc: string, id: string): Promise<{ file: string; size: number; sha256: string; models: string[]; helpers: number }>
    dropPack(file: string): void
    moved(projectId: string, jobKey: string, name: string, parked: string[], pc: string): void // this PC gave it up
    back(projectId: string, jobKey: string): void // taken back after the commit ("never started" there)
  }
  receiver: {
    // Why this PC can't take it now ('' when it can): its switch, the project, its models on its own accounts.
    check(from: string, projectId: string, offer: Offer): string
    // Opens the package (nothing runs): '' when it is ready to start, else why not.
    stage(from: string, projectId: string, offer: Offer, file: string): Promise<{ ok: true; staged: string } | { ok: false; why: string }>
    start(from: string, projectId: string, offer: Offer, staged: string): Promise<void>
    discard(projectId: string, staged: string): void
  }
  changed(projectId: string): void
  log(line: string): void
}

type SendPhase = HandoffPhase | 'committed' | 'syncing'

export interface SendRec {
  id: string
  epoch: number
  projectId: string
  jobKey: string
  pc: string
  name: string
  phase: SendPhase
  parked: string[] // helpers this handoff parked (only these are ever carried on again by it)
  why: string
  waitingFor: string
  at: number
  phaseAt: number
  awaySince: number
  fileId: string
  file: string
  size: number
  sha256: string
  wanted: boolean
  cancel: { at: number; done: boolean } | null // a cancel to send until answered (before the commit, or Take it back)
  takeBack: boolean
}

type RecvPhase = 'want' | 'ready' | 'started' | 'cancelled' | 'refused'
export interface RecvRec {
  id: string
  epoch: number
  projectId: string
  from: string
  offer: Offer
  phase: RecvPhase
  staged: string
  why: string
  at: number
}

interface Saved {
  v: 1
  out: SendRec[]
  in: RecvRec[]
}

const OPEN: SendPhase[] = ['syncing', 'pending', 'packing', 'offered', 'committed', 'moving']

export function createJobHandoff(d: HandoffDeps) {
  const saved = (d.load() as Saved | null) ?? null
  const out = new Map<string, SendRec>((saved?.v === 1 ? saved.out : []).map((r) => [r.id, r]))
  const inbox = new Map<string, RecvRec>((saved?.v === 1 ? saved.in : []).map((r) => [r.id, r]))
  const busy = new Set<string>() // a packing or staging under way (ids)
  let stopped = false

  const save = () => d.save({ v: 1, out: [...out.values()], in: [...inbox.values()] } satisfies Saved)
  const send = async (pc: string, projectId: string, m: HandoffMsg): Promise<boolean> => {
    try {
      await d.send(pc, projectId, m)
      return true
    } catch (e) {
      d.log(`handoff: couldn't send ${m.t}: ${String((e as Error)?.message ?? e).slice(0, 160)}`)
      return false
    }
  }
  const openFor = (projectId: string, jobKey: string) => [...out.values()].find((r) => r.projectId === projectId && r.jobKey === jobKey && OPEN.includes(r.phase))
  const set = (r: SendRec, phase: SendPhase, extra: Partial<SendRec> = {}) => {
    Object.assign(r, extra, { phase, phaseAt: d.now() })
    save()
    d.changed(r.projectId)
  }

  // After a restart: a sender that hadn't reached the commit point carries the job on here (its cancel goes out);
  // one that had keeps sending `go` (or its Take it back's cancel). A receiver holding `ready` waits for `go` or a
  // cancel; it never starts by itself.
  for (const r of out.values()) {
    if (r.phase === 'syncing' || r.phase === 'pending' || r.phase === 'packing' || r.phase === 'offered') {
      r.phase = 'failed'
      r.why = 'Evani.App restarted before it could move'
      r.phaseAt = d.now()
      r.cancel = r.fileId || r.wanted ? { at: d.now(), done: false } : null
    }
  }
  save()

  // ---- The owner's click (sender) ----

  function start(projectId: string, jobKey: string, pc: string): HandoffView {
    if (openFor(projectId, jobKey)) throw new Error('This job is already being moved.')
    const target = d.targets(projectId).find((t) => t.pc === pc)
    if (!target) throw new Error('That PC can’t take a job right now.')
    const job = d.sender.job(projectId, jobKey)
    if (!job) throw new Error('That job isn’t running here.')
    if (job.stopped) throw new Error('You stopped this job, so it isn’t moved.')
    if (job.helpers.some((h) => h.state === 'paused')) throw new Error('A helper of this job is paused: resume it first, then move it.')
    // An earlier try of this job: the next one has a higher epoch, so nothing about the old one counts.
    const prev = [...out.values()].filter((r) => r.projectId === projectId && r.jobKey === jobKey).reduce((n, r) => Math.max(n, r.epoch), 0)
    const r: SendRec = { id: d.newId(), epoch: prev + 1, projectId, jobKey, pc, name: target.name, phase: 'pending', parked: [], why: '', waitingFor: '', at: d.now(), phaseAt: d.now(), awaySince: 0, fileId: '', file: '', size: 0, sha256: '', wanted: false, cancel: null, takeBack: false }
    // Not synced with that PC yet: the project's sync is set up first (the job runs on here meanwhile).
    if (target.needsSync) {
      if (!d.sync) throw new Error('That PC can’t take a job right now.')
      r.phase = 'syncing'
      r.waitingFor = `setting up this project’s sync with ${r.name}: waiting for your yes here, then for ${r.name} to accept`
      const sync = d.sync
      void sync.bind(projectId, pc).then(
        () => {
          // This PC's own box said No (nothing was asked of the other PC): not moved.
          if (r.phase === 'syncing' && sync.state(projectId, pc) === 'none') void giveUp(r, 'cancelled', 'you said no to syncing this project with ' + r.name, true)
        },
        () => void (r.phase === 'syncing' && giveUp(r, 'failed', `this project’s sync with ${r.name} couldn’t be set up`, true))
      )
    }
    out.set(r.id, r)
    save()
    d.log(`handoff ${r.id.slice(0, 8)}: ${job.title} → ${r.name} (${r.phase})`)
    d.changed(projectId)
    void tickOut(r)
    return view(r)
  }

  // "Keep it here" before the commit point, or "Take it back" after it.
  async function cancel(projectId: string, jobKey: string): Promise<HandoffView | null> {
    const r = openFor(projectId, jobKey)
    if (!r) return null
    if (r.phase === 'committed' || r.phase === 'moving') {
      r.takeBack = true
      r.cancel = { at: d.now(), done: false }
      save()
      d.changed(projectId)
      await send(r.pc, r.projectId, { t: 'cancel', id: r.id, epoch: r.epoch })
      return view(r)
    }
    await giveUp(r, 'cancelled', 'you kept it here', true)
    return view(r)
  }

  // Before the commit point: the job stays (or comes back) here. `carryOn`: the helpers this handoff parked carry on
  // (false after the owner's Stop or Pause: his stays).
  async function giveUp(r: SendRec, phase: 'failed' | 'cancelled', why: string, carryOn: boolean): Promise<void> {
    const told = r.wanted || !!r.fileId
    set(r, phase, { why, waitingFor: '', cancel: told ? { at: d.now(), done: false } : null })
    d.log(`handoff ${r.id.slice(0, 8)}: ${phase}: ${why}`)
    if (r.file) d.sender.dropPack(r.file)
    if (told) await send(r.pc, r.projectId, { t: 'cancel', id: r.id, epoch: r.epoch })
    if (carryOn) await carryOnHere(r)
  }

  async function carryOnHere(r: SendRec): Promise<void> {
    const job = d.sender.job(r.projectId, r.jobKey)
    for (const id of r.parked) {
      const h = job?.helpers.find((x) => x.id === id)
      // Only one still parked by the handoff: never one the owner stopped or paused meanwhile.
      if (h && (h.state === 'parked' || h.state === 'parking')) {
        try {
          await d.sender.unpark(r.projectId, id)
        } catch (e) {
          d.log(`handoff ${r.id.slice(0, 8)}: couldn't carry ${id} on: ${String((e as Error)?.message ?? e).slice(0, 160)}`)
        }
      }
    }
    r.parked = []
    save()
    d.changed(r.projectId)
  }

  // ---- The sender's tick ----

  async function tickOut(r: SendRec): Promise<void> {
    if (stopped || busy.has(r.id)) return
    const now = d.now()
    if (r.cancel && !r.cancel.done && (r.phase === 'failed' || r.phase === 'cancelled' || r.takeBack)) {
      if (now - r.cancel.at > HANDOFF_TIMES.cancelForMs) r.cancel.done = true
      else await send(r.pc, r.projectId, { t: 'cancel', id: r.id, epoch: r.epoch })
    }
    if (r.phase === 'committed' || r.phase === 'moving') {
      if (!r.takeBack) await send(r.pc, r.projectId, { t: 'go', id: r.id, epoch: r.epoch })
      const up = d.targets(r.projectId).some((t) => t.pc === r.pc)
      const waitingFor = up ? '' : 'the link is down; it goes on when the link is back'
      if (waitingFor !== r.waitingFor) set(r, 'moving', { waitingFor })
      return
    }
    if (r.phase === 'syncing') return tickSyncing(r, now)
    if (r.phase !== 'pending' && r.phase !== 'packing' && r.phase !== 'offered') return

    // The chosen PC can still take it?
    const up = d.targets(r.projectId).some((t) => t.pc === r.pc)
    if (!up) {
      if (!r.awaySince) r.awaySince = now
      if (now - r.awaySince > HANDOFF_TIMES.awayMs) return giveUp(r, 'failed', `the link to ${r.name} dropped`, true)
    } else r.awaySince = 0

    const job = d.sender.job(r.projectId, r.jobKey)
    if (!job) return giveUp(r, 'failed', 'the job isn’t running here any more', false)
    // The owner's Stop or Pause wins: the handoff ends and his stays.
    if (job.stopped || job.helpers.some((h) => h.state === 'stopped' && r.parked.includes(h.id)))
      return giveUp(r, 'cancelled', 'you stopped it', true)
    if (job.helpers.some((h) => h.state === 'paused')) return giveUp(r, 'cancelled', 'you paused it', true)
    // A helper the handoff parked that runs again: the owner resumed it.
    if (r.parked.some((id) => job.helpers.find((h) => h.id === id)?.state === 'running')) return giveUp(r, 'cancelled', 'you resumed it', true)
    if (job.refuse.length) return giveUp(r, 'failed', job.refuse[0], true)

    if (r.phase === 'offered') {
      if (!r.wanted && now - r.phaseAt > HANDOFF_TIMES.wantMs) return giveUp(r, 'failed', `${r.name} didn’t answer`, true)
      if (now - r.phaseAt > HANDOFF_TIMES.readyMs) return giveUp(r, 'failed', `${r.name} didn’t confirm it had the work`, true)
      return
    }
    if (r.phase === 'packing') return

    // Pending: each running helper is parked at the end of the step it is on; nothing is cut off.
    let changedParked = false
    for (const h of job.helpers) {
      if (h.state === 'running' && !r.parked.includes(h.id)) {
        d.sender.park(r.projectId, h.id, r.name)
        r.parked.push(h.id)
        changedParked = true
      }
    }
    if (changedParked) save()
    const inStep = job.helpers.filter((h) => h.state === 'running' || h.state === 'parking').length
    const unsafe = job.helpers.filter((h) => h.state === 'parked' && !h.safe)
    if (unsafe.length) return giveUp(r, 'failed', 'a helper stopped without a safe checkpoint', true)
    const waitingFor = waitingWords({ inStep, turn: job.turnBusy, other: job.wait })
    if (waitingFor !== r.waitingFor) {
      r.waitingFor = waitingFor
      save()
      d.changed(r.projectId)
    }
    if (waitingFor || !up) return

    // The safe moment: every helper parked with its checkpoint saved (or ended), the turn over, nothing machine-bound
    // running. Pack, then offer.
    set(r, 'packing', { waitingFor: '' })
    busy.add(r.id)
    try {
      const p = await d.sender.pack(r.projectId, r.jobKey, r.pc, r.id)
      if ((r.phase as SendPhase) !== 'packing') {
        d.sender.dropPack(p.file)
        return
      }
      const fileId = d.newId()
      set(r, 'offered', { file: p.file, size: p.size, sha256: p.sha256, fileId })
      const sent = await send(r.pc, r.projectId, { t: 'offer', id: r.id, epoch: r.epoch, title: job.title, fileId, size: p.size, sha256: p.sha256, models: p.models, helpers: p.helpers })
      if (!sent) await giveUp(r, 'failed', `the link to ${r.name} dropped`, true)
    } catch (e) {
      if ((r.phase as SendPhase) === 'packing') await giveUp(r, 'failed', `its work couldn’t be packed (${String((e as Error)?.message ?? e).slice(0, 120)})`, true)
    } finally {
      busy.delete(r.id)
    }
  }

  // Setting up the project's sync with that PC first. The job runs here meanwhile (nothing is parked); a No on either PC,
  // no answer in time or the link dropping is the normal failure path.
  async function tickSyncing(r: SendRec, now: number): Promise<void> {
    const job = d.sender.job(r.projectId, r.jobKey)
    if (!job) return giveUp(r, 'failed', 'the job isn’t running here any more', false)
    if (job.stopped) return giveUp(r, 'cancelled', 'you stopped it', true)
    if (job.helpers.some((h) => h.state === 'paused')) return giveUp(r, 'cancelled', 'you paused it', true)
    const state = d.sync?.state(r.projectId, r.pc) ?? 'none'
    const listed = d.targets(r.projectId).find((t) => t.pc === r.pc)
    if (!listed) {
      if (!r.awaySince) r.awaySince = now
      if (now - r.awaySince > HANDOFF_TIMES.awayMs) return giveUp(r, 'failed', `the link to ${r.name} dropped while setting up sync`, true)
    } else r.awaySince = 0
    if (state === 'declined') return giveUp(r, 'failed', `${r.name} didn’t agree to sync this project`, true)
    if (state === 'on' && listed && !listed.needsSync) {
      // Synced, and that PC's Evani.App has said hello: now the move itself, at the next safe moment.
      set(r, 'pending', { waitingFor: '' })
      return tickOut(r)
    }
    if (now - r.at > HANDOFF_TIMES.syncMs) return giveUp(r, 'failed', `nobody accepted syncing this project on ${r.name} in time`, true)
    const waitingFor = state === 'asked' ? `setting up this project’s sync with ${r.name}: waiting for someone at ${r.name} to accept` : state === 'on' ? `this project is now synced with ${r.name}; waiting for it to check in` : r.waitingFor
    if (waitingFor !== r.waitingFor) set(r, 'syncing', { waitingFor })
  }

  // ---- The receiver's tick ----

  async function tickIn(r: RecvRec): Promise<void> {
    if (stopped || busy.has(r.id) || r.phase !== 'want') return
    const f = await d.link.file(r.offer.fileId).catch(() => null)
    if (!f || f.state === 'queued' || f.state === 'sending' || f.state === 'receiving') {
      if (d.now() - r.at > HANDOFF_TIMES.readyMs) return refuse(r, 'the work didn’t arrive in time')
      return
    }
    if (f.state !== 'done' || !f.path) return refuse(r, `the work didn’t arrive (${f.failed || f.state})`)
    busy.add(r.id)
    try {
      const s = await d.receiver.stage(r.from, r.projectId, r.offer, f.path)
      if (r.phase !== 'want') {
        if (s.ok) d.receiver.discard(r.projectId, s.staged)
        return
      }
      if (!s.ok) return refuse(r, s.why)
      r.phase = 'ready'
      r.staged = s.staged
      save()
      await send(r.from, r.projectId, { t: 'ready', id: r.id, epoch: r.epoch })
    } catch (e) {
      await refuse(r, `its work couldn’t be opened here (${String((e as Error)?.message ?? e).slice(0, 120)})`)
    } finally {
      busy.delete(r.id)
      void d.link.deleteFile(r.offer.fileId)
    }
  }

  async function refuse(r: RecvRec, why: string): Promise<void> {
    r.phase = 'refused'
    r.why = why
    if (r.staged) d.receiver.discard(r.projectId, r.staged)
    r.staged = ''
    save()
    void d.link.unexpectFile(r.offer.fileId)
    await send(r.from, r.projectId, { t: 'refuse', id: r.id, epoch: r.epoch, why })
  }

  // ---- Messages ----

  async function receive(from: string, projectId: string, raw: unknown): Promise<void> {
    const m = parseHandoff(raw)
    if (!m || stopped) return
    switch (m.t) {
      // Receiver
      case 'offer': {
        const known = inbox.get(m.id)
        if (known) {
          if (known.from !== from || known.epoch !== m.epoch) return
          // A repeat: the same answer again.
          if (known.phase === 'want') await send(from, projectId, { t: 'want', id: m.id, epoch: m.epoch })
          if (known.phase === 'ready') await send(from, projectId, { t: 'ready', id: m.id, epoch: m.epoch })
          if (known.phase === 'refused' || known.phase === 'cancelled') await send(from, projectId, { t: 'refuse', id: m.id, epoch: m.epoch, why: known.why || 'it was cancelled' })
          return
        }
        const offer: Offer = { id: m.id, epoch: m.epoch, title: m.title, fileId: m.fileId, size: m.size, sha256: m.sha256, models: m.models, helpers: m.helpers }
        const r: RecvRec = { id: m.id, epoch: m.epoch, projectId, from, offer, phase: 'want', staged: '', why: '', at: d.now() }
        inbox.set(m.id, r)
        const why = d.receiver.check(from, projectId, offer)
        if (why) return refuse(r, why)
        try {
          await d.link.expectFile(m.fileId, from, m.size, m.sha256)
        } catch (e) {
          return refuse(r, `there is no room for its work here (${String((e as Error)?.message ?? e).slice(0, 80)})`)
        }
        save()
        await send(from, projectId, { t: 'want', id: m.id, epoch: m.epoch })
        return
      }
      case 'go': {
        const r = inbox.get(m.id)
        if (!r || r.from !== from || r.epoch !== m.epoch) {
          // Never held here: it never started.
          if (!r) await send(from, projectId, { t: 'cancelled', id: m.id, epoch: m.epoch, started: false })
          return
        }
        if (r.phase === 'started') return void (await send(from, projectId, { t: 'started', id: r.id, epoch: r.epoch }))
        if (r.phase !== 'ready') return void (await send(from, projectId, { t: 'cancelled', id: r.id, epoch: r.epoch, started: false }))
        // Saved before anything starts: a repeat `go` never starts it twice.
        r.phase = 'started'
        save()
        try {
          await d.receiver.start(from, r.projectId, r.offer, r.staged)
        } catch (e) {
          d.log(`handoff ${r.id.slice(0, 8)}: starting it here failed: ${String((e as Error)?.message ?? e).slice(0, 160)}`)
        }
        await send(from, projectId, { t: 'started', id: r.id, epoch: r.epoch })
        return
      }
      case 'cancel': {
        const r = inbox.get(m.id)
        if (!r) return void (await send(from, projectId, { t: 'cancelled', id: m.id, epoch: m.epoch, started: false }))
        if (r.from !== from || r.epoch !== m.epoch) return
        if (r.phase === 'started') return void (await send(from, projectId, { t: 'cancelled', id: r.id, epoch: r.epoch, started: true }))
        if (r.staged) d.receiver.discard(r.projectId, r.staged)
        if (r.phase === 'want') void d.link.unexpectFile(r.offer.fileId)
        r.phase = 'cancelled'
        r.staged = ''
        r.why = 'it was cancelled'
        save()
        await send(from, projectId, { t: 'cancelled', id: r.id, epoch: r.epoch, started: false })
        return
      }
      // Sender
      default: {
        const r = out.get(m.id)
        if (!r || r.pc !== from || r.epoch !== m.epoch) return
        if (m.t === 'want') {
          if (r.phase !== 'offered') return void (r.phase === 'failed' || r.phase === 'cancelled' ? await send(from, r.projectId, { t: 'cancel', id: r.id, epoch: r.epoch }) : undefined)
          if (r.wanted) return
          r.wanted = true
          save()
          try {
            const s = await d.link.sendFile(from, r.fileId, r.file, r.size, r.sha256)
            if (s.state === 'failed' || s.state === 'cancelled') await giveUp(r, 'failed', `its work couldn’t be sent (${s.failed || s.state})`, true)
          } catch (e) {
            await giveUp(r, 'failed', `its work couldn’t be sent (${String((e as Error)?.message ?? e).slice(0, 80)})`, true)
          }
          return
        }
        if (m.t === 'ready') {
          if (r.phase !== 'offered') {
            // Too late: this side gave it up already. The cancel makes the other PC drop what it holds.
            if (r.phase === 'failed' || r.phase === 'cancelled') await send(from, r.projectId, { t: 'cancel', id: r.id, epoch: r.epoch })
            return
          }
          // The commit point: saved before `go` is sent. From here this PC never carries it on by itself.
          set(r, 'committed', { waitingFor: '' })
          d.log(`handoff ${r.id.slice(0, 8)}: committed to ${r.name}`)
          d.sender.moved(r.projectId, r.jobKey, r.name, r.parked, r.pc)
          if (r.file) d.sender.dropPack(r.file)
          if (await send(from, r.projectId, { t: 'go', id: r.id, epoch: r.epoch })) set(r, 'moving')
          return
        }
        if (m.t === 'refuse') {
          if (r.phase === 'pending' || r.phase === 'packing' || r.phase === 'offered') await giveUp(r, 'failed', m.why, true)
          return
        }
        if (m.t === 'started') {
          if (r.phase === 'committed' || r.phase === 'moving') set(r, 'moved', { waitingFor: '', takeBack: false, cancel: null })
          return
        }
        if (m.t === 'cancelled') {
          if (r.cancel) r.cancel.done = true
          if ((r.phase === 'committed' || r.phase === 'moving') && r.takeBack) {
            if (m.started) set(r, 'moved', { takeBack: false, cancel: null, waitingFor: '' })
            else {
              // Never started there: it is this PC's again.
              set(r, 'cancelled', { why: 'you took it back before it started there', takeBack: false })
              d.sender.back(r.projectId, r.jobKey)
              await carryOnHere(r)
            }
            return
          }
          save()
        }
      }
    }
  }

  // ---- Every second or so ----

  async function tick(): Promise<void> {
    const now = d.now()
    for (const r of [...out.values()]) {
      if (!OPEN.includes(r.phase) && now - r.phaseAt > HANDOFF_TIMES.keepMs && (!r.cancel || r.cancel.done)) out.delete(r.id)
      else await tickOut(r)
    }
    for (const r of [...inbox.values()]) {
      if (r.phase !== 'want' && r.phase !== 'ready' && now - r.at > HANDOFF_TIMES.keepMs) inbox.delete(r.id)
      else await tickIn(r)
    }
  }

  function view(r: SendRec): HandoffView {
    const phase: HandoffPhase = r.phase === 'committed' ? 'moving' : r.phase === 'syncing' ? 'pending' : r.phase
    return {
      projectId: r.projectId,
      jobKey: r.jobKey,
      name: r.name,
      phase,
      line: handoffLine({ phase, name: r.name, waitingFor: r.waitingFor, why: r.why }),
      ...(r.waitingFor ? { waitingFor: r.waitingFor } : {}),
      canCancel: r.phase === 'syncing' || r.phase === 'pending' || r.phase === 'packing' || r.phase === 'offered',
      canTakeBack: (r.phase === 'committed' || r.phase === 'moving') && !r.takeBack,
      at: r.phaseAt
    }
  }

  // What the Agenda shows: the latest try of each job, while it is open, moved, or failed or cancelled recently.
  function views(projectId: string): HandoffView[] {
    const now = d.now()
    const latest = new Map<string, SendRec>()
    for (const r of out.values()) if (r.projectId === projectId && (latest.get(r.jobKey)?.epoch ?? 0) < r.epoch) latest.set(r.jobKey, r)
    return [...latest.values()].filter((r) => OPEN.includes(r.phase) || r.phase === 'moved' || now - r.phaseAt < HANDOFF_TIMES.shownMs).map(view)
  }

  return {
    start,
    cancel,
    receive,
    tick,
    views,
    // A job of this project being moved, or moved: its helpers mustn't be carried on here by anything else.
    holds: (projectId: string, helperId: string): boolean => [...out.values()].some((r) => r.projectId === projectId && r.parked.includes(helperId) && r.phase !== 'failed' && r.phase !== 'cancelled'),
    idle: async (): Promise<void> => {
      while (busy.size) await new Promise((resolve) => setTimeout(resolve, 5))
    },
    stop: (): void => {
      stopped = true
    },
    peek: () => ({ out: structuredClone([...out.values()]), in: structuredClone([...inbox.values()]) })
  }
}

export type JobHandoff = ReturnType<typeof createJobHandoff>
