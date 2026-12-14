// Your API keys folder, one key at a time (the rules: src/shared/keyFolderKeys.ts; which files a step
// touches: src/shared/keyFolder.ts). Seeing key names is free; using a key asks per project and key
// ("Use it freely in this project" / "Just this once" / "Don't use it"); reading the whole folder asks
// per project ("Allow for this project" / "Just this once" / "Don't"); changing the folder asks every
// time. In every mode, Bypass included; only your own click answers. Grants are the project's and are
// looked up as saved on each step, so every thread of the project (running or new) goes by them.
//
//   keyGuardHook    the PreToolUse hook the orchestrator, its workers (on any account) and web chats
//                   get: "ask" for a step that reads key files this project doesn't use freely yet,
//                   reads the whole folder or changes it, so Claude Code asks even on Bypass. A step
//                   that doesn't need the keys, or gives no reason yet, is sent back to the helper
//                   first with a plain message and no card (keySendBack).
//   keyDecisionFor  what chat.ts canUseTool shows a card for (it runs before Bypass's own answer).
//   keyTools        key_list (names only, free) and key_get (one key's value, to this session only,
//                   after your OK on a card the tool itself raises) in the project's `vibedeck` server.
//                   Both see the key vault (Settings › Keys) too: its names in key_list, and a vault key
//                   not given to the project yet raises the vault's own Allow / Not now card
//                   (keyVaultAgentCore.ts). Every agent may call them, the orchestrator too; the
//                   orchestrator's key_get asks and gives, but never hands it a value.
//   keyCardAnswered your answer: "freely" is saved on the project; "once" lets this one step (or this
//                   one key_get) through and keeps nothing; "don't" refuses it.
//   removeKeyUse    Settings › Chat & agents › Safety, "API keys projects may use freely" › Remove.
//
// Evani.App reads the key files itself (here, in the main process) to tell the keys apart. Values
// stay here: each value it sees is added to the app-wide mask (secretRedact.ts), so the chat, cards,
// logs, transcripts and reports Evani.App shows or writes never carry one; key_get hands a value only
// to the session the key was approved for, and never logs it.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { app, BrowserWindow } from 'electron'
import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { keyStepOf, keysFolderOf, type KeyDisk, type KeyStep } from '../shared/keyFolder'
import {
  KEY_ASK_REASON,
  KEY_GET_ASK_REASON,
  KEY_REFUSED,
  KEY_SAID_NONE,
  KEY_SEND_BACK_INCIDENTAL,
  stepReasonOf,
  reasonProblem,
  usableWhy,
  withReason,
  broadDecision,
  describeKey,
  findKey,
  folderGranted,
  grantedKey,
  wholeFolderGranted,
  type KeyGrants,
  keyAskReason,
  keyDecision,
  keyFieldsOf,
  keyUseDecision,
  migrateFileGrants,
  sameKey,
  withKeyUseGrants,
  withoutKeyUseGrant,
  type FolderKey,
  type KeyChoice,
  type KeyDecision,
  type KeyField,
  type KeyRef
} from '../shared/keyFolderKeys'
import { normPath } from '../shared/editGrant'
import { markKeyListed, setKnownKeySource } from '../shared/keyListFirst'
import { findVaultKey, pickedSide, stripSide, vaultAmbiguous, vaultListLines, type VaultKeyAgent } from './keyVaultAgentCore'
import { asyncDisk, realFile, realFileAsync } from './editGrantCore'
import { patternsFor, setRedactionSecrets } from './secretRedact'
import { getState, stateLoadInfo, updateState } from './store'
import { createFolderGrantRecord, planFolderGrantSync, restoreFolderGrants, snapshotOf, type FolderGrantRecordStore } from './keyGrantRecordCore'
import type { AppState } from '../shared/types'
import { keyListSubscriptionLine, openAiSubscriptionFor } from '../shared/openAiPictures'

export function keysFolder(): string {
  return keysFolderOf(getState().settings)
}

function disk(): KeyDisk {
  let hosts: string[] | undefined
  return {
    // Strict: a path through a link whose target can't be read throws, and the step asks (keyDecisionFor).
    real: (p) => realFile(p, fs, true),
    exists: (p) => {
      try {
        return fs.existsSync(p)
      } catch {
        return false
      }
    },
    isDir: (p) => {
      try {
        return fs.statSync(p).isDirectory()
      } catch {
        return false
      }
    },
    home: (() => {
      try {
        return os.homedir()
      } catch {
        return undefined
      }
    })(),
    // This computer's own names and addresses: a share path through one of them (\\<name>\C$\…) is a
    // path on this computer (keyFolder.ts "One spelling per place").
    // Ordinary local file checks never need the network adapters. Resolving them eagerly here
    // blocked message/stage refreshes with thousands of synchronous Windows adapter queries.
    // A share still gets a fresh list for this decision, reused only within this one disk view.
    get localHosts() { return hosts ??= localHosts() }
  }
}

// ---- The same disk, looked at off the main thread ----
//
// keyStepOf asks the disk synchronously (keyFolder.ts stays pure). A share path that doesn't answer
// (\\host\share\…, //c/… in a Git Bash line) costs Windows ~5–6 s per look, so a sync look froze the whole
// app 11–13 s at a time (health logs, Nov 2026). Here keyStepOf runs against answers fetched beforehand
// with async fs calls: a round that asks for something not fetched yet is thrown away, the missing answers
// are fetched (off the main thread), and it runs again. Only a round that had every answer counts, so the
// decision is the one the sync disk gives, from the same looks; nothing is kept between decisions.
interface DiskAnswers {
  real: Map<string, string>
  exists: Map<string, boolean>
  isDir: Map<string, boolean>
}
type DiskMisses = { [K in keyof DiskAnswers]: Set<string> }

const MAX_ROUNDS = 24

// A share path waits on the network: at most two such looks at once across the app, so they can't take
// every worker of Node's file pool and hold up the rest of the app's file work.
const isShare = (p: string) => /^[\\/]{2}/.test(p)
let shareLooks = 0
const shareQueue: (() => void)[] = []
async function look<T>(p: string, fn: () => Promise<T>): Promise<T> {
  if (!isShare(p)) return fn()
  if (shareLooks >= 2) await new Promise<void>((ok) => shareQueue.push(ok))
  shareLooks++
  try {
    return await fn()
  } finally {
    shareLooks--
    shareQueue.shift()?.()
  }
}

function probeDisk(a: DiskAnswers, miss: DiskMisses, hosts: () => string[]): KeyDisk {
  const d = disk()
  return {
    // Not fetched yet: noted, with a stand-in answer; this round is thrown away.
    real: (p) => (a.real.has(p) ? a.real.get(p)! : (miss.real.add(p), p)),
    exists: (p) => (a.exists.has(p) ? a.exists.get(p)! : (miss.exists.add(p), false)),
    isDir: (p) => (a.isDir.has(p) ? a.isDir.get(p)! : (miss.isDir.add(p), false)),
    home: d.home,
    get localHosts() { return hosts() }
  }
}

async function fetchAnswers(a: DiskAnswers, miss: DiskMisses): Promise<void> {
  await Promise.all([
    ...[...miss.real].map(async (p) => a.real.set(p, await look(p, () => realFileAsync(p, asyncDisk, true)))),
    ...[...miss.exists].map(async (p) => a.exists.set(p, await look(p, () => asyncDisk.exists(p)))),
    ...[...miss.isDir].map(async (p) => a.isDir.set(p, await look(p, () => fs.promises.stat(p).then((s) => s.isDirectory(), () => false))))
  ])
}

// keyStepOf with every disk answer fetched off the main thread (see above). Throws as keyStepOf does.
async function keyStepAsync(tool: string, input: unknown, cwd: string, folder: string): Promise<KeyStep> {
  const a: DiskAnswers = { real: new Map(), exists: new Map(), isDir: new Map() }
  let hosts: string[] | undefined
  const hostsOnce = () => (hosts ??= localHosts())
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const miss: DiskMisses = { real: new Set(), exists: new Set(), isDir: new Set() }
    let step: KeyStep | undefined
    let failed: unknown
    try {
      step = keyStepOf(tool, input, cwd, folder, probeDisk(a, miss, hostsOnce))
    } catch (e) {
      failed = e
    }
    if (!miss.real.size && !miss.exists.size && !miss.isDir.size) {
      if (failed !== undefined) throw failed
      return step!
    }
    await fetchAnswers(a, miss)
  }
  // Never settled (a step with a very long chain of looks): the sync disk, as before, so the answer is the same.
  return keyStepOf(tool, input, cwd, folder, disk())
}

function localHosts(): string[] {
  const out = new Set<string>()
  try {
    const h = os.hostname()
    if (h) out.add(h.toLowerCase())
  } catch {
    // No name: localhost and 127.x still count.
  }
  if (process.env.COMPUTERNAME) out.add(process.env.COMPUTERNAME.toLowerCase())
  try {
    for (const list of Object.values(os.networkInterfaces())) for (const a of list ?? []) if (a?.address) out.add(a.address.toLowerCase())
  } catch {
    // No addresses: the names above still count.
  }
  return [...out]
}

// ---- The keys in a file (read here only; values never leave this file but through key_get) ----

const MAX_BYTES = 1024 * 1024
const MAX_FILES = 400
const cache = new Map<string, { mtimeMs: number; size: number; fields: KeyField[] }>()
const masked = new Set<string>()

// Every value seen joins the app-wide mask, so nothing Evani.App shows or writes carries it.
function maskValues(fields: readonly KeyField[]): void {
  let added = false
  for (const f of fields) {
    if (f.value && f.value.length >= 8 && !masked.has(f.value)) {
      masked.add(f.value)
      added = true
    }
    // A one-line value inside a bigger one (a private key's lines) is masked on its own too.
    if (f.value && /[\r\n]/.test(f.value))
      for (const line of f.value.split(/\r?\n|\\n/)) {
        const l = line.trim()
        if (l.length >= 16 && !/^-----/.test(l) && !masked.has(l)) {
          masked.add(l)
          added = true
        }
      }
  }
  if (!added) return
  if (maskBatch) maskDirty = true
  else applyMask()
}

// The mask is rebuilt whole each time (secretRedact.ts), so the values found while a whole
// folder is read are added together at the end of that read: one rebuild, not one per file
// (the first read after a start took seconds on the main thread; audit 2026-10-22). The
// read returns only after the rebuild, so a value is never handed out unmasked.
let maskBatch = 0
let maskDirty = false
let maskBuilds = 0
function applyMask(): void {
  maskDirty = false
  maskBuilds++
  setRedactionSecrets([...masked].flatMap((v) => patternsFor(v)), 'keys-folder')
}
function maskedTogether<T>(read: () => T): T {
  maskBatch++
  try {
    return read()
  } finally {
    if (--maskBatch === 0 && maskDirty) applyMask()
  }
}
// How many times the mask was rebuilt (tests).
export const keyMaskBuilds = (): number => maskBuilds

function isBinary(buf: Buffer): boolean {
  if (buf.subarray(0, 8000).includes(0)) return true
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf)
    return false
  } catch {
    return true
  }
}

function fieldsOf(file: string): KeyField[] {
  let st: fs.Stats
  try {
    st = fs.statSync(file)
  } catch {
    return [{ field: '', value: null }] // gone or unreadable: still one key (a read of it asks)
  }
  if (!st.isFile()) return []
  const k = normPath(file) ?? file
  const hit = cache.get(k)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.fields
  let fields: KeyField[]
  if (st.size > MAX_BYTES) fields = [{ field: '', value: null }]
  else {
    try {
      const buf = fs.readFileSync(file)
      fields = keyFieldsOf(isBinary(buf) ? null : buf.toString('utf8'))
    } catch {
      fields = [{ field: '', value: null }]
    }
  }
  maskValues(fields)
  cache.set(k, { mtimeMs: st.mtimeMs, size: st.size, fields })
  return fields
}

// The keys in one file, as KeyRefs (no values).
export function keysOf(file: string): KeyRef[] {
  return fieldsOf(file).map((f) => ({ file, field: f.field }))
}

// Every key in the folder (names only): the folder as it really is on disk, three levels down.
export function listKeys(): FolderKey[] {
  const root = realFile(keysFolder())
  const files: string[] = []
  const visit = (dir: string, level: number) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (files.length >= MAX_FILES) return
      const full = path.join(dir, e.name)
      if (e.isDirectory() && level < 3 && !e.name.startsWith('.')) visit(full, level + 1)
      else if (e.isFile() && !/^(desktop\.ini|thumbs\.db|\.ds_store)$/i.test(e.name)) files.push(full)
    }
  }
  visit(root, 0)
  return maskedTogether(() => files.flatMap((f) => keysOf(f).map((k) => describeKey(k, root))))
}

// ---- Grants ----

const tellWindows = () => {
  try {
    for (const w of BrowserWindow.getAllWindows?.() ?? []) if (!w.webContents.isDestroyed()) w.webContents.send('state:changed')
  } catch {
    // No windows (tests, shutting down): the next look at the state sees it.
  }
}

// ---- The grants' own record (keyGrantRecordCore.ts): a settings.json rolled back to an older copy loses none ----

let recordFile: string | null | undefined
let recordSynced = false
/** Tests: where the keys-folder grants' record is kept (null: nowhere); the next look syncs it again. */
export function setFolderGrantRecordFile(file: string | null | undefined): void {
  recordFile = file
  recordSynced = false
}
function grantRecord(): FolderGrantRecordStore | null {
  let file = recordFile
  if (file === undefined) {
    try {
      file = path.join(app.getPath('userData'), 'key-grants', 'folder-grants.json')
    } catch {
      file = null
    }
  }
  return file ? createFolderGrantRecord({ file }) : null
}

// Every project's keys-folder grants written to the record, as settings.json has them now. A record that can't be
// written is removed (an out-of-date record must never put back a grant taken back since).
function recordFolderGrants(): void {
  const r = grantRecord()
  if (!r) return
  try {
    r.write(snapshotOf(getState().projects))
  } catch (e) {
    console.warn(`[keys] The keys-folder grants' record couldn't be written (${(e as Error).message}); it is removed until the next change.`)
    try {
      r.remove()
    } catch {
      // Still there: it is older than settings.json, so a normal start writes over it.
    }
  }
}

// Once per run, before any grant is read or changed: settings.json rolled back to an older copy has its projects'
// grants put back from the newer record; otherwise the record is written from settings.json (the truth).
export function syncFolderGrantRecord(): void {
  if (recordSynced) return
  recordSynced = true
  const r = grantRecord()
  if (!r) return
  try {
    const record = r.read()
    if (planFolderGrantSync(stateLoadInfo(), record) === 'restore' && record) {
      let changed: string[] = []
      updateState((s) => {
        changed = restoreFolderGrants(s.projects, record)
      })
      if (changed.length) {
        console.warn(`[keys] settings.json was read from an older copy; the keys-folder grants of ${changed.length} project(s) were put back from their own record.`)
        tellWindows()
      }
    }
  } catch (e) {
    console.warn(`[keys] The keys-folder grants' record couldn't be read (${(e as Error).message}).`)
  }
  recordFolderGrants()
}

// Grants saved as whole files (before keys were counted one by one) become the keys in those files.
function migrate(projectId: string): void {
  const p = getState().projects.find((x) => x.id === projectId)
  if (!p?.keyGrants) return
  const keys = migrateFileGrants(p.keyGrants, keysOf)
  updateState((s) => {
    const q = s.projects.find((x) => x.id === projectId)
    if (!q) return
    const next = withKeyUseGrants(q.keyUseGrants, keys)
    if (next.length) q.keyUseGrants = next
    delete q.keyGrants
  })
  recordFolderGrants()
}

export function migrateKeyGrants(): void {
  syncFolderGrantRecord()
  try {
    const ids = getState()
      .projects.filter((p) => p.keyGrants)
      .map((p) => p.id)
    for (const id of ids) migrate(id)
    if (ids.length) tellWindows()
  } catch {
    // Tried again the next time a project's keys are looked at.
  }
}

// Grants are the project's, looked up as saved now on every step (never kept by a thread or session):
// a card answered in one thread counts at once for every thread of that project, and only that project.
function grantsOf(projectId: string | undefined): KeyRef[] | undefined {
  if (!projectId) return undefined
  syncFolderGrantRecord()
  if (getState().projects.find((p) => p.id === projectId)?.keyGrants) migrate(projectId)
  return getState().projects.find((p) => p.id === projectId)?.keyUseGrants
}

// Whether this project may read the whole keys folder ("Allow for this project").
function folderGrantOf(projectId: string | undefined): boolean {
  if (!projectId) return false
  syncFolderGrantRecord()
  const grant = getState().projects.find((p) => p.id === projectId)?.keysFolderGrant
  if (!grant) return false
  const folder = keysFolder()
  return folderGranted(grant, folder, realFile(folder))
}

function projectGrants(projectId: string | undefined): KeyGrants {
  return { keys: grantsOf(projectId), folder: folderGrantOf(projectId) }
}

const allKeyRefs = (): KeyRef[] => listKeys().map((k) => ({ file: k.file, field: k.field }))

// Whether this project uses each of these keys freely now (another card's "freely" may have covered them).
export function keysAllGranted(projectId: string, keys: readonly KeyRef[]): boolean {
  if (folderGrantOf(projectId)) return keys.length > 0
  const grants = grantsOf(projectId)
  const folder = realFile(keysFolder())
  return keys.length > 0 && keys.every((k) => grantedKey(grants, k, folder))
}

// Whether this project may read the whole folder now, with no card.
export function wholeFolderAllowed(projectId: string): boolean {
  return wholeFolderGranted(projectGrants(projectId), realFile(keysFolder()), allKeyRefs)
}

// "Allow for this project" on a whole-folder card: saved on the project (only your own click; chat.ts checks).
export function addKeysFolderGrant(projectId: string): void {
  syncFolderGrantRecord()
  const folder = keysFolder()
  updateState((s) => {
    const p = s.projects.find((x) => x.id === projectId)
    if (p) p.keysFolderGrant = folder
  })
  recordFolderGrants()
  tellWindows()
}

export function addKeyUseGrants(projectId: string, keys: readonly KeyRef[]): void {
  if (!keys.length) return
  grantsOf(projectId)
  updateState((s) => {
    const p = s.projects.find((x) => x.id === projectId)
    if (p) p.keyUseGrants = withKeyUseGrants(p.keyUseGrants, keys)
  })
  recordFolderGrants()
  tellWindows()
}

// Settings' Remove: taken back at once (the next step or key_get of every thread of the project asks again).
export function removeKeyUse(projectId: string, key: KeyRef): AppState {
  grantsOf(projectId)
  const ref = { file: String(key?.file ?? ''), field: String(key?.field ?? '') }
  const state = updateState((s) => {
    const p = s.projects.find((x) => x.id === projectId)
    if (!p) return
    // The whole-folder row (grantRows): the folder itself, never a key file.
    if (!ref.field && p.keysFolderGrant && folderGranted(p.keysFolderGrant, ref.file)) {
      delete p.keysFolderGrant
      return
    }
    const next = withoutKeyUseGrant(p.keyUseGrants, ref)
    if (next.length) p.keyUseGrants = next
    else delete p.keyUseGrants
  })
  recordFolderGrants()
  tellWindows()
  return state
}

// Your answer on a key card: "freely" keeps these keys for the project (only your own click calls
// this with it; chat.ts checks).
// On a whole-folder card (`kind` 'broad'), "freely" is "Allow for this project": the whole folder.
export function keyCardAnswered(projectId: string, keys: readonly KeyRef[], choice: KeyChoice, kind: 'read' | 'broad' = 'read'): void {
  if (choice !== 'freely') return
  if (kind === 'broad') addKeysFolderGrant(projectId)
  else addKeyUseGrants(projectId, keys)
}

// ---- Decisions ----

// What a step needs from you in this project. When it can't be worked out, it asks (never the other way).
export function keyDecisionFor(projectId: string | undefined, tool: string, input: unknown, cwd: string): KeyDecision {
  const folder = keysFolder()
  const reason = reasonOf(input)
  try {
    const step = keyStepOf(tool, input, cwd, folder, disk())
    // Grants count only inside the folder as it really is on disk (a short 8.3 setting, a link).
    return withReason(keyDecision(step, projectGrants(projectId), realFile(folder), keysOf, allKeyRefs), reason)
  } catch {
    return cantTell(reason)
  }
}

// keyDecisionFor with its disk looks off the main thread (keyStepAsync): the same answer, and the app
// keeps going while a share path times out. The hooks and the card's check use this one.
export async function keyDecisionForAsync(projectId: string | undefined, tool: string, input: unknown, cwd: string): Promise<KeyDecision> {
  const folder = keysFolder()
  const reason = reasonOf(input)
  try {
    const step = await keyStepAsync(tool, input, cwd, folder)
    return withReason(keyDecision(step, projectGrants(projectId), await realFileAsync(folder), keysOf, allKeyRefs), reason)
  } catch {
    return cantTell(reason)
  }
}

// The helper's own reason (its description, "Key: … | Why: …"), shown on the card; never made up.
function reasonOf(input: unknown): ReturnType<typeof stepReasonOf> | undefined {
  try {
    return stepReasonOf(input)
  } catch {
    return undefined
  }
}

// Can't tell what it does (it might change the folder): it asks, even with a whole-folder grant.
const cantTell = (reason: ReturnType<typeof reasonOf>): KeyDecision =>
  withReason({ ask: true, kind: 'broad', files: [], keys: [], why: 'Evani.App couldn’t tell what it would do with your keys folder', grantable: false }, reason)

// What the hook decided for a step, by tool use id: the hook sees the folder the step runs in (a
// `cd` in an earlier command stays), the card's own check doesn't, so the card goes by this first.
const hookAsked = new Map<string, { d: KeyDecision; at: number }>()
const KEEP_MS = 10 * 60_000

// ---- Sending a step back to the helper, no card (your answer, 2026-10-23: "Send it back to the helper
// to redo without touching keys") ----
//
// A deny from the hook is the send-back: the helper gets the message as the step's result and redoes
// it. It only ever refuses, so a step judged wrongly here is never let through; at worst it asks. Rounds
// per step (the same project, tool and input, its description aside), for 30 minutes:
//   - an incidental listing (it only lists a folder holding the keys folder and doesn't need the keys,
//     keyFolder.ts): sent back once to be redone without the keys folder; unchanged, it asks (this step
//     only). A project's incidental send-backs are capped too, so a helper going round in circles reaches
//     a card;
//   - "Key: none" in the description, but it touches the keys folder: sent back up to twice;
//   - no usable reason yet: sent back once to say which key and why; the next try shows the card, with
//     the reason or with "The helper didn't say which key it needs or why".
// The project's grants are checked first (keyDecision): a step already allowed is never sent back.
const SEND_BACK_MS = 30 * 60_000
const MAX_INCIDENTAL_PER_PROJECT = 5
const sentBack = new Map<string, { n: number; at: number }>()
const incidentalRounds = new Map<string, number[]>() // project -> when its incidental steps were sent back

// For tests: forget every send-back.
export function forgetKeySendBacks(): void {
  sentBack.clear()
  incidentalRounds.clear()
  keyGetAsked.clear()
}

function stepKeyOf(projectId: string | undefined, tool: string, toolInput: unknown): string {
  let rest: unknown = toolInput
  if (toolInput && typeof toolInput === 'object' && !Array.isArray(toolInput)) {
    const { description: _d, ...others } = toolInput as Record<string, unknown>
    rest = others
  }
  let body: string
  try {
    body = JSON.stringify(rest) ?? ''
  } catch {
    body = String(rest)
  }
  return `${projectId ?? ''}\u0000${tool}\u0000${body}`
}

function sentBackCount(key: string, now: number): number {
  for (const [k, v] of sentBack) if (now - v.at > SEND_BACK_MS) sentBack.delete(k)
  return sentBack.get(key)?.n ?? 0
}

// The message the step is sent back with, or null: it asks (the card shows).
export function keySendBack(projectId: string | undefined, tool: string, toolInput: unknown, d: KeyDecision): string | null {
  if (!d.ask) return null
  const now = Date.now()
  const key = stepKeyOf(projectId, tool, toolInput)
  const n = sentBackCount(key, now)
  const folder = keysFolder()
  let message: string | null = null
  if (d.kind === 'broad' && d.incidental && n === 0) {
    const project = projectId ?? ''
    const rounds = (incidentalRounds.get(project) ?? []).filter((at) => now - at <= SEND_BACK_MS)
    if (rounds.length < MAX_INCIDENTAL_PER_PROJECT) {
      message = KEY_SEND_BACK_INCIDENTAL(folder, d.incidental.listed)
      rounds.push(now)
    }
    incidentalRounds.set(project, rounds)
  } else if (d.reason?.none && n < 2) message = KEY_SAID_NONE(folder)
  else if (!d.reason?.why && !(d.kind === 'broad' && d.incidental) && n === 0) message = KEY_ASK_REASON(d, tool, folder)
  if (!message) return null
  sentBack.set(key, { n: n + 1, at: now })
  return message
}

// The hook: "ask" for a step that needs your OK (any mode), a send-back (deny, no card) for a step that
// should be redone first, nothing otherwise.
export function keyGuardHook(projectId: string | undefined, input: any, fallbackCwd: string): object {
  if (input?.hook_event_name !== 'PreToolUse') return {}
  const tool = String(input.tool_name ?? '')
  return guardAnswer(projectId, tool, input, keyDecisionFor(projectId, tool, input.tool_input, input.cwd || fallbackCwd))
}

// The hook with its disk looks off the main thread (keyDecisionForAsync): the same answers. Every live
// hook (Claude sessions, Codex runs, the one chain of checks) uses this one.
export async function keyGuardHookAsync(projectId: string | undefined, input: any, fallbackCwd: string): Promise<object> {
  if (input?.hook_event_name !== 'PreToolUse') return {}
  const tool = String(input.tool_name ?? '')
  return guardAnswer(projectId, tool, input, await keyDecisionForAsync(projectId, tool, input.tool_input, input.cwd || fallbackCwd))
}

function guardAnswer(projectId: string | undefined, tool: string, input: any, d: KeyDecision): object {
  if (!d.ask) return {}
  const back = keySendBack(projectId, tool, input.tool_input, d)
  if (back) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: back } }
  if (typeof input.tool_use_id === 'string' && input.tool_use_id) {
    const now = Date.now()
    for (const [k, v] of hookAsked) if (now - v.at > KEEP_MS) hookAsked.delete(k)
    hookAsked.set(input.tool_use_id, { d, at: now })
  }
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: keyAskReason(d, keysFolder()) } }
}

// The card's check (chat.ts canUseTool): the hook's answer for this step when it asked, else worked out
// again from the project folder. Keys used freely meanwhile (another card) don't ask twice.
export function keyDecisionForStep(projectId: string | undefined, toolUseId: string | undefined, tool: string, input: unknown, cwd: string): KeyDecision {
  return stepAnswer(projectId, toolUseId, input, keyDecisionFor(projectId, tool, input, cwd))
}

// keyDecisionForStep with its disk looks off the main thread: the card's check in chat.ts.
export async function keyDecisionForStepAsync(projectId: string | undefined, toolUseId: string | undefined, tool: string, input: unknown, cwd: string): Promise<KeyDecision> {
  return stepAnswer(projectId, toolUseId, input, await keyDecisionForAsync(projectId, tool, input, cwd))
}

function stepAnswer(projectId: string | undefined, toolUseId: string | undefined, input: unknown, now: KeyDecision): KeyDecision {
  // The card shows the helper's own reason from the step itself, whichever answer wins below.
  const reason = reasonOf(input)
  const hooked = toolUseId ? hookAsked.get(toolUseId)?.d : undefined
  if (!hooked?.ask) return now
  // The hook's answer, with the project's grants as they are now (a card in another thread may have
  // allowed it since).
  const fromHook =
    hooked.kind === 'read'
      ? keyUseDecision({ kind: 'read', files: hooked.files }, hooked.keys, projectGrants(projectId), realFile(keysFolder()))
      : hooked.kind === 'broad' && (hooked.grantable || hooked.incidental)
        ? broadDecision({ kind: 'broad', why: hooked.why, ...(hooked.incidental ? { incidental: hooked.incidental } : {}) }, projectGrants(projectId), realFile(keysFolder()), allKeyRefs)
        : hooked
  if (!fromHook.ask) return now
  if (!now.ask) return withReason(fromHook, reason)
  const rank = { read: 1, broad: 2, write: 3 }
  if (rank[now.kind] !== rank[fromHook.kind]) return withReason(rank[now.kind] > rank[fromHook.kind] ? now : fromHook, reason)
  // Both reach the whole folder: an incidental listing only when both say so (else the wider one).
  if (now.kind === 'broad' && fromHook.kind === 'broad') return withReason(now.incidental && !fromHook.incidental ? fromHook : now, reason)
  if (now.kind !== 'read' || fromHook.kind !== 'read') return withReason(now, reason)
  // Both read: every key either one names.
  const keys = [...now.keys]
  for (const k of fromHook.keys) if (!keys.some((x) => sameKey(x, k))) keys.push(k)
  return withReason(keyUseDecision({ kind: 'read', files: [] }, keys, projectGrants(projectId), realFile(keysFolder())), reason)
}

// ---- key_list and key_get, in each project's `vibedeck` server ----

export const KEY_TOOL_NAMES = { list: 'key_list', get: 'key_get' } as const

// Stage 6 T4: the owner's word for key_get (ownerGrants.ts, set at start-up): the line when their own message named the
// key, else null. Unset: no owner's word (the card, as today).
type KeyOwnerWord = (projectId: string, caller: string, keyName: string) => string | null
let keyOwnerWord: KeyOwnerWord | null = null
export function setKeyOwnerWord(fn: KeyOwnerWord | null): void {
  keyOwnerWord = fn
}
export const KEY_TOOL_FULL_NAMES = [`mcp__vibedeck__${KEY_TOOL_NAMES.list}`, `mcp__vibedeck__${KEY_TOOL_NAMES.get}`]

// chat.ts shows key_get's card (it owns the chat's cards); set at start-up. `reason`: the agent's own
// reason in plain words (usableWhy), or undefined when it gave none worth showing.
export type KeyAsker = (projectId: string, keys: FolderKey[], signal?: AbortSignal, reason?: string) => Promise<KeyChoice>
let asker: KeyAsker | null = null
export function setKeyAsker(a: KeyAsker | null): void {
  asker = a
}

// The key vault (Settings › Keys) for key_list / key_get (keyVaultAgentCore.ts), set at start-up by
// keyVault.ts's agent wiring. Unset (tests, a vault that never opened): the keys folder only.
export interface VaultKeySource {
  agent: VaultKeyAgent
  callerOf(projectId: string, extra: unknown): string // the agent behind a key_get call
}
let vaultSource: VaultKeySource | null = null
export function setVaultKeySource(s: VaultKeySource | null): void {
  vaultSource = s
}

// ask_user's key check (keyListFirst.ts keyCardGuard): the names of every key this project's agents
// can see, so a card telling the user to grant or paste one of them is turned away.
setKnownKeySource((projectId) => [
  ...listKeys().map((k) => ({ name: k.name, envVar: k.label })),
  ...(vaultSource ? vaultSource.agent.keys(projectId) : []).map((k) => ({ name: k.name, envVar: k.envVar }))
])

const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], ...(isError ? { isError: true } : {}) })

// key_get calls sent back for a reason (project, key) -> when; the next call shows the card.
const keyGetAsked = new Map<string, number>()

// key_get's extras: the agent's one-line reason (shown on the card) and the MCP call's
// `extra` (who is calling).
export interface KeyGetOptions {
  reason?: string
  extra?: unknown
}

// key_get's work, without the SDK (tests call it): the value only when this project uses the key
// freely or you just said "Just this once" / "Use it freely" on its card. A name that is a key in the
// key vault goes to the vault's own card (keyVaultAgentCore.ts); a name both have is refused as unclear.
export async function keyGetFor(projectId: string, name: string, signal?: AbortSignal, opts: KeyGetOptions = {}): Promise<{ ok: true; value: string } | { ok: false; message: string }> {
  const side = pickedSide(name)
  const asked = stripSide(name)
  const vaultKeys = side === 'folder' || !vaultSource ? [] : vaultSource.agent.keys(projectId)
  const inVault = side === 'folder' ? { matches: [] } : findVaultKey(vaultKeys, asked)
  const keys = side === 'vault' ? [] : listKeys()
  const found = side === 'vault' ? { matches: [] } : findKey(keys, asked)
  const vaultHit = 'key' in inVault || inVault.matches.length > 0
  const folderHit = 'key' in found || found.matches.length > 0
  if (vaultHit && folderHit) {
    const f = ('key' in found ? [found.key] : found.matches).map((k) => k.name)
    const v = ('key' in inVault ? [inVault.key] : inVault.matches).map((k) => k.name)
    return {
      ok: false,
      message: `"${asked}" matches a key in the user's keys folder (${f.join('; ')}) and one in their key vault (${v.join('; ')}), so nothing was given. Call key_get again with "folder:<name>" or "vault:<name>".`
    }
  }
  // Who is asking ('' when it isn't known). The orchestrator runs no steps, so it never holds a value.
  const caller = vaultSource ? vaultSource.callerOf(projectId, opts.extra) : ''
  const deliver = caller !== 'orchestrator'
  if (vaultHit && vaultSource) {
    if (!('key' in inVault)) return { ok: false, message: vaultAmbiguous(asked, inVault.matches) }
    return vaultSource.agent.get(projectId, inVault.key, caller, opts.reason, signal, { deliver })
  }
  if (!('key' in found)) {
    const list = (found.matches.length ? found.matches : keys).map((k) => k.name)
    const vaultNote = vaultKeys.length ? ` The user's key vault has: ${vaultKeys.slice(0, 80).map((k) => k.name).join('; ')}.` : ''
    if (side === 'vault') return { ok: false, message: `There is no key called "${asked}" in the user's key vault.${vaultNote || ' The vault has no keys.'}` }
    return {
      ok: false,
      message: found.matches.length
        ? `"${asked}" could be any of these keys; use the full name: ${list.join('; ')}.`
        : `There is no key called "${asked}" in the user's keys folder.${list.length ? ` The keys are: ${list.slice(0, 80).join('; ')}.` : ' The folder has no keys.'}${vaultNote}`
    }
  }
  const key = found.key
  const folder = realFile(keysFolder())
  // Stage 6 T4 (ownerGrants.ts): the owner's own typed message named this key ("use the Cloudflare key"): no card, and
  // it counts as "use it freely in this project" for that key (KEYS-003). Only the owner-message intake makes these.
  if (!grantedKey(grantsOf(projectId), key, folder) && !folderGrantOf(projectId) && keyOwnerWord?.(projectId, caller, key.name)) addKeyUseGrants(projectId, [key])
  if (!grantedKey(grantsOf(projectId), key, folder) && !folderGrantOf(projectId)) {
    if (!asker) return { ok: false, message: 'Evani.App can’t ask the user right now, so the key wasn’t given. Try again later.' }
    // No usable reason: asked for one once (no card yet); the next call shows the card either way.
    const why = usableWhy(opts.reason)
    if (!why) {
      const now = Date.now()
      const askedKey = `${projectId}\u0000${key.file.toLowerCase()}\u0000${key.field}`
      for (const [k, at] of keyGetAsked) if (now - at > SEND_BACK_MS) keyGetAsked.delete(k)
      if (!keyGetAsked.has(askedKey)) {
        keyGetAsked.set(askedKey, now)
        return { ok: false, message: KEY_GET_ASK_REASON(key.name, reasonProblem(opts.reason)) }
      }
    }
    const choice = await asker(projectId, [key], signal, why)
    if (choice === 'no') return { ok: false, message: KEY_REFUSED }
    if (!deliver && choice === 'once')
      return { ok: true, value: `The user allowed "${key.name}" just this once, and no value is handed to the orchestrator: the worker that needs it calls key_get {"name": "${key.name}"} itself (the user is asked again unless they choose to let this project use it freely).` }
  }
  if (!deliver) return { ok: true, value: `This project uses "${key.name}" freely now. No value is handed to the orchestrator: the worker that needs it calls key_get {"name": "${key.name}"} itself and gets it with no card.` }
  const value = fieldsOf(key.file).find((f) => f.field === key.field)?.value
  if (value == null) return { ok: false, message: `${key.name} isn't text (or can't be read now), so it can't be handed over by name. Ask the user how they want it used.` }
  return { ok: true, value }
}

// Trusted host integrations only: an existing freely granted named key, without raising
// a card or returning key names/paths/errors to a sandbox. Never expose this as a tab tool.
export function keyGetGrantedFor(projectId: string, name: string): string | undefined {
  const found = findKey(listKeys(), name)
  if (!('key' in found) || !keysAllGranted(projectId, [found.key])) return undefined
  return fieldsOf(found.key.file).find(f => f.field === found.key.field)?.value ?? undefined
}

export function keyTools(projectId: string): SdkMcpToolDefinition<any>[] {
  return [
    tool(
      KEY_TOOL_NAMES.list,
      "Names of the API keys in the user's keys folder and in their key vault (Settings › Keys), never their values, and whether this project may use each one already. Free to call. To use a key, call key_get with its name.",
      {},
      async () => {
        markKeyListed(projectId) // ask_user may now ask for a key that isn't listed (keyListFirst.ts)
        try {
          const keys = listKeys()
          const vaultKeys = vaultSource ? vaultSource.agent.keys(projectId) : []
          // A signed-in ChatGPT subscription comes first, as the way OpenAI pictures are paid for (TOOL-24).
          const sub = keyListSubscriptionLine(openAiSubscriptionFor(projectId), [...keys.map((k) => k.name), ...vaultKeys.map((k) => k.name)])
          const lead = sub ? `${sub}\n` : ''
          if (!keys.length && !vaultKeys.length) return text(`${lead}The user's keys folder has no keys, and their key vault has none either.`)
          const grants = grantsOf(projectId)
          const whole = folderGrantOf(projectId)
          const folder = realFile(keysFolder())
          const lines = keys.map((k) => `- ${k.name}${whole || grantedKey(grants, k, folder) ? ' (this project uses it freely)' : ' (asks the user first)'}`)
          const vaultLines = vaultListLines(vaultKeys)
          const asks = [...lines, ...vaultLines].some((l) => l.endsWith(' (asks the user first)'))
            ? '\nA key that asks the user first waits for their answer: call key_get for it early, before slow work.'
            : ''
          const parts = [
            keys.length ? `API keys in the user's keys folder (names only):\n${lines.join('\n')}` : "The user's keys folder has no keys.",
            ...(vaultKeys.length ? [`Keys in the user's key vault (Settings › Keys; names only):\n${vaultLines.join('\n')}`] : [])
          ]
          return text(
            `${lead}${parts.join('\n')}\nUse one with key_get {"name": "<name as listed>", "reason": "<one line: what it's for>"}. Never print, log, commit or send a key's value.${asks}`
          )
        } catch (e) {
          return text(`The keys folder couldn't be listed (${(e as Error).message}).`, true)
        }
      }
    ),
    tool(
      KEY_TOOL_NAMES.get,
      "Get one API key's value from the user's keys folder or key vault, by name (see key_list). The first time this project uses a key, the user is asked on a card (keys folder: use it freely, just this once, or not at all; key vault: allow for this project, or not now). That call waits for their answer, so ask for a key you will need early, before slow work, not at the moment you need it. Give a one-line reason: the user sees it on the card. The value is for this step only: put it straight into an environment variable or the command that needs it; never print, log, commit or send it, or write it into a file the user didn't ask for.",
      {
        name: z.string().describe('The key, exactly as key_list names it, e.g. "OpenAI (openai.txt)", "STRIPE_SECRET_KEY in payments.env" or a key vault name like "Codemagic Key"'),
        reason: z.string().optional().describe('One plain line the user sees on the card: what you need the key for')
      },
      async (args: { name: string; reason?: string }, extra: unknown) => {
        try {
          const signal = (extra as { signal?: unknown } | undefined)?.signal
          const r = await keyGetFor(projectId, String(args?.name ?? ''), signal instanceof AbortSignal ? signal : undefined, { reason: args?.reason, extra })
          return r.ok ? text(r.value) : text(r.message, true)
        } catch (e) {
          return text(`The key couldn't be read (${(e as Error).message}).`, true)
        }
      }
    )
  ]
}

// For tests: forget what was read (the files changed under the same size and time).
export function forgetKeyCache(): void {
  cache.clear()
}
