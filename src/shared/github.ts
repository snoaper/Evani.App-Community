// The GitHub tab's pure parts (no Electron, no React), shared by the main
// process (src/main/github.ts, githubCore.ts), the tab (GitHubPanel.tsx) and
// the tests (tests/github.test.mjs):
//
//   - repository names: GitHub's rules, a name made from the folder's name,
//     and another one to try when it's taken;
//   - remotes: is this origin on GitHub, and which repository;
//   - the publish steps (check, create, link, upload) as a small state machine;
//   - errors in plain words;
//   - the secret scan run on what's about to be uploaded;
//   - the sign-in's device-code polling (wait, slow down, expired, denied).

// ---- Sign-in ----

// "repo" is the narrowest classic scope that can create private repositories
// and push to them; "read:org" (read-only) lists the organisations you can
// publish into.
export const GITHUB_SCOPES = ['repo', 'read:org']

export interface GitHubAccount {
  id: number
  login: string
  name?: string
}

export type GitHubSignInVia = 'device' | 'token'

export interface GitHubDeviceView {
  userCode: string
  verificationUri: string
  expiresAt: number // ms
}

// What the window knows about the account (never the token).
export interface GitHubStatus {
  clientId: string
  encryption: boolean // safeStorage can encrypt the token on this computer
  account: GitHubAccount | null
  via?: GitHubSignInVia
  device: GitHubDeviceView | null // a sign-in waiting for you to approve it
  error?: string // the last sign-in problem, in plain words
  testMode?: boolean // a test instance talking to a stand-in GitHub
  expired?: boolean // GitHub turned the saved sign-in down (401) on its last live check or upload
}

// What the tab's header shows: signed out, signed in, or a saved sign-in GitHub no longer takes.
export type SignInState = 'signed-out' | 'signed-in' | 'expired'
export function signInState(s: Pick<GitHubStatus, 'account' | 'expired'> | null | undefined): SignInState {
  if (!s?.account) return 'signed-out'
  return s.expired ? 'expired' : 'signed-in'
}

// What GitHub answers while it polls for the device-flow token.
export interface DevicePollReply {
  access_token?: string
  scope?: string
  // GitHub App user tokens: the token lasts expires_in seconds (8 hours);
  // refresh_token gets a new one for refresh_token_expires_in (about 6 months).
  expires_in?: number
  refresh_token?: string
  refresh_token_expires_in?: number
  error?: string
  interval?: number
  error_description?: string
}

export type DevicePollStep =
  | { kind: 'done'; token: string }
  | { kind: 'wait'; intervalSec: number }
  | { kind: 'failed'; reason: 'expired' | 'denied' | 'error'; message: string }

// One poll's answer and what to do next. GitHub asks for at least `interval`
// seconds between polls, and 5 more each time it says slow_down.
export function nextPollStep(reply: DevicePollReply | null | undefined, intervalSec: number, now: number, expiresAt: number): DevicePollStep {
  if (reply?.access_token) return { kind: 'done', token: reply.access_token }
  const err = reply?.error ?? ''
  if (err === 'expired_token' || (now >= expiresAt && (err === 'authorization_pending' || err === 'slow_down' || !err)))
    return { kind: 'failed', reason: 'expired', message: 'The sign-in code ran out of time. Start again to get a new one.' }
  if (err === 'access_denied') return { kind: 'failed', reason: 'denied', message: 'The sign-in was cancelled on GitHub, so Evani.App is not connected.' }
  if (err === 'authorization_pending') return { kind: 'wait', intervalSec: Math.max(1, intervalSec) }
  if (err === 'slow_down') {
    const asked = typeof reply?.interval === 'number' && reply.interval > 0 ? reply.interval : intervalSec + 5
    return { kind: 'wait', intervalSec: Math.max(asked, intervalSec + 5) }
  }
  if (err === 'incorrect_client_credentials' || err === 'unauthorized_client')
    return { kind: 'failed', reason: 'error', message: "GitHub doesn't recognise the app ID in Settings → GitHub. Check it and try again." }
  if (err === 'device_flow_disabled')
    return { kind: 'failed', reason: 'error', message: 'This GitHub app has device sign-in turned off. Turn on "Enable Device Flow" in its settings on GitHub.' }
  if (err === 'incorrect_device_code' || err === 'unsupported_grant_type')
    return { kind: 'failed', reason: 'error', message: 'GitHub refused this sign-in code. Start again to get a new one.' }
  return { kind: 'failed', reason: 'error', message: `GitHub couldn't finish the sign-in${reply?.error_description ? `: ${reply.error_description}` : '.'}` }
}

// ---- Repository names ----

export const REPO_NAME_MAX = 100

// GitHub's rule: letters, digits, '.', '-' and '_', up to 100, not "." or "..".
export function isValidRepoName(name: string): boolean {
  return typeof name === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(name) && name !== '.' && name !== '..' && !/\.git$/i.test(name)
}

// A usable repository name from a folder's name: "My Game (v2)" -> "My-Game-v2".
export function sanitizeRepoName(raw: string): string {
  let name = String(raw ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // accents off: "café" -> "cafe"
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
  name = name.replace(/\.git$/i, '')
  if (name.length > REPO_NAME_MAX) name = name.slice(0, REPO_NAME_MAX).replace(/[-.]+$/, '')
  return isValidRepoName(name) ? name : 'my-project'
}

// Another name to suggest when one is taken: "game" -> "game-2", "game-2" -> "game-3".
export function suggestOtherName(name: string, taken: readonly string[] = []): string {
  const lower = new Set(taken.map((t) => t.toLowerCase()))
  lower.add(name.toLowerCase())
  const m = /^(.*?)-(\d+)$/.exec(name)
  const base = m ? m[1] : name
  for (let n = m ? Number(m[2]) + 1 : 2; n < 1000; n++) {
    const suffix = `-${n}`
    const candidate = `${base.slice(0, REPO_NAME_MAX - suffix.length)}${suffix}`
    if (!lower.has(candidate.toLowerCase())) return candidate
  }
  return `${base.slice(0, 80)}-${Date.now().toString(36)}`
}

// ---- Remotes ----

export interface GitHubRepoRef {
  owner: string
  repo: string
}

const OWNER = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})'
const REPO = '[A-Za-z0-9._-]+?'

// owner/repo when the remote URL is on github.com (https, ssh or scp-style); otherwise null.
export function parseGitHubRemote(url: string | null | undefined): GitHubRepoRef | null {
  if (typeof url !== 'string') return null
  const u = url.trim()
  const patterns = [
    new RegExp(`^(?:https?|git)://(?:[^@/]+@)?(?:www\\.)?github\\.com(?::\\d+)?/(${OWNER})/(${REPO})(?:\\.git)?/?$`, 'i'),
    new RegExp(`^ssh://(?:[^@/]+@)?(?:ssh\\.)?github\\.com(?::\\d+)?/(${OWNER})/(${REPO})(?:\\.git)?/?$`, 'i'),
    new RegExp(`^(?:[^@/]+@)?github\\.com:(${OWNER})/(${REPO})(?:\\.git)?/?$`, 'i')
  ]
  for (const re of patterns) {
    const m = re.exec(u)
    if (m && m[2] !== '.' && m[2] !== '..') return { owner: m[1], repo: m[2] }
  }
  return null
}

export const isGitHubRemote = (url: string | null | undefined): boolean => parseGitHubRemote(url) !== null

// A remote URL with a password or token written into it ("https://user:secret@host/...").
export function remoteHasCredentials(url: string | null | undefined): boolean {
  return typeof url === 'string' && /^[a-z][a-z0-9+.-]*:\/\/[^/@\s]*:[^/@\s]+@/i.test(url.trim())
}

// The remote URL Evani.App sets up for a new repository: plain https, nothing secret in it.
export const githubRemoteUrl = (ref: GitHubRepoRef): string => `https://github.com/${ref.owner}/${ref.repo}.git`
export const githubWebUrl = (ref: GitHubRepoRef): string => `https://github.com/${ref.owner}/${ref.repo}`

// ---- Errors in plain words ----

export type GitHubErrorKind =
  | 'not-signed-in'
  | 'no-client-id'
  | 'no-encryption'
  | 'no-git'
  | 'not-a-repo'
  | 'no-commits'
  | 'name-taken'
  | 'bad-name'
  | 'remote-exists'
  | 'secrets'
  | 'network'
  | 'auth'
  | 'forbidden'
  | 'rate-limit'
  | 'not-found'
  | 'push-rejected'
  | 'too-large'
  | 'behind'
  | 'unknown'

export interface GitHubError {
  kind: GitHubErrorKind
  message: string // what happened and what to do, for the tab
  detail?: string // what GitHub or git said (secrets masked), for "Details"
  suggestion?: string // e.g. another repository name to try
}

const MESSAGES: Record<GitHubErrorKind, string> = {
  'not-signed-in': 'Sign in to GitHub first, at the top of this tab.',
  'no-client-id': 'Evani.App needs its GitHub app ID before you can sign in. Add it in Settings → GitHub, or use a token instead.',
  'no-encryption': "This computer can't encrypt your GitHub sign-in, so Evani.App won't keep it.",
  'no-git': "Git isn't installed on this computer, so the project can't be uploaded. Install Git for Windows, then try again.",
  'not-a-repo': "This project isn't tracked with Git yet. Start tracking it first.",
  'no-commits': "Nothing has been saved in Git yet. Save a first version first.",
  'name-taken': 'You already have a repository with that name on GitHub. Pick another name.',
  'bad-name': 'GitHub names can only use letters, numbers, dots, dashes and underscores.',
  'remote-exists': 'This project is already linked to another online copy. Choose what to do with it below.',
  'secrets': 'Some files look like they hold passwords or keys. Check them before uploading.',
  'network': "Evani.App couldn't reach GitHub. Check the internet connection and try again.",
  'auth': 'Your GitHub sign-in has expired or was turned off on GitHub. Click Sign in again at the top of this tab.',
  'forbidden': "GitHub says your sign-in isn't allowed to do this. If you used a token, give it permission to create repositories and push code.",
  'rate-limit': 'GitHub is limiting requests right now. Wait a few minutes and try again.',
  'not-found': "GitHub can't find that repository, or your sign-in can't see it.",
  'push-rejected': 'GitHub refused the upload.',
  'too-large': 'GitHub refused the upload because a file is too big. GitHub allows files up to 100 MB.',
  'behind': 'GitHub has changes this computer doesn’t have yet, so the upload was refused. Get them first (Pull in the Git tab), then upload again.',
  'unknown': 'Something went wrong talking to GitHub.'
}

export function plainError(kind: GitHubErrorKind, detail?: string, message?: string): GitHubError {
  const d = typeof detail === 'string' && detail.trim() ? detail.trim().slice(0, 1200) : undefined
  return { kind, message: message ?? MESSAGES[kind], ...(d ? { detail: d } : {}) }
}

// What a failed push (or fetch) said, as one of the kinds above.
export function classifyGitError(stderr: string): GitHubErrorKind {
  const s = String(stderr ?? '').toLowerCase()
  if (/is not a git command|git: command not found|spawn git enoent|'git' is not recognized/.test(s)) return 'no-git'
  if (/exceeds github's file size limit|large files detected|gh001|file size limit of 100(\.00)? mb/.test(s)) return 'too-large'
  if (/could not resolve host|failed to connect|connection (timed out|refused|reset)|network is unreachable|unable to access.*(timed out|resolve)|ssl_connect|operation timed out/.test(s)) return 'network'
  if (/authentication failed|invalid username or (password|token)|http 401|returned error: 401|401 unauthorized|terminal prompts disabled|could not read (username|password)|unable to get password/.test(s)) return 'auth'
  if (/permission to .* denied|http 403|403 forbidden|the requested url returned error: 403/.test(s)) return 'forbidden'
  if (/repository not found|http 404|returned error: 404/.test(s)) return 'not-found'
  if (/\[rejected\].*(fetch first|non-fast-forward)|updates were rejected because the (remote|tip)/.test(s)) return 'behind'
  if (/\[remote rejected\]|\[rejected\]|pre-receive hook declined|push declined|protected branch/.test(s)) return 'push-rejected'
  return 'unknown'
}

// A failed API request, as one of the kinds above.
export function classifyHttpError(status: number, body: unknown): GitHubErrorKind {
  const text = JSON.stringify(body ?? '').toLowerCase()
  if (status === 0) return 'network'
  if (status === 401) return 'auth'
  if (status === 422 && /already exists|name already/.test(text)) return 'name-taken'
  if (status === 422 && /name/.test(text) && /invalid|can only contain/.test(text)) return 'bad-name'
  if ((status === 403 || status === 429) && /rate limit/.test(text)) return 'rate-limit'
  if (status === 429) return 'rate-limit'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not-found'
  return 'unknown'
}

// ---- The publish steps ----

export type PublishStepId = 'check' | 'create' | 'remote' | 'push'
export type PublishStepState = 'waiting' | 'running' | 'done' | 'failed'

export const PUBLISH_STEPS: readonly { id: PublishStepId; label: string }[] = [
  { id: 'check', label: 'Check the project' },
  { id: 'create', label: 'Create the repository on GitHub' },
  { id: 'remote', label: 'Link this project to it' },
  { id: 'push', label: 'Upload the project' }
]

export interface PublishStep {
  id: PublishStepId
  label: string
  state: PublishStepState
  note?: string
}

export interface PublishProgress {
  steps: PublishStep[]
  finished: boolean // done, or stopped by a failure
  ok: boolean // every step done
  error?: GitHubError
  repo?: GitHubRepoRef & { url: string; private: boolean }
}

export function newProgress(): PublishProgress {
  return { steps: PUBLISH_STEPS.map((s) => ({ ...s, state: 'waiting' })), finished: false, ok: false }
}

export type PublishEvent =
  | { type: 'start'; step: PublishStepId; note?: string }
  | { type: 'done'; step: PublishStepId; note?: string }
  | { type: 'fail'; step: PublishStepId; error: GitHubError }
  | { type: 'repo'; repo: GitHubRepoRef & { url: string; private: boolean } }

// One event applied to the progress. Steps run strictly in order: a step can
// start only when the ones before it are done, finish only while running, and
// nothing moves once the run has finished. Anything else is a bug, so it throws.
export function applyPublishEvent(p: PublishProgress, e: PublishEvent): PublishProgress {
  if (p.finished) throw new Error(`The publish run has finished; "${e.type}" came too late.`)
  if (e.type === 'repo') return { ...p, repo: e.repo }
  const at = p.steps.findIndex((s) => s.id === e.step)
  if (at < 0) throw new Error(`No step "${e.step}".`)
  const step = p.steps[at]
  const steps = p.steps.slice()
  if (e.type === 'start') {
    if (step.state !== 'waiting') throw new Error(`Step "${e.step}" can't start: it is ${step.state}.`)
    if (p.steps.slice(0, at).some((s) => s.state !== 'done')) throw new Error(`Step "${e.step}" can't start before the steps ahead of it are done.`)
    steps[at] = { ...step, state: 'running', ...(e.note ? { note: e.note } : {}) }
    return { ...p, steps }
  }
  if (step.state !== 'running') throw new Error(`Step "${e.step}" isn't running.`)
  if (e.type === 'done') {
    steps[at] = { ...step, state: 'done', ...(e.note ? { note: e.note } : {}) }
    const ok = steps.every((s) => s.state === 'done')
    return { ...p, steps, ok, finished: ok }
  }
  steps[at] = { ...step, state: 'failed' }
  return { ...p, steps, finished: true, ok: false, error: e.error }
}

// ---- The secret scan ----

export type SecretFindingKind = 'name' | 'content' | 'large'

export interface SecretFinding {
  path: string
  kind: SecretFindingKind
  reason: string // plain words
  line?: number
  inHistory?: boolean // in an earlier saved version too (removing it now won't keep it off GitHub)
}

const NAME_RULES: { re: RegExp; reason: string }[] = [
  { re: /(^|\/)\.env(\.[^/]*)?$/i, reason: 'an environment file, which usually holds passwords and keys' },
  { re: /(^|\/)[^/]*\.(pem|key|p12|pfx|jks|keystore|ppk|asc|gpg)$/i, reason: 'a key or certificate file' },
  { re: /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.[^/]*)?$/i, reason: 'an SSH key' },
  { re: /(^|\/)\.(npmrc|pypirc|netrc|git-credentials|htpasswd)$/i, reason: 'a file that often holds a login or token' },
  { re: /(^|\/)(credentials|secrets?)(\.[a-z]+)?$/i, reason: 'a file named like it holds secrets' },
  { re: /(^|\/)(service[-_]?account|client[-_]?secret)[^/]*\.json$/i, reason: 'a cloud account key file' },
  { re: /(^|\/)google-services\.json$/i, reason: 'a Google services file with API keys' }
]
// Sample and template files are meant to be shared.
const NAME_OK = /(^|\/)\.env\.(example|sample|template|dist|defaults)$|\.(example|sample|template)$/i

export function secretNameReason(file: string): string | null {
  const f = String(file ?? '').replace(/\\/g, '/')
  if (NAME_OK.test(f)) return null
  for (const r of NAME_RULES) if (r.re.test(f)) return r.reason
  return null
}

const CONTENT_RULES: { re: RegExp; reason: string }[] = [
  { re: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/, reason: 'a private key' },
  { re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/, reason: 'a GitHub token' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{40,}\b/, reason: 'a GitHub token' },
  { re: /\bAKIA[0-9A-Z]{16}\b/, reason: 'an Amazon Web Services key' },
  { re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/, reason: 'a Slack token' },
  { re: /\bAIza[0-9A-Za-z_-]{35}\b/, reason: 'a Google API key' },
  { re: /\bsk-ant-[A-Za-z0-9_-]{20,}/, reason: 'an Anthropic API key' },
  { re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/, reason: 'an OpenAI API key' },
  { re: /\b[sr]k_live_[A-Za-z0-9]{20,}/, reason: 'a Stripe live key' }
]
// "password = 'something long and random'" (not placeholders or code reading a variable).
const ASSIGNED = /(api[_-]?key|secret(?:[_-]?key)?|password|passwd|access[_-]?token|auth[_-]?token|client[_-]?secret)\b["']?\s*[:=]\s*["']([^"'\s]{16,})["']/i
const PLACEHOLDER = /^(x+|\*+|\.+)$|example|sample|placeholder|changeme|your[_-]|<|\$\{|process\.env|xxxx|dummy|fake|test|redacted|todo/i

export function secretContentReason(line: string): string | null {
  const text = String(line ?? '')
  if (text.length > 4000) return null // minified code: too noisy to judge
  for (const r of CONTENT_RULES) if (r.re.test(text)) return r.reason
  const m = ASSIGNED.exec(text)
  if (m && !PLACEHOLDER.test(m[2]) && /[A-Za-z]/.test(m[2]) && /\d/.test(m[2])) return `what looks like a ${m[1].toLowerCase().replace(/[_-]/g, ' ')}`
  return null
}

// GitHub refuses files over 100 MB, and warns over 50 MB.
export const GITHUB_FILE_LIMIT = 100 * 1024 * 1024

export interface ScanInput {
  files: readonly string[] // files in what's about to be uploaded
  historyFiles?: readonly string[] // file names anywhere in the commits being uploaded (deleted ones too)
  lines?: readonly { path: string; line: number; text: string }[] // candidate lines (a quick pre-filter found them)
  sizes?: readonly { path: string; size: number }[]
}

export const MAX_FINDINGS = 50

// What's worth a second look before uploading: one finding per file, names
// first, at most MAX_FINDINGS.
export function scanForSecrets(input: ScanInput): SecretFinding[] {
  const out = new Map<string, SecretFinding>()
  const current = new Set(input.files.map((f) => f.replace(/\\/g, '/')))
  const add = (f: SecretFinding) => {
    if (!out.has(f.path) && out.size < MAX_FINDINGS) out.set(f.path, f)
  }
  for (const s of input.sizes ?? []) if (s.size > GITHUB_FILE_LIMIT) add({ path: s.path, kind: 'large', reason: `${Math.round(s.size / (1024 * 1024))} MB, over GitHub's 100 MB limit` })
  for (const file of current) {
    const reason = secretNameReason(file)
    if (reason) add({ path: file, kind: 'name', reason })
  }
  for (const file of input.historyFiles ?? []) {
    const f = file.replace(/\\/g, '/')
    if (current.has(f)) continue
    const reason = secretNameReason(f)
    if (reason) add({ path: f, kind: 'name', reason: `${reason} (in an earlier saved version)`, inHistory: true })
  }
  for (const l of input.lines ?? []) {
    const reason = secretContentReason(l.text)
    if (reason) add({ path: l.path.replace(/\\/g, '/'), kind: 'content', reason: `holds ${reason}`, line: l.line })
  }
  return [...out.values()]
}

// The .gitignore line that keeps a file out from now on.
export function gitignoreLineFor(file: string): string {
  const f = String(file ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
  return `/${f.replace(/([*?[\]!#])/g, '\\$1')}`
}

// ---- The linked view ----

export interface GitHubLinked {
  ref: GitHubRepoRef
  webUrl: string
  remote: string // the remote's name (usually origin)
  visibility?: 'private' | 'public' | 'internal' // from GitHub, when signed in
  description?: string
  branch: string
  tracking?: string // e.g. origin/main
  ahead: number
  behind: number
  lastChecked?: number
  lookupError?: string // GitHub couldn't be asked (signed out, offline...)
  lookupKind?: GitHubErrorKind // why, when GitHub answered ('auth': the sign-in has expired)
}

// "Up to date", "2 changes not uploaded yet", ...
export function syncText(l: Pick<GitHubLinked, 'ahead' | 'behind' | 'tracking' | 'branch'>): string {
  if (!l.tracking) return `The branch ${l.branch} hasn't been uploaded yet.`
  const parts: string[] = []
  if (l.ahead) parts.push(`${l.ahead} saved ${l.ahead === 1 ? 'version' : 'versions'} not uploaded yet`)
  if (l.behind) parts.push(`${l.behind} on GitHub not on this computer yet`)
  return parts.length ? `${parts.join('; ')}.` : 'Up to date with GitHub.'
}

// ---- The project, as the tab sees it ----

export interface GitHubOwner {
  login: string
  kind: 'user' | 'org'
}

export interface GitHubProjectView {
  git: boolean // git is installed
  repo: boolean // the folder is in a git repository
  root?: string // the repository's folder
  subfolder?: boolean // the project is a part of a bigger repository
  commits: boolean
  branch?: string
  uncommitted: number // changed files not saved in git yet
  origin?: { name: string; url: string; github: boolean; hasCredentials: boolean }
  linked: GitHubLinked | null
  suggestedName: string
}

// What publishing would upload, checked before you confirm.
export interface PublishCheck {
  ok: boolean
  error?: GitHubError
  owners: GitHubOwner[]
  findings: SecretFinding[]
  fileCount: number
  branch?: string
}

export interface PublishForm {
  owner: string
  ownerKind: 'user' | 'org'
  name: string
  description: string
  private: boolean
  remoteChoice?: 'replace' | 'add' // when another origin is already there
  secretsConfirmed: boolean
}

// "Start tracking this project with Git": what the first saved version would hold.
export interface TrackPreview {
  files: string[] // up to 500 shown
  total: number
  findings: SecretFinding[] // secret-looking ones, left out unless you tick them back in
  needsInit: boolean
}

export interface PushResult {
  ok: boolean
  error?: GitHubError
  message?: string
  findings?: SecretFinding[] // when the scan wants a second confirm first
}
