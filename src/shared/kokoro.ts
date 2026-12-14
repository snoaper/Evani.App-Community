// Kokoro-82M, the local neural voice behind EVANI AI's British voices (bf_emma...).
// It runs in Evani.App's speech process (src/main/ttsProcess.ts) with ONNX
// Runtime. Adapted from kokoro-js 1.2.1 (Apache-2.0, https://github.com/hexgrad/kokoro):
// the same text normalisation, eSpeak NG phonemes (the `phonemizer` package)
// and style lookup, without kokoro-js's second copy of transformers.js.
//
// Pure (no runtime imports): the ONNX call and phonemize() are passed in, so
// the speech process and the Node tests run exactly this.

export type Phonemize = (text: string, language?: string) => Promise<string[]>

export const KOKORO_SAMPLE_RATE = 24000
const STYLE_DIM = 256
const STYLE_ROWS = 510 // one style vector per input length (in tokens)

// ---- Text -> words a speech model reads well ----

function splitNum(num: string): string {
  if (num.includes('.')) return num
  if (num.includes(':')) {
    const [h, m] = num.split(':').map(Number)
    if (m === 0) return `${h} o'clock`
    if (m < 10) return `${h} oh ${m}`
    return `${h} ${m}`
  }
  const year = parseInt(num.slice(0, 4), 10)
  if (year < 1100 || year % 1000 < 10) return num
  const left = num.slice(0, 2)
  const right = parseInt(num.slice(2, 4), 10)
  const s = num.endsWith('s') ? 's' : ''
  if (year % 1000 >= 100 && year % 1000 <= 999) {
    if (right === 0) return `${left} hundred${s}`
    if (right < 10) return `${left} oh ${right}${s}`
  }
  return `${left} ${right}${s}`
}

function flipMoney(m: string): string {
  const bill = m[0] === '$' ? 'dollar' : 'pound'
  if (isNaN(Number(m.slice(1)))) return `${m.slice(1)} ${bill}s`
  if (!m.includes('.')) return `${m.slice(1)} ${bill}${m.slice(1) === '1' ? '' : 's'}`
  const [b, c] = m.slice(1).split('.')
  const d = parseInt(c.padEnd(2, '0'), 10)
  const coins = m[0] === '$' ? (d === 1 ? 'cent' : 'cents') : d === 1 ? 'penny' : 'pence'
  return `${b} ${bill}${b === '1' ? '' : 's'} and ${d} ${coins}`
}

function pointNum(num: string): string {
  const [a, b] = num.split('.')
  return `${a} point ${b.split('').join(' ')}`
}

export function normalizeText(text: string): string {
  return text
    .replace(/[‘’]/g, "'")
    .replace(/«/g, '“')
    .replace(/»/g, '”')
    .replace(/[“”]/g, '"')
    .replace(/\(/g, '«')
    .replace(/\)/g, '»')
    .replace(/[^\S \n]/g, ' ')
    .replace(/  +/g, ' ')
    .replace(/(?<=\n) +(?=\n)/g, '')
    .replace(/\bD[Rr]\.(?= [A-Z])/g, 'Doctor')
    .replace(/\b(?:Mr\.|MR\.(?= [A-Z]))/g, 'Mister')
    .replace(/\b(?:Ms\.|MS\.(?= [A-Z]))/g, 'Miss')
    .replace(/\b(?:Mrs\.|MRS\.(?= [A-Z]))/g, 'Mrs')
    .replace(/\betc\.(?! [A-Z])/gi, 'etc')
    .replace(/\b(y)eah?\b/gi, "$1e'a")
    .replace(/\d*\.\d+|\b\d{4}s?\b|(?<!:)\b(?:[1-9]|1[0-2]):[0-5]\d\b(?!:)/g, splitNum)
    .replace(/(?<=\d),(?=\d)/g, '')
    .replace(/[$£]\d+(?:\.\d+)?(?: hundred| thousand| (?:[bm]|tr)illion)*\b|[$£]\d+\.\d\d?\b/gi, flipMoney)
    .replace(/\d*\.\d+/g, pointNum)
    .replace(/(?<=\d)-(?=\d)/g, ' to ')
    .replace(/(?<=\d)S/g, ' S')
    .replace(/(?<=[BCDFGHJ-NP-TV-Z])'?s\b/g, "'S")
    .replace(/(?<=X')S\b/g, 's')
    .replace(/(?:[A-Za-z]\.){2,} [a-z]/g, (m) => m.replace(/\./g, '-'))
    .replace(/(?<=[A-Z])\.(?=[A-Z])/gi, '-')
    .trim()
}

// ---- Words -> phonemes (eSpeak NG; British voices use its British English) ----

const PUNCTUATION = ';:,.!?¡¿—…"«»“”(){}[]'
const PUNCTUATION_RUN = new RegExp(`(\\s*[${PUNCTUATION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}]+\\s*)+`, 'g')

function splitKeep(text: string, re: RegExp): { match: boolean; text: string }[] {
  const out: { match: boolean; text: string }[] = []
  let at = 0
  for (const m of text.matchAll(re)) {
    if (at < m.index!) out.push({ match: false, text: text.slice(at, m.index) })
    if (m[0].length) out.push({ match: true, text: m[0] })
    at = m.index! + m[0].length
  }
  if (at < text.length) out.push({ match: false, text: text.slice(at) })
  return out
}

// lang: 'b' British English, 'a' American (the first letter of a Kokoro voice id).
export async function kokoroPhonemes(text: string, lang: 'a' | 'b', phonemize: Phonemize): Promise<string> {
  const parts = splitKeep(normalizeText(text), PUNCTUATION_RUN)
  const espeak = lang === 'a' ? 'en-us' : 'en'
  const said = await Promise.all(parts.map(async (p) => (p.match ? p.text : (await phonemize(p.text, espeak)).join(' '))))
  let ps = said
    .join('')
    .replace(/kəkˈoːɹoʊ/g, 'kˈoʊkəɹoʊ')
    .replace(/kəkˈɔːɹəʊ/g, 'kˈəʊkəɹəʊ')
    .replace(/ʲ/g, 'j')
    .replace(/r/g, 'ɹ')
    .replace(/x/g, 'k')
    .replace(/ɬ/g, 'l')
    .replace(/(?<=[a-zɹː])(?=hˈʌndɹɪd)/g, ' ')
    .replace(/ z(?=[;:,.!?¡¿—…"«»“” ]|$)/g, 'z')
  if (lang === 'a') ps = ps.replace(/(?<=nˈaɪn)ti(?!ː)/g, 'di')
  return ps.trim()
}

// ---- Voices ----

// A voice is one style file (voices/<id>.bin: 510 x 256 floats), or a blend of a few.
export type KokoroVoiceMix = { id: string; weight: number }[]

export function blendStyles(styles: Float32Array[], weights: number[]): Float32Array {
  const total = weights.reduce((a, b) => a + b, 0) || 1
  const out = new Float32Array(styles[0].length)
  styles.forEach((s, i) => {
    const w = weights[i] / total
    for (let j = 0; j < out.length; j++) out[j] += s[j] * w
  })
  return out
}

// The style row for an input of `tokens` phoneme tokens (without the two pads).
export function styleRow(style: Float32Array, tokens: number): Float32Array {
  const row = Math.min(Math.max(tokens, 0), STYLE_ROWS - 1)
  return style.slice(row * STYLE_DIM, row * STYLE_DIM + STYLE_DIM)
}

// ---- Phonemes -> token ids ----
// Kokoro's tokenizer (tokenizer.json) is one id per phoneme character, padded
// with "$" (0) at both ends; characters it doesn't know are dropped.

export const KOKORO_MAX_TOKENS = 510 // without the two pads

export function kokoroTokenize(phonemes: string, vocab: Record<string, number>): number[] {
  const ids: number[] = []
  for (const ch of phonemes) {
    const id = vocab[ch]
    if (id !== undefined && ch !== '$') ids.push(id)
    if (ids.length >= KOKORO_MAX_TOKENS) break
  }
  return [0, ...ids, 0]
}

// The vocabulary from tokenizer.json.
export function kokoroVocab(tokenizerJson: string): Record<string, number> {
  const vocab = JSON.parse(tokenizerJson)?.model?.vocab
  if (!vocab || typeof vocab !== 'object') throw new Error('tokenizer.json has no vocabulary')
  return vocab as Record<string, number>
}

// ---- The model ----
// `run` is one ONNX inference (onnxruntime-node in Evani.App's speech process;
// either runtime in the tests): input_ids [1, n] int64, style [1, 256], speed [1] -> waveform.

export type KokoroRun = (ids: number[], style: Float32Array, speed: number) => Promise<Float32Array>

export interface Kokoro {
  // One chunk of text (a sentence or so) -> 24 kHz mono samples.
  generate(text: string, voice: KokoroVoiceMix, speed: number): Promise<Float32Array>
  phonemes(text: string, lang: 'a' | 'b'): Promise<string>
}

export function createKokoro(deps: {
  run: KokoroRun
  phonemize: Phonemize
  vocab: Record<string, number>
  loadStyle: (id: string) => Promise<Float32Array>
}): Kokoro {
  const styles = new Map<string, Float32Array>()
  const style = async (mix: KokoroVoiceMix): Promise<Float32Array> => {
    const key = mix.map((m) => `${m.id}*${m.weight}`).join('+')
    if (!styles.has(key)) {
      const parts = await Promise.all(mix.map((m) => deps.loadStyle(m.id)))
      styles.set(key, parts.length === 1 ? parts[0] : blendStyles(parts, mix.map((m) => m.weight)))
    }
    return styles.get(key)!
  }
  const phonemes = (text: string, lang: 'a' | 'b') => kokoroPhonemes(text, lang, deps.phonemize)
  return {
    phonemes,
    async generate(text, voice, speed) {
      if (!voice.length) throw new Error('No voice')
      const lang = voice[0].id[0] === 'a' ? 'a' : 'b'
      const ps = await phonemes(text, lang)
      const ids = kokoroTokenize(ps, deps.vocab)
      if (ids.length <= 2) return new Float32Array(0)
      return deps.run(ids, styleRow(await style(voice), ids.length - 2), speed)
    }
  }
}
