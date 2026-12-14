// Two more ways into the compulsory install gate (customTabSharingCore.ts stage: static checks, two
// AI passes, then only the user's confirm in Settings › Tabs installs):
//
//   evani://tab/<id>?version=<v>   the gallery's Install link (src/shared/evaniLink.ts parses it with
//                                  parseTabInstallLink; main/evaniLink.ts hands it here). The app
//                                  downloads that listed version from the configured Evani server
//                                  (downloadGalleryTab: size cap, the listed sha256, redirects only
//                                  where checkTransferUrl allows) and stages it as a gallery import.
//                                  Link data never reaches openExternal or a shell.
//   custom_tab_install             the agents' tool: a gallery { id, version } or a ZIP inside the
//                                  project. It only stages the package and starts the check, and
//                                  answers that the user must confirm in Settings › Tabs. It has
//                                  no confirm, install or approve path of any kind.
//
// Both reuse a check already running for the same package. Neither is the user's click, so each counts
// towards the gate's hourly limit (customTabSharingCore MAX_AUTO_CHECKS_PER_HOUR); over it the package
// waits in quarantine for the user's own click. With MAX_RUNNING_CHECKS checks already running (each is
// two AI passes on the user's own account) the tool refuses, and a link's package waits for the click.
// Electron-free.
import crypto from 'node:crypto'
import path from 'node:path'
import type { TabImportView } from '../shared/customTabSharing'
import { BLOCKED_WORDS } from '../shared/customTabSharing'
import { TAB_ID_RE, TAB_VERSION_RE } from '../shared/tabGallery'
import type { StageFrom, StageHow } from './customTabSharingCore'

export const MAX_RUNNING_CHECKS = 3
const OPEN_STATES = ['reviewing', 'awaiting-confirm', 'warn']

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

export interface InstallDeps {
  // The quarantine (customTabSharingCore.ts createTabSharing): only stage and list are used here.
  stage(zip: Buffer, projectId: string, from: StageFrom, how?: StageHow): TabImportView
  list(): TabImportView[]
  // One listed gallery version, verified (tabInstallGateCore.ts downloadGalleryTab, wired to the server).
  download(id: string, version: string, signal?: AbortSignal): Promise<{ zip: Buffer; sha256: string }>
  // A project's folder (null: no such project), and a plain-file read (customTabSharingCore readPlainFile).
  projectPath(projectId: string): string | null
  readFile(file: string, max: number): Buffer
  maxZipBytes: number
}

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex')
const plain = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 400)

// A check already open for exactly this package, or a refusal when too many are running (a link: 'full',
// so its package waits for the user's click instead).
function existingOrRoom(d: InstallDeps, hash: string, link = false): TabImportView | 'full' | null {
  const list = d.list()
  const same = list.find((v) => v.mode === 'ai' && v.hash === hash && OPEN_STATES.includes(v.state))
  if (same) return same
  if (list.filter((v) => v.mode === 'ai' && v.state === 'reviewing').length >= MAX_RUNNING_CHECKS) {
    if (link) return 'full'
    throw new Error(`${MAX_RUNNING_CHECKS} tab checks are already running. Wait for them to finish in Settings › Tabs, then try again. Nothing was added.`)
  }
  return null
}

// A gallery version into quarantine (the link and the tool). Returns the import (its check running).
export async function stageGalleryTab(d: InstallDeps, link: { id: string; version: string }, projectId: string, signal?: AbortSignal, opts: { link?: boolean } = {}): Promise<TabImportView> {
  if (!TAB_ID_RE.test(link.id) || !TAB_VERSION_RE.test(link.version)) throw new Error('That isn’t a gallery tab and version.')
  const open = d.list().find((v) => v.mode === 'ai' && v.source === 'gallery' && v.galleryId === link.id && v.version === link.version && OPEN_STATES.includes(v.state))
  if (open) return open
  const { zip, sha256 } = await d.download(link.id, link.version, signal)
  if (sha(zip) !== sha256) throw new Error('The downloaded tab doesn’t match the fingerprint the gallery lists. Nothing was installed.')
  const open2 = existingOrRoom(d, sha256, opts.link === true)
  if (open2 && open2 !== 'full') return open2
  const from: StageFrom = { source: 'gallery', galleryId: link.id, version: link.version }
  return d.stage(zip, projectId, from, { auto: true, ...(open2 === 'full' ? { hold: `${MAX_RUNNING_CHECKS} tab checks were already running.` } : {}) })
}

// A ZIP inside the project, by its project-relative path: never outside the project, never a link.
export function stageProjectZip(d: InstallDeps, projectId: string, rel: unknown): TabImportView {
  const root = d.projectPath(projectId)
  if (!root) throw new Error('This project isn’t available.')
  if (typeof rel !== 'string' || !rel.trim() || rel.length > 400 || rel.includes('\0')) throw new Error('Give the ZIP’s path inside the project, for example tabs/notes.zip.')
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || /^[\\/]/.test(rel)) throw new Error('Give the ZIP’s path relative to the project folder, not a full path.')
  if (!/\.zip$/i.test(rel)) throw new Error('Choose a .zip file.')
  const base = path.resolve(root)
  const file = path.resolve(base, rel)
  const inside = path.relative(base, file)
  if (!inside || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) throw new Error('The ZIP must be inside the project folder.')
  const zip = d.readFile(file, d.maxZipBytes)
  const open = existingOrRoom(d, sha(zip))
  return open && open !== 'full' ? open : d.stage(zip, projectId, { source: 'import' }, { auto: true })
}

// What the agent is told: what was started, and that only the user can install it.
export function installAnswer(v: TabImportView): string {
  const head = `"${v.name}" (tab id ${v.tabId ?? '?'}${v.version ? `, version ${v.version}` : ''}), import ${v.id}: `
  if (v.state === 'blocked') return `${head}blocked. ${BLOCKED_WORDS} ${v.message}`.trim()
  if (v.state === 'failed') return `${head}the check couldn’t start: ${v.message}`
  const now = v.state === 'reviewing' ? 'the compulsory security check is running (pattern checks, then two AI reviews on the user’s own AI account)' : `the check has finished (${v.state})`
  return `${head}${now}. It is NOT installed. The user must read the report and confirm in Settings › Tabs; you can’t confirm, install or approve it. Tell the user to open Settings › Tabs.`
}

// The custom_tab_install tool: exactly one of a gallery { id, version } or a project ZIP `path`.
export function createTabInstallTool(d: InstallDeps) {
  return async (projectId: string, raw: unknown, signal?: AbortSignal): Promise<ToolResult> => {
    try {
      const a = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
      const gallery = a.id !== undefined || a.version !== undefined
      if (gallery === (a.path !== undefined)) throw new Error('Give either a gallery tab (id and version) or a ZIP path inside the project, not both.')
      const v = gallery
        ? await stageGalleryTab(d, { id: String(a.id ?? ''), version: String(a.version ?? '') }, projectId, signal)
        : stageProjectZip(d, projectId, a.path)
      return { content: [{ type: 'text', text: installAnswer(v) }], ...(v.state === 'blocked' || v.state === 'failed' ? { isError: true } : {}) }
    } catch (e) {
      return { content: [{ type: 'text', text: `Nothing was installed: ${plain(e)}` }], isError: true }
    }
  }
}
