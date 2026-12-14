import test from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
register('./ts-resolve.mjs',import.meta.url)
const {createEvaniCloudConnections}=await import('../src/main/evaniCloudConnection.ts')
const tmp=path.resolve('.evani-tmp-cloud-proxy');fs.mkdirSync(tmp,{recursive:true});fs.writeFileSync(path.join(tmp,'.gitignore'),'*\n')
const available=()=>({schemaVersion:1,service:{state:'ready',message:'ready'},wallet:{state:'available',availableCredits:5,reservedCredits:0,unit:'credits'},commerce:{state:'ready',purchaseEnabled:false,message:'',packs:[]},models:[{id:'cloud-coder',label:'Cloud coder',role:'worker',capabilities:['language','orchestration'],state:'ready',price:{credits:1,unit:'request'}}]})
function fixture(t,overrides={}) {
 let owner='owner-one';const bodies=[],masks=[];const deps={dataDir:path.join(tmp,randomUUID()),owner:()=>owner,status:async()=>available(),job:async(action,body,expected)=>{assert.equal(expected,owner);bodies.push({action,body,expected});return {job:{id:'fakejob1234567890',state:'completed',billingState:'settled',result:{id:'msg-test',type:'message',role:'assistant',content:[{type:'text',text:'Cloud synthetic answer æ'}],stop_reason:'end_turn',stop_sequence:null,usage:{input_tokens:4,output_tokens:5}}}}},mask:tokens=>masks.push(tokens),...overrides};const manager=createEvaniCloudConnections(deps);t.after(()=>manager.close());return{manager,deps,bodies,masks,setOwner:v=>owner=v}
}
test('verified selection persists identifiers only; restart restores new ephemeral credentials',async t=>{
 const x=fixture(t);const selected=await x.manager.select('cloud-coder');assert.match(selected.id,/^mp-[a-f0-9]{32}$/);assert.equal(x.manager.views()[0].caps.tools,true);assert.match(selected.env.ANTHROPIC_BASE_URL,/^http:\/\/127\.0\.0\.1:/)
 const saved=fs.readFileSync(path.join(x.deps.dataDir,'evani-platform','cloud-connections.json'),'utf8');assert.doesNotMatch(saved,/127\.0\.0\.1|ANTHROPIC|token|apiKey/);assert.ok(!saved.includes(selected.env.ANTHROPIC_AUTH_TOKEN));assert.equal(x.bodies.length,0)
 await x.manager.close();const restored=createEvaniCloudConnections(x.deps);t.after(()=>restored.close());assert.equal(restored.views()[0].caps.tools,false);await restored.restore();const session=restored.session(selected.id);assert.equal(session.model,'cloud-coder');assert.notEqual(session.env.ANTHROPIC_AUTH_TOKEN,selected.env.ANTHROPIC_AUTH_TOKEN)
})
test('unverified language models and generators cannot become orchestrators',async t=>{
 for(const model of [{id:'cloud-coder',role:'worker',capabilities:['language'],state:'ready'},{id:'cloud-coder',role:'worker',capabilities:['language','orchestration'],state:'unavailable'},{id:'cloud-coder',role:'generator',capabilities:['image'],state:'ready'}]) {
  const x=fixture(t,{status:async()=>({...available(),models:[{...model,label:'not verified',price:null}]})});await assert.rejects(x.manager.select('cloud-coder'),/not verified ready|not verified and available/);assert.deepEqual(x.manager.views()[0].models,[]);assert.equal(x.bodies.length,0)
 }
})
test('account switch revokes old selection, transport token and pending restoration',async t=>{
 const x=fixture(t);const first=await x.manager.select('cloud-coder');x.setOwner('owner-two');assert.equal(x.manager.views().length,1);assert.deepEqual(x.manager.views()[0].models,[]);assert.notEqual(x.manager.views()[0].id,first.id);assert.ok('error' in x.manager.session(first.id));const r=await fetch(first.env.ANTHROPIC_BASE_URL+'/v1/models',{headers:{'x-api-key':first.env.ANTHROPIC_AUTH_TOKEN}});assert.equal(r.status,401);await x.manager.reset();assert.equal(x.masks.at(-1).length,0)
 let release;x.deps.status=()=>new Promise(resolve=>release=resolve);x.setOwner('owner-one');const pending=x.manager.prepare(first.id);await new Promise(r=>setTimeout(r,0));await x.manager.reset();release(available());await assert.rejects(pending,/account changed/);assert.ok('error' in x.manager.session(first.id))
})
test('corrupt persistence is preserved and selection fails closed',async t=>{
 const x=fixture(t);const file=path.join(x.deps.dataDir,'evani-platform','cloud-connections.json');fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'{broken');await assert.rejects(x.manager.select('cloud-coder'),/unreadable/);assert.equal(fs.readFileSync(file,'utf8'),'{broken')
})
test('selected account-owned connection drives installed Anthropic SDK with no provider keys',async t=>{
 const {default:Anthropic}=await import('@anthropic-ai/sdk');const x=fixture(t);const selected=await x.manager.select('cloud-coder');const client=new Anthropic({apiKey:selected.env.ANTHROPIC_AUTH_TOKEN,baseURL:selected.env.ANTHROPIC_BASE_URL});const answer=await client.messages.stream({model:selected.model,max_tokens:32,messages:[{role:'user',content:'synthetic fixture'}]}).finalMessage();assert.equal(answer.content[0].text,'Cloud synthetic answer æ');assert.equal(x.bodies.length,1);assert.equal(x.bodies[0].expected,'owner-one');assert.equal(x.bodies[0].body.modelId,'cloud-coder');assert.equal(x.bodies[0].body.stream,false)
})
