// "Set up computer control": the pinned Cua Driver release and the checks it
// must pass before Evani.App uses it. No Electron here, so tests run it in Node
// with a stubbed download (cuaDriver.ts wires the real one).
//
// Cua Driver (trycua/cua, MIT) is the program that clicks and types in desktop
// apps in the background, without moving your pointer. Evani.App downloads ONE
// pinned release from the official GitHub release page, on your click, and:
//   1. hashes the zip while it downloads (SHA256);
//   2. checks that hash against the release's own SHA256SUMS file AND the value
//      pinned below: any mismatch, or a missing line, and nothing is installed;
//   3. unpacks it with Windows' own tar.exe into Evani.App's profile folder
//      (desktop-control/driver/<version>), never PATH, never system-wide, no
//      scheduled task or service (the official installer adds those: unused);
//   4. checks every .exe carries a valid Authenticode signature from
//      "Cua AI, Inc." (what the official installer checks too).
// It never runs a downloaded script (no `irm | iex`).

export interface PinnedAsset {
  name: string
  url: string
  bytes: number
  sha256: string
}

export interface PinnedRelease {
  version: string
  tag: string
  pageUrl: string
  sumsUrl: string
  signer: RegExp
  assets: Record<'x64' | 'arm64', PinnedAsset>
}

const BASE = 'https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.34.0/'

// The newest stable Windows release that publishes SHA256SUMS (read from the
// official release page on 2026-10-08). GitHub labels it "Pre-release" only to
// keep the monorepo's "Latest" badge on another package.
export const CUA_RELEASE: PinnedRelease = {
  version: '0.34.0',
  tag: 'cua-driver-rs-v0.34.0',
  pageUrl: 'https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.34.0',
  sumsUrl: `${BASE}SHA256SUMS`,
  signer: /CN="?Cua AI, Inc\."?/,
  assets: {
    x64: {
      name: 'cua-driver-rs-0.34.0-windows-x86_64.zip',
      url: `${BASE}cua-driver-rs-0.34.0-windows-x86_64.zip`,
      bytes: 29_900_000,
      sha256: 'f96cc1632bc88e6f268eab745277c1fc302bb0f7d123e04373e35afecad6439f'
    },
    arm64: {
      name: 'cua-driver-rs-0.34.0-windows-arm64.zip',
      url: `${BASE}cua-driver-rs-0.34.0-windows-arm64.zip`,
      bytes: 28_100_000,
      sha256: 'bc07c7569456fb50a8c976209ceb09586f399af4391feb668b807a11abbd20e6'
    }
  }
}

// Only from these hosts (GitHub's release links redirect to its download host).
export const ALLOWED_HOSTS = ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']

export function assetFor(arch: string, release: PinnedRelease = CUA_RELEASE): PinnedAsset | null {
  if (arch === 'x64') return release.assets.x64
  if (arch === 'arm64') return release.assets.arm64
  return null
}

// "<sha256>  <file>" lines (also "*<file>", binary mode). Unknown lines are skipped.
export function parseSums(text: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(\S.*?)\s*$/.exec(raw.trim())
    if (m) out.set(m[2], m[1].toLowerCase())
  }
  return out
}

export type VerifyResult = { ok: true } | { ok: false; reason: string }

// The downloaded zip's hash must match BOTH the release's SHA256SUMS line and the pinned value.
export function verifyAsset(o: { asset: PinnedAsset; actualSha256: string; sumsText: string }): VerifyResult {
  const actual = String(o.actualSha256 ?? '').toLowerCase()
  const listed = parseSums(o.sumsText).get(o.asset.name)
  if (!listed) return { ok: false, reason: `The release's checksum list doesn't mention ${o.asset.name}, so it can't be checked.` }
  if (listed !== o.asset.sha256.toLowerCase()) return { ok: false, reason: "The release's checksum list doesn't match the version Evani.App expects." }
  if (actual !== listed) return { ok: false, reason: "The download doesn't match the release's checksum (it may be damaged or changed)." }
  return { ok: true }
}

export interface SignatureInfo {
  file: string
  status: string // Get-AuthenticodeSignature's Status: "Valid", "NotSigned", "HashMismatch", ...
  subject: string // the signer certificate's subject
}

// `Get-AuthenticodeSignature` lines: "<status>|<subject>|<file>".
export function parseSignatures(text: string): SignatureInfo[] {
  const out: SignatureInfo[] = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const parts = line.trim().split('|')
    if (parts.length >= 3 && parts[2]) out.push({ status: parts[0], subject: parts[1], file: parts.slice(2).join('|') })
  }
  return out
}

export function verifySignatures(sigs: SignatureInfo[], release: PinnedRelease = CUA_RELEASE): VerifyResult {
  if (!sigs.length) return { ok: false, reason: 'No programs were found in the download.' }
  if (!sigs.some((s) => /(^|[\\/])cua-driver\.exe$/i.test(s.file))) return { ok: false, reason: 'The download has no cua-driver.exe.' }
  for (const s of sigs) {
    const name = s.file.split(/[\\/]/).pop()
    if (s.status !== 'Valid') return { ok: false, reason: `${name} isn't validly signed (${s.status}).` }
    if (!release.signer.test(s.subject)) return { ok: false, reason: `${name} is signed by someone other than Cua AI, Inc.` }
  }
  return { ok: true }
}

export function signatureScript(dir: string): string {
  const lit = dir.replace(/'/g, "''")
  return [
    "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'",
    // Every program and library in the zip (.exe, .dll and the .node add-on) must be signed by Cua AI.
    `foreach ($f in Get-ChildItem -LiteralPath '${lit}' -Recurse -File | Where-Object { @('.exe', '.dll', '.node') -contains $_.Extension.ToLower() }) {`,
    '  $s = Get-AuthenticodeSignature -FilePath $f.FullName',
    "  $subj = if ($s.SignerCertificate) { $s.SignerCertificate.Subject } else { '' }",
    "  [Console]::Out.WriteLine([string]$s.Status + '|' + $subj + '|' + $f.FullName)",
    '}'
  ].join('\n')
}

// ---- Where it lives ----

export interface DriverPaths {
  root: string // <userData>/desktop-control
  driverDir: string // <root>/driver/<version>
  exe: string
  marker: string // installed.json, written last: present means checked and complete
  downloads: string // temporary downloads (removed after)
}

export function driverPaths(userData: string, release: PinnedRelease = CUA_RELEASE, sep = '\\'): DriverPaths {
  const root = [userData, 'desktop-control'].join(sep)
  const driverDir = [root, 'driver', release.version].join(sep)
  return { root, driverDir, exe: [driverDir, 'cua-driver.exe'].join(sep), marker: [driverDir, 'installed.json'].join(sep), downloads: [root, 'downloads'].join(sep) }
}

// ---- The setup run ----

export type SetupStage = 'idle' | 'downloading' | 'checking' | 'installing' | 'ready' | 'failed'

export interface SetupStatus {
  stage: SetupStage
  text: string // plain words for Settings
  percent?: number
}

export interface SetupDeps {
  arch: string
  fetchText(url: string): Promise<string>
  // Streams url to file, hashing as it goes. Refuses other hosts and sizes over maxBytes.
  download(url: string, file: string, o: { maxBytes: number; onProgress(bytes: number): void }): Promise<{ sha256: string; bytes: number }>
  extract(zip: string, dir: string): Promise<void>
  signatures(dir: string): Promise<SignatureInfo[]>
  mkdir(dir: string): Promise<void>
  remove(path: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  writeFile(file: string, text: string): Promise<void>
  exists(path: string): boolean
  now(): number
  onStatus(s: SetupStatus): void
  join(...parts: string[]): string
}

export type SetupResult = { ok: true; exe: string } | { ok: false; reason: string }

export async function runSetup(deps: SetupDeps, paths: DriverPaths, release: PinnedRelease = CUA_RELEASE): Promise<SetupResult> {
  const fail = async (reason: string, cleanup: string[] = []): Promise<SetupResult> => {
    for (const p of cleanup) await deps.remove(p).catch(() => undefined)
    deps.onStatus({ stage: 'failed', text: `Setup stopped: ${reason} Nothing was installed.` })
    return { ok: false, reason }
  }
  const asset = assetFor(deps.arch, release)
  if (!asset) return fail("this PC's processor type isn't supported.")
  const zip = deps.join(paths.downloads, asset.name)
  const stage = `${paths.driverDir}.partial`
  try {
    deps.onStatus({ stage: 'downloading', text: 'Getting the checksum list from the official release…' })
    const sumsText = await deps.fetchText(release.sumsUrl)
    // Checked before downloading 30 MB: the list itself must agree with the pinned value.
    const listed = parseSums(sumsText).get(asset.name)
    if (!listed || listed !== asset.sha256) return fail("the release's checksum list doesn't match the version Evani.App expects.")
    await deps.mkdir(paths.downloads)
    deps.onStatus({ stage: 'downloading', text: 'Downloading Cua Driver (about 30 MB)…', percent: 0 })
    const got = await deps.download(asset.url, zip, {
      maxBytes: Math.ceil(asset.bytes * 1.2),
      onProgress: (bytes) => deps.onStatus({ stage: 'downloading', text: 'Downloading Cua Driver (about 30 MB)…', percent: Math.min(99, Math.round((bytes / asset.bytes) * 100)) })
    })
    deps.onStatus({ stage: 'checking', text: 'Checking the download is genuine…' })
    const check = verifyAsset({ asset, actualSha256: got.sha256, sumsText })
    if (!check.ok) return fail(check.reason, [zip])
    deps.onStatus({ stage: 'installing', text: 'Unpacking into Evani.App’s own folder…' })
    await deps.remove(stage).catch(() => undefined)
    await deps.mkdir(stage)
    await deps.extract(zip, stage)
    deps.onStatus({ stage: 'checking', text: 'Checking the programs are signed by Cua AI…' })
    const sigs = await deps.signatures(stage)
    const sig = verifySignatures(sigs, release)
    if (!sig.ok) return fail(sig.reason, [zip, stage])
    // The release zip holds one folder (cua-driver-rs-<v>-<arch>\cua-driver.exe);
    // that folder's contents become the driver folder.
    const exeFile = sigs.find((s) => /(^|[\\/])cua-driver\.exe$/i.test(s.file))?.file ?? ''
    const content = contentRoot(stage, exeFile)
    if (!content) return fail('the download is laid out unexpectedly.', [zip, stage])
    await deps.remove(paths.driverDir).catch(() => undefined)
    await deps.rename(content, paths.driverDir)
    if (content !== stage) await deps.remove(stage).catch(() => undefined)
    await deps.remove(zip).catch(() => undefined)
    if (!deps.exists(paths.exe)) return fail('the download has no cua-driver.exe.', [paths.driverDir])
    // Written last: its presence means every check passed and the files are complete.
    await deps.writeFile(paths.marker, JSON.stringify({ version: release.version, asset: asset.name, sha256: got.sha256, installedAt: deps.now() }, null, 2))
    deps.onStatus({ stage: 'ready', text: `Computer control is set up (Cua Driver ${release.version}).` })
    return { ok: true, exe: paths.exe }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return fail(`it couldn't finish (${msg.replace(/[.\s]+$/, '')}).`, [zip, stage])
  }
}

// The folder inside the unpacked zip that holds cua-driver.exe: the unpack
// folder itself, or one folder directly in it. Anything deeper (or outside) is
// refused, so a strange zip can't pick where files go.
export function contentRoot(stage: string, exeFile: string): string | null {
  const norm = (p: string) => p.replace(/\//g, '\\').replace(/\\+/g, '\\')
  const base = norm(stage).replace(/\\$/, '')
  const file = norm(exeFile)
  if (!file.toLowerCase().startsWith(`${base.toLowerCase()}\\`)) return null
  const parts = file.slice(base.length + 1).split('\\')
  if (parts.length === 1) return stage
  if (parts.length === 2 && parts[0] && parts[0] !== '..' && parts[0] !== '.') return `${stage}\\${parts[0]}`
  return null
}

// Installed means: the marker (written last, after every check) and the exe are both there.
export function isInstalled(paths: DriverPaths, exists: (p: string) => boolean): boolean {
  return exists(paths.marker) && exists(paths.exe)
}

export function hostAllowed(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && ALLOWED_HOSTS.includes(u.hostname)
  } catch {
    return false
  }
}
