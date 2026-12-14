import {useEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import type {Project,ClaudeReadiness} from '../../../shared/types'
import type {AiAccount} from '../../../shared/aiAccounts'
import {useAiAccounts} from '../aiAccountStore'
import {useAccountLogin} from '../accountStore'
import {useProviderLogin} from '../providerStore'
import {api,errorText} from '../util'
import {openChat} from '../chatStore'
import {ClaudeAccountLoginBox} from './AccountsPanel'
import {ProviderAccountLoginBox} from './ProviderAccounts'
import '../accountGate.css'
import '../firstRun.css'
import '../accountReconnect.css'

export type ReconnectProject=Pick<Project,'id'|'accountId'|'chatAccount'|'chatProvider'>
export function reconnectAccount(project:ReconnectProject|null|undefined,readiness:ClaudeReadiness|undefined,accounts:readonly AiAccount[]):AiAccount|undefined{
  if(!project||readiness?.state!=='error'||!readiness.signedOut||project.chatProvider)return
  if(project.chatAccount)return accounts.find(a=>a.id===project.chatAccount&&a.provider==='openai'&&a.account.method==='subscription')
  if(readiness.ownModel)return
  return accounts.find(a=>a.provider==='claude'&&(project.accountId?a.id===project.accountId:a.account.isDefault))
}
const starting=new Map<string,Promise<unknown>>()
function start(account:AiAccount):Promise<unknown>{
  const key=`${account.provider}:${account.id}`,existing=starting.get(key);if(existing)return existing
  const work=(account.provider==='claude'?api.signInAccount(account.id):api.signInChatGPT(undefined,account.id)).finally(()=>{if(starting.get(key)===work)starting.delete(key)})
  starting.set(key,work);return work
}
export function AccountReconnect({project,account}:{project:ReconnectProject;account:AiAccount}){
  const all=useAiAccounts(),claudeLogin=useAccountLogin(account.provider==='claude'?account.id:null),providerLogin=useProviderLogin(account.provider==='openai'?account.id:null)
  const login=account.provider==='claude'?claudeLogin:providerLogin
  const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[attempt,setAttempt]=useState(false)
  const identity=`${project.id}:${account.provider}:${account.id}`,current=useRef(identity);current.current=identity
  useEffect(()=>{setOpen(false);setBusy(false);setError('');setAttempt(false)},[identity])
  const provider=account.provider==='claude'?'Claude':'ChatGPT',active=busy||login?.phase==='starting'||login?.phase==='waiting'
  const verified=all.some(a=>a.id===account.id&&a.provider===account.provider&&(a.provider==='claude'?a.account.status==='signed-in':a.account.status==='connected'))
  const completed=login?.phase==='done'&&verified
  const begin=async()=>{setOpen(true);if(active||completed){setAttempt(true);return}const requested=identity;setBusy(true);setAttempt(false);setError('');try{await start(account);if(current.current===requested)setAttempt(true)}catch(e){if(current.current===requested)setError(errorText(e))}finally{if(current.current===requested)setBusy(false)}}
  const resume=async()=>{
    const requested=identity
    if(!attempt||!completed)return
    setBusy(true);setError('')
    try{
      // Restart only the selected engine's existing conversation. Never send the
      // failed input again, move accounts, or replay a completed tool operation.
      await api.restartChat(project.id)
      if(current.current!==requested)return
      await openChat(project.id)
      if(current.current===requested)setOpen(false)
    }catch(e){if(current.current===requested)setError(errorText(e))}finally{if(current.current===requested)setBusy(false)}
  }
  return <>
    <button type="button" className="text-button" data-test="reconnect-selected-account" disabled={busy&&open} onClick={()=>void begin()} title={`Reconnect ${provider}: ${account.label}. Keep this account and conversation.`}>{completed?'Continue conversation':active?`Connecting ${provider}…`:`Reconnect ${provider}`}</button>
    {open&&createPortal(<div className="account-gate first-run fr-modal account-reconnect" role="dialog" aria-modal="true" aria-label={`Reconnect ${provider}`} data-test="account-reconnect-dialog"><div className="ag-card fr-card">
      <button type="button" className="ag-btn small fr-close" aria-label="Close reconnect" onClick={()=>setOpen(false)}>✕</button>
      <h2>Reconnect {provider}</h2>
      <p><strong>{account.label}</strong>{account.provider==='claude'&&account.account.email?` · ${account.account.email}`:''}</p>
      <p className="muted small">This AI-provider sign-in is separate from your Evani account. Use the same {provider} account to keep this conversation.</p>
      {account.provider==='claude'?<ClaudeAccountLoginBox accountId={account.id}/>:<ProviderAccountLoginBox accountId={account.id}/>}
      {attempt&&completed&&<div role="status"><p>Reconnected. Continue this conversation when you’re ready. The failed message is not sent again automatically.</p><button type="button" className="primary" data-test="reconnect-continue" disabled={busy} onClick={()=>void resume()}>Continue conversation</button></div>}
      {attempt&&(login?.phase==='failed'||login?.phase==='cancelled')&&<button type="button" onClick={()=>void begin()} disabled={busy}>Try sign-in again</button>}
      {error&&<p className="error-line" role="alert">{error}</p>}
    </div></div>,document.body)}
  </>
}
