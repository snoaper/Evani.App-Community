import type {AgentRun} from '../shared/types'
import type {PromptGroup} from '../shared/promptGroups'
import type {ThreadGroup} from '../shared/threadChain'
import type {TidyFacts} from './threadTidyCore'
import {awaitingCarryOn,isBeingResumed,resumeInFlight} from '../shared/workerEnd'
import {handingOver} from '../shared/workerSwitch'

// Archive of a whole prompt. Archiving hides and keeps all history (Restore brings it back); nothing
// is deleted. The owner's own click (the Threads tab's Archive on a prompt or one of its threads,
// `owner` below) is never refused. The orchestrator's request-row archive (threads_archive on a
// "request:<id>" row) keeps the checks below.
//
// Only work that is really live blocks it: a job paused and waiting for
// Resume, a handover the running orchestrator is carrying on, or a prompt the running
// orchestrator is still coordinating. A worker running now no longer blocks: the archive closes it (the helper wraps
// up, then the row archives by itself: closingArchiveCore.ts). Everything a thread that couldn't finish leaves behind
// does not: a failed worker Evani.App would pick back up later (its retry is stopped instead:
// shelveIds), a handover no fresh worker took, an open card of a worker that has ended, or a
// usage pause elsewhere in the project. So one failed child never blocks its parent or its
// siblings. Validates the whole prompt before changing any child. Nothing is deleted; a running worker is only stopped
// if it hasn't wrapped up in time (closingArchiveCore.ts).

const STOP_FIRST='Stop it first (its Stop button), then archive.'

// A try sent to the orchestrator only blocks while it may really be starting its worker
// (resumeInFlight: sent in the last few minutes, and no newer worker of the same thread or request
// started since). A leftover "resuming" mark, a try that failed or one a newer job took over does not.
const RESTARTING=(task:string)=>`“${task}” is starting up again right now. Press its Stop button first, then archive it.`

// Why this one thread can't be archived right now, or null. `others`: every run of its request (the
// prompt's threads), to tell a try a newer worker took over.
export function userArchiveBlock(thread:ThreadGroup<AgentRun>,facts:TidyFacts,others:readonly AgentRun[]=thread.segments):string|null{
  for(const r of thread.segments){
    // A worker still running is no block: the archive closes it (closingArchiveCore.ts: told to wrap up, archived by
    // itself once it stops, stopped after 30 seconds). Only one paused and waiting for Resume still is.
    if(facts.liveTasks.has(r.id))continue
    if(!r.endedAt){
      if(r.paused||facts.held.has(r.id))return `“${r.task}” is paused and waits for Resume. ${STOP_FIRST}`
      continue
    }
    // Held for a pause or resume of its own (not a failed run Evani.App would retry later).
    if(facts.held.has(r.id)&&!isBeingResumed(r)&&!awaitingCarryOn(r))return `“${r.task}” is being paused or resumed. Try again once that has finished.`
    // A try was just sent to the running orchestrator: its worker may be starting now.
    if(facts.connected&&resumeInFlight(r,facts.now,newestStart(others,r.id)))return RESTARTING(r.task)
  }
  if(facts.connected&&handingOver(thread.head,facts.now))return `“${thread.head.task}” is handing over to a fresh worker. Try again in a minute.`
  return null
}

const newestStart=(runs:readonly AgentRun[],but:string):number=>runs.reduce((m,x)=>x.id!==but&&x.startedAt>m?x.startedAt:m,0)

// `owner`: the owner's own click (threads:archivePrompt). Absolute (src/shared/ownerArchive.ts):
// never refused. A worker still running is closed first (threadTidy.ts setPromptArchived: it wraps up, then the
// row archives); a paused job stays paused; a failed run's pick-up is stopped (shelveIds). Nothing is deleted.
export function promptArchiveIds(group:PromptGroup,facts:TidyFacts,owner=false):string[]{
  if(owner)return group.threads.flatMap(t=>t.segments.map(r=>r.id))
  const submission=group.submission
  // Only a running orchestrator can still be coordinating it; otherwise that state is left over.
  if(facts.connected&&submission&&['queued','running','replacing'].includes(submission.state)&&!submission.replyFinished)throw Error('This prompt is still coordinating work. Stop it first (Stop in the chat), then archive.')
  const known=new Set(group.threads.flatMap(t=>t.segments.map(r=>r.id)))
  // A worker the prompt started that has no thread here yet: only a live one blocks.
  if((submission?.workerIds??[]).some(id=>!known.has(id)&&facts.liveTasks.has(id)))throw Error(`A worker of this prompt is still running. ${STOP_FIRST}`)
  const all=group.threads.flatMap(t=>t.segments)
  for(const thread of group.threads){const why=userArchiveBlock(thread,facts,all);if(why)throw Error(why)}
  return group.threads.flatMap(t=>t.segments.map(r=>r.id))
}

// Of the runs being archived: the failed ones Evani.App would still pick back up by itself, and
// handovers still waiting for a fresh worker. Archiving stops that (they wait under
// "Couldn't finish" with Try again if restored), so nothing restarts work the user put away.
export function shelveIds(group:PromptGroup):string[]{
  return group.threads.flatMap(t=>t.segments.filter(r=>isBeingResumed(r)||awaitingCarryOn(r)).map(r=>r.id))
}
