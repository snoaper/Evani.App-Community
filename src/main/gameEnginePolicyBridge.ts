import type { SubmittedRequest } from '../shared/submittedRequest'
let lookup:((projectId:string,job:string|undefined,submissionId?:string)=>SubmittedRequest|undefined)|undefined
// Only the app's saved user-submission controller installs this callback.
export function bindGamePolicyRequests(value:NonNullable<typeof lookup>):void {lookup=value}
export function gamePolicyRequest(projectId:string,job:string|undefined,submissionId?:string):SubmittedRequest|undefined{return lookup?.(projectId,job,submissionId)}
