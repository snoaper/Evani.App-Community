// Meta Quest headsets as test devices: the preview address a headset may be given, the small
// hidden process that does the work on it (questRunner.mjs, Evani.App's adapter around the vendored
// quest-dev code), and the plain words agents get back.
//
// How a project's preview reaches the headset: `adb reverse` makes the headset's own
// localhost:<port> this computer's localhost:<port>, and Meta Quest Browser opens
// http://localhost:<port>/…. localhost is a secure context, which WebXR needs; a network address
// (192.168.…) is not, so a headset is never given one. The page can't start VR by itself: a person
// presses "Enter VR" inside the headset. Evani.App's own check ends at "the page loaded on the
// headset and VR is available"; it never claims a VR session started.
//
// No Electron: tests/questDevices.test.mjs drives it in Node with a stand-in adb.

import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { QUEST_ASLEEP } from '../shared/devices'

export const RESULT_MARK = '@@evani-quest@@' // the same words as questRunner.mjs

// ---- The address ----

export type PreviewTarget = { ok: true; url: string; port: number } | { ok: false; text: string }

const LOCAL_ONLY =
  'Give the preview’s own address on this computer, like http://localhost:5173/. Evani.App links the headset’s localhost to this computer’s, and a page from a network address (192.168.…) isn’t allowed to start VR.'

// The address a headset may open: this computer's own preview, by its localhost name.
export function previewTarget(input: unknown): PreviewTarget {
  const raw = String(input ?? '').trim()
  if (!raw) return { ok: false, text: `Say which page to open: url is required. ${LOCAL_ONLY}` }
  let u: URL
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`)
  } catch {
    return { ok: false, text: `“${raw.slice(0, 120)}” isn’t a web address. ${LOCAL_ONLY}` }
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, text: `Only a web page can be opened on the headset (http or https). ${LOCAL_ONLY}` }
  if (u.username || u.password) return { ok: false, text: 'Leave the name and password out of the address.' }
  const host = u.hostname.toLowerCase()
  if (host !== 'localhost' && host !== '127.0.0.1') return { ok: false, text: `${u.hostname} isn’t this computer’s own localhost. ${LOCAL_ONLY}` }
  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, text: `That port can’t be used. ${LOCAL_ONLY}` }
  return { ok: true, url: u.href, port }
}

// Whether something on this computer answers on that port (the preview is running).
export function portAnswers(port: number, timeoutMs = 700): Promise<boolean> {
  return new Promise((resolve) => {
    const s = new net.Socket()
    const done = (ok: boolean) => {
      s.destroy()
      resolve(ok)
    }
    s.setTimeout(timeoutMs)
    s.once('connect', () => done(true))
    s.once('timeout', () => done(false))
    s.once('error', () => done(false))
    s.connect(port, '127.0.0.1')
  })
}

// The ports on this computer that `adb forward --list` shows pointed at a headset's browser
// debugging link ("<serial> tcp:9240 localabstract:chrome_devtools_remote"): taken away on release.
export function devtoolsForwardPorts(forwardList: string, serial: string): number[] {
  const out: number[] = []
  for (const line of String(forwardList ?? '').split(/\r?\n/)) {
    const m = /^(\S+)\s+tcp:(\d+)\s+localabstract:\S*devtools_remote\S*$/.exec(line.trim())
    if (m && m[1] === serial) out.push(Number(m[2]))
  }
  return out
}

// ---- The hidden process ----

export interface QuestBattery {
  level: number
  state: string // 'fast charging' | 'charging' | 'not charging'
}

export interface QuestStatus {
  awake: boolean | null // null: couldn't be read
  battery: QuestBattery | null
}

export interface QuestPage {
  found: boolean // a tab with the address is open in Meta Quest Browser
  loaded: boolean
  title: string
  secure: boolean | null
  vr: boolean | null // navigator.xr says immersive-vr is supported (null: not known)
  checked: boolean // the page answered at all
  tabs?: string[]
}

export type QuestStep = 'status' | 'opened' | 'captured' | 'asleep' | 'link' | 'launch' | 'not-showing' | 'files' | 'no-picture' | 'failed'

export interface QuestResult extends Partial<QuestStatus> {
  ok: boolean
  step: QuestStep
  port?: number
  cdpPort?: number
  launched?: boolean
  page?: QuestPage | null
  file?: string
  detail?: string
  blocked?: string[] // adb commands Evani.App refused to send (questAdbPolicy.mjs)
}

export type QuestRequest =
  | { action: 'status'; serial: string }
  | { action: 'open'; serial: string; url: string; port: number; settleMs?: number; pageWaitMs?: number }
  | { action: 'capture'; serial: string; dir: string }

export interface QuestRunnerDeps {
  node: string // the Node that runs it (Evani.App's own)
  runner: string // questRunner.mjs, or its built copy
  adb: string // the adb Evani.App uses
  env?: NodeJS.ProcessEnv
}

export const QUEST_TIMEOUT_MS: Record<QuestRequest['action'], number> = { status: 15_000, open: 75_000, capture: 45_000 }

export function parseQuestResult(stdout: string): QuestResult | null {
  const at = stdout.lastIndexOf(RESULT_MARK)
  if (at < 0) return null
  try {
    const r = JSON.parse(stdout.slice(at + RESULT_MARK.length).split(/\r?\n/)[0])
    return r && typeof r === 'object' && typeof r.step === 'string' ? (r as QuestResult) : null
  } catch {
    return null
  }
}

// One request, in a hidden process that ends with its answer (or is ended at the time limit: only
// that process, by its own handle).
export function runQuest(d: QuestRunnerDeps, request: QuestRequest, timeoutMs = QUEST_TIMEOUT_MS[request.action]): Promise<QuestResult> {
  return new Promise((resolve) => {
    let out = ''
    let settled = false
    const done = (r: QuestResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(r)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(d.node, [d.runner], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env: d.env ?? process.env })
    } catch (e) {
      return resolve({ ok: false, step: 'failed', detail: String((e as Error)?.message ?? e) })
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // already gone
      }
      done({ ok: false, step: 'failed', detail: 'the headset didn’t answer in time' })
    }, timeoutMs)
    child.stdout?.on('data', (b) => (out += String(b)))
    child.on('error', (e) => done({ ok: false, step: 'failed', detail: e.message }))
    child.on('close', () => done(parseQuestResult(out) ?? { ok: false, step: 'failed', detail: 'no answer from the headset helper' }))
    child.stdin?.on('error', () => {})
    child.stdin?.end(JSON.stringify({ ...request, adb: d.adb }))
  })
}

// The fallback picture, only when the headset's own screenshot didn't answer: plain `screencap`
// through adb, saved as a PNG in `dir`. On a Quest it can be black or show both eyes side by side.
export function plainPicture(o: { file: string; first: string[]; serial: string; dir: string; env?: NodeJS.ProcessEnv }): Promise<{ file: string } | null> {
  return new Promise((resolve) => {
    execFile(o.file, [...o.first, '-s', o.serial, 'exec-out', 'screencap', '-p'], { timeout: 20_000, windowsHide: true, maxBuffer: 64 << 20, encoding: 'buffer', env: o.env ?? process.env }, (err, stdout) => {
      if (err || !stdout || stdout.length < 60) return resolve(null)
      try {
        fs.mkdirSync(o.dir, { recursive: true })
        const file = path.join(o.dir, `headset-plain-${new Date().toISOString().replace(/[:.]/g, '-')}.png`)
        fs.writeFileSync(file, stdout)
        resolve({ file })
      } catch {
        resolve(null)
      }
    })
  })
}

// ---- The words agents get ----

const batteryWords = (b: QuestBattery | null | undefined): string => (b && Number.isFinite(b.level) ? ` Battery ${b.level}%${b.state && b.state !== 'not charging' ? `, ${b.state}` : ''}.` : '')

export const ENTER_VR_NOTE =
  'VR has not started: a page can’t start VR by itself. Ask the user to put the headset on and press the page’s “Enter VR” button. Evani.App’s own check ends here (page loaded on the headset, VR available); it can’t see or confirm a VR session.'

export const asleepText = (name: string, what: string): string =>
  `${what}: ${QUEST_ASLEEP}. ${name} sleeps when nobody is wearing it, and Evani.App sent nothing to wake it. Ask the user to put it on, then try again.`

// After headset_preview open.
export function openText(name: string, url: string, r: QuestResult): { text: string; isError: boolean } {
  const link = r.port ? ` The headset’s own localhost:${r.port} is this computer’s localhost:${r.port} until you release the headset.` : ''
  if (r.step === 'asleep') return { text: asleepText(name, r.launched ? `The page was sent to ${name} but isn’t showing` : 'Page not opened') + link, isError: true }
  if (r.step === 'link') return { text: `Couldn’t link ${name} to this computer’s preview, so the page wasn’t opened. Check its cable, then try again.${r.detail ? ` (${r.detail.slice(0, 200)})` : ''}`, isError: true }
  if (r.step === 'launch') return { text: `Couldn’t open Meta Quest Browser on ${name}. Ask the user to put the headset on and check it.${link}`, isError: true }
  if (r.step === 'not-showing')
    return { text: `The page was sent to ${name}, but Meta Quest Browser isn’t showing it: the headset may be showing another app or its room set-up. Ask the user to put the headset on and look, then try again.${link}`, isError: true }
  if (!r.ok || r.step !== 'opened') return { text: `Couldn’t open the page on ${name}: ${r.detail?.slice(0, 200) || 'the headset didn’t answer'}.`, isError: true }
  const head = `Opened ${url} on ${name}, in Meta Quest Browser.${batteryWords(r.battery)}${link}`
  const p = r.page
  if (!p || !p.checked) {
    if (p && !p.found && p.tabs?.length) return { text: `${head}\nBut the page isn’t showing at that address (the browser shows: ${p.tabs.join(', ').slice(0, 300)}). Check the preview is running on this computer at that address.`, isError: true }
    return { text: `${head}\nEvani.App couldn’t ask the page whether it loaded (the browser’s debugging link didn’t answer), so that isn’t checked. Ask the user what the headset shows. ${ENTER_VR_NOTE}`, isError: false }
  }
  const title = p.title ? ` (“${p.title}”)` : ''
  if (!p.loaded) return { text: `${head}\nThe page${title} is still loading on the headset. Call headset_preview again in a moment to check. ${ENTER_VR_NOTE}`, isError: false }
  if (p.vr === true) return { text: `${head}\nThe page loaded on the headset${title} and VR is available on it. ${ENTER_VR_NOTE}`, isError: false }
  if (p.vr === false)
    return { text: `${head}\nThe page loaded on the headset${title}, but VR isn’t available on it: the browser says this page can’t start an immersive VR session${p.secure === false ? ' (it isn’t a secure page)' : ''}. Check the page asks for VR the standard way (WebXR, navigator.xr).`, isError: false }
  return { text: `${head}\nThe page loaded on the headset${title}. Whether VR is available on it couldn’t be read. ${ENTER_VR_NOTE}`, isError: false }
}

// After headset_preview capture.
export function captureText(name: string, r: QuestResult, plain?: { file: string } | null): { text: string; isError: boolean } {
  if (r.ok && r.file) return { text: `Picture of what ${name} shows: ${r.file}\nTaken by the headset’s own screenshot (one eye’s view of the current app). If nobody is wearing the headset it shows what was last on its display.`, isError: false }
  if (r.step === 'asleep') return { text: asleepText(name, 'Picture not taken'), isError: true }
  if (r.step === 'files') return { text: `Picture not taken: ${name} is asking whether this computer may read its files. Ask the user to put the headset on and choose Allow, then try again.`, isError: true }
  if (plain) return { text: `Picture of ${name}: ${plain.file}\nThe headset’s own screenshot didn’t answer, so this was taken the plain way. It can come out black or show both eyes side by side: a black picture means ${QUEST_ASLEEP}, not that the page is broken or the device is locked.`, isError: false }
  return { text: `Picture not taken: ${name}’s screenshot didn’t arrive. ${QUEST_ASLEEP[0].toUpperCase()}${QUEST_ASLEEP.slice(1)}, or let the user check what it shows.`, isError: true }
}
