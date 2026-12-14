import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createHtmlServers, insideRoot, isPageFile } from './htmlServeCore'
import { checkPlainRel } from './assetGuard'
import { evaniPathOf } from '../shared/evaniDir'
// What a preview may serve beside its page, when listed: pictures, styles, scripts, fonts, data, models, GPU textures (ktx2,
// basis) and sound and video files (a page with <audio> or <video> is a normal deliverable). Anything else is refused by name (assetRefusal).
const ASSET = /\.(html?|css|m?js|json|png|jpe?g|webp|gif|avif|bmp|svg|ico|woff2?|ttf|otf|wasm|glb|gltf|bin|ktx2|basis|wav|mp3|m4a|aac|ogg|opus|flac|mp4|m4v|webm|mov)$/i
const MEDIA = /\.(wav|mp3|m4a|aac|ogg|opus|flac|mp4|m4v|webm|mov)$/i
// Text the page itself is made of (html, css, json, svg): 8 MB as always. Everything else is a game's or a page's payload:
// a real Evani.dev game's WebAssembly is 13-15 MB and its normal maps 20-32 MB each (Ivy & Soot, 5 Dec 2026: "refused the real
// game's required 13 MB WebAssembly file at its 8 MB limit"). Every file is streamed from disk, never held in memory, so the
// caps bound one preview's reach, not memory; PREVIEW_MAX_TOTAL_BYTES bounds all of a preview's files together.
const TEXT = /\.(html?|css|json|svg)$/i
export const PREVIEW_MAX_BYTES = 8 * 1024 * 1024
export const PREVIEW_MAX_MEDIA_BYTES = 64 * 1024 * 1024 // a .wav is rarely under 8 MB; it is streamed, never held in memory
export const PREVIEW_MAX_GAME_BYTES = 128 * 1024 * 1024 // WebAssembly, scripts, models, GPU textures, pictures, fonts
export const PREVIEW_MAX_TOTAL_BYTES = 1024 * 1024 * 1024 // all of one preview's files together
export const PREVIEW_MAX_FILES = 2000 // files one preview may serve, its listed folders included
export const PREVIEW_MAX_OPEN = 6 // previews open at once in one project: the oldest closes first (TB-R8)
export const sizeLimitOf = (file: string): number => (TEXT.test(file) ? PREVIEW_MAX_BYTES : MEDIA.test(file) ? PREVIEW_MAX_MEDIA_BYTES : PREVIEW_MAX_GAME_BYTES)
const mb = (n: number): string => `${Math.round(n / (1024 * 1024))} MB`
// Plain refusal for a page outside the project (a sibling worktree, another drive): the rule stays, the way forward is named.
// The plain reason a listed asset is refused, naming it and what to do. Each refusal has its own words: a helper told only
// "Preview file is not authorized." (10 Nov: four times, two helpers, for .wav and .m4a files) cannot tell which rule it hit.
export function assetRefusal(why:'outside'|'path'|'type'|'danger'|'size',file:string,o:{pageRoot?:string;size?:number}={}){
  const name=path.basename(file)
  if(why==='outside')return `Preview file ${name} is not inside the page's own folder${o.pageRoot?` (${o.pageRoot})`:''}: list assets as paths relative to the page, in its folder or below it (or copy ${name} next to the page).`
  if(why==='path')return `Preview file ${file} can't be listed as written: give a plain path relative to the page (like "voice.wav" or "audio/voice.wav"), with no .., drive letters, colons or special characters.`
  if(why==='type')return `Preview file ${name} is a type previews do not serve. Allowed beside a page: pictures (png, jpg, webp, gif, avif, svg), css, js, json, fonts, wasm, 3D models (glb, gltf, bin), GPU textures (ktx2, basis), and sound or video (wav, mp3, m4a, aac, ogg, opus, flac, mp4, m4v, webm, mov).`
  if(why==='danger')return `Preview file ${name} is not authorized: it is a protected file or folder (keys, sign-ins, settings or Evani.App's own files). Copy what the page needs into this project's .evani/tmp/<name>/ folder.`
  return `Preview file ${name} is ${mb(o.size??0)}; previews take html, css, json and svg up to ${mb(PREVIEW_MAX_BYTES)}, sound and video up to ${mb(PREVIEW_MAX_MEDIA_BYTES)}, and WebAssembly, scripts, models, textures, pictures and fonts up to ${mb(PREVIEW_MAX_GAME_BYTES)}. Use a shorter or smaller copy for the preview.`
}
export function outsideProjectMessage(projectRoot:string,file:string){const name=path.basename(file)||'the page';return `Can't preview ${file}: it is outside this project's folder (${projectRoot}), and previews only serve files inside the project. Copy ${name} and the assets it uses into this project's .evani/shots/<name>/ or .evani/tmp/<name>/ folder (keep their relative paths), then open it from there, e.g. path ".evani/shots/<name>/${name}".`}
// Every servable file below a listed folder (its own type rules: ASSET), hidden names and links left out, in a stable order.
async function folderFiles(dir:string,given:string):Promise<string[]>{
  const st=await fs.promises.lstat(dir).catch(()=>null)
  if(!st||!st.isDirectory())throw Error(`Preview folder ${given} is not a folder beside the page: list it relative to the page, ending in "/" (like "models/").`)
  const out:string[]=[]
  const walk=async(d:string):Promise<void>=>{
    for(const e of (await fs.promises.readdir(d,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){
      if(e.name.startsWith('.')||e.isSymbolicLink())continue
      const f=path.join(d,e.name)
      if(e.isDirectory())await walk(f)
      else if(e.isFile()&&ASSET.test(e.name))out.push(f)
      if(out.length>PREVIEW_MAX_FILES)throw Error(`A preview serves at most ${PREVIEW_MAX_FILES} files; ${given} holds more. Preview a smaller copy of the game.`)
    }
  }
  await walk(dir)
  return out
}
export interface HtmlPreviewDeps { allowed(projectId:string,file:string):boolean; project(projectId:string):string; extraRoots?(projectId:string):string[]|Promise<string[]>; idleMs?:number; onServed?(url:string,file:string):void }
export function createHtmlPreviews(deps:HtmlPreviewDeps) {
  // projectRoot: the project's own folder. home: the folder the page is in (the project, or one of its worktrees/work folders): everything inside it is judged against it.
  const previews=new Map<string,{projectId:string;projectRoot:string;home:string;page:string;url:string;files:string[];servers:ReturnType<typeof createHtmlServers>;at:number}>()
  // Use the canonical checkout directly. For a worktree, check the selected home on each validation and asset
  // request without resolving every unrelated checkout (which may be on other drives).
  async function workHome(projectId:string, matches:(root:string)=>boolean):Promise<string|undefined>{
    const roots=await deps.extraRoots?.(projectId)??[]
    for(const root of roots.filter(matches)){
      const real=await fs.promises.realpath(root).catch(()=>undefined)
      if(real&&matches(real))return real
    }
    // A configured working folder may itself be aliased. The final path still needs to match its real home.
    for(const root of roots){
      if(matches(root))continue
      const real=await fs.promises.realpath(root).catch(()=>undefined)
      if(real&&matches(real))return real
    }
  }
  async function stillHome(projectId:string,projectRoot:string,home:string):Promise<boolean>{
    const current=await fs.promises.realpath(deps.project(projectId)).catch(()=>undefined)
    return current===projectRoot&&(home===projectRoot||!!await workHome(projectId,root=>root===home))
  }
  async function open(projectId:string,given:string,assets:string[]=[]) {
    if(assets.length>64)throw Error('Choose at most 64 static assets.')
    const projectRoot=await fs.promises.realpath(deps.project(projectId))
    const file=path.resolve(projectRoot,given),root=path.dirname(file)
    const home=insideRoot(projectRoot,file)?projectRoot:await workHome(projectId,r=>insideRoot(r,file))
    if(!home)throw Error(outsideProjectMessage(projectRoot,file))
    const rel=path.relative(home,file).split(path.sep).join('/')
    checkPlainRel(rel)
    if(!isPageFile(file))throw Error('Choose an HTML file inside this project.')
    const relParts=rel.split('/'),inEvani=evaniPathOf(relParts)?.containerLength===3 // only .evani/tmp/<name>/... and .evani/shots/<name>/..., never .evani/live (a token)
    if(relParts.some((s,i)=>s.startsWith('.')&&!(i===0&&inEvani)&&!/^\.evani-tmp-[a-z0-9_-]+$/i.test(s)))throw Error('Hidden or private paths cannot be previewed.')
    // A listed asset ending in "/" is a folder: every file below it that previews serve (a game's models/ or textures/
    // folder of dozens of files), never hidden names or links, each checked below like a listed file.
    const listed:string[]=[]
    for(const a of assets){
      const folder=a.endsWith('/'),rel=folder?a.replace(/\/+$/,''):a
      if(rel.split(/[\/]/).includes('..'))throw Error(assetRefusal('outside',a,{pageRoot:root}))
      try{checkPlainRel(rel)}catch{throw Error(assetRefusal('path',a))}
      if(rel.split('/').some(s=>s.startsWith('.')))throw Error(`Hidden assets cannot be previewed (${a}).`)
      const abs=path.resolve(root,rel)
      if(folder)listed.push(...await folderFiles(abs,a))
      else listed.push(abs)
      if(listed.length+1>PREVIEW_MAX_FILES)throw Error(`A preview serves at most ${PREVIEW_MAX_FILES} files; these assets list more. Preview a smaller copy of the game.`)
    }
    const files=[...new Set([file,...listed])]
    let total=0
    for(const f of files) {
      if(!insideRoot(root,f))throw Error(assetRefusal('outside',f,{pageRoot:root}))
      if(!ASSET.test(f))throw Error(assetRefusal('type',f))
      if(!deps.allowed(projectId,f))throw Error(assetRefusal('danger',f))
      const real=await fs.promises.realpath(f)
      if(real!==f||!insideRoot(home,real)||!deps.allowed(projectId,real))throw Error(`Preview file ${path.basename(f)} is a link or a private file: previews follow no links. Copy the real file next to the page.`)
      const st=await fs.promises.stat(f);if(!st.isFile())throw Error(`Preview file ${path.basename(f)} is not a regular file.`)
      if(st.size>sizeLimitOf(f))throw Error(assetRefusal('size',f,{size:st.size}))
      total+=st.size
      if(total>PREVIEW_MAX_TOTAL_BYTES)throw Error(`This preview's files come to more than ${mb(PREVIEW_MAX_TOTAL_BYTES)} together; previews serve up to ${mb(PREVIEW_MAX_TOTAL_BYTES)}. List only the folders this page loads, or preview a smaller build.`)
    }
    const allow=new Set(files)
    const servers=createHtmlServers({capability:true,idleMs:deps.idleMs,authorize:async f=>{if(!allow.has(f)||!deps.allowed(projectId,f)||!await stillHome(projectId,projectRoot,home))return false;const st=await fs.promises.stat(f).catch(()=>null);return !!st?.isFile()&&st.size<=sizeLimitOf(f)}})
    const served=await servers.open(file),handle=randomUUID()
    // Helpers preview side by side in one project: a new open never closes another helper's page. It replaces only the same page
    // (a helper opening its own page again after an edit) and, past PREVIEW_MAX_OPEN, the one unused longest (TB-R8).
    let closed:string|undefined
    for(const [id,p] of previews)if(p.projectId===projectId&&p.page===file){await p.servers.stopAll();previews.delete(id)}
    const mine=[...previews].filter(([,p])=>p.projectId===projectId).sort((a,b)=>a[1].at-b[1].at)
    while(mine.length>=PREVIEW_MAX_OPEN){const [id,p]=mine.shift()!;await p.servers.stopAll();previews.delete(id);closed=`Closed the page left unused longest (${path.basename(p.page)}) to stay within ${PREVIEW_MAX_OPEN} open previews in this project; open it again if you still need it.`}
    previews.set(handle,{projectId,projectRoot,home,page:file,url:served.url,files,servers,at:Date.now()})
    deps.onServed?.(served.url,file) // a card that names this address can serve the page again once it stops (cardTargetCore.ts)
    return {handle,url:served.url,lifetime:'App-owned; expires after 30 minutes without requests or when the project/app closes.',location:'Open this URL in the Browser tab on the computer running Evani.App; phone localhost is a different device.',...(closed?{closed}:{})}
  }
  function get(projectId:string,handle:string){const p=previews.get(handle);if(!p||p.projectId!==projectId||!p.servers.roots().length)throw Error('Preview expired or belongs to another project. Open it again.');p.at=Date.now();return p}
  async function validate(projectId:string,handle:string){const p=get(projectId,handle);if(!await stillHome(projectId,p.projectRoot,p.home))throw Error('Preview project changed.');for(const f of p.files){if(!deps.allowed(projectId,f)||await fs.promises.realpath(f)!==f)throw Error('Preview permission or file changed.')}return get(projectId,handle)}
  async function close(projectId:string,handle:string){const p=get(projectId,handle);await p.servers.stopAll();previews.delete(handle)}
  async function stopProject(root:string){for(const [h,p] of previews)if(path.resolve(root)===p.projectRoot){await p.servers.stopAll();previews.delete(h)}}
  async function stopAll(){for(const p of previews.values())await p.servers.stopAll();previews.clear()}
  return {open,get,validate,close,stopProject,stopAll}
}
