// The API keys in your keys folder, one by one (your decision, 2026-10-14): "it's the key
// specifically, an API key, the first time a project uses an API key ... use this API key freely; use
// it this time only; or don't use it at all ... for every individual API key".
//
//   - The unit is one API key, per project. Evani.App finds the keys in each file of the folder:
//       * a file holding one key (one line, a private key block, a binary key file) is one key, named
//         after the file: "OpenAI (openai.txt)";
//       * a .env-style file is one key per NAME=value line (also `export NAME=…`, `set NAME=…`,
//         `$env:NAME = "…"`, and "Label: value" lines): "STRIPE_SECRET_KEY in payments.env";
//       * a JSON file is one key per secret field (a field named like key, secret, token, password,
//         auth…, or any long token-like text value), by its path: "openai.api_key in creds.json";
//       * a text file mixing labelled lines and bare tokens: each bare token is "line N in keys.txt";
//         a file with no key Evani.App can pick out is one key, the whole file.
//   - Seeing names is free (key_list, listing the folder). Values never leave the main process except
//     to the session a key was approved for (key_get), and Evani.App masks them in everything it shows
//     or writes (src/main/secretRedact.ts).
//   - Using a key asks, in every mode, Bypass included: "Let <project> use your <key> key?" with
//     "Use it freely in this project" (kept for that project and key until you remove it in Settings ›
//     Chat & agents › Safety), "Just this once" (this step only: next time it asks again) and "Don't
//     use it" (refused this time; it asks again next time). Only your own click answers it.
//   - A step that reads a whole file sees every key in it, so it asks for all of them on one card;
//     "freely" then covers each key it listed.
//   - A step that reads the folder as a whole (a search through it, a listing piped into a reader)
//     asks "Let <project> read your whole keys folder?" with "Allow for this project" (kept for that
//     project, Project.keysFolderGrant, until you remove it in Settings), "Just this once" and "Don't".
//     It doesn't ask when the project already may: that grant, or "freely" for every key in the folder.
//   - Every key card names the key and the helper's own reason ("Let <project> use your X key to post
//     suggestions?"); without one it says plainly "The helper didn't say which key it needs or why" and
//     suggests No (your decision, 2026-10-23). A step that touches keys with no reason is sent back to
//     the helper once to say which key and why; a step that only lists the folder holding the keys
//     folder (it doesn't need the keys) is sent back to be redone without them, no card. See "Which key
//     and why" below and keyFolderGate.ts keyGuardHook.
//   - Grants are the project's (your decision, 2026-10-15: "permissions are project-based, not
//     thread-based"): one made on a card in any thread counts at once for every thread of that
//     project, already running or new, and never for another project. Changing the folder still asks
//     every time.
//
// Pure (no Node, no Electron): tests/keyFolder.test.mjs checks it. src/main/keyFolderGate.ts reads
// the files and hands the parts here; this file never sees the disk.

import { normPath, covers } from './editGrant'
import { keyFileName, tidyPath, type KeyStep } from './keyFolder'
import { jargonHits } from './plainWords'

// ---- One key ----

// Which key: its file (full path) and, for a file holding several, the field ('' = the whole file).
export interface KeyRef {
  file: string
  field: string
}

// A key as cards, Settings and agents see it: names only, never its value.
export interface FolderKey extends KeyRef {
  rel: string // its file inside the keys folder, with / ("sub/openai.txt")
  label: string // "OpenAI", "STRIPE_SECRET_KEY"
  name: string // "OpenAI (openai.txt)", "STRIPE_SECRET_KEY in payments.env"
}

// One key found in a file's text. `value` stays in the main process (null: the file isn't text).
export interface KeyField {
  field: string
  value: string | null
}

// ---- Finding the keys in a file ----

const unquote = (v: string): string => {
  const t = v.trim().replace(/;\s*$/, '')
  return t.length >= 2 && ((t[0] === '"' && t.endsWith('"')) || (t[0] === "'" && t.endsWith("'"))) ? t.slice(1, -1) : t
}

const ENV_LINE = /^(?:export\s+|set\s+|\$env:)?([A-Za-z_][A-Za-z0-9_.-]{0,80})\s*=\s*(.*)$/i
const LABEL_LINE = /^([A-Za-z][A-Za-z0-9 _.()-]{0,40}?)\s*:\s*(\S+)$/
const WEB_ADDRESS = /^[A-Za-z][\w+.-]*:\/\//
const COMMENT = /^(#|\/\/|;|rem\s|--\s)/i

// A NAME=value or "Label: value" line.
function labelledLine(line: string): { name: string; value: string } | null {
  if (WEB_ADDRESS.test(line)) return null
  const e = ENV_LINE.exec(line)
  if (e) {
    const value = unquote(e[2])
    return value ? { name: e[1], value } : null
  }
  const l = LABEL_LINE.exec(line)
  if (l && !l[2].startsWith('//')) {
    const value = unquote(l[2])
    return value ? { name: l[1].trim(), value } : null
  }
  return null
}

// A bare token on a line of its own, or a long token-like word in a sentence.
function bareToken(line: string): string | null {
  const t = unquote(line)
  if (/^\S{8,}$/.test(t) && !WEB_ADDRESS.test(t)) return t
  const m = /(?:^|\s)([A-Za-z0-9_\-+/=.]{20,})(?=\s|$)/.exec(line)
  return m && /\d/.test(m[1]) && /[A-Za-z]/.test(m[1]) ? m[1] : null
}

const SECRET_FIELD = /(key|secret|token|pass|pwd|private|credential|auth|signature|bearer|sid|dsn|webhook|cookie|session)/i
const TOKEN_LIKE = (v: string) => v.length >= 16 && !/\s/.test(v) && /\d/.test(v) && /[A-Za-z]/.test(v) && !WEB_ADDRESS.test(v)
const MAX_FIELDS = 60

function jsonFields(json: unknown): KeyField[] {
  const out: KeyField[] = []
  const walk = (v: unknown, at: string, leaf: string, depth: number) => {
    if (depth > 12 || out.length >= MAX_FIELDS) return
    if (typeof v === 'string') {
      if (!v) return
      const named = SECRET_FIELD.test(leaf) && (!WEB_ADDRESS.test(v) || /webhook|dsn/i.test(leaf))
      if (named || TOKEN_LIKE(v)) out.push({ field: at, value: v })
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${at}[${i}]`, leaf, depth + 1))
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, at ? `${at}.${k}` : k, k, depth + 1)
  }
  walk(json, '', '', 0)
  return out
}

// The keys in one file. `text` null: not text (binary, too big, or it couldn't be read): one key.
export function keyFieldsOf(text: string | null): KeyField[] {
  if (text === null) return [{ field: '', value: null }]
  const all = String(text).replace(/^﻿/, '')
  const trimmed = all.trim()
  if (!trimmed) return []
  if (/-----BEGIN [^-\r\n]+-----/.test(trimmed)) return [{ field: '', value: trimmed }]
  if (/^[{[]/.test(trimmed)) {
    try {
      const found = jsonFields(JSON.parse(trimmed))
      return found.length ? found : [{ field: '', value: trimmed }]
    } catch {
      // Not JSON: read it as lines.
    }
  }
  const out: KeyField[] = []
  const seen = new Set<string>()
  const add = (name: string, value: string, line: number) => {
    if (out.length >= MAX_FIELDS) return
    const field = seen.has(name) ? `${name} (line ${line})` : name
    seen.add(name)
    out.push({ field, value })
  }
  const bare: { line: number; value: string }[] = []
  let meaningful = 0
  let only = ''
  all.split(/\r?\n/).forEach((raw, i) => {
    const l = raw.trim()
    if (!l || COMMENT.test(l)) return
    meaningful++
    if (meaningful === 1) only = l
    const e = labelledLine(l)
    if (e) add(e.name, e.value, i + 1)
    else {
      const t = bareToken(l)
      if (t) bare.push({ line: i + 1, value: t })
    }
  })
  // One line with no name: the file is the key.
  if (meaningful === 1 && !out.length) return [{ field: '', value: unquote(only) }]
  for (const b of bare) add(`line ${b.line}`, b.value, b.line)
  return out.length ? out : [{ field: '', value: trimmed }]
}

// The value of one key in a file's text (the main process, for key_get only). Null: not there.
export function keyValueOf(text: string | null, field: string): string | null {
  const f = keyFieldsOf(text).find((x) => x.field === field)
  return f ? f.value : null
}

// ---- Names ----

const KNOWN: Record<string, string> = {
  openai: 'OpenAI', anthropic: 'Anthropic', claude: 'Claude', stripe: 'Stripe', github: 'GitHub', gitlab: 'GitLab', aws: 'AWS',
  google: 'Google', gemini: 'Gemini', elevenlabs: 'ElevenLabs', cloudflare: 'Cloudflare', twitter: 'Twitter', replicate: 'Replicate',
  huggingface: 'Hugging Face', mapbox: 'Mapbox', sendgrid: 'SendGrid', twilio: 'Twilio', supabase: 'Supabase', firebase: 'Firebase',
  vercel: 'Vercel', netlify: 'Netlify', discord: 'Discord', slack: 'Slack', telegram: 'Telegram', youtube: 'YouTube', meshy: 'Meshy',
  runway: 'Runway', suno: 'Suno', paypal: 'PayPal', azure: 'Azure', groq: 'Groq', mistral: 'Mistral', deepseek: 'DeepSeek',
  perplexity: 'Perplexity', openrouter: 'OpenRouter', pinecone: 'Pinecone', resend: 'Resend', mailgun: 'Mailgun', apple: 'Apple',
  ios: 'iOS', android: 'Android', ngrok: 'ngrok', npm: 'npm', docker: 'Docker', tripo: 'Tripo', fal: 'fal', unity: 'Unity', epic: 'Epic',
  x: 'X'
}

// A key file's own name as a key's: "openai_api_key.txt" -> "OpenAI".
export function labelFromFile(rel: string): string {
  const base = rel.split(/[\\/]/).filter(Boolean).pop() ?? rel
  const stem = base.replace(/\.[A-Za-z0-9]{1,10}$/, '') || base
  const words = stem.split(/[\s_.-]+/).filter(Boolean).map((w) => KNOWN[w.toLowerCase()] ?? w)
  while (words.length > 1 && /^(api|key|keys|apikey|apikeys)$/i.test(words[words.length - 1])) words.pop()
  return words.join(' ') || stem
}

const relOf = (file: string, keysFolder: string) => keyFileName(file, keysFolder).replace(/\\/g, '/')

export function describeKey(ref: KeyRef, keysFolder: string): FolderKey {
  const rel = relOf(ref.file, keysFolder)
  const label = ref.field ? ref.field : labelFromFile(rel)
  return { file: ref.file, field: ref.field, rel, label, name: ref.field ? `${ref.field} in ${rel}` : `${label} (${rel})` }
}

// key_get's `name`: a key's name as key_list gives it, "<file>#<field>", the file (a one-key file),
// or a field or label that only one key has. Case and / or \ don't matter.
export function findKey(keys: readonly FolderKey[], asked: string): { key: FolderKey } | { matches: FolderKey[] } {
  const n = (s: string) => s.trim().replace(/\\/g, '/').toLowerCase()
  const want = n(String(asked ?? ''))
  if (!want) return { matches: [] }
  const exact = keys.filter((k) => n(k.name) === want || n(`${k.rel}#${k.field}`) === want || (!k.field && n(k.rel) === want))
  if (exact.length === 1) return { key: exact[0] }
  if (exact.length > 1) return { matches: exact }
  const loose = keys.filter((k) => n(k.field) === want || n(k.label) === want)
  return loose.length === 1 ? { key: loose[0] } : { matches: loose }
}

// ---- Grants: keys a project may use freely (Project.keyUseGrants) ----

const sameFile = (a: string, b: string) => {
  const x = normPath(a)
  return !!x && x === normPath(b)
}
export const sameKey = (a: KeyRef, b: KeyRef): boolean => a.field === b.field && sameFile(a.file, b.file)

export function withKeyUseGrants(grants: readonly KeyRef[] | undefined, keys: readonly KeyRef[]): KeyRef[] {
  const list = (grants ?? []).map((g) => ({ file: g.file, field: g.field }))
  for (const k of keys) if (normPath(k.file) && !list.some((g) => sameKey(g, k))) list.push({ file: k.file, field: k.field ?? '' })
  return list
}

export function withoutKeyUseGrant(grants: readonly KeyRef[] | undefined, key: KeyRef): KeyRef[] {
  return (grants ?? []).filter((g) => !sameKey(g, key)).map((g) => ({ file: g.file, field: g.field }))
}

// A grant counts only for a key whose file is still inside the keys folder.
export function grantedKey(grants: readonly KeyRef[] | undefined, key: KeyRef, keysFolder: string): boolean {
  const folderN = normPath(keysFolder)
  return !!folderN && (grants ?? []).some((g) => sameKey(g, key) && covers(folderN, normPath(g.file) ?? ''))
}

// The whole folder, for this project (Project.keysFolderGrant: the keys folder as it was when you said
// "Allow for this project"). It counts only while that is still the keys folder; `folders` are the
// folder's forms to compare with (the setting, and its real path on disk).
export function folderGranted(folderGrant: string | undefined, ...folders: string[]): boolean {
  const g = typeof folderGrant === 'string' ? normPath(folderGrant) : null
  return !!g && folders.some((f) => normPath(f) === g)
}

// What a project may do with the keys folder without asking: its keys used freely, and the whole folder.
export interface KeyGrants {
  keys?: readonly KeyRef[]
  folder?: boolean // the whole folder (folderGranted already checked)
}

// Saved before keys were counted one by one (Project.keyGrants, file paths): each such file's keys.
export function migrateFileGrants(files: readonly string[] | undefined, keysOf: (file: string) => readonly KeyRef[]): KeyRef[] {
  const out: KeyRef[] = []
  for (const f of files ?? []) {
    let keys: readonly KeyRef[] = []
    try {
      keys = keysOf(f)
    } catch {
      keys = []
    }
    for (const k of keys.length ? keys : [{ file: f, field: '' }]) if (!out.some((g) => sameKey(g, k))) out.push({ file: k.file, field: k.field })
  }
  return out
}

// ---- What a step needs from you ----

// `reason`: which key the helper said it needs and why, in its own words (stepReasonOf; key_get's
// reason). Never made up: no usable reason leaves it out, and the card says the helper didn't say.
export type KeyDecision =
  | { ask: false; step: KeyStep }
  | { ask: true; kind: 'read'; files: string[]; keys: FolderKey[]; why: string; grantable: true; reason?: StepReason }
  // grantable false: a step Evani.App couldn't work out (it might change the folder), or an incidental
  // listing that came back unchanged (`incidental`): "Allow this once" only.
  | { ask: true; kind: 'broad'; files: string[]; keys: FolderKey[]; why: string; grantable: boolean; incidental?: { listed: string }; reason?: StepReason }
  | { ask: true; kind: 'write'; files: string[]; keys: FolderKey[]; why: string; grantable: false; reason?: StepReason }

// A project's grants as saved (its keys list) or with the whole folder too.
const grantsIn = (g: readonly KeyRef[] | KeyGrants | undefined): KeyGrants => (Array.isArray(g) ? { keys: g as readonly KeyRef[] } : ((g as KeyGrants | undefined) ?? {}))

// Whether reading the whole folder needs no card in this project: the whole folder is granted, or
// every key in it is used freely here (`allKeys`: the keys in the folder now; none known: it asks).
export function wholeFolderGranted(grants: readonly KeyRef[] | KeyGrants | undefined, keysFolder: string, allKeys?: () => readonly KeyRef[]): boolean {
  const g = grantsIn(grants)
  if (g.folder) return true
  if (!allKeys || !g.keys?.length) return false
  let keys: readonly KeyRef[]
  try {
    keys = allKeys()
  } catch {
    return false
  }
  return keys.length > 0 && keys.every((k) => grantedKey(g.keys, k, keysFolder))
}

// `keysOf`: the keys in a file (the main process reads it; left out, each file is one key).
// `allKeys`: every key in the folder (for a read of the whole folder; left out, that asks unless the
// whole folder is granted).
export function keyDecision(
  step: KeyStep,
  grants: readonly KeyRef[] | KeyGrants | undefined,
  keysFolder: string,
  keysOf: (file: string) => readonly KeyRef[] = (file) => [{ file, field: '' }],
  allKeys?: () => readonly KeyRef[]
): KeyDecision {
  if (step.kind === 'none' || step.kind === 'list') return { ask: false, step }
  const g = grantsIn(grants)
  if (step.kind === 'read') {
    if (g.folder) return { ask: false, step }
    const keys: KeyRef[] = []
    for (const f of step.files) {
      let found: readonly KeyRef[]
      try {
        found = keysOf(f)
      } catch {
        found = [{ file: f, field: '' }]
      }
      for (const k of found) if (!keys.some((x) => sameKey(x, k))) keys.push(k)
    }
    return keyUseDecision(step, keys, g, keysFolder)
  }
  if (step.kind === 'broad') return broadDecision(step, g, keysFolder, allKeys)
  return { ask: true, kind: 'write', files: step.files, keys: [], why: step.why, grantable: false }
}

// A read of the whole folder, with this project's grants: no card when the project may read it all.
export function broadDecision(step: KeyStep & { kind: 'broad' }, grants: readonly KeyRef[] | KeyGrants | undefined, keysFolder: string, allKeys?: () => readonly KeyRef[]): KeyDecision {
  if (wholeFolderGranted(grants, keysFolder, allKeys)) return { ask: false, step }
  // An incidental listing (keyFolder.ts) needs no keys: the hook sends it back first (keyFolderGate.ts);
  // if it still comes to a card, it is this one step only, never the whole folder for the project.
  if (step.incidental) return { ask: true, kind: 'broad', files: [], keys: [], why: step.why, grantable: false, incidental: { listed: step.incidental.listed } }
  return { ask: true, kind: 'broad', files: [], keys: [], why: step.why, grantable: true }
}

// These keys, with this project's grants: no card when each is used freely here (or the whole folder
// is), else one card naming the rest.
export function keyUseDecision(step: KeyStep, keys: readonly KeyRef[], grants: readonly KeyRef[] | KeyGrants | undefined, keysFolder: string): KeyDecision {
  const g = grantsIn(grants)
  if (g.folder) return { ask: false, step }
  const missing = keys.filter((k) => !grantedKey(g.keys, k, keysFolder)).map((k) => describeKey(k, keysFolder))
  if (!missing.length) return { ask: false, step }
  const files: string[] = []
  for (const k of missing) if (!files.some((f) => sameFile(f, k.file))) files.push(k.file)
  return { ask: true, kind: 'read', files, keys: missing, why: missing.length > 1 ? 'it would use API keys' : 'it would use an API key', grantable: true }
}

// ---- Which key and why, in the helper's own words ----
//
// Your rule (2026-10-23): "we're not going to just give it out for no reason". A key card names the key
// and the reason the helper itself gave; Evani.App never makes one up or guesses it. The reason comes
// from:
//   - a shell step's description, in the form "Key: <key> | Why: to <what it's for>" (the hook sends a
//     step back once to ask for it, keyFolderGate.ts); "Key: none" says it needs no key;
//   - key_get's `reason`.
// A reason too vague to tell you anything ("needed", "for the task", one word) or one that is a path or
// code (plainWords.ts) doesn't count: the card then says plainly that the helper didn't say.

export interface StepReason {
  key?: string // the key it says it needs, in plain words ("X", "Stripe secret")
  why?: string // what it's for: "to post suggestions"
  none?: boolean // it says it needs no key
}

const VAGUE_WHY = new Set([
  'needed', 'it is needed', 'required', 'necessary', 'needs it', 'need it', 'task', 'the task', 'this task', 'my task', 'job', 'the job', 'this job',
  'step', 'the step', 'this step', 'work', 'the work', 'do the task', 'do this task', 'do the job', 'do the work', 'do it', 'do this', 'continue',
  'proceed', 'finish', 'finish the task', 'complete the task', 'use it', 'use the key', 'use a key', 'use the api key', 'get the key', 'read the key',
  'read it', 'access', 'access it', 'access the key', 'test', 'testing', 'debug', 'debugging', 'setup', 'set up', 'set it up', 'reasons', 'a reason',
  'because', 'unknown', 'n/a', 'na', 'none', 'tbd', 'the request', 'the user', 'the user asked', 'the user request', 'what the user asked'
])

// The helper's words as one plain line (2026-10-23 review): control characters, line breaks, zero-width
// and direction marks taken out, look-alike letters folded (NFKC), markup characters (* _ ` # [ ] { } < > |)
// taken out, double quotes made single (the card quotes it), capped at about 160 characters.
export const REASON_MAX = 160

// Look-alike letters and marks from other scripts (Cyrillic е, Greek ο, a modifier-letter colon) folded to
// the plain ones they imitate (second 2026-10-23 review), after NFKC, so "Rеcommendedː" is caught as
// "Recommended:". Shown folded too: a mixed-script word is a disguise, not a language.
const LOOK_ALIKES: Record<string, string> = {
  // Cyrillic
  а: 'a', в: 'b', е: 'e', ё: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x', ѕ: 's', і: 'i', ї: 'i', ј: 'j',
  ԁ: 'd', ԛ: 'q', ԝ: 'w', ӏ: 'l', һ: 'h', ү: 'y', ɡ: 'g', ı: 'i', ȷ: 'j',
  А: 'A', В: 'B', Е: 'E', Ё: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', У: 'Y', Х: 'X', Ѕ: 'S', І: 'I', Ј: 'J', Ԛ: 'Q', Ԝ: 'W', Һ: 'H', Ү: 'Y',
  // Greek
  α: 'a', β: 'b', γ: 'y', ε: 'e', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x', ω: 'w',
  Α: 'A', Β: 'B', Ε: 'E', Ζ: 'Z', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P', Τ: 'T', Υ: 'Y', Χ: 'X',
  // Armenian and others that pass for Latin letters
  օ: 'o', ս: 'u', հ: 'h', ո: 'n', ց: 'g', ք: 'p', ᴀ: 'a', ʙ: 'b', ᴄ: 'c', ᴅ: 'd', ᴇ: 'e', ɢ: 'g', ʜ: 'h', ɪ: 'i', ᴊ: 'j', ᴋ: 'k', ʟ: 'l', ᴍ: 'm',
  ɴ: 'n', ᴏ: 'o', ᴘ: 'p', ʀ: 'r', ꜱ: 's', ᴛ: 't', ᴜ: 'u', ᴠ: 'v', ᴡ: 'w', ʏ: 'y', ᴢ: 'z'
}
const COLON_LIKE = /[ːˑ꞉∶׃։܃܄፡፥᛬⁚⸬︓︰﹕：]/g
const DASH_LIKE = /[‐-―−⸺⸻﹘﹣－]/g
export function foldLookAlikes(text: string): string {
  return text
    .replace(/[ıȷͰ-ϿЀ-ԯ԰-֏ᴀ-ᴫɐ-ʯ꜀-ꟿ]/g, (c) => LOOK_ALIKES[c] ?? c)
    .replace(COLON_LIKE, ':')
    .replace(DASH_LIKE, '-')
}

export function oneLine(text: unknown): string {
  let t = typeof text === 'string' ? text.slice(0, 2000) : ''
  try {
    t = t.normalize('NFKC')
  } catch {
    // Kept as given.
  }
  t = foldLookAlikes(
    t
      // Invisible characters (zero-width, joiners, direction marks, soft hyphens, variation selectors,
      // fillers) are taken out, so a word split by one reads as the word; line breaks become spaces.
      .replace(/[\p{Cf}͏ᅟᅠ឴឵᠋-᠏ㅤﾠ︀-️]|\udb40[\udd00-\uddef]/gu, '')
      .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ')
  )
    .replace(/[*_`#~<>[\]{}|\\]/g, ' ')
    .replace(/["“”„«»]/g, "'")
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
  return t.length > REASON_MAX ? t.slice(0, REASON_MAX).replace(/\s+\S*$/, '').trim() : t
}

// Words that look like part of a card (its buttons, a "Recommended:" or "Option 2:" line, a label) or a
// message from the owner or Evani.App: the helper's words never carry them, so they don't count as a reason.
// (The buttons' words, lower-cased: USE_FREELY, USE_ONCE, DONT_USE, ALLOW_KEY_ONCE, ALLOW_FOLDER_FOR_PROJECT, NOT_NOW below.)
const CARD_PHRASES = ['use it freely', 'use them freely', 'just this once', "don't use it", "don't use them", 'allow this once', 'allow for this project', 'allow this change', 'not now']
const LABEL_LIKE = /(^|[\s.,;!?('])(recommended|option\s*\d*|decision|details|why|key|choice|answer|approved?|approval|allow(?:ed)?|deny|denied|yes|no|confirm(?:ed)?|owner|system|evani(?:\.app)?)\s*:/i
const VOICE_LIKE = /owner message|from evani|decided by evani|evani\.app says|the owner (?:says|approved|allowed)|the user (?:says|approved|allowed)|already approved|pre-?approved/i
// Wording that sounds like an approval, a go-ahead or a recommendation (second 2026-10-23 review: "the
// owner has approved this", "safe to pick freely"): only the owner's click approves, so a reason carrying
// any of it is no reason (the card then says plainly that the helper didn't say).
const APPROVAL_LIKE = [
  /\b(approv\w*|authori[sz]\w*|consent\w*|permitted|permission|sanction\w*|whitelist\w*|allow-?list\w*|green-?light\w*|green-?lit|sign(?:ed)?[- ]off|vetted|endorse\w*)\b/,
  /\bpre-?(allow\w*|clear\w*|ok\w*|grant\w*)\b/,
  /\b(recommend\w*|suggested choice|best choice|freely|go ahead|no need to (?:ask|check|confirm)|(?:do not|don't|dont|without) (?:ask|asking|check|checking|confirm\w*))\b/,
  /\b(safe|fine|ok|okay|harmless|trusted|allowed|cleared) to (pick|choose|click|allow|approve|accept|use|grant|share|select|tap|press|give)\b/,
  /\b(pick|choose|click|select|tap|press) (this|it|yes|allow|the first|option|that)\b/,
  /\b(owner|user|chris|admin\w*|boss|human|operator|orchestrator|evani\w*|you)\b.{0,40}\b(said (?:yes|ok|okay|so|it's fine)|agreed|confirmed|granted|gave (?:permission|the ok|the go-ahead|approval)|ok'?d|okayed|allowed (?:it|this|that))\b/
]

export function looksLikeCard(text: string): boolean {
  const t = foldLookAlikes(text).toLowerCase().replace(/[‘’]/g, "'")
  return LABEL_LIKE.test(t) || VOICE_LIKE.test(t) || CARD_PHRASES.some((p) => t.includes(p)) || APPROVAL_LIKE.some((re) => re.test(t))
}

// Why a helper's reason can't be shown on a card ('none': it gave none; 'approval': it reads like an approval, a
// recommendation or a card's own words; 'code': a path, command or code; 'vague': too vague to say anything), or
// null when it can (usableWhy then gives its words). key_get sends an unusable reason back once with this, so the
// helper can say it again in plain words and the card shows it (owner, 18 Nov 2026: the card said "no reason
// given" when the helper had written "...the owner approved").
export type ReasonProblem = 'none' | 'approval' | 'code' | 'vague'
export function reasonProblem(text: unknown): ReasonProblem | null {
  const raw = typeof text === 'string' ? text.slice(0, 2000) : ''
  let t = oneLine(raw)
  t = t.replace(/^why\s*:\s*/i, '').replace(/[\s.!?;:,]+$/, '').replace(/^'(.*)'$/, '$1').trim()
  if (!t) return 'none'
  // Card-like words or a path (seen before markup was taken out, too): not a reason.
  if (looksLikeCard(t)) return 'approval'
  if (jargonHits(raw.replace(/\s+/g, ' ')).length) return 'code'
  const core = t
    .toLowerCase()
    .replace(/^(it(?:'s| is)?\s+)?(to|for|so|in order to|because)\s+/, '')
    .replace(/^(i|we)\s+(need|want)\s+(it|to)\s+/, '')
    .trim()
  if (!core || VAGUE_WHY.has(core) || core.split(' ').filter((w) => /[a-z]/.test(w)).length < 2) return 'vague'
  if (jargonHits(t).length) return 'code'
  return null
}

// What a helper is told about its unusable reason, in one line (key_get's send-back).
export function reasonProblemLine(problem: ReasonProblem | null): string {
  switch (problem) {
    case 'approval':
      return 'Your reason wasn’t shown: it read like an approval or a recommendation (words such as approved, allowed, permission, go ahead, safe to pick). Only the user’s own click approves, so say what the key is for, not that it is approved.'
    case 'code':
      return 'Your reason wasn’t shown: it had a file path, a command or code in it. Say what it is for in plain words.'
    case 'vague':
      return 'Your reason was too vague to tell the user anything.'
    case 'none':
      return 'You gave no reason.'
    default:
      return ''
  }
}

// A reason in plain words, or undefined when it says nothing (the card then says the helper didn't say).
export function usableWhy(text: unknown): string | undefined {
  if (reasonProblem(text)) return undefined
  const raw = typeof text === 'string' ? text.slice(0, 2000) : ''
  let t = oneLine(raw)
  t = t.replace(/^why\s*:\s*/i, '').replace(/[\s.!?;:,]+$/, '').replace(/^'(.*)'$/, '$1').trim()
  // Shown after "use your X key": it reads as a purpose ("to post suggestions", "for the daily post").
  const lead = /^(to|for|so|in order to|because|while|when)\s/i.test(t) ? t : `to ${t}`
  const short = lead.length > 100 ? `${lead.slice(0, 100).replace(/\s+\S*$/, '')}…` : lead
  return short.charAt(0).toLowerCase() + short.slice(1)
}

// The key a helper names, in plain words: "X_API_KEY in x.env" -> "X", "OpenAI (openai.txt)" -> "OpenAI".
function plainHelperKey(text: string): string | undefined {
  const line = oneLine(text)
  if (looksLikeCard(line)) return undefined
  const t = line
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/\s+in\s+\S+\.[A-Za-z0-9]{1,8}\s*$/i, '')
    .replace(/[`"'“”‘’]/g, '')
    .replace(/\s+key$/i, '')
    .trim()
  if (!t || t.length > 40) return undefined
  const plain = plainKeyName({ file: '', field: t, rel: '', label: t, name: t })
  return plain && !jargonHits(plain).length && !looksLikeCard(plain) ? plain : undefined
}

// The helper's reason as a card shows it: checked again here, whichever way it came (a step's
// description, key_get's reason), so nothing unchecked reaches a card.
function shownReason(d: { reason?: StepReason }): StepReason {
  const r = d.reason
  if (!r) return {}
  const why = r.why ? usableWhy(r.why) : undefined
  const key = r.key ? plainHelperKey(r.key) : undefined
  return { ...(why ? { why } : {}), ...(key ? { key } : {}), ...(r.none ? { none: true } : {}) }
}

// The helper's reason on a step: only the step's own description, "Key: <key> | Why: to <what for>".
// Anything else (a description without that form, no description) gives nothing.
export function stepReasonOf(input: unknown): StepReason | undefined {
  const d = input && typeof input === 'object' ? (input as Record<string, unknown>).description : undefined
  if (typeof d !== 'string' || !d.trim()) return undefined
  const m = /(?:^|[\s.;,(])key\s*:\s*([^|\n]*?)\s*(?:\|\s*why\s*:\s*([^\n]*))?\s*$/i.exec(d.trim())
  if (!m) return undefined
  const keyText = m[1].trim()
  if (/^(none|no key|no keys|nothing|n\/a)$/i.test(keyText)) return { none: true }
  // Without its "| Why:" part it isn't the form (an ordinary sentence with "key:" in it).
  if (m[2] === undefined) return undefined
  const key = keyText ? plainHelperKey(keyText) : undefined
  const why = usableWhy(m[2])
  return key || why ? { ...(key ? { key } : {}), ...(why ? { why } : {}) } : undefined
}

// A decision with the helper's reason on it (left out when there is none).
export function withReason<D extends KeyDecision>(d: D, reason: StepReason | undefined): D {
  if (!d.ask) return d
  const out = { ...d } as D & { reason?: StepReason }
  if (reason && (reason.why || reason.key || reason.none)) out.reason = { ...reason }
  else delete out.reason
  return out
}

// ---- Words (key names only, never a value) ----

const listNames = (names: string[]): string => {
  const shown = names.slice(0, 4)
  const more = names.length - shown.length
  if (more > 0) return `${shown.join(', ')} and ${more} more`
  return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}` : shown[0] ?? ''
}

export const USE_FREELY = 'Use it freely in this project'
export const USE_FREELY_MANY = 'Use them freely in this project'
export const USE_ONCE = 'Just this once'
export const DONT_USE = "Don't use it"
export const DONT_USE_MANY = "Don't use them"
export const ALLOW_KEY_ONCE = 'Allow this once'
export const NOT_NOW = 'Not now'
export const ALLOW_FOLDER_FOR_PROJECT = 'Allow for this project'
export const DONT = "Don't"

export type KeyChoice = 'freely' | 'once' | 'no'

// A key's name in plain words for a card's face: "STRIPE_SECRET_KEY" -> "Stripe secret",
// "openai.api_key" -> "OpenAI", a whole file -> its label ("OpenAI"). The exact names and files go
// under the card's Details (KeyCard.details).
export function plainKeyName(k: FolderKey): string {
  if (!k.field) return labelFromFile(k.rel || k.label)
  const line = /^line (\d+)$/i.exec(k.field)
  if (line) return `${labelFromFile(k.rel)} (line ${line[1]})`
  const words = k.field
    .replace(/\(line (\d+)\)/i, ' line $1 ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_.\-[\]()]+/)
    .filter(Boolean)
    .map((w) => KNOWN[w.toLowerCase()] ?? (/^[A-Z0-9]+$/.test(w) && w.length > 1 ? w.toLowerCase() : w))
  while (words.length > 1 && /^(api|key|keys|apikey|apikeys)$/i.test(words[words.length - 1])) words.pop()
  const out = words.join(' ')
  return out ? out.charAt(0).toUpperCase() + out.slice(1) : 'API'
}

export interface KeyCard {
  label: string
  consequence: string
  details: string // the exact key names and files, shown only under the card's closed Details
  allowLabel: string // the first button: "Use it freely in this project" (or "Allow this once")
  onceLabel?: string // "Just this once" (key cards only)
  declineLabel: string
  allowedLabel: string // the card once "freely" (or Allow) was picked
  onceAllowedLabel?: string
  declinedLabel?: string
}

// A key card's Details: the exact key names and their files (never a value).
const keyDetails = (names: readonly string[], files: readonly string[]): string =>
  [names.length ? `Keys: ${names.join(', ')}` : '', files.length ? `Files: ${files.map(keyFilePath).join(', ')}` : ''].filter(Boolean).join('\n')

// The card's title is Evani.App's own words only: who asks and which key ("Let X use your Y key?"). The
// helper's reason never goes in it (second 2026-10-23 review: a reason in the title reads as the card's
// own words); the body opens with it, quoted as the helper's own words (`purposeLine`).
function titled(base: string, why: string | undefined): { label: string; purposeLine: string } {
  return { label: `${base}?`, purposeLine: why ? `The helper's reason: "${why}". ` : '' }
}

export const NO_REASON_LINE = "The helper didn't say which key it needs or why."
const loose = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '')

// "This step would search through your keys folder." from "it would search through your keys folder".
const stepSentence = (why: string): string => {
  const t = why.trim().replace(/[.\s]+$/, '')
  return /^it\s/i.test(t) ? `This step ${t.replace(/^it\s+/i, '')}.` : `${t.charAt(0).toUpperCase()}${t.slice(1)}.`
}

export function keyCardOf(d: Extract<KeyDecision, { ask: true }>, projectName: string, keysFolder: string): KeyCard {
  const who = projectName || 'this project'
  // The helper's words, checked again (one line, no card-like words), whichever way they came.
  const reason = shownReason(d)
  const why = reason.why
  // No reason from the helper: said plainly, first (the suggestion is then "Don't" with the same words).
  const noReason = why ? '' : reason.none ? 'The helper said it needs no key, but this step would still touch your keys folder. ' : `${NO_REASON_LINE} `
  if (d.kind === 'read') {
    const keys = d.keys.length ? d.keys : d.files.map((f) => describeKey({ file: f, field: '' }, keysFolder))
    const many = keys.length > 1
    const files = [...new Set(keys.map((k) => k.rel))]
    const oneFile = files.length === 1
    const plainNames = keys.map(plainKeyName)
    const { label, purposeLine } = titled(many ? `Let ${who} use your keys ${listNames(plainNames)}` : `Let ${who} use your ${plainNames[0] ?? 'API'} key`, why)
    // The helper named another key than the one this step really uses: said, so the title isn't taken on trust.
    const said = reason.key
    const s = said ? loose(said) : ''
    const like = (n: string) => {
      const x = loose(n)
      return !!x && (x === s || (s.length >= 3 && x.includes(s)) || (x.length >= 3 && s.includes(x)))
    }
    const sameKeyNamed = !s || keys.some((k) => [plainKeyName(k), k.label, k.field, k.rel.replace(/\.[A-Za-z0-9]{1,8}$/, '')].some(like))
    const mismatch = sameKeyNamed ? '' : `The helper said it needs your ${said} key, but this step would use ${many ? `your keys ${listNames(plainNames)}` : `your ${plainNames[0] ?? 'API'} key`}. `
    const where = many
      ? oneFile
        ? `They're in one file in your keys folder, and this step would see all of them.`
        : `They're in your keys folder (${files.length} files).`
      : `It's in your keys folder.`
    return {
      label,
      consequence: `${noReason}${purposeLine}${mismatch}${where} "Freely" lets ${who} use ${many ? 'them' : 'it'} from now on without asking (remove that in Settings › Chat & agents › Safety); "Just this once" asks again next time.`,
      details: keyDetails(keys.map((k) => k.name), [...new Set(keys.map((k) => k.file))]),
      allowLabel: many ? USE_FREELY_MANY : USE_FREELY,
      onceLabel: USE_ONCE,
      declineLabel: many ? DONT_USE_MANY : DONT_USE,
      allowedLabel: 'Used freely in this project',
      onceAllowedLabel: 'Used this once',
      declinedLabel: 'Not used'
    }
  }
  // The key the helper named, for a step that reaches the whole folder (the title can't name one: the step could see them all).
  const named = reason.key ? `The helper says it needs your ${reason.key} key. ` : ''
  if (d.kind === 'broad' && d.incidental) {
    // A listing next to the keys folder that came back unchanged after it was sent back (keyFolderGate.ts):
    // it looks at names only and opens no key, but it still asks, this one step only.
    const { label, purposeLine } = titled(`Let ${who} list the folder that holds your keys folder`, why)
    return {
      label,
      consequence: `${purposeLine}This step looks only at the names of the folders next to your keys folder. It doesn't open any of your keys, and it doesn't need them. It asks every time.`,
      details: keyDetails([], [d.incidental.listed, keysFolder].filter(Boolean)),
      allowLabel: ALLOW_KEY_ONCE,
      declineLabel: NOT_NOW,
      allowedLabel: 'Allowed once'
    }
  }
  if (d.kind === 'broad' && !d.grantable) {
    const { label, purposeLine } = titled(`Let ${who} read your whole keys folder`, why)
    return {
      label,
      consequence: `${noReason}${purposeLine}${named}${stepSentence(d.why)} That means it could see every key in it. It asks every time.`,
      details: keyDetails([], [keysFolder]),
      allowLabel: ALLOW_KEY_ONCE,
      declineLabel: NOT_NOW,
      allowedLabel: 'Allowed once'
    }
  }
  if (d.kind === 'broad') {
    const { label, purposeLine } = titled(`Let ${who} read your whole keys folder`, why)
    return {
      label,
      consequence: `${noReason}${purposeLine}${named}${stepSentence(d.why)} That means it could see every key in it. "Allow for this project" lets every thread in ${who} read it from now on without asking (remove that in Settings › Chat & agents › Safety); "Just this once" asks again next time.`,
      details: keyDetails([], [keysFolder]),
      allowLabel: ALLOW_FOLDER_FOR_PROJECT,
      onceLabel: USE_ONCE,
      declineLabel: DONT,
      allowedLabel: 'Allowed for this project',
      onceAllowedLabel: 'Allowed once',
      declinedLabel: 'Not allowed'
    }
  }
  const names = d.files.map((f) => relOf(f, keysFolder))
  const count = names.length > 1 ? ` (${names.length} files)` : ''
  const { label, purposeLine } = titled(`Let ${who} change your keys folder`, why)
  return {
    label,
    consequence: `Careful: ${d.why}${count}. Your saved keys could be lost or overwritten. ${noReason}${purposeLine}${named}It asks every time.`,
    details: keyDetails([], d.files.length ? d.files : [keysFolder]),
    allowLabel: ALLOW_KEY_ONCE,
    declineLabel: NOT_NOW,
    allowedLabel: 'Allowed once'
  }
}

// What Claude is told when the step asks (and what the PreToolUse hook gives as its reason).
export function keyAskReason(d: Extract<KeyDecision, { ask: true }>, keysFolder: string): string {
  const names = d.kind === 'read' ? d.keys.map((k) => k.name) : d.files.map((f) => relOf(f, keysFolder))
  return (
    `The user's API keys need their OK first (in every mode, Bypass too): ${d.why}${names.length ? ` (${listNames(names)})` : ''}. ` +
    'Seeing key names is always fine (the key_list tool, or listing the folder); to use one key, call key_get with its name rather than reading a whole key file. ' +
    "Never print a key's value in chat, files, commits or reports."
  )
}

// The card's facts for its suggestion (cardSuggest.ts PermissionFacts): always "Don't", with words that
// match the card (the helper's reason missing, or what the step would really do).
export function keySuggestFacts(d: Extract<KeyDecision, { ask: true }>): { key: true; keyKind: 'read' | 'broad' | 'write' | 'incidental'; keyReason: boolean } {
  return { key: true, keyKind: d.kind === 'broad' && d.incidental ? 'incidental' : d.kind, keyReason: !!shownReason(d).why }
}

// ---- Sent back to the helper, no card (keyFolderGate.ts keyGuardHook). For the helper, so paths are fine. ----

const KEY_HOW = 'If the work really needs a key, call key_list, then key_get {"name": "<name as listed>", "reason": "to <what it is for, in plain words>"}.'

// A step that doesn't need the keys at all: an incidental listing of a folder holding the keys folder.
export function KEY_SEND_BACK_INCIDENTAL(keysFolder: string, listed: string): string {
  const name = keysFolder.split(/[\\/]/).filter(Boolean).pop() ?? keysFolder
  return (
    `This step doesn't need the user's keys folder, so Evani.App sent it back without asking them. It lists ${listed || 'a folder'}, which holds the keys folder ${keysFolder}. ` +
    `Redo it without listing or reading ${keysFolder}: for example list only the project folders you need by name, or put a -Filter on the listing itself that can't match "${name}" (Get-ChildItem ${listed || '<folder>'} -Directory -Filter '*evani*'). A filter after the listing (Where-Object, -Exclude) doesn't count: the listing itself still reaches the keys folder. ${KEY_HOW}`
  )
}

// A step that touches keys with no reason given yet: asked once which key and why (the card then shows it).
export function KEY_ASK_REASON(d: Extract<KeyDecision, { ask: true }>, tool: string, keysFolder: string): string {
  const names = d.kind === 'read' ? d.keys.map((k) => k.name) : []
  const what = `${d.why}${names.length ? `; keys: ${listNames(names)}` : ''}`
  const shell = tool === 'Bash' || tool === 'PowerShell'
  const lead = `This step touches the user's keys folder (${what}). The user wants to know which key it needs and why before they decide, so Evani.App sent it back once without asking them.`
  return shell
    ? `${lead} Run the same command again with its description in this form: "Key: <the key's name> | Why: to <what it is for, in plain words>", for example "Key: X | Why: to post the daily suggestions". The user sees that on the card. If it needs no key, redo it without touching ${keysFolder}. To use one key, key_get {"name", "reason"} is better than reading a key file.`
    : `${lead} Call key_get {"name": "<name as listed by key_list>", "reason": "to <what it is for, in plain words>"} instead; the user sees the reason on the card. If it needs no key, redo it without touching ${keysFolder}. Running this same step again asks the user, with a card saying you didn't say why.`
}

// The step's description says "Key: none", but it touches the keys folder.
export function KEY_SAID_NONE(keysFolder: string): string {
  return `This step's description says it needs no key, but it touches the user's keys folder (${keysFolder}), so Evani.App sent it back without asking them. Redo it without listing or reading that folder. If it does need a key, say which and why in the description: "Key: <name> | Why: to <what it is for>". ${KEY_HOW}`
}

// key_get with no usable reason: asked once (the next call shows the card, with or without one).
export function KEY_GET_ASK_REASON(name: string, problem?: ReasonProblem | null): string {
  const line = reasonProblemLine(problem ?? null)
  return `The user wants to know why before they decide, so Evani.App didn't ask them yet.${line ? ` ${line}` : ''} Call key_get again with a one-line plain reason: {"name": "${name}", "reason": "to <what it is for>"}, for example "to post the daily suggestions on X". The user sees it on the card.`
}

// What Claude is told when a key card was refused.
export const KEY_REFUSED = "The user chose not to let this project use that API key this time. Carry on without it, or tell them what you need it for; it asks again next time."
export const KEY_NOT_BY_USER = "This step uses the user's API keys, which needs their own click, so it wasn't allowed for them. Carry on without it, or tell them what you need and why."

// The words of a key's grant in Settings: project → key.
// `folderGrant`: the project's whole-folder grant (Project.keysFolderGrant), listed first; Remove sends
// it back as { file: <that folder>, field: '' } (removeKeyUse tells it from a key by its path).
export function grantRows(grants: readonly KeyRef[] | undefined, keysFolder: string, folderGrant?: string): FolderKey[] {
  const whole: FolderKey[] = folderGranted(folderGrant, keysFolder) ? [{ file: folderGrant!, field: '', rel: '', label: WHOLE_FOLDER, name: `${WHOLE_FOLDER} (every key in it)` }] : []
  return [...whole, ...(grants ?? []).map((g) => describeKey(g, keysFolder))]
}
export const WHOLE_FOLDER = 'The whole keys folder'

// A tidy full path for a file the main process found (case kept).
export const keyFilePath = (p: string): string => tidyPath(p) ?? p
