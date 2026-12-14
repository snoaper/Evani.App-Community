// The phone desk (docs/refactor/stage5-job-core.md 3.3, 8.1, 10.4 S7): what the PC knows about the phone pages that
// connect, and the shadow's comparison of what each page would draw itself with the PC's own words. Electron-free; wired
// by jobPhone.ts. Tests: tests/jobPhone.test.mjs.
//
//   hello(device, hello)   a page says what it understands when it connects (phone.hello); the answer is the switch's
//                          mode and how the PC's own Threads tab draws (jobs.readers, jobs.plans), so the page draws
//                          the same
//   sendsExtras()          whether any page that connected lately reads the PC's words (an older page never says hello:
//                          it then gets exactly today's data)
//   seen(pid, dev, seen)   a page's own differences from the PC's words (shadow and on): logged when they change,
//                          counted per field; "expected" when the page's build is not the PC's (PHONE-019: the reason
//                          S7 draws the PC's words), "unexpected" when the same build differs (a bug)
//   watch(pid, views)      with the switch on: a waiting job whose words for the phone hold a forbidden word trips it off
//   report(pid)            shadow.json "phone"
//
// What it logs holds job numbers, card ids, field names and fixed labels only: never a task's words or a card's question.

import { forbiddenShown, type Shown } from '../shared/jobStatus'
import { PHONE_CAPS, carriedShown, phoneDiffKey, type PhoneDiff, type PhoneHello, type PhoneHelloAnswer, type PhoneJobView, type PhoneMode } from '../shared/jobPhone'

export interface PhoneDeskDeps {
  mode: () => PhoneMode // the switch, already off while the job record doesn't run or after it tripped
  readers: () => PhoneMode // jobs.readers: whether the record draws the PC's own tab
  plans: () => PhoneMode // jobs.plans: whether the PC's rows show their timeline
  pcBuild: () => string | null // the PC's own phone page build (remoteServer.ts pageBuildOf)
  now?: () => number
  log?: (lines: string[]) => void // logs/job-shadow.jsonl
  trip?: (why: string) => void
}

export const PAGE_KEEP_MS = 12 * 60 * 60_000 // a page that said hello counts as reading the PC's words this long after

export interface PhoneReport {
  at: number
  pages: { understands: number; builds: Record<string, number> }
  agree: number
  expected: number
  unexpected: number
  byField: Record<string, number>
  rows: (PhoneDiff & { verdict: 'expected' | 'unexpected'; why: string })[]
}

export const PHONE_WHY = {
  olderPage: "the phone screens are from another build than the PC's, so they work some words out differently: with the switch on the phone draws the PC's own words (PHONE-019, PHONE-032)",
  sameBuild: "the phone screens are this PC's own build and still differ from the PC's words: a bug"
} as const

export function createPhoneDesk(d: PhoneDeskDeps) {
  const now = d.now ?? Date.now
  const pages = new Map<string, { hello: PhoneHello; at: number }>()
  const current = new Map<string, Map<string, PhoneReport['rows'][number]>>() // projectId → slot → latest difference
  const logged = new Map<string, Set<string>>() // projectId → keys logged
  const live = () => {
    const cut = now() - PAGE_KEEP_MS
    for (const [id, p] of pages) if (p.at < cut) pages.delete(id)
    return [...pages.values()]
  }
  return {
    hello(deviceId: string, hello: PhoneHello): PhoneHelloAnswer {
      pages.set(deviceId || `anon-${pages.size}`, { hello, at: now() })
      return { mode: d.mode(), readers: d.readers(), plans: d.plans() }
    },
    /** The PC sends its words with the phone's data only while the switch is shadow or on and a page reads them. */
    sendsExtras(): PhoneMode {
      const m = d.mode()
      if (m === 'off') return 'off'
      return live().some((p) => p.hello.caps.includes('jobs.shown')) ? m : 'off'
    },
    seen(projectId: string, deviceId: string, seen: { build: string | null; diffs: readonly PhoneDiff[] }): number {
      if (d.mode() === 'off') return 0
      const page = pages.get(deviceId)
      if (page) page.at = now()
      const pc = d.pcBuild()
      const same = !!seen.build && !!pc && seen.build === pc
      const verdict = same ? ('unexpected' as const) : ('expected' as const)
      const why = same ? PHONE_WHY.sameBuild : PHONE_WHY.olderPage
      const cur = new Map<string, PhoneReport['rows'][number]>()
      for (const x of seen.diffs) cur.set(`${x.view}|${x.job ?? ''}|${x.task ?? ''}|${x.card ?? ''}|${x.field}`, { ...x, verdict, why })
      current.set(projectId, cur) // a page's report is its whole answer now: what it no longer reports agrees
      const keys = logged.get(projectId) ?? new Set<string>()
      logged.set(projectId, keys)
      const at = new Date(now()).toISOString()
      const lines: string[] = []
      for (const row of cur.values()) {
        const key = `${phoneDiffKey(row)}|${row.verdict}`
        if (keys.has(key)) continue
        keys.add(key)
        lines.push(JSON.stringify({ at, kind: 'phone', project: projectId, view: row.view, ...(row.job ? { job: row.job } : {}), ...(row.task ? { task: row.task } : {}), ...(row.card ? { card: row.card } : {}), field: row.field, phone: row.phone, pc: row.pc, verdict: row.verdict, page: seen.build ?? 'unknown' }))
      }
      if (keys.size > 5000) keys.clear()
      if (lines.length) d.log?.(lines)
      return lines.length
    },
    /** With the switch on: the words the PC sends a phone never show a forbidden word for a job that only waits. */
    watch(projectId: string, views: readonly PhoneJobView[]): string[] {
      const bad: string[] = []
      for (const v of views) {
        const subjects = [{ s: carriedShown(v), state: v.state, label: v.no }, ...v.tasks.map((t) => ({ s: carriedShown(v, t), state: t.state, label: t.no }))]
        for (const x of subjects) if (x.s) for (const w of forbiddenShown({ ...x.s, state: x.state } as Shown)) bad.push(`${x.label}: ${w}`)
      }
      if (bad.length && d.mode() === 'on') d.trip?.(`the phone was sent "${bad[0].split(': ')[1]}" for a waiting job (${bad[0].split(': ')[0]}, project ${projectId.slice(0, 40)})`)
      return bad
    },
    report(projectId: string): PhoneReport {
      const rows = [...(current.get(projectId)?.values() ?? [])]
      const byField: Record<string, number> = {}
      for (const r of rows) byField[r.field] = (byField[r.field] ?? 0) + 1
      const builds: Record<string, number> = {}
      const ps = live()
      for (const p of ps) builds[p.hello.build ?? 'unknown'] = (builds[p.hello.build ?? 'unknown'] ?? 0) + 1
      const expected = rows.filter((r) => r.verdict === 'expected').length
      return { at: now(), pages: { understands: ps.filter((p) => PHONE_CAPS.every((c) => p.hello.caps.includes(c))).length, builds }, agree: 0, expected, unexpected: rows.length - expected, byField, rows: rows.slice(0, 200) }
    },
    pages: () => live().length,
    forget(): void {
      pages.clear()
      current.clear()
      logged.clear()
    }
  }
}
export type PhoneDesk = ReturnType<typeof createPhoneDesk>
