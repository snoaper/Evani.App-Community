import {BrowserWindow,session} from 'electron'
import {randomUUID} from 'node:crypto'
let capturing=false
// A dedicated host surface, never the user's Browser tab or its login session.
// size: the page's own width and height (Visual review's KPI sheets, qqVisualSheet.ts); unset: 1280×800 as always.
// sameOrigin: the page may load anything from its own site, not only its own folder (Visual review retaking an app's
// page at a width: qqReviewer.ts recaptureView); a file page keeps its folder.
export async function captureHtmlPreview(url:string,signal?:AbortSignal,size?:{width:number;height:number},o?:{sameOrigin?:boolean;waitMs?:number}) {
  if(capturing)throw Error('Another preview capture is in progress. Retry after it finishes.')
  capturing=true
  try{return await capturePage(url,signal,size,o)}finally{capturing=false}
}
async function capturePage(url:string,signal?:AbortSignal,size?:{width:number;height:number},o?:{sameOrigin?:boolean;waitMs?:number}) {
  const isolated=session.fromPartition(`html-preview-${randomUUID()}`)
  isolated.setPermissionRequestHandler((_wc,_permission,reply)=>reply(false))
  isolated.setPermissionCheckHandler(()=>false)
  const prefix=(o?.sameOrigin&&/^https?:/i.test(url)?`${new URL(url).origin}/`:'')||url.slice(0,url.lastIndexOf('/')+1)
  isolated.webRequest.onBeforeRequest((details,reply)=>reply({cancel:!details.url.startsWith(prefix)&&!details.url.startsWith('data:')}))
  isolated.on('will-download',event=>event.preventDefault())
  const win=new BrowserWindow({show:false,focusable:false,skipTaskbar:true,width:Math.max(200,Math.min(4000,Math.round(size?.width??1280))),height:Math.max(200,Math.min(4000,Math.round(size?.height??800))),useContentSize:true,webPreferences:{session:isolated,sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true,backgroundThrottling:false,autoplayPolicy:'document-user-activation-required'}})
  win.setIgnoreMouseEvents(true);win.webContents.setAudioMuted(true)
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}))
  win.webContents.on('will-redirect',(event,target)=>{if(target!==url)event.preventDefault()})
  win.webContents.on('will-navigate',(event,target)=>{if(target!==url)event.preventDefault()})
  const stop=()=>{if(!win.isDestroyed())win.destroy()}
  const wait=Math.min(30000,Math.max(0,Math.round(o?.waitMs??0))) // a game's loading screen first (html_preview waitMs)
  const timer=setTimeout(stop,15000+wait)
  signal?.addEventListener('abort',stop,{once:true})
  try {
    if(signal?.aborted)throw Error('Preview stopped.')
    const started=Date.now()
    await win.loadURL(url)
    await win.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    const loadMs=Date.now()-started // from starting the load to the second painted frame: the number a saved capture reports
    if(wait)await new Promise(r=>setTimeout(r,wait))
    if(signal?.aborted||win.isDestroyed())throw Error('Preview stopped or timed out.')
    if(win.webContents.getURL()!==url)throw Error('Preview navigated away; no screenshot was accepted.')
    const image=await win.webContents.capturePage()
    if(image.isEmpty())throw Error('The preview host could not capture this page; visual verification is incomplete.')
    return {png:image.toPNG().toString('base64'),loadMs,...image.getSize()}
  } finally {clearTimeout(timer);signal?.removeEventListener('abort',stop);stop();isolated.webRequest.onBeforeRequest(null);void isolated.clearStorageData().catch(()=>{})}
}
