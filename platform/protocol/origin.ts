// Whose work is it? Library items are MIT, so every upload answers one
// question: "Your own work, or someone else's MIT work?". Someone else's work
// must say where it came from (a link) and who made it (a credit).
//
// Shared by Evani.App (the publish tools and card, downloads), the server (which
// checks every upload again and stores the answer) and the tests. No Node
// imports: the window's bundle uses it too. The website mirrors the small
// display helpers in platform/site/lib.js.
//
// Items that were published before this question existed have no stored origin:
// they count as the uploader's own work (originOf), and nothing is rewritten.

import { ENGINE_RUNTIME_NOTE } from './catalog.ts'

export type OriginType = 'own' | 'third-party-mit'

export interface Origin {
  type: OriginType
  source?: string // third-party: the original link (http or https)
  author?: string // third-party: the original author's name, as they write it
}

// What an upload says before it is checked: the type may be unreadable ('unknown').
export interface OriginInput {
  type: OriginType | 'unknown'
  source: string
  author: string
}

export const OWN_WORK: Origin = { type: 'own' }

// The one question, in the words people read.
export const ORIGIN_QUESTION = 'Your own work, or someone else’s MIT work?'
export const ORIGIN_OWN = 'Your own work'
export const ORIGIN_THIRD = 'Someone else’s MIT work'
// Said on the publish card, beside the Publish button.
export const RIGHTS_LINE = 'By publishing you confirm you may share this under MIT.'

export const SOURCE_MAX = 300
export const AUTHOR_MAX = 120

const squash = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '')

// "own", "my own work", "mine" -> own; "third-party-mit", "someone else's MIT work", "other" -> third-party-mit.
export function parseOriginType(v: unknown): OriginType | undefined {
  if (typeof v !== 'string') return undefined
  const t = squash(v)
  if (!t) return undefined
  if (/^(own|mine|my|myown|ownwork|myownwork|yourown|yourownwork|original|self)$/.test(t)) return 'own'
  if (/(thirdparty|someoneelse|someoneelses|otherpeople|otherperson|another|external|notmine|notmy|their|theirs)/.test(t) || /^(other|others|someone|else|third)$/.test(t)) return 'third-party-mit'
  return undefined
}

// A plain web link (http or https) with a real host, no name or password in it, no spaces. Returns the tidy link, or null.
export function validSourceUrl(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim()
  if (!t || t.length > SOURCE_MAX || /\s/.test(t)) return null
  let u: URL
  try {
    u = new URL(t)
  } catch {
    return null
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
  if (u.username || u.password) return null
  if (!u.hostname.includes('.') || u.hostname.startsWith('.') || u.hostname.endsWith('.')) return null
  const href = u.href
  return href.length <= SOURCE_MAX ? href : null
}

// The original author's name as typed: one line, no control characters, up to 120.
export function cleanAuthor(v: unknown): string {
  if (typeof v !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, AUTHOR_MAX)
}

const hasLetters = (s: string) => /[\p{L}\p{N}]{2}/u.test(s)

// The origin from loose fields (evani.json, the template, a tool call, a stored item).
// "origin": {"type": "own" | "third-party-mit", "source": "https://…", "author": "…"}, or the type as plain text
// with originSource / originAuthor beside it. Nothing given: undefined.
export function readOrigin(x: any): OriginInput | undefined {
  const o = x?.origin
  const obj = o && typeof o === 'object' && !Array.isArray(o) ? o : null
  const typeRaw = obj ? (obj.type ?? obj.kind ?? obj.whose) : o
  const source = String(obj?.source ?? obj?.url ?? obj?.link ?? x?.originSource ?? x?.origin_source ?? '').trim().slice(0, SOURCE_MAX * 2)
  const author = cleanAuthor(obj?.author ?? obj?.credit ?? x?.originAuthor ?? x?.origin_author ?? '')
  const said = typeof typeRaw === 'string' ? typeRaw.trim() : ''
  if (!said && !source && !author) return undefined
  if (!said) return { type: 'unknown', source, author } // a link or a name with no answer
  return { type: parseOriginType(said) ?? 'unknown', source, author }
}

export interface OriginProblem {
  code: 'origin-missing' | 'origin-bad' | 'origin-source' | 'origin-author'
  detail: string
}

// Checks an answer. `ok` is the clean, storable origin when there are no problems.
export function checkOrigin(input: OriginInput | undefined): { ok?: Origin; problems: OriginProblem[] } {
  if (!input) return { problems: [{ code: 'origin-missing', detail: '' }] }
  if (input.type === 'unknown') return { problems: [{ code: 'origin-bad', detail: 'say “own” or “third-party-mit”' }] }
  if (input.type === 'own') return { ok: { type: 'own' }, problems: [] }
  const problems: OriginProblem[] = []
  const source = validSourceUrl(input.source)
  if (!source) problems.push({ code: 'origin-source', detail: input.source ? `“${input.source.slice(0, 60)}” isn’t a web link that starts with https:// or http://` : 'none was given' })
  const author = cleanAuthor(input.author)
  if (!hasLetters(author)) problems.push({ code: 'origin-author', detail: author ? `“${author}” isn’t a name` : 'none was given' })
  if (problems.length) return { problems }
  return { ok: { type: 'third-party-mit', source: source!, author }, problems: [] }
}

// A stored origin, safe to use: anything stored that doesn't pass counts as own work.
export function originOf(item: { origin?: Origin | null } | null | undefined): Origin {
  const o = item?.origin
  if (!o) return OWN_WORK
  const r = checkOrigin({ type: o.type, source: o.source ?? '', author: o.author ?? '' })
  return r.ok ?? OWN_WORK
}

// "Originally by Jane Doe — https://github.com/jane/castle"
export function originLine(o: Origin): string {
  return o.type === 'third-party-mit' ? `Originally by ${o.author ?? 'the original author'}${o.source ? ` — ${o.source}` : ''}` : ''
}

// The answer in plain words, for the publish card and Claude's reports.
export function originWords(o: Origin | undefined): string {
  if (!o) return ''
  return o.type === 'third-party-mit' ? `${ORIGIN_THIRD}: by ${o.author}, from ${o.source}` : ORIGIN_OWN
}

// ---- LICENSE and CREDITS added to every download ----

export interface NoticeInfo {
  title: string
  licenceId: string
  licenceName: string
  creator: string // the creator's @handle (never a real name)
  year: number // when the item was made
  origin?: Origin
  earlier?: string[] // earlier creators' @handles, oldest first (forks and branches)
  branchOf?: { title?: string; creator?: string } // a branch of this item
  forkOf?: { title?: string; creator?: string } // a fork of this item
  uses?: string[] // a playground's "uses" list, as written
  credits?: string[] // free-text credits from evani.json
  kind?: string // the item's kind; a playground ("biome") also names the engine runtime's licence
}

const HANDLE = /^[a-z0-9][a-z0-9_-]{0,38}$/i
// "@handle", or a neutral line when it isn't one.
const at = (h: unknown): string => {
  const t = typeof h === 'string' ? h.trim().replace(/^@/, '') : ''
  return HANDLE.test(t) ? `@${t}` : 'an Evani creator'
}

// The standard MIT text with the copyright lines: the original author for someone else's
// work, then the people on Evani who shared it (by @handle, never a real name).
export function mitLicenceText(n: NoticeInfo): string {
  const lines: string[] = []
  const o = n.origin
  if (o?.type === 'third-party-mit' && o.author) lines.push(`Copyright (c) ${o.author}`)
  const people = [n.creator, ...(n.earlier ?? [])].map(at)
  const seen = new Set<string>()
  for (const p of people) if (!seen.has(p)) {
    seen.add(p)
    lines.push(`Copyright (c) ${n.year} ${p}`)
  }
  return [
    'MIT License',
    '',
    ...lines,
    '',
    'Permission is hereby granted, free of charge, to any person obtaining a copy',
    'of this software and associated documentation files (the "Software"), to deal',
    'in the Software without restriction, including without limitation the rights',
    'to use, copy, modify, merge, publish, distribute, sublicense, and/or sell',
    'copies of the Software, and to permit persons to whom the Software is',
    'furnished to do so, subject to the following conditions:',
    '',
    'The above copyright notice and this permission notice shall be included in all',
    'copies or substantial portions of the Software.',
    '',
    'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
    'IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,',
    'FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE',
    'AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER',
    'LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,',
    'OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE',
    'SOFTWARE.',
    ''
  ].join('\n')
}

// Who made it and where it came from, in plain words.
export function creditsText(n: NoticeInfo): string {
  const out: string[] = [`# Credits: ${n.title}`, '']
  const o = n.origin
  if (o?.type === 'third-party-mit') {
    out.push('## Original work', '', `Someone else’s MIT work, shared on Evani by ${at(n.creator)}.`, '', `- Original author: ${o.author}`, `- Original source: ${o.source}`, '')
  } else {
    out.push('## Made by', '', `${at(n.creator)}, on Evani (their own work).`, '')
  }
  const lines: string[] = []
  if (n.branchOf) lines.push(`A branch of “${n.branchOf.title ?? 'another item'}” by ${at(n.branchOf.creator)}.`)
  if (n.forkOf) lines.push(`A fork of “${n.forkOf.title ?? 'another item'}” by ${at(n.forkOf.creator)}.`)
  if (n.earlier?.length) lines.push(`Earlier creators: ${[...new Set(n.earlier.map(at))].join(', ')}.`)
  if (n.credits?.length) lines.push(`Also credited: ${n.credits.join('; ')}.`)
  if (n.uses?.length) lines.push(`Made with: ${n.uses.join('; ')}.`)
  if (lines.length) out.push('## Built on', '', ...lines.map((l) => `- ${l}`), '')
  out.push('## Licence', '', n.licenceId === 'MIT' ? 'Free under the MIT licence: anyone can use, change, share and sell it. Keep the copyright lines in LICENSE with it.' : `Shared under the ${n.licenceName} licence.`, '')
  if (n.kind === 'biome') out.push(ENGINE_RUNTIME_NOTE, '')
  return out.join('\n')
}

const exists = (paths: string[], re: RegExp) => paths.some((p) => re.test(p.replace(/\\/g, '/').split('/').pop() ?? ''))
const LICENCE_FILE = /^(licen[cs]e|copying)(\..*)?$/i
const CREDITS_FILE = /^(credits|authors|third_party_notices|notice)(\..*)?$/i

// The LICENSE (MIT items only) and CREDITS.md to add to a download. A file the
// uploader already included is never overwritten: ours gets a suffix instead
// (LICENSE-evani.txt, CREDITS-evani.md). Only the top of the folder counts.
export function noticeFiles(n: NoticeInfo, existing: string[]): { path: string; text: string }[] {
  const top = existing.filter((p) => !p.replace(/\\/g, '/').includes('/'))
  const out: { path: string; text: string }[] = []
  if (n.licenceId === 'MIT') out.push({ path: exists(top, LICENCE_FILE) ? 'LICENSE-evani.txt' : 'LICENSE', text: mitLicenceText(n) })
  out.push({ path: exists(top, CREDITS_FILE) ? 'CREDITS-evani.md' : 'CREDITS.md', text: creditsText(n) })
  // Never clash with a file that is already there, even a suffixed one.
  const taken = new Set(existing.map((p) => p.toLowerCase()))
  return out.filter((f) => !taken.has(f.path.toLowerCase()))
}
