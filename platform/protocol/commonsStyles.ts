// Evani art styles as Evani.commons reads them (Bible REPO-09). Pure: the server, Evani.App and the tests use the same reading.
//
// One style can be spelt several ways in a Commons style key: its Styles page id ("wk24"), an older key the gallery lists for
// it ("photoreal"), its name ("cinematic-realism"), with other dashes or capitals ("photo-real", "WK-24", "wk8"). An item is
// "<asset>@<style key>", so a new item's first version under another spelling of a style an item already has would make a
// second item of the same thing: styleFamily folds every spelling to one name, and the server refuses such a first version
// (it points at the item that is already there) and claims each asset and style family once, atomically.
//
// And the style picture (the owner's card, 2026-11-22: "Some new designs were built by hand rather than from an AI picture.
// Can their art style's picture from the Styles page stand in as their proof?" His answer: "Yes, let the style picture
// vouch"): stylePictureOf gives the server's own record of a style's picture (commonsStylePictures.ts, written from the
// Styles page's files by platform/scripts/styles-gallery-record.mjs), whose SHA-256 a hand-built first version's reference
// must have.
import { STYLE_PICTURES } from './commonsStylePictures.ts'

export { STYLE_PICTURES }
export type StylePicture = (typeof STYLE_PICTURES)[number]

// A style key's spelling folded: lower case, letters and digits only, and a Styles page id with two digits ("wk8" -> "wk08").
export function styleSpelling(key: string): string {
  const s = String(key ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '')
  const wk = /^wk0*([0-9]{1,2})$/.exec(s)
  return wk ? `wk${wk[1].padStart(2, '0')}` : s
}

const BY_SPELLING = new Map<string, StylePicture>()
for (const p of STYLE_PICTURES) for (const k of [p.id, ...p.keys, p.name]) if (!BY_SPELLING.has(styleSpelling(k))) BY_SPELLING.set(styleSpelling(k), p)

// The Styles page style a Commons style key is, by any of its spellings; null: none of the gallery's styles.
export const stylePictureOf = (key: string): StylePicture | null => BY_SPELLING.get(styleSpelling(key)) ?? null
// The one name a style goes by however it is spelt: its Styles page id in lower case ("wk24"), else the folded spelling.
export const styleFamily = (key: string): string => stylePictureOf(key)?.id.toLowerCase() ?? styleSpelling(key)
export const sameStyle = (a: string, b: string): boolean => styleFamily(a) === styleFamily(b)

// The item already there for this asset in the same art style under another spelling (an item id "<asset>@<style>" from
// `ids`), or null. The item itself (the same id) doesn't count.
export function otherSpellingOf(ids: readonly string[], asset: string, style: string): string | null {
  const family = styleFamily(style)
  for (const id of ids) {
    const at = id.lastIndexOf('@')
    if (at <= 0 || id.slice(0, at) !== asset) continue
    const theirs = id.slice(at + 1)
    if (theirs !== style && styleFamily(theirs) === family) return id
  }
  return null
}
