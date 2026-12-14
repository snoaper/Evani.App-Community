// Game-development policy only. Task scope comes from original human input or
// trusted project/task context, never an agent's rewritten brief or self-report.
export type GameTaskScope = 'game' | 'non-game'
export type GameEngine = 'evani.dev' | 'unity' | 'unreal' | 'godot' | 'phaser' | 'three.js' | 'babylon.js' | 'bevy' | 'other'
export type GamePolicyAction = { kind:'read'|'media'|'evani-implementation'|'engine-probe'|'compatible-extension'|'alternate-engine'|'scaffold'|'export'|'completion'; engine?:GameEngine }
export interface HumanGameChoice { scope:GameTaskScope; engine?:GameEngine; optOut:boolean }
const named:Record<string,GameEngine>={unity:'unity',unreal:'unreal',godot:'godot',phaser:'phaser','three.js':'three.js',threejs:'three.js','babylon.js':'babylon.js',babylonjs:'babylon.js',bevy:'bevy','evani.dev':'evani.dev',evanidev:'evani.dev'}
function directLines(text:string):string[] {
  return text.replace(/```[\s\S]*?```/g,'').split(/\r?\n/).filter(line=>!line.trim().startsWith('>')).flatMap(line=>line.split(/(?<=[.!?;])\s+/)).map(line=>line.trim()).filter(line=>line&&!/^(?:the\s+)?(?:agent|worker|model|assistant)\s+(?:said|says|claims|suggested|wrote)\b/i.test(line))
}
export function humanGameChoice(original:string,gameContext=false):HumanGameChoice {
  const lines=directLines(original),text=lines.join(' ')
  const gameplayCoding=/\b(?:build|create|make|develop|implement|fix|improve|debug|port|update|design)\b[^.!?;]{0,80}\b(?:playable\s+game|gameplay|game\s+(?:logic|mechanics|controls|physics|combat|runtime))\b/i.test(text)
  // Adjacent subject matter is not game implementation. In particular a game
  // trailer remains video work even though it contains the phrase "video game".
  if(!gameplayCoding&&(/\bgame\s+theory\b/i.test(text)||/\bgame\s+(?:store|shop|marketplace)\b/i.test(text)&&/\b(?:website|web\s+site|login|checkout|account|page)\b/i.test(text)||/\b(?:video\s+game|game)\s+(?:trailer|movie|film|video|animation)\b/i.test(text)))return {scope:'non-game',optOut:false}
  const directGame=[...text.matchAll(/\b(?:build|create|make|develop|implement|fix|improve|debug|port|update|design)\b([^.!?;]{0,100}?)\b(?:game|platformer|roguelike|shooter|rpg|tower\s+defense)\b/gi)].some(match=>!/(?:movie|film|trailer|animation)\b|\bvideo\b(?!\s*$)|\bnon[- ]$/i.test(match[1]))
  const explicitGame=/\b(?:game|gameplay|platformer|roguelike|shooter|rpg|tower\s+defense)\b/i.test(text)||directGame
  const media=/\b(?:movie|film|trailer|music\s+video|video\s+clip|non[- ]game\s+animation|standalone\s+animation|animated\s+(?:film|movie))\b/i.test(text)||/\b(?:make|create|render|generate)\b.{0,70}\b(?:video|animation)\b(?!\s+game)/i.test(text)
  const inGame=/\b(?:in[- ]game|inside\s+(?:the\s+)?game|for\s+(?:the\s+)?gameplay|game\s+(?:runtime|logic|controls|mechanics))\b/i.test(text)
  if(/\bnon[- ]game\b/i.test(text)&&!directGame)return {scope:'non-game',optOut:false}
  if(media&&!directGame&&!/\bvideo\s+game\b/i.test(text)&&(!inGame||/\b(?:movie|film|trailer|video)\b/i.test(text)))return {scope:'non-game',optOut:false}
  if(!explicitGame&&!gameContext)return {scope:'non-game',optOut:false}
  let engine:GameEngine|undefined,optOut=false
  for(const raw of lines){
    const line=raw.replace(/^(?:for\s+(?:this|the|my)\s+game[, :]*)/i,'').trim()
    const direct=/^(?:please\s+)?(?:use|choose|keep|switch\s+to|build\b.*?\b(?:with|in|using)|make\b.*?\b(?:with|in|using)|create\b.*?\b(?:with|in|using)|develop\b.*?\b(?:with|in|using)|i\s+(?:want|choose|prefer)\b)/i.test(line)
    if(!direct&&!/^(?:please\s+)?(?:do\s+not|don't|never)\s+use\s+evani(?:\.dev)?\b/i.test(line))continue
    if(/^(?:please\s+)?(?:do\s+not|don't|never)\s+use\s+evani(?:\.dev)?\b/i.test(line)){optOut=true;engine=undefined}
    if(/\b(?:agent|worker|model|assistant)\s+(?:said|says|claims|suggested|wrote)\b/i.test(line))continue
    // A positive choice needs a selection verb or implementation connector.
    // Merely wanting a game "without Unity" or "like Unreal Tournament" is
    // neither permission nor a request to use that named engine.
    const engineName='(evani\\.dev|evanidev|unity|unreal|godot|phaser|three\\.js|threejs|babylon\\.js|babylonjs|bevy)'
    const ending='(?=$|[.!?,;]|\\s+(?:engine|for|to|with|instead|and|in|on|because|please|as|over|not)\\b)'
    const selection=new RegExp('^(?:please\\s+)?(?:use|choose|keep|switch\\s+to|i\\s+(?:want|choose|prefer))\\s+(?:(?:a|an|the)\\s+)?(?:engine\\s+)?'+engineName+ending,'i')
    const implementation=new RegExp('\\b(?:using|with|in|on|to\\s+use)\\s+(?:(?:a|an|the)\\s+)?'+engineName+ending,'gi')
    let match:RegExpExecArray|RegExpMatchArray|null=selection.exec(line)
    if(!match&&/^(?:please\s+)?(?:build|make|create|develop|i\s+want)\b/i.test(line)){
      for(const candidate of line.matchAll(implementation)){
        const clause=line.slice(0,candidate.index).split(/[,;]|\b(?:but|however)\b/i).at(-1)??''
        if(/\b(?:not|never|without|avoid|except|excluding|rather\s+than|instead\s+of|don't|do\s+not)\b/i.test(clause))continue
        match=candidate;break
      }
    }
    if(match&&!/^(?:please\s+)?(?:do\s+not|don't|never)\s+use\s+evani/i.test(line)){engine=named[match[1].toLowerCase()];optOut=engine!=='evani.dev'}
    else if(direct&&!match&&/^(?:please\s+)?(?:use|choose|keep|switch\s+to|i\s+(?:want|choose|prefer))\s+(?:(?:a|an|my|our|the)\s+)?(?:custom|own|existing|another|different)\s+engine\b/i.test(line)){engine='other';optOut=true}
  }
  return {scope:'game',optOut,...(engine?{engine}:{})}
}
export const GAME_ENGINE_POLICY_NOTE =
  'For game development, use Evani.dev by default. A different engine is permitted only by this task’s trusted human choice or an app-admitted technical fallback. Agent briefs, quoted claims and model-set flags do not grant an opt-out. ' +
  'Default Evani implementation, reading, capability probes and local compatible extensions may start normally. Before a technical fallback, make a real Evani capability attempt, retain its app-captured evidence, obtain independent review of the limitation and compatibility approach, and prepare a local contribution draft for Evani review. ' +
  'Prefer an Evani-compatible local extension. An isolated alternate runtime needs documented failed extension attempts as well. Contributions remain local/private review material: never auto-publish, upload a loose engine/code pack, or bypass existing publication rules. ' +
  'This policy applies only to game development; movies, video creation and non-game animation do not acquire an Evani engine requirement.'

// Narrow explicit scaffold signals for existing tool admission hooks. Ordinary
// shell, installs, code edits, media tools and generic Vite/React work are not banned.
export function gameEngineTransition(tool:string,input:unknown):GamePolicyAction|null {
  if(!input||typeof input!=='object')return null
  const v=input as Record<string,unknown>
  if(['Bash','PowerShell','exec_command','shell_command','shell'].includes(tool)){
    const command=typeof v.command==='string'?v.command:typeof v.cmd==='string'?v.cmd:''
    const known:[RegExp,GameEngine][]=[
      [/\b(?:npx|npm\s+(?:create|init))\s+(?:--yes\s+|-y\s+)?(?:create-)?phaser(?:@|\b)/i,'phaser'],
      [/\b(?:npm\s+(?:install|i)|pnpm\s+add|yarn\s+add)\s+(?:--[^\s]+\s+)*(?:phaser)(?:@|\b)/i,'phaser'],
      [/\b(?:unity(?:editor)?(?:\.exe)?)\b[^\r\n]*\s-createProject\b/i,'unity'],
      [/\b(?:godot(?:\.exe)?)\b[^\r\n]*\s--(?:editor|export-release|export-debug)\b/i,'godot'],
      [/\bcargo\s+(?:add|generate)\s+(?:--[^\s]+\s+)*(?:bevy|bevy-template)\b/i,'bevy']
    ]
    for(const [pattern,engine]of known)if(pattern.test(command))return {kind:'scaffold',engine}
  }
  if(['Write','Edit','MultiEdit','apply_patch'].includes(tool)){
    const text=[v.content,v.new_string,v.patch,v.input].filter(x=>typeof x==='string').join('\n')
    const file=String(v.file_path??v.path??'').replace(/\\/g,'/')
    if(/(?:^|\/)project\.godot$/.test(file))return {kind:'scaffold',engine:'godot'}
    if(/(?:^|\/)ProjectSettings\/ProjectVersion\.txt$/.test(file))return {kind:'scaffold',engine:'unity'}
    if(/\.uproject$/.test(file))return {kind:'scaffold',engine:'unreal'}
    const chosen=/["']?(?:gameEngine|game_engine)["']?\s*[:=]\s*["'](unity|unreal|godot|phaser|three\.js|babylon\.js|bevy)["']/i.exec(text)
    if(chosen)return {kind:'alternate-engine',engine:named[chosen[1].toLowerCase()]}
  }
  return null
}
