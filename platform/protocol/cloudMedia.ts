// Bounded generator profiles. These never confer chat/orchestration authority.
import { checkMediaRequest, mediaCapability, MediaCapabilityError, type MediaAttachments, type MediaOptions } from './cloudMediaCapabilities.ts'
export type CloudMediaProfile = 'qwen-image' | 'wan26-video' | 'chatterbox-audio' | 'flux-kontext-image' | 'wan21-image-video' | 'together-image' | 'together-edit' | 'together-video' | 'together-audio'
export type CloudMediaKind = 'image' | 'video' | 'audio'
export interface CloudMediaVariant { size?: string; duration?: number; voice?: string; maxPromptChars?: number }
export interface CloudMediaInput { prompt: string; negativePrompt?: string; seed?: number; sourceJobId?: string; options?: MediaOptions; media?: MediaAttachments }
export interface CloudMediaResult { type: 'media'; profile: CloudMediaProfile; kind: CloudMediaKind; artifact: { url: string; mimeType: string; extension: string; sha256?: string } }
export interface CloudAudioPricing { kind: 'audio-duration'; microcreditsPerSecond: number; maxDurationMs: number; reservationMicrocredits: number }
export interface CloudMediaModelView { id: string; label: string; profile: CloudMediaProfile; kind: CloudMediaKind; variant: CloudMediaVariant; priceMicrocredits: number; executionVersion: string; requiresSourceImage?: boolean; outputNote?: string; audioPricing?: CloudAudioPricing; costCeiling?: boolean }
// Why a job failed or was cancelled, in plain words for the agent and owner (code: the provider's own error code, or an Evani one).
export interface CloudMediaFailure { code: string; message: string }
export interface CloudMediaJob { id: string; modelId: string; state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown'; dispatchPending?: boolean; billingState: 'reserved' | 'settled' | 'usage-pending'; billingHoldReason?: 'audio-duration-unverified' | 'audio-duration-exceeds-reservation' | 'provider-cost-unverified' | 'provider-cost-exceeds-reservation'; metering?: { durationSeconds: number; chargedMicrocredits: number }; failure?: CloudMediaFailure; result?: CloudMediaResult }
export const CLOUD_MEDIA_PROFILES = {
  'together-image': { kind: 'image', endpoint: 'images/generations', output: 'data', host: 'api.together.ai', maxBytes: 25 * 1024 * 1024 },
  'together-edit': { kind: 'image', endpoint: 'images/generations', output: 'data', host: 'api.together.ai', maxBytes: 25 * 1024 * 1024 },
  'together-video': { kind: 'video', endpoint: 'videos', output: 'outputs', host: 'api.together.ai', maxBytes: 150 * 1024 * 1024 },
  'together-audio': { kind: 'audio', endpoint: 'audio/speech', output: 'audio', host: 'api.together.ai', maxBytes: 12 * 1024 * 1024 },
  'qwen-image': { kind: 'image', endpoint: 'qwen-image-t2i', output: 'image_url', host: 'image.runpod.ai', maxBytes: 25 * 1024 * 1024 },
  'wan26-video': { kind: 'video', endpoint: 'wan-2-6-t2v', output: 'video_url', host: 'video.runpod.ai', maxBytes: 150 * 1024 * 1024 },
  'chatterbox-audio': { kind: 'audio', endpoint: 'chatterbox-turbo', output: 'audio_url', host: 'audio.runpod.ai', maxBytes: 12 * 1024 * 1024 },
  'flux-kontext-image': { kind: 'image', endpoint: 'black-forest-labs-flux-1-kontext-dev', output: 'image_url', host: 'image.runpod.ai', maxBytes: 25 * 1024 * 1024 },
  'wan21-image-video': { kind: 'video', endpoint: 'wan-2-1-i2v-720', output: 'video_url', host: 'video.runpod.ai', maxBytes: 150 * 1024 * 1024 }
} as const
export const mediaOutputNote = (profile: CloudMediaProfile): string | undefined => profile.startsWith('together-') ? 'The displayed maximum is reserved before starting. Final usage plus 10% is charged once; unused reserved credits are returned. No GPU startup or idle fee.' : profile === 'wan21-image-video' ? 'About 5 seconds. Output aspect ratio and dimensions follow the source image; the 720p-class request does not guarantee 1280 × 720 output.' : undefined
export const mediaNeedsImage = (profile: CloudMediaProfile): boolean => profile === 'flux-kontext-image' || profile === 'wan21-image-video' || profile === 'together-edit'
const voices = new Set(['aaron','abigail','anaya','andy','archer','brian','chloe','dylan','emmanuel','ethan','evelyn','gavin','gordon','ivan','laura','lucy','madison','marisol','meera','walter'])
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const bad = (): never => { throw new Error('Invalid or unsupported media settings.') }
export function mediaVariant(profile: CloudMediaProfile, raw: unknown): CloudMediaVariant {
  if (!Object.hasOwn(CLOUD_MEDIA_PROFILES, profile) || !object(raw)) return bad()
  if (profile.startsWith('together-')) {
    if (profile === 'together-audio') {
      if (Object.keys(raw).some(k => !['voice', 'maxPromptChars'].includes(k)) || typeof raw.voice !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(raw.voice) || raw.maxPromptChars !== 500) return bad()
      return { voice: raw.voice, maxPromptChars: 500 }
    }
    if (Object.keys(raw).some(k => !['size', ...(profile === 'together-video' ? ['duration'] : [])].includes(k))) return bad()
    if (profile === 'together-video') { if (raw.size !== '1280*720' || raw.duration !== 5) return bad(); return { size: raw.size, duration: 5 } }
    if (raw.size !== '1024*1024') return bad()
    return { size: raw.size }
  }
  const keys = profile === 'chatterbox-audio' ? ['voice', 'maxPromptChars'] : profile === 'wan26-video' || profile === 'wan21-image-video' ? ['size', 'duration'] : ['size']
  if (Object.keys(raw).some(k => !keys.includes(k))) return bad()
  if (profile === 'chatterbox-audio') {
    if (typeof raw.voice !== 'string' || !voices.has(raw.voice) || !Number.isInteger(raw.maxPromptChars) || Number(raw.maxPromptChars) < 1 || Number(raw.maxPromptChars) > 2000) return bad()
    return { voice: raw.voice, maxPromptChars: Number(raw.maxPromptChars) }
  }
  if (typeof raw.size !== 'string') return bad()
  if (profile === 'flux-kontext-image') { if (raw.size !== '1024*1024') return bad(); return { size: raw.size } }
  if (profile === 'wan21-image-video') { if (raw.size !== '1280*720' || raw.duration !== 5) return bad(); return { size: raw.size, duration: 5 } }
  if (profile === 'wan26-video') {
    if (!['1280*720','1920*1080','720*1280','1080*1920'].includes(raw.size) || typeof raw.duration !== 'number' || ![5,10,15].includes(raw.duration)) return bad()
    return { size: raw.size, duration: Number(raw.duration) }
  }
  const match = /^(\d{3,4})\*(\d{3,4})$/.exec(raw.size)
  if (!match || [Number(match[1]), Number(match[2])].some(n => n < 256 || n > 2048 || n % 16 !== 0)) return bad()
  return { size: raw.size }
}
// Together models: options and attachments are checked against the model's
// capability entry (cloudMediaCapabilities.ts), which throws a readable
// MediaCapabilityError. Every other path throws the generic error.
function togetherInput(profile: CloudMediaProfile, v: CloudMediaVariant, raw: unknown, modelId: string | undefined): CloudMediaInput {
  const cap = modelId ? mediaCapability(modelId) : undefined
  if (!cap || !object(raw) || Object.keys(raw).some(k => !['prompt', 'negativePrompt', 'seed', 'options', 'media', ...(profile === 'together-edit' ? ['sourceJobId'] : [])].includes(k))) return bad()
  if (typeof raw.prompt !== 'string' || !raw.prompt.trim() || raw.prompt.includes('\0') || profile === 'together-audio' && raw.prompt.length > v.maxPromptChars!) return bad()
  // -1 has always meant "provider random": send no seed.
  const seed = raw.seed === -1 ? undefined : raw.seed
  const checked = checkMediaRequest(modelId!, { prompt: raw.prompt, seed, negativePrompt: raw.negativePrompt, options: raw.options, media: raw.media })
  const out: CloudMediaInput = { prompt: raw.prompt }
  if (raw.negativePrompt !== undefined) out.negativePrompt = raw.negativePrompt as string
  if (seed !== undefined) out.seed = Number(seed)
  if (profile === 'together-edit') {
    const job = raw.sourceJobId !== undefined, upload = !!checked.media?.sourceImage
    if (job === upload) throw new MediaCapabilityError(`${cap.label} needs exactly one picture to edit: a project picture or an earlier Evani image job.`)
    if (job) { if (typeof raw.sourceJobId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(raw.sourceJobId)) return bad(); out.sourceJobId = raw.sourceJobId }
  }
  if (checked.options) out.options = checked.options
  if (checked.media) out.media = checked.media
  return out
}
export function mediaInput(profile: CloudMediaProfile, variant: CloudMediaVariant, raw: unknown, modelId?: string): CloudMediaInput {
  const v = mediaVariant(profile, variant)
  if (profile.startsWith('together-')) return togetherInput(profile, v, raw, modelId)
  if (!object(raw) || Object.keys(raw).some(k => !['prompt','negativePrompt','seed','sourceJobId'].includes(k))) return bad()
  if (typeof raw.prompt !== 'string' || !raw.prompt.trim() || raw.prompt.length > (profile === 'chatterbox-audio' || profile === 'together-audio' ? v.maxPromptChars! : 2000) || raw.prompt.includes('\0')) return bad()
  const out: CloudMediaInput = { prompt: raw.prompt }
  if (mediaNeedsImage(profile)) {
    if (typeof raw.sourceJobId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(raw.sourceJobId)) return bad()
    out.sourceJobId = raw.sourceJobId
  } else if (raw.sourceJobId !== undefined) return bad()
  if (raw.negativePrompt !== undefined) {
    if (profile.startsWith('together-') || profile === 'chatterbox-audio' || typeof raw.negativePrompt !== 'string' || raw.negativePrompt.length > 1000 || raw.negativePrompt.includes('\0')) return bad()
    out.negativePrompt = raw.negativePrompt
  }
  if (raw.seed !== undefined) {
    if (profile === 'together-audio' || profile === 'together-video' || profile === 'chatterbox-audio' || !Number.isInteger(raw.seed) || Number(raw.seed) < -1 || Number(raw.seed) > 2_147_483_647) return bad()
    out.seed = Number(raw.seed)
  }
  return out
}
// Evani's file host, and what an Evani.App that takes its links says when it asks for a job (`?links=files`): the server
// then hands out the generated file from there. An app that does not say so (one installed before this) still gets the
// Amazon link it knows, until the server is told to stop that (platform/server/src/cloudMedia.ts).
export const MEDIA_FILE_HOST = 'files.evani.app'
export const MEDIA_LINKS_QUERY = { links: 'files' } as const
export function mediaArtifact(profile: CloudMediaProfile, rawUrl: unknown, sha256?: unknown): CloudMediaResult {
  if (!Object.hasOwn(CLOUD_MEDIA_PROFILES, profile) || typeof rawUrl !== 'string' || rawUrl.length > 4096) return bad()
  const config = CLOUD_MEDIA_PROFILES[profile], url = new URL(rawUrl)
  if (profile.startsWith('together-')) {
    const owned = url.hostname === 'evaniplatform-files8e6940b8-kr2fei2xwgjz.s3.eu-west-2.amazonaws.com' &&
      /^\/cloud-media\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[a-f0-9]{64}\.(png|wav|mp4)$/.test(url.pathname) && url.searchParams.has('X-Amz-Signature')
    // The same file from Evani's own file host (the account API's attack guard, docs/api-attack-cost.md: an Amazon link
    // can be shared and downloaded without limit at the owner's cost; the file host's link lasts two minutes and stands
    // behind Cloudflare's rate limit). Exactly its signed download link, named after the file's own SHA-256.
    const hosted = url.hostname === MEDIA_FILE_HOST && /^\/b\/bundles\/x\/[a-f0-9]{40}$/.test(url.pathname) &&
      [...url.searchParams.keys()].sort().join() === 'exp,name,sig' && /^\d{9,11}$/.test(url.searchParams.get('exp') ?? '') && /^[a-f0-9]{64}$/.test(url.searchParams.get('sig') ?? '')
    if ((!owned && !hosted) || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) return bad()
    const extension = config.kind === 'image' ? 'png' : config.kind === 'audio' ? 'wav' : 'mp4'
    if (hosted ? url.searchParams.get('name') !== `${sha256}.${extension}` : !url.pathname.endsWith(`/${sha256}.${extension}`)) return bad()
    return { type: 'media', profile, kind: config.kind, artifact: { url: url.toString(), extension, mimeType: config.kind === 'image' ? 'image/png' : config.kind === 'audio' ? 'audio/wav' : 'video/mp4', sha256 } }
  }
  // Exact Qwen delivery host/path observed on the operator's existing completed
  // pilot (2026-10-19). Never accept arbitrary CloudFront distributions.
  const qwenCdn = profile === 'qwen-image' && url.hostname === 'd2h7xmz5gqybh9.cloudfront.net' && /^\/output\/[A-Za-z0-9_-]+\.(png|jpe?g|webp)$/i.test(url.pathname) && !url.search
  // FLUX.1 Kontext pilot 2026-10-19 used the same distribution, with PNG
  // output and no query. Keep this exception scoped to that exact profile.
  const kontextCdn = profile === 'flux-kontext-image' && url.hostname === 'd2h7xmz5gqybh9.cloudfront.net' && /^\/output\/[A-Za-z0-9_-]+\.png$/i.test(url.pathname) && !url.search
  // WAN2.1 I2V completed pilot 2026-10-19: same fixed distribution, MP4
  // under /output/, without query. This does not authorize other video profiles.
  const wan21Cdn = profile === 'wan21-image-video' && url.hostname === 'd2h7xmz5gqybh9.cloudfront.net' && /^\/output\/[A-Za-z0-9_-]+\.mp4$/i.test(url.pathname) && !url.search
  const wanDelivery = profile === 'wan26-video' && url.hostname === 'image.runpod.ai' && /^\/wan-2\.6-t2v\/[a-f0-9]{32}\/result\.mp4$/.test(url.pathname) && !url.search
  const speechPath = /^\/chatterbox-turbo\/([a-z]+)-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.wav$/.exec(url.pathname)
  const speechDelivery = profile === 'chatterbox-audio' && url.hostname === 'image.runpod.ai' && !!speechPath && voices.has(speechPath[1]) && !url.search
  if (url.protocol !== 'https:' || (url.hostname !== config.host && !qwenCdn && !kontextCdn && !wan21Cdn && !wanDelivery && !speechDelivery) || url.port || url.username || url.password || url.hash) return bad()
  const extension = /\.([a-z0-9]+)$/i.exec(url.pathname)?.[1]?.toLowerCase()
  const types: Record<string, string> = config.kind === 'image' ? { png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp' } : config.kind === 'video' ? { mp4:'video/mp4' } : { wav:'audio/wav' }
  if (!extension || !types[extension]) return bad()
  if (sha256 !== undefined && (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256))) return bad()
  return { type:'media',profile,kind:config.kind,artifact:{url:url.toString(),mimeType:types[extension],extension,...(typeof sha256 === 'string' ? {sha256} : {})} }
}

// Signed delivery URLs rotate. Source-image permission remains tied to bytes,
// not an expiring signature, while legacy URL-only jobs keep their old identity.
export function mediaSourceIdentity(result: CloudMediaResult): unknown {
  return result.profile.startsWith('together-') && result.artifact.sha256
    ? { type: result.type, profile: result.profile, kind: result.kind, sha256: result.artifact.sha256 }
    : result
}
