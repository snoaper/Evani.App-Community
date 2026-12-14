import { invoiceEmailValid } from './cloudPurchase'
// Customer-facing Evani service facts. Upstream providers and secrets never cross this boundary.
export type CloudState = 'not-configured' | 'unavailable' | 'ready'
export type ModelCapability = 'language' | 'orchestration' | 'image' | 'video' | 'audio' | 'vision' | 'transcription'
export type CloudModelRole = 'worker' | 'generator' | 'processor'
export interface CloudTokenPrice { inputCreditsPerMillion: number; outputCreditsPerMillion: number; cachedInputCreditsPerMillion?: number }
export interface EvaniCloudStatus {
  schemaVersion: 1
  service: { state: CloudState; message: string }
  wallet: { state: 'available' | 'unavailable'; availableCredits: number | null; reservedCredits: number | null; unit: 'credits' }
  commerce: { checkoutMode?: 'managed'; state: CloudState; purchaseEnabled: boolean; message: string; packs: { id: string; credits: number; amountMinor: number; currency: string }[]; quoteRequired?: boolean; currency?: string; minimumAmountMinor?: number; maximumAmountMinor?: number; presetAmountsMinor?: number[]; allowedCountries?: string[]; invoiceEmail?: string | null }
  models: { id: string; label: string; role: CloudModelRole; capabilities: ModelCapability[]; supportsImages?: boolean; supportsReasoningEffort?: boolean; supportedEfforts?: ('low' | 'medium' | 'high')[]; maxInputTokens?: number; maxOutputTokens?: number; tokenPrice?: CloudTokenPrice | null; state: CloudState; reason?: string; price: { credits: number; unit: 'request' | 'second'; maximum?: boolean } | null }[]
  spentToday?: number // Evani credits spent today, added by the app's own status reply (main/evaniDailyCredits.ts)
}

export function cloudUnavailable(message = 'Evani Cloud is not available from this server yet. Local models and your connected AI accounts remain available.'): EvaniCloudStatus {
  return { schemaVersion: 1, service: { state: 'unavailable', message }, wallet: { state: 'unavailable', availableCredits: null, reservedCredits: null, unit: 'credits' }, commerce: { state: 'unavailable', purchaseEnabled: false, message, packs: [] }, models: [] }
}

const states = new Set(['not-configured', 'unavailable', 'ready'])
const capabilities = new Set(['language', 'orchestration', 'image', 'video', 'audio', 'vision', 'transcription'])
const text = (v: unknown, max = 500): string => typeof v === 'string' ? v.slice(0, max) : ''
const credit = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER / 1_000_000

export function parseCloudStatus(raw: any): EvaniCloudStatus {
  if (raw?.schemaVersion !== 1 || !states.has(raw?.service?.state) || !states.has(raw?.commerce?.state)) return cloudUnavailable('The Evani server returned an unsupported cloud-service response.')
  const validWallet = raw.wallet?.state === 'available' && credit(raw.wallet.availableCredits) && credit(raw.wallet.reservedCredits)
  return {
    schemaVersion: 1,
    service: { state: raw.service.state, message: text(raw.service.message) },
    wallet: { state: validWallet ? 'available' : 'unavailable', availableCredits: validWallet ? raw.wallet.availableCredits : null, reservedCredits: validWallet ? raw.wallet.reservedCredits : null, unit: 'credits' },
    commerce: { ...(raw.commerce.checkoutMode==='managed'?{checkoutMode:'managed' as const}:{}), invoiceEmail: invoiceEmailValid(raw.commerce.invoiceEmail) ? raw.commerce.invoiceEmail : null, quoteRequired: raw.commerce.quoteRequired === true, currency: raw.commerce.currency === 'usd' ? 'usd' : undefined,
      minimumAmountMinor: Number.isSafeInteger(raw.commerce.minimumAmountMinor) && raw.commerce.minimumAmountMinor >= 1000 ? raw.commerce.minimumAmountMinor : undefined,
      maximumAmountMinor: Number.isSafeInteger(raw.commerce.maximumAmountMinor) && raw.commerce.maximumAmountMinor <= 1000000 ? raw.commerce.maximumAmountMinor : undefined,
      presetAmountsMinor: Array.isArray(raw.commerce.presetAmountsMinor) ? raw.commerce.presetAmountsMinor.filter((v: unknown) => Number.isSafeInteger(v) && Number(v) >= 1000 && Number(v) <= 1000000) : [],
      allowedCountries: Array.isArray(raw.commerce.allowedCountries) ? raw.commerce.allowedCountries.filter((v: unknown) => typeof v === 'string' && /^[A-Z]{2}$/.test(v)) : [],
      state: raw.commerce.state, purchaseEnabled: raw.commerce.state === 'ready' && raw.commerce.purchaseEnabled === true, message: text(raw.commerce.message), packs: (Array.isArray(raw.commerce.packs) ? raw.commerce.packs : []).slice(0,20).flatMap((p: any) => typeof p.id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(p.id) && credit(p.credits) && p.credits > 0 && Number.isSafeInteger(p.amountMinor) && p.amountMinor > 0 && typeof p.currency === 'string' && /^[a-z]{3}$/.test(p.currency) ? [{ id:p.id, credits:p.credits, amountMinor:p.amountMinor, currency:p.currency }] : []) },
    models: (Array.isArray(raw.models) ? raw.models : []).slice(0, 500).flatMap((m: any) => {
      if (!m || !['worker', 'generator', 'processor'].includes(m.role) || !states.has(m.state) || typeof m.id !== 'string' || !m.id || m.id.length > 200) return []
      const caps = Array.isArray(m.capabilities) ? [...new Set(m.capabilities.filter((c: unknown) => typeof c === 'string' && capabilities.has(c)))] as ModelCapability[] : []
      // A generator can never claim orchestration authority through metadata.
      if (m.role !== 'worker' && caps.some(c => c === 'language' || c === 'orchestration')) return []
      const p = m.tokenPrice
      const tokenPrice: CloudTokenPrice | null = m.role === 'worker' && p && credit(p.inputCreditsPerMillion) && credit(p.outputCreditsPerMillion) && (p.cachedInputCreditsPerMillion === undefined || credit(p.cachedInputCreditsPerMillion)) ? { inputCreditsPerMillion: p.inputCreditsPerMillion, outputCreditsPerMillion: p.outputCreditsPerMillion, ...(p.cachedInputCreditsPerMillion === undefined ? {} : { cachedInputCreditsPerMillion: p.cachedInputCreditsPerMillion }) } : null
      return [{ id: m.id, label: text(m.label, 120) || m.id, role: m.role, capabilities: caps, supportsImages: m.role === 'worker' && m.supportsImages === true, tokenPrice,
        ...(typeof m.supportsReasoningEffort === 'boolean' ? { supportsReasoningEffort: m.supportsReasoningEffort } : {}),
        ...(Array.isArray(m.supportedEfforts) && m.supportedEfforts.every((v: unknown) => ['low', 'medium', 'high'].includes(String(v))) ? { supportedEfforts: [...new Set(m.supportedEfforts)] as ('low' | 'medium' | 'high')[] } : {}),
        ...(Number.isSafeInteger(m.maxInputTokens) && m.maxInputTokens > 0 && m.maxInputTokens <= 1_000_000 ? { maxInputTokens: m.maxInputTokens } : {}),
        ...(Number.isSafeInteger(m.maxOutputTokens) && m.maxOutputTokens > 0 && m.maxOutputTokens <= 100_000 ? { maxOutputTokens: m.maxOutputTokens } : {}),
        state: m.state, ...(m.reason ? { reason: text(m.reason) } : {}), price: ['request', 'second'].includes(m.price?.unit) && credit(m.price.credits) ? { unit: m.price.unit as 'request' | 'second', credits: m.price.credits, ...(m.price.maximum === true ? {maximum: true} : {}) } : null }]
    })
  }
}

export interface CloudModelManagement {
  signedIn: boolean
  accountName: string
  message: string
  models: (EvaniCloudStatus['models'][number] & { active: boolean; mode: 'auto' | 'manual' | 'off'; disabledEfforts?: string[] })[]
}

export interface CloudUpdate {
  management: CloudModelManagement
  status: EvaniCloudStatus
}
