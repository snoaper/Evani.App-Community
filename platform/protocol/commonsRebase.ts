// Evani.commons: a re-base round's package against the live version it re-packs (the owner's card answer, 29 Nov 2026:
// "Yes, go ahead" to "Can the tab send an approved round re-packed"; Bible REPO-09; docs/evani-commons.md 5.53).
//
// An approved version's package carries its block's own files and hunks in files other blocks share (a crate's lib.rs, a
// Cargo.toml). When a later block extends the same shared lines, the approved package no longer folds into the shared
// engine copy (mix-stony-scar@photoreal, live a108a6aea2a0, against Hedgerows in the proc-field kit's lib.rs). A re-base
// re-packs the same approved look on the current engine: its block's own files stay byte for byte the live version's, and
// only hunks in shared files move, and only where the live version's own change no longer applies to the current engine;
// there each moved file is exactly the clean three-way merge of that change onto the engine's copy (rebaseMerge, merge3),
// so a re-pack brings in nothing a merge would not, and is refused on any conflict.
//
// Pure: Evani.App (before a re-base is packed and sent) and the website (on the hand-in's finish) ask this same file, so the
// two can never read a re-base differently. Nothing here reads a clock, a file or the network; every package is its files.
//
//   packageCode(files)            each file the package's code names, rebuilt from its base copy and its patch, and held to
//                                 the package's own record of it (code.files: base_sha256, after_sha256)
//   rebaseProblem(live, next)     why `next` is not a re-base of `live` (same look, only shared files moved), or null
//   rebaseMerge(...)              what a moved shared file must be: live's change merged onto the engine's copy
//
// Which files are a block's own is the engine's rule (Evani.Dev tools/xtask/src/commons_fold.rs OWN_FOLDERS and
// STRUCTURAL; tests/commonsFlow/rebase.test.mjs holds the two equal when the engine's source is on this PC): a `.rs` file
// directly in the procedural library's sources or the dev scene's kit, other than a file that holds a crate together.
// Every other path a package may carry is shared by its nature. The engine also counts an own-folder file as shared when
// another library file calls into it; here such a file stays own, which only asks more of a re-base (it may not change).

import { createHash } from 'node:crypto'

export const OWN_FOLDERS: readonly string[] = ['crates/evani-procedural-lib/src/', 'examples/proc-field/kits/evani-kit-proc-field/src/']
export const STRUCTURAL: readonly string[] = ['Cargo.toml', 'lib.rs', 'mod.rs', 'main.rs', 'build.rs']
const MANIFEST = 'commons.json'
const PATCH = 'patch.diff'
const PARAMS = 'params.json'
const BASE_DIR = 'code/base/'
const MAX_FILES = 200
const SHA_RE = /^[0-9a-f]{64}$/

export interface PackageFile {
  path: string
  body: Buffer
}
type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex')
const short = (p: string): string => (p.length > 90 ? `…${p.slice(-88)}` : p)

// Is this path one block's own file (the engine's OWN_FOLDERS, one level, a `.rs` file that is not STRUCTURAL)?
export function isOwnPath(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1)
  if (!name.endsWith('.rs') || STRUCTURAL.includes(name)) return false
  return OWN_FOLDERS.some((f) => path.startsWith(f) && !path.slice(f.length).includes('/'))
}

// ---- A unified git diff, read strictly ----

export interface Hunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  // Each line with its mark: ' ' context, '-' removed, '+' added. `noEol`: the line is the file's last, with no newline.
  lines: { mark: ' ' | '-' | '+'; text: string; noEol: boolean }[]
}
export interface FilePatch {
  path: string
  status: 'added' | 'modified' | 'deleted'
  hunks: Hunk[]
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const pathOf = (side: string, prefix: 'a/' | 'b/'): string | null => (side === '/dev/null' ? null : side.startsWith(prefix) ? side.slice(2) : null)

// The patch, file by file, or why it can't be read. Only what `git diff` writes for text files: no renames, copies, mode
// changes or binary files (none of which a re-base's check could hold to its bytes).
export function parsePatch(text: string): FilePatch[] | string {
  const lines = text.split('\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const out: FilePatch[] = []
  let i = 0
  while (i < lines.length) {
    const head = /^diff --git a\/(\S+) b\/(\S+)$/.exec(lines[i])
    if (!head) return `patch.diff line ${i + 1} is not the start of a file’s change (“diff --git a/… b/…”)`
    if (head[1] !== head[2]) return `patch.diff renames ${short(head[1])}, which a re-base can’t check`
    i++
    let status: FilePatch['status'] = 'modified'
    while (i < lines.length && !lines[i].startsWith('--- ') && !lines[i].startsWith('diff --git ')) {
      const l = lines[i]
      // Only an ordinary file (mode 100644, or 100755): never a symbolic link (120000) or a submodule (160000), whose
      // bytes would be the same text and mean something else (the third look at the probes, 30 Nov 2026).
      if (/^new file mode 100(644|755)$/.test(l)) status = 'added'
      else if (/^deleted file mode 100(644|755)$/.test(l)) status = 'deleted'
      else if (!/^index [0-9a-f]{7,64}\.\.[0-9a-f]{7,64}( 100(644|755))?$/.test(l)) return `patch.diff changes ${short(head[1])} in a way a re-base can’t check (${l.slice(0, 40)})`
      i++
    }
    if (i >= lines.length || !lines[i].startsWith('--- ') || !lines[i + 1]?.startsWith('+++ ')) return `patch.diff names no lines for ${short(head[1])}`
    const from = pathOf(lines[i].slice(4), 'a/')
    const to = pathOf(lines[i + 1].slice(4), 'b/')
    if ((status === 'added' ? from !== null || to !== head[1] : status === 'deleted' ? from !== head[1] || to !== null : from !== head[1] || to !== head[1])) return `patch.diff’s change of ${short(head[1])} names other files than its header`
    i += 2
    const hunks: Hunk[] = []
    while (i < lines.length && lines[i].startsWith('@@')) {
      const m = HUNK_RE.exec(lines[i])
      if (!m) return `patch.diff has a hunk header it can’t read for ${short(head[1])}`
      const h: Hunk = { oldStart: Number(m[1]), oldLines: m[2] === undefined ? 1 : Number(m[2]), newStart: Number(m[3]), newLines: m[4] === undefined ? 1 : Number(m[4]), lines: [] }
      i++
      let olds = 0
      let news = 0
      while (i < lines.length && (olds < h.oldLines || news < h.newLines || lines[i].startsWith('\\'))) {
        const l = lines[i]
        if (l.startsWith('\\')) {
          const last = h.lines[h.lines.length - 1]
          if (!last) return `patch.diff has a stray “no newline” line for ${short(head[1])}`
          last.noEol = true
          i++
          continue
        }
        const mark = l[0]
        if (mark !== ' ' && mark !== '-' && mark !== '+') {
          if (l === '' && olds < h.oldLines && news < h.newLines) {
            // An empty context line written without its space.
            h.lines.push({ mark: ' ', text: '', noEol: false })
            olds++
            news++
            i++
            continue
          }
          return `patch.diff has a line it can’t read in a hunk of ${short(head[1])}`
        }
        h.lines.push({ mark, text: l.slice(1), noEol: false })
        if (mark !== '+') olds++
        if (mark !== '-') news++
        i++
      }
      if (olds !== h.oldLines || news !== h.newLines) return `patch.diff has a hunk of ${short(head[1])} whose length does not match its header`
      hunks.push(h)
    }
    if (out.some((f) => f.path === head[1])) return `patch.diff changes ${short(head[1])} twice`
    out.push({ path: head[1], status, hunks })
    if (out.length > MAX_FILES) return 'patch.diff changes too many files'
  }
  return out
}

// A text file as lines (no newlines) and whether it ends with one.
interface Text {
  lines: string[]
  eol: boolean
}
const toText = (b: Buffer): Text => {
  const s = b.toString('utf8')
  if (s === '') return { lines: [], eol: false }
  const lines = s.split('\n')
  const eol = lines[lines.length - 1] === ''
  if (eol) lines.pop()
  return { lines, eol }
}
const fromText = (t: Text): Buffer => Buffer.from(t.lines.join('\n') + (t.eol && t.lines.length ? '\n' : ''), 'utf8')

// The file `fp` makes of `base` (null: there is no file), or why its hunks do not apply. `exact`: each hunk goes exactly
// where its header says (the package's own base: how its record was made). Otherwise as `git apply` places hunks: the same
// lines, in order, nearest to where the header says, never fuzzed (does the change still apply to another engine's copy?).
export function applyPatch(base: Buffer | null, fp: FilePatch, o: { exact: boolean }): { body: Buffer | null } | { fail: string } {
  if (fp.status === 'added' && base !== null && !o.exact) return { fail: `${short(fp.path)} is already there` }
  if (fp.status !== 'added' && base === null) return { fail: `${short(fp.path)} is not there` }
  const t: Text = base === null ? { lines: [], eol: true } : toText(base)
  let shift = 0
  let floor = 0
  for (const h of fp.hunks) {
    const old = h.lines.filter((l) => l.mark !== '+')
    const add = h.lines.filter((l) => l.mark !== '-')
    const want = (h.oldLines === 0 ? h.oldStart : h.oldStart - 1) + shift
    const fits = (at: number): boolean => at >= floor && at + old.length <= t.lines.length && old.every((l, k) => t.lines[at + k] === l.text)
    let at = -1
    if (fits(want)) at = want
    else if (!o.exact) {
      for (let d = 1; d <= t.lines.length; d++) {
        if (fits(want - d)) {
          at = want - d
          break
        }
        if (fits(want + d)) {
          at = want + d
          break
        }
      }
    }
    if (at < 0) return { fail: `${short(fp.path)}: the lines its change was made on${h.oldStart ? ` (near line ${h.oldStart})` : ''} are not there` }
    const end = at + old.length === t.lines.length
    const oldNoEol = old.length > 0 && old[old.length - 1].noEol
    if (old.length > 0 && end && oldNoEol === t.eol && t.lines.length > 0) return { fail: `${short(fp.path)}: its last line’s newline is not as its change was made on` }
    if (oldNoEol && !end) return { fail: `${short(fp.path)}: its change was made on the file’s last line, which is not its last line here` }
    t.lines.splice(at, old.length, ...add.map((l) => l.text))
    if (end || (old.length === 0 && at + add.length === t.lines.length)) t.eol = !(add.length > 0 && add[add.length - 1].noEol)
    shift += add.length - old.length
    floor = at + add.length
  }
  if (fp.status === 'deleted') return t.lines.length === 0 ? { body: null } : { fail: `${short(fp.path)}: its removal leaves lines behind` }
  return { body: fromText(t) }
}

// ---- A package's code, rebuilt and held to its own record ----

export interface PackageCode {
  asset: { key: string; style: string }
  // What decides how the block is drawn, as the manifest names it (compared as it is).
  plumbing: string
  paths: string[]
  patches: Map<string, FilePatch>
  base: Map<string, Buffer | null>
  after: Map<string, Buffer | null>
  params: Buffer | null
  engine: string
}

const PLUMBING_ASSET = ['key', 'style', 'feature', 'recipe', 'category'] as const
const PLUMBING_RENDER = ['app', 'scene_feature', 'view_param', 'views'] as const

// The package's code, each file rebuilt from its base copy (code/base/<path>) and its patch, and held to the package's own
// record of it (code.files: base_sha256 and after_sha256, as the engine's `commons verify` holds them). A string: why not.
export function packageCode(files: readonly PackageFile[]): PackageCode | string {
  const by = new Map(files.map((f) => [f.path, f.body]))
  let m: Obj
  try {
    const raw: unknown = JSON.parse((by.get(MANIFEST) ?? Buffer.alloc(0)).toString('utf8'))
    if (!isObj(raw)) return 'its commons.json can’t be read'
    m = raw
  } catch {
    return 'its commons.json can’t be read'
  }
  const asset = isObj(m.asset) ? m.asset : null
  if (asset === null || typeof asset.key !== 'string' || typeof asset.style !== 'string') return 'its commons.json names no asset and art style'
  const code = isObj(m.code) ? m.code : null
  if (code === null) return 'it carries no code'
  const folded = code.folded
  if (folded !== undefined && folded !== null && !(Array.isArray(folded) && folded.length === 0) && !(isObj(folded) && Object.keys(folded).length === 0) && folded !== false) return 'it is a folded round’s package, which carries no patch to check'
  if (!Array.isArray(code.paths) || !code.paths.every((p) => typeof p === 'string')) return 'its commons.json lists no code paths'
  const records = new Map<string, Obj>()
  for (const r of Array.isArray(code.files) ? code.files : []) if (isObj(r) && typeof r.path === 'string') records.set(r.path, r)
  const text = by.get(PATCH)
  if (text === undefined) return 'it has no patch.diff'
  const parsed = parsePatch(text.toString('utf8'))
  if (typeof parsed === 'string') return parsed
  const listed = [...(code.paths as string[])].sort()
  const patched = parsed.map((f) => f.path).sort()
  if (JSON.stringify(listed) !== JSON.stringify(patched)) return 'its patch changes other files than its commons.json lists'
  const out: PackageCode = { asset: { key: asset.key, style: asset.style }, plumbing: '', paths: patched, patches: new Map(), base: new Map(), after: new Map(), params: by.get(PARAMS) ?? null, engine: isObj(m.engine) && typeof m.engine.commit === 'string' ? m.engine.commit : '' }
  const render = isObj(m.render) ? m.render : {}
  out.plumbing = JSON.stringify([PLUMBING_ASSET.map((k) => asset[k] ?? null), PLUMBING_RENDER.map((k) => render[k] ?? null)])
  for (const fp of parsed) {
    const rec = records.get(fp.path)
    if (!rec || (rec.after_sha256 !== null && !(typeof rec.after_sha256 === 'string' && SHA_RE.test(rec.after_sha256)))) return `its commons.json does not record ${short(fp.path)} (code.files, the file after the change), so its bytes can’t be checked`
    const base = fp.status === 'added' ? null : (by.get(`${BASE_DIR}${fp.path}`) ?? null)
    if (fp.status !== 'added' && base === null) return `it has no base copy of ${short(fp.path)} (code/base)`
    if (base !== null && rec.base_sha256 !== sha(base)) return `its base copy of ${short(fp.path)} is not the one its commons.json records`
    const made = applyPatch(base, fp, { exact: true })
    if ('fail' in made) return `its patch does not rebuild its own files: ${made.fail}`
    if ((made.body === null ? null : sha(made.body)) !== rec.after_sha256) return `its patch does not rebuild ${short(fp.path)} as its commons.json records it`
    out.patches.set(fp.path, fp)
    out.base.set(fp.path, base)
    out.after.set(fp.path, made.body)
  }
  return out
}

export interface RebaseFinding {
  // The block's own files of the live version, by path: the SHA-256 of each as the live version has it (null: deleted).
  own: Record<string, string | null>
  // The shared files the live change no longer applies to, each the clean merge of that change onto the engine's copy.
  moved: string[]
}

const same = (a: Buffer | null | undefined, b: Buffer | null | undefined): boolean => (a ?? null) === null ? (b ?? null) === null : (b ?? null) !== null && (a as Buffer).equals(b as Buffer)

// Is `next` a re-base of `live`? The same block, drawn the same way (its feature, recipe, render app and views, its
// params byte for byte), the same files, every one of the block's own files byte for byte the live version's, and each
// shared file either just as the live version's own change makes it on the current engine, or, only where that change no
// longer applies there, exactly the clean three-way merge of that change onto the current engine's copy (rebaseMerge;
// refused on a conflict). At least one shared file moved: else the live version folds as it is and there
// is nothing to re-pack. `{ problem }` names the first thing that differs.
export function rebaseCheck(live: PackageCode, next: PackageCode): { ok: RebaseFinding } | { problem: string } {
  const no = (problem: string) => ({ problem })
  if (live.asset.key !== next.asset.key || live.asset.style !== next.asset.style) return no(`it is of ${next.asset.key}@${next.asset.style}, and the live version is of ${live.asset.key}@${live.asset.style}`)
  if (live.plumbing !== next.plumbing) return no('it names another feature, recipe, render app or views than the live version, so it would be drawn another way')
  if (!same(live.params, next.params)) return no('its params.json is not the live version’s byte for byte')
  if (JSON.stringify(live.paths) !== JSON.stringify(next.paths)) {
    const gone = live.paths.filter((p) => !next.paths.includes(p))
    const extra = next.paths.filter((p) => !live.paths.includes(p))
    return no(`it changes other files than the live version (${[...gone.map((p) => `leaves out ${short(p)}`), ...extra.map((p) => `adds ${short(p)}`)].slice(0, 3).join(', ')})`)
  }
  const own: Record<string, string | null> = {}
  const moved: string[] = []
  for (const p of live.paths) {
    const a = live.after.get(p) ?? null
    const b = next.after.get(p) ?? null
    if (isOwnPath(p)) {
      if (!same(a, b)) return no(`the block’s own file ${short(p)} is not byte for byte the live version’s, so it would not be the same look`)
      own[p] = a === null ? null : sha(a)
      continue
    }
    const fp = live.patches.get(p)
    if (!fp) return no(`the live version’s change of ${short(p)} can’t be read`)
    const onNow = applyPatch(next.base.get(p) ?? null, fp, { exact: false })
    if ('body' in onNow) {
      if (!same(onNow.body, b)) return no(`the live version’s change of the shared file ${short(p)} still applies to the current engine, and the re-pack changes it otherwise`)
      continue
    }
    // Live's change no longer applies here: the re-pack may bring in only what a clean three-way merge of live's own change
    // onto the current engine's copy gives (the second independent review, 29 Nov 2026): base the live version's base,
    // ours the re-pack's base (the current engine's copy, never live's own), theirs the live version's after. The re-pack's
    // file must be exactly that merge, byte for byte; a merge that conflicts, or one too wide to work out, is refused, and
    // that block is made again through an ordinary round instead. So live's lines go in only where they were (never out of
    // their feature gate or into another function), and no other block's line is dropped or moved.
    const nfp = next.patches.get(p)
    if (!nfp || nfp.status !== fp.status) return no(`the re-pack changes the shared file ${short(p)} another way than the live version did (${fp.status} there)`)
    if (same(next.base.get(p), live.base.get(p))) return no(`the re-pack’s base copy of ${short(p)} is the live version’s own, where its change would still apply`)
    const merged = rebaseMerge(p, fp.status, live.base.get(p) ?? null, next.base.get(p) ?? null, a)
    if ('problem' in merged) return no(merged.problem)
    if (!same(merged.body, b)) return no(`the re-pack’s shared file ${short(p)} is not what merging the live version’s change onto the current engine gives, byte for byte`)
    moved.push(p)
  }
  if (moved.length === 0) return no('the live version’s changes still apply to the current engine as they are, so there is nothing to re-pack')
  if (Object.keys(own).length === 0) return no('the live version holds none of the block’s own files, so a re-pack could not show the same look')
  return { ok: { own, moved } }
}

// ---- A three-way line merge (diff3, as `git merge-file` merges; no dependency) ----

// What a re-pack's shared file `p` must be, where the live version's change (`status`, from `liveBase` to `liveAfter`) no
// longer applies to the current engine's copy `now`: their clean three-way merge, byte for byte (null: the file is
// removed), or why it can't be re-packed. Evani.App writes this very file for the re-pack's maker, and both it and the
// website hold the re-pack to it (rebaseCheck), so the two can never read a merge differently.
export function rebaseMerge(p: string, status: FilePatch['status'], liveBase: Buffer | null, now: Buffer | null, liveAfter: Buffer | null): { body: Buffer | null } | { problem: string } {
  if (status === 'added' || now === null) return { problem: `the live version adds the shared file ${short(p)}, and the current engine has it already: re-pack it through an ordinary round` }
  const merged = merge3(liveBase, now, liveAfter)
  if ('wide' in merged) return { problem: `the shared file ${short(p)} differs too widely from the live version’s base to merge line by line: re-pack it through an ordinary round` }
  if ('conflict' in merged) return { problem: `the live version’s change of the shared file ${short(p)} conflicts with what changed there since (${merged.conflict}): it can’t be re-packed, only made again through an ordinary round` }
  if (status === 'deleted') return merged.body.length === 0 ? { body: null } : { problem: `the live version removes the shared file ${short(p)}, and the current engine’s copy has lines the removal would lose: re-pack it through an ordinary round` }
  return { body: merged.body }
}

// A file as its lines, each with its own newline (the last one without, when the file ends without one): joined again they
// are the file byte for byte. Read as latin1, which maps every byte to one character and back, so nothing is lost.
function piecesOf(b: Buffer | null): string[] {
  if (b === null || b.length === 0) return []
  const s = b.toString('latin1')
  const out: string[] = []
  let at = 0
  for (let i = s.indexOf('\n'); i >= 0; i = s.indexOf('\n', at)) {
    out.push(s.slice(at, i + 1))
    at = i + 1
  }
  if (at < s.length) out.push(s.slice(at))
  return out
}

const MAX_EDITS = 4000
// Which line of `b` each line of `a` is matched to in a longest common subsequence (-1: none), by Myers' O((N+M)D)
// algorithm once the common head and tail are set aside; null when more than MAX_EDITS lines differ. Every step stays
// inside the edit graph (never past either end), and the matching is checked before it is given back (fail closed).
export function matchLines(a: readonly string[], b: readonly string[]): Int32Array | null {
  const out = new Int32Array(a.length).fill(-1)
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) {
    out[pre] = pre
    pre++
  }
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) {
    out[a.length - 1 - suf] = b.length - 1 - suf
    suf++
  }
  const n = a.length - pre - suf
  const m = b.length - pre - suf
  // X[d][k + d]: the furthest x reached on diagonal k (= x - y) with d edits, -1 when none; F[d][k + d]: the step that got
  // there (1: down from diagonal k + 1, a line of `b` added; -1: right from diagonal k - 1, a line of `a` removed).
  const X: Int32Array[] = []
  const F: Int8Array[] = []
  let D = -1
  for (let d = 0; d <= Math.min(n + m, MAX_EDITS) && D < 0; d++) {
    const xs = new Int32Array(2 * d + 1).fill(-1)
    const fs = new Int8Array(2 * d + 1)
    for (let k = -d; k <= d; k += 2) {
      let x = 0
      if (d > 0) {
        const px = X[d - 1]
        const down = k + 1 <= d - 1 ? px[k + 1 + d - 1] : -1
        const okDown = down >= 0 && down - (k + 1) + 1 <= m
        const right = k - 1 >= -(d - 1) ? px[k - 1 + d - 1] : -1
        const okRight = right >= 0 && right + 1 <= n
        if (!okDown && !okRight) continue
        if (okDown && (!okRight || down >= right + 1)) {
          x = down
          fs[k + d] = 1
        } else {
          x = right + 1
          fs[k + d] = -1
        }
      }
      let y = x - k
      if (y < 0 || y > m || x > n) continue
      while (x < n && y < m && a[pre + x] === b[pre + y]) {
        x++
        y++
      }
      xs[k + d] = x
      if (x === n && y === m) {
        D = d
        break
      }
    }
    X.push(xs)
    F.push(fs)
  }
  if (D < 0) return null
  // Walk the shortest edit script back from the end, marking each diagonal run's lines as matched.
  let x = n
  let y = m
  let k = n - m
  for (let d = D; d > 0; d--) {
    const f = F[d][k + d]
    if (f !== 1 && f !== -1) return null
    const pk = f === 1 ? k + 1 : k - 1
    const px = X[d - 1][pk + d - 1]
    if (px < 0) return null
    const sx = f === 1 ? px : px + 1
    if (x < sx) return null
    while (x > sx) {
      x--
      y--
      out[pre + x] = pre + y
    }
    x = px
    y = px - pk
    k = pk
  }
  if (x !== y || x < 0) return null
  while (x > 0) {
    x--
    y--
    out[pre + x] = pre + y
  }
  let last = -1
  for (let i = 0; i < a.length; i++) {
    const j = out[i]
    if (j < 0) continue
    if (j <= last || j >= b.length || a[i] !== b[j]) return null
    last = j
  }
  return out
}

const sameRun = (x: readonly string[], y: readonly string[]): boolean => x.length === y.length && x.every((l, i) => l === y[i])
// The three-way merge of `ours` and `theirs`, both changed from `base` (null: no file), as diff3 merges: the lines all three
// hold in common stay where they are, and each stretch between them takes the side that changed it. Both sides changed
// the same stretch, or stretches that touch, differently: a conflict (named by its line in `ours`); both the same way:
// that change, once. `wide`: too many lines differ to work it out.
// Where lines repeat (a run of the same line), more than one matching is as long, and diff3 may then merge differently by
// which it takes (git's own merge is not consistent there either). Fail closed: the merge is worked out four ways, with the
// matching that keeps lines nearest the top and the one nearest the bottom (the files read backwards), each as it is and
// with its changes slid down as git slides them, and it is clean only when all four are clean and the same.
export function merge3(base: Buffer | null, ours: Buffer | null, theirs: Buffer | null): { body: Buffer } | { conflict: string } | { wide: true } {
  const O = piecesOf(base)
  const A = piecesOf(ours)
  const B = piecesOf(theirs)
  const fromTop = [matchLines(O, A), matchLines(O, B)]
  const fromEnd = [matchFromEnd(O, A), matchFromEnd(O, B)]
  let first: { body: Buffer } | null = null
  for (const [mA, mB] of [fromTop, fromEnd]) {
    for (const slide of [true, false]) {
      const r = mergeBy(O, A, B, slide ? slid(O, A, mA) : mA, slide ? slid(O, B, mB) : mB)
      if (!('body' in r)) return r
      if (first === null) first = r
      else if (!first.body.equals(r.body)) return { conflict: 'the same lines repeat around the change, so where it goes is not certain' }
    }
  }
  return first ?? { conflict: 'the merge did not finish' }
}
// Each run of removed lines of `a`, and each run of added lines of `b`, slid down as far as the same lines allow (as git's
// diff does: a run of removed "x" lines inside more "x" lines is always the last of them), so that two sides that made the
// same change in a run of repeated lines are seen to make it in the same place. Only which equal line is matched to which
// moves: the matching stays a longest one, and the text it describes is the same.
function slid(a: readonly string[], b: readonly string[], m: Int32Array | null): Int32Array | null {
  if (m === null) return null
  const down = (x: readonly string[], mm: Int32Array): void => {
    let i = 0
    while (i < x.length) {
      if (mm[i] >= 0) {
        i++
        continue
      }
      let s = i
      let e = i
      while (e < x.length && mm[e] < 0) e++
      while (e < x.length && mm[e] >= 0 && x[s] === x[e]) {
        mm[s] = mm[e]
        mm[e] = -1
        s++
        e++
        while (e < x.length && mm[e] < 0) e++
      }
      i = e
    }
  }
  const out = Int32Array.from(m)
  down(a, out)
  const inv = new Int32Array(b.length).fill(-1)
  for (let i = 0; i < a.length; i++) if (out[i] >= 0) inv[out[i]] = i
  down(b, inv)
  out.fill(-1)
  for (let j = 0; j < b.length; j++) if (inv[j] >= 0) out[inv[j]] = j
  let last = -1
  for (let i = 0; i < a.length; i++) {
    if (out[i] < 0) continue
    if (out[i] <= last || a[i] !== b[out[i]]) return null
    last = out[i]
  }
  return out
}
// matchLines with both files read from the end: of the longest matchings, one that keeps lines nearest the bottom.
function matchFromEnd(a: readonly string[], b: readonly string[]): Int32Array | null {
  const m = matchLines([...a].reverse(), [...b].reverse())
  if (m === null) return null
  const out = new Int32Array(a.length).fill(-1)
  for (let i = 0; i < a.length; i++) {
    const j = m[a.length - 1 - i]
    out[i] = j < 0 ? -1 : b.length - 1 - j
  }
  return out
}
function mergeBy(O: string[], A: string[], B: string[], mA: Int32Array | null, mB: Int32Array | null): { body: Buffer } | { conflict: string } | { wide: true } {
  if (mA === null || mB === null) return { wide: true }
  const out: string[] = []
  let o = 0
  let a = 0
  let b = 0
  for (let guard = 0; guard <= O.length + A.length + B.length + 1; guard++) {
    // The lines all three hold in common, in step.
    while (o < O.length && mA[o] === a && mB[o] === b) {
      out.push(O[o])
      o++
      a++
      b++
    }
    if (o === O.length && a === A.length && b === B.length) return { body: Buffer.from(out.join(''), 'latin1') }
    // Up to the next line of the base that both sides still hold (or the end): one stretch.
    let o2 = o
    while (o2 < O.length && (mA[o2] < 0 || mB[o2] < 0)) o2++
    const a2 = o2 < O.length ? mA[o2] : A.length
    const b2 = o2 < O.length ? mB[o2] : B.length
    if (a2 < a || b2 < b) return { conflict: 'the merge could not line the two copies up' }
    const oc = O.slice(o, o2)
    const ac = A.slice(a, a2)
    const bc = B.slice(b, b2)
    if (sameRun(ac, oc)) out.push(...bc)
    else if (sameRun(bc, oc) || sameRun(ac, bc)) out.push(...ac)
    else return { conflict: `near line ${a + 1} of the current engine’s copy` }
    o = o2
    a = a2
    b = b2
  }
  return { conflict: 'the merge did not finish' }
}

// The same, from the two packages' files: why `next` is not a re-base of `live`, or null.
export function rebaseProblem(liveFiles: readonly PackageFile[], nextFiles: readonly PackageFile[]): string | null {
  const live = packageCode(liveFiles)
  if (typeof live === 'string') return `the live version’s package can’t be checked: ${live}`
  const next = packageCode(nextFiles)
  if (typeof next === 'string') return `the re-pack can’t be checked: ${next}`
  const r = rebaseCheck(live, next)
  return 'problem' in r ? r.problem : null
}

// The same value whatever order an object's fields were written in (a receipt carried inside another, held to the stored one).
export const stableJson = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (isObj(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x))
