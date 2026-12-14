// The pure part of the Evani Cloud media manifest: model data and checks, no Node modules, so the
// desktop Settings view can import it. cloudMediaCapabilities.ts adds the byte-level file checks (node:crypto) and re-exports this.

export const SRC = {
  serverless: 'https://docs.together.ai/docs/serverless/models',
  videoApi: 'https://docs.together.ai/reference/create-videos',
  videoParams: 'https://docs.together.ai/docs/inference/videos/parameters',
  videoAudio: 'https://docs.together.ai/docs/inference/videos/audio-input',
  seedance: 'https://docs.together.ai/docs/seedance2.5-quickstart',
  wan: 'https://docs.together.ai/docs/wan2.7-quickstart',
  imagesApi: 'https://docs.together.ai/reference/post-images-generations',
  flux2: 'https://docs.together.ai/docs/quickstart-flux-2',
  imageRefs: 'https://docs.together.ai/docs/inference/images/reference-images',
  bflFlux2: 'https://docs.bfl.ai/flux_2/flux2_overview',
  speechApi: 'https://docs.together.ai/reference/audio-speech',
  vision: 'https://docs.together.ai/docs/inference/vision/inputs',
  evani: 'Evani bound (provider publishes no limit; kept within what Evani can check before sending)',
  seedance20: 'Seedance 2.0 family limit reported by third-party hosts (e.g. https://runware.ai/docs/models/bytedance-seedance-2-0); Together only says out-of-range clips are rejected with invalidDuration'
} as const

export type MediaSlotName = 'firstFrame' | 'lastFrame' | 'referenceImages' | 'referenceVideos' | 'referenceAudios' | 'audio' | 'sourceImage'
export type MediaOptionName = 'seconds' | 'resolution' | 'ratio' | 'width' | 'height' | 'voice' | 'language' | 'promptUpsampling'
export type MediaInputKind = 'image' | 'video' | 'audio'
export interface MediaSlot { kind: MediaInputKind; max: number; formats: string[]; maxBytes: number; minSeconds?: number; maxSeconds?: number; totalMaxSeconds?: number; providerField: string; source: string; note?: string }
export interface MediaOption { type: 'int' | 'enum' | 'bool' | 'string'; values?: (string | number)[]; min?: number; max?: number; multipleOf?: number; pattern?: string; default?: string | number | boolean; providerField: string; source: string }
export interface MediaPricing {
  // 'per-second': USD-micro per output second (estimate) and a reservation per
  // billable second (output plus reference-video seconds); settled from the
  // provider's reported cost. 'per-megapixel': exact, settled from pixels.
  // 'per-character': exact, settled from characters.
  unit: 'per-second' | 'per-megapixel' | 'per-character'
  usdMicro: Record<string, number>
  reserveMicrocredits: Record<string, number>
  inputVideoBillable?: boolean
  source: string
  note: string
}
export interface MediaCapability {
  modelId: string; label: string; upstreamModel: string; kind: MediaInputKind
  status: 'documented' | 'partly-documented' | 'undocumented'
  accepts: { text: true; image: boolean; video: boolean; audio: boolean }
  prompt: { min: number; max: number; source: string }
  seed?: { min: number; max: number; source: string }
  negativePrompt?: { max: number; source: string }
  slots: Partial<Record<MediaSlotName, MediaSlot>>
  // Slots in different groups cannot be combined in one request.
  exclusive?: MediaSlotName[][]
  options: Partial<Record<MediaOptionName, MediaOption>>
  pricing: MediaPricing
  unconfirmed: string[]
}
const IMAGE_FORMATS = ['image/png', 'image/jpeg', 'image/webp']
const VIDEO_FORMATS = ['video/mp4', 'video/quicktime']
const AUDIO_FORMATS = ['audio/wav', 'audio/mpeg']
export const MEDIA_INPUT_MAX_BYTES: Record<MediaInputKind, number> = { image: 10 * 1024 * 1024, video: 50 * 1024 * 1024, audio: 15 * 1024 * 1024 }
export const MEDIA_REQUEST_MAX_BYTES = 120 * 1024 * 1024
const img = (max: number, providerField: string, source: string, note?: string): MediaSlot => ({ kind: 'image', max, formats: IMAGE_FORMATS, maxBytes: MEDIA_INPUT_MAX_BYTES.image, providerField, source, ...(note ? { note } : {}) })
const ttsVoice = (fallback: string): MediaOption => ({ type: 'string', pattern: '^[A-Za-z0-9 _()+.:-]{1,100}$', default: fallback, providerField: 'voice', source: SRC.speechApi })
const ttsLanguage: MediaOption = { type: 'string', pattern: '^[a-z]{2}(-[a-z]{2})?$', default: 'en', providerField: 'language', source: SRC.speechApi }
const speech = (modelId: string, label: string, upstreamModel: string, voice: string, usdMicroPerChar: number, reserve: number, note: string): MediaCapability => ({
  modelId, label, upstreamModel, kind: 'audio', status: 'documented', accepts: { text: true, image: false, video: false, audio: false },
  prompt: { min: 1, max: 500, source: SRC.evani }, slots: {}, options: { voice: ttsVoice(voice), language: ttsLanguage },
  pricing: { unit: 'per-character', usdMicro: { char: usdMicroPerChar }, reserveMicrocredits: { default: reserve }, source: SRC.serverless, note: 'Charged per character of text.' },
  unconfirmed: [note]
})

export const MEDIA_CAPABILITIES: Record<string, MediaCapability> = {
  'seedance-2-5': {
    modelId: 'seedance-2-5', label: 'Seedance 2.5', upstreamModel: 'ByteDance/Seedance-2.5', kind: 'video', status: 'documented',
    accepts: { text: true, image: true, video: true, audio: true },
    prompt: { min: 2, max: 10000, source: SRC.seedance },
    slots: {
      firstFrame: img(1, 'media.frame_images[frame=first]', SRC.seedance, 'Image to video: the clip starts on this picture.'),
      lastFrame: img(1, 'media.frame_images[frame=last]', SRC.seedance, 'With a first frame: the clip ends on this picture.'),
      referenceImages: img(30, 'media.reference_images', SRC.seedance, 'Keeps a character, object or style the same through the clip.'),
      referenceVideos: { kind: 'video', max: 10, formats: VIDEO_FORMATS, maxBytes: MEDIA_INPUT_MAX_BYTES.video, minSeconds: 2, maxSeconds: 15, totalMaxSeconds: 15, providerField: 'media.reference_videos[].video', source: `${SRC.seedance}; durations: ${SRC.seedance20}` },
      referenceAudios: { kind: 'audio', max: 10, formats: AUDIO_FORMATS, maxBytes: MEDIA_INPUT_MAX_BYTES.audio, minSeconds: 2, maxSeconds: 15, totalMaxSeconds: 15, providerField: 'media.reference_audios', source: `${SRC.seedance}; durations: ${SRC.seedance20}`, note: 'Drives lip sync, beat or narration; usually paired with a reference picture or video.' }
    },
    exclusive: [['firstFrame', 'lastFrame'], ['referenceImages', 'referenceVideos', 'referenceAudios']],
    options: {
      seconds: { type: 'int', min: 4, max: 30, default: 5, providerField: 'seconds', source: SRC.seedance },
      resolution: { type: 'enum', values: ['480p', '720p'], default: '720p', providerField: 'resolution', source: SRC.seedance }
    },
    pricing: { unit: 'per-second', usdMicro: { '480p': 115_000, '720p': 249_000 }, reserveMicrocredits: { '480p': 500_000, '720p': 1_000_000 }, inputVideoBillable: true, source: SRC.seedance,
      note: 'Together lists 480p at $0.115/s and 720p "from" $0.249/s. Reference videos may add cost, so their seconds count toward the maximum. The final charge is the provider\'s reported cost plus 10%, never above the maximum.' },
    unconfirmed: ['Reference video and audio clip lengths (2-15 s each, 15 s in total) come from the Seedance 2.0 family; Together does not publish them for 2.5.', 'Whether reference videos raise the provider price is not published.']
  },
  'wan-2-7-t2v': {
    modelId: 'wan-2-7-t2v', label: 'Wan 2.7', upstreamModel: 'Wan-AI/wan2.7-t2v', kind: 'video', status: 'documented',
    accepts: { text: true, image: false, video: false, audio: true },
    prompt: { min: 1, max: 5000, source: SRC.wan },
    seed: { min: 0, max: 2_147_483_647, source: SRC.wan },
    negativePrompt: { max: 500, source: SRC.wan },
    slots: { audio: { kind: 'audio', max: 1, formats: AUDIO_FORMATS, maxBytes: 15 * 1024 * 1024, minSeconds: 3, maxSeconds: 30, providerField: 'media.audio_inputs', source: SRC.videoAudio, note: 'Soundtrack or voice the video follows; longer audio is cut, shorter leaves silence.' } },
    options: {
      seconds: { type: 'int', min: 2, max: 15, default: 5, providerField: 'seconds', source: SRC.wan },
      resolution: { type: 'enum', values: ['720P', '1080P'], default: '720P', providerField: 'resolution', source: SRC.wan },
      ratio: { type: 'enum', values: ['16:9', '9:16', '1:1', '4:3', '3:4'], default: '16:9', providerField: 'ratio', source: SRC.wan }
    },
    pricing: { unit: 'per-second', usdMicro: { '720P': 100_000, '1080P': 100_000 }, reserveMicrocredits: { '720P': 400_000, '1080P': 800_000 }, source: SRC.serverless,
      note: 'Together lists $0.10 for Wan 2.7. A 1080P price is not published, so its maximum is doubled. The final charge is the provider\'s reported cost plus 10%.' },
    unconfirmed: ['Price at 1080P is not published.', 'Picture or video inputs need the separate Wan 2.7 image-to-video and reference-to-video models, which are not in the Evani Cloud catalogue.']
  },
  'vidu-q3': {
    modelId: 'vidu-q3', label: 'Vidu Q3', upstreamModel: 'vidu/vidu-q3', kind: 'video', status: 'undocumented',
    accepts: { text: true, image: false, video: false, audio: false },
    prompt: { min: 1, max: 2000, source: SRC.evani }, slots: {}, options: {},
    pricing: { unit: 'per-second', usdMicro: { default: 97_500 }, reserveMicrocredits: { default: 400_000 }, source: SRC.serverless, note: 'Together lists $0.0975. The final charge is the provider\'s reported cost plus 10%.' },
    unconfirmed: ['Together publishes no Vidu Q3 guide. Picture inputs, length and resolution options stay off until a free check of the provider confirms them.']
  },
  'flux-2-max': {
    modelId: 'flux-2-max', label: 'FLUX.2 Max', upstreamModel: 'black-forest-labs/FLUX.2-max', kind: 'image', status: 'partly-documented',
    accepts: { text: true, image: true, video: false, audio: false },
    prompt: { min: 1, max: 2000, source: SRC.evani },
    seed: { min: 0, max: 2_147_483_647, source: SRC.flux2 },
    slots: { referenceImages: img(8, 'reference_images', `${SRC.flux2}; count: ${SRC.bflFlux2}`, 'Pictures to edit or combine; refer to them as image 1, image 2 in the prompt.') },
    options: {
      width: { type: 'int', min: 256, max: 1920, multipleOf: 16, default: 1024, providerField: 'width', source: SRC.flux2 },
      height: { type: 'int', min: 256, max: 1920, multipleOf: 16, default: 1024, providerField: 'height', source: SRC.flux2 },
      promptUpsampling: { type: 'bool', default: true, providerField: 'prompt_upsampling', source: SRC.flux2 }
    },
    pricing: { unit: 'per-megapixel', usdMicro: { mp: 70_000 }, reserveMicrocredits: {}, source: SRC.serverless, note: 'Charged per output megapixel ($0.07 at 50 steps).' },
    unconfirmed: ['Whether reference pictures add input-megapixel cost is not published.']
  },
  'flux-1-1-pro': {
    modelId: 'flux-1-1-pro', label: 'FLUX 1.1 Pro', upstreamModel: 'black-forest-labs/FLUX.1.1-pro', kind: 'image', status: 'documented',
    accepts: { text: true, image: false, video: false, audio: false },
    prompt: { min: 1, max: 2000, source: SRC.evani },
    seed: { min: 0, max: 2_147_483_647, source: SRC.imagesApi },
    slots: {},
    options: {
      width: { type: 'int', min: 256, max: 1440, multipleOf: 32, default: 1024, providerField: 'width', source: SRC.imagesApi },
      height: { type: 'int', min: 256, max: 1440, multipleOf: 32, default: 1024, providerField: 'height', source: SRC.imagesApi }
    },
    pricing: { unit: 'per-megapixel', usdMicro: { mp: 40_000 }, reserveMicrocredits: {}, source: SRC.serverless, note: 'Charged per output megapixel ($0.04).' },
    unconfirmed: ['Size range 256-1440 in steps of 32 is Black Forest Labs\' published range; Together lists no limit.']
  },
  'flux-kontext-max': {
    modelId: 'flux-kontext-max', label: 'FLUX.1 Kontext Max', upstreamModel: 'black-forest-labs/FLUX.1-kontext-max', kind: 'image', status: 'documented',
    accepts: { text: true, image: true, video: false, audio: false },
    prompt: { min: 1, max: 2000, source: SRC.evani },
    seed: { min: 0, max: 2_147_483_647, source: SRC.imagesApi },
    slots: { sourceImage: img(1, 'image_url', SRC.imageRefs, 'The picture to edit (a project picture, or an earlier Evani image job).') },
    options: {},
    pricing: { unit: 'per-megapixel', usdMicro: { mp: 80_000 }, reserveMicrocredits: {}, source: SRC.serverless, note: 'Charged per output megapixel ($0.08).' },
    unconfirmed: []
  },
  'sonic-3': speech('sonic-3', 'Cartesia Sonic 3', 'cartesia/sonic-3', 'a0e99841-438c-4a64-b679-ae501e7d6091', 65, 35_750, 'Voice names come from the provider\'s voice list; an unknown voice is refused by the provider.'),
  'orpheus-3b': speech('orpheus-3b', 'Orpheus 3B', 'canopylabs/orpheus-3b-0.1-ft', 'tara', 15, 8_250, 'Voice names come from the provider\'s voice list; an unknown voice is refused by the provider.'),
  'kokoro-82m': speech('kokoro-82m', 'Kokoro 82M', 'hexgrad/Kokoro-82M', 'af_heart', 4, 2_200, 'Voices can be mixed, e.g. af_bella(2)+af_heart(1).')
}

// Language models: pictures go inline (base64) in the chat request. Video and
// audio input on Together run only on dedicated endpoints, so they stay off.
export interface TextCapability { modelId: string; upstreamModel: string; accepts: { text: true; image: boolean; video: false; audio: false }; images?: { max: number; formats: string[]; maxTotalBytes: number; maxSide: number; source: string }; contextTokens: number; options: string[]; sources: string[] }
const vision = { max: 8, formats: IMAGE_FORMATS, maxTotalBytes: 2 * 1024 * 1024, maxSide: 4096, source: `${SRC.vision}; Evani bound 8 pictures, 2 MB in total` }
const text = (modelId: string, upstreamModel: string, contextTokens: number, pictures: boolean, options: string[] = ['max output tokens up to 8192', 'tools']): TextCapability =>
  ({ modelId, upstreamModel, accepts: { text: true, image: pictures, video: false, audio: false }, ...(pictures ? { images: vision } : {}), contextTokens, options, sources: [SRC.serverless, ...(pictures ? [SRC.vision] : [])] })
export const TEXT_CAPABILITIES: Record<string, TextCapability> = {
  'deepseek-v4-1-flash': text('deepseek-v4-1-flash', 'deepseek-ai/DeepSeek-V4.1-Flash-1017', 1_000_000, true),
  'qwen3-coder-480b': text('qwen3-coder-480b', 'Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8', 262_144, false),
  'glm-5-2': text('glm-5-2', 'zai-org/GLM-5.2', 1_048_575, false),
  'glm-5-3': text('glm-5-3', 'zai-org/GLM-5.3', 1_048_575, false),
  'glm-5-3-flash': text('glm-5-3-flash', 'zai-org/GLM-5.3-Flash', 1_048_575, true),
  'minimax-m3': text('minimax-m3', 'MiniMaxAI/MiniMax-M3', 524_288, true),
  'kimi-k3': text('kimi-k3', 'moonshotai/Kimi-K3', 1_048_576, true, ['max output tokens up to 8192', 'tools', 'reasoning effort low or high']),
  'muse-spark-open-816b': text('muse-spark-open-816b', 'meta-models/Muse-Spark-Open-816B-A42B', 1_048_576, true),
  'gpt-oss-120b': text('gpt-oss-120b', 'openai/gpt-oss-120b', 131_072, false, ['max output tokens up to 8192', 'tools', 'reasoning effort low, medium or high'])
}

// ---- Request shape -------------------------------------------------------
export interface MediaRef { sha256: string; mimeType: string; bytes: number; width?: number; height?: number; durationMs?: number }
export interface MediaOptions { seconds?: number; resolution?: string; ratio?: string; width?: number; height?: number; voice?: string; language?: string; promptUpsampling?: boolean }
export type MediaAttachments = Partial<Record<'firstFrame' | 'lastFrame' | 'audio' | 'sourceImage', MediaRef> & Record<'referenceImages' | 'referenceVideos' | 'referenceAudios', MediaRef[]>>
export const MEDIA_SLOT_NAMES: MediaSlotName[] = ['firstFrame', 'lastFrame', 'referenceImages', 'referenceVideos', 'referenceAudios', 'audio', 'sourceImage']
const LIST_SLOTS = new Set<MediaSlotName>(['referenceImages', 'referenceVideos', 'referenceAudios'])
const SLOT_WORDS: Record<MediaSlotName, string> = { firstFrame: 'a first-frame picture', lastFrame: 'a last-frame picture', referenceImages: 'reference pictures', referenceVideos: 'reference videos', referenceAudios: 'reference audio', audio: 'an audio track', sourceImage: 'a picture to edit' }
const OPTION_ORDER: MediaOptionName[] = ['seconds', 'resolution', 'ratio', 'width', 'height', 'voice', 'language', 'promptUpsampling']

// A readable refusal: what was wrong and what the model accepts.
export class MediaCapabilityError extends Error { readonly code = 'media-capability' }
export const refuse = (message: string): never => { throw new MediaCapabilityError(message) }
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
export const mediaCapability = (modelId: string): MediaCapability | undefined => Object.hasOwn(MEDIA_CAPABILITIES, modelId) ? MEDIA_CAPABILITIES[modelId] : undefined
const mb = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`
const formatWords = (formats: string[]) => formats.map(f => ({ 'image/png': 'PNG', 'image/jpeg': 'JPEG', 'image/webp': 'WebP', 'video/mp4': 'MP4', 'video/quicktime': 'MOV', 'audio/wav': 'WAV', 'audio/mpeg': 'MP3' } as Record<string, string>)[f] ?? f).join(', ')

function ref(raw: unknown, slot: MediaSlot, label: string, what: string): MediaRef {
  if (!plain(raw) || Object.keys(raw).some(k => !['sha256', 'mimeType', 'bytes', 'width', 'height', 'durationMs'].includes(k))) return refuse(`${what} is not a checked file.`)
  if (typeof raw.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(raw.sha256) || typeof raw.mimeType !== 'string' || !Number.isSafeInteger(raw.bytes) || Number(raw.bytes) < 1) return refuse(`${what} is not a checked file.`)
  if (!slot.formats.includes(raw.mimeType)) return refuse(`${label} accepts ${formatWords(slot.formats)} for ${what}; this file is ${formatWords([raw.mimeType])}.`)
  if (Number(raw.bytes) > slot.maxBytes) return refuse(`${what} is ${mb(Number(raw.bytes))}; ${label} takes at most ${mb(slot.maxBytes)} per file.`)
  const out: MediaRef = { sha256: raw.sha256, mimeType: raw.mimeType, bytes: Number(raw.bytes) }
  if (slot.kind === 'image') {
    if (!Number.isSafeInteger(raw.width) || !Number.isSafeInteger(raw.height) || Number(raw.width) < 1 || Number(raw.height) < 1 || raw.durationMs !== undefined) return refuse(`${what} has no checked picture size.`)
    out.width = Number(raw.width); out.height = Number(raw.height)
  } else {
    if (!Number.isSafeInteger(raw.durationMs) || Number(raw.durationMs) < 1 || raw.width !== undefined || raw.height !== undefined) return refuse(`${what} has no checked length.`)
    const seconds = Number(raw.durationMs) / 1000
    if (slot.minSeconds !== undefined && seconds < slot.minSeconds || slot.maxSeconds !== undefined && seconds > slot.maxSeconds) return refuse(`${what} is ${seconds.toFixed(1)} s long; ${label} takes ${slot.minSeconds}-${slot.maxSeconds} s per clip.`)
    out.durationMs = Number(raw.durationMs)
  }
  return out
}

// Checks options and attachments against the model; returns them normalized in
// a fixed key order (both sides compare JSON). Throws MediaCapabilityError.
export function checkMediaRequest(modelId: string, raw: { options?: unknown; media?: unknown; seed?: unknown; negativePrompt?: unknown; prompt?: unknown }): { options?: MediaOptions; media?: MediaAttachments } {
  const cap = mediaCapability(modelId)
  if (!cap) return refuse('This model has no capability entry.')
  const label = cap.label, out: { options?: MediaOptions; media?: MediaAttachments } = {}
  if (typeof raw.prompt === 'string' && (raw.prompt.trim().length < cap.prompt.min || raw.prompt.length > cap.prompt.max)) refuse(`${label} takes a prompt of ${cap.prompt.min}-${cap.prompt.max} characters; this one has ${raw.prompt.length}.`)
  if (raw.seed !== undefined && (!cap.seed || !Number.isInteger(raw.seed) || Number(raw.seed) < cap.seed.min || Number(raw.seed) > cap.seed.max)) refuse(cap.seed ? `${label} takes a seed from ${cap.seed.min} to ${cap.seed.max}.` : `${label} does not take a seed.`)
  if (raw.negativePrompt !== undefined && (!cap.negativePrompt || typeof raw.negativePrompt !== 'string' || raw.negativePrompt.length > cap.negativePrompt.max || raw.negativePrompt.includes('\0'))) refuse(cap.negativePrompt ? `${label} takes a negative prompt of at most ${cap.negativePrompt.max} characters.` : `${label} does not take a negative prompt.`)
  if (raw.options !== undefined) {
    if (!plain(raw.options)) refuse('Options must be an object.')
    const given = raw.options as Record<string, unknown>, options: Record<string, unknown> = {}
    for (const key of Object.keys(given)) if (!OPTION_ORDER.includes(key as MediaOptionName) || !cap.options[key as MediaOptionName]) refuse(`${label} does not take the option "${key}". It takes: ${Object.keys(cap.options).join(', ') || 'no options'}.`)
    for (const key of OPTION_ORDER) {
      const spec = cap.options[key], value = given[key]
      if (!spec || value === undefined) continue
      const ok = spec.type === 'int' ? Number.isSafeInteger(value) && Number(value) >= spec.min! && Number(value) <= spec.max! && (!spec.multipleOf || Number(value) % spec.multipleOf === 0)
        : spec.type === 'enum' ? spec.values!.includes(value as string)
        : spec.type === 'bool' ? typeof value === 'boolean'
        : typeof value === 'string' && new RegExp(spec.pattern!).test(value)
      if (!ok) refuse(`${label} takes ${key} ${spec.type === 'int' ? `from ${spec.min} to ${spec.max}${spec.multipleOf ? ` in steps of ${spec.multipleOf}` : ''}` : spec.type === 'enum' ? `as one of ${spec.values!.join(', ')}` : spec.type === 'bool' ? 'as true or false' : 'as a short name'}.`)
      options[key] = value
    }
    if (Object.keys(options).length) out.options = options as MediaOptions
  }
  if (raw.media !== undefined) {
    if (!plain(raw.media)) refuse('Attachments must be an object.')
    const given = raw.media as Record<string, unknown>, media: Record<string, unknown> = {}
    const accepted = (Object.keys(cap.slots) as MediaSlotName[]).map(n => SLOT_WORDS[n])
    for (const key of Object.keys(given)) {
      if (!MEDIA_SLOT_NAMES.includes(key as MediaSlotName) || !cap.slots[key as MediaSlotName]) refuse(`${label} does not accept ${SLOT_WORDS[key as MediaSlotName] ?? `"${key}"`}. ${accepted.length ? `It accepts ${accepted.join(', ')}.` : 'It accepts text only.'}`)
    }
    let totalBytes = 0
    for (const name of MEDIA_SLOT_NAMES) {
      const slot = cap.slots[name], value = given[name]
      if (!slot || value === undefined) continue
      if (LIST_SLOTS.has(name)) {
        if (!Array.isArray(value) || !value.length) refuse(`Give ${SLOT_WORDS[name]} as a list.`)
        const list = value as unknown[]
        if (list.length > slot.max) refuse(`${label} accepts at most ${slot.max} ${SLOT_WORDS[name]}; this request has ${list.length}.`)
        const refs = list.map((r, i) => ref(r, slot, label, `${SLOT_WORDS[name]} ${i + 1}`))
        const seconds = refs.reduce((n, r) => n + (r.durationMs ?? 0), 0) / 1000
        if (slot.totalMaxSeconds !== undefined && seconds > slot.totalMaxSeconds) refuse(`${label} takes at most ${slot.totalMaxSeconds} s of ${SLOT_WORDS[name]} in total; this request has ${seconds.toFixed(1)} s.`)
        totalBytes += refs.reduce((n, r) => n + r.bytes, 0); media[name] = refs
      } else {
        const r = ref(value, slot, label, SLOT_WORDS[name]); totalBytes += r.bytes; media[name] = r
      }
    }
    if (totalBytes > MEDIA_REQUEST_MAX_BYTES) refuse(`Attachments total ${mb(totalBytes)}; one request takes at most ${mb(MEDIA_REQUEST_MAX_BYTES)}.`)
    if (media.lastFrame && !media.firstFrame) refuse(`${label} needs a first-frame picture before a last-frame picture.`)
    const used = (cap.exclusive ?? []).filter(group => group.some(n => media[n]))
    if (used.length > 1) refuse(`${label} cannot combine ${used[0].map(n => SLOT_WORDS[n]).join(' or ')} with ${used[1].map(n => SLOT_WORDS[n]).join(' or ')} in one request.`)
    if (Object.keys(media).length) out.media = media as MediaAttachments
  }
  return out
}
export function mediaRefs(media: MediaAttachments | undefined): { slot: MediaSlotName; ref: MediaRef }[] {
  if (!media) return []
  return MEDIA_SLOT_NAMES.flatMap(slot => { const v = media[slot]; return v === undefined ? [] : (Array.isArray(v) ? v : [v]).map(ref => ({ slot, ref })) })
}

// ---- Price ---------------------------------------------------------------
// listUsdNanos (per-second video only): the published rate times the seconds
// asked for, in USD nanos before markup. The server charges the greater of it
// and the provider's reported cost, plus 10% once.
export interface MediaQuote { estimateMicrocredits: number; maximumMicrocredits: number; basis: string; listUsdNanos?: string }
const MARKUP = 1.1
const ceil = (n: number) => Math.ceil(n - 1e-9)
export function mediaOutputPixels(modelId: string, options?: MediaOptions): { width: number; height: number } {
  const cap = mediaCapability(modelId)
  return { width: options?.width ?? Number(cap?.options.width?.default ?? 1024), height: options?.height ?? Number(cap?.options.height?.default ?? 1024) }
}
export function mediaQuote(modelId: string, input: { prompt?: string; options?: MediaOptions; media?: MediaAttachments; maxPromptChars?: number }): MediaQuote {
  const cap = mediaCapability(modelId)
  if (!cap) return refuse('This model has no capability entry.')
  const p = cap.pricing
  if (p.unit === 'per-megapixel') {
    const { width, height } = mediaOutputPixels(modelId, input.options), usd = width * height * p.usdMicro.mp / 1_000_000
    const credits = ceil(usd * MARKUP)
    return { estimateMicrocredits: credits, maximumMicrocredits: credits, basis: `${width} x ${height} output (${(width * height / 1_000_000).toFixed(2)} megapixels)` }
  }
  if (p.unit === 'per-character') {
    const chars = Array.from(input.prompt ?? '').length
    return { estimateMicrocredits: ceil(chars * p.usdMicro.char * MARKUP), maximumMicrocredits: p.reserveMicrocredits.default, basis: `${chars} characters of text` }
  }
  const tier = String(input.options?.resolution ?? cap.options.resolution?.default ?? 'default')
  const seconds = Number(input.options?.seconds ?? cap.options.seconds?.default ?? 5)
  const videoSeconds = p.inputVideoBillable ? Math.ceil((input.media?.referenceVideos ?? []).reduce((n, r) => n + (r.durationMs ?? 0), 0) / 1000) : 0
  const usdMicro = p.usdMicro[tier] ?? p.usdMicro.default, reserve = p.reserveMicrocredits[tier] ?? p.reserveMicrocredits.default
  return { estimateMicrocredits: ceil(usdMicro * seconds * MARKUP), maximumMicrocredits: reserve * (seconds + videoSeconds), listUsdNanos: (BigInt(usdMicro) * BigInt(seconds) * 1000n).toString(),
    basis: `${seconds} s at ${tier === 'default' ? 'the standard size' : tier}${videoSeconds ? ` plus ${videoSeconds} s of reference video` : ''}` }
}
// For the paid-model approval card (setModelUseEstimator): credits for a model
// and option set, or undefined for a model this manifest does not price.
export function estimateMediaCredits(modelId: string, option?: { prompt?: string; options?: MediaOptions; media?: MediaAttachments }): number | undefined {
  if (!mediaCapability(modelId)) return undefined
  try { return mediaQuote(modelId, option ?? {}).estimateMicrocredits / 1_000_000 } catch { return undefined }
}

// ---- Helper-facing summary -------------------------------------------------
export function mediaCapabilityView(modelId: string) {
  const cap = mediaCapability(modelId)
  if (!cap) return undefined
  const slots = Object.fromEntries((Object.keys(cap.slots) as MediaSlotName[]).map(n => { const s = cap.slots[n]!; return [n, { accepts: formatWords(s.formats), max: s.max, maxMB: Math.round(s.maxBytes / 1024 / 1024), ...(s.minSeconds !== undefined ? { seconds: `${s.minSeconds}-${s.maxSeconds}` } : {}), ...(s.totalMaxSeconds ? { totalSeconds: s.totalMaxSeconds } : {}), ...(s.note ? { note: s.note } : {}) }] }))
  const options = Object.fromEntries(Object.entries(cap.options).map(([k, o]) => [k, o!.type === 'enum' ? `${o!.values!.join(' | ')} (default ${o!.default})` : o!.type === 'int' ? `${o!.min}-${o!.max}${o!.multipleOf ? ` step ${o!.multipleOf}` : ''} (default ${o!.default})` : `${o!.type} (default ${o!.default})`]))
  return { accepts: (['text', 'image', 'video', 'audio'] as const).filter(k => cap.accepts[k]), attachments: slots, ...(cap.exclusive ? { cannotCombine: cap.exclusive.map(g => g.join('+')) } : {}), options,
    prompt: `${cap.prompt.min}-${cap.prompt.max} characters`, ...(cap.seed ? { seed: true } : {}), ...(cap.negativePrompt ? { negativePrompt: `up to ${cap.negativePrompt.max} characters` } : {}),
    price: cap.pricing.note, credits: creditRates(cap), ...(cap.unconfirmed.length ? { unconfirmed: cap.unconfirmed } : {}) }
}
// Evani credits (10% markup included) per unit, for helpers' estimates.
function creditRates(cap: MediaCapability): Record<string, unknown> {
  const p = cap.pricing, c = (usdMicro: number) => Math.round(usdMicro * MARKUP) / 1_000_000
  if (p.unit === 'per-megapixel') return { perMegapixel: c(p.usdMicro.mp) }
  if (p.unit === 'per-character') return { perCharacter: c(p.usdMicro.char), maximum: p.reserveMicrocredits.default / 1_000_000 }
  return { perSecond: Object.fromEntries(Object.entries(p.usdMicro).map(([k, v]) => [k, c(v)])), maximumPerSecond: Object.fromEntries(Object.entries(p.reserveMicrocredits).map(([k, v]) => [k, v / 1_000_000])), ...(p.inputVideoBillable ? { referenceVideoSecondsCountTowardMaximum: true } : {}) }
}
export function capabilityLine(modelId: string): string | undefined {
  const media = mediaCapability(modelId)
  if (media) {
    const attach = (Object.keys(media.slots) as MediaSlotName[]).map(n => `${SLOT_WORDS[n]} (up to ${media.slots[n]!.max})`)
    const opts = Object.keys(media.options)
    return `accepts text${attach.length ? `, ${attach.join(', ')}` : ' only'}${opts.length ? `; options ${opts.join(', ')}` : ''}${media.seed ? ', seed' : ''}${media.negativePrompt ? ', negative prompt' : ''}`
  }
  const t = Object.hasOwn(TEXT_CAPABILITIES, modelId) ? TEXT_CAPABILITIES[modelId] : undefined
  return t ? `accepts text${t.images ? `, pictures (up to ${t.images.max}, PNG/JPEG/WebP, 2 MB in total)` : ' only'}; ${t.options.join(', ')}` : undefined
}

