// The live chat's profanity filter and link check (plain JavaScript: the main process imports it,
// and the interactive banner's sandbox gets the same code as evani.sanitize; see
// src/main/liveBannerBrainCore.ts). Our own code and word list.
//
//   sanitizeChat(words)   the words with every rude word masked ("****"), whatever its spacing,
//                         stretching ("fuuuck"), look-alike digits ("sh1t") or dots ("f.u.c.k")
//   hasProfanity(words)   whether sanitizeChat would mask anything
//   hasLink(words)        whether the words carry a web address ("x.com", "www.…", "https://…")
//
// The list is coded (ROT13) so it reads as noise in the source; it is decoded once, here.

const ROT = (s) => s.replace(/[a-z]/g, (c) => String.fromCharCode(((c.charCodeAt(0) - 97 + 13) % 26) + 97))

// Matched anywhere inside a word.
const ANYWHERE = ['shpx', 'fuvg', 'avttre', 'avttn', 'snttbg'].map(ROT)
// Matched as a whole word, or with an ending ("…s", "…ing", "…head").
const WORDS = [
  'phag', 'ovgpu', 'onfgneq', 'nffubyr', 'nefrubyr', 'qvpx', 'pbpx', 'pbpxfhpxre', 'chffl', 'jnax', 'gjng', 'cevpx', 'fyhg', 'juber', 'fynt', 'snt',
  'ergneq', 'fcvp', 'xvxr', 'puvax', 'cnxv', 'genaal', 'qlxr', 'pbba', 'tbbx', 'jrgonpx', 'phz', 'wvmm', 'cbea', 'encr', 'encvfg', 'obyybpxf', 'cvff', 'oryyraq'
].map(ROT)
const ENDINGS = ['s', 'es', 'ed', 'er', 'ers', 'ing', 'head', 'heads', 'face', 'hole', 'holes', 'bag', 'wad']
// Ordinary words an "anywhere" root sits inside.
const FINE = new Set(['shitake', 'shiitake'])

// Each letter may be stretched ("fuuuck").
const stretch = (w) => [...w].map((c) => `${c}+`).join('')
const ANY_RE = new RegExp(ANYWHERE.map(stretch).join('|'))
const WORD_RE = new RegExp(`^(?:${WORDS.map(stretch).join('|')})(?:${ENDINGS.join('|')})?$`)

const LOOK = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', '@': 'a', $: 's', '!': 'i', '|': 'i', '+': 't' }
// A word as letters only: lower case, look-alikes read as letters, everything else dropped.
function lettersOf(word) {
  let out = ''
  for (const ch of String(word).toLowerCase()) {
    const c = LOOK[ch] ?? ch
    if (c >= 'a' && c <= 'z') out += c
  }
  return out
}

const rude = (letters) => letters.length >= 2 && !FINE.has(letters) && (ANY_RE.test(letters) || WORD_RE.test(letters))
const mask = (s) => s.replace(/[^\s]/g, '*')

export function sanitizeChat(words) {
  const text = String(words ?? '')
  const parts = text.split(/(\s+)/) // words and the spaces between them, kept
  const out = parts.slice()
  // whole words
  for (let i = 0; i < parts.length; i += 2) if (rude(lettersOf(parts[i]))) out[i] = mask(parts[i])
  // a word spelled out one letter at a time ("f u c k"): runs of single letters, joined
  let i = 0
  while (i < parts.length) {
    if (lettersOf(parts[i]).length !== 1 || [...parts[i]].length > 2) {
      i += 2
      continue
    }
    let j = i
    while (j < parts.length && lettersOf(parts[j]).length === 1 && [...parts[j]].length <= 2) j += 2
    if (j - i >= 6) {
      const joined = parts.slice(i, j).filter((_, k) => k % 2 === 0).map(lettersOf).join('')
      for (let a = 0; a < joined.length; a++)
        for (let b = joined.length; b >= a + 3; b--)
          if (rude(joined.slice(a, b))) for (let k = a; k < b; k++) out[i + k * 2] = mask(parts[i + k * 2])
    }
    i = j
  }
  return out.join('')
}

export const hasProfanity = (words) => sanitizeChat(words) !== String(words ?? '')

const TLDS = 'com|net|org|io|gg|tv|co|uk|us|xyz|me|ly|app|dev|link|live|info|biz|ru|cn|de|fr|site|online|shop|store|club|top|fun|be|to|sh|ai|gl|vip'
const LINK_RE = new RegExp(`(?:\\b[a-z][a-z0-9+.-]*:\\/\\/|\\bwww\\s*\\.|\\b[a-z0-9-]{2,}\\s*(?:\\.|\\(dot\\)|\\[dot\\]|\\sdot\\s)\\s*(?:${TLDS})\\b)`, 'i')
export const hasLink = (words) => LINK_RE.test(String(words ?? ''))
