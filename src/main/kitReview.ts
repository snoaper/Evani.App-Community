// Kit review cards in Evani.App (kitReviewCore.ts has the logic, src/shared/kitReview.ts the card
// and QQ's gate). Where it shows: a heads-up card in the engine project's chat, the same place
// QQloop's own review cards go (AskUser.tsx draws it with KitReviewCard.tsx). Only a clean card
// gets there. Anything else goes back to that project's orchestrator as a [QQloop] message
// with the failing items as evidence, and Chris never sees the card.
//
// It looks every 10 s (and right after each orchestrator reply), only in Evani.Dev game
// projects' engine folders: a few small file checks, no model calls.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { app } from 'electron'
import { writeFileAtomicSync } from './atomicWriteCore'
import { kitReviewSendBack, kitReviewWords } from '../shared/kitReview'
import { createKitReviews, type KitFound, type KitSeenState } from './kitReviewCore'
import { engineOfProject, engineOfProjectSoon } from './evaniDevCore'
import { createLookupCache } from './lookupCacheCore'
import { raiseAttention } from './askUserControl'
import * as chat from './chat'
import { queue } from './queueControl'
import { findProject, getState } from './store'
import { headless } from './health'
import { appendKitLog, kitLogEntry, kitLogPath, type KitLogKind } from './kitReviewLogCore'

const log = (line: string) => console.log(`[kit-review] ${line}`)
const file = () => path.join(app.getPath('userData'), 'kit-reviews.json')
const EVERY_MS = 10_000

// The read-only log of cards shown or sent back (kitReviewLogCore.ts): names only, never card bodies.
const logFile = () => kitLogPath(app.getPath('userData'))
function writeLog(f: KitFound, kind: KitLogKind): void {
  try {
    fs.mkdirSync(path.dirname(logFile()), { recursive: true })
    appendKitLog(
      {
        size: (p) => {
          try {
            return fs.statSync(p).size
          } catch {
            return 0
          }
        },
        append: (p, text) => fs.appendFileSync(p, text),
        rename: (a, b) => fs.renameSync(a, b),
        remove: (p) => fs.rmSync(p, { force: true })
      },
      logFile(),
      kitLogEntry({ at: Date.now(), app: f.app, card: f.hash, kind, failing: f.gate.failing })
    )
  } catch {
    // Logging never stops a review.
  }
}

const fsx = {
  exists: (f: string) => fs.existsSync(f),
  list: (dir: string) => {
    try {
      return fs.readdirSync(dir).slice(0, 200)
    } catch {
      return []
    }
  }
}

// Which projects are Evani.Dev games, and their engine: looked up with async file calls before each pass and kept for a
// minute per project (freeze fix, 2026-12-09). The pass every 10 s looked up every project's parent folders with
// blocking calls (up to seven folders each, every project), and froze Evani.App for 17 s while Defender held the disk.
const ENGINE_FRESH_MS = 60_000
const fsSoon = {
  exists: (f: string) => fs.promises.access(f).then(() => true, () => false),
  list: (dir: string) => fs.promises.readdir(dir).then((names) => names.slice(0, 200), () => [] as string[])
}
const engineRoots = createLookupCache<string | null>({
  find: async (dir) => (await engineOfProjectSoon(dir, fsSoon))?.root ?? null,
  freshMs: () => ENGINE_FRESH_MS,
  max: 2000
})
async function refreshEngines(): Promise<void> {
  const dirs = [...new Set(getState().projects.map((p) => p.path).filter(Boolean))]
  await Promise.all(dirs.map((dir) => engineRoots.get(dir).catch(() => null)))
}

// Every card sent back or shown, newest last (test copies read it).
const history: { at: number; app: string; projectId: string; shown: boolean; failing: string[]; message?: string }[] = []

async function sendBack(f: KitFound): Promise<void> {
  const text = kitReviewSendBack(f.card, f.gate)
  const project = findProject(f.owner.id)
  if (!chat.chatStatus(project.id).open) await chat.openChat(project)
  queue.send(project.id, text, [], 'queue')
  history.push({ at: Date.now(), app: f.app, projectId: f.owner.id, shown: false, failing: f.gate.failing, message: text })
  writeLog(f, 'sent_back')
  log(`${f.owner.name}: ${f.app} went back to the builder (${f.gate.failing.length} failing)`)
}

function show(f: KitFound): void {
  raiseAttention({
    source: 'qqloop',
    key: f.key,
    projectId: f.owner.id,
    agentId: 'qqloop',
    thread: 'Kit review',
    original: kitReviewWords(f.card),
    kitReview: f.card,
    fyi: true
  })
  history.push({ at: Date.now(), app: f.app, projectId: f.owner.id, shown: true, failing: [] })
  writeLog(f, 'shown')
  log(`${f.owner.name}: ${f.app} is clean, shown`)
}

const reviews = createKitReviews({
  fs: {
    list: fsx.list,
    read: (f, max) => {
      try {
        const st = fs.statSync(f)
        return st.isFile() && st.size <= max ? fs.readFileSync(f, 'utf8') : null
      } catch {
        return null
      }
    },
    stamp: (f) => {
      try {
        const st = fs.statSync(f)
        return st.isFile() ? `${st.mtimeMs}:${st.size}` : null
      } catch {
        return null
      }
    }
  },
  projects: () => getState().projects,
  engineOf: (dir) => engineRoots.peek(dir)?.value ?? null, // from memory (refreshEngines runs before each pass)
  hash: (text) => crypto.createHash('sha1').update(text).digest('hex'),
  load: () => {
    try {
      const saved = JSON.parse(fs.readFileSync(file(), 'utf8'))
      return saved && typeof saved === 'object' ? (saved as KitSeenState) : {}
    } catch {
      return {}
    }
  },
  save: (state) => {
    try {
      writeFileAtomicSync(file(), JSON.stringify(state)) // never cut short by a crash (code audit 2026-10-22)
    } catch {
      // Kept in memory; saved on the next change.
    }
  },
  onCard: (f) => {
    if (f.gate.show) show(f)
    else void sendBack(f).catch((e) => log(`couldn't send ${f.app} back: ${(e as Error).message}`))
  },
  log
})

// One pass at a time: the engine look before it may wait on the disk.
let scanning = false
async function scanNow(): Promise<void> {
  if (scanning) return
  scanning = true
  try {
    await refreshEngines()
    reviews.scan()
  } catch (e) {
    log(`scan failed: ${(e as Error).message}`)
  } finally {
    scanning = false
  }
}

app.whenReady().then(() => {
  setTimeout(scanNow, 3000).unref?.()
  setInterval(scanNow, EVERY_MS).unref?.()
})
chat.onReplyDone(() => setTimeout(scanNow, 500).unref?.())

// ---- Test instances only (headless, VIBEDECK_EVANIDEV_TEST=1) ----

if (headless && process.env.VIBEDECK_EVANIDEV_TEST === '1') {
  // A test copy's pass looks at every project's engine now (synchronously, as before), so a folder it just made counts.
  const scanNowSync = () => {
    for (const p of getState().projects) if (p.path) engineRoots.set(p.path, engineOfProject(p.path, fsx)?.root ?? null)
    return reviews.scan()
  }
  ;(globalThis as any).__kitReviewTest = { scan: () => scanNowSync().map((f) => ({ app: f.app, shown: f.gate.show, failing: f.gate.failing })), history: () => history }
}
