// E.Mesh's own files on a PC that has none yet, and an E.Mesh already on the PC (the Evani Bible's TOOL-47; the owner,
// 2026-12-08, in the EVANI.Mesh chat: "it's one install for the whole of the application", "it should be able to download it
// and install it", "take it directly from GitHub"; 2026-12-09: "I want the same setup as out cusotmers"). This file is the plain,
// pure part:
//
//   - where Install may download E.Mesh's files from: only the archive of the one commit pinned when Evani.App was built
//     (src/shared/emeshSourcePin.ts, written and re-proven only by scripts/emesh-tab-vendor.mjs), on GitHub's archive host, over
//     HTTPS (archiveUrl); nothing a page, setting, project file or agent says can change it;
//   - the plain words for each way getting them can fail (fetchWords), which the tab shows with a Retry, and the words that say
//     where a download goes and how big it is before anything is downloaded (downloadWords, freshOfferWords);
//   - the pure parts of the proof a project folder must give before Install or Start uses it as E.Mesh's folder: its git
//     origin is E.Mesh's own repository (originOf, sameSource), and it isn't in a temporary, downloads, synced, shared or
//     recycled place (riskyPlaceProblem) or inside another project (insideAnother). The checks on disk: emeshAdoptCore.ts.
//
// Pure: no Node, no Electron.

export const FETCH_REASONS = ['no-source', 'offline', 'no-access', 'bad-download', 'folder-not-empty', 'fetch-failed', 'stopped'] as const
export type FetchReason = (typeof FETCH_REASONS)[number]

/** The pinned version (src/shared/emeshSourcePin.ts). */
export interface SourcePin {
  commit: string
  tree: string
  files: number
  bytes: number
  archiveBytes: number
}

/**
 * Whether this version may download E.Mesh at all: yes (the owner, 2026-12-09: "I want the same setup as out cusotmers").
 * Only the commit pinned and proven when Evani.App was built is ever downloaded (src/shared/emeshSourcePin.ts; the build check,
 * scripts/emesh-tab-vendor.mjs verifySourcePin, re-proves it before a build ships), and only on the owner's own click. Set to
 * false to switch the download off again whatever a pin says (docs/emesh-download.md).
 */
export const DOWNLOAD_IN_THIS_VERSION = true as const

/**
 * Whether this build's E.Mesh download is switched on: only for a whole pin (pinReady), and only while
 * DOWNLOAD_IN_THIS_VERSION is on. Off (a build with the "none" pin): Install downloads nothing and says so, and an E.Mesh
 * already on the PC is still used. The service asks this before it plans a download (emeshService.ts fetchReady), and
 * fetchEmesh asks it again before anything is fetched.
 */
export function downloadOn(pin: Partial<SourcePin> | null | undefined): pin is SourcePin {
  return DOWNLOAD_IN_THIS_VERSION && pinReady(pin)
}

/** GitHub's archive host: the only host Install ever downloads E.Mesh's files from (no redirects are followed). */
export const ARCHIVE_HOST = 'codeload.github.com'

/** The files that say a folder is E.Mesh's (as E.Mesh's own fetch checks them: its tools/emesh-fetch.mjs REQUIRED). */
export const EMESH_REQUIRED_FILES = ['emesh.cmd', 'backend/emesh/launcher.py', 'setup/setup.py', 'tab/manifest.json'] as const

/** The progress text while Install gets E.Mesh's files (the tab's install card shows it). */
export const FETCH_TEXT = 'Getting E.Mesh’s files'
/** E.Mesh's own install has seven steps; getting its files is step 0 before them. */
export const FETCH_STEPS = 7

/** A GitHub repository's address, https://github.com/<owner>/<name>[.git][/] only (null: not one). */
export function parseRepo(url: unknown): { owner: string; name: string } | null {
  if (typeof url !== 'string') return null
  const m = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/.exec(url.trim())
  if (!m || m[2] === '.' || m[2] === '..') return null
  return { owner: m[1], name: m[2] }
}

/** Whether a pin names one real version: a full commit id and a tree hash (an empty pin: not set up in this version). */
export function pinReady(pin: Partial<SourcePin> | null | undefined): pin is SourcePin {
  return (
    !!pin &&
    typeof pin.commit === 'string' &&
    /^[0-9a-f]{40}$/.test(pin.commit) &&
    typeof pin.tree === 'string' &&
    /^[0-9a-f]{64}$/.test(pin.tree) &&
    Number.isInteger(pin.files) &&
    (pin.files as number) > 0 &&
    Number.isInteger(pin.bytes) &&
    (pin.bytes as number) >= 0
  )
}

/** The one address Install downloads from: GitHub's archive of the pinned commit (null: no usable repository or commit). */
export function archiveUrl(repo: string, commit: string): string | null {
  const r = parseRepo(repo)
  if (!r || !/^[0-9a-f]{40}$/.test(commit)) return null
  return `https://${ARCHIVE_HOST}/${r.owner}/${r.name}/zip/${commit}`
}

/**
 * A git remote's address as owner/name on github.com (https, ssh or scp-like form), lower-cased (null: not GitHub, or it carries
 * a user name or password, a port, a query or anything else).
 */
export function githubRepoOf(url: unknown): string | null {
  if (typeof url !== 'string') return null
  const s = url.trim()
  const forms = [
    /^https:\/\/github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/,
    /^ssh:\/\/git@github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/,
    /^git@github\.com:([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/
  ]
  for (const f of forms) {
    const m = f.exec(s)
    if (m && m[2] !== '.' && m[2] !== '..') return `${m[1]}/${m[2]}`.toLowerCase()
  }
  return null
}

/** Whether a git remote's address is E.Mesh's own repository (the pinned one), in any of git's forms. */
export function sameSource(url: unknown, repo: string): boolean {
  const r = parseRepo(repo)
  const got = githubRepoOf(url)
  return !!r && !!got && got === `${r.owner}/${r.name}`.toLowerCase()
}

/**
 * The address of the remote "origin" in a git config file's text (read as text: git is never run in a folder found by its
 * name). Null when there is none, or more than one different one (an include or a second section can't change the answer
 * silently: anything unclear is no answer).
 */
export function originOf(configText: unknown): string | null {
  if (typeof configText !== 'string' || configText.length > 64 * 1024) return null
  let inOrigin = false
  const urls: string[] = []
  for (const raw of configText.split(/\r?\n/)) {
    const line = raw.replace(/^﻿/, '').trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const sec = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line)
    if (sec) {
      inOrigin = sec[1].toLowerCase() === 'remote' && sec[2] === 'origin'
      continue
    }
    if (line.startsWith('[')) {
      inOrigin = false // a section form this reader doesn't know: not origin
      continue
    }
    if (!inOrigin) continue
    const kv = /^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/.exec(line)
    if (!kv || kv[1].toLowerCase() !== 'url') continue
    let v = kv[2].trim()
    if (/^"(.*)"$/.test(v)) v = v.slice(1, -1)
    else v = v.replace(/\s[#;].*$/, '').trim()
    urls.push(v)
  }
  if (!urls.length) return null
  return urls.every((u) => u === urls[0]) ? urls[0] : null
}

const norm = (p: string): string => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
const under = (dir: string, base: string | undefined): boolean => {
  if (typeof base !== 'string' || !/^[A-Za-z]:\\./.test(base.replace(/\//g, '\\'))) return false
  const d = norm(dir)
  const b = norm(base)
  return d === b || d.startsWith(`${b}\\`)
}
// Folder names that are synced, shared, recycled or downloads wherever they are on a path (temporary folders: by their place):
// the sync services' own default folder names (OneDrive, Dropbox, Google Drive with its "Shared drives", "Other computers" and
// shortcut targets on its own drive letter, iCloud, Box, Nextcloud, ownCloud, Seafile, Syncthing's "Sync", MEGA, pCloud,
// Synology Drive, Tresorit, Resilio Sync, Proton Drive, Creative Cloud Files, Yandex.Disk).
// A sync folder the owner renamed can't be told by its name; mapped network and subst drives are refused by the real-path check
// (emeshFolderProblem). TOOL-47 says "a known synced folder".
const RISKY_SEGMENT =
  /^(?:onedrive(?: - .*)?|dropbox(?: \(.*\))?|google ?drive|my drive|shared drives|other computers|\.shortcut-targets-by-id|icloud ?drive|iclouddrive|icloud|box|box sync|box drive|nextcloud|owncloud|seafile|seadrive|sync|syncthing|mega|megasync|mega downloads|pcloud(?: ?drive)?|synology ?drive|tresorit(?: drive)?|resilio sync|proton ?drive(?: .*)?|creative cloud files(?: .*)?|yandex\.?disk|\$recycle\.bin|recycler|downloads)$/i

/**
 * Why a folder found by its name can't be taken as E.Mesh's without the owner choosing it in Settings (null: its place is
 * fine): anything someone else can put files in or change, or that is thrown away: a temporary folder, Downloads, a known
 * synced folder (RISKY_SEGMENT), the recycle bin.
 */
export function riskyPlaceProblem(dir: string, env: Record<string, string | undefined>): string | null {
  const bases = [env.TEMP, env.TMP, env.LOCALAPPDATA && `${env.LOCALAPPDATA}\\Temp`, env.SystemRoot && `${env.SystemRoot}\\Temp`, env.USERPROFILE && `${env.USERPROFILE}\\Downloads`, env.OneDrive, env.OneDriveConsumer, env.OneDriveCommercial]
  if (bases.some((b) => under(dir, b || undefined))) return 'it is in a temporary, downloads or synced folder'
  const parts = dir.replace(/\//g, '\\').split('\\').filter(Boolean).slice(1) // after the drive
  if (parts.some((p) => RISKY_SEGMENT.test(p))) return 'it is in a temporary, downloads, synced or shared folder'
  return null
}

/** Whether `dir` is inside another of the projects (a project folder inside another project is that project's files). */
export function insideAnother(dir: string, projectPaths: readonly string[]): boolean {
  const d = norm(dir)
  return projectPaths.some((p) => typeof p === 'string' && !!p.trim() && norm(p) !== d && d.startsWith(`${norm(p)}\\`))
}

/**
 * A folder for the words: its own name and the folder it is in ("EVANI.Mesh (in VibeArea)", "EVANI.Mesh (on D:)"), so two
 * folders of the same name can be told apart without the page getting a full path (the review's M2).
 */
export function folderLabel(dir: string): string {
  const parts = String(dir ?? '')
    .replace(/[\\/]+$/, '')
    .split(/[\\/]+/)
    .filter(Boolean)
  const name = parts[parts.length - 1] || String(dir ?? '')
  if (parts.length < 2) return name
  const parent = parts[parts.length - 2]
  return /^[A-Za-z]:$/.test(parent) ? `${name} (on ${parent.toUpperCase()})` : `${name} (in ${parent})`
}

/** Where a download puts E.Mesh, in plain words: always E.Mesh's own default folder (chooseEmeshDir's default). */
export const EMESH_HOME_WORDS = 'E.Mesh’s own folder on this PC (AppData › Local › E.Mesh in your user folder)'

/** The other choice beside an E.Mesh already on this PC: a fresh copy, as customers get it (Settings › Tabs › E.Mesh). */
export const FRESH_HINT = 'To use a fresh copy instead, the way customers get E.Mesh, click Use a fresh copy instead in Settings › Tabs › E.Mesh.'

/**
 * The status words when an E.Mesh already on this PC will be used on the owner's click (its folderLabel: no full path), and,
 * when this build can download E.Mesh into its own empty folder, the other choice (FRESH_HINT).
 */
export const adoptWords = (label: string, fresh = false): string =>
  `E.Mesh is already on this PC, in your project folder ${label}. Click Install to use it.${fresh ? ` ${FRESH_HINT}` : ''}`

const mbOf = (bytes: number): number => (Number.isFinite(bytes) && bytes > 0 ? Math.max(1, Math.round(bytes / (1024 * 1024))) : 0)

/**
 * The status words when Install will first download E.Mesh's files (its pinned size, when known): where they come from and
 * where they go, before any click.
 */
export function downloadWords(bytes: number): string {
  const mb = mbOf(bytes)
  return `E.Mesh is not installed on this PC yet. Install downloads it the way customers get it: E.Mesh’s files${mb ? ` (about ${mb} MB)` : ''} from its GitHub page into ${EMESH_HOME_WORDS}; then its own install there downloads its tools and model files from their makers’ own sites.`
}

/**
 * The model files taken from the E.Mesh copy already on this PC instead of downloaded again (src/main/emeshWeightsCore.ts):
 * that copy's folderLabel, how big they are (in GB) and what is then left to download (emeshService.ts reuseSizeWords).
 */
export interface ReuseNote {
  label: string
  gb: number
  left: string
}

/**
 * Said on every first Install click that would download E.Mesh (the owner's card, 2026-12-09: "Yes, ship it with a clear notice"):
 * four of the parts its install puts on the PC are licensed for non-commercial use only (docs/emesh-download.md, Licences).
 * Two short sentences; DINOv3 allows commercial use with conditions and is not named.
 */
export const NONCOMMERCIAL_NOTICE =
  'Please note: four parts of this install are for non-commercial use only: NVIDIA’s two texture tools (nvdiffrast and nvdiffrec_render), NVIDIA’s mesh search tool (cubvh, bundled inside the CuMesh mesh clean-up add-on) and the RMBG-2.0 background remover. Using E.Mesh for paid work is at your own risk until those parts are replaced.'

/**
 * E.Mesh's AMD path (hardware_spec.json gpu.amd, status "test"), said wherever Install is offered on a card on its list: that it is
 * an early test, and the driver it needs (the spec's own words).
 */
export const amdTestWords = (card: string, driverWords?: string): string =>
  `This PC’s ${card || 'AMD graphics card'} gets E.Mesh’s AMD path: an early test version, not yet tried on a real AMD card, so it may not work first time.${driverWords ? ` It needs ${driverWords}.` : ''}`

/**
 * The AMD path's licence note, said on its first Install click in place of NONCOMMERCIAL_NOTICE (E.Mesh's hardware_spec.json
 * gpu.amd.noncommercial_parts is empty): none of the four parts is installed or used there. The NVIDIA-only wheels come inside
 * the pinned TRELLIS.2 download but are never installed (the security review of a79bf84, its m4: "downloaded but unused").
 */
export const AMD_LICENCE_NOTICE =
  'None of the four non-commercial parts of the NVIDIA install is used on this AMD path: NVIDIA’s texture and mesh tools come inside the 3D maker’s download but are never installed, and the RMBG-2.0 background remover isn’t downloaded (BiRefNet, under the MIT licence, takes its place).'

/**
 * The answer to the first Install click when Install would download E.Mesh: what is downloaded, from where, into which folder,
 * and the install's size (installSizeWords), the non-commercial notice (NONCOMMERCIAL_NOTICE), before anything is downloaded; with `reuse`, also that the model files are copied
 * from the owner's own E.Mesh copy (each checked first, nothing there changed) and how much is then left to download. The
 * download starts only on the next Install click.
 */
export function freshOfferWords(bytes: number, size: string, reuse: ReuseNote | null = null, amd: { card: string; driverWords?: string } | null = null): string {
  const mb = mbOf(bytes)
  // On the AMD path: its own size, that it is an early test, and its licence note (no non-commercial part is used there).
  if (amd) return `${headOf(mb)}${size ? `: ${size}` : ''}. ${amdTestWords(amd.card, amd.driverWords)} ${AMD_LICENCE_NOTICE} Nothing has been downloaded yet. Click Install again to start.`
  const head = headOf(mb)
  if (!reuse) return `${head}${size ? `: ${size}` : ''}. ${NONCOMMERCIAL_NOTICE} Nothing has been downloaded yet. Click Install again to start.`
  return `${head}. Its model files (about ${reuse.gb} GB) won’t be downloaded again: they are copied from your project folder ${reuse.label}, each file checked against E.Mesh’s own list first, and nothing in that folder is changed. That leaves ${reuse.left}; if any model file doesn’t match, all of them are downloaded instead. ${NONCOMMERCIAL_NOTICE} Nothing has been downloaded yet. Click Install again to start.`
}

const headOf = (mb: number): string =>
  `Install will download E.Mesh the way customers get it: E.Mesh’s files${mb ? ` (about ${mb} MB)` : ''} from its GitHub page into ${EMESH_HOME_WORDS}; then its own install there downloads its tools and model files from their makers’ own sites (such as PyTorch, Hugging Face and Blender)`

/** A build without a pin (the "none" pin): the first sentence of every word about the download. */
export const DOWNLOAD_OFF = 'E.Mesh’s download isn’t switched on in this version yet.'

/** Getting E.Mesh's files couldn't finish: plain words for each reason (shown in the tab's card with Retry). */
export function fetchWords(reason: FetchReason, detail = ''): string {
  switch (reason) {
    case 'no-source':
      // A build without a pin (downloadOn is false). Only what is true: Evani.App already looked and found no E.Mesh it can use by
      // itself, so the owner's choice in Settings is the way (the second review's refusal words).
      return `${DOWNLOAD_OFF} If E.Mesh is already on this PC, choose its folder in Settings › Tabs › E.Mesh and Evani.App will use it.`
    case 'offline':
      return 'E.Mesh’s files couldn’t be downloaded: this PC can’t reach GitHub right now. Check the internet connection, then click Install to try again. Nothing was changed on this PC.'
    case 'no-access':
      return 'E.Mesh’s files couldn’t be downloaded: GitHub says the E.Mesh version this Evani.App needs isn’t there (it may have been moved or made private). Nothing was changed on this PC.'
    case 'bad-download':
      return 'What was downloaded isn’t the E.Mesh version this Evani.App was built for, so none of it was used and nothing was run. Click Install to try again; if it happens again, the download needs checking.'
    case 'folder-not-empty':
      return 'E.Mesh’s folder on this PC already has other files in it, so Install leaves it alone. Nothing was changed.'
    case 'stopped':
      return 'Getting E.Mesh’s files was stopped. Nothing was installed.'
    default:
      return `E.Mesh’s files couldn’t be put in place on this PC${detail ? ` (${detail.replace(/[^A-Za-z0-9 _-]/g, '').slice(0, 40)})` : ''}. Nothing was installed. Click Install to try again.`
  }
}
