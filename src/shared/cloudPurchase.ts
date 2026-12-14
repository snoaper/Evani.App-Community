import type { CloudBillingCustomer, CloudCreditQuoteView } from '../../platform/protocol/cloudCommerce'
import { CLOUD_CREDIT_MINIMUM_MINOR, CLOUD_CREDIT_MAXIMUM_MINOR } from '../../platform/protocol/cloudCommerce'
export type { CloudBillingCustomer, CloudCreditQuoteView }
export interface CloudQuoteRequest { requestId: string; amountMinor: number; customer: CloudBillingCustomer }
export interface CloudPurchaseReceipt { orderId: string; state: 'pending' | 'paid'; credits: number; currency: string; netMinor: number; taxMinor: number | null; totalMinor: number; refundedMinor: number; merchantFee: { amountMinor: number; currency: string } | null; merchantFeeChargedToCustomer: false; invoice: { status: 'pending' | 'sent' | 'failed'; email: string; number?: string; url?: string } | null }
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0
export const purchaseId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(v)
const field = (v: unknown, max: number) => typeof v === 'string' && v.trim().length > 0 && v.length <= max && !/[\x00-\x1f]/.test(v)
export const invoiceEmailValid = (v: unknown): v is string => typeof v === 'string' && v.length <= 254 && /^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(v)
export function cloudInvoiceUrl(value: unknown): boolean {
  try { const u = new URL(String(value)); return u.protocol === 'https:' && u.hostname === 'invoice.stripe.com' && !u.port && !u.username && !u.password && !u.hash && u.pathname.startsWith('/i/') } catch { return false }
}
export function quoteRequest(v: any): CloudQuoteRequest {
  const c = v?.customer, a = c?.address
  if (!purchaseId(v?.requestId) || !integer(v?.amountMinor) || v.amountMinor < CLOUD_CREDIT_MINIMUM_MINOR || v.amountMinor > CLOUD_CREDIT_MAXIMUM_MINOR) throw Error('Choose at least 10 Evani credits before VAT.')
  if (!c || !['private', 'business'].includes(c.type) || !field(c.name, 120) || !a || !/^[A-Z]{2}$/.test(a.country) || !field(a.line1, 200) || !field(a.city, 100) || !field(a.postalCode, 20) || a.state !== undefined && !field(a.state, 100)) throw Error('Complete the billing name and address.')
  if (c.taxId && (c.type !== 'business' || c.taxId.type !== 'eu_vat' || !field(c.taxId.value, 50))) throw Error('Enter a valid business VAT number.')
  return { requestId: v.requestId, amountMinor: v.amountMinor, customer: { type: c.type, name: c.name.trim(), address: { country: a.country, line1: a.line1.trim(), city: a.city.trim(), postalCode: a.postalCode.trim(), ...(a.state ? { state: a.state.trim() } : {}) }, ...(c.taxId ? { taxId: { type: 'eu_vat', value: c.taxId.value.trim() } } : {}) } }
}
export function quoteView(v: any): CloudCreditQuoteView {
  if (!v || !/^[a-f0-9]{64}$/.test(v.id) || v.currency !== 'usd' || !integer(v.netMinor) || !integer(v.taxMinor) || !integer(v.totalMinor) || v.totalMinor !== v.netMinor + v.taxMinor || v.credits !== v.netMinor / 100 || !integer(v.createdAt) || !integer(v.expiresAt) || v.expiresAt <= v.createdAt || v.merchantFee !== null || !Array.isArray(v.taxBreakdown) || v.taxBreakdown.length > 20) throw Error('The server returned an invalid credit quote.')
  const customer = quoteRequest({ requestId: 'validate-quote-view', amountMinor: v.netMinor, customer: v.customer }).customer
  const taxBreakdown = v.taxBreakdown.map((r: any) => { if (!integer(r.amountMinor) || ![r.percentage, r.country, r.taxType, r.reason].every(s => typeof s === 'string' && s.length <= 200)) throw Error('The server returned an invalid tax quote.'); return { amountMinor: r.amountMinor, percentage: r.percentage, country: r.country, taxType: r.taxType, reason: r.reason } })
  if (taxBreakdown.reduce((sum: number, row: { amountMinor: number }) => sum + row.amountMinor, 0) !== v.taxMinor) throw Error('The server returned inconsistent tax lines.')
  if (v.invoiceEmail !== undefined && !invoiceEmailValid(v.invoiceEmail)) throw Error('The server returned an invalid invoice email.')
  return { id: v.id, currency: 'usd', credits: v.credits, netMinor: v.netMinor, taxMinor: v.taxMinor, totalMinor: v.totalMinor, createdAt: v.createdAt, expiresAt: v.expiresAt, customer, taxBreakdown, merchantFee: null, ...(v.invoiceEmail ? { invoiceEmail: v.invoiceEmail } : {}), policyVersion: String(v.policyVersion || '').slice(0, 100), policyHash: String(v.policyHash || '').slice(0, 100) }
}
export function receiptView(v: any): CloudPurchaseReceipt {
  if (!v || !purchaseId(v.orderId) || !['pending', 'paid'].includes(v.state) || v.currency !== 'usd' || !integer(v.netMinor) || !integer(v.totalMinor) || !(v.taxMinor === null || integer(v.taxMinor)) || v.credits !== v.netMinor / 100 || v.merchantFeeChargedToCustomer !== false || !integer(v.refundedMinor) || v.refundedMinor > v.totalMinor || (v.taxMinor !== null ? v.totalMinor !== v.netMinor + v.taxMinor : v.totalMinor < v.netMinor)) throw Error('The server returned an invalid purchase receipt.')
  const fee = v.merchantFee
  if (fee && (!integer(fee.amountMinor) || typeof fee.currency !== 'string' || !/^[a-z]{3}$/.test(fee.currency))) throw Error('The server returned an invalid merchant fee.')
  const i = v.invoice
  if (i && (!['pending', 'sent', 'failed'].includes(i.status) || !invoiceEmailValid(i.email) || i.url !== undefined && !cloudInvoiceUrl(i.url) || i.number !== undefined && !field(i.number, 100))) throw Error('The server returned invalid invoice delivery details.')
  return { orderId: v.orderId, state: v.state, currency: v.currency, credits: v.credits, netMinor: v.netMinor, taxMinor: v.taxMinor, totalMinor: v.totalMinor, refundedMinor: v.refundedMinor, merchantFee: fee ? { amountMinor: fee.amountMinor, currency: fee.currency } : null, merchantFeeChargedToCustomer: false, invoice: i ? { status: i.status, email: i.email, ...(i.number ? { number: i.number } : {}), ...(i.url ? { url: i.url } : {}) } : null }
}
export function cloudPaymentUrl(value: unknown, origin: unknown): boolean {
  try { const u = new URL(String(value)), base = new URL(String(origin)); return u.protocol === 'https:' && u.origin === base.origin && !u.username && !u.password && !u.search && !u.hash && /^\/v1\/cloud\/payment\/[a-f0-9]{64}$/.test(u.pathname) } catch { return false }
}

// These are cost illustrations for credits bought at this exact quoted tax
// ratio, not an additional tax charge when a model consumes wallet credits.
export function quotedUsageCosts(models: import('./evaniCloud').EvaniCloudStatus['models'], quote: Pick<CloudCreditQuoteView, 'netMinor' | 'totalMinor'>) {
  if (!Number.isSafeInteger(quote.netMinor) || quote.netMinor <= 0 || !Number.isSafeInteger(quote.totalMinor) || quote.totalMinor < quote.netMinor) return []
  const ratio = quote.totalMinor / quote.netMinor
  return models.filter(model => model.state === 'ready').flatMap(model => {
    const prices: [string, number][] = model.tokenPrice
      ? [['1M input tokens', model.tokenPrice.inputCreditsPerMillion], ...(model.tokenPrice.cachedInputCreditsPerMillion === undefined ? [] : [['1M cached input tokens', model.tokenPrice.cachedInputCreditsPerMillion] as [string, number]]), ['1M output tokens', model.tokenPrice.outputCreditsPerMillion]]
      : model.price ? [[model.price.unit, model.price.credits]] : []
    return prices.filter(([, value]) => Number.isFinite(value) && value >= 0).map(([unit, credits]) => ({id: `${model.id}:${unit}`, label: model.label, unit, credits, netUsd: credits, grossUsd: Number((credits * ratio).toFixed(6))}))
  })
}
