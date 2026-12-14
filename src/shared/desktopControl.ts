// Desktop control as the window shows it (src/main/desktopControl.ts sends
// it): the "Claude is using <app>" bar, the approval cards, and Settings ›
// Computer & browser › Desktop apps.

export interface DesktopApprovalRequest {
  id: string
  kind: 'app' | 'open' | 'foreground' | 'pointer'
  windowId?: number
  projectId: string
  projectName: string
  app: string
  publisher?: string
  exe?: string
  viewOnly?: boolean // a browser or money app: Claude may look, never click or type
  canRemember?: boolean // false: "Always" isn't offered (Remember is off, or the PC's policy forbids it)
  agentId?: string // the orchestrator or the helper asking (its card goes to that job's chat and the paired phone)
  ownerAsked?: boolean // the owner's own message asked for this: the card never recommends Don't allow
  at: number
}

export interface DesktopStatus {
  installed: boolean
  enabled: boolean
  active: { projectId: string; projectName: string; agentId: string; app: string; since: number; viewOnly?: boolean } | null
  paused: string | null
  stoppedProjects: string[]
  requests: DesktopApprovalRequest[]
}

export interface DesktopApprovalEntry {
  key: string
  label: string
  publisher: string
  product: string
  exe: string
  at: number
  viewOnly?: boolean
}

export interface DesktopView extends DesktopStatus {
  supported: boolean
  setup: { stage: 'idle' | 'downloading' | 'checking' | 'installing' | 'ready' | 'failed'; text: string; percent?: number; running: boolean }
  approvals: DesktopApprovalEntry[]
  remember: boolean // "Always" can be saved and is used
  rememberLocked: boolean // the PC's administrator turned saving off
  hotkey: string
  logFolder: string
}

export type DesktopChoice = 'session' | 'always' | 'deny'

// The same card as a "needs you" card in the chat and on the paired phone (source 'desktop'; the owner, 2026-12-08: his
// keyboard and mouse were dead and the card never reached his phone): the bar's own three buttons, in its order.
export const DESKTOP_CHOICE_LABEL: Record<DesktopChoice, string> = { session: 'This time', always: 'Always', deny: 'Don’t allow' }
export function desktopCardChoices(r: DesktopApprovalRequest): DesktopChoice[] {
  return requestWords(r).always ? ['session', 'always', 'deny'] : ['session', 'deny']
}
/** The choice at `index` among the card's options (its labels), or 'deny' for anything else. */
export function desktopChoiceAt(options: readonly string[] | undefined, index: number | null | undefined): DesktopChoice {
  const label = typeof index === 'number' && index >= 0 ? options?.[index] : undefined
  const hit = (Object.keys(DESKTOP_CHOICE_LABEL) as DesktopChoice[]).find((c) => DESKTOP_CHOICE_LABEL[c] === label)
  return hit ?? 'deny'
}

// The card's words.
export function requestWords(r: DesktopApprovalRequest): { title: string; body: string; always: boolean } {
  const by = r.publisher && r.publisher !== 'Unknown publisher' ? ` (${r.publisher})` : ''
  const remember = r.canRemember !== false
  if(r.kind==='pointer')return {
    title:`Allow one mouse drag in ${r.app}?`,
    // No window number on the face: the activity log keeps it.
    body:`${r.projectName} requests one mouse drag in the ${r.app} window it is working in. Your real cursor will move and the left mouse button will be pressed, moved and released for at most 1.5 seconds. Mouse or keyboard input, Escape, or Stop cancels the gesture and releases the button. This permission applies only to this gesture in this window; it is separate from keyboard permission.`,
    always:false
  }
  if (r.viewOnly && r.kind !== 'foreground')
    return {
      title: r.kind === 'open' ? `Let Claude open ${r.app} to look at it?` : `Let Claude look at ${r.app}${by}?`,
      body: `${r.projectName} wants to read what's on screen in ${r.app}. The agent can only look here: it can't click or type in browsers or money apps.`,
      always: remember
    }
  if (r.kind === 'foreground')
    return {
      title: `Let ${r.app} come to the front for a moment?`,
      body: `${r.app} won't take Claude's typing in the background. It will be brought forward briefly for keyboard steps only; your pointer never moves. If you move the mouse or switch windows meanwhile, Claude pauses.`,
      always: false
    }
  if (r.kind === 'open') return { title: `Let Claude open ${r.app}?`, body: `${r.projectName} wants to open ${r.app} and use it in the background. Your mouse and keyboard stay yours.`, always: remember }
  return { title: `Let Claude use ${r.app}${by}?`, body: `${r.projectName} wants to click and type in ${r.app} in the background. Your mouse and keyboard stay yours.`, always: remember }
}
