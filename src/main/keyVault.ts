// The key vault, Electron side (Settings > Keys). The logic is in
// keyVaultCore.ts; this wires it to safeStorage, the window, dialogs and the
// rest of Evani.App:
//
//   - The vault is encrypted with Electron safeStorage (Windows DPAPI) in
//     userData/key-vault/vault.bin. The window only ever gets masked views;
//     a value leaves the main process only when you click Reveal (Copy goes
//     straight to the clipboard, cleared again after a minute).
//   - projectKeyEnv(projectId): the environment variables a project's keys
//     give. orchestrator.ts adds them to its orchestrator and workers,
//     accounts.ts projectClaudeEnv to App Studio's Claude edits, and App
//     Studio's dev servers get them too. EVANI AI's command runs can call it.
//     Web chats never get keys: they can be driven from claude.ai and the
//     phone (the user's choice: keys stay with desktop chats only).
//     File keys are copied to userData/key-files/<project>/ (never into the
//     project), removed when Evani.App quits or starts.
//   - keyPromptNote(projectId): the one line agents get naming the variables.
//   - Every change updates what's masked in Evani.App (secretRedact.ts).
//   - Import from a folder (default: a "keys" folder in the projects folder),
//     then optionally move the originals out of VibeArea (move, never delete).
//   - Writing a project's .env (only with your OK, after .gitignore covers it).

import { app, BrowserWindow, clipboard, dialog, ipcMain, safeStorage, type OpenDialogOptions, type WebContents } from 'electron'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  classifyImportFile,
  createKeyVault,
  gitignoreCoversEnv,
  importValue,
  isInsideFolder,
  mergeEnvFile,
  moveFolder,
  scanImportFolder,
  withEnvInGitignore,
  writeKeyFile,
  type ImportSource,
  type KeyVault
} from './keyVaultCore'
import { setRedactionSecrets } from './secretRedact'
import { findProject, getState } from './store'
import { headless, registeredChannels, untrustedSenders } from './health'
import type { VaultKeyInfo } from './keyVaultAgentCore'
import {
  keyPromptLine,
  uniqueEnvVar,
  type EnvFilePlan,
  type EnvFileResult,
  type KeyImportChoice,
  type KeyImportResult,
  type KeyImportRow,
  type KeyImportScan,
  type KeyInput,
  type KeyVaultView
} from '../shared/keyVault'

let instance: KeyVault | null = null
const vault = (): KeyVault =>
  (instance ??= createKeyVault({
    file: path.join(app.getPath('userData'), 'key-vault', 'vault.bin'),
    canEncrypt: () => safeStorage.isEncryptionAvailable(),
    encrypt: (text) => safeStorage.encryptString(text),
    decrypt: (data) => safeStorage.decryptString(data),
    now: Date.now,
    newId: randomUUID
  }))

const keyFilesRoot = () => path.join(app.getPath('userData'), 'key-files')

let ui: WebContents | null = null

export function setKeyVaultUi(webContents: WebContents): void {
  ui = webContents
}

function refresh(): KeyVaultView {
  setRedactionSecrets(vault().patterns())
  const view = vault().view()
  if (ui && !ui.isDestroyed()) ui.send('keys:changed', view)
  return view
}

// At start: no copies of file keys are left from before, and what's masked is set.
export function initKeyVault(): void {
  cleanupKeyFiles()
  try {
    setRedactionSecrets(vault().patterns())
  } catch {
    // A vault that can't be opened masks nothing (and stores nothing).
  }
}

// The copies of file keys go when Evani.App quits.
export function cleanupKeyFiles(projectId?: string, keyId?: string): void {
  try {
    const id = /^[\w-]{1,100}$/
    if ((projectId && !id.test(projectId)) || (keyId && !id.test(keyId))) return
    const dir = projectId ? path.join(keyFilesRoot(), projectId, ...(keyId ? [keyId] : [])) : keyFilesRoot()
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    // In use or already gone; the next start tries again.
  }
}

// ---- For the rest of Evani.App ----

// The environment variables a project's keys give (text keys: the value; file keys:
// the path of a copy outside the project). Empty when it has none or the vault is locked.
export function projectKeyEnv(projectId: string): Record<string, string> {
  try {
    return vault().projectEnv(projectId, (key, bytes) => writeKeyFile(keyFilesRoot(), projectId, key, bytes))
  } catch {
    return {}
  }
}

// The line orchestrators and workers get: the variable names, never the values.
export function keyPromptNote(projectId: string): string {
  try {
    return keyPromptLine(vault().projectKeys(projectId))
  } catch {
    return ''
  }
}

// The variable names of the keys given to this project (Stage 6 T7's start packet): names only, never a value, and no
// file key copied (projectKeyEnv does that when a session really gets them). A locked vault: none.
export function projectKeyNames(projectId: string): string[] {
  try {
    return vault().projectKeys(projectId).map((k) => k.name)
  } catch {
    return []
  }
}

// ---- For agents' key_list / key_get (keyVaultAgent.ts; rules in keyVaultAgentCore.ts) ----

// The vault's keys for an agent of this project: names only, and whether the project has each one.
// A locked vault: none.
export function vaultKeysForAgents(projectId: string): VaultKeyInfo[] {
  const view = vault().view()
  return view.entries.map((e) => ({
    id: e.id,
    name: e.name,
    envVar: e.envVar,
    kind: e.kind,
    money: e.sensitivity === 'money',
    given: e.projects.includes(projectId)
  }))
}

// The owner's "Allow for this project" on a key card: the same grant Settings › Keys makes. The
// card itself is the per-project OK a money/admin key needs.
export function giveVaultKey(projectId: string, id: string): void {
  const project = findProject(String(projectId))
  vault().grant(project.id, String(id), true, true)
  refresh()
}

// A key given to this project, for key_get: a text key's value, or for a file key the path of a copy
// outside the project (the same copy its environment variable points to). Never logged.
export function vaultKeyValue(projectId: string, id: string): string {
  const entry = vault()
    .view()
    .entries.find((e) => e.id === String(id))
  if (!entry || !entry.projects.includes(projectId)) throw new Error('That key isn’t given to this project.')
  if (entry.kind === 'text') return vault().reveal(entry.id)
  const { key, bytes } = vault().fileBytes(entry.id)
  return `This key is a file. A copy is at: ${writeKeyFile(keyFilesRoot(), projectId, key, bytes)}`
}

// ---- For Evani.App's own sign-ins (the Live Stream tab's YouTube sign-in and stream key) ----
// Text keys found by their name. Their values stay in the main process (masked everywhere else);
// they are given to no project unless the owner ticks one in Settings › Keys.

function entryNamed(name: string) {
  return vault()
    .view()
    .entries.find((e) => e.kind === 'text' && e.name === name)
}

// The value, or null when there is none (or the vault can't be opened).
export function readVaultText(name: string): string | null {
  try {
    const e = entryNamed(name)
    return e ? vault().reveal(e.id) || null : null
  } catch {
    return null
  }
}

// The names of the saved text keys, never their values (the optional tabs' upgrade check looks for a
// tab's own sign-ins by name). A locked or unreadable vault: none.
export function vaultTextNames(): string[] {
  try {
    return vault()
      .view()
      .entries.filter((e) => e.kind === 'text')
      .map((e) => e.name)
  } catch {
    return []
  }
}

// Saved under this name (a new value replaces the old one).
export function writeVaultText(name: string, envVar: string, value: string, notes = ''): void {
  const e = entryNamed(name)
  if (e) vault().edit(e.id, { value, ...(notes ? { notes } : {}) })
  else vault().addText({ name, envVar, notes, sensitivity: 'normal', value })
  refresh()
}

export function removeVaultText(name: string): void {
  try {
    const e = entryNamed(name)
    if (!e) return
    for (const projectId of vault().remove(e.id)) cleanupKeyFiles(projectId, e.id)
    refresh()
  } catch {
    // A locked vault holds nothing to remove.
  }
}

// A project left Evani.App: it gets no keys any more.
export function forgetProjectKeys(projectId: string): void {
  try {
    vault().forgetProject(projectId)
  } catch {
    // Locked vault: nothing to forget.
  }
  cleanupKeyFiles(projectId)
  if (instance) refresh()
}

// ---- Imports waiting for you to tick and confirm ----

interface Scan {
  folder: string
  movable: boolean // a whole folder you picked to import (never a single file's folder)
  rows: KeyImportRow[]
  sources: Map<string, ImportSource>
  at: number
}
const scans = new Map<string, Scan>()

function keepScan(folder: string, rows: KeyImportRow[], sources: Map<string, ImportSource>, wholeFolder: boolean): KeyImportScan {
  for (const [id, s] of scans) if (Date.now() - s.at > 60 * 60_000) scans.delete(id)
  while (scans.size >= 5) scans.delete(scans.keys().next().value!)
  const scanId = randomUUID()
  const movable = wholeFolder && insideVibeArea(folder) && !holdsProjects(folder)
  scans.set(scanId, { folder, movable, rows, sources, at: Date.now() })
  return { scanId, folder, insideVibeArea: movable, exposed: insideVibeArea(folder), rows }
}

// Inside the projects folder or a project: any agent in any project could read it.
function insideVibeArea(folder: string): boolean {
  const s = getState()
  return isInsideFolder(s.settings.projectsRoot, folder) || s.projects.some((p) => isInsideFolder(p.path, folder))
}

// The projects folder itself, a project, or a folder with a project in it: never moved.
function holdsProjects(folder: string): boolean {
  const s = getState()
  return isInsideFolder(folder, s.settings.projectsRoot) || s.projects.some((p) => isInsideFolder(folder, p.path)) || fs.existsSync(path.join(folder, '.git'))
}

// Where "Import from folder…" opens: a keys folder in the projects folder if there is one.
function suggestedFolder(): string {
  const root = getState().settings.projectsRoot
  try {
    const projects = new Set(getState().projects.map((p) => path.resolve(p.path).toLowerCase()))
    const found = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /\b(api ?keys?|keys|secrets|credentials)\b/i.test(e.name) && !projects.has(path.resolve(root, e.name).toLowerCase()))
      .map((e) => path.join(root, e.name))
    return found[0] ?? root
  } catch {
    return app.getPath('documents')
  }
}

const window = () => (ui && !ui.isDestroyed() ? BrowserWindow.fromWebContents(ui) : null)

async function pick(options: OpenDialogOptions): Promise<string | null> {
  if (headless) throw new Error('Not available in a test instance.')
  const w = window()
  const result = w ? await dialog.showOpenDialog(w, options) : await dialog.showOpenDialog(options)
  return result.canceled || !result.filePaths[0] ? null : result.filePaths[0]
}

async function importFolder(): Promise<KeyImportScan | null> {
  const folder = await pick({ title: 'Import keys from a folder', defaultPath: suggestedFolder(), properties: ['openDirectory'] })
  if (!folder) return null
  const { rows, sources } = scanImportFolder(folder, randomUUID, vault().envVarsInUse())
  return keepScan(folder, rows, sources, true)
}

async function pickFile(): Promise<KeyImportScan | null> {
  const file = await pick({ title: 'Add a key file', defaultPath: suggestedFolder(), properties: ['openFile'] })
  if (!file) return null
  const rel = path.basename(file)
  let buf: Buffer
  try {
    buf = fs.readFileSync(file)
  } catch (e) {
    throw new Error(`Couldn’t read ${rel}: ${(e as Error).message}`)
  }
  const used = vault().envVarsInUse()
  const rows: KeyImportRow[] = []
  const sources = new Map<string, ImportSource>()
  for (const r of classifyImportFile(rel, buf)) {
    const rowId = randomUUID()
    const envVar = r.skip ? '' : uniqueEnvVar(r.envVar, used)
    if (envVar) used.add(envVar.toUpperCase())
    rows.push({ ...r, rowId, envVar })
    if (!r.skip) sources.set(rowId, { file, rel, ...(r.part ? { part: r.part } : {}) })
  }
  return keepScan(path.dirname(file), rows, sources, false)
}

function importChosen(scanId: string, choices: KeyImportChoice[]): KeyImportResult {
  const scan = scans.get(String(scanId))
  if (!scan) throw new Error('That import has expired. Pick the folder again.')
  if (!Array.isArray(choices)) throw new Error('Nothing chosen.')
  let imported = 0
  const skipped: string[] = []
  for (const c of choices) {
    if (!c?.include) continue
    const row = scan.rows.find((r) => r.rowId === c.rowId)
    const source = scan.sources.get(String(c.rowId))
    if (!row || !source) continue
    const label = row.part ? `${row.file} › ${row.part}` : row.file
    try {
      const kind = row.switchable && (c.kind === 'text' || c.kind === 'file') ? c.kind : row.kind
      const got = importValue(source, kind)
      const meta = { name: c.name, envVar: c.envVar, notes: c.notes, sensitivity: c.sensitivity }
      if ('text' in got) {
        const already = vault().holds(got.text)
        if (already) {
          skipped.push(`${label}: already in the vault as “${already}”.`)
          continue
        }
        vault().addText({ ...meta, value: got.text })
      } else {
        const already = vault().holds(got.bytes)
        if (already) {
          skipped.push(`${label}: already in the vault as “${already}”.`)
          continue
        }
        vault().addFile({ ...meta, fileName: path.basename(source.file), bytes: got.bytes })
      }
      imported++
    } catch (e) {
      skipped.push(`${label}: ${(e as Error).message}`)
    }
  }
  return { view: refresh(), imported, skipped }
}

// Move the folder an import came from out of VibeArea (to a place you pick).
async function moveImported(scanId: string, confirmed: boolean): Promise<string | null> {
  if (confirmed !== true) throw new Error('Moving the folder needs your OK first.')
  const scan = scans.get(String(scanId))
  if (!scan) throw new Error('That import has expired, so Evani.App no longer knows which folder to move.')
  if (!scan.movable || holdsProjects(scan.folder)) throw new Error('Only a folder you imported keys from, outside any project, can be moved from here.')
  if (!fs.existsSync(scan.folder)) throw new Error('That folder isn’t there any more.')
  const dest = await pick({
    title: 'Move the keys folder to… (outside VibeArea)',
    defaultPath: app.getPath('documents'),
    buttonLabel: 'Move here',
    properties: ['openDirectory', 'createDirectory']
  })
  if (!dest) return null
  if (insideVibeArea(dest)) throw new Error('That place is inside VibeArea (or a project), where agents can read it. Pick a folder outside it.')
  const target = moveFolder(scan.folder, dest)
  scans.delete(String(scanId))
  return target
}

// ---- .env files ----

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

// Whether git already keeps .env (then keys written there could be committed).
function envTracked(folder: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('git', ['-C', folder, 'ls-files', '--error-unmatch', '--', '.env'], { windowsHide: true, timeout: 15_000 }, (error) => resolve(!error))
  })
}

async function envPlan(projectId: string): Promise<EnvFilePlan> {
  const project = findProject(String(projectId))
  const { vars, skippedFiles } = vault().projectTextKeys(project.id)
  const file = path.join(project.path, '.env')
  return {
    file,
    names: vars.map(([name]) => name),
    skippedFiles,
    envExists: fs.existsSync(file),
    gitignoreCovers: gitignoreCoversEnv(readText(path.join(project.path, '.gitignore'))),
    tracked: await envTracked(project.path)
  }
}

async function writeEnv(projectId: string, addToGitignore: boolean): Promise<EnvFileResult> {
  const project = findProject(String(projectId))
  const plan = await envPlan(project.id)
  if (plan.tracked) throw new Error('.env is already saved in git, so keys written there could be committed. Take it out of git first (git rm --cached .env), then try again.')
  if (!plan.names.length) throw new Error('This project has no text keys to write. Tick some keys for it first.')
  let gitignoreAdded = false
  if (!plan.gitignoreCovers) {
    if (addToGitignore !== true) throw new Error('.env has to be in the project’s .gitignore first, so git never saves the keys.')
    const gi = path.join(project.path, '.gitignore')
    const next = withEnvInGitignore(readText(gi))
    if (!gitignoreCoversEnv(next)) throw new Error('Couldn’t make .gitignore keep .env out of git. Check the file, then try again.')
    fs.writeFileSync(gi, next)
    gitignoreAdded = true
  }
  const { vars, skippedFiles } = vault().projectTextKeys(project.id)
  const merged = mergeEnvFile(readText(plan.file), vars)
  const tmp = `${plan.file}.vibedeck-tmp`
  fs.writeFileSync(tmp, merged)
  fs.renameSync(tmp, plan.file)
  return { file: plan.file, written: vars.map(([name]) => name), skippedFiles, gitignoreAdded }
}

// ---- Copy ----

let clearTimer: NodeJS.Timeout | null = null
async function copy(id: string): Promise<void> {
  const value = vault().reveal(String(id))
  await clipboard.writeText(value)
  if (clearTimer) clearTimeout(clearTimer)
  // A minute later, the clipboard is cleared if it still holds the key.
  clearTimer = setTimeout(async () => {
    clearTimer = null
    try {
      if ((await clipboard.readText()) === value) clipboard.clear()
    } catch {
      // Clipboard busy.
    }
  }, 60_000)
}

// ---- The window's requests ----
// Answered for Evani.App's own window only: never a web page in the Browser or X
// tab, or an App Studio pane, even if one found a way to call them.

function handle(channel: string, fn: (...args: any[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!ui || ui.isDestroyed() || event.sender.id !== ui.id || untrustedSenders.has(event.sender)) throw new Error('Not allowed.')
    return fn(...args)
  })
  registeredChannels.add(channel) // checked by the updater's smoke test
}

export function registerKeyVault(): void {
  handle('keys:list', () => vault().view())
  handle('keys:add', (input: KeyInput) => {
    vault().addText(input ?? ({} as KeyInput))
    return refresh()
  })
  handle('keys:edit', (id: string, changes: Partial<KeyInput>) => {
    vault().edit(String(id), changes ?? {})
    return refresh()
  })
  handle('keys:remove', (id: string) => {
    for (const projectId of vault().remove(String(id))) cleanupKeyFiles(projectId, String(id))
    return refresh()
  })
  handle('keys:reveal', (id: string) => vault().reveal(String(id)))
  handle('keys:copy', (id: string) => copy(String(id)))
  handle('keys:grant', (projectId: string, id: string, on: boolean, confirmMoney?: boolean) => {
    const project = findProject(String(projectId))
    vault().grant(project.id, String(id), !!on, confirmMoney === true)
    if (!on) cleanupKeyFiles(project.id, String(id))
    return refresh()
  })
  handle('keys:pickFile', () => pickFile())
  handle('keys:importFolder', () => importFolder())
  handle('keys:import', (scanId: string, choices: KeyImportChoice[]) => importChosen(scanId, choices))
  handle('keys:moveFolder', (scanId: string, confirmed: boolean) => moveImported(scanId, confirmed))
  handle('keys:envPlan', (projectId: string) => envPlan(projectId))
  handle('keys:writeEnv', (projectId: string, addToGitignore: boolean) => writeEnv(projectId, addToGitignore === true))
}

