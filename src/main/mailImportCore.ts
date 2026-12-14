// "Import old mail": copies an account's past mail into its local archive
// (mailStoreCore.ts), in the background, keeping the folder hierarchy.
// Electron-free; mailImport.ts wires it to the Mail tab.
//
//   IMAP (an app password, or Microsoft/Google sign-in with XOAUTH2): LIST, then
//     per folder its UIDVALIDITY and a last-UID checkpoint, so a stop and a
//     restart carry on where they were. 1 to 3 connections at once.
//   Gmail (IMAP with X-GM-EXT-1): [Gmail]/All Mail is read once and each
//     message's X-GM-LABELS become its folders, so a message with three labels
//     is stored once. Spam and Trash aren't in All Mail: they're read on their
//     own, only when you tick them. Google allows about 2.5 GB of downloads a
//     day, so it keeps a day's count and waits for the next day when needed.
//   Outlook through Microsoft Graph (when a Graph sign-in is available): the
//     folder tree, then /messages/{id}/$value for each message, 4 requests at
//     a time, waiting as long as a 429 reply's Retry-After says.
//   An Outlook data file (.pst) on this computer (options.file): read folder by
//     folder through a MailFileReader (mailFileImportCore.ts), each message
//     rebuilt as a normal email, with a per-folder checkpoint. No sign-in, so it
//     works for any account. Small batches with a short rest between them, so
//     the computer stays responsive.
//
// Nothing here logs mail contents, addresses or sign-in details.

import { createHash } from 'node:crypto'
import path from 'node:path'
import { asText, decodeMailboxName, fetchMap, sortFolders, specialOf, uidSet, type ImapClient, type ImapValue } from './mailImapCore'
import { MailNetError } from './mailNetCore'
import type { MailArchive } from './mailStoreCore'
import { buildFileMessage, type MailFileReader, type OpenMailFile } from './mailFileImportCore'
import type { MailAccount, MailSpecial } from '../shared/mail'
import { GMAIL_DAILY_BYTES, isSpamOrTrash, sizeWords, type ArchiveSource, type ImportChoice, type ImportOptions, type ImportPlanView, type ImportProgress, type ImportState } from '../shared/mailArchive'

type FetchLike = (url: string, init?: any) => Promise<any>

export interface GraphCtx {
  base: string // https://graph.microsoft.com/v1.0 (or a stand-in in tests)
  token: (fresh?: boolean) => Promise<string>
  fetch: FetchLike
}

export interface ImportDeps {
  archive: (accountId: string) => MailArchive
  imap: (account: MailAccount) => Promise<ImapClient> // a new signed-in connection
  graph?: (account: MailAccount) => Promise<GraphCtx | null> // null: use IMAP
  onProgress?: (p: ImportProgress) => void
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  connections?: number // IMAP connections at once (1 to 3; default 2)
  graphConcurrency?: number // Graph requests at once (default 4)
  gmailDailyBytes?: number
  batchSize?: number // messages per IMAP fetch (default 20)
  log?: (line: string) => void
  openFile?: OpenMailFile // an Outlook data file (.pst) as a reader (mailPstReader.ts)
  fileBatch?: number // file messages between rests (default 25)
  fileRestMs?: number // the rest (default 40 ms)
}

// What's kept between runs (in the archive's meta table, key "import").
interface Saved extends ImportProgress {
  sig: string // which options the checkpoints belong to
  dayStart: number // Gmail's daily download count: when the day began
  dayBytes: number
}

class Stopped extends Error {}

const AUTO_RESUME: ImportState[] = ['planning', 'running', 'waiting']

export const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const t = setTimeout(done, Math.max(0, ms))
    function done() {
      clearTimeout(t)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done)
  })

// "1-Jan-2020" for IMAP SINCE / BEFORE.
export function imapDay(ms: number): string {
  const d = new Date(ms)
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]
  return `${d.getUTCDate()}-${mon}-${d.getUTCFullYear()}`
}

const dateCriteria = (o: ImportOptions): string =>
  `${o.since ? ` SINCE ${imapDay(o.since)}` : ''}${o.until ? ` BEFORE ${imapDay(o.until)}` : ''}`

export const optionsSig = (o: ImportOptions): string =>
  createHash('sha256')
    // (the file only when there is one, so online imports keep the checkpoints they had)
    .update(JSON.stringify({ f: [...(o.folders ?? [])].sort(), s: !!o.includeSpamTrash, a: o.since ?? 0, b: o.until ?? 0, ...(o.file ? { p: o.file } : {}) }))
    .digest('hex')
    .slice(0, 16)

export function cleanOptions(o: Partial<ImportOptions> | undefined): ImportOptions {
  const num = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : undefined)
  const since = num(o?.since)
  const until = num(o?.until)
  const file = typeof o?.file === 'string' ? o.file.trim() : ''
  return {
    folders: Array.isArray(o?.folders) ? [...new Set(o!.folders.map((f) => String(f)).filter((f) => f && f.length < 1000))].slice(0, 2000) : [],
    includeSpamTrash: o?.includeSpamTrash === true,
    ...(since ? { since } : {}),
    ...(until ? { until } : {}),
    ...(file && file.length < 1000 ? { file } : {})
  }
}

// A server folder's path in the archive: readable, "/" between levels, Inbox as "Inbox".
export function archivePath(serverPath: string, delimiter: string): string {
  if (serverPath.toUpperCase() === 'INBOX') return 'Inbox'
  const decoded = decodeMailboxName(serverPath)
  const parts = delimiter ? decoded.split(delimiter) : [decoded]
  return parts.map((p) => p.replace(/\//g, '∕')).join('/')
}

// ---- Gmail labels ----

const GMAIL_SYSTEM: Record<string, { path: string; special: MailSpecial } | null> = {
  '\\inbox': { path: 'Inbox', special: 'inbox' },
  '\\sent': { path: 'Sent', special: 'sent' },
  '\\draft': { path: 'Drafts', special: 'drafts' },
  '\\important': null,
  '\\starred': null
}
export const GMAIL_NO_LABEL = 'Archive'

// A message's X-GM-LABELS as archive folders (Inbox, Sent, Drafts, your labels; none: Archive).
export function gmailFolders(labels: string[]): string[] {
  const out: string[] = []
  for (const l of labels) {
    const sys = GMAIL_SYSTEM[l.toLowerCase()]
    if (sys === null) continue
    if (sys) out.push(sys.path)
    else if (!l.startsWith('\\')) out.push(decodeMailboxName(l))
  }
  return out.length ? [...new Set(out)] : [GMAIL_NO_LABEL]
}

const labelsOf = (v: ImapValue | undefined): string[] => (Array.isArray(v) ? v.map(asText).filter(Boolean) : [])

// ---- The manager: one import per account ----

interface Job {
  account: MailAccount
  saved: Saved
  abort: AbortController
  stopAs?: 'paused' | 'cancelled'
  closing?: boolean // the app is closing (shutdown), not a pause
  restartWith?: ImportOptions // Resume pressed while a pause was still winding down: start again once it has
  running: Promise<void>
  sessionStart: number
  sessionDone: number
  lastEmit: number
}

export function createImportManager(d: ImportDeps) {
  const now = d.now ?? Date.now
  const sleep = d.sleep ?? defaultSleep
  const conns = Math.min(3, Math.max(1, Math.floor(d.connections ?? 2)))
  const graphConc = Math.min(4, Math.max(1, Math.floor(d.graphConcurrency ?? 4)))
  const dailyLimit = d.gmailDailyBytes ?? GMAIL_DAILY_BYTES
  const batchSize = Math.max(1, Math.floor(d.batchSize ?? 20))
  const log = d.log ?? (() => undefined)
  const jobs = new Map<string, Job>()

  const load = (accountId: string): Saved | null => {
    try {
      const v = d.archive(accountId).getMeta('import')
      return v ? (JSON.parse(v) as Saved) : null
    } catch {
      return null
    }
  }
  const save = (s: Saved) => d.archive(s.accountId).setMeta('import', JSON.stringify(s))
  const publicView = (s: Saved): ImportProgress => {
    const { sig: _s, dayStart: _a, dayBytes: _b, ...p } = s
    return { ...p, options: { ...p.options, folders: [...p.options.folders] } }
  }

  function emit(job: Job, force = false) {
    const t = now()
    job.saved.updatedAt = t
    if (!force && t - job.lastEmit < 400) return
    job.lastEmit = t
    estimate(job)
    try {
      save(job.saved)
    } catch (e) {
      log(`[mail import] couldn't save progress: ${(e as Error).message}`)
    }
    d.onProgress?.(publicView(job.saved))
  }

  function estimate(job: Job) {
    const s = job.saved
    const left = Math.max(0, s.total - s.done)
    const active = now() - job.sessionStart
    const doneNow = s.done - job.sessionDone
    let eta: number | undefined = doneNow > 0 && active > 0 ? (left * active) / doneNow : undefined
    if (s.method === 'gmail' && s.bytesTotal) {
      const bytesLeft = Math.max(0, s.bytesTotal - s.bytesDone)
      const todayLeft = Math.max(0, dailyLimit - s.dayBytes)
      if (bytesLeft > todayLeft) {
        const days = Math.floor((bytesLeft - todayLeft) / dailyLimit)
        const limitEta = Math.max(0, s.dayStart + 86_400_000 - now()) + days * 86_400_000
        eta = Math.max(eta ?? 0, limitEta)
      }
    }
    if (left === 0) eta = 0
    if (eta !== undefined) s.etaMs = Math.round(eta)
    else delete s.etaMs
  }

  const checkStop = (job: Job) => {
    if (job.abort.signal.aborted) throw new Stopped()
  }

  // ---- Planning: what's there and what you can pick ----

  async function detect(account: MailAccount): Promise<{ method: ArchiveSource; graph?: GraphCtx }> {
    if (account.signIn === 'microsoft' && d.graph) {
      const g = await d.graph(account).catch(() => null)
      if (g) return { method: 'graph', graph: g }
    }
    return { method: account.provider === 'gmail' || account.provider === 'gmail-google' ? 'gmail' : 'imap' }
  }

  async function plan(account: MailAccount): Promise<ImportPlanView> {
    const how = await detect(account)
    if (how.method === 'graph') return graphPlan(account, how.graph!)
    const c = await d.imap(account)
    try {
      const gmail = c.capabilities.has('X-GM-EXT-1')
      const listed = sortFolders(await c.list())
      const list = listed.filter((f) => f.selectable)
      const count = async (path: string) => {
        try {
          return (await c.status(path, ['MESSAGES'])).MESSAGES
        } catch {
          return undefined
        }
      }
      const choices: ImportChoice[] = []
      if (gmail) {
        // Labels as folders; All Mail is where they're read from, not a folder of its own.
        for (const f of list) {
          if (f.special === 'all' || f.special === 'flagged' || /^\[gmail\]\/important$/i.test(f.path)) continue
          const sys = f.special === 'inbox' ? 'Inbox' : f.special === 'sent' ? 'Sent' : f.special === 'drafts' ? 'Drafts' : f.special === 'junk' ? 'Spam' : f.special === 'trash' ? 'Trash' : null
          const path = sys ?? decodeMailboxName(f.path)
          const st = isSpamOrTrash({ special: f.special, path })
          choices.push({ path, name: sys ?? f.name, depth: sys ? 0 : path.split('/').length - 1, ...(f.special ? { special: f.special } : {}), count: await count(f.path), on: !st, spamOrTrash: st })
        }
        choices.push({ path: GMAIL_NO_LABEL, name: 'Archived (no label)', depth: 0, special: 'archive', on: true, spamOrTrash: false })
      } else {
        for (const f of listed) {
          if (!f.selectable) {
            // A folder that only holds folders: shown so the tree reads right, nothing to tick.
            const i = listed.indexOf(f)
            if (listed[i + 1]?.depth > f.depth) choices.push({ path: f.path, name: decodeMailboxName(f.name), depth: f.depth, on: false, spamOrTrash: false, heading: true })
            continue
          }
          const st = isSpamOrTrash({ special: f.special, path: decodeMailboxName(f.path) })
          choices.push({ path: f.path, name: f.special === 'inbox' ? 'Inbox' : decodeMailboxName(f.name), depth: f.depth, ...(f.special ? { special: f.special } : {}), count: await count(f.path), on: !st, spamOrTrash: st })
        }
      }
      const method: ArchiveSource = gmail ? 'gmail' : 'imap'
      return {
        accountId: account.id,
        method,
        methodLine: methodLine(account, method),
        folders: choices,
        ...(gmail ? { note: 'Google lets an app download about 2.5 GB of Gmail a day, so a big mailbox takes days (10 GB takes about 4). It runs in the background and carries on by itself, even after a restart.' } : {})
      }
    } finally {
      await c.logout()
    }
  }

  function methodLine(account: MailAccount, method: ArchiveSource): string {
    if (method === 'graph') return 'Through Microsoft Graph, with your Microsoft sign-in.'
    const how = account.signIn === 'password' ? 'the standard mail connection (your app password)' : `your ${account.signIn === 'microsoft' ? 'Microsoft' : 'Google'} sign-in`
    return method === 'gmail' ? `Gmail over ${how}: All Mail once, with labels as folders.` : `Over ${how}.`
  }

  // ---- Starting, pausing, stopping ----

  function start(account: MailAccount, opts: Partial<ImportOptions>, resume = false): ImportProgress {
    const existing = jobs.get(account.id)
    if (existing && existing.stopAs === 'paused' && resume && !existing.closing) {
      // Paused, but the last messages are still coming in: carry on as soon as it has stopped.
      existing.restartWith = existing.saved.options
      return { ...publicView(existing.saved), state: 'running', message: undefined }
    }
    if (existing) return publicView(existing.saved)
    const options = cleanOptions(opts)
    const prev = load(account.id)
    const sig = optionsSig(options)
    const same = resume && prev && prev.sig === sig
    const t = now()
    const saved: Saved = {
      accountId: account.id,
      state: 'planning',
      method: options.file ? 'pst' : prev?.method && prev.method !== 'pst' ? prev.method : 'imap',
      options,
      done: same ? prev!.done : 0,
      total: same ? prev!.total : 0,
      skipped: same ? prev!.skipped : 0,
      bytesDone: same ? prev!.bytesDone : 0,
      startedAt: same ? prev!.startedAt : t,
      updatedAt: t,
      sig,
      dayStart: prev?.dayStart ?? t,
      dayBytes: prev?.dayBytes ?? 0
    }
    const job: Job = { account, saved, abort: new AbortController(), running: Promise.resolve(), sessionStart: t, sessionDone: saved.done, lastEmit: 0 }
    jobs.set(account.id, job)
    emit(job, true)
    job.running = run(job).finally(() => {
      if (jobs.get(account.id) === job) jobs.delete(account.id)
      if (job.restartWith && !job.closing) start(account, job.restartWith, true)
    })
    return publicView(saved)
  }

  async function run(job: Job): Promise<void> {
    const s = job.saved
    try {
      if (s.options.file) {
        s.method = 'pst'
        await runFile(job, s.options.file)
      } else {
        const how = await detect(job.account)
        s.method = how.method
        if (how.method === 'graph') await runGraph(job, how.graph!)
        else await runImap(job)
      }
      s.state = 'done'
      s.total = s.done
      delete s.folder
      delete s.message
      delete s.resumeAt
    } catch (e) {
      if (job.closing) {
        // The app is closing: keep the state ("running", "waiting") so the next start carries on.
        delete s.folder
        try {
          save(s)
        } catch {
          // saved at the last step anyway
        }
        return
      }
      if (e instanceof Stopped || job.abort.signal.aborted) {
        s.state = job.stopAs ?? 'paused'
        delete s.resumeAt
        if (s.state === 'paused') s.message = 'Paused. Press Resume to carry on.'
        else s.message = 'Stopped. What came in stays in the archive.'
      } else {
        s.state = 'error'
        s.message = `The import stopped: ${(e as Error).message} Press Resume to try again.`
        log(`[mail import] stopped by a problem (${(e as Error).name})`)
      }
    }
    delete s.folder
    if (job.restartWith && !job.closing) {
      save(s) // the resumed run (started in run().finally) picks up from here
      return
    }
    emit(job, true)
  }

  function stop(accountId: string, as: 'paused' | 'cancelled'): ImportProgress | null {
    const job = jobs.get(accountId)
    if (job) {
      job.stopAs = as
      delete job.restartWith
      job.abort.abort()
      job.saved.state = as
      emit(job, true)
      return publicView(job.saved)
    }
    const prev = load(accountId)
    if (!prev) return null
    if (prev.state !== 'done') {
      prev.state = as
      delete prev.resumeAt
      prev.message = as === 'paused' ? 'Paused. Press Resume to carry on.' : 'Stopped. What came in stays in the archive.'
      prev.updatedAt = now()
      save(prev)
    }
    const view = publicView(prev)
    d.onProgress?.(view)
    return view
  }

  function status(accountId: string): ImportProgress | null {
    const job = jobs.get(accountId)
    if (job) {
      estimate(job)
      return publicView(job.saved)
    }
    const prev = load(accountId)
    return prev ? publicView(prev) : null
  }

  function resume(account: MailAccount): ImportProgress {
    const prev = load(account.id)
    return start(account, prev?.options ?? { folders: [], includeSpamTrash: false }, true)
  }

  // After a restart: imports that were running (or waiting for Gmail's next day) carry on.
  function resumeAll(accounts: MailAccount[]): string[] {
    const out: string[] = []
    for (const a of accounts) {
      const prev = load(a.id)
      if (prev && AUTO_RESUME.includes(prev.state)) {
        resume(a)
        out.push(a.id)
      }
    }
    return out
  }

  // The app is closing: stop without changing what's saved, so the next start carries on.
  async function shutdown(): Promise<void> {
    const all = [...jobs.values()]
    for (const j of all) {
      j.stopAs = undefined
      j.closing = true
      j.abort.abort()
    }
    await Promise.all(all.map((j) => j.running.catch(() => undefined)))
  }

  // An account removed: its import stops (the caller deletes the archive).
  async function forget(accountId: string): Promise<void> {
    const j = jobs.get(accountId)
    if (!j) return
    j.stopAs = 'cancelled'
    j.abort.abort()
    await j.running.catch(() => undefined)
  }

  // ---- IMAP and Gmail ----

  interface Unit {
    serverPath: string
    archivePath: string // '' for Gmail's All Mail (each message's labels say where)
    uidValidity: number
    cpKey: string
    remotePrefix: string
    gmail: boolean
    batches: number[][]
    sizes: Map<number, number>
    finished: Set<number>
    cpIndex: number
    broken?: boolean
  }

  async function runImap(job: Job): Promise<void> {
    const s = job.saved
    const o = s.options
    const archive = d.archive(job.account.id)
    const pool: ImapClient[] = []
    const openConn = async (): Promise<ImapClient> => {
      checkStop(job)
      const c = await d.imap(job.account)
      pool.push(c)
      return c
    }
    try {
      const first = await openConn()
      // Gmail mode whenever the server is Gmail (X-GM-EXT-1), as in plan(): a Google
      // Workspace mailbox added as "other" gets labels-as-folders too.
      const gmail = first.capabilities.has('X-GM-EXT-1')
      s.method = gmail ? 'gmail' : 'imap'
      const all = sortFolders(await first.list()).filter((f) => f.selectable)
      const picked = (path: string, special?: MailSpecial) => {
        const st = isSpamOrTrash({ special, path })
        if (st && !o.includeSpamTrash) return false
        return !o.folders.length || o.folders.includes(path)
      }
      // The units to read, and what's still to come in each.
      const units: Unit[] = []
      const dates = dateCriteria(o)
      let remaining = 0
      let bytesRemaining = 0
      const planUnit = async (serverPath: string, arch: string, gm: boolean, special: MailSpecial | undefined, labelFilter?: (folders: string[]) => boolean) => {
        checkStop(job)
        s.folder = arch || 'All Mail'
        emit(job)
        const sel = await first.select(serverPath, true)
        const cpKey = `${serverPath}|${s.sig}`
        let cp = archive.checkpoint(cpKey)
        if (cp && cp.uidValidity !== sel.uidValidity) cp = null
        if (arch) archive.setFolder({ path: arch, name: arch.split('/').pop()!, special, source: gm ? 'gmail' : 'imap' })
        const from = (cp?.lastUid ?? 0) + 1
        let uids = (await first.uidSearch(`UID ${from}:*${dates}`)).filter((u) => u >= from).sort((a, b) => a - b)
        const remotePrefix = gm ? 'gm:' : `imap:${serverPath}:${sel.uidValidity}:`
        const sizes = new Map<number, number>()
        if (gm || gmail) {
          // Gmail: sizes (for the daily limit) and, in All Mail, labels and ids, before any download.
          const keep: number[] = []
          for (let i = 0; i < uids.length; i += 500) {
            checkStop(job)
            const part = uids.slice(i, i + 500)
            const { untagged } = await first.run(`UID FETCH ${uidSet(part)} (UID RFC822.SIZE${gm ? ' X-GM-LABELS X-GM-MSGID' : ''})`)
            for (const u of untagged) {
              if (u.kind !== 'FETCH') continue
              const m = fetchMap(u)
              const uid = Number(asText(m.get('UID')))
              if (!part.includes(uid)) continue
              sizes.set(uid, Number(asText(m.get('RFC822.SIZE'))) || 0)
              if (gm) {
                const folders = gmailFolders(labelsOf(m.get('X-GM-LABELS')))
                if (labelFilter && !labelFilter(folders)) continue
                const known = archive.remoteMessage(`gm:${asText(m.get('X-GM-MSGID'))}`)
                if (known !== null) {
                  // Already here: only note any new labels, nothing to download.
                  for (const f of folders) archive.addLocation(known, f, uid)
                  continue
                }
              }
              keep.push(uid)
            }
          }
          uids = keep.sort((a, b) => a - b)
        } else uids = uids.filter((u) => !archive.hasRemote(`${remotePrefix}${u}`))
        const batches: number[][] = []
        let cur: number[] = []
        let curBytes = 0
        for (const u of uids) {
          cur.push(u)
          curBytes += sizes.get(u) ?? 0
          if (cur.length >= batchSize || curBytes >= 20_000_000) {
            batches.push(cur)
            cur = []
            curBytes = 0
          }
        }
        if (cur.length) batches.push(cur)
        remaining += uids.length
        for (const u of uids) bytesRemaining += sizes.get(u) ?? 0
        units.push({ serverPath, archivePath: arch, uidValidity: sel.uidValidity, cpKey, remotePrefix, gmail: gm, batches, sizes, finished: new Set(), cpIndex: 0 })
      }
      if (gmail) {
        const allMail = all.find((f) => f.special === 'all')
        if (!allMail) throw new Error('Gmail’s All Mail folder isn’t shown over IMAP. Turn on “Show in IMAP” for All Mail in Gmail’s settings.')
        const labelFilter = (folders: string[]) => !o.folders.length || folders.some((f) => o.folders.includes(f))
        await planUnit(allMail.path, '', true, undefined, labelFilter)
        for (const f of all.filter((x) => x.special === 'junk' || x.special === 'trash')) {
          const arch = f.special === 'junk' ? 'Spam' : 'Trash'
          if (o.includeSpamTrash && (!o.folders.length || o.folders.includes(arch))) await planUnit(f.path, arch, false, f.special)
        }
      } else {
        for (const f of all) {
          const arch = archivePath(f.path, f.delimiter)
          if (picked(f.path, f.special)) await planUnit(f.path, arch, false, f.special)
        }
      }
      s.total = s.done + remaining
      if (gmail) s.bytesTotal = s.bytesDone + bytesRemaining
      else delete s.bytesTotal
      s.state = 'running'
      delete s.message
      emit(job, true)

      // The work: batches shared by 1 to 3 connections.
      const queue: { unit: Unit; i: number }[] = []
      for (const u of units) u.batches.forEach((_b, i) => queue.push({ unit: u, i }))
      const workers = Math.min(gmail ? Math.min(2, conns) : conns, Math.max(1, queue.length))
      const worker = async (n: number) => {
        let c: ImapClient | null = n === 0 ? first : null
        for (;;) {
          checkStop(job)
          const next = queue.shift()
          if (!next) return
          if (next.unit.broken) continue
          let tries = 0
          for (;;) {
            try {
              if (!c || c.closed) c = await openConn()
              await fetchBatch(job, c, next.unit, next.i, gmail)
              break
            } catch (e) {
              if (e instanceof Stopped || job.abort.signal.aborted) throw new Stopped()
              const msg = (e as Error).message ?? ''
              if (/OVERQUOTA|bandwidth|limit|exceeded/i.test(msg) && gmail) {
                await waitUntil(job, now() + 3_600_000, 'Gmail says today’s download limit is used up. It carries on by itself in about an hour.')
                continue
              }
              const dropped = e instanceof MailNetError
              if (!dropped || ++tries > 3) throw e
              c?.close()
              c = null
              await sleep([2000, 10_000, 30_000][tries - 1], job.abort.signal)
            }
          }
        }
      }
      await Promise.all(Array.from({ length: workers }, (_v, n) => worker(n)))
      checkStop(job)
    } finally {
      for (const c of pool) await c.logout().catch(() => undefined)
    }
  }

  async function waitUntil(job: Job, at: number, message: string): Promise<void> {
    const s = job.saved
    s.state = 'waiting'
    s.resumeAt = at
    s.message = message
    emit(job, true)
    while (now() < at) {
      checkStop(job)
      await sleep(Math.min(60_000, at - now()), job.abort.signal)
    }
    checkStop(job)
    s.state = 'running'
    delete s.resumeAt
    delete s.message
    emit(job, true)
  }

  // Gmail's daily allowance: wait for the next day when this batch wouldn't fit.
  async function bandwidth(job: Job, bytes: number): Promise<void> {
    const s = job.saved
    if (now() - s.dayStart >= 86_400_000) {
      s.dayStart = now()
      s.dayBytes = 0
    }
    if (s.dayBytes > 0 && s.dayBytes + bytes > dailyLimit) {
      const at = s.dayStart + 86_400_000
      await waitUntil(job, at, 'Gmail’s download limit for today is reached. It carries on by itself tomorrow, even after a restart.')
      s.dayStart = now()
      s.dayBytes = 0
    }
  }

  async function fetchBatch(job: Job, c: ImapClient, unit: Unit, i: number, gmail: boolean): Promise<void> {
    const s = job.saved
    const archive = d.archive(job.account.id)
    const uids = unit.batches[i]
    const bytes = uids.reduce((n, u) => n + (unit.sizes.get(u) ?? 0), 0)
    if (gmail) await bandwidth(job, bytes)
    checkStop(job)
    const sel = await c.select(unit.serverPath)
    if (sel.uidValidity !== unit.uidValidity) {
      unit.broken = true // the folder was rebuilt on the server; the next import reads it again
      return
    }
    s.folder = unit.archivePath || 'All Mail'
    const items = unit.gmail ? ' X-GM-LABELS X-GM-THRID X-GM-MSGID' : ''
    const { untagged } = await c.run(`UID FETCH ${uidSet(uids)} (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[]${items})`)
    let got = 0
    for (const u of untagged) {
      if (u.kind !== 'FETCH') continue
      const m = fetchMap(u)
      const uid = Number(asText(m.get('UID')))
      const rawV = m.get('BODY[]')
      if (!uids.includes(uid) || rawV === undefined) continue
      const raw = Buffer.isBuffer(rawV) ? rawV : Buffer.from(asText(rawV), 'utf8')
      const flagsV = m.get('FLAGS')
      const flags = Array.isArray(flagsV) ? flagsV.map(asText) : []
      const labels = unit.gmail ? labelsOf(m.get('X-GM-LABELS')) : []
      const t = Date.parse(asText(m.get('INTERNALDATE')))
      const folders = unit.gmail ? gmailFolders(labels) : [unit.archivePath]
      if (unit.gmail) for (const f of folders) archive.setFolder({ path: f, name: f.split('/').pop()!, special: folderSpecial(f), source: 'gmail' })
      if (labels.some((l) => l.toLowerCase() === '\\starred') && !flags.includes('\\Flagged')) flags.push('\\Flagged')
      try {
        const r = archive.add({
          raw,
          folders: folders.map((f) => ({ path: f, uid })),
          flags,
          labels: unit.gmail ? labels.filter((l) => !l.startsWith('\\') || /^\\(important|starred)$/i.test(l)).map((l) => (l.startsWith('\\') ? l.slice(1) : decodeMailboxName(l))) : [],
          remoteKey: unit.gmail ? `gm:${asText(m.get('X-GM-MSGID'))}` : `${unit.remotePrefix}${uid}`,
          ...(unit.gmail && m.get('X-GM-THRID') ? { threadId: `gm:${asText(m.get('X-GM-THRID'))}` } : {}),
          ...(Number.isFinite(t) ? { internalDate: t } : {})
        })
        if (r.added) s.done++
        else {
          s.done++
          s.skipped++
        }
      } catch (e) {
        s.skipped++
        s.done++
        log(`[mail import] one message couldn't be stored (${(e as Error).name})`)
      }
      got++
      s.bytesDone += raw.length
      if (gmail) s.dayBytes += raw.length
      await new Promise((r) => setImmediate(r)) // let the window's requests through
    }
    // Messages the server no longer has (deleted meanwhile) count as done.
    if (got < uids.length) s.done += uids.length - got
    // The checkpoint: the last UID of the batches finished so far, in order.
    unit.finished.add(i)
    let moved = false
    while (unit.finished.has(unit.cpIndex)) {
      unit.cpIndex++
      moved = true
    }
    if (moved) {
      const b = unit.batches[unit.cpIndex - 1]
      archive.setCheckpoint(unit.cpKey, { uidValidity: unit.uidValidity, lastUid: b[b.length - 1] })
    }
    emit(job)
  }

  const folderSpecial = (f: string): MailSpecial | undefined =>
    f === 'Inbox' ? 'inbox' : f === 'Sent' ? 'sent' : f === 'Drafts' ? 'drafts' : f === GMAIL_NO_LABEL ? 'archive' : f === 'Spam' ? 'junk' : f === 'Trash' ? 'trash' : undefined

  // ---- Microsoft Graph ----

  interface GraphFolder {
    id: string
    path: string
    name: string
    depth: number
    special?: MailSpecial
    count: number
  }

  const WELL_KNOWN: [string, MailSpecial][] = [
    ['inbox', 'inbox'],
    ['sentitems', 'sent'],
    ['drafts', 'drafts'],
    ['deleteditems', 'trash'],
    ['junkemail', 'junk'],
    ['archive', 'archive']
  ]

  // One Graph request: at most graphConc at once; a 429 (or 503/504) waits as told and tries again.
  function graphClient(ctx: GraphCtx, signal?: AbortSignal) {
    let active = 0
    const waiting: (() => void)[] = []
    const take = async () => {
      if (active >= graphConc) await new Promise<void>((r) => waiting.push(r))
      active++
    }
    const give = () => {
      active--
      waiting.shift()?.()
    }
    let peak = 0
    async function req(url: string, as: 'json' | 'bytes'): Promise<any> {
      const full = url.startsWith('http') ? url : `${ctx.base}${url}`
      let fresh = false
      for (let attempt = 0; ; attempt++) {
        if (signal?.aborted) throw new Stopped()
        await take()
        peak = Math.max(peak, active)
        let res: any
        try {
          res = await ctx.fetch(full, { headers: { Authorization: `Bearer ${await ctx.token(fresh)}`, Accept: as === 'json' ? 'application/json' : 'message/rfc822' } })
        } catch (e) {
          give()
          if (attempt >= 4) throw new Error(`Microsoft Graph couldn’t be reached (${(e as Error).message}).`)
          await sleep(2000 * (attempt + 1), signal)
          continue
        }
        if (res.status === 429 || res.status === 503 || res.status === 504) {
          give()
          if (attempt >= 8) throw new Error('Microsoft Graph kept asking to slow down.')
          const ra = Number(res.headers?.get?.('retry-after'))
          await sleep(Number.isFinite(ra) && ra > 0 ? ra * 1000 : Math.min(60_000, 2000 * 2 ** attempt), signal)
          continue
        }
        if (res.status === 401 && !fresh) {
          give()
          fresh = true
          continue
        }
        try {
          if (!res.ok) throw new Error(`Microsoft Graph answered ${res.status}.`)
          return as === 'json' ? await res.json() : Buffer.from(await res.arrayBuffer())
        } finally {
          give()
        }
      }
    }
    return { req, peak: () => peak }
  }

  async function graphFolders(g: ReturnType<typeof graphClient>): Promise<GraphFolder[]> {
    const special = new Map<string, MailSpecial>()
    for (const [name, kind] of WELL_KNOWN) {
      try {
        const f = await g.req(`/me/mailFolders/${name}?$select=id`, 'json')
        if (f?.id) special.set(String(f.id), kind)
      } catch {
        // not every mailbox has every one
      }
    }
    const out: GraphFolder[] = []
    const walk = async (url: string, parent: string, depth: number) => {
      let next: string | undefined = url
      while (next) {
        const page: any = await g.req(next, 'json')
        for (const f of page?.value ?? []) {
          const name = String(f.displayName ?? 'Folder').replace(/\//g, '∕')
          const sp = special.get(String(f.id))
          const path = sp === 'inbox' && depth === 0 ? 'Inbox' : parent ? `${parent}/${name}` : name
          out.push({ id: String(f.id), path, name: sp === 'inbox' && depth === 0 ? 'Inbox' : name, depth, ...(sp ? { special: sp } : {}), count: Number(f.totalItemCount) || 0 })
          if (Number(f.childFolderCount) > 0 && depth < 20) await walk(`/me/mailFolders/${encodeURIComponent(f.id)}/childFolders?$top=100`, path, depth + 1)
        }
        next = page?.['@odata.nextLink']
      }
    }
    await walk('/me/mailFolders?$top=100', '', 0)
    return out
  }

  async function graphPlan(account: MailAccount, ctx: GraphCtx): Promise<ImportPlanView> {
    const g = graphClient(ctx)
    const folders = await graphFolders(g)
    return {
      accountId: account.id,
      method: 'graph',
      methodLine: methodLine(account, 'graph'),
      folders: folders.map((f) => {
        const st = isSpamOrTrash(f)
        return { path: f.path, name: f.name, depth: f.depth, ...(f.special ? { special: f.special } : {}), count: f.count, on: !st, spamOrTrash: st }
      })
    }
  }

  async function runGraph(job: Job, ctx: GraphCtx): Promise<void> {
    const s = job.saved
    const o = s.options
    const archive = d.archive(job.account.id)
    const g = graphClient(ctx, job.abort.signal)
    const folders = (await graphFolders(g)).filter((f) => {
      if (isSpamOrTrash(f) && !o.includeSpamTrash) return false
      return !o.folders.length || o.folders.includes(f.path)
    })
    const iso = (ms: number) => new Date(ms).toISOString()
    const filter = [o.since ? `receivedDateTime ge ${iso(o.since)}` : '', o.until ? `receivedDateTime lt ${iso(o.until)}` : ''].filter(Boolean).join(' and ')
    const todo: { id: string; folder: GraphFolder; read: boolean; flagged: boolean; categories: string[]; conversation: string }[] = []
    for (const f of folders) {
      checkStop(job)
      s.folder = f.path
      emit(job)
      archive.setFolder({ path: f.path, name: f.name, special: f.special, source: 'graph' })
      let next: string | undefined = `/me/mailFolders/${encodeURIComponent(f.id)}/messages?$select=id,isRead,flag,categories,conversationId&$top=100${filter ? `&$filter=${encodeURIComponent(filter)}` : ''}`
      while (next) {
        checkStop(job)
        const page: any = await g.req(next, 'json')
        for (const m of page?.value ?? []) {
          const id = String(m.id)
          if (archive.hasRemote(`graph:${id}`)) continue
          todo.push({ id, folder: f, read: m.isRead === true, flagged: m.flag?.flagStatus === 'flagged', categories: Array.isArray(m.categories) ? m.categories.map(String) : [], conversation: String(m.conversationId ?? '') })
        }
        next = page?.['@odata.nextLink']
      }
    }
    s.total = s.done + todo.length
    s.state = 'running'
    delete s.message
    emit(job, true)
    const worker = async () => {
      for (;;) {
        checkStop(job)
        const m = todo.shift()
        if (!m) return
        const raw: Buffer = await g.req(`/me/messages/${encodeURIComponent(m.id)}/$value`, 'bytes')
        checkStop(job)
        s.folder = m.folder.path
        try {
          const r = archive.add({
            raw,
            folders: [{ path: m.folder.path }],
            flags: [...(m.read ? ['\\Seen'] : []), ...(m.flagged ? ['\\Flagged'] : [])],
            labels: m.categories,
            remoteKey: `graph:${m.id}`,
            ...(m.conversation ? { threadId: `ms:${m.conversation}` } : {})
          })
          if (!r.added) s.skipped++
        } catch (e) {
          s.skipped++
          log(`[mail import] one message couldn't be stored (${(e as Error).name})`)
        }
        s.done++
        s.bytesDone += raw.length
        emit(job)
        await new Promise((r) => setImmediate(r))
      }
    }
    await Promise.all(Array.from({ length: graphConc }, () => worker()))
    checkStop(job)
  }

  // ---- An Outlook data file (.pst) ----

  const fileBatch = Math.max(1, Math.floor(d.fileBatch ?? 25))
  const fileRest = Math.max(0, d.fileRestMs ?? 40)

  function openReader(file: string): MailFileReader {
    if (!d.openFile) throw new Error('Importing from a file isn’t available here.')
    return d.openFile(file)
  }

  // What's in the file, as the folders you can pick (counts from the file itself).
  function planFile(account: MailAccount, file: string): ImportPlanView {
    const r = openReader(file)
    try {
      return {
        accountId: account.id,
        method: 'pst',
        methodLine: `From the Outlook data file ${path.basename(file)} on this computer (${sizeWords(r.size)}). Nothing is sent anywhere.`,
        folders: r.folders().map((f) => {
          const st = isSpamOrTrash(f)
          const heading = f.count === 0 && !!f.hasChildren
          return { path: f.path, name: f.name, depth: f.depth, ...(f.special ? { special: f.special } : {}), count: f.count, on: !st && !heading, spamOrTrash: st, ...(heading ? { heading: true } : {}) }
        })
      }
    } finally {
      r.close()
    }
  }

  async function runFile(job: Job, file: string): Promise<void> {
    const s = job.saved
    const o = s.options
    const archive = d.archive(job.account.id)
    const reader = openReader(file)
    try {
      const picked = reader.folders().filter((f) => (!isSpamOrTrash(f) || o.includeSpamTrash) && (!o.folders.length || o.folders.includes(f.path)))
      // Where each folder's reading got to (a stop and restart carries on from there).
      const units = picked.map((f) => {
        const cpKey = `pst:${reader.id}:${f.path}|${s.sig}`
        const cp = archive.checkpoint(cpKey)
        return { f, cpKey, from: cp && cp.uidValidity === 1 ? Math.max(0, cp.lastUid) : 0 }
      })
      s.total = s.done + units.reduce((n, u) => n + Math.max(0, u.f.count - u.from), 0)
      s.bytesTotal = reader.size
      s.state = 'running'
      delete s.message
      emit(job, true)
      let sinceRest = 0
      for (const u of units) {
        checkStop(job)
        archive.setFolder({ path: u.f.path, name: u.f.name, special: u.f.special, source: 'pst' })
        s.folder = u.f.path
        emit(job)
        let position = u.from
        let read = 0
        for (const item of reader.items(u.f.key, u.from)) {
          checkStop(job)
          read++
          const outside = (!!o.since && item.date !== undefined && item.date < o.since) || (!!o.until && item.date !== undefined && item.date >= o.until)
          if (outside) s.total = Math.max(s.done, s.total - 1)
          else if (archive.hasRemote(item.key)) {
            // already here (an earlier run of this import)
            s.done++
            s.skipped++
          } else {
            try {
              const m = item.message()
              if (!m) s.total = Math.max(s.done, s.total - 1)
              else {
                const raw = buildFileMessage(m)
                const r = archive.add({
                  raw,
                  folders: [{ path: u.f.path }],
                  flags: [...(m.read ? ['\\Seen'] : []), ...(m.flagged ? ['\\Flagged'] : [])],
                  labels: m.categories,
                  remoteKey: item.key,
                  ...(m.conversationId ? { threadId: `ms:${m.conversationId}` } : {}),
                  ...(m.date ? { internalDate: m.date } : {})
                })
                s.done++
                if (!r.added) s.skipped++
                s.bytesDone = Math.min(reader.size, s.bytesDone + raw.length)
              }
            } catch (e) {
              s.done++
              s.skipped++
              log(`[mail import] one message in the Outlook file couldn't be stored (${(e as Error).name})`)
            }
          }
          position = item.position
          if (++sinceRest >= fileBatch) {
            sinceRest = 0
            archive.setCheckpoint(u.cpKey, { uidValidity: 1, lastUid: position })
            emit(job)
            await sleep(fileRest, job.abort.signal) // a short rest: the window and the computer stay responsive
          } else await new Promise((r) => setImmediate(r))
        }
        // Items that weren't email (contacts, calendar entries) or couldn't be read: not counted.
        const expected = Math.max(0, u.f.count - u.from)
        if (read < expected) s.total = Math.max(s.done, s.total - (expected - read))
        archive.setCheckpoint(u.cpKey, { uidValidity: 1, lastUid: Math.max(position, u.f.count) })
        emit(job)
      }
      checkStop(job)
      s.bytesDone = reader.size
    } finally {
      reader.close()
    }
  }

  return {
    plan,
    planFile,
    start: (account: MailAccount, opts: Partial<ImportOptions>) => start(account, opts, false),
    resume,
    pause: (accountId: string) => stop(accountId, 'paused'),
    cancel: (accountId: string) => stop(accountId, 'cancelled'),
    status,
    resumeAll,
    shutdown,
    forget,
    running: (accountId: string) => jobs.has(accountId),
    // Tests: wait for an account's import to settle.
    settled: async (accountId: string) => {
      // (a Resume pressed while a pause wound down starts a new job when the old one ends)
      for (let j = jobs.get(accountId); j; j = jobs.get(accountId)) await j.running
    }
  }
}

export type ImportManager = ReturnType<typeof createImportManager>
