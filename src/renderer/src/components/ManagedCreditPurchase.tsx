import { useEffect, useRef, useState } from 'react'
import type { EvaniCloudStatus } from '../../../shared/evaniCloud'
import { managedQuoteRequest, managedQuoteView, managedReceiptView, type CloudManagedQuoteView, type CloudManagedReceiptView } from '../../../shared/cloudManagedPurchase'
import { randomUUID } from '../../../shared/uuid'
import { api, errorText } from '../util'
import {readCreditPreferences,saveCreditPreferences} from '../cloudCreditPreferences'

const money=(minor:number,currency='usd')=>{const format=new Intl.NumberFormat(undefined,{style:'currency',currency});return format.format(minor/10**(format.resolvedOptions().maximumFractionDigits??2))}
const countryNames=new Intl.DisplayNames(undefined,{type:'region'})
export default function ManagedCreditPurchase({commerce,disabled=false,creditDecimals,onPaid,preferenceScope}:{commerce:EvaniCloudStatus['commerce'];disabled?:boolean;creditDecimals?:2;onPaid?:()=>void;preferenceScope?:string}) {
  const [saved]=useState(()=>readCreditPreferences(preferenceScope))
  const [amount,setAmount]=useState(saved.amount),[country,setCountry]=useState(commerce.allowedCountries?.includes(saved.country)?saved.country:''),[customerType,setCustomerType]=useState<'private'|'business'>(saved.customerType)
  const [quote,setQuote]=useState<CloudManagedQuoteView|null>(null),[receipt,setReceipt]=useState<CloudManagedReceiptView|null>(null)
  const [checkout,setCheckout]=useState<{orderId:string;url?:string;opened?:true}|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[now,setNow]=useState(Date.now())
  const epoch=useRef(0),live=useRef(true),locked=useRef(false),quoteId=useRef<string|null>(null),checkoutId=useRef<{quote:string;request:string}|null>(null),paid=useRef<string|null>(null)
  const quoteEpoch=useRef(-1)
  const readPending=useRef(new Map<string,Promise<void>>()),notify=useRef(onPaid);notify.current=onPaid
  const credits=(n:number)=>n.toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2})
  const ready=!disabled&&commerce.state==='ready'&&commerce.purchaseEnabled&&commerce.checkoutMode==='managed'&&!!commerce.allowedCountries?.length
  useEffect(()=>{saveCreditPreferences(preferenceScope,{amount,country,customerType})},[preferenceScope,amount,country,customerType])
  const invalidate=()=>{epoch.current++;quoteEpoch.current=-1;quoteId.current=null;checkoutId.current=null;paid.current=null;readPending.current.clear();setQuote(null);setReceipt(null);setCheckout(null);setError('')}
  useEffect(()=>{live.current=true;const off=api.onEvaniChanged(()=>{invalidate();locked.current=false;setBusy(false);setCountry('');setCustomerType('private')});return()=>{live.current=false;epoch.current++;off()}},[])
  useEffect(()=>{if(!quote)return;const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer)},[quote])
  const refresh=(order:string):Promise<void>=>{
    const version=epoch.current,key=version+':'+order,existing=readPending.current.get(key);if(existing)return existing
    const task=Promise.resolve().then(async()=>{try{const value=managedReceiptView(await api.evaniCloudPurchaseReceipt(order));if(!live.current||epoch.current!==version)return;setReceipt(value);setError('');if(value.state==='paid'&&paid.current!==order){paid.current=order;notify.current?.()}}catch(e){if(live.current&&epoch.current===version)setError(errorText(e))}finally{if(readPending.current.get(key)===task)readPending.current.delete(key)}});readPending.current.set(key,task);return task
  }
  useEffect(()=>{if(!checkout)return;let attempts=0;const check=()=>void refresh(checkout.orderId);const timer=setInterval(()=>{if(++attempts<=12)check();else clearInterval(timer)},5000);window.addEventListener('focus',check);return()=>{clearInterval(timer);window.removeEventListener('focus',check)}},[checkout])
  const review=async()=>{
    if(!ready||locked.current)return;const version=epoch.current;locked.current=true;setBusy(true);setError('')
    try{if(!/^\d+(?:\.\d{1,2})?$/.test(amount))throw Error('Enter credits with at most two decimal places.');if(!commerce.allowedCountries?.includes(country))throw Error('Choose your actual billing country.');if(quote&&quote.expiresAt<=Date.now())quoteId.current=null;quoteId.current??=randomUUID();const input=managedQuoteRequest({checkoutMode:'managed',requestId:quoteId.current,amountMinor:Math.round(Number(amount)*100),customerType,customerCountry:country});const value=managedQuoteView(await api.evaniCloudQuote(input));if(live.current&&epoch.current===version){quoteEpoch.current=version;setQuote(value);setReceipt(null);setCheckout(null);if(checkoutId.current?.quote!==value.id)checkoutId.current=null;setNow(Date.now())}}
    catch(e){if(live.current&&epoch.current===version)setError(errorText(e))}finally{if(live.current&&epoch.current===version){locked.current=false;setBusy(false)}}
  }
  useEffect(()=>{
    if(!ready||!commerce.allowedCountries?.includes(country)||!/^\d+(?:\.\d{1,2})?$/.test(amount)||Number(amount)<10||Number(amount)>(commerce.maximumAmountMinor??1000000)/100)return
    const timer=setTimeout(()=>void review(),600)
    return()=>clearTimeout(timer)
  },[amount,country,customerType,ready])
  const proceed=async()=>{
    if(checkout){
      if(!ready||locked.current||receipt?.state==='paid')return
      const version=epoch.current;locked.current=true;setBusy(true);setError('')
      try{
        if(checkout.url){if(checkout.opened)await api.browserOpenExternal(checkout.url);else window.location.assign(checkout.url)}
        else if(quote&&checkoutId.current)await api.evaniCloudCheckout(quote.id,checkoutId.current.request)
        else throw Error('The checkout link is unavailable. Refresh payment status before trying again.')
      }catch(e){if(live.current&&epoch.current===version)setError(errorText(e))}
      finally{if(live.current&&epoch.current===version){locked.current=false;setBusy(false)}}
      return
    }
    if(!ready||!quote||locked.current||quoteEpoch.current!==epoch.current)return;if(quote.expiresAt<=Date.now()){setError('This price has expired. Review a fresh price.');return}const version=epoch.current;locked.current=true;setBusy(true);setError('')
    try{if(checkoutId.current?.quote!==quote.id)checkoutId.current={quote:quote.id,request:randomUUID()};const value=await api.evaniCloudCheckout(quote.id,checkoutId.current.request);if(live.current&&epoch.current===version){setCheckout(value);void refresh(value.orderId);if(value.url&&!value.opened)window.location.assign(value.url)}}catch(e){if(live.current&&epoch.current===version)setError(errorText(e))}finally{if(live.current&&epoch.current===version){locked.current=false;setBusy(false)}}
  }
  if(!ready)return <p className="model-availability">{disabled?'Full access is required to buy credits.':commerce.message||'Cloud credit purchasing is being configured.'}</p>
  return <section className="model-credit-purchase" data-test="managed-credit-purchase" aria-busy={busy}>
    
    <fieldset disabled={busy} className="cloud-billing-fields"><legend>Credits · minimum 10</legend><div className="model-credit-packs">{(commerce.presetAmountsMinor??[1000,2500,5000]).map(v=><button className="ag-btn" type="button" key={v} onClick={()=>{invalidate();setAmount(String(v/100))}}>{credits(v/100)} credits</button>)}</div>
      <label>Number of credits<input aria-label="Number of credits" type="number" inputMode="decimal" min="10" max={(commerce.maximumAmountMinor??1000000)/100} step="0.01" value={amount} onChange={e=>{invalidate();setAmount(e.target.value)}}/></label>
      <label>Customer type<select value={customerType} onChange={e=>{invalidate();setCustomerType(e.target.value as 'private'|'business')}}><option value="private">Private customer</option><option value="business">Business</option></select></label>
      <label>Billing country<select value={country} onChange={e=>{invalidate();setCountry(e.target.value)}}><option value="">Choose your country</option>{commerce.allowedCountries?.map(c=><option key={c} value={c}>{countryNames.of(c)||c}</option>)}</select></label>
      <p className="muted small">Use the same billing country at Stripe.</p>
      {busy?<span className="muted small" role="status">Calculating…</span>:(error||quote&&now>=quote.expiresAt)&&<button className="text-button" type="button" onClick={()=>void review()}>Recalculate price</button>}
    </fieldset>
    <p className="muted small">Choices saved on this device. Address and payment details are entered at Stripe.</p>
    {error&&<p role="alert">{error}</p>}
    {quote&&<div className="model-credit-quote"><dl><div><dt>Evani Cloud Credits · {credits(quote.credits)} credits</dt><dd>{money(quote.creditValueMinor)}</dd></div><div><dt>Stripe fees (estimated)</dt><dd>{money(quote.pricing.feeAllowanceMinor)}</dd></div><div><dt>Subtotal before tax</dt><dd>{money(quote.servicePriceMinor)}</dd></div><div><dt>VAT / sales tax</dt><dd>Calculated by Stripe</dd></div><div><dt>Total to pay</dt><dd>Shown at Stripe before payment</dd></div></dl>
      <details className="cloud-credit-fee-details"><summary>About fees and tax</summary><p className="muted small">Stripe fees include payment processing, Managed Payments and fraud screening. This is an estimated allowance included in the service price; actual costs can differ. Fees and tax do not add wallet credits. Stripe shows your final tax and total before payment.</p></details>
      
      {!checkout&&now>=quote.expiresAt?<p role="status">This price expired. Recalculate before buying.</p>:<button type="button" className="ag-btn primary cloud-credit-buy" disabled={busy||receipt?.state==='paid'} onClick={()=>void proceed()}>{receipt?.state==='paid'?'Payment confirmed':checkout?'Resume secure checkout':`Buy credits · ${money(quote.servicePriceMinor)} + tax`}</button>}
    </div>}
    {checkout&&<div className="model-credit-quote"><p>{receipt?.state==='paid'?'Payment confirmed':'Payment not yet confirmed. If you cancelled or closed Stripe, use Resume secure checkout to reopen the same purchase.'}</p>
      {receipt?.state==='paid'&&<><p>{credits(receipt.credits)} Evani Cloud Credits purchased.</p><p>Service price {money(receipt.servicePriceMinor)} · Tax {money(receipt.taxMinor!)} · Total {money(receipt.totalMinor!)}</p>{receipt.presentment&&<p>Paid in local currency: {money(receipt.presentment.amountMinor,receipt.presentment.currency)}</p>}{receipt.refundedMinor>0&&<p>Refunded: {money(receipt.refundedMinor)}</p>}<p>Stripe provides your tax invoice and payment receipt.</p>{receipt.invoice.url&&<a href={receipt.invoice.url} target="_self" rel="noreferrer">Open invoice</a>}{receipt.receiptUrl&&<p><a href={receipt.receiptUrl} target="_self" rel="noreferrer">Open payment receipt</a></p>}</>}
      <button type="button" className="ag-btn" onClick={()=>void refresh(checkout.orderId)}>Refresh payment status</button>
    </div>}
  </section>
}
