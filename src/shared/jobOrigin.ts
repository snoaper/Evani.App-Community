// Where a job in the Threads tab was asked from, when the project is synced through Evani.Link (the owner, 19 Nov 2026:
// "When Evani.link is on, identify where a job comes from. This PC or other PC."). One place works it out, so the PC's
// Threads rows, the pop-out and the phone say the same thing; the badge itself is PcBadge.tsx (the chat's two-PC badge,
// colour from pcHue in syncBadge.ts). Pure: no Electron, no React (tests/jobOrigin.test.mjs).
//
// The facts come from what the sync engine already keeps (SyncView.origins, built in syncEngineCore.ts view): every job
// another PC placed here, or handed over to this PC with the job-handoff icon, is a record whose request id is the job's
// id; it names the PC the job came from. A request nobody placed here was asked on this PC. A helper a request starts
// carries that request's id (submittedRequest), so it reads the same as its request.

import type { SyncView } from './projectSync'

// One job that came from another PC: its name, and whether the owner handed it over while it ran (job-handoff icon).
export interface OriginHost {
  pc: string
  moved?: boolean
}

export interface OriginFacts {
  on: boolean // Evani.Link is on and this project is synced with another PC: only then is anything shown
  thisPc: string
  hosts: Readonly<Record<string, OriginHost>> // by request id (the job's id as a UUID)
}

export interface JobOrigin {
  here: boolean // asked on this PC
  pc: string // the PC it was asked on (this PC's own name when `here`)
  title: string // the tooltip's headline
}

export const NO_ORIGINS: OriginFacts = { on: false, thisPc: '', hosts: {} }

// Link off, no sync, or nothing known yet: show nothing new.
export function originFactsOf(view: Pick<SyncView, 'synced' | 'problem' | 'thisPc' | 'origins'> | null | undefined): OriginFacts {
  if (!view || !view.synced || view.problem === 'off') return NO_ORIGINS
  return { on: true, thisPc: view.thisPc, hosts: view.origins ?? {} }
}

// `requestId`: the row's own request; `helperOf`: the request a helper was started for (its submittedRequest). The
// helper's origin is that of its request. `movedTo`: the PC the owner handed this job to (job-handoff icon), when it
// runs there now. null: show nothing (link off, not synced).
export function jobOrigin(ids: { requestId?: string | null; helperOf?: string | null }, facts: OriginFacts, o: { movedTo?: string } = {}): JobOrigin | null {
  if (!facts.on) return null
  const id = String(ids.requestId || ids.helperOf || '').toLowerCase()
  const host = id ? facts.hosts[id] : undefined
  if (host) {
    const pc = host.pc || 'the other PC'
    return { here: false, pc, title: host.moved ? `Handed over from ${pc} · running on this PC` : `Asked on ${pc} · running on this PC` }
  }
  const name = facts.thisPc ? ` (${facts.thisPc})` : ''
  const away = o.movedTo ? ` · moved to ${o.movedTo}` : ''
  return { here: true, pc: facts.thisPc, title: `Asked on this PC${name}${away}` }
}

// The badge's whole tooltip (FloatTip): the headline, then what the icon and its colour mean (the same words as the chat's
// badge, for a job).
export const originTooltip = (o: JobOrigin): string => `${o.title}\nThe computer icon shows which PC this job was asked on. Its colour belongs to that PC: the same PC always has the same colour.`
