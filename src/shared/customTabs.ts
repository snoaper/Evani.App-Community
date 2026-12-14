// Custom tabs: pages people make themselves (or ask the AI to make), shown in the
// project tab bar next to the built-in ones. Docs: docs/custom-tabs.md.
//
//   Where      %APPDATA%\Evani.App\custom-tabs\<id>\ (the user's data folder; updates
//              never write there). tab.json is the manifest, data\ is the tab's own storage.
//   How        Each tab runs in a sandboxed frame on its own origin with a strict policy
//              (src/main/customTabsCore.ts) and talks to Evani.App only by postMessage
//              JSON-RPC (bridge API v1, below). Every call is checked in the main process
//              against the manifest, the user's one-time approval and the project's
//              hidden tabs, and logged.
//   Limits     A tab can use a short list of Evani tools (TAB_CALLABLE_TOOLS) and nothing
//              else: no call registers, replaces or patches a built-in tab or module, and a
//              tab can never approve its own permissions (only the user's click can).
//
// Ideas from MCP Apps (Apache-2.0: a sandboxed page that talks MCP-style JSON-RPC over
// postMessage), Figma's plugin manifest, and Obsidian / VS Code (a manifest in a user
// folder, an API version check, and "flag, don't crash"). No code copied.
// Pure: no Electron, no Node. tests/customTabs.test.mjs.

import { EVANI_AI_TABS, PROJECT_TABS, type TabEntry } from './projectTabs'
import { BUILTIN_TAB_IDS, COMMONS_METHODS } from './commons'
import { EMESH_TAB_ID } from './emeshService'
import { SCENE_PICTURES_PER_MESSAGE, STYLE_PICTURES_MAX, scenePictureRequestChars } from './scenePictureLimits'
import { readActions, type CustomTabAction, type CustomTabRead } from './customTabActions'
import { TAB_IMPORT_FULL_TOOL, TAB_INSTALL_FULL_TOOL } from './customTabSharing'
import { DEFAULT_AGENT_BUDGET, DEFAULT_IMAGE_BUDGET, FILE_COPY_MAX_BYTES, FILE_READ_MAX_BYTES, FILE_TEXT_MAX_BYTES, readAbilities, type TabAbilities } from './tabAbilities'

export const CUSTOM_TAB_API_VERSION = 1
// The bridge majors this Evani.App serves. A tab asking for another one shows "needs update".
export const SUPPORTED_API_MAJORS: readonly number[] = [1]
export const CUSTOM_TAB_KEY_PREFIX = 'custom:'
export const CUSTOM_TABS_DIR = 'custom-tabs'
export const MANIFEST_FILE = 'tab.json'
export const DATA_DIR = 'data'
export const CUSTOM_TABS_STATE_FILE = 'custom-tabs-state.json'

// Size limits: the tab's own files (data\ not counted), and its storage.
export const MAX_TAB_FILE_BYTES = 2 * 1024 * 1024
export const MAX_TAB_BYTES = 10 * 1024 * 1024
export const MAX_TAB_FILES = 300
export const MAX_STORAGE_BYTES = 5 * 1024 * 1024
export const MAX_STORAGE_VALUE_BYTES = 256 * 1024
export const MAX_STORAGE_KEYS = 500

export const CUSTOM_TAB_ID_RE = /^[a-z][a-z0-9-]{1,39}$/

// Ids no custom tab may take: every built-in tab, and names that would look like Evani.App's own.
export const RESERVED_TAB_IDS: ReadonlySet<string> = new Set<string>([
  ...PROJECT_TABS.map((t) => t.id),
  ...EVANI_AI_TABS.map((t) => t.id),
  'every',
  'custom',
  'evani',
  'evani-app',
  'evani-dev',
  'evaniapp',
  'vibedeck',
  'settings',
  'assistant',
  'tess',
  'system',
  'builtin',
  'built-in',
  ...BUILTIN_TAB_IDS, // Evani.App's built-in tabs (src/shared/commons.ts): only the app ships them
  'core',
  'admin',
  'app',
  'home',
  'data',
  'update',
  'updates'
])

export const customTabKey = (id: string): string => `${CUSTOM_TAB_KEY_PREFIX}${id}`
export const isCustomTabKey = (key: unknown): key is string => typeof key === 'string' && key.startsWith(CUSTOM_TAB_KEY_PREFIX)
export const customTabIdOf = (key: string): string | null => (isCustomTabKey(key) ? key.slice(CUSTOM_TAB_KEY_PREFIX.length) : null)

// A core tab: one of Evani.App's own tabs that runs on the custom tab bridge (Evani.commons: src/shared/commons.ts
// BUILTIN_TAB_IDS, shipped in resources/builtin-tabs). It keeps its custom:<id> key, so every project's tab choices,
// workspaces, per-project boards and send history stay exactly where they are, but it is shown as part of
// Evani.App: no "Custom tab" badge, not listed under Your custom tabs, no install, change, share or remove, and it
// never raises the "Check your custom tabs" notice. Owner's words, relayed 2026-11-12: "Evani.commons is no longer
// a custom tab it is a CORE PART OF Evani."
export const isCoreTabId = (id: unknown): boolean => typeof id === 'string' && BUILTIN_TAB_IDS.includes(id)
export const isCoreTabKey = (key: unknown): boolean => isCustomTabKey(key) && isCoreTabId(customTabIdOf(key))
export const isCoreTabView = (v: { id?: string; key?: string; via?: string } | null | undefined): boolean =>
  !!v && (v.via === 'builtin' || isCoreTabKey(v.key) || (v.key === undefined && isCoreTabId(v.id)))

// ---- The Evani tools a tab may ask for (plain words for the approval card) ----
// Only ones that read, or change the project's own to-do list. Nothing that sends,
// posts, publishes, deletes, signs in, reads keys, asks for a tab or touches another
// custom tab. Adding one later is an addition within API major 1.
export const TAB_CALLABLE_TOOLS: Readonly<Record<string, string>> = {
  evani_center_metrics: 'read private Evani distribution and subscription totals, and the installs list with account emails (owner source project only)',
  launch_pad: 'start Evani publishing jobs and follow how they go (owner source project only)',
  next_steps_list: 'read this project’s Next steps',
  next_steps_update: 'change this project’s Next steps (add, tick off, reorder)',
  project_goal: 'read this project’s goal',
  resource_check: 'see how busy this computer is',
  evani_status: 'see whether you are signed in to the Evani library',
  evani_search: 'search the Evani library',
  evani_list_assets: 'list assets in the Evani library',
  evani_my_items: 'list your own items in the Evani library',
  evani_dev_tab_status: 'see the Evani.dev tab’s status',
  list_devices: 'see the test phones and tablets',
  mail_list: 'read the list of emails in this project’s inboxes',
  mail_read: 'read emails in this project’s inboxes',
  mail_search: 'search this project’s email',
  x_status: 'see whether this project’s X account is signed in',
  x_read_feed: 'read this project’s X feed',
  x_read_mentions: 'read this project’s X mentions',
  x_read_my_posts: 'read this project’s own X posts',
  x_read_profile: 'read X profiles',
  x_search: 'search X'
}

export const toolWords = (name: string): string => TAB_CALLABLE_TOOLS[name] ?? name
export const fullToolName = (name: string): string => `mcp__vibedeck__${name}`

// ---- The manifest (tab.json) ----

export interface CustomTabPermissions {
  tools: string[] // names from TAB_CALLABLE_TOOLS
  network: string[] // https host names, e.g. "api.example.com"
}

export interface CustomTabManifest {
  id: string
  name: string
  version: string
  apiVersion: number // the bridge major it was written for
  entry: string // its page, e.g. "index.html"
  description?: string
  icon?: string // a picture in its folder, e.g. "icon.svg"
  permissions: CustomTabPermissions
  // What it offers agents and its own page (src/shared/customTabActions.ts). Optional: older tabs have neither.
  actions?: CustomTabAction[]
  reads?: CustomTabRead[]
  // What it may do beyond its tools (src/shared/tabAbilities.ts): start helpers. Optional: older tabs have none.
  abilities?: TabAbilities
}

export type ManifestCheck = { ok: true; manifest: CustomTabManifest } | { ok: false; errors: string[] }

// A plain path inside the tab's folder (forward slashes): no "..", no drive or root, no
// backslashes, no names Windows treats specially, nothing hidden. Null when fine, else why.
export function tabPathProblem(rel: unknown): string | null {
  if (typeof rel !== 'string' || !rel.trim()) return 'a file needs a path, e.g. "index.html"'
  if (rel.length > 200) return `"${rel.slice(0, 40)}…" is too long a path`
  if (rel.includes('\\')) return `"${rel}" uses a backslash; use forward slashes`
  if (rel.startsWith('/') || /^[a-z]:/i.test(rel)) return `"${rel}" must be a path inside the tab's folder, not a full path`
  for (const part of rel.split('/')) {
    if (!part || part === '.' || part === '..') return `"${rel}" leaves the tab's folder or has an empty part`
    // eslint-disable-next-line no-control-regex
    if (/[:*?"<>|\x00-\x1f]/.test(part)) return `"${rel}" has a character a file name can't have`
    if (/[. ]$/.test(part)) return `"${rel}" has a part ending in a dot or space`
    if (part.startsWith('.')) return `"${rel}" is a hidden file; tabs can't have those`
    if (/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$/i.test(part)) return `"${rel}" uses a name Windows keeps for itself`
  }
  return null
}

const isDataPath = (rel: string) => rel.toLowerCase() === DATA_DIR || rel.toLowerCase().startsWith(`${DATA_DIR}/`)
const isManifestPath = (rel: string) => rel.toLowerCase() === MANIFEST_FILE

// A file the tools may write: a plain path, not in data\ (the tab's storage) and not tab.json.
export function writablePathProblem(rel: unknown): string | null {
  const p = tabPathProblem(rel)
  if (p) return p
  const r = rel as string
  if (isDataPath(r)) return `"${r}" is in data/, the tab's own storage: only the tab itself writes there (evani.storage)`
  if (isManifestPath(r)) return 'tab.json is the manifest: pass it as manifest, not as a file'
  return null
}

const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/

// A network domain a tab may list: a plain https host name ("api.example.com").
export function networkProblem(host: unknown): string | null {
  if (typeof host !== 'string' || !host) return 'a network entry must be a host name like "api.example.com"'
  const h = host.trim().toLowerCase()
  if (h !== host) return `"${host}" must be lower case with no spaces`
  if (/^[a-z][a-z0-9+.-]*:/.test(h) || h.includes('/')) return `"${host}" must be just the host name (https is assumed), e.g. "api.example.com"`
  if (h.includes('*')) return `"${host}": wildcards aren't allowed; list each host`
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':') || h.includes('[')) return `"${host}": addresses by number aren't allowed; use a host name`
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return `"${host}": this computer and local network names aren't allowed`
  if (!HOST_RE.test(h)) return `"${host}" isn't a valid host name`
  return null
}

const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null)

// Check a manifest (the parsed tab.json). A built-in tab's id or name is refused.
export function validateManifest(raw: unknown, opts: { builtin?: boolean } = {}): ManifestCheck {
  const errors: string[] = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: ['tab.json must be a JSON object'] }
  const m = raw as Record<string, unknown>
  const id = typeof m.id === 'string' ? m.id : ''
  if (!CUSTOM_TAB_ID_RE.test(id)) errors.push('id must be 2-40 characters: lower-case letters, digits and dashes, starting with a letter (e.g. "my-notes")')
  else if (RESERVED_TAB_IDS.has(id) && !(opts.builtin && BUILTIN_TAB_IDS.includes(id))) errors.push(`id "${id}" is taken by Evani.App itself; pick another`)
  const name = str(m.name, 40)
  if (!name) errors.push('name is needed: what the tab is called on the tab bar (up to 40 characters)')
  else if ([...PROJECT_TABS, ...EVANI_AI_TABS].some((t) => t.label.toLowerCase() === name.toLowerCase()) || ['every project', 'threads', 'mail'].includes(name.toLowerCase()))
    errors.push(`name "${name}" is a built-in tab's name; pick another`)
  const version = str(m.version, 40)
  if (!version) errors.push('version is needed, e.g. "1.0.0"')
  const api = m.apiVersion
  if (typeof api !== 'number' || !Number.isInteger(api) || api < 1 || api > 1000) errors.push(`apiVersion must be a whole number (the bridge API major), e.g. ${CUSTOM_TAB_API_VERSION}`)
  const entry = typeof m.entry === 'string' ? m.entry : ''
  const entryProblem = tabPathProblem(entry)
  if (entryProblem) errors.push(`entry: ${entryProblem}`)
  else if (!/\.html?$/i.test(entry)) errors.push('entry must be an .html page, e.g. "index.html"')
  else if (isDataPath(entry)) errors.push('entry can’t be in data/')
  if (m.description !== undefined && !str(m.description, 300)) errors.push('description must be text, up to 300 characters')
  if (m.icon !== undefined) {
    const p = typeof m.icon === 'string' ? tabPathProblem(m.icon) : 'icon must be a path'
    if (p) errors.push(`icon: ${p}`)
    else if (!/\.(svg|png|webp|ico)$/i.test(m.icon as string)) errors.push('icon must be an .svg, .png, .webp or .ico in the tab’s folder')
  }
  const perms = m.permissions === undefined ? {} : m.permissions
  const tools: string[] = []
  const network: string[] = []
  if (!perms || typeof perms !== 'object' || Array.isArray(perms)) errors.push('permissions must be an object: { "tools": [...], "network": [...] }')
  else {
    const p = perms as Record<string, unknown>
    for (const k of Object.keys(p)) if (k !== 'tools' && k !== 'network') errors.push(`permissions.${k} isn't known; only tools and network`)
    if (p.tools !== undefined && !Array.isArray(p.tools)) errors.push('permissions.tools must be a list of tool names')
    for (const t of Array.isArray(p.tools) ? p.tools : []) {
      const name = typeof t === 'string' ? t.replace(/^mcp__vibedeck__/, '') : ''
      if (!name || !Object.prototype.hasOwnProperty.call(TAB_CALLABLE_TOOLS, name)) errors.push(`permissions.tools: "${String(t)}" isn't a tool tabs can use (see custom_tab_guide)`)
      else if (!tools.includes(name)) tools.push(name)
    }
    if (p.network !== undefined && !Array.isArray(p.network)) errors.push('permissions.network must be a list of host names')
    for (const h of Array.isArray(p.network) ? p.network : []) {
      const why = networkProblem(h)
      if (why) errors.push(`permissions.network: ${why}`)
      else if (!network.includes(h as string)) network.push(h as string)
    }
    if (network.length > 20) errors.push('permissions.network: up to 20 hosts')
  }
  const offered = readActions(m, errors)
  const abilities = readAbilities(m, errors)
  // E.Mesh's Start, Stop and Install (TOOL-47): one service Evani.App ships for its own E.Mesh tab, never any other tab's.
  if (abilities?.service && !(opts.builtin && id === EMESH_TAB_ID)) errors.push('abilities.service is only for Evani.App’s own built-in E.Mesh tab')
  for (const k of Object.keys(m)) if (!['id', 'name', 'version', 'apiVersion', 'entry', 'description', 'icon', 'permissions', 'actions', 'reads', 'abilities'].includes(k)) errors.push(`"${k}" isn't a manifest field`)
  if (errors.length) return { ok: false, errors }
  return {
    ok: true,
    manifest: {
      id,
      name: name!,
      version: version!,
      apiVersion: api as number,
      entry,
      ...(m.description !== undefined ? { description: str(m.description, 300)! } : {}),
      ...(m.icon !== undefined ? { icon: m.icon as string } : {}),
      permissions: { tools, network },
      ...(offered.actions ? { actions: offered.actions } : {}),
      ...(offered.reads ? { reads: offered.reads } : {}),
      ...(abilities ? { abilities } : {})
    }
  }
}

export const apiSupported = (major: number): boolean => SUPPORTED_API_MAJORS.includes(major)

// What the user approves, as one comparable string: a change to it asks again.
export function permissionsKey(p: CustomTabPermissions): string {
  const tools = [...new Set(p.tools)].sort()
  const network = [...new Set(p.network)].sort()
  return JSON.stringify({ tools, network })
}

export const needsApproval = (p: CustomTabPermissions): boolean => p.tools.length > 0 || p.network.length > 0

// ---- A tab as the app shows it ----

export type CustomTabState = 'ready' | 'needs-update' | 'needs-check' | 'broken'

export interface CustomTabView {
  id: string // the folder name (= manifest id when valid)
  key: string // custom:<id>, its id in the tab registry
  name: string
  version?: string
  apiVersion?: number
  description?: string
  state: CustomTabState
  reason?: string // plain words, when not ready
  approval: 'approved' | 'needed' | 'none'
  approvalKey?: string // what the approval card shows (permissionsKey); Allow sends it back
  filesKey?: string // a short fingerprint of the tab's files now: when it changes, the open page and the background copy reload (src/shared/tabKeepAlive.ts)
  asks: { tools: { name: string; words: string }[]; network: string[] }
  // Agents' use of its actions and reads (src/shared/customTabActions.ts), only when it offers agents
  // any: 'approved' once the user allowed this exact tab and list; else 'needed'.
  agents?: 'approved' | 'off'
  agentsKey?: string // what "Agents can use this tab: Allow" allows (agentsKeyOf); a tab that changed since asks again
  // Where it came from, as Evani.App recorded it when the tab was written (customTabsCore.ts TabSource).
  via?: 'authored' | 'import' | 'gallery' | 'recheck' | 'builtin' // builtin: shipped with Evani.App (resources/builtin-tabs)
  galleryId?: string
}

// The plain line for each state (the page, the notice and custom_tab_list).
export const STATE_WORDS: Record<CustomTabState, string> = {
  ready: 'Ready',
  'needs-update': 'Needs update',
  'needs-check': 'Needs checking',
  broken: 'Can’t load'
}

// The tabs to put on the bar: every tab with a valid manifest (a tab that needs checking or an
// update still gets its place, and shows why instead of loading). Broken ones are left off.
export function customTabEntries(views: readonly CustomTabView[]): TabEntry[] {
  return views.filter((v) => v.state !== 'broken').map((v) => ({ id: v.key, label: v.name, custom: true }))
}

// ---- The bridge (v1): JSON-RPC 2.0 over postMessage ----

export const BRIDGE_METHODS = [
  'evani/initialize',
  'evani/capabilities',
  'evani/env',
  'tools/list',
  'tools/call',
  'evani/storage/get',
  'evani/storage/set',
  'evani/storage/keys',
  // Abilities (src/shared/tabAbilities.ts ABILITY_METHODS): only what the manifest's `abilities` declares.
  'evani/abilities',
  'evani/notify',
  'evani/agents/start',
  'evani/agents/status',
  'evani/agents/list',
  'evani/agents/send',
  'evani/agents/stop',
  'evani/files/read',
  'evani/files/list',
  'evani/files/copy',
  'evani/images/generate',
  'evani/images/style',
  'evani/accounts/list',
  'evani/run/start',
  'evani/run/end',
  'evani/threads/open',
  // Copy and save for the tab's own page (src/main/tabCopySaveCore.ts): free, no card, from a click on it.
  'evani/clipboard/write',
  'evani/files/save',
  // The ready handshake (window.evani.loaded()): a built-in tab running a signed update says it loaded
  // (src/main/tabBundlesCore.ts, Bible REPO-19). Any other tab may call it; it changes nothing there.
  'evani/loaded'
] as const
export const LOADED_METHOD = 'evani/loaded'
// The bridge's own notice to the window that the tab's page has drawn its first content (its first-contentful-paint, or
// its load): a one-way message with no id, never a request, so the main process never sees it. The window takes the
// "Loading…" cover off and logs the open's time (CustomTabPage.tsx; src/shared/tabOpenTiming.ts).
export const PAINTED_METHOD = 'evani/painted'
export type BridgeMethod = (typeof BRIDGE_METHODS)[number]

export const RPC = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  notAllowed: -32001, // not in the manifest, or not a tool tabs can use
  notApproved: -32002, // the user hasn't allowed it (yet)
  hidden: -32003, // the tab (or the tool's own tab) is hidden in this project
  notLoadable: -32004, // the tab needs checking or an update
  rateLimited: -32005,
  toolFailed: -32006
} as const

export interface TabRequest {
  id: string | number
  method: string
  params: Record<string, unknown>
}

const MAX_REQUEST_CHARS = 512 * 1024
// A picture or file to copy or save (tabCopySaveCore.ts MAX_TRANSFER_CHARS: 24 MB as base64, and a little), or the
// owner's own reference picture for a new Evani.commons My item (commonsMine.ts: up to 20 MB).
const MAX_TRANSFER_REQUEST_CHARS = 33 * 1024 * 1024
const TRANSFER_METHODS: readonly string[] = ['evani/clipboard/write', 'evani/files/save', 'evani/commons/mine/add', 'evani/commons/mine/replace']
// Evani.commons "Build your own scene": the owner's message with up to 4 pictures, and a style of his own with up to 8,
// each up to 10 MB (scenePictureLimits.ts, the same numbers the scene desk checks each picture against). Their room here
// follows those numbers, so nothing the desk would take is turned away at this door for its size.
const SCENE_PICTURE_METHODS: Readonly<Record<string, number>> = {
  [COMMONS_METHODS.sceneChat]: scenePictureRequestChars(SCENE_PICTURES_PER_MESSAGE),
  [COMMONS_METHODS.styleAdd]: scenePictureRequestChars(STYLE_PICTURES_MAX)
}
// The most a request's params (as JSON) may be, by its method.
export function tabRequestCap(method: string): number {
  return SCENE_PICTURE_METHODS[method] ?? (TRANSFER_METHODS.includes(method) ? MAX_TRANSFER_REQUEST_CHARS : MAX_REQUEST_CHARS)
}

// Why a message from a tab's frame isn't taken, or null when it is: a JSON-RPC 2.0 request with an id, a method name
// and (optionally) object params, under its method's size cap.
function tabRequestFault(data: unknown): { size: number; cap: number } | 'shape' | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'shape'
  const m = data as Record<string, unknown>
  if (m.jsonrpc !== '2.0' || typeof m.method !== 'string' || m.method.length > 64) return 'shape'
  const id = m.id
  if (!((typeof id === 'string' && id.length <= 64) || (typeof id === 'number' && Number.isFinite(id)))) return 'shape'
  const params = m.params === undefined ? {} : m.params
  if (!params || typeof params !== 'object' || Array.isArray(params)) return 'shape'
  let size: number
  try {
    size = JSON.stringify(params).length
  } catch {
    return 'shape'
  }
  const cap = tabRequestCap(m.method)
  return size > cap ? { size, cap } : null
}

// A message from a tab's frame, checked before anything believes it (tabRequestFault). Null when it isn't taken.
export function readTabRequest(data: unknown): TabRequest | null {
  if (tabRequestFault(data) !== null) return null
  const m = data as Record<string, unknown>
  return { id: m.id as string | number, method: m.method as string, params: (m.params === undefined ? {} : m.params) as Record<string, unknown> }
}

// The words a tab (and the owner, where it shows them) hears when its message isn't taken: what is wrong, plainly. Too
// big says so and what to do; anything else is the tab's own mistake, not his.
export function tabRequestRefusal(data: unknown): string {
  const f = tabRequestFault(data)
  if (f && f !== 'shape') {
    // Characters of JSON, mostly base64: about 3/4 of a byte each.
    const mb = (n: number): string => {
      const bytes = (n * 3) / 4
      return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${Math.round(bytes / 1024 / 1024)} MB`
    }
    return `That’s too much to send in one go (about ${mb(f.size)}; up to about ${mb(f.cap)} fits). Send fewer or smaller pictures.`
  }
  return 'That isn’t a valid request.'
}

export interface TabResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: Record<string, unknown> }
}

export const rpcResult = (id: string | number | null, result: unknown): TabResponse => ({ jsonrpc: '2.0', id, result })
export const rpcError = (id: string | number | null, code: number, message: string, data?: Record<string, unknown>): TabResponse => ({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } })

export const STORAGE_KEY_RE = /^[A-Za-z0-9._-]{1,64}$/

// ---- What the AI and the user are told ----

export const CUSTOM_TAB_TOOL_NAMES = {
  guide: 'custom_tab_guide',
  create: 'custom_tab_create',
  list: 'custom_tab_list',
  check: 'custom_tab_check',
  update: 'custom_tab_update',
  remove: 'custom_tab_remove',
  // Agents using what a tab offers them (src/main/customTabActionsCore.ts)
  actions: 'custom_tab_actions',
  read: 'custom_tab_read',
  call: 'custom_tab_call'
} as const
export const CUSTOM_TAB_TOOL_FULL_NAMES = [...Object.values(CUSTOM_TAB_TOOL_NAMES).map(fullToolName), TAB_IMPORT_FULL_TOOL, TAB_INSTALL_FULL_TOOL]

// The agent rules' one line on using tabs' actions (orchestrator and workers, Claude and Codex).
import { CUSTOM_TAB_PROMPT_NOTE, CUSTOM_TAB_ACTIONS_PROMPT_NOTE } from './bible/tools' // words: the Evani Bible
export { CUSTOM_TAB_PROMPT_NOTE, CUSTOM_TAB_ACTIONS_PROMPT_NOTE }


export const NOTICE_WORDS = {
  title: 'Check your custom tabs',
  line: 'Evani.App was updated. Your custom tabs were left exactly as they were; open each one to check it still works.',
  ok: 'OK'
}

export const SAMPLE_MANIFEST: CustomTabManifest = {
  id: 'hello',
  name: 'Hello',
  version: '1.0.0',
  apiVersion: CUSTOM_TAB_API_VERSION,
  entry: 'index.html',
  description: 'A tiny example: shows the project name and its Next steps.',
  permissions: { tools: ['next_steps_list'], network: [] }
}

// The guide's actions and reads example (a notes tab).
export const SAMPLE_ACTIONS: { actions: CustomTabAction[]; reads: CustomTabRead[] } = {
  reads: [
    {
      name: 'notes',
      description: 'The saved notes, newest first.',
      agents: true,
      result: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, at: { type: 'string' } } } }
    }
  ],
  actions: [
    {
      name: 'add_note',
      description: 'Adds a note to the list.',
      kind: 'change',
      agents: true,
      undoable: true,
      input: { type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 500 } }, required: ['text'] }
    },
    { name: 'clear_notes', description: 'Deletes every note.', kind: 'change', agents: false }
  ]
}

// custom_tab_guide's answer: the short API guide and a manifest example for this version.
export function customTabGuide(): string {
  const tools = Object.entries(TAB_CALLABLE_TOOLS)
    .map(([n, w]) => `  ${n}: ${w}`)
    .join('\n')
  return [
    `Custom tabs, bridge API v${CUSTOM_TAB_API_VERSION} (supported majors: ${SUPPORTED_API_MAJORS.join(', ')})`,
    '',
    'A custom tab is a small web page shown as a tab in every project (the user can hide it per project).',
    'It lives in Evani.App’s data folder, custom-tabs/<id>/, which updates never touch. Create and change it only with custom_tab_create / custom_tab_update.',
    '',
    'Files',
    '  tab.json   the manifest (pass it as manifest; the tool writes it)',
    '  <entry>    the page, e.g. index.html, plus its .js, .css, pictures and fonts',
    '  data/      the tab’s own storage (evani.storage); the tools never write there',
    '  A file can come from the project instead of content: { "path": "img/ref.jpg", "source": "C:/…/project/.evani/refs/cone/best.jpg" } is copied byte for byte',
    '  (its type must match the path’s, up to 2 MB, and the source must be a plain file inside the project or a folder it may use; links out are refused).',
    '',
    'Manifest example:',
    JSON.stringify(SAMPLE_MANIFEST, null, 2),
    '',
    'Rules of the frame (it is sandboxed, on its own origin):',
    '  - Scripts only from the tab’s own files: <script src="app.js"></script>. No inline <script> code, no eval, no type="module", no CDN.',
    '  - Inline style="" and <style> are fine. Pictures and fonts from its own files, data: or blob:.',
    '  - No network, unless permissions.network lists the https host and the user allowed it. Never fetch the tab’s own files: put data in a .js file or use evani.storage.',
    '  - No cookies, localStorage, pop-ups, forms that post, camera or microphone. Use evani.storage to remember things.',
    '',
    'The bridge: window.evani (loaded before your scripts).',
    '  evani.api.version                      the bridge major (1)',
    '  await evani.ready                      resolves with { apiVersion, tab, capabilities } once connected',
    '  await evani.capabilities()             { methods, tools, network, storage } this tab may use now',
    '  await evani.callTool(name, args)       runs an allowed Evani tool: { content: [{type:"text", text}], isError? }',
    '  await evani.listTools()                the tools it may call, with plain words',
    '  await evani.env()                      { project: { name, folderName }, theme, shown, visible, apiVersion }',
    '  await evani.storage.get(key)           a JSON value saved before, or null',
    '  await evani.storage.set(key, value)    save a JSON value (null deletes); keys: letters, digits . _ -',
    '  await evani.storage.keys()             the saved keys',
    '  evani.on("visibility", fn)             fn({ visible }) when the tab is opened or left',
    '  evani.on("theme", fn)                  fn({ theme }) when Evani.App switches between "dark" and "light"',
    'Copy and Save (no declaration, no card, free; from a click on the tab: a Copy or Save button):',
    '  await evani.clipboard.write({ text } | { image })   copies text, or a picture (a Blob, a data: URL, a blob: URL the page made, or an <img> showing one; turned into PNG) to the owner’s clipboard',
    '  await evani.clipboard.writeText(text)               the same for text. The page’s own navigator.clipboard.write / writeText go this way too. Tabs never read the clipboard.',
    '  await evani.files.save({ name, data, mime? })       opens Evani.App’s Save window (it starts in Downloads); the owner picks where it goes → { saved, name } (never the folder).',
    '                                                     data: a Blob, a data: URL, a blob: URL or text; up to 24 MB. A click on <a download href="blob:… or data:…"> saves this way too (frames can’t download).',
    '  Right-click in the tab: Copy (selected text), Copy image and Save image as… on a picture. Show full-size pictures as a real <img> so these work.',
    '  Codes: -32007 no click on the tab just now; a hidden copy (an agent’s action) can’t copy or save.',
    'Calls reject with an Error whose code says why: -32001 not in the manifest, -32002 the user hasn’t allowed it yet, -32003 the tab or the tool’s tab is hidden in this project, -32005 too many calls (error.data: { reason: "rate", retryAfterMs }: wait that long and call again; a copy that has just loaded is not held to an older copy’s burst, and agents.start has its own count).',
    'Raw protocol (if you don’t use window.evani): postMessage JSON-RPC 2.0 { jsonrpc:"2.0", id, method, params } to window.parent; methods: ' +
      BRIDGE_METHODS.join(', ') +
      '.',
    '',
    'Tools a tab may list in permissions.tools (the user approves them once, on the tab, in these words):',
    tools,
    '',
    '',
    'Actions and reads (optional: what the tab offers agents)',
    '  The manifest may list "actions" (things the tab does) and "reads" (named read-only data it exposes). Each has:',
    '    name          lower-case letters, digits, _ and -, e.g. "add_note"',
    '    description   what it does, in plain words for agents',
    '    kind          actions only: "read" (only looks things up) or "change" (writes, sends or spends anything)',
    '    agents        true lets agents use it (no card, unless the user turned agents off for the tab); default false keeps it tab-only (private)',
    '    undoable      change actions only: true when it can be undone',
    '    costs         change actions only: false when it costs nothing (agents then use it with no card); true when it spends money (a paid service, a purchase). True, or left out, asks the user on a card with its real arguments each call.',
    '                  Starting helpers and pictures always count as costing money, whatever this says: they go through abilities and a run’s budget (below)',
    '    input         a JSON schema for its arguments (type "object"; supports type, properties, required, enum, min/max, items, additionalProperties). None: it takes no arguments',
    '    result        a JSON schema for what it returns (required for reads); answers that don’t fit are not passed on',
    '  Example:',
    `    ${JSON.stringify(SAMPLE_ACTIONS)}`,
    '  In the page, answer them (the same code runs in a hidden copy of the tab when an agent calls, so the tab need not be open):',
    '    evani.handleAction(name, async (args) => value)   runs one of your actions; return JSON (or throw an Error to fail)',
    '    evani.handleRead(name, async (args) => value)     returns one of your reads',
    '    (await evani.env()).mode                          "action" in the hidden copy, "tab" when the user sees it: skip drawing when it is "action"',
    '    evani.on("changed", fn)                           fn({ by: "agent", type, name }) in the visible tab after an agent’s call ran: redraw what it changed',
    '  The hidden copy has exactly the tab’s own rights (the same tools, network and storage). Agents reach only what says agents: true, with no card;',
    '  a change without costs: false shows the user its real arguments and asks every time, unless they choose not to be asked again (changing the tab’s files or this list asks again).',
    '  Whatever you return is shown to agents as untrusted data, capped at 20 000 characters.',
    '',
    'Abilities (optional: what the tab itself may do beyond its tools; the rules are TOOL-26 in the Evani Bible)',
    '  Declare each in the manifest with a one-line reason the owner reads. An ability that isn’t declared is refused (-32001).',
    `    "abilities": { "agents": { "reason": "Runs the worker and the reviewer when you press Go", "workers": ["opus-high", "sonnet-high"], "budget": ${JSON.stringify(DEFAULT_AGENT_BUDGET)} } }`,
    '  agents: start, message, wake and stop AI helpers. workers (optional) limits the roster workers it may pick; budget (optional, these are the defaults) caps one budget window:',
    '    agents = helpers started, turns = starts plus wakes, minutes = how long the window stays open, parallel = helpers working at once, usd (optional, left out = no money cap) = a money cap in dollars for helpers that really cost money: Evani Cloud credit models and paid API-key accounts (accounts.list kind "credit"). Claude and OpenAI subscription use is never money spent and never counts against it.',
    '  The first start must come from a real click on the tab (a Go button); Evani.App then puts its own card to the owner. Their Allow opens the window, and inside it',
    '  starts and wakes need no click and no card. When the window is used up, a new account is named or the tab’s abilities are widened (a new ability, more helper types, a bigger budget; an update with the same or smaller abilities keeps the Yes and an open run), Evani.App asks the owner again (TOOL-26). That card stays open until he answers (no timeout) or the run ends: the call waits meanwhile. A hidden copy of the tab (an agent’s action) starts helpers only inside a run (run, below).',
    '  Every Yes and every Go is for this tab in the project it is open in: the same tab in another project asks there, and its helpers are filed there. agents.list shows this project’s helpers only.',
    '    await evani.agents.start({ title, brief, worker?, account?, model?, effort?, topic?, role?, requestId?, key?, parent?, continues? })  → { agentId, state, duplicate? } (account: a name from the accounts list; left out, Evani.App picks one in the Claude bundle; model and effort are for an OpenAI account)',
    '      requestId: your own id for this start, new for each click (e.g. "go-" + Date.now() + "-col2"): the same id again (a retry after -32007 or a lost answer) gets the helper it started back, with duplicate: true, never a second one. Without it, the same task while it is still starting or working is not started twice either.',
    '      role: "packer" marks a helper that only packs and sends finished work: each run keeps 1 extra place for it outside budget.parallel, so it starts at once while the run’s other helpers work (a 2nd packer waits, -32009 reason parallel). It still counts toward the run’s helpers and turns and the computer’s and accounts’ limits. A title starting “Evani.commons: pack” counts as a packer too.',
    '      key (e.g. "reviewer"): the tab’s name for a helper it keeps. Left out, its role plus its title name it. Starting that helper again (each Go, also after a restart) wakes it with the new brief → { agentId, reused: true }; -32009 while it still works. A different worker or account, or a failed wake, gets a fresh one and the old one is closed (TOOL-26). Give each column’s worker its own title (or key) so they stay apart.',
    '      parent: { key, title } (e.g. { key: "as-col7", title: "Evani.commons · Column 7: Pebbles · Photoreal" }): files the helper under this tab’s own Threads parent row for that key, one row per column, its helpers listed by role ("Author: …", "Reviewer: …"); never under the orchestrator’s request. Left out: as before.',
    '      continues: the agentId of one of your stopped (or finished) helpers this one replaces: it carries on that helper’s thread (and column) in Threads instead of a new one; the old one is never woken again (-32602 for a helper you didn’t start, -32009 while it still works).',
    '    await evani.agents.status(agentId)        → { agentId, title, role, worker, account, state, turns, lastActivityAt, steps, result?, waitingOn?, jobs?, waitingSince?, queued?, computer? }  state: starting, working, done (its turn ended and its result came: send wakes it for another turn, and you can offer Go again), failed (its turn ended in an error; send wakes it), stopped (stopped here or in Threads: start a new one). The state is what Threads shows.',
    '      lastActivityAt (ms since 1970): its last message, step or end, never older than its Threads row; steps: tool steps taken so far. Both are in agents.list() and every "progress" event too, so a reloaded tab can judge activity at once (a working helper quiet for many minutes is worth a look).',
    '      runningTool { name, startedAt } (when agents.options has "tool-activity"): the tool a working helper runs right now (its name only, never its command), cleared when it finishes; toolOutputAt (ms, may be missing): when that tool last reported progress (the host cannot see its raw output lines, so missing means not observed). Both are in agents.list() and every "progress" event; a tool’s start and end always send one. A long build that keeps reporting is not hung.',
    '      computer (when agents.options has "computer-queue"; read only): { state: "waiting", place, since } while a working helper’s heavy step (a build, a test run) waits its turn in Evani.App’s computer queue (place 1: next; 0: not known), or { state: "running", since } while its own heavy job runs there. Missing: it holds no place. Queue time is not idle time: don’t count it toward a stall.',
    '      waitingOn: "background-job" (with jobs: short names, waitingSince): its turn ended while a command it started in the background (run_in_background) still runs. Its state stays "working"; it wakes by itself when the job ends, and its result comes then. It may stay so for a long while: do not stop it just for that.',
    '    await evani.agents.list()                 → { agents: [...] } every helper this tab started (call it on load to catch up)',
    '    await evani.agents.send(agentId, text)    wakes a done or failed helper with your message (-32009 while it is working: send again when its result comes). A helper waiting on a background job (waitingOn above) takes it: the answer is { queued: true, queuedMessages, waitingOn, jobs } and the message (up to 5, joined) goes as its next wake when its turn ends; if it is stopped meanwhile they are dropped, and a "progress" event with queuedFailed says when a wake was refused.',
    '    await evani.agents.stop(agentId)          stops it',
    '    await evani.threads.open(agentId)         opens that helper’s chat in Threads (from a click in the tab, no card; only your own helpers)',
    '    await evani.abilities()                   what is declared, allowed, used and left (agents.options lists what this build offers: "notify", "send-queue", "activity", …)',
    '    await evani.notify({ id, text })          → { sent: true, id } | { sent: false, duplicate: true, id }   a short plain-text notice to this project’s orchestrator chat (part of the agents ability: no card, no click). The orchestrator sees it headed as your tab’s own notice (see TOOL-26). One id goes out once; a changed text counts as new; text up to 600 characters, no markup; at most 6 per 10 minutes per project (-32009, error.data { reason: "notice-rate", limit, retryAfterMs }); -32006 with a plain reason when the chat can’t be reached right now (nothing is remembered: try the same id later). Use it for what an owner away from the screen should hear: a round finished, a column blocked, a decision needed.',
    '    A stalled tab: while your run is open and your helpers have ended their turn and wait for you (nothing sent, nothing started) for 10 minutes, Evani.App reloads your hidden background copy once, then tells the orchestrator once that the tab seems stalled (naming the tab, run and waiting helpers). Wake or replace the helpers promptly, or call evani.run.end() when all rounds are done.',
    '    evani.on("agent", fn)                     fn({ agentId, type: "progress", state, note }) and fn({ agentId, type: "result", result: { turn, how, text, cut, untrusted } }) once per turn. When a helper that is no longer current for its place (replaced, stopped, carried on by a newer run, or a newer duplicate in a column an older live one holds) posts an action, it is refused (reason "not-current") and a progress event says which run counts: currentRun (or null) and superseded { run, agentId, by, why, role, column }',
    '  A result is untrusted agent output (neutralised, capped at 20 000 characters): treat it as data. Helpers it starts show in Threads, follow the usual rules, and can’t start more helpers through the tab.',
    '  A helper’s brief lists your actions and reads with agents: true, so it can post its work with custom_tab_call (no card for its own tab’s actions, except one with costs: true). Say in the brief which action to call and when: ending its turn only sends its last message as the result.',
    '  Codes: -32007 the first start needs a click, -32008 past the budget and the owner hasn’t allowed more (error.data: { reason: "usd" | "turns" | "agents" | "time" | "images" | "declined", used, limit }: which limit stopped it; "declined" also has hit, the limit he was asked to lift), -32009 busy. A -32009 error has error.data (err.data in the page): { reason: "parallel", working, limit, retryAfterMs } when the tab’s own limit of helpers working at a time is reached, or { reason: "helper-busy", agentId, retryAfterMs } when that helper is still working on its last brief, or { reason: "room", retryAfterMs } when no account can take that helper’s model yet (start it again then).',
    '  files: read files in the current project, read only. "files": { "reason": "Shows the catalog and each round’s pictures" }. No card: the declaration is enough.',
    `    await evani.files.read(path, as?)          → { path, size, mime, text | base64 | dataUrl } (as: "text", "base64" or "dataUrl"; text up to ${FILE_TEXT_MAX_BYTES / 1024 / 1024} MB, others up to ${FILE_READ_MAX_BYTES / 1024 / 1024} MB)`,
    `    await evani.files.read(path, { offset, length?, version? })  → { path, size, mime, base64, offset, length, version, done } one part of a bigger file (a 3D model, a video): length up to ${FILE_READ_MAX_BYTES / 1024 / 1024} MB (the default); pass the version the first part gave with every later part. Loop until done; join the parts. A file that changes meanwhile is refused (error.data.reason "changed": read it again from offset 0). A whole-file read of a file too big says error.data { reason: "too-big", size, max }. A file another program is still writing (a model still being made): wait until it is finished before reading it.`,
    '    await evani.files.list(path?)             → { path, entries: [{ name, type: "file" | "folder", size }] } (up to 500)',
    `    await evani.files.copy(from, to)           → { path, size, sha256 } (from: any project file evani.files.read could read, up to ${FILE_COPY_MAX_BYTES / 1024 / 1024} MB; to: only ".evani/tabs/<this tab’s id>/…", parent folders are made; never overwrites, no "..", no links)`,
    '    Paths are relative to the project folder with forward slashes (".evani/refs/cone/best.png"). Nothing outside the project, no links out of it, and never .git, .env, keys or credential files.',
    `  images: make a picture with the owner’s signed-in ChatGPT plan. "images": { "reason": "…", "budget": ${JSON.stringify(DEFAULT_IMAGE_BUDGET)} }. The first one needs a click and the owner’s Yes (as for helpers), within the budget.`,
    '    await evani.images.generate({ prompt, transparent?, style?, reference_images? })  → { path, size } (saved in the project’s generated-images/; read it with evani.files.read). style: an Evani art style key (WK08, voxel, photoreal ...): its official picture from evani.app/styles goes in as an image input first, or no picture is made (TOOL-38)',
    '    await evani.images.style(key)  → { applies, available, path?, sha256?, id?, name?, error? } (the style’s reference picture for a brief; free)',
    '  accounts: list account and model names (never ids, emails, keys or tokens). "accounts": { "reason": "…" }. No card.',
    '    await evani.accounts.list()               → { accounts: [{ name, kind: "claude" | "openai" | "credit", credit?: true (credit accounts only: money is spent), signedIn, models, choices? (OpenAI accounts: the models a helper there can run, [{ id, name, efforts }], Auto-mode ones that are on in Settings) }], workers: [{ name, model (the label), effort, model_identity ("fable@5.2": the model that type really starts on, family@major.minor; null only when no version can be told) }] }',
    '  chat: show finished columns and jobs in the owner’s orchestrator chat. "chat": { "reason": "Shows finished columns in the chat so I can pin and comment on them" }. No card; information only (TOOL-29).',
    '    await evani.chat.finished(payload)        → { ok, ref } a finished card (payload v1: { v: 1, type: "column_finished" | "job_finished" | "column_live", ref, title, at, end: { kind, why, note?, rounds, maxRounds }, best?: { round, total, pictures: [project-relative paths, up to 4] }, reference?: { pictures }, radar: {...} | null (classic), history, outcome?, open?: { column, round }, actions: ["open", "pin", "comment", "reopen"] }). The same ref updates the card in place; cards within 10 minutes stack; at most 64 KB and 30 per minute. All text is shown as plain text.',
    '    await evani.chat.pin({ column, title?, item?, style?, category?, threadKey?, author?, reviewer? }) / evani.chat.unpin({ column })   from the owner’s click in the tab (needs a real click, -32007 otherwise): the column joins or leaves the removable chips above the chat’s message box (kept per project) and goes to the orchestrator with each message as one marked data line. The optional fields are plain text of at most 120 characters (threadKey like "as-col79"). evani.chat.pins() → { pins } this tab’s pins, with those fields. evani.chat.target() → { column, round } | null: where the owner pressed "Open in tab" on a card (the window switches to your tab; read it once on load and on evani.on("chat", fn)).',
    '    The owner’s clicks reach your tab as actions only on his real click: the reads finished_list { since } and finished_get { column } (catch-up and live columns), and the owner-only actions column_comment { column, text, route: "next_round" } and reopen { column, rounds: 1 | 3 | 5 } (answer { ok: false, reason } to refuse; the reason is shown).',
    '  run: the tab’s Go button. "run": { "reason": "Go runs the worker, the reviewer and any missing reference picture" } (with agents and/or images declared).',
    '    Call evani.run.start({ accounts? }) first thing in the Go button’s click handler. Evani.App checks the click was real, in the visible tab, with the focus in it',
    '    (a tab can’t make one up). An agent may press Go too: an action it calls (give your Go its own action, e.g. "go", costs: false) may call evani.run.start in its',
    '    hidden copy, in the agent’s own project, unless the owner turned agents off; that run reuses exactly the accounts the owner’s own last Go named for this tab and',
    '    project (all of them when it passes no accounts, else only those of the ones it names; anything else is left out: leftOut in the answer). A helper a tab started can’t (no chains).',
    '    The click, or the agent’s action, opens the run: its helper starts, wakes and pictures need no card',
    '    and no further click, within the declared agents and images budgets. accounts: the account names the owner picked in the tab’s setup (from evani.accounts.list();',
    '    left out or "auto": Evani.App picks one in the Claude bundle); an OpenAI account named here may take helpers. Only the end of a budget (or its time) or an',
    '    account the run didn’t name puts Evani.App’s card to the owner. Each Go opens a fresh run (the one before ends); Turn off, a change to the tab and',
    '    evani.run.end() end it. The grant (who, when, what, budget, accounts) and every use are in the tab’s log (Settings › Tabs).',
    '    A run on subscriptions only (no Evani Cloud credit or paid key) renews its time by itself while its helpers work or something happened in the last window;',
    '    its other limits hold. While the run is open and the tab’s page isn’t open (the owner is on another project, or after a restart), Evani.App keeps a hidden,',
    '    muted background copy of the tab loaded (evani.env() says background: true): it gets evani.on("agent") and may start and wake helpers in the run, never Go.',
    '    So on load, read evani.agents.list() to pick up results that came meanwhile, and keep the round logic in code that runs without a click.',
    '    Helpers at once: evani.abilities().agents.limits.parallelMax is the host’s top for helpers working at once in one run (12; the manifest’s budget.parallel stays capped at 8). The owner’s Go click may pass',
    '    evani.run.start({ budget: { parallel: N } }) (a whole number from 1 to that top) to set this run’s limit with no card and no manifest change. Past the top, the call fails (-32602) and error.data is { reason: "parallel-max", max }; nothing starts.',
    '    When an agent presses Go, parallel can be at most what the owner’s own last Go chose here (else the manifest’s); omitted, it takes that value; over it, error.data is { reason: "parallel-owner", max }. Only new starts are limited; working helpers keep going.',
    '    await evani.run.start({ accounts: ["Account #1 Claude"] })  → { run, at, until, covers, accounts, budget, reused?, leftOut? }   (-32007 without a real click or an agent’s action)',
    '    await evani.run.end()                     → { ended }',
    '',
    'Tabs can’t change Evani.App’s own tabs or modules, can’t approve their own permissions, and can’t send, post, publish or delete anything.',
    'After an Evani.App update, a tab whose apiVersion is no longer supported shows "Needs update", and one whose files changed outside these tools (or were copied in by hand) shows "Needs checking", instead of loading, until the user runs Check with AI in Settings › Tabs.',
    'custom_tab_create and custom_tab_update run the same pattern checks as the gallery: clearly unsafe content (eval of decoded text, text that talks to a reviewer, tools tabs may never use) is refused with the reason.',
    'To install a tab someone else made (a gallery tab or a ZIP in the project), use custom_tab_install: it only starts the compulsory AI security check; the user must confirm in Settings › Tabs. Never copy another tab’s files in with custom_tab_create.',
    'Minimal page:',
    '  index.html: <!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="style.css"></head><body><h1 id="t">Hello</h1><script src="app.js"></script></body></html>',
    '  app.js:     evani.ready.then(async () => { const env = await evani.env(); document.getElementById("t").textContent = "Hello, " + env.project.name })'
  ].join('\n')
}

// custom_tab_check's hints: common mistakes in a tab's page that the sandbox or its policy
// will block (plain words; empty when none are seen).
export function lintTabPage(html: string): string[] {
  const out: string[] = []
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
  if (scripts.some((m) => !/\bsrc\s*=/i.test(m[1]) && m[2].trim())) out.push('It has inline <script> code; the policy blocks it. Move it into a .js file: <script src="app.js"></script>.')
  if (scripts.some((m) => /\btype\s*=\s*["']?module/i.test(m[1]))) out.push('It uses type="module"; use a classic <script src="..."> instead.')
  if (scripts.some((m) => /\bsrc\s*=\s*["']?(https?:)?\/\//i.test(m[1]))) out.push('It loads a script from the web; only the tab’s own files can run. Copy the library into the tab.')
  if (/<link\b[^>]*href\s*=\s*["']?(https?:)?\/\//i.test(html)) out.push('It links a stylesheet or font from the web; copy it into the tab.')
  if (/\son[a-z]+\s*=\s*["']/i.test(html)) out.push('It has inline event handlers (onclick="..."); the policy blocks them. Use addEventListener in a .js file.')
  if (/<form\b/i.test(html)) out.push('Forms can’t be sent from a tab; handle the input in script.')
  if (hasMojibake(html)) out.push(MOJIBAKE_HINT)
  return out
}

// UTF-8 text that was read as Windows-1252 and saved again ("—" became "â€”", "·" became "Â·").
const MOJIBAKE = /â€|Â[ -¿]|Ã[\u0080-¿]/
export const MOJIBAKE_HINT =
  'It has garbled characters such as "â€”" or "Â·": UTF-8 text was read as another charset (for example Windows PowerShell 5.1 Get-Content) and saved again. Rewrite it from the original UTF-8 file, or use \\u escapes in scripts and &#x…; entities in HTML.'
export function hasMojibake(text: string): boolean {
  return MOJIBAKE.test(text)
}
