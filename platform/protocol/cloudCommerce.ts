// Retail money is integer USD cents; credits are priced at USD 1 each before tax.
export interface CloudBillingCustomer {
    type: 'private' | 'business';
    name: string;
    address: {
        country: string;
        line1: string;
        city: string;
        postalCode: string;
        state?: string;
    };
    taxId?: {
        type: 'eu_vat';
        value: string;
    };
}
export interface CloudTaxPolicy {
    verified: boolean;
    version: string;
    evidence: string;
    sellerVatId: string;
    taxCode: string;
    allowedCountries: string[];
}
export interface CloudCreditQuote {
    id: string;
    userId: string;
    requestId: string;
    inputHash: string;
    createdAt: number;
    expiresAt: number;
    currency: 'usd';
    credits: number;
    netMinor: number;
    taxMinor: number;
    totalMinor: number;
    calculationId: string;
    policyVersion: string;
    policyHash: string;
    customer: CloudBillingCustomer;
    taxBreakdown: {
        amountMinor: number;
        percentage: string;
        country: string;
        taxType: string;
        reason: string;
    }[];
    invoiceEmail?: string;
    invoicePolicy?: CloudInvoicePolicy;
    merchantFee: null;
}
export type CloudCreditQuoteView = Omit<CloudCreditQuote, 'userId' | 'inputHash' | 'requestId' | 'calculationId' | 'invoicePolicy'>;
export const CLOUD_CREDIT_PRESETS = [1000, 2500, 5000] as const;
export const CLOUD_CREDIT_MINIMUM_MINOR = 1000;
export const CLOUD_CREDIT_MAXIMUM_MINOR = 1000000;
export interface CloudInvoicePolicy {
    verified: true;
    version: string;
    evidence: string;
    sellerName: string;
    sellerTaxId: string;
    sellerAddress: {
        country: 'DK';
        line1: string;
        city: string;
        postalCode: string;
    };
    fxMethod?: 'ecb-latest-published-at-payment';
    fx: {
        official?: {
            provider: 'ecb';
            date: string;
            rate: string;
            providerModifiedAt: number;
            retrievedAt: number;
            source: string;
            sha256: string;
            raw: {
                usdPerEur: string;
                dkkPerEur: string;
            };
        };
        taxPointAt?: number;
        currency: 'dkk';
        rate: string;
        date: string;
        validUntil: number;
        source: string;
        evidence: string;
    };
}
export type CloudInvoicePolicyConfig = Omit<CloudInvoicePolicy, 'fx'> & {
    fx?: CloudInvoicePolicy['fx'];
};
export interface CloudInvoiceDelivery {
    fx?: CloudInvoicePolicy['fx'];
    status: 'pending' | 'sent' | 'failed';
    email: string;
    createdAt: number;
    updatedAt: number;
    attempts: number;
    leaseId?: string;
    leaseUntil?: number;
    customerId?: string;
    taxRateIds?: string[];
    invoiceId?: string;
    number?: string;
    url?: string;
    sentAt?: number;
    processedPaymentRevision?: number;
    creditNotes?: Record<string, {
        id?: string;
        amountMinor: number;
        startedAt: number;
        params?: Record<string, string>;
        lineId?: string;
        lineAmountMinor?: number;
        memo?: string;
        netMinor?: number;
        taxMinor?: number;
        voided?: boolean;
    }>;
    error?: string;
}
