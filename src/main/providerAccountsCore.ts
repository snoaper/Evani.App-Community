// OpenAI accounts: the store, key checks, the Codex CLI and the
// credential accessor delegation uses. See src/shared/providers.ts.
//
// Where things are (userData/provider-accounts, private: dataGuardCore.ts):
//   accounts.json   the accounts, without secrets (provider, name, how it's
//                   connected, the key's last four, its last check)
//   secrets.bin     the API keys, encrypted with Electron safeStorage (Windows
//                   DPAPI), the same way as the Mail tab's passwords. Never in
//                   a plain file, a log, the window or an agent's hands. A Claude
//                   API-key account's key is kept here too, under claudeKeyRef(id)
//                   (its account is a Claude one: main/accounts.ts).
//   removed-grok-accounts.bin
//                   only after an old Grok account was found and set aside: its
//                   entry and saved key, encrypted, kept as a backup. Nothing
//                   reads it.
//   <id>/codex      a ChatGPT sign-in's own CODEX_HOME: the official Codex
//                   CLI keeps that login there (file storage, not the shared
//                   Windows keyring), so two ChatGPT accounts never mix.
//
// Keys are checked with one read-only call (GET <api>/models). Tests point
// that at a fake server; nothing here talks to the internet by itself.
//
// No Electron imports: tests drive it with a stand-in for safeStorage.

import fs from 'node:fs'
import path from 'node:path'
import { isDesktopAppCopy } from './cliOnlyCore'
import { CLI_PATH_CHOICES, defaultLocations, type CopyChoice } from './cliPathCore'
import { claudeKeyRef } from '../shared/claudeKeys'
import {
  PROVIDERS,
  isOtherProvider,
  isRemovedGrokAccount,
  keyHintOf,
  type AccountProvider,
  type OtherProvider,
  type ProviderAccount,
  type ProviderAccountState,
  type ProviderMethod
} from '../shared/providers'

export interface ProviderStoreDeps {
  dir: string
  canEncrypt: () => boolean
  encrypt: (text: string) => Buffer
  decrypt: (data: Buffer) => string
  newId: () => string
  now: () => number
}

interface Registry {
  version: 1
  accounts: ProviderAccount[]
}

interface Secrets {
  version: 1
  keys: Record<string, string>
}

const writeAtomic = (file: string, data: string | Buffer) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, file)
}

const STATES: ProviderAccountState[] = ['connected', 'bad-key', 'unreachable', 'signed-out', 'unknown']

// One saved account, checked field by field (a damaged or hand-edited file
// never brings in anything odd). Anything that isn't OpenAI is dropped:
// Claude accounts are never kept here, nor an old Grok account (removed).
export function normaliseProviderAccount(raw: any): ProviderAccount | null {
  if (!raw || typeof raw !== 'object') return null
  if (!isOtherProvider(raw.provider)) return null
  const id = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{3,64}$/.test(raw.id) ? raw.id : null
  if (!id) return null
  const method: ProviderMethod = raw.method === 'subscription' && raw.provider === 'openai' ? 'subscription' : 'api-key'
  const out: ProviderAccount = {
    id,
    provider: raw.provider,
    label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 40) : PROVIDERS[raw.provider as OtherProvider].label,
    method,
    addedAt: Number.isFinite(raw.addedAt) ? Number(raw.addedAt) : 0
  }
  if (typeof raw.keyHint === 'string' && /^[A-Za-z0-9_-]{1,4}$/.test(raw.keyHint)) out.keyHint = raw.keyHint
  if (Number.isFinite(raw.checkedAt)) out.checkedAt = Number(raw.checkedAt)
  if (STATES.includes(raw.state)) out.state = raw.state
  if (typeof raw.error === 'string' && raw.error) out.error = raw.error.slice(0, 300)
  if (typeof raw.plan === 'string' && raw.plan) out.plan = raw.plan.slice(0, 40)
  return out
}

export function createProviderStore(d: ProviderStoreDeps) {
  const REGISTRY = path.join(d.dir, 'accounts.json')
  const SECRETS = path.join(d.dir, 'secrets.bin')
  const GROK_BACKUP = path.join(d.dir, 'removed-grok-accounts.bin')
  let registry: Registry | null = null
  let secrets: Secrets | null = null

  const reg = (): Registry => {
    if (registry) return registry
    try {
      const r = JSON.parse(fs.readFileSync(REGISTRY, 'utf8'))
      const rawList: unknown[] = Array.isArray(r?.accounts) ? r.accounts : []
      const list = rawList.map(normaliseProviderAccount).filter(Boolean)
      registry = { version: 1, accounts: list as ProviderAccount[] }
      // An old Grok account is ignored (never listed) whatever happens next.
      setAsideGrokAccounts(rawList.filter(isRemovedGrokAccount))
    } catch {
      registry = { version: 1, accounts: [] }
    }
    return registry
  }

  // One-time clean-up of Grok accounts saved by an older build. Each entry was
  // matched exactly (provider xai) before anything is touched. Its entry, and
  // any key saved under its id, go into an encrypted
  // backup first; only after that is written are they removed from the live
  // files. If the backup can't be made (no encryption, disk error) nothing is
  // removed and nothing is shown or thrown: the entry is just ignored, and the
  // next start tries again. A sign-in's own <id>/codex folder is left on disk.
  const setAsideGrokAccounts = (entries: unknown[]): void => {
    if (!entries.length || !d.canEncrypt()) return
    try {
      // Never touch an id a kept account also uses.
      const kept = new Set((registry?.accounts ?? []).map((a) => a.id))
      const ids = entries.map((e) => String((e as { id?: unknown }).id ?? '')).filter((id) => id && !kept.has(id))
      let backup: { version: 1; removedAt: number; accounts: unknown[]; keys: Record<string, string> } = { version: 1, removedAt: d.now(), accounts: [], keys: {} }
      try {
        if (fs.existsSync(GROK_BACKUP)) {
          const old = JSON.parse(d.decrypt(fs.readFileSync(GROK_BACKUP)))
          if (Array.isArray(old?.accounts)) backup = { ...backup, accounts: old.accounts, keys: old.keys && typeof old.keys === 'object' ? old.keys : {} }
        }
      } catch {
        // An unreadable older backup is not overwritten.
        return
      }
      const known = new Set(backup.accounts.map((a) => String((a as { id?: unknown })?.id ?? '')))
      const keys = sec().keys
      for (const e of entries) {
        const id = String((e as { id?: unknown }).id ?? '')
        if (!ids.includes(id)) continue
        if (keys[id]) backup.keys[id] = keys[id]
        if (known.has(id)) continue
        backup.accounts.push(e)
      }
      writeAtomic(GROK_BACKUP, d.encrypt(JSON.stringify(backup)))
      // Backed up: now take them out of the live files.
      const dropKeys = ids.filter((id) => keys[id])
      if (dropKeys.length) {
        for (const id of dropKeys) delete keys[id]
        saveSec()
      }
      const live = JSON.parse(fs.readFileSync(REGISTRY, 'utf8'))
      live.accounts = (Array.isArray(live?.accounts) ? live.accounts : []).filter((a: unknown) => !isRemovedGrokAccount(a))
      writeAtomic(REGISTRY, JSON.stringify(live, null, 2))
    } catch (e) {
      console.error(`[providers] couldn't set aside an old Grok account: ${(e as Error).message}`)
    }
  }
  const saveReg = () => writeAtomic(REGISTRY, JSON.stringify(reg(), null, 2))

  const sec = (): Secrets => {
    if (secrets) return secrets
    let s: Secrets = { version: 1, keys: {} }
    try {
      if (fs.existsSync(SECRETS)) {
        const parsed = JSON.parse(d.decrypt(fs.readFileSync(SECRETS)))
        const keys: Record<string, string> = {}
        for (const [k, v] of Object.entries(parsed?.keys ?? {})) if (typeof v === 'string' && v) keys[k] = v
        s = { version: 1, keys }
      }
    } catch {
      // Unreadable (another Windows user, or damaged): start empty; those accounts ask for their key again.
    }
    secrets = s
    return s
  }
  const saveSec = () => {
    if (!d.canEncrypt()) throw new Error('This computer can’t encrypt saved keys, so Evani.App won’t save them.')
    writeAtomic(SECRETS, d.encrypt(JSON.stringify(sec())))
  }

  const find = (id: string): ProviderAccount => {
    const a = reg().accounts.find((x) => x.id === String(id))
    if (!a) throw new Error('That account isn’t set up in Evani.App.')
    return a
  }

  return {
    dir: d.dir,
    canEncrypt: () => d.canEncrypt(),
    list: (): ProviderAccount[] => reg().accounts.map((a) => ({ ...a })),
    get: (id: string): ProviderAccount | undefined => {
      const a = reg().accounts.find((x) => x.id === String(id))
      return a ? { ...a } : undefined
    },
    // A new account. Its key (if any) is saved encrypted first: if that can't
    // be done, nothing is added.
    add(fields: { provider: OtherProvider; label?: string; method: ProviderMethod; key?: string; state?: ProviderAccountState; plan?: string }): ProviderAccount {
      if (!isOtherProvider(fields.provider)) throw new Error('Unknown provider.')
      const method: ProviderMethod = fields.method === 'subscription' && fields.provider === 'openai' ? 'subscription' : 'api-key'
      if (method === 'api-key' && !fields.key) throw new Error('Paste the API key.')
      const id = `oai-${d.newId().replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}`
      const taken = new Set(reg().accounts.map((a) => a.label))
      const base = PROVIDERS[fields.provider].label
      let n = reg().accounts.filter((a) => a.provider === fields.provider).length + 1
      let fallback = n === 1 ? base : `${base} ${n}`
      while (taken.has(fallback)) fallback = `${base} ${++n}`
      const a: ProviderAccount = {
        id,
        provider: fields.provider,
        label: fields.label?.trim().slice(0, 40) || fallback,
        method,
        addedAt: d.now(),
        ...(fields.key ? { keyHint: keyHintOf(fields.key) } : {}),
        ...(fields.state ? { state: fields.state, checkedAt: d.now() } : {}),
        ...(fields.plan ? { plan: fields.plan } : {})
      }
      if (fields.key) {
        sec().keys[id] = fields.key
        try {
          saveSec()
        } catch (e) {
          delete sec().keys[id]
          throw e
        }
      }
      reg().accounts.push(a)
      saveReg()
      return { ...a }
    },
    setKey(id: string, key: string): void {
      const a = find(id)
      if (a.method !== 'api-key') throw new Error('This account signs in instead of using a key.')
      const old = sec().keys[a.id]
      sec().keys[a.id] = key
      try {
        saveSec()
      } catch (e) {
        if (old) sec().keys[a.id] = old
        else delete sec().keys[a.id]
        throw e
      }
      a.keyHint = keyHintOf(key)
      saveReg()
    },
    // The saved key (main process only: never sent to the window or an agent).
    key: (id: string): string | undefined => sec().keys[String(id)],
    update(id: string, changes: Partial<Pick<ProviderAccount, 'label' | 'state' | 'checkedAt' | 'error' | 'plan'>>): ProviderAccount {
      const a = find(id)
      if (changes.label !== undefined) {
        const clean = changes.label.trim().slice(0, 40)
        if (!clean) throw new Error('Give the account a name.')
        a.label = clean
      }
      if (changes.state !== undefined) a.state = changes.state
      if (changes.checkedAt !== undefined) a.checkedAt = changes.checkedAt
      if ('error' in changes) {
        if (changes.error) a.error = changes.error
        else delete a.error
      }
      if ('plan' in changes) {
        if (changes.plan) a.plan = changes.plan
        else delete a.plan
      }
      saveReg()
      return { ...a }
    },
    // Forget an account and its key. A ChatGPT sign-in's folder stays on disk.
    remove(id: string): void {
      const a = find(id)
      reg().accounts = reg().accounts.filter((x) => x.id !== a.id)
      saveReg()
      if (sec().keys[a.id]) {
        delete sec().keys[a.id]
        saveSec()
      }
    },
    codexHome: (id: string): string => path.join(d.dir, String(id).replace(/[^A-Za-z0-9_-]/g, '_'), 'codex'),
    // For masking: every saved key.
    secretValues: (): string[] => Object.values(sec().keys),
    // A Claude API-key account's key (main process only), saved encrypted in the same file as the OpenAI keys.
    claudeKey: (accountId: string): string | undefined => sec().keys[claudeKeyRef(accountId)],
    setClaudeKey(accountId: string, key: string): void {
      const ref = claudeKeyRef(accountId)
      const old = sec().keys[ref]
      sec().keys[ref] = key
      try {
        saveSec()
      } catch (e) {
        if (old) sec().keys[ref] = old
        else delete sec().keys[ref]
        throw e
      }
    },
    removeClaudeKey(accountId: string): void {
      const ref = claudeKeyRef(accountId)
      if (!sec().keys[ref]) return
      delete sec().keys[ref]
      saveSec()
    }
  }
}

export type ProviderStore = ReturnType<typeof createProviderStore>

// ---- Checking a key: one read-only call ----
// OpenAI: GET <api>/models with a bearer key. Claude: GET <api>/models with x-api-key and anthropic-version (the
// Claude Console's own model list: free, no model is run).

export interface KeyCheck {
  state: 'connected' | 'bad-key' | 'unreachable'
  message: string
  models?: number
}

export interface KeyCheckDeps {
  fetch: typeof fetch
  base?: string // the API's base (tests: a fake server)
  timeoutMs?: number
}

export async function checkKey(provider: AccountProvider, key: string, d: KeyCheckDeps): Promise<KeyCheck> {
  const name = PROVIDERS[provider].label
  const base = (d.base || PROVIDERS[provider].apiBase!).replace(/\/+$/, '')
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), d.timeoutMs ?? 15_000)
  let res: Response
  try {
    const headers: Record<string, string> = provider === 'claude'
      ? { 'x-api-key': key, 'anthropic-version': '2023-06-01', Accept: 'application/json' }
      : { Authorization: `Bearer ${key}`, Accept: 'application/json' }
    res = await d.fetch(`${base}/models`, { method: 'GET', headers, signal: ctl.signal, redirect: 'error' })
  } catch {
    return { state: 'unreachable', message: `Couldn’t reach ${name}. Check the internet connection and try again.` }
  } finally {
    clearTimeout(timer)
  }
  // The body is read only for a count: none of it is shown (an error can echo part of the key).
  let body: any = null
  try {
    body = await res.json()
  } catch {
    body = null
  }
  if (res.ok) {
    const models = Array.isArray(body?.data) ? body.data.length : Array.isArray(body?.models) ? body.models.length : undefined
    return { state: 'connected', message: 'Connected.', ...(models !== undefined ? { models } : {}) }
  }
  const code = String(body?.error?.code ?? body?.error?.type ?? body?.code ?? '')
  if (res.status === 401 || res.status === 403 || (res.status === 400 && /key|auth|token/i.test(`${code} ${body?.error?.message ?? body?.error ?? ''}`)))
    return { state: 'bad-key', message: `${name} didn’t accept that key. Check you copied all of it and that it hasn’t been deleted.` }
  if (res.status === 429)
    return { state: 'connected', message: `${name} accepted the key but says it’s out of credit or busy right now.` }
  return { state: 'unreachable', message: `${name} didn’t answer properly (error ${res.status}). Try again in a minute.` }
}

// ---- The official Codex CLI (ChatGPT sign-in) ----

export interface CodexFindDeps {
  env: Record<string, string | undefined>
  platform: NodeJS.Platform
  exists: (file: string) => boolean
  readFile: (file: string) => string
  // Where a link really points (fs.realpathSync): a PATH entry that leads into a desktop app's folders is skipped.
  realpath?: (file: string) => string
  listDir?: (dir: string) => string[]
  // The program's version ([0, 163, 0]) if already known, null when it can't be read, undefined
  // while it's still being read. It must answer at once (the caller reads versions in the
  // background and keeps them per file and modified time). Left out, or any candidate still
  // undefined: the first candidate in the order below wins.
  version?: (file: string) => number[] | null | undefined
  // Several copies: the newest, or the official installer's first (left out: the owner's choice, CLI_PATH_CHOICES.copy).
  choice?: CopyChoice
}

// "codex-cli 0.163.0" -> [0, 163, 0]; null when there's no version in the text.
export function parseCodexVersion(text: string): number[] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ''))
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

// Positive when a is newer than b. A version that can't be read is older than any that can.
export function compareCodexVersions(a: number[] | null, b: number[] | null): number {
  if (!a || !b) return a ? 1 : b ? -1 : 0
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}

// Where OpenAI's installer (install.ps1 / install.sh) keeps the Codex it installs and updates:
// <CODEX_HOME or ~/.codex>/packages/standalone/current, a link to the newest release, with the
// program in its bin folder (or, in the older package layout, at its top). The installer then
// points the visible folder (%LOCALAPPDATA%\Programs\OpenAI\Codex\bin) at it, but refuses when that
// folder is an older install's real folder ("Refusing to replace non-empty directory ... with a
// junction"): the update is downloaded and ready here, while the visible folder keeps the old
// program. So Evani.App looks here itself (the owner's PC, 26 Nov 2026: 0.172.0 here, 0.163.0
// there, and GPT-6.2 hidden from the old one).
export function codexStandaloneLocations(env: Record<string, string | undefined>, platform: NodeJS.Platform, retained?: { version: string; listDir: (dir: string) => string[] }): string[] {
  const win = platform === 'win32'
  const p = win ? path.win32 : path.posix
  const home = env.USERPROFILE || env.HOME || ''
  const exe = win ? 'codex.exe' : 'codex'
  const roots = [env.CODEX_HOME, home ? p.join(home, '.codex') : ''].filter((r): r is string => !!r)
  const out: string[] = []
  for (const root of [...new Set(roots)]) {
    const standalone = p.join(root, 'packages', 'standalone')
    const current = p.join(standalone, 'current')
    out.push(p.join(current, 'bin', exe), p.join(current, exe))
    // The installer can advance `current` while keeping the last verified chat
    // executable in its releases folder. The caller still checks its actual version.
    if (retained) {
      const releases = p.join(standalone, 'releases')
      let entries: string[]
      try { entries = retained.listDir(releases) } catch { continue }
      for (const entry of entries) {
        if (!entry.startsWith(`${retained.version}-`) || !/^[\w.-]+$/.test(entry)) continue
        out.push(p.join(releases, entry, 'bin', exe), p.join(releases, entry, exe))
      }
    }
  }
  return out
}

// Where the Codex CLI is: OpenAI's standalone CLI (the one first-time setup installs, cliToolsCore.ts)
// and any `codex` on PATH (an npm global install, say). Never the Codex desktop app's own copies
// (the hash-named folders under OpenAI/Codex/bin in the local app data, the Store app and its aliases): Evani.App works through the
// CLI only (cliOnlyCore.ts). The highest version wins; the order is the tiebreak, and a program whose
// version can't be read goes last.
// A .cmd shim is followed to the program it starts, and skipped when that's
// gone (an update can leave one pointing at an old folder) or is a desktop app's.
export function findCodex(d: CodexFindDeps): string | null {
  const unique = codexCopies(d)
  const read = d.version
  // The owner's choice (2026-11-14, cliPathCore.ts CLI_PATH_CHOICES.copy): the newest copy, or the official installer's first.
  if (!read || unique.length < 2 || (d.choice ?? CLI_PATH_CHOICES.copy) === 'official-first') return unique[0] ?? null
  const versions = new Map<string, number[] | null>()
  let pending = false
  for (const f of unique) {
    let v: number[] | null | undefined
    try {
      v = read(f)
    } catch {
      v = null
    }
    if (v === undefined) pending = true
    else versions.set(f, v)
  }
  // Some version still being read: keep the order for now (comparing half the answers would pick differently, then flip back).
  if (pending) return unique[0]
  // Array.prototype.sort is stable: equal versions keep the order above.
  return [...unique].sort((a, b) => compareCodexVersions(versions.get(b) ?? null, versions.get(a) ?? null))[0]
}

// The first copy (in findCodex's order) whose version is exactly `want` ("0.163.0"), or null. OpenAI
// chat runs only on the Codex whose protocol was checked (codexChatRuntimeCore.ts CODEX_CHAT_CLI_VERSION),
// while Refresh models updates the copy findCodex picks to the newest (owner's PC, 29 Nov 2026: the
// installer's package folder 0.172.0, its visible bin folder still 0.163.0).
export function codexCopyAt(copies: string[], versionOf: (file: string) => number[] | null, want: string): string | null {
  for (const f of copies) {
    let v: number[] | null = null
    try {
      v = versionOf(f)
    } catch {
      v = null
    }
    if (v && v.join('.') === want) return f
  }
  return null
}

// Every usable Codex CLI copy, in findCodex's order (no desktop app copies, no duplicates).
export function codexCopies(d: CodexFindDeps, retainedVersion?: string): string[] {
  const win = d.platform === 'win32'
  const out: string[] = []
  const local = d.env.LOCALAPPDATA
  // The copy OpenAI's installer keeps up to date now, first: its own package folder (26 Nov 2026).
  const retained = retainedVersion && d.listDir ? { version: retainedVersion, listDir: d.listDir } : undefined
  for (const f of codexStandaloneLocations(d.env, d.platform, retained)) if (d.exists(f)) out.push(f)
  if (win && local) {
    // OpenAI's standalone installer (install.ps1): found even before a new PATH reaches this process.
    const standalone = path.join(local, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe')
    if (d.exists(standalone)) out.push(standalone)
  }
  const dirs = String(d.env.PATH ?? d.env.Path ?? '')
    .split(win ? ';' : ':')
    .filter(Boolean)
  const names = win ? ['codex.exe', 'codex.cmd'] : ['codex']
  for (const dir of dirs) {
    for (const n of names) {
      const f = path.join(dir, n)
      if (!d.exists(f)) continue
      if (n.endsWith('.cmd')) {
        const target = shimTarget(d.readFile, f, d.exists)
        if (target && d.exists(target)) out.push(target)
      } else out.push(f)
    }
  }
  // Its other usual folders (an npm, pnpm or Homebrew copy whose folder isn't on this PATH: cliPathCore.ts).
  const home = d.env.USERPROFILE || d.env.HOME || ''
  for (const c of defaultLocations('codex', { platform: d.platform, env: d.env, home })) {
    if (!d.exists(c.file)) continue
    if (/\.cmd$/i.test(c.file)) {
      const target = shimTarget(d.readFile, c.file, d.exists)
      if (target && d.exists(target)) out.push(target)
    } else out.push(c.file)
  }
  return [...new Set(out)].filter((f) => !isDesktopAppCopy(f, { env: d.env, platform: d.platform, ...(d.realpath ? { realpath: d.realpath } : {}) }))
}

// The program a one-line npm/installer shim starts ("C:\...\codex.exe" %*), if it's that simple.
// "%~dp0\x\codex.exe" (relative to the shim, as npm writes them) is read against the shim's own folder.
// npm's own Codex shim starts a Node script (bin\codex.js) that starts the program the package ships in
// vendor\<target>\codex\codex.exe: that program, when it's there (`exists`).
function shimTarget(readFile: (f: string) => string, file: string, exists?: (f: string) => boolean): string | null {
  try {
    const text = readFile(file)
    const dir = path.win32.dirname(file)
    const resolve = (p: string) => (/^%~dp0/i.test(p) ? path.win32.join(dir, p.replace(/^%~dp0\\?/i, '')) : p)
    const m = text.match(/"([^"\r\n]+\.exe)"\s+%\*/i)
    if (m && !/node\.exe$/i.test(m[1])) return resolve(m[1])
    const js = text.match(/"([^"\r\n]*@openai[\\/]codex[\\/]bin[\\/]codex\.js)"/i)
    if (js && exists) {
      const pkg = path.win32.dirname(path.win32.dirname(resolve(js[1])))
      for (const target of ['x86_64-pc-windows-msvc', 'aarch64-pc-windows-msvc']) {
        const exe = path.win32.join(pkg, 'vendor', target, 'codex', 'codex.exe')
        if (exists(exe)) return exe
      }
    }
    return null
  } catch {
    return null
  }
}

// `codex login status`: exit 0 and "Logged in using ChatGPT" (or "...an API key ..."). Only the kind is kept.
export function parseCodexStatus(output: string, exitCode: number | null): { signedIn: boolean; method?: 'chatgpt' | 'api-key' } {
  const text = String(output ?? '')
  if (exitCode !== 0 || /not logged in/i.test(text)) return { signedIn: false }
  if (/chatgpt/i.test(text)) return { signedIn: true, method: 'chatgpt' }
  if (/api key/i.test(text)) return { signedIn: true, method: 'api-key' }
  return { signedIn: /logged in/i.test(text) }
}

// The sign-in link `codex login` prints (for when the browser didn't open).
export function codexLoginUrl(output: string): string | null {
  const m = String(output ?? '').match(/https:\/\/auth\.openai\.com\/\S+/)
  return m ? m[0] : null
}

// A Codex folder of its own keeps its login in a file there, not the Windows keyring (shared by every folder).
export const CODEX_CONFIG = 'cli_auth_credentials_store = "file"\n'

// ---- For delegation: a usable credential for one account (main process only) ----
//
// Never sent to the window (no IPC handler returns it) or put in an agent's
// tool result: a delegation feature hands `env` to the process it starts.

export type ProviderCredential =
  | {
      accountId: string
      provider: OtherProvider
      method: 'api-key'
      apiKey: string
      baseUrl: string
      env: Record<string, string> // OPENAI_API_KEY (and OPENAI_BASE_URL in tests)
    }
  | {
      accountId: string
      provider: 'openai'
      method: 'subscription'
      codexPath: string // the official Codex CLI
      codexHome: string
      env: Record<string, string> // CODEX_HOME
    }

export interface CredentialDeps {
  store: ProviderStore
  codexPath: () => string | null
  base?: (provider: OtherProvider) => string | undefined
}

export function credentialFor(d: CredentialDeps, accountId: string): ProviderCredential {
  const a = d.store.get(accountId)
  if (!a) throw new Error('That account isn’t set up in Evani.App.')
  if (a.state === 'bad-key') throw new Error(`${a.label}’s key wasn’t accepted. Replace it in Settings › Accounts.`)
  if (a.state === 'signed-out') throw new Error(`${a.label} isn’t signed in. Sign in again in Settings › Accounts.`)
  if (a.method === 'subscription') {
    const codexPath = d.codexPath()
    if (!codexPath) throw new Error('Codex isn’t installed on this computer any more, so the ChatGPT sign-in can’t be used.')
    const codexHome = d.store.codexHome(a.id)
    return { accountId: a.id, provider: 'openai', method: 'subscription', codexPath, codexHome, env: { CODEX_HOME: codexHome } }
  }
  const apiKey = d.store.key(a.id)
  if (!apiKey) throw new Error(`${a.label} has no saved key on this computer. Add it again in Settings › Accounts.`)
  const baseUrl = (d.base?.(a.provider) || PROVIDERS[a.provider].apiBase!).replace(/\/+$/, '')
  const env: Record<string, string> = { [PROVIDERS[a.provider].keyEnv!]: apiKey }
  if (d.base?.(a.provider)) env.OPENAI_BASE_URL = baseUrl
  return { accountId: a.id, provider: a.provider, method: 'api-key', apiKey, baseUrl, env }
}

// What a delegation feature (or an agent) may know about the accounts: no secrets.
export function delegationAccounts(store: ProviderStore): { id: string; provider: OtherProvider; label: string; method: ProviderMethod; ready: boolean }[] {
  return store.list().map((a) => ({
    id: a.id,
    provider: a.provider,
    label: a.label,
    method: a.method,
    ready: a.state === 'connected'
  }))
}
