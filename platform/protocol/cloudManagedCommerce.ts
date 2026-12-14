export type CloudManagedCustomerType = 'private' | 'business'
export interface CloudManagedQuoteRequest { checkoutMode:'managed';requestId:string;amountMinor:number;customerType?:CloudManagedCustomerType;customerCountry:string }
export interface CloudManagedPricingView {
  policyVersion:string;feeAllowanceMinor:number;feeAllowanceIsEstimate:true
}
export interface CloudManagedQuoteView {
  id:string;createdAt:number;expiresAt:number;currency:'usd';checkoutMode:'managed'
  customerType:CloudManagedCustomerType;customerCountry:string;credits:number;creditValueMinor:number;servicePriceMinor:number
  taxMinor:null;totalMinor:null;pricing:CloudManagedPricingView;invoiceEmail:string
}
export interface CloudManagedDocument {
  provider:'stripe';status:'pending'|'available';email?:string;number?:string;url?:string
}
export interface CloudManagedPresentment {currency:string;amountMinor:number}
export interface CloudManagedReceiptView {
  orderId:string;state:'pending'|'paid';checkoutMode:'managed';customerType:CloudManagedCustomerType;customerCountry:string
  credits:number;currency:'usd';creditValueMinor:number;servicePriceMinor:number
  netMinor:number;taxMinor:number|null;totalMinor:number|null;refundedMinor:number
  pricing:CloudManagedPricingView;merchantFee:{amountMinor:number;currency:string}|null
  merchantFeeChargedToCustomer:false;invoice:CloudManagedDocument;receiptUrl?:string
  presentment?:CloudManagedPresentment
}
