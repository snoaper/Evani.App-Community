import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createGameEnginePolicyCore, type GamePolicyDeps } from './gameEnginePolicyCore'

// Digest a concrete local draft without reading through a link or outside the
// trusted project's contribution folder. No publication or network action exists.
export function gameContributionDigest(projectPath:string,relativePath:string):string|null {
  if(!/^\.vibedeck\/contributions\/[a-zA-Z0-9_-]+\.(?:md|patch|json)$/.test(relativePath))return null
  try {
    const root=fs.realpathSync.native(projectPath),parts=relativePath.split('/')
    let target=root
    for(let i=0;i<parts.length;i++){
      target=path.join(target,parts[i]);const stat=fs.lstatSync(target)
      if(stat.isSymbolicLink()||(i===parts.length-1?!stat.isFile():!stat.isDirectory()))return null
      if(fs.realpathSync.native(target).toLowerCase()!==target.toLowerCase())return null
    }
    const fd=fs.openSync(target,'r'),hash=createHash('sha256'),buffer=Buffer.alloc(64*1024)
    let bytes=0
    try{while(true){const n=fs.readSync(fd,buffer,0,buffer.length,null);if(!n)break;bytes+=n;if(bytes>2*1024*1024)return null;hash.update(buffer.subarray(0,n))}}finally{fs.closeSync(fd)}
    return bytes?hash.digest('hex'):null
  }catch{return null}
}
export function createGameEnginePolicy(projectPath:(projectId:string)=>string,options:Pick<GamePolicyDeps,'now'|'newId'>={}) {
  return createGameEnginePolicyCore({...options,contributionDigest:(projectId,relativePath)=>{
    try{return gameContributionDigest(projectPath(projectId),relativePath)}catch{return null}
  }})
}
