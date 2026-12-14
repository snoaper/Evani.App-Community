// Google's Antigravity CLI (`agy`) on this computer: find it, install it with Google's own installer,
// start its own sign-in and check it. The rules and words are src/shared/googleAgy.ts; the Electron
// wiring is src/main/googleAgy.ts. Electron-free: running programs and the file system are passed in
// (tests/googleAgySetup.test.mjs drives it with a fake agy, tests/fixtures/fake-agy.mjs).
//
// What it never does (Google's terms, Section 6, 1 Dec 2026; SAFE-53):
//   - read, copy or store agy's sign-in: its keyring entry, ~/.gemini or any token file. Sign-in is
//     agy's own, in the browser; whether someone is signed in is read only from agy's own answers.
//   - start anything but the official, unmodified agy: only the program in Google's installer folder
//     (never one found on the PATH), only while Windows (or macOS) says it is signed by Google and
//     unchanged, checked again whenever the file changes and before every start (verifiedAgy), and only
//     with the exact arguments listed here (agyArgsAllowed), never a permission-skipping or remote flag.
//   - spend money: agy gets only the plain system variables it needs (agyEnv, an allowlist), so no API
//     key or Cloud project reaches it and it can only use the person's own Google plan.

import path from 'node:path'
import { agyHealth, agyProblem, agyProblemWords, type AgyRun, type AgyStatus } from '../shared/googleAgy'
import { linkMacRequirement } from './linkMacTrustCore'

// ---- Where it lives ----

export const AGY_INSTALL_URL = { win32: 'https://antigravity.google/cli/install.ps1', posix: 'https://antigravity.google/cli/install.sh' } as const

export function agyExeName(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'agy.exe' : 'agy'
}

// Google's installers' default folders: %LOCALAPPDATA%\agy\bin\agy.exe; ~/.local/bin/agy.
export function agyInstalledLocations(env: Record<string, string | undefined>, platform: NodeJS.Platform): string[] {
  if (platform === 'win32') {
    const home = env.USERPROFILE || env.HOME || ''
    const local = env.LOCALAPPDATA || (home ? path.win32.join(home, 'AppData', 'Local') : '')
    return local ? [path.win32.join(local, 'agy', 'bin', 'agy.exe')] : []
  }
  const home = env.HOME || ''
  return home ? [path.posix.join(home, '.local', 'bin', 'agy')] : []
}

// The program: only where Google's installer puts it. Never the PATH: a look-alike `agy` earlier on the
// PATH (another package's launcher, or worse) is never picked (security review H1, 10 Dec 2026).
export function findAgy(f: { env: Record<string, string | undefined>; platform: NodeJS.Platform; exists: (file: string) => boolean }): string | null {
  return agyInstalledLocations(f.env, f.platform).find((x) => f.exists(x)) ?? null
}

// ---- What may be started ----

// Flags Evani.App never passes: they would skip the person's own permission answers or run agy
// somewhere other than this computer. The allowlist below already leaves them out; this list is a
// second lock (with one dash too: agy's flag parser takes -flag as --flag).
export const REFUSED_AGY_FLAGS = ['--dangerously-skip-permissions', '--remote-agent', '--remote-control'] as const
const REFUSED_WORDS = ['remote-control', 'mic-serve', 'update', 'install', '--mode', '--yolo', '--approval-mode']

// The only argument lists Evani.App passes (an allowlist): the check, the sign-in, the ACP channel, and
// the headless fallback (`-p <brief>` with these flags only, each value of a fixed shape).
export const AGY_FIXED_ARGS: readonly (readonly string[])[] = [['--version'], ['models'], ['usage', '--json'], ['acp', '--login'], ['acp']]
// A model or conversation id: letters, digits, dots, dashes and underscores only (never a path or an address),
// and a print time limit of at most 3 hours (security re-review L6).
const AGY_MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const AGY_CONVERSATION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/
const AGY_HEADLESS_FLAGS: Record<string, (v: string) => boolean> = {
  '--output-format': (v) => v === 'stream-json',
  '--print-timeout': (v) => /^\d{1,3}m$/.test(v) && Number(v.slice(0, -1)) >= 1 && Number(v.slice(0, -1)) <= 180,
  '--model': (v) => AGY_MODEL.test(v),
  '--conversation': (v) => AGY_CONVERSATION.test(v)
}

export function agyArgsAllowed(args: readonly string[]): boolean {
  const a = args.map((x) => String(x))
  const long = (x: string) => (/^-[A-Za-z]{2,}/.test(x) ? `-${x}` : x)
  const flagLike = a.filter((_x, i) => !(a[0] === '-p' && i === 1)).map(long)
  if (flagLike.some((x) => REFUSED_AGY_FLAGS.some((f) => x === f || x.startsWith(`${f}=`)) || REFUSED_WORDS.some((w) => x === w || x.startsWith(`${w}=`)))) return false
  if (AGY_FIXED_ARGS.some((f) => f.length === a.length && f.every((x, i) => x === a[i]))) return true
  // Headless: `-p <brief>`, the brief never starting with "-" (a flag) or "/" (one of agy's own commands, such as
  // its permission or mode settings), then known flags, each at most once.
  // Third review R2: the brief is first normalised (NFKC: full-width "\uff0f" and "\uff0d" become "/" and "-"), then spaces
  // and invisible or format characters before it don't count, and any dash or slash look-alike counts as one.
  // `!` and `@` are agy's shell and file forms.
  // Combining marks, default-ignorable characters, the Braille blank and the Hangul fillers count as nothing too (review 4 L3).
  const brief = a[1] === undefined ? '' : a[1].normalize('NFKC').replace(/^[\p{White_Space}\p{Cf}\p{Zs}\p{M}\p{Default_Ignorable_Code_Point}\u180e\u2028\u2029\u2800\u3164\u115f\u1160\uffa0]+/u, '')
  if (a[0] !== '-p' || a.length < 2 || !brief || /^[-/\\!@\p{Pd}\u2212\u2215\u2044\u29f8\u29f5\u2571\u2572]/u.test(brief)) return false
  const seen = new Set<string>()
  for (let i = 2; i < a.length; i += 2) {
    const ok = AGY_HEADLESS_FLAGS[a[i]]
    if (!ok || seen.has(a[i]) || i + 1 >= a.length || !ok(a[i + 1])) return false
    seen.add(a[i])
  }
  return true
}

// The program file itself must be called agy(.exe): a different program is never started under its name.
export function agyFileAllowed(file: string, platform: NodeJS.Platform): boolean {
  const base = (platform === 'win32' ? path.win32 : path.posix).basename(String(file ?? ''))
  return platform === 'win32' ? base.toLowerCase() === 'agy.exe' : base === 'agy'
}

// Anything that would make agy spend money or use another sign-in than the person's own Google plan.
// The allowlist below never lets these through; they are named so a later change can't add them.
export const AGY_ENV_REMOVED = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'AGY_ADC_AUTH', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_QUOTA_PROJECT', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_ENTERPRISE'] as const

// agy's environment is an allowlist: the system's own folders, the user's, temp, locale, proxy and
// certificates, the desktop session (so it can open the browser and reach the computer's keyring
// itself), and the test stand-in's own FAKE_AGY* settings. Nothing else of Evani.App's reaches it:
// no other provider's key or token, no Evani.App setting.
const AGY_ENV_KEEP = new Set(
  [
    'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'OS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_ARCHITEW6432', 'NUMBER_OF_PROCESSORS',
    'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USERDOMAIN', 'USER', 'LOGNAME', 'SHELL',
    'LOCALAPPDATA', 'APPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432', 'PUBLIC', 'ALLUSERSPROFILE',
    'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'TZ', 'TERM', '__CF_USER_TEXT_ENCODING',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
    'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_CURRENT_DESKTOP', 'DBUS_SESSION_BUS_ADDRESS', 'BROWSER'
  ].map((k) => k.toUpperCase())
)
const REMOVED_ENV = new Set<string>(AGY_ENV_REMOVED.map((k) => k.toUpperCase()))

export function agyEnv(base: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(base)) {
    const K = k.toUpperCase()
    if (v === undefined || REMOVED_ENV.has(K)) continue
    if (AGY_ENV_KEEP.has(K) || K.startsWith('FAKE_AGY')) out[k] = v
  }
  out.NO_COLOR = '1'
  return out
}

// ---- Installing ----

// Google's own installer: Windows PowerShell with no profile and no prompts, this one script allowed
// to run (the same way Evani.App installs Claude Code and Codex, cliToolsCore.ts); on a Mac, Google's
// shell installer through /bin/bash. It is fetched fresh from antigravity.google over HTTPS each time
// and runs with the person's own rights, after their own Install click; it may add agy to their PATH.
// What it installs is then started only if it passes verifiedAgy (signed by Google, unchanged).
export function agyInstallCommand(platform: NodeJS.Platform, systemRoot?: string): { file: string; args: string[] } {
  if (platform === 'win32') {
    const ps = systemRoot ? path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe'
    return { file: ps, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `$ProgressPreference='SilentlyContinue'; irm ${AGY_INSTALL_URL.win32} | iex`] }
  }
  return { file: '/bin/bash', args: ['-c', `curl -fsSL ${AGY_INSTALL_URL.posix} | bash`] }
}

export function agyInstallError(output: string, code: number | null, timedOut?: boolean): string {
  const o = String(output ?? '')
  if (timedOut) return 'Installing Google’s tool took too long and was stopped. Check your internet connection, then press Try again.'
  if (/Security Halt|hash mismatch|checksum/i.test(o)) return 'Google’s download was damaged on the way, so it wasn’t installed. Press Try again.'
  if (/(could not be resolved|No such host|Unable to connect|actively refused|timed out|network|SSL|Could not resolve host|Failed to connect)/i.test(o)) return 'Couldn’t download Google’s tool. Check your internet connection, then press Try again.'
  if (/(running scripts is disabled|ExecutionPolicy|AuthorizationManager)/i.test(o)) return 'Windows blocked Google’s installer (a script policy on this computer). Ask whoever looks after this computer, then press Try again.'
  if (/(not supported|unsupported).*(architecture|processor|cpu)|AMD64 or ARM64/i.test(o)) return 'Google’s tool doesn’t run on this kind of processor.'
  if (/(not available in your (country|region)|unsupported region)/i.test(o)) return 'Google’s tool isn’t available in your country or region.'
  if (/(Access( to the path .*)? is denied|UnauthorizedAccess|being used by another process|Permission denied)/i.test(o)) return 'The computer wouldn’t let Google’s tool be installed (a file is in use or protected). Close other programs, then press Try again.'
  return `Google’s tool couldn’t be installed${code !== null && code !== 0 ? ` (the installer stopped with code ${code})` : ''}. Press Try again.`
}

// ---- Running it, with the outside world passed in ----

export interface AgyDeps {
  platform: NodeJS.Platform
  env: Record<string, string | undefined>
  exists(file: string): boolean
  // Runs a program to the end with stdin closed (no shell), its output kept apart.
  run(file: string, args: string[], opts: { env: Record<string, string>; timeoutMs: number; onLine?: (line: string) => void; cwd?: string; signal?: AbortSignal }): Promise<AgyRun>
  // Who signed the program, as Windows (Authenticode) or macOS (codesign) reads it: only 'google' runs
  // on Windows and macOS (verifiedAgy). Electron side: src/main/googleAgy.ts identity().
  identity?(file: string): Promise<AgyIdentity>
  // The program file's content: its size and SHA-256, read in full, so any changed byte is checked again
  // whatever its file times say (null: can't tell, so nothing is kept). Electron side: googleAgy.ts fingerprint().
  fingerprint?(file: string): Promise<string | null>
  addToPath?(dir: string): void
  now(): number
  systemRoot?: string
  // A fixed program (a headless test copy's fake agy): used instead of looking.
  fixed?: string | null
}

export const AGY_VERSION_TIMEOUT_MS = 20_000
export const AGY_CHECK_TIMEOUT_MS = 45_000
export const AGY_INSTALL_TIMEOUT_MS = 10 * 60_000

export function locateAgy(d: AgyDeps): string | null {
  if (d.fixed !== undefined) return d.fixed && d.exists(d.fixed) ? d.fixed : null
  return findAgy({ env: d.env, platform: d.platform, exists: d.exists })
}

// ---- Is it Google's own, unchanged program? (SAFE-53; security review H1 and M1, 10 Dec 2026) ----

// google: signed by Google LLC and unchanged (and, on Windows, not some other Google program).
// other-signer: a valid signature, but not Google's. other-program: Google's signature on a program that
// says it is something else (Chrome's helper saved as agy.exe). unsigned: no signature at all. bad: a
// signature that no longer matches the file (it was changed). unknown: the computer couldn't say (a
// self-signed certificate, a time-out, no way to check).
export type AgyIdentity = 'google' | 'other-signer' | 'other-program' | 'unsigned' | 'bad' | 'unknown'

// A certificate subject's fields, read the way Windows writes them: `KEY=value` parts split by commas, a
// value in double quotes may hold commas ("" is a quote). So `CN="Evil, O=Google LLC"` is one CN field,
// never an O field (security re-review L2).
export function dnFields(dn: string): Record<string, string[]> {
  const s = String(dn ?? '')
  const out: Record<string, string[]> = {}
  let i = 0
  while (i < s.length) {
    while (i < s.length && (s[i] === ' ' || s[i] === ',')) i++
    const eq = s.indexOf('=', i)
    if (eq < 0) break
    const key = s.slice(i, eq).trim().toUpperCase()
    i = eq + 1
    while (s[i] === ' ') i++
    let val = ''
    if (s[i] === '"') {
      i++
      while (i < s.length) {
        if (s[i] === '"' && s[i + 1] === '"') {
          val += '"'
          i += 2
        } else if (s[i] === '"') {
          i++
          break
        } else val += s[i++]
      }
      while (i < s.length && s[i] !== ',') i++
    } else {
      const c = s.indexOf(',', i)
      const e = c < 0 ? s.length : c
      val = s.slice(i, e).trim()
      i = e
    }
    ;(out[key] ??= []).push(val)
  }
  return out
}

// Google's own publisher, exactly: one CN and one O, both "Google LLC", in the US.
export function isGoogleSubject(subject: string): boolean {
  const f = dnFields(subject)
  const one = (k: string, v: string) => f[k]?.length === 1 && f[k][0] === v
  return one('CN', 'Google LLC') && one('O', 'Google LLC') && one('C', 'US')
}

// The Windows check, run by Windows PowerShell itself (never a module or profile of the person's: the
// cmdlets by their module's full name, PSModulePath pinned to Windows' own modules, no profile, scripts
// off; security re-review L1). Prints, split by the unit separator (char 31): the signature's status, the
// signer's subject, and the file's own OriginalFilename, InternalName and ProductName.
export const AGY_SIGNATURE_SEPARATOR = '\u001f'
export const AGY_WINDOWS_SIGNATURE_COMMAND =
  '$s = Microsoft.PowerShell.Security\\Get-AuthenticodeSignature -LiteralPath $env:EVANI_AGY_FILE; ' +
  '$v = (Microsoft.PowerShell.Management\\Get-Item -LiteralPath $env:EVANI_AGY_FILE).VersionInfo; $u = [string][char]31; ' +
  '[string]$s.Status + $u + [string]$s.SignerCertificate.Subject + $u + [string]$v.OriginalFilename + $u + [string]$v.InternalName + $u + [string]$v.ProductName'

export function windowsSignatureRun(systemRoot: string, file: string): { file: string; args: string[]; env: Record<string, string> } {
  const root = systemRoot || 'C:\\Windows'
  return {
    file: path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Restricted', '-Command', AGY_WINDOWS_SIGNATURE_COMMAND],
    env: { SystemRoot: root, windir: root, PSModulePath: path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'), EVANI_AGY_FILE: file }
  }
}

// Windows: the check's answer. A Google signature must also be on agy itself: a program whose own names say
// it is something else (and none of them agy or Antigravity) is refused; one with no names at all (a Go
// program often has none) is taken by its signature and its place (security re-review L3).
export function parseWindowsSignature(out: string): AgyIdentity {
  const [status = '', subject = '', ...names] = String(out ?? '').trim().split(AGY_SIGNATURE_SEPARATOR)
  const st = status.trim()
  if (st === 'HashMismatch' || st === 'NotTrusted') return 'bad'
  if (st === 'NotSigned') return 'unsigned'
  if (st !== 'Valid') return 'unknown'
  if (!isGoogleSubject(subject)) return 'other-signer'
  const said = names.map((n) => n.trim()).filter(Boolean)
  if (said.length && !said.some((n) => /(^|[^a-z])agy([^a-z]|$)|antigravity/i.test(n))) return 'other-program'
  return 'google'
}

// Google's Apple developer team (the one that signs Chrome): agy's Mac signature must chain to Apple's
// Developer ID and be from this team, asked of macOS itself with a requirement (security re-review N1),
// the same way Evani.Link's programs are checked (linkMacTrustCore.ts).
export const GOOGLE_APPLE_TEAM = 'EQHXZ8M8AV'

export function macVerifyArgs(file: string): string[] {
  return ['--verify', '--strict', '-R', `=${linkMacRequirement(GOOGLE_APPLE_TEAM)}`, file]
}

// macOS: `codesign --verify --strict -R <Google's Developer ID requirement>`: exit 0 is Google's.
export function parseMacSignature(verify: AgyRun): AgyIdentity {
  if (verify.timedOut) return 'unknown'
  if (verify.code === 0) return 'google'
  const v = `${verify.stdout}\n${verify.stderr}`
  if (/not signed at all/i.test(v)) return 'unsigned'
  if (/modified|invalid signature|sealed resource|a sealed/i.test(v)) return 'bad'
  if (/does not satisfy|requirement/i.test(v)) return 'other-signer'
  return 'unknown'
}

// The readers themselves, with the program runner passed in (main: googleAgy.ts identity(); tests run them
// on real files).
export async function windowsIdentity(run: AgyDeps['run'], systemRoot: string, file: string): Promise<AgyIdentity> {
  const c = windowsSignatureRun(systemRoot, file)
  const r = await run(c.file, c.args, { env: c.env, timeoutMs: 20_000 })
  return r.timedOut || r.code !== 0 ? 'unknown' : parseWindowsSignature(r.stdout)
}

export async function macIdentity(run: AgyDeps['run'], file: string): Promise<AgyIdentity> {
  return parseMacSignature(await run('/usr/bin/codesign', macVerifyArgs(file), { env: { PATH: '/usr/bin:/bin' }, timeoutMs: 20_000 }))
}

// Windows and macOS sign programs: there only Google's signature runs. Elsewhere (Linux) the program
// must still be in Google's installer folder and never carry a broken signature.
const signedPlatform = (p: NodeJS.Platform) => p === 'win32' || p === 'darwin'

// The answer for one exact file on Windows: its path and its content (size and SHA-256 of every byte),
// never its file times or id, which a program running as the person can put back (third review R1:
// SetFileInformationByHandle restores all four NTFS times, change time included). No fingerprint: nothing
// is kept. On macOS nothing is kept either: it is asked of macOS before every start, as Evani.Link's
// programs are. Kept for one minute at most as well, so a burst of runs shares one check.
export const AGY_IDENTITY_KEEP_MS = 60_000
const identityCache = new Map<string, { id: AgyIdentity; at: number }>()
const AGY_FINGERPRINT = /^\d+:[0-9a-f]{64}$/

async function agyFingerprint(d: AgyDeps, file: string): Promise<string | null> {
  const f = await (d.fingerprint?.(file) ?? Promise.resolve(null)).catch(() => null)
  return typeof f === 'string' && AGY_FINGERPRINT.test(f) ? `${file}|${f}` : null
}

async function agyIdentity(d: AgyDeps, file: string): Promise<AgyIdentity | 'stand-in'> {
  if (d.fixed != null && file === d.fixed) return 'stand-in' // a headless test copy's fake (main: only when headless)
  if (!d.identity) return 'unknown'
  const key = d.platform === 'win32' ? await agyFingerprint(d, file) : null
  const hit = key ? identityCache.get(key) : undefined
  // A clock put back (a negative age) counts as expired (review 4 I2).
  const age = hit ? d.now() - hit.at : -1
  if (hit && age >= 0 && age < AGY_IDENTITY_KEEP_MS) return hit.id
  const id = await d.identity(file).catch(() => 'unknown' as const)
  // Only a file whose content stayed exactly the same while it was checked is remembered.
  if (key && (await agyFingerprint(d, file)) === key) {
    if (identityCache.size > 20) identityCache.clear()
    identityCache.set(key, { id, at: d.now() })
  }
  return id
}

export const AGY_CHANGED_WORDS = 'Google’s tool on this computer has been changed since Google signed it, so Evani.App won’t start it. Install it again from Google.'
export const AGY_OTHER_PROGRAM_WORDS = 'The program in Google’s agy folder is signed by Google but says it is a different Google program, so Evani.App won’t start it. Install Google’s tool again, then press Try again.'
export const AGY_NOT_GOOGLES_WORDS = 'Evani.App couldn’t confirm that Google’s tool on this computer is Google’s own, unchanged program (it isn’t signed by Google), so it won’t start it. Install it again from Google, then press Try again.'

// The one gate before anything of agy's is started (the check, the sign-in, its own window, a helper):
// found only in Google's installer folder, named agy, and, on Windows and macOS, signed by Google and
// unchanged. Fails closed: anything the computer can't confirm is not started.
export async function verifiedAgy(d: AgyDeps, known?: string): Promise<{ ok: true; file: string } | { ok: false; status: AgyStatus }> {
  const file = known ?? locateAgy(d)
  if (!file) return { ok: false, status: { phase: 'missing', checkedAt: d.now() } }
  const failed = (error: string) => ({ ok: false as const, status: { phase: 'failed' as const, path: file, checkedAt: d.now(), error } })
  if (!agyFileAllowed(file, d.platform) && d.fixed !== file) return failed('Evani.App won’t start that program: it isn’t Google’s agy.')
  if (known && d.fixed !== file && locateAgy(d) !== file) return failed('Evani.App starts Google’s tool only from Google’s own install folder.')
  const id = await agyIdentity(d, file)
  if (id === 'stand-in' || id === 'google') return { ok: true, file }
  if (id === 'bad') return failed(AGY_CHANGED_WORDS)
  if (!signedPlatform(d.platform)) return { ok: true, file }
  if (id === 'other-program') return failed(AGY_OTHER_PROGRAM_WORDS)
  return failed(AGY_NOT_GOOGLES_WORDS)
}

// One run of agy itself: its name, its exact arguments, its identity (checked again before every
// start), and an allowlisted environment. Never throws.
export async function runAgy(d: AgyDeps, file: string, args: string[], timeoutMs: number, onLine?: (line: string) => void, o: { cwd?: string; signal?: AbortSignal } = {}): Promise<AgyRun> {
  if (!agyFileAllowed(file, d.platform) && d.fixed !== file) return { code: null, stdout: '', stderr: 'refused: not Google’s agy program' }
  if (!agyArgsAllowed(args)) return { code: null, stdout: '', stderr: 'refused: a flag Evani.App never passes' }
  const v = await verifiedAgy(d, file)
  if (!v.ok) return { code: null, stdout: '', stderr: `refused: ${v.status.error ?? 'not Google’s own program'}` }
  try {
    return await d.run(file, args, { env: agyEnv(d.env), timeoutMs, onLine, ...(o.cwd ? { cwd: o.cwd } : {}), ...(o.signal ? { signal: o.signal } : {}) })
  } catch (e) {
    return { code: null, stdout: '', stderr: (e as Error)?.message ?? String(e) }
  }
}

// Is the program on this computer, Google's own and unchanged, signed in and answering?
export async function checkAgy(d: AgyDeps): Promise<AgyStatus> {
  const v = await verifiedAgy(d)
  if (!v.ok) return v.status
  const file = v.file
  const version = await runAgy(d, file, ['--version'], AGY_VERSION_TIMEOUT_MS)
  if (agyProblem(version)) return agyHealth({ path: file, version, models: version, usage: version, now: d.now() })
  const [models, usage] = await Promise.all([runAgy(d, file, ['models'], AGY_CHECK_TIMEOUT_MS), runAgy(d, file, ['usage', '--json'], AGY_CHECK_TIMEOUT_MS)])
  return agyHealth({ path: file, version, models, usage, now: d.now() })
}

const installLine = (raw: string): string | null => {
  const line = raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\s+/g, ' ').trim()
  if (!line || line.length < 3 || /^(At line:|At .*:\d+ char:|\+ |CategoryInfo|FullyQualifiedErrorId|~~~)/i.test(line)) return null
  return line.length > 140 ? `${line.slice(0, 137)}…` : line
}

// Google's installer, then the check. Only ever called from the person's own Install click.
export async function installAgy(d: AgyDeps, update: (s: AgyStatus) => void): Promise<AgyStatus> {
  const startedAt = d.now()
  update({ phase: 'installing', startedAt, line: 'Downloading Google’s tool from antigravity.google…' })
  const cmd = agyInstallCommand(d.platform, d.systemRoot)
  let r: AgyRun
  try {
    r = await d.run(cmd.file, cmd.args, {
      env: agyEnv(d.env),
      timeoutMs: AGY_INSTALL_TIMEOUT_MS,
      onLine: (raw) => {
        const line = installLine(raw)
        if (line) update({ phase: 'installing', startedAt, line })
      }
    })
  } catch (e) {
    r = { code: null, stdout: '', stderr: (e as Error)?.message ?? String(e) }
  }
  if (r.code !== 0 || r.timedOut) {
    const s: AgyStatus = { phase: 'failed', error: agyInstallError(`${r.stdout}\n${r.stderr}`, r.code, r.timedOut) }
    update(s)
    return s
  }
  update({ phase: 'checking', startedAt, line: 'Checking Google’s tool runs…' })
  const found = locateAgy(d)
  if (found) d.addToPath?.((d.platform === 'win32' ? path.win32 : path.posix).dirname(found))
  const s = await checkAgy(d)
  const out: AgyStatus = s.phase === 'missing' ? { phase: 'failed', error: 'Google’s installer finished, but its tool isn’t where it should be. Press Try again.' } : s
  update(out)
  return out
}

// ---- Signing in ----

// agy's own sign-in (`agy acp --login`): agy opens Google's page in the browser and keeps what it
// gets in the computer's own keyring; Evani.App only sees whether agy says it's signed in afterwards.
export const AGY_LOGIN_ARGS = ['acp', '--login'] as const
export const AGY_LOGIN_TIMEOUT_MS = 10 * 60_000
// While the person signs in: one light question (`agy models`) every 20 s, the full check only once it
// says signed in (security review L5: never a quota poll every few seconds).
export const AGY_LOGIN_POLL_MS = 20_000

// A sign-in page agy printed (when it couldn't open the browser itself): only Google's own sign-in
// pages, never any other address it printed.
export function agyLoginUrl(text: string): string | null {
  const m = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/.exec(String(text ?? ''))
  return m ? m[0] : null
}

export interface AgyLoginDeps extends AgyDeps {
  // Starts the sign-in program (stdin closed). Returns a way to stop it and to learn when it ends.
  startLogin(file: string, args: string[], env: Record<string, string>, onText: (t: string) => void): { stop(): void; ended: Promise<number | null> }
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(h: unknown): void
}

export interface AgyLogin {
  cancel(): void
  done: Promise<AgyStatus>
}

export function signInAgy(d: AgyLoginDeps, update: (s: AgyStatus) => void): AgyLogin {
  let cancel = () => {}
  const done = (async (): Promise<AgyStatus> => {
    // The same gate as every other start: a program the check calls changed or not Google's is never
    // started for a sign-in either (security review M1).
    const gate = await verifiedAgy(d)
    if (!gate.ok) {
      update(gate.status)
      return gate.status
    }
    const file = gate.file
    const before = await checkAgy(d)
    if (before.phase === 'ready' || before.phase === 'limit') return before
    const again = await verifiedAgy(d, file)
    if (!again.ok) {
      update(again.status)
      return again.status
    }
    const startedAt = d.now()
    update({ ...before, phase: 'signing-in', startedAt, line: 'Finish signing in with your Google account on the page that opened in your browser.' })
    return new Promise<AgyStatus>((resolve) => {
      let finished = false
      let pollTimer: unknown = null
      let login: { stop(): void; ended: Promise<number | null> } | null = null
      const end = (s: AgyStatus) => {
        if (finished) return
        finished = true
        if (pollTimer) d.clearTimeout(pollTimer)
        d.clearTimeout(limit)
        try {
          login?.stop()
        } catch {
          // Already ended.
        }
        update(s)
        resolve(s)
      }
      const limit = d.setTimeout(() => end({ phase: 'signed-out', path: file, error: 'Sign-in took too long and was stopped. Press Sign in to try again.' }), AGY_LOGIN_TIMEOUT_MS)
      cancel = () => end({ phase: 'signed-out', path: file, error: 'Sign-in cancelled.' })
      if (!agyArgsAllowed([...AGY_LOGIN_ARGS]) || (!agyFileAllowed(file, d.platform) && d.fixed !== file)) return end({ phase: 'failed', path: file, error: 'Evani.App won’t start that program.' })
      try {
        login = d.startLogin(file, [...AGY_LOGIN_ARGS], agyEnv(d.env), (t) => {
          const url = agyLoginUrl(t)
          if (url && !finished) update({ phase: 'signing-in', path: file, startedAt, line: 'Open Google’s sign-in page to finish.', loginUrl: url })
        })
      } catch (e) {
        return end({ phase: 'failed', path: file, error: `Google’s sign-in couldn’t start (${(e as Error).message}).` })
      }
      const poll = () => {
        pollTimer = d.setTimeout(async () => {
          if (finished) return
          const light = await runAgy(d, file, ['models'], AGY_CHECK_TIMEOUT_MS)
          if (finished) return
          if (agyProblem(light) !== 'auth') {
            const s = await checkAgy(d)
            if (s.phase === 'ready' || s.phase === 'limit') return end(s)
          }
          poll()
        }, AGY_LOGIN_POLL_MS)
      }
      poll()
      void login.ended.then(async () => {
        if (finished) return
        const s = await checkAgy(d)
        if (s.phase === 'ready' || s.phase === 'limit') return end(s)
        end({ ...s, phase: s.phase === 'signed-out' ? 'signed-out' : s.phase, error: s.error ?? 'Sign-in didn’t finish. Try again, or sign in in Google’s own window.' })
      })
    })
  })()
  return { cancel: () => cancel(), done }
}

// The fallback: agy's own screen in a window of its own, where the person picks "Google OAuth".
// Visible on purpose: it is the person's sign-in, started by their own click, only after verifiedAgy.
// Windows: agy itself, in a console of its own (no cmd.exe in between); macOS: Terminal opens it.
export function agyTerminalSignIn(file: string, platform: NodeJS.Platform): { file: string; args: string[]; ownConsole: boolean } {
  if (platform === 'win32') return { file, args: [], ownConsole: true }
  if (platform === 'darwin') return { file: '/usr/bin/open', args: ['-a', 'Terminal', file], ownConsole: false }
  return { file: 'x-terminal-emulator', args: ['-e', file], ownConsole: false }
}

export { agyProblemWords }
