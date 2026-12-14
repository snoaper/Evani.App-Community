import type { CloudManagedQuoteView, CloudManagedReceiptView } from '../../platform/protocol/cloudManagedCommerce'
import { CLOUD_CREDIT_MINIMUM_MINOR, CLOUD_CREDIT_MAXIMUM_MINOR } from '../../platform/protocol/cloudCommerce'
import { purchaseId, invoiceEmailValid } from './cloudPurchase'
export type { CloudManagedQuoteView, CloudManagedReceiptView }
export interface CloudManagedQuoteRequest { checkoutMode: 'managed'; requestId: string; amountMinor: number; customerType: 'private' | 'business'; customerCountry: string }
const minor = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0 && Number(v) <= 100_000_000
export function managedQuoteRequest(v: any): CloudManagedQuoteRequest {
  if (v?.checkoutMode !== 'managed' || !purchaseId(v.requestId) || !minor(v.amountMinor) || v.amountMinor < CLOUD_CREDIT_MINIMUM_MINOR || v.amountMinor > CLOUD_CREDIT_MAXIMUM_MINOR || !['private', 'business'].includes(v.customerType) || !/^[A-Z]{2}$/.test(v.customerCountry)) throw Error('Choose at least 10 credits and your customer type.')
  return { checkoutMode: 'managed', requestId: v.requestId, amountMinor: v.amountMinor, customerType: v.customerType, customerCountry: v.customerCountry }
}
export function managedQuoteView(v: any): CloudManagedQuoteView {
  if (v?.checkoutMode !== 'managed' || !/^[a-f0-9]{64}$/.test(v.id) || v.currency !== 'usd' || !minor(v.creditValueMinor) || v.creditValueMinor < CLOUD_CREDIT_MINIMUM_MINOR || v.creditValueMinor > CLOUD_CREDIT_MAXIMUM_MINOR || v.credits !== v.creditValueMinor / 100 || !minor(v.servicePriceMinor) || v.servicePriceMinor < v.creditValueMinor || v.taxMinor !== null || v.totalMinor !== null || !Number.isSafeInteger(v.createdAt) || !Number.isSafeInteger(v.expiresAt) || v.createdAt < 0 || v.expiresAt <= v.createdAt || !['private','business'].includes(v.customerType)||!/^[A-Z]{2}$/.test(v.customerCountry)) throw Error('The server returned an invalid Managed Payments quote.')
  const p=v.pricing
  if (!p || typeof p.policyVersion !== 'string' || p.policyVersion.length > 100 || !minor(p.feeAllowanceMinor) || p.feeAllowanceMinor !== v.servicePriceMinor-v.creditValueMinor || p.feeAllowanceIsEstimate !== true || !invoiceEmailValid(v.invoiceEmail)) throw Error('The server returned an invalid pricing breakdown.')
  return { id:v.id, checkoutMode:'managed', currency:'usd', createdAt:v.createdAt, expiresAt:v.expiresAt, customerType:v.customerType, customerCountry:v.customerCountry, credits:v.credits, creditValueMinor:v.creditValueMinor, servicePriceMinor:v.servicePriceMinor, taxMinor:null, totalMinor:null, pricing:{policyVersion:p.policyVersion,feeAllowanceMinor:p.feeAllowanceMinor,feeAllowanceIsEstimate:true}, invoiceEmail:v.invoiceEmail }
}
export function managedDocumentUrl(value: unknown): boolean {
  try { const u=new URL(String(value)); return u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&!u.hash && (u.hostname==='invoice.stripe.com'&&u.pathname.startsWith('/i/') || u.hostname==='pay.stripe.com'&&u.pathname.startsWith('/receipts/payment/')) } catch { return false }
}
export function managedCheckoutUrl(value: unknown): boolean {
  try { const u=new URL(String(value)); return u.protocol==='https:'&&u.hostname==='checkout.stripe.com'&&!u.username&&!u.password&&!u.port&&/^\/(?:c\/)?pay\//.test(u.pathname) } catch { return false }
}
export function managedReceiptView(v: any): CloudManagedReceiptView {
  if (v?.checkoutMode!=='managed'||!purchaseId(v.orderId)||!['pending','paid'].includes(v.state)||v.currency!=='usd'||!minor(v.creditValueMinor)||v.creditValueMinor<1000||v.credits!==v.creditValueMinor/100||!minor(v.servicePriceMinor)||v.servicePriceMinor<v.creditValueMinor||!minor(v.refundedMinor)) throw Error('The server returned an invalid Managed Payments receipt.')
  if(v.state==='paid' ? !minor(v.taxMinor)||!minor(v.totalMinor)||v.totalMinor!==v.servicePriceMinor+v.taxMinor||v.refundedMinor>v.totalMinor : v.taxMinor!==null||v.totalMinor!==null||v.refundedMinor!==0) throw Error('The receipt totals do not match this purchase.')
  const i=v.invoice,f=v.merchantFee,p=v.presentment
  if(!i||i.provider!=='stripe'||!['available','pending'].includes(i.status)||i.email!==undefined&&!invoiceEmailValid(i.email)||i.url!==undefined&&!managedDocumentUrl(i.url)||i.number!==undefined&&(typeof i.number!=='string'||i.number.length>120)) throw Error('The server returned invalid invoice details.')
  if(f&&(!minor(f.amountMinor)||!/^[a-z]{3}$/.test(f.currency))) throw Error('The server returned an invalid processing cost.')
  if(p&&(!minor(p.amountMinor)||!/^[a-z]{3}$/.test(p.currency))) throw Error('The server returned an invalid local-currency total.')
  const pricing=v.pricing
  if(!['private','business'].includes(v.customerType)||!/^[A-Z]{2}$/.test(v.customerCountry)||v.netMinor!==v.servicePriceMinor||v.merchantFeeChargedToCustomer!==false||!pricing||typeof pricing.policyVersion!=='string'||pricing.policyVersion.length>100||pricing.feeAllowanceIsEstimate!==true||pricing.feeAllowanceMinor!==v.servicePriceMinor-v.creditValueMinor||v.receiptUrl!==undefined&&!managedDocumentUrl(v.receiptUrl)) throw Error('The server returned an invalid purchase breakdown.')
  return {checkoutMode:'managed',orderId:v.orderId,state:v.state,customerType:v.customerType,customerCountry:v.customerCountry,credits:v.credits,currency:'usd',creditValueMinor:v.creditValueMinor,servicePriceMinor:v.servicePriceMinor,netMinor:v.netMinor,taxMinor:v.taxMinor,totalMinor:v.totalMinor,refundedMinor:v.refundedMinor,pricing:{policyVersion:pricing.policyVersion,feeAllowanceMinor:pricing.feeAllowanceMinor,feeAllowanceIsEstimate:true},merchantFeeChargedToCustomer:false,merchantFee:f?{amountMinor:f.amountMinor,currency:f.currency}:null,invoice:{provider:'stripe',status:i.status,...(i.email?{email:i.email}:{}),...(i.url?{url:i.url}:{}),...(i.number?{number:i.number}:{})},...(v.receiptUrl?{receiptUrl:v.receiptUrl}:{}),...(p?{presentment:{currency:p.currency,amountMinor:p.amountMinor}}:{})}
}
