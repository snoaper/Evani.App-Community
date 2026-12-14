import { quoteRequest, quoteView, receiptView, cloudPaymentUrl, type CloudQuoteRequest, type CloudCreditQuoteView, type CloudPurchaseReceipt } from './cloudPurchase'
import { managedQuoteRequest, managedQuoteView, managedReceiptView, managedCheckoutUrl, type CloudManagedQuoteRequest, type CloudManagedQuoteView, type CloudManagedReceiptView } from './cloudManagedPurchase'
export type AnyCloudQuoteRequest = CloudQuoteRequest | CloudManagedQuoteRequest
export type AnyCloudQuoteView = CloudCreditQuoteView | CloudManagedQuoteView
export type AnyCloudPurchaseReceipt = CloudPurchaseReceipt | CloudManagedReceiptView
export const purchaseQuoteRequest = (v: any): AnyCloudQuoteRequest => v?.checkoutMode==='managed' ? managedQuoteRequest(v) : quoteRequest(v)
export const purchaseQuoteView = (v: any): AnyCloudQuoteView => v?.checkoutMode==='managed' ? managedQuoteView(v) : quoteView(v)
export const purchaseReceiptView = (v: any): AnyCloudPurchaseReceipt => v?.checkoutMode==='managed' ? managedReceiptView(v) : receiptView(v)
export const purchaseCheckoutUrl = (url: unknown, origin: unknown, mode?: unknown): boolean => mode==='managed' ? managedCheckoutUrl(url) : cloudPaymentUrl(url,origin)
