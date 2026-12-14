export interface CreditPreferences { amount: string; country: string; customerType: 'private' | 'business' }
const empty = (): CreditPreferences => ({amount:'10',country:'',customerType:'private'})
const key = (scope: string) => `evani.cloud-credit-calculator.v1:${scope}`
export function readCreditPreferences(scope?: string): CreditPreferences {
  if (!scope) return empty()
  try {
    const saved = JSON.parse(localStorage.getItem(key(scope)) || 'null')
    if (!saved || !/^\d+(?:\.\d{1,2})?$/.test(saved.amount) || Number(saved.amount)<10 || Number(saved.amount)>10000 || !/^(?:[A-Z]{2})?$/.test(saved.country) || !['private','business'].includes(saved.customerType)) return empty()
    return {amount:saved.amount,country:saved.country,customerType:saved.customerType}
  } catch { return empty() }
}
export function saveCreditPreferences(scope: string | undefined, value: CreditPreferences): void {
  if (!scope || !/^\d+(?:\.\d{1,2})?$/.test(value.amount) || Number(value.amount)<10 || Number(value.amount)>10000) return
  try { localStorage.setItem(key(scope),JSON.stringify({amount:value.amount,country:value.country,customerType:value.customerType})) } catch { /* Storage can be disabled; checkout still works. */ }
}
