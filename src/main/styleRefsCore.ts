// The style references (owner, 2026-11-22, relayed via Evani.Dev; TOOL-38): every Evani art style (WK01..WK24, shown on
// evani.app/styles) has one official picture, its large preview. A picture or an asset made in that style must be made with
// that picture in hand, so the look never drifts. The Evani.commons tab calls this through two abilities
// (tabAbilitiesCore.ts): `evani/images/generate` with `style` (the picture is passed to ChatGPT as a reference image, with
// the rule line in front) and `evani/styles/reference` (the path and fingerprint for the author's and reviewer's briefs).
//
// Where the picture comes from:
//   - an Evani.Dev checkout (catalog/styles/refs/<id>.webp + kits/evani-kit-material-view/data/styles.json) uses its own
//     copy, checked against that style's style_ref.sha256;
//   - any other project uses Evani.App's shipped copy (resources/asset-studio/style-refs/, written by
//     platform/scripts/styles-gallery-import.mjs from the catalogue's bytes), copied into the project's
//     .evani/tmp/style-refs/ because generate_image only takes pictures inside the project.
// A picture that is missing or changed (see TOOL-38) is never used and never skipped quietly: the caller
// gets a plain sentence to show. No Electron here: tests/styleRefs.test.mjs.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { evaniStyleOf } from '../../platform/protocol/evaniStyles.ts'
import { STYLE_PREVIEW_HISTORY } from '../shared/commonsStylePreview.ts'

export const STYLE_REF_CATALOGUE_DIR = 'catalog/styles/refs'
export const STYLE_REF_CATALOGUE_JSON = 'kits/evani-kit-material-view/data/styles.json'
export const STYLE_REF_COPY_DIR = '.evani/tmp/style-refs'
const SHIPPED = ['resources', 'asset-studio', 'style-refs']

// In front of the prompt of every styled picture (the same words as Evani.Dev's tools/style-previews/jobs.mjs REFERENCE_RULE).
export const STYLE_REFERENCE_LINE =
  'The attached image is this art style\'s official reference (evani.app/styles). Keep exactly its art style: palette, value range, light and shadow treatment, edges, surface detail and level of stylisation. Use it for the look only; the subject is what this request describes.'

export interface StyleRef {
  id: string // WK08
  name: string // Voxel
  rel: string // project-relative, forward slashes: the picture to pass as an image input
  abs: string
  sha256: string
  url: string // https://evani.app/styles#WK08
  source: 'catalogue' | 'shipped'
  // The style's own words from the same record as its picture (the catalogue's `mood`), for the styles in STYLE_WORDS_FOR:
  // styledPrompt puts them after the rule line. Absent: the rule line alone, as before.
  words?: string
}

// The styles whose own words go into a styled picture's prompt (tab 1.5.211). Voxel only: its words were reset with its
// picture on 9 Dec 2026 (Evani.Dev 133ce95a4, the owner: "I guess we need to reset the voxel catalogue and update to the
// style we are creating here in satoshis deep right") and checked by the orchestrator (msg-1401d58c); every other style's
// prompt stays as it was until its own words are checked.
export const STYLE_WORDS_FOR: readonly string[] = ['WK08']
const wordsOf = (id: string, mood: unknown): string | undefined => {
  if (!STYLE_WORDS_FOR.includes(id) || typeof mood !== 'string') return undefined
  const t = mood.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return t === '' ? undefined : t.slice(0, 300)
}
export type StyleRefResult = { ok: true; none: true } | { ok: true; none?: false; ref: StyleRef } | { ok: false; error: string }

interface ShippedStyle { sha256: string; url?: string; image_url?: string; name?: string; keys?: string[]; mood?: string }
interface ShippedManifest { format?: string; styles?: Record<string, ShippedStyle> }

const keyOf = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '')

export const sha256Of = (file: string): string => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

export function shippedDir(roots: string[]): string | null {
  for (const root of roots) {
    if (!root) continue
    const d = path.join(root, ...SHIPPED)
    try {
      if (fs.statSync(path.join(d, 'style-refs.json')).isFile()) return d
    } catch {
      // Not in this root.
    }
  }
  return null
}

function readShipped(dir: string): ShippedManifest | null {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'style-refs.json'), 'utf8')) as ShippedManifest
    return m && typeof m === 'object' && m.styles && typeof m.styles === 'object' ? m : null
  } catch {
    return null
  }
}

// A style key the tab uses to its id: WK08 (any case), any key or name the style registry knows for it (toon, pixelhd, voxel,
// photoreal, Cinematic Realism, an old tag or a folded old style), or the shipped manifest's keys. null when it names no Evani art style (a code item's "code").
export function styleIdOf(key: unknown, roots: string[]): string | null {
  if (typeof key !== 'string' || !key.trim()) return null
  const k = keyOf(key)
  const wk = /^wk(\d\d)$/.exec(k)
  if (wk) return +wk[1] >= 1 && +wk[1] <= 24 ? `WK${wk[1]}` : null
  // Every key, name and old name of the 24 styles, and the old styles folded into them: the one style registry
  // (platform/protocol/evaniStyles.ts, built from the Styles page's own list). Built in, so a broken or missing shipped set
  // can't turn a styled picture into a plain one: the key still names its style, and the missing picture is then said.
  const known = evaniStyleOf(key)
  if (known) return known.id
  const dir = shippedDir(roots)
  const m = dir ? readShipped(dir) : null
  for (const [id, s] of Object.entries(m?.styles ?? {})) if ((s.keys ?? []).some((x) => keyOf(x) === k)) return id
  return null
}

const fail = (error: string): StyleRefResult => ({ ok: false, error })
const SAID = 'No picture was made, and none is made without its style reference.'

// The style's reference picture for this project, checked. { none: true } when the key names no Evani art style.
export function resolveStyleRef(o: { style: unknown; projectRoot: string; roots: string[] }): StyleRefResult {
  const id = styleIdOf(o.style, o.roots)
  if (!id) return { ok: true, none: true }
  const root = o.projectRoot.replace(/[\\/]+$/, '')
  const shipped = shippedDir(o.roots)
  const m = shipped ? readShipped(shipped) : null
  const label = (name?: string) => `${name ? `${name} ` : ''}(${id})`
  // 1. An Evani.Dev checkout: its own catalogue copy and the fingerprint recorded in its own styles.json.
  try {
    const cat = JSON.parse(fs.readFileSync(path.join(root, ...STYLE_REF_CATALOGUE_JSON.split('/')), 'utf8')) as { styles?: { id?: string; name?: string; mood?: string; style_ref?: { sha256?: string; url?: string } }[] }
    const rec = (cat.styles ?? []).find((s) => s.id === id)
    if (rec) {
      const want = rec.style_ref?.sha256
      if (!want || !/^[0-9a-f]{64}$/.test(want)) return fail(`This project's style catalogue records no fingerprint for the style reference of ${label(rec.name)}. ${SAID} Evani.Dev: node tools/style-previews/refs.mjs --write.`)
      const rel = `${STYLE_REF_CATALOGUE_DIR}/${id}.webp`
      // A catalogue older than the style's reset (1.5.211, 10 Dec 2026: Evani.App's own copy of the public engine still held
      // the old Voxel picture and recorded it as WK08's): it records a picture this build knows was replaced, so its copy is
      // never used, whatever its file holds. Evani.App's shipped copy, the current one, is used instead (step 2); with none,
      // no picture is made.
      if ((STYLE_PREVIEW_HISTORY[id] ?? []).includes(want)) {
        const now = m?.styles?.[id]?.sha256
        if (!shipped || !now || (STYLE_PREVIEW_HISTORY[id] ?? []).includes(now)) return fail(`The style reference picture for ${label(rec.name)} in this project (${rel}) is the style's earlier picture, replaced on evani.app/styles, and Evani.App has no current copy to use instead. ${SAID} Update this copy of the engine.`)
      } else {
        const abs = path.join(root, ...rel.split('/'))
        if (!fs.existsSync(abs)) return fail(`The style reference picture for ${label(rec.name)} is missing from this project (${rel}). ${SAID} Copy it from https://evani.app/style-gallery/img/${id}.webp; never remake it.`)
        if (sha256Of(abs) !== want) return fail(`The style reference picture for ${label(rec.name)} in this project (${rel}) is not the one its catalogue records (fingerprint differs). ${SAID} Restore it from https://evani.app/style-gallery/img/${id}.webp.`)
        return { ok: true, ref: { id, name: rec.name ?? m?.styles?.[id]?.name ?? id, rel, abs, sha256: want, url: rec.style_ref?.url ?? `https://evani.app/styles#${id}`, source: 'catalogue', ...(wordsOf(id, rec.mood) ? { words: wordsOf(id, rec.mood) } : {}) } }
      }
    }
  } catch {
    // No catalogue in this project: the shipped copy.
  }
  // 2. Evani.App's own shipped copy, copied into the project.
  const rec = m?.styles?.[id]
  if (!shipped || !rec) return fail(`Evani.App's shipped style references aren't available here, so the reference for ${label()} can't be used. ${SAID}`)
  if (!/^[0-9a-f]{64}$/.test(String(rec.sha256 ?? ''))) return fail(`Evani.App's shipped fingerprint for ${label(rec.name)} is missing. ${SAID}`)
  const from = path.join(shipped, `${id}.webp`)
  if (!fs.existsSync(from)) return fail(`Evani.App's shipped style reference picture for ${label(rec.name)} is missing. ${SAID}`)
  if (sha256Of(from) !== rec.sha256) return fail(`Evani.App's shipped style reference picture for ${label(rec.name)} doesn't match its recorded fingerprint. ${SAID}`)
  const rel = `${STYLE_REF_COPY_DIR}/${id}.webp`
  const abs = path.join(root, ...rel.split('/'))
  try {
    let have = false
    try {
      have = sha256Of(abs) === rec.sha256
    } catch {
      have = false
    }
    if (!have) {
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      fs.copyFileSync(from, abs)
      if (sha256Of(abs) !== rec.sha256) return fail(`The copy of the style reference for ${label(rec.name)} in this project came out different (fingerprint). ${SAID}`)
    }
  } catch (e) {
    return fail(`The style reference for ${label(rec.name)} couldn't be copied into this project (${(e as Error).message.slice(0, 120)}). ${SAID}`)
  }
  return { ok: true, ref: { id, name: rec.name ?? id, rel, abs, sha256: rec.sha256, url: `https://evani.app/styles#${id}`, source: 'shipped', ...(wordsOf(id, rec.mood) ? { words: wordsOf(id, rec.mood) } : {}) } }
}

// The prompt of a styled picture: the rule line, then (1.5.211, a style in STYLE_WORDS_FOR) the style's own words, then
// the request. Pure.
export const styledPrompt = (prompt: string, ref?: Pick<StyleRef, 'id' | 'name' | 'words'> | null): string =>
  `${STYLE_REFERENCE_LINE}${ref?.words ? `\n\nThe ${ref.name} style (${ref.id}): ${ref.words}.`.replace(/\.\.$/, '.') : ''}\n\n${prompt}`
