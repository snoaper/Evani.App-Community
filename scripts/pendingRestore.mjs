// A pending restore: saved state staged to be put back the next time Evani.App starts, before it
// reads anything, however it is started (by hand, by itself, after a reboot).
//
// Why (12 Nov 2026): after the power cut a restore was armed to run "when Evani.App closes", from a
// waiter that watched a list of process ids. One id was a console window that never closed, so the
// waiter gave up after 30 minutes and nothing came back; reopening the app by hand could also have
// raced it. Now the restore is a marker plus staged copies inside the data folder, applied by the
// app itself at start (health.ts, right after it knows it is the only Evani.App for this profile),
// or by a minder for a build that predates this file (the same code). Whichever comes first wins;
// the other finds no marker.
//
//   <data>/pending-restore/restore.json   the marker: what to add back (see PendingRestore below)
//   <data>/pending-restore/<staged files> whole thread histories to merge back (by thread id)
//   <data>/pending-restore/applying.lock  held while one applier works (a stale one is taken over)
//   <data>/pending-restore/backup-<when>/ the live files as they were, copied before anything changes
//   <data>/pending-restore/restore.log    one JSON line per event
//
// Rules: live data always wins (only missing projects, accounts and threads are added; a label is
// changed only if it is still the old one); every target is backed up first; each file is written
// to a flushed temporary file and renamed; a failure (or the app starting mid-way, for the minder)
// puts back what was already written, from the backup, and leaves the marker for the next start;
// the marker is renamed to restore.done-<when>.json only after every file is in place. Applying
// twice gives the same result. No state or backup is ever deleted (only the applier's own lock file).
// No secret values are read or logged.
// Plain JavaScript, no Electron: the app imports it (types: pendingRestore.d.mts) and so can a script.

import fsDefault from 'node:fs'
import path from 'node:path'

export const PENDING_DIR = 'pending-restore'
export const MARKER = 'restore.json'
export const LOCK = 'applying.lock'
export const STALE_LOCK_MS = 5 * 60_000

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
const blank = (buf) => buf.length === 0 || buf.every((b) => b === 0)
const norm = (p) => String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()

// The marker's shape. Anything else is set aside as restore.json.invalid-<when> (never applied).
export function parsePendingRestore(value) {
  if (!isObject(value) || value.version !== 1 || typeof value.id !== 'string' || !value.id) return null
  const s = value.settings ?? {}
  if (!isObject(s)) return null
  const list = (v) => (v === undefined ? [] : Array.isArray(v) ? v : null)
  const addProjects = list(s.addProjects)
  const addAccounts = list(s.addAccounts)
  const relabelAccounts = list(s.relabelAccounts)
  const threads = list(value.threads)
  if (!addProjects || !addAccounts || !relabelAccounts || !threads) return null
  if (!addProjects.every((p) => isObject(p) && typeof p.id === 'string' && p.id && typeof p.name === 'string' && typeof p.path === 'string' && p.path)) return null
  if (!addAccounts.every((a) => isObject(a) && typeof a.id === 'string' && a.id)) return null
  if (!relabelAccounts.every((r) => isObject(r) && typeof r.id === 'string' && typeof r.from === 'string' && typeof r.to === 'string' && r.to)) return null
  // A thread target stays inside activity/ and its staged copy inside the pending folder.
  const safeName = (n) => typeof n === 'string' && /^[\w.-]+\.json$/.test(n)
  if (!threads.every((t) => isObject(t) && typeof t.file === 'string' && /^activity\/[\w.-]+\.json$/.test(t.file) && safeName(t.staged))) return null
  if (s.mergeToursSeen !== undefined && !isObject(s.mergeToursSeen)) return null
  // Sidebar groups (AppState.projectGroups) and the project order, put back only where there are none now.
  if (s.setProjectGroups !== undefined && !(Array.isArray(s.setProjectGroups) && s.setProjectGroups.every((g) => isObject(g) && typeof g.id === 'string' && g.id && typeof g.name === 'string' && Array.isArray(g.projectIds) && g.projectIds.every((p) => typeof p === 'string')))) return null
  if (s.setProjectOrder !== undefined && !(Array.isArray(s.setProjectOrder) && s.setProjectOrder.every((p) => typeof p === 'string'))) return null
  return { ...value, settings: { ...s, addProjects, addAccounts, relabelAccounts }, threads }
}

// The settings with the restore merged in. `folderExists` false skips a project whose folder is gone.
export function mergeSettings(live, restore, folderExists = () => true) {
  const out = structuredClone(live)
  const did = []
  out.projects = Array.isArray(out.projects) ? out.projects : []
  const haveId = new Set(out.projects.map((p) => p?.id))
  const havePath = new Set(out.projects.map((p) => norm(p?.path)))
  const add = []
  for (const p of restore.settings.addProjects) {
    if (haveId.has(p.id) || havePath.has(norm(p.path))) { did.push(`already there: ${p.name}`); continue }
    if (!folderExists(p.path)) { did.push(`skipped ${p.name}: folder gone`); continue }
    const project = { id: p.id, name: p.name, path: p.path }
    if (typeof p.sessionId === 'string' && p.sessionId) project.sessionId = p.sessionId
    if (typeof p.accountId === 'string' && p.accountId && p.accountId !== 'default') project.accountId = p.accountId
    add.push(project)
    haveId.add(p.id)
    havePath.add(norm(p.path))
  }
  const after = restore.settings.insertAfterProjectName
  const at = after ? out.projects.findIndex((p) => p?.name === after) : -1
  out.projects.splice(at >= 0 ? at + 1 : out.projects.length, 0, ...add)
  if (add.length) did.push(`projects back (${add.length}): ${add.map((p) => p.name).join(' | ')}`)
  out.accounts = Array.isArray(out.accounts) ? out.accounts : []
  for (const a of restore.settings.addAccounts) {
    if (out.accounts.some((x) => x?.id === a.id)) continue
    out.accounts.push({ ...a })
    did.push(`account back: ${a.label ?? a.id}`)
  }
  for (const r of restore.settings.relabelAccounts) {
    const a = out.accounts.find((x) => x?.id === r.id)
    if (a && a.label === r.from) { a.label = r.to; did.push(`account named "${r.to}" again`) }
  }
  const tours = restore.settings.mergeToursSeen
  if (tours && Object.keys(tours).length) {
    out.settings = isObject(out.settings) ? out.settings : {}
    const before = Object.keys(out.settings.toursSeen ?? {}).length
    out.settings.toursSeen = { ...tours, ...(isObject(out.settings.toursSeen) ? out.settings.toursSeen : {}) }
    const n = Object.keys(out.settings.toursSeen).length
    if (n !== before) did.push(`tours seen merged (${n})`)
  }
  // Groups and order hold project ids only; ids of projects not in the list now are left out (the app
  // prunes them too). Live wins: groups or an order made since the restore was staged are kept as they are.
  const ids = new Set(out.projects.map((p) => p?.id))
  const groups = restore.settings.setProjectGroups
  if (groups?.length) {
    if (Array.isArray(out.projectGroups) && out.projectGroups.length) did.push('groups kept: there are groups now')
    else {
      const taken = new Set()
      out.projectGroups = groups.map((g) => {
        const projectIds = g.projectIds.filter((p) => ids.has(p) && !taken.has(p))
        projectIds.forEach((p) => taken.add(p))
        return { id: g.id, name: g.name, ...(g.collapsed === true ? { collapsed: true } : {}), projectIds }
      })
      did.push(`groups back (${groups.length}): ${out.projectGroups.map((g) => `${g.name} (${g.projectIds.length})`).join(' | ')}`)
    }
  }
  const order = restore.settings.setProjectOrder
  if (order?.length) {
    if (Array.isArray(out.projectOrder) && out.projectOrder.length) did.push('project order kept: there is one now')
    else {
      out.projectOrder = [...new Set(order.filter((p) => ids.has(p)))]
      did.push(`project order back (${out.projectOrder.length})`)
    }
  }
  return { out, did }
}

// A thread history with the staged one merged in: live threads kept, the staged ones it lacks added
// after them. A blank, cut-short or odd live file is replaced by the staged copy.
export function mergeThreads(liveBuf, staged) {
  const whole = { text: JSON.stringify(staged), count: staged.runs.length }
  if (!liveBuf || blank(liveBuf)) return { ...whole, how: 'blank now: the saved copy' }
  let cur
  try { cur = JSON.parse(liveBuf.toString('utf8')) } catch { return { ...whole, how: 'unreadable now: the saved copy' } }
  if (!isObject(cur) || !Array.isArray(cur.runs)) return { ...whole, how: 'not a thread list now: the saved copy' }
  const have = new Set(cur.runs.map((r) => r?.id))
  const extra = staged.runs.filter((r) => !have.has(r?.id))
  return { text: JSON.stringify({ ...cur, runs: [...cur.runs, ...extra] }), count: cur.runs.length + extra.length, how: `${cur.runs.length} threads kept, ${extra.length} added` }
}

function writeDurable(fs, file, data) {
  const temp = `${file}.pending-restore-${process.pid}.tmp`
  const fd = fs.openSync(temp, 'w')
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  try {
    fs.renameSync(temp, file)
  } catch (e) {
    try { fs.unlinkSync(temp) } catch { /* our own temporary file; swept later */ }
    throw e
  }
}

function takeLock(fs, lock, now) {
  try {
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: now }), { flag: 'wx' })
    return true
  } catch (e) {
    if (e?.code !== 'EEXIST') return false
    let age = 0
    try { age = now - fs.statSync(lock).mtimeMs } catch { return false }
    if (age < STALE_LOCK_MS) return false
    // Left by an applier that died: set aside (kept), then taken.
    try { fs.renameSync(lock, `${lock}.stale-${now}`) } catch { return false }
    try { fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: now }), { flag: 'wx' }); return true } catch { return false }
  }
}

// Apply the pending restore in `dataDir`, if there is one. Returns { status, ... }:
//   none: nothing pending · busy: another applier holds it · invalid: marker set aside, nothing changed
//   applied: every file in place, marker renamed · app-running / failed: nothing changed (put back), marker kept.
// deps: fs, now, log(kind, data), folderExists(path), appRunning() (the minder: true aborts before each write).
export function applyPendingRestore(dataDir, deps = {}) {
  const fs = deps.fs ?? fsDefault
  const now = (deps.now ?? Date.now)()
  const folderExists = deps.folderExists ?? ((p) => fs.existsSync(p))
  const dir = path.join(dataDir, PENDING_DIR)
  const marker = path.join(dir, MARKER)
  const logFile = path.join(dir, 'restore.log')
  const log = (kind, data = {}) => {
    try { fs.appendFileSync(logFile, `${JSON.stringify({ at: new Date(now).toISOString(), kind, ...data })}\n`) } catch { /* the caller's log still has it */ }
    try { deps.log?.(`pending-restore-${kind}`, data) } catch { /* logging never fails a start */ }
  }
  if (!fs.existsSync(marker)) return { status: 'none' }
  const lock = path.join(dir, LOCK)
  if (!takeLock(fs, lock, now)) { log('busy'); return { status: 'busy' } }
  const written = []
  let backup = null
  try {
    if (!fs.existsSync(marker)) return { status: 'none' } // applied by the other applier just now
    let restore = null
    try { restore = parsePendingRestore(JSON.parse(fs.readFileSync(marker, 'utf8'))) } catch { restore = null }
    if (!restore) {
      const aside = `${marker}.invalid-${now}`
      try { fs.renameSync(marker, aside) } catch { /* left; still never applied */ }
      log('invalid', { keptAs: path.basename(aside) })
      return { status: 'invalid' }
    }
    // Everything is worked out in memory first; nothing on disk changes if any of it fails.
    const settingsFile = path.join(dataDir, 'settings.json')
    let live
    try { live = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) } catch { live = null }
    if (!isObject(live) || !Array.isArray(live.projects)) {
      log('failed', { id: restore.id, why: 'settings.json is missing or unreadable now; tried again next start' })
      return { status: 'failed', why: 'settings unreadable' }
    }
    const { out, did } = mergeSettings(live, restore, folderExists)
    const targets = []
    for (const t of restore.threads) {
      const staged = JSON.parse(fs.readFileSync(path.join(dir, t.staged), 'utf8'))
      if (!isObject(staged) || !Array.isArray(staged.runs)) throw new Error(`staged ${t.staged} is not a thread list`)
      const file = path.join(dataDir, ...t.file.split('/'))
      const liveBuf = fs.existsSync(file) ? fs.readFileSync(file) : null
      const merged = mergeThreads(liveBuf, staged)
      JSON.parse(merged.text)
      did.push(`${t.file}: ${merged.how} (${merged.count} threads)`)
      targets.push({ file, text: merged.text })
    }
    const settingsText = JSON.stringify(out, null, 2)
    JSON.parse(settingsText)
    targets.push({ file: settingsFile, text: settingsText }) // settings last: the sidebar comes back only once the threads are in

    // Back up every target as it is now. A failed backup stops here with nothing changed.
    backup = path.join(dir, `backup-${now}`)
    fs.mkdirSync(backup, { recursive: false })
    const copies = []
    for (const t of targets) {
      if (!fs.existsSync(t.file)) continue
      const rel = path.relative(dataDir, t.file)
      const to = path.join(backup, rel.replace(/[\\/]/g, '__'))
      fs.copyFileSync(t.file, to, fs.constants.COPYFILE_EXCL)
      copies.push({ file: rel, backup: path.basename(to), bytes: fs.statSync(to).size })
    }
    writeDurable(fs, path.join(backup, 'manifest.json'), JSON.stringify({ id: restore.id, at: new Date(now).toISOString(), copies }, null, 2))

    for (const t of targets) {
      if (deps.appRunning?.()) throw Object.assign(new Error('Evani.App started while the restore was being applied'), { appRunning: true })
      const existed = fs.existsSync(t.file)
      writeDurable(fs, t.file, t.text)
      written.push({ file: t.file, existed })
    }
    const done = path.join(dir, `restore.done-${now}.json`)
    fs.renameSync(marker, done)
    log('applied', { id: restore.id, did, backup: path.basename(backup) })
    return { status: 'applied', did, backup }
  } catch (e) {
    // Put back what was written, from the backup taken just before.
    const undone = []
    for (const w of written.reverse()) {
      try {
        const rel = path.relative(dataDir, w.file).replace(/[\\/]/g, '__')
        if (w.existed) writeDurable(fs, w.file, fs.readFileSync(path.join(backup, rel)))
        else fs.renameSync(w.file, `${w.file}.pending-restore-undone-${now}`)
        undone.push(path.relative(dataDir, w.file))
      } catch (e2) {
        log('undo-failed', { file: path.relative(dataDir, w.file), error: String(e2?.message ?? e2) })
      }
    }
    const status = e?.appRunning ? 'app-running' : 'failed'
    log(status, { why: String(e?.message ?? e), putBack: undone })
    return { status, why: String(e?.message ?? e) }
  } finally {
    try { fs.unlinkSync(lock) } catch { /* the stale-lock rule frees it */ }
  }
}
