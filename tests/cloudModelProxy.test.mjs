import test from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { createCloudModelProxy } from '../src/main/cloudModelProxyCore.ts'
const pause = ms => new Promise(r => setTimeout(r, ms))
const message = { id:'msg-fake',type:'message',role:'assistant',model:'model-one',content:[{type:'text',text:'Hello æ 🦊'},{type:'tool_use',id:'tool-1',name:'read_file',input:{path:'æ.txt'}}],stop_reason:'tool_use',stop_sequence:null,usage:{input_tokens:12,output_tokens:7} }
const done = (result=message,billingState='settled') => ({id:'job-1',state:'completed',result,billingState})
const body = {model:'model-one',max_tokens:100,messages:[{role:'user',content:'Hello'}]}
async function setup(t, overrides={}, options={}) {
  let owner='owner-one'; const submitted=[],cancelled=[]
  const deps={owner:()=>owner,submit:async b=>{submitted.push(b);return {job:done()}},status:async()=>({job:done()}),cancel:async id=>{cancelled.push(id)},...overrides}
  const proxy=createCloudModelProxy(deps,{pollMs:20,deadlineMs:1000,...options});await proxy.start();t.after(()=>proxy.close())
  const binding=proxy.bind('model-one','owner-one')
  const call=(payload=body,path='/v1/messages',headers={})=>fetch(binding.baseUrl+path,{method:'POST',headers:{'content-type':'application/json','x-api-key':binding.token,...headers},body:JSON.stringify(payload)})
  return {...binding,proxy,call,submitted,cancelled,setOwner:value=>owner=value,deps}
}
test('real HTTP nonstream preserves UTF8 tool calls and stable single submission identity',async t=>{
  const x=await setup(t);const r=await x.call({...body,messages:[{role:'assistant',content:[{type:'tool_use',id:'tool-0',name:'read_file',input:{}}]},{role:'user',content:[{type:'tool_result',tool_use_id:'tool-0',content:'file contents æ'}]}]});assert.equal(r.status,200);assert.deepEqual(await r.json(),message);assert.equal(x.submitted.length,1);assert.match(x.submitted[0].requestId,/^[0-9a-f-]{36}$/);assert.equal(x.submitted[0].stream,false);assert.equal(x.submitted[0].modelId,'model-one')
})

test('known pre-reservation rate limits wait and reuse one request ID without a false paid-job error',async t=>{
  const ids=[];let accepted=0
  const x=await setup(t,{submit:async b=>{ids.push(b.requestId);if(ids.length<3)throw Object.assign(Error('limited'),{code:'rate-limited'});accepted++;return{job:done()}}},{submitRateLimitMs:20})
  const response=await x.call();assert.equal(response.status,200);assert.equal(ids.length,3);assert.equal(new Set(ids).size,1);assert.equal(accepted,1);assert.equal(x.cancelled.length,0)
})

test('admission waiting is bounded and never retries an ambiguous dispatch',async t=>{
  let attempts=0
  const x=await setup(t,{submit:async()=>{attempts++;throw Object.assign(Error('limited'),{code:'rate-limited'})}},{submitRateLimitMs:20})
  const response=await x.call(),result=await response.json();assert.equal(response.status,400);assert.equal(attempts,4);assert.match(result.error.message,/No credits were reserved/);assert.doesNotMatch(result.error.message,/already.*billed/)
  let uncertain=0
  const y=await setup(t,{submit:async()=>{uncertain++;throw Error('connection closed after acceptance')}},{submitRateLimitMs:20})
  assert.equal((await y.call()).status,400);assert.equal(uncertain,1)
})

test('deadline while waiting for admission reports no reservation and stops the waiter',async t=>{
  let attempts=0
  const x=await setup(t,{submit:async()=>{attempts++;throw Object.assign(Error('limited'),{code:'rate-limited'})}},{submitRateLimitMs:1000,deadlineMs:100})
  const response=await x.call(),result=await response.json();assert.equal(response.status,400);assert.equal(attempts,1);assert.match(result.error.message,/No credits were reserved/);assert.equal(x.cancelled.length,0)
})
test('HTTP rejects missing auth, foreign Host, Origin, cookie, model and credential override',async t=>{
  const x=await setup(t);assert.equal((await fetch(x.baseUrl+'/v1/models')).status,401)
  const foreignHost = await new Promise(resolve=>{const req=request(x.baseUrl+'/v1/models',{headers:{host:'evil.test','x-api-key':x.token}},r=>{r.resume();resolve(r.statusCode)});req.end()});assert.equal(foreignHost,403)
  for(const headers of [{origin:'null'},{cookie:'session=bad'},{authorization:'Bearer bad'}])assert.ok((await x.call(body,'/v1/messages',headers)).status>=400,JSON.stringify(headers))
  assert.equal((await x.call({...body,model:'another'})).status,400);assert.equal((await x.call({...body,baseUrl:'https://evil.test',apiKey:'bad'})).status,400);assert.equal(x.submitted.length,0)
  const models=await fetch(x.baseUrl+'/v1/models',{headers:{authorization:'Bearer '+x.token}});assert.equal((await models.json()).data[0].id,'model-one')
})
test('bounded body returns nonretryable error and count_tokens is documented conservative estimate',async t=>{
  const x=await setup(t,{}, {maxBodyBytes:1024});const over=await x.call({...body,system:'x'.repeat(2000)});assert.equal(over.status,400);assert.equal(x.submitted.length,0)
  const r=await x.call({model:'model-one',messages:body.messages},'/v1/messages/count_tokens');assert.match(r.headers.get('x-evani-token-estimate'),/conservative/);assert.ok((await r.json()).input_tokens>Buffer.byteLength(JSON.stringify(body)))
})
test('settled SSE contains UTF8 text, tool deltas and usage',async t=>{
  let polls=0;const x=await setup(t,{submit:async()=>({job:{id:'job-1',state:'queued',billingState:'reserved'}}),status:async()=>({job:++polls<2?{id:'job-1',state:'running',billingState:'reserved'}:done()})});const r=await x.call({...body,stream:true});const raw=await r.text();assert.match(r.headers.get('content-type'),/event-stream/);const events=raw.trim().split('\n\n').map(s=>JSON.parse(s.split('\ndata: ')[1]));assert.equal(events[0].type,'ping');assert.ok(events.find(e=>e.delta?.text==='Hello æ 🦊'));assert.deepEqual(JSON.parse(events.find(e=>e.delta?.partial_json).delta.partial_json),{path:'æ.txt'});assert.equal(events.find(e=>e.type==='message_delta').usage.output_tokens,7);assert.equal(events.at(-1).type,'message_stop');assert.equal(polls,2)
})
test('uncertain submission is never retried; unknown, pending usage, missing usage and invalid blocks hold output',async t=>{
  let calls=0;const x=await setup(t,{submit:async()=>{calls++;throw Error('network uncertainty')}});assert.equal((await x.call()).status,400);assert.equal(calls,1)
  for(const job of [{id:'job-1',state:'unknown',billingState:'reserved'},done(message,'usage-pending'),done({...message,usage:undefined}),done({...message,content:[{type:'thinking',thinking:'private'}]})]) { x.deps.submit=async()=>({job});const r=await x.call();assert.equal(r.status,400);assert.equal((await r.json()).error.type,'invalid_request_error') }
  x.deps.submit=async()=>({job:done({...message,stop_reason:null})});assert.equal((await x.call()).status,200)
})
test('aborted client cancels one known job once',async t=>{
  let started;const ready=new Promise(r=>started=r)
  const x=await setup(t,{submit:async()=>{started();return {job:{id:'job-1',state:'running',billingState:'reserved'}}},status:async()=>({job:{id:'job-1',state:'running',billingState:'reserved'}})})
  const control=new AbortController();const pending=fetch(x.baseUrl+'/v1/messages',{method:'POST',headers:{'x-api-key':x.token,'content-type':'application/json'},body:JSON.stringify({...body,stream:true}),signal:control.signal});const rejected=assert.rejects(pending,/abort/i);await ready;await pause(20);control.abort();await rejected;await pause(40);assert.deepEqual(x.cancelled,['job-1'])
})
test('owner change stops old work without status or cancellation under the new account',async t=>{
  let release;let statuses=0;const x=await setup(t,{submit:async()=>new Promise(resolve=>release=resolve),status:async()=>{statuses++;return {job:done()}}});const pending=x.call();while(!release)await pause(5);x.setOwner('owner-two');release({job:{id:'job-1',state:'queued',billingState:'reserved'}});assert.equal((await pending).status,400);assert.equal(statuses,0);assert.equal(x.cancelled.length,0);assert.equal((await x.call()).status,401)
})
test('deadline and close cancel once; delayed submission is cancelled without resubmit',async t=>{
  let release,calls=0;const x=await setup(t,{submit:async()=>{calls++;return new Promise(resolve=>release=resolve)}},{deadlineMs:100});const r=await x.call();assert.equal(r.status,400);release({job:{id:'job-late',state:'running',billingState:'reserved'}});await pause(30);assert.equal(calls,1);assert.deepEqual(x.cancelled,['job-late']);await x.proxy.close();assert.deepEqual(x.cancelled,['job-late'])
})
test('close terminates live clients and cancels their job',async t=>{
  let started;const ready=new Promise(r=>started=r)
  const x=await setup(t,{submit:async()=>{started();return {job:{id:'job-1',state:'running',billingState:'reserved'}}},status:async()=>({job:{id:'job-1',state:'running',billingState:'reserved'}})});const pending=x.call({...body,stream:true});const rejected=assert.rejects(pending);await ready;await pause(20);await x.proxy.close();await rejected;assert.deepEqual(x.cancelled,['job-1'])
})


test('installed Anthropic SDK consumes proxy SSE text and reconstructed tool input',async t=>{
  const {default:Anthropic}=await import('@anthropic-ai/sdk');const x=await setup(t)
  const client=new Anthropic({apiKey:x.token,baseURL:x.baseUrl,maxRetries:2})
  const stream=client.messages.stream(body);const final=await stream.finalMessage()
  assert.deepEqual(final.content,message.content);assert.equal(final.usage.output_tokens,7);assert.equal(x.submitted.length,1)
  let uncertain=0;x.deps.submit=async()=>{uncertain++;throw Error('lost reply')}
  await assert.rejects(client.messages.create(body),e=>e.status===400);assert.equal(uncertain,1)
})
test('pending usage returns real HTTP400 JSON before any SSE response',async t=>{
  const x=await setup(t,{submit:async()=>({job:done(message,'usage-pending')})});const r=await x.call({...body,stream:true});assert.equal(r.status,400);assert.match(r.headers.get('content-type'),/application\/json/);assert.equal((await r.json()).error.type,'invalid_request_error')
})

test('stream headers wait for settlement while account ownership still interrupts pending submission',async t=>{
  let release,started;const ready=new Promise(r=>started=r)
  const x=await setup(t,{submit:async()=>{started();return new Promise(r=>release=r)}})
  let receivedHeaders=false
  const pending=x.call({...body,stream:true}).then(r=>{receivedHeaders=true;return r})
  await ready;await pause(45);assert.equal(receivedHeaders,false)
  x.setOwner('owner-two')
  const response=await pending;assert.equal(response.status,400);assert.match(response.headers.get('content-type'),/application\/json/)
  release({job:done()});await pause(10);assert.equal(x.cancelled.length,0,'never cancel under the replacement account')
})

test('temporary status errors retry the same job without a second paid submission',async t=>{
  let polls=0, submits=0
  const x=await setup(t,{
    submit:async()=>{submits++;return {job:{id:'job-1',state:'running',billingState:'reserved'}}},
    status:async id=>{assert.equal(id,'job-1');if(++polls<=2)throw Object.assign(new Error('temporary'),{code:polls===1?'rate-limited':'unreachable'});return {job:done()}}
  })
  const response=await x.call()
  assert.equal(response.status,200);assert.deepEqual(await response.json(),message)
  assert.equal(submits,1);assert.equal(polls,3)
})

test('lost long-running submit response recovers only by polling the original request id',async t=>{
  let paidId,submits=0,polls=0
  const x=await setup(t,{
    submit:async body=>{paidId=body.requestId;submits++;throw Object.assign(new Error('gateway response lost'),{code:'unreachable'})},
    status:async id=>{assert.equal(id,paidId);return {job:++polls===1?{id,state:'unknown',dispatchPending:true,billingState:'reserved'}:{...done(),id}}}
  })
  const response=await x.call();assert.equal(response.status,200);assert.equal(submits,1);assert.equal(polls,2)
})

test('concurrent cloud jobs share polling slots, while terminal auth errors are not retried',async t=>{
  let submits=0;const times=[]
  const x=await setup(t,{
    submit:async()=>({job:{id:'job-'+(++submits),state:'running',billingState:'reserved'}}),
    status:async id=>{times.push(Date.now());return {job:{...done(),id}}}
  },{pollMs:50})
  // The slots are timers: if this process itself was stalled (a busy PC running other test runs), late timers fire together and
  // the spacing collapses through no fault of the slots. A stall that long makes that try say nothing, so it runs again.
  let gap=0,seen=Date.now();const ticker=setInterval(()=>{gap=Math.max(gap,Date.now()-seen);seen=Date.now()},10)
  let spaced=false
  for(let attempt=0;attempt<5&&!spaced;attempt++){
    times.length=0;gap=0;submits=0
    const responses=await Promise.all([x.call(),x.call(),x.call()])
    assert.deepEqual(responses.map(r=>r.status),[200,200,200]);assert.equal(submits,3)
    spaced=times[2]-times[0]>=80
    if(!spaced)assert.ok(gap>=40,'status requests must be spaced across all jobs (and this process was not stalled: longest pause '+gap+' ms)')
  }
  clearInterval(ticker)
  assert.ok(spaced,'five tries in a row were stalled by a busy computer')
  let denied=0;x.deps.status=async()=>{denied++;throw Object.assign(new Error('signed out'),{code:'revoked-session'})}
  assert.equal((await x.call()).status,400);assert.equal(denied,1)
})

test('unsupported semantic SDK options and arbitrary route parameters fail before paid submission',async t=>{
 const x=await setup(t)
 for(const payload of [{...body,top_k:8},{...body,output_config:{effort:'max'}},{...body,output_config:{format:{type:'json_schema'}}},{...body,messages:[{role:'system',content:[{type:'tool_use',id:'call_1',name:'read_file',input:{}}]}]},{...body,system:[{type:'text',text:'x',cache_control:{type:'ephemeral',unsupported:true}}]}])assert.equal((await x.call(payload)).status,400)
 assert.equal((await x.call(body,'/v1/messages?endpoint=https://evil.test')).status,404);assert.equal(x.submitted.length,0)
})

test('pre-dispatch input rejection reports no reservation and never retries',async t=>{let attempts=0;const x=await setup(t,{submit:async()=>{attempts++;throw Object.assign(Error('private gateway details'),{code:'input-limit',status:400})}});const r=await x.call();assert.equal(r.status,400);const shown=JSON.stringify(await r.json());assert.match(shown,/input limit/);assert.match(shown,/No credits were reserved/);assert.doesNotMatch(shown,/already be billed|private gateway/);assert.equal(attempts,1);assert.equal(x.cancelled.length,0)});

test('SDK lazy discovery removes only its placeholder and adapts tool references',async t=>{const x=await setup(t);const r=await x.call({...body,tools:[{name:'DeferredToolPlaceholder',description:'SDK discovery sentinel',input_schema:{type:'object'},defer_loading:true},{name:'ToolSearch',input_schema:{type:'object'}},{name:'read_file',input_schema:{type:'object'},defer_loading:false}],messages:[{role:'assistant',content:[{type:'tool_use',id:'search-one',name:'ToolSearch',input:{query:'read_file'}}]},{role:'user',content:[{type:'tool_result',tool_use_id:'search-one',content:[{type:'tool_reference',tool_name:'read_file'}]}]}]});assert.equal(r.status,200);assert.deepEqual(x.submitted[0].tools.map(t=>t.name),['ToolSearch','read_file']);assert.ok(x.submitted[0].tools.every(t=>!('defer_loading' in t)));assert.deepEqual(x.submitted[0].messages[1].content[0].content,[{type:'text',text:'Available tool: read_file'}]);assert.equal(x.submitted.length,1)});
