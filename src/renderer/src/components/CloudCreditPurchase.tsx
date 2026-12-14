import ManagedCreditPurchase from './ManagedCreditPurchase'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { EvaniCloudStatus } from '../../../shared/evaniCloud'
import { quoteRequest, quoteView, receiptView, quotedUsageCosts, type CloudBillingCustomer, type CloudCreditQuoteView, type CloudPurchaseReceipt } from '../../../shared/cloudPurchase'
import Dictate from './Dictate'
import { randomUUID } from '../../../shared/uuid'
import { api, errorText } from '../util'
import '../modelSetup.css'

const money = (minor: number, currency = 'usd') => new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(minor / 100)
const blank = (): CloudBillingCustomer => ({ type: 'private', name: '', address: { country: '', line1: '', city: '', postalCode: '' } })
function LegacyCreditPurchase({ commerce, models = [], disabled = false, creditDecimals, onPaid }: { commerce: EvaniCloudStatus['commerce']; models?: EvaniCloudStatus['models']; disabled?: boolean; creditDecimals?: 2; onPaid?: () => void }) {
  const creditText = (credits: number) => credits.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  const [amount, setAmount] = useState('10'), [other, setOther] = useState(false), [customer, setCustomer] = useState<CloudBillingCustomer>(blank)
  const [quote, setQuote] = useState<CloudCreditQuoteView | null>(null), [receipt, setReceipt] = useState<CloudPurchaseReceipt | null>(null)
  const [payment, setPayment] = useState<{ orderId: string; url?: string } | null>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [now, setNow] = useState(Date.now())
  const version = useRef(0), live = useRef(true), locked = useRef(false), quoteAttempt = useRef<{ input: string; requestId: string } | null>(null), checkoutAttempt = useRef<{ quoteId: string; requestId: string } | null>(null)
  const quoteVersion = useRef(-1)
  const paidNotified = useRef<string | null>(null)
  const receiptReads = useRef(new Map<string, Promise<void>>())
  const refreshPaid = useRef(onPaid); refreshPaid.current = onPaid
  const ready = !disabled && commerce.state === 'ready' && commerce.purchaseEnabled && commerce.quoteRequired === true && commerce.currency === 'usd' && !!commerce.allowedCountries?.length
  const expired = !!quote && quote.expiresAt <= now
  const usageCosts = quote ? quotedUsageCosts(models, quote) : []
  const usageMoney = (value: number) => new Intl.NumberFormat(undefined, {style:'currency', currency:'USD', minimumFractionDigits:2, maximumFractionDigits:6}).format(value)
  const invalidate = () => { version.current++; quoteVersion.current = -1; receiptReads.current.clear(); paidNotified.current = null; setQuote(null); setPayment(null); setReceipt(null); setError(''); quoteAttempt.current = null; checkoutAttempt.current = null }
  const editCustomer = (next: CloudBillingCustomer) => { invalidate(); setCustomer(next) }
  const checkReceipt = (orderId: string, at = version.current): Promise<void> => {
    if (!live.current || at !== version.current) return Promise.resolve()
    const key = JSON.stringify([at, orderId]), pending = receiptReads.current.get(key)
    if (pending) return pending
    // Focus, bounded polling and manual refresh share one observation. A later
    // paid/invoice update cannot be overwritten by an older concurrent read.
    const request = Promise.resolve().then(async () => {
      try {
        const value = receiptView(await api.evaniCloudPurchaseReceipt(orderId))
        if (!live.current || at !== version.current) return
        setReceipt(value); setError(''); if (value.state === 'paid' && paidNotified.current !== orderId) { paidNotified.current = orderId; refreshPaid.current?.() }
      } catch (e) { if (live.current && at === version.current) setError(errorText(e)) }
      finally { if (receiptReads.current.get(key) === request) receiptReads.current.delete(key) }
    })
    receiptReads.current.set(key, request)
    return request
  }
  useEffect(() => {
    live.current = true
    const stop = api.onEvaniChanged(() => { invalidate(); locked.current = false; setBusy(false); setCustomer(blank()) })
    return () => { live.current = false; version.current++; stop() }
  }, [])
  useEffect(() => {
    if (!quote) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [quote])
  useEffect(() => {
    if (!payment || receipt?.state === 'paid' && receipt.invoice?.status === 'sent') return
    let attempts = 0
    const refresh = () => void checkReceipt(payment.orderId)
    const timer = setInterval(() => { if (++attempts <= 12) refresh(); else clearInterval(timer) }, 5000)
    window.addEventListener('focus', refresh)
    return () => { clearInterval(timer); window.removeEventListener('focus', refresh) }
  }, [payment, receipt?.state, receipt?.invoice?.status])
  const review = async () => {
    if (!ready || locked.current) return
    if (quote && quote.expiresAt <= Date.now()) quoteAttempt.current = null
    const at = ++version.current
    setError(''); setQuote(null); setPayment(null); setReceipt(null)
    try {
      if (!/^\d+(?:\.\d{1,2})?$/.test(amount)) throw Error('Enter credits with at most two decimal places.')
      const amountMinor = Math.round(Number(amount) * 100)
      if (amountMinor < (commerce.minimumAmountMinor ?? 1000) || amountMinor > (commerce.maximumAmountMinor ?? 1_000_000)) throw Error(`Choose at least ${(commerce.minimumAmountMinor ?? 1000) / 100} Evani credits before VAT.`)
      if (!commerce.allowedCountries!.includes(customer.address.country)) throw Error('Choose your actual billing country. Purchases are available only in the listed countries.')
      const billing = customer
      const input = JSON.stringify([amountMinor, billing])
      if (quoteAttempt.current?.input !== input) quoteAttempt.current = { input, requestId: randomUUID() }
      const request = quoteRequest({ amountMinor, customer: billing, requestId: quoteAttempt.current.requestId })
      locked.current = true; setBusy(true)
      const result = quoteView(await api.evaniCloudQuote(request))
      if (live.current && at === version.current) { quoteVersion.current = at; setQuote(result); setNow(Date.now()); checkoutAttempt.current = null }
    } catch (e) { if (live.current && at === version.current) setError(errorText(e)) }
    finally { if (live.current && at === version.current) { locked.current = false; setBusy(false) } }
  }
  const purchase = async () => {
    if (!ready || locked.current || !quote?.invoiceEmail || quoteVersion.current !== version.current || quote.expiresAt <= Date.now()) return
    const at = version.current
    locked.current = true; setBusy(true); setError('')
    if (checkoutAttempt.current?.quoteId !== quote.id) checkoutAttempt.current = { quoteId: quote.id, requestId: randomUUID() }
    try {
      const result = await api.evaniCloudCheckout(quote.id, checkoutAttempt.current.requestId)
      if (!live.current || at !== version.current) return
      if (!result.opened && !result.url) throw Error('The payment page could not be opened. Try again.')
      setPayment({ orderId: result.orderId, ...(result.url ? { url: result.url } : {}) })
      void checkReceipt(result.orderId, at)
    } catch (e) { if (live.current && at === version.current) setError(errorText(e)) }
    finally { if (live.current && at === version.current) { locked.current = false; setBusy(false) } }
  }
  if (!ready) return <p className="model-availability" data-test="cloud-purchases-unavailable">{disabled ? 'This device can view the wallet. Full access is required to buy credits.' : commerce.message || 'Credit purchases are unavailable until tax and payment setup is verified.'}</p>
  return <div className="cloud-credit-purchase" data-test="cloud-credit-packs">
    <h3>Buy Evani credits</h3>
    <p>One credit is US$1 before VAT. Minimum 10 credits. Review your exact VAT and total before continuing to payment.</p>
    {commerce.invoiceEmail && <p className="muted small">VAT invoices are emailed to your Evani account: <strong>{commerce.invoiceEmail}</strong>.</p>}
    <fieldset disabled={busy} className="cloud-credit-amounts"><legend>Credits</legend>
      {(commerce.presetAmountsMinor ?? []).map(value => <button type="button" className="ag-btn" key={value} data-test="cloud-buy-pack" data-pack={`credits-${value / 100}`} aria-pressed={!other && amount === String(value / 100)} onClick={() => { invalidate(); setOther(false); setAmount(String(value / 100)) }}>{creditText(value / 100)} credits</button>)}
      <button type="button" className="ag-btn" aria-pressed={other} onClick={() => { invalidate(); setOther(true) }}>Other</button>
      {other && <label>Number of credits<input type="number" aria-label="Number of credits" inputMode="decimal" min={(commerce.minimumAmountMinor ?? 1000) / 100} max={(commerce.maximumAmountMinor ?? 1_000_000) / 100} step="0.01" value={amount} onChange={e => { invalidate(); setAmount(e.target.value) }} /></label>}
    </fieldset>
    <fieldset disabled={busy} className="cloud-billing-fields"><legend>Billing details</legend>
      <label>Customer type<select value={customer.type} onChange={e => editCustomer({ ...customer, type: e.target.value as CloudBillingCustomer['type'], taxId: undefined })}><option value="private">Private customer</option><option value="business">Business</option></select></label>
      <label>{customer.type === 'business' ? 'Business name' : 'Full name'}<Dictate><input disabled={busy} autoComplete="name" value={customer.name} maxLength={120} onChange={e => editCustomer({ ...customer, name: e.target.value })} /></Dictate></label>
      <label>Country<select aria-label="Billing country" value={customer.address.country} onChange={e => editCustomer({ ...customer, address: { ...customer.address, country: e.target.value } })}><option value="" disabled>Choose your billing country</option>{commerce.allowedCountries!.map(country => <option key={country} value={country}>{new Intl.DisplayNames(undefined, { type: 'region' }).of(country) || country}</option>)}</select></label>
      <label>Street address<Dictate><input disabled={busy} autoComplete="street-address" value={customer.address.line1} maxLength={200} onChange={e => editCustomer({ ...customer, address: { ...customer.address, line1: e.target.value } })} /></Dictate></label>
      <label>City<Dictate><input disabled={busy} autoComplete="address-level2" value={customer.address.city} maxLength={100} onChange={e => editCustomer({ ...customer, address: { ...customer.address, city: e.target.value } })} /></Dictate></label>
      <label>Postal code<Dictate><input disabled={busy} autoComplete="postal-code" value={customer.address.postalCode} maxLength={20} onChange={e => editCustomer({ ...customer, address: { ...customer.address, postalCode: e.target.value } })} /></Dictate></label>
      {customer.type === 'business' && <label>VAT number (optional)<input data-test="cloud-billing-vat" value={customer.taxId?.value || ''} maxLength={50} onChange={e => editCustomer({ ...customer, taxId: e.target.value ? { type: 'eu_vat', value: e.target.value } : undefined })} /></label>}
    </fieldset>
    <button type="button" className="ag-btn" disabled={busy} data-test="cloud-review-total" onClick={() => void review()}>{busy && !quote ? 'Calculating…' : 'Review VAT & total'}</button>
    {error && <p role="alert" data-test="cloud-purchase-error">{error}</p>}
    {quote && <section className="cloud-credit-quote" aria-label="Purchase total" data-test="cloud-credit-quote">
      <dl><div><dt>Evani credits</dt><dd>{creditText(quote.credits)}</dd></div><div><dt>Credits before VAT</dt><dd>{money(quote.netMinor)}</dd></div><div><dt>VAT</dt><dd>{money(quote.taxMinor)}</dd></div><div className="cloud-grand-total"><dt>Total to pay</dt><dd>{money(quote.totalMinor)}</dd></div></dl>
      {quote.taxBreakdown.map((tax, index) => <p className="muted small" key={index}>{tax.taxType.toUpperCase()} · {tax.country} · {tax.percentage}% · {money(tax.amountMinor)}</p>)}
      <p className="muted small">No payment-processing fee is added to your total. VAT does not add credits.</p>
      {usageCosts.length > 0 && <details data-test="cloud-tax-usage"><summary>Model costs before and after this VAT</summary><p className="muted small">Examples at current model prices, using this purchase’s quoted VAT. Usage deducts credits; VAT is not charged again.</p><dl>{usageCosts.map(cost => <div key={cost.id}><dt>{cost.label} · per {cost.unit}</dt><dd>{usageMoney(cost.netUsd)} before VAT · {usageMoney(cost.grossUsd)} including VAT</dd></div>)}</dl></details>}
      <p className="muted small" data-test="cloud-invoice-email">{quote.invoiceEmail ? `Your VAT invoice will be emailed to ${quote.invoiceEmail}.` : 'Invoice delivery details are unavailable. Request a new quote before payment.'}</p>
      {expired && !payment && <p role="status">This quote expired. Review VAT & total again before paying.</p>}
      {!payment && <button type="button" className="ag-btn" data-test="cloud-confirm-purchase" disabled={busy || expired || !quote.invoiceEmail} onClick={() => void purchase()}>{busy ? 'Preparing payment…' : `Continue to payment · ${money(quote.totalMinor)}`}</button>}
    </section>}
    {payment && <section data-test="cloud-purchase-result" className="cloud-credit-receipt">
      {receipt?.state !== 'paid' && <><p>Payment is awaiting confirmation. Credits appear only after Evani confirms payment.</p>{payment.url ? <a className="ag-btn" href={payment.url} target="_self" rel="noopener noreferrer" data-test="cloud-payment-link">Open secure payment</a> : <p>The secure payment page opened in your browser.</p>}</>}
      {receipt?.state === 'paid' && <><p role="status">Payment confirmed · {creditText(receipt.credits)} Evani credits purchased.</p><p>Net {money(receipt.netMinor)} · VAT {receipt.taxMinor === null ? 'unavailable' : money(receipt.taxMinor)} · Total {money(receipt.totalMinor)}</p>{receipt.refundedMinor > 0 && <p>Refunded: {money(receipt.refundedMinor)}</p>}<p className="muted small">Evani’s processing fee: {receipt.merchantFee ? money(receipt.merchantFee.amountMinor, receipt.merchantFee.currency) : 'not reported yet'}. This is paid by Evani and is not charged to you.</p></>}
      {receipt?.state === 'paid' && <div data-test="cloud-vat-invoice"><p>{receipt.invoice?.status === 'sent' ? `VAT invoice emailed to ${receipt.invoice.email}.` : receipt.invoice?.status === 'failed' ? `VAT invoice email to ${receipt.invoice.email} needs attention. Your payment remains confirmed.` : `VAT invoice delivery is pending${receipt.invoice?.email ? ` for ${receipt.invoice.email}` : ''}.`}</p>{receipt.invoice?.number && <p>Invoice {receipt.invoice.number}</p>}{receipt.invoice?.url && <a href={receipt.invoice.url} target={payment.url ? '_self' : '_blank'} rel="noopener noreferrer">View VAT invoice</a>}</div>}
      <button type="button" className="text-button" onClick={() => void checkReceipt(payment.orderId)}>Refresh payment status</button>
    </section>}
  </div>
}

// onOpenChange: the usage panel keeps itself open while this window is (it folds on a timer, which would close it).
export default function CloudCreditPurchase({onOpenChange,...props}: Parameters<typeof LegacyCreditPurchase>[0] & {onOpenChange?:(open:boolean)=>void}) {
  const [open,setOpen]=useState(false),[scope,setScope]=useState<string|null>(null),[opening,setOpening]=useState(false),[error,setError]=useState('')
  const generation=useRef(0),trigger=useRef<HTMLButtonElement>(null),dialog=useRef<HTMLDivElement>(null)
  const openChanged=useRef(onOpenChange);openChanged.current=onOpenChange
  useEffect(()=>{openChanged.current?.(open)},[open])
  useEffect(()=>()=>openChanged.current?.(false),[])
  const ready=!props.disabled&&props.commerce.state==='ready'&&props.commerce.purchaseEnabled
  useEffect(()=>{const off=api.onEvaniChanged(()=>{generation.current++;setOpen(false);setScope(null);setOpening(false);setError('')});return()=>{generation.current++;off()}},[])
  useEffect(()=>{
    if(!open)return
    const previous=document.activeElement as HTMLElement|null
    dialog.current?.querySelector<HTMLElement>('input,button')?.focus()
    const key=(event:KeyboardEvent)=>{
      if(event.key==='Escape'){event.preventDefault();event.stopPropagation();setOpen(false);return}
      if(event.key!=='Tab')return
      event.stopPropagation() // Settings' own focus trap must not pull focus behind this pop-out.
      const controls=[...dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled),a[href],[tabindex="0"]')??[]].filter(el=>el.getClientRects().length)
      if(!controls.length)return
      const first=controls[0],last=controls[controls.length-1]
      if(event.shiftKey&&(document.activeElement===first||!dialog.current?.contains(document.activeElement))){event.preventDefault();last.focus()}
      else if(!event.shiftKey&&(document.activeElement===last||!dialog.current?.contains(document.activeElement))){event.preventDefault();first.focus()}
    }
    window.addEventListener('keydown',key,true)
    return()=>{window.removeEventListener('keydown',key,true);if(previous?.isConnected)previous.focus();else trigger.current?.focus()}
  },[open])
  const show=async()=>{
    if(!ready||opening)return
    if(scope){setOpen(true);return}
    const at=++generation.current;setOpening(true);setError('')
    try{const account=await api.evaniStatus();if(at!==generation.current)return;if(!account.ok||!account.signedIn||!account.handle)throw Error('Sign in to Evani before buying credits.');setScope(JSON.stringify([account.serverUrl,account.handle]));setOpen(true)}catch(e){if(at===generation.current)setError(errorText(e))}finally{if(at===generation.current)setOpening(false)}
  }
  return <div className="cloud-credit-launcher">
    <button type="button" className="ag-btn primary" ref={trigger} data-test="cloud-buy-credits" disabled={!ready||opening} onClick={()=>void show()}>{opening?'Opening…':'Buy credits'}</button>
    {!ready&&<p className="muted small" data-test="cloud-purchases-unavailable">{props.disabled?'Full access is required to buy credits.':props.commerce.message||'Credit purchasing is not available.'}</p>}
    {error&&<p role="alert">{error}</p>}
    {scope&&createPortal(<div className="cloud-credit-popout" hidden={!open} onMouseDown={event=>{if(event.target===event.currentTarget)setOpen(false)}}>
      <div className="model-connection cloud-credit-calculator" ref={dialog} role="dialog" aria-modal="true" aria-label="Buy Evani Cloud Credits" data-test="cloud-credit-calculator">
        <header><div><strong>Buy credits</strong><span className="muted small">Evani Cloud</span></div><button type="button" className="icon-button" aria-label="Close credit calculator" onClick={()=>setOpen(false)}>✕</button></header>
        {props.commerce.checkoutMode==='managed'?<ManagedCreditPurchase key={scope} {...props} preferenceScope={scope}/>:<LegacyCreditPurchase key={scope} {...props}/>}
      </div>
    </div>,document.body)}
  </div>
}
