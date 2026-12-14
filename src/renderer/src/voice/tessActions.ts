// What EVANI AI's actions do in the window. The agent (src/main/tess.ts) only
// picks actions from the allowlist in src/shared/tessTools.ts; VoiceLayer
// gates them (run now / a few seconds to cancel / "Shall I ...?") and then
// calls runTessAction, which uses the same calls and events as the buttons.

import type { AppState, ImageAttachment, Project, SendMode } from '../../../shared/types'
import type { NextStep } from '../../../shared/types'
import type { TessAction, TessCommandView, TessUiState } from '../../../shared/tessTools'
import { tabLabel } from '../../../shared/tessTools'
import { commandSummary } from '../../../shared/tessCommand'
import { api } from '../util'
import { openChat } from '../chatStore'
import { engineerPrompt } from '../promptEngineerStore'
import { closeTranscriptViewer, getTranscriptTarget, openTranscript } from '../transcriptStore'
import { closeSchedules, isSchedulesOpen, openSchedules } from '../scheduleStore'
import { closeShareToX, isShareOpen, openShareToX } from '../shareStore'
import { getStudioUi, runStudioCommand, type StudioCommand } from '../appStudioStore'
import { nextStepMessage } from '../../../shared/nextStepNote'

export interface TessActionContext {
  state: () => AppState
  onStateChange: (state: AppState) => void
  busyMode: SendMode
  pauseListening: () => void
  setSpeak: (on: boolean) => Promise<void>
  // From EVANI AI's own view: work she sends to a project goes there without leaving her view.
  stay?: boolean
  // Pictures you added on the voice card: they go with send_task, queue_message and steer_thread.
  images?: ImageAttachment[]
}

// What happened, for the history.
export interface TessActionResult {
  message: string
  action: 'navigated' | 'done' | 'sent' | 'queued' | 'brief' | 'failed'
  command?: TessCommandView // a command that ran: its card shows the full output
}

// Settings is opened and closed by App, which listens for these.
export const OPEN_SETTINGS_EVENT = 'vibedeck:open-settings'
export const CLOSE_SETTINGS_EVENT = 'vibedeck:close-settings'
// Showing a project leaves EVANI AI's own view (tessStore.ts listens).
export const LEAVE_TESS_EVENT = 'vibedeck:leave-tess'

// The window, for the agent's summary of it.
export function tessUiState(state: AppState, listening: TessUiState['listening'], speak: boolean): TessUiState {
  const settingsOpen = !!document.querySelector('[data-dialog="settings"]')
  const panels = [settingsOpen && 'settings', isSchedulesOpen() && 'schedules', getTranscriptTarget() && 'transcript viewer', isShareOpen() && 'Share to X'].filter(
    (p): p is string => !!p
  )
  // App Studio, when it's in the selected project (what it shows, for design edits by voice).
  const studio = getStudioUi()
  // EVANI AI's own view is showing: no project is open on screen.
  if (document.querySelector('.tess-view')) return { selectedProjectId: null, tab: null, panels, listening, speak }
  return {
    selectedProjectId: state.selectedProjectId,
    tab: localStorage.getItem('projectTab'),
    panels,
    listening,
    speak,
    ...(studio.projectId && studio.projectId === state.selectedProjectId ? { studio } : {})
  }
}

const stepMessage = (step: NextStep) => nextStepMessage(step)

export async function runTessAction(a: TessAction, ctx: TessActionContext): Promise<TessActionResult> {
  const args = a.args as Record<string, any>
  const projectId = a.projectId
  const project = (): Project => {
    const p = ctx.state().projects.find((x) => x.id === projectId)
    if (!p) throw new Error('That project is gone.')
    return p
  }
  const name = a.projectName ?? 'the project'
  // Showing a project (or something in it) leaves EVANI AI's own view.
  const select = async (tab?: string) => {
    if (typeof document !== 'undefined' && document.querySelector('.tess-view')) window.dispatchEvent(new CustomEvent(LEAVE_TESS_EVENT))
    if (!projectId || projectId === ctx.state().selectedProjectId) return
    if (tab) localStorage.setItem('projectTab', tab) // the new project's panel opens on it
    ctx.onStateChange(await api.selectProject(projectId))
  }
  const later = (fn: () => void, ms = 60) => setTimeout(fn, ms)
  const nav = (message: string): TessActionResult => ({ message, action: 'navigated' })
  // App Studio: show its tab (in the action's project), then hand the command to the studio.
  const studio = async (command: StudioCommand): Promise<string> => {
    await select('studio')
    const target = projectId ?? ctx.state().selectedProjectId
    if (!target) throw new Error('No project is open.')
    later(() => window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { projectId: target, tab: 'studio' } })))
    return runStudioCommand(target, command)
  }
  const done = (message: string): TessActionResult => ({ message, action: 'done' })

  switch (a.tool) {
    case 'select_project':
      await select()
      return nav(`Opened ${name}.`)
    case 'open_tab': {
      await select(args.tab)
      const target = projectId ?? ctx.state().selectedProjectId
      later(() => window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { projectId: target, tab: args.tab } })))
      return nav(`Opened ${tabLabel(args.tab)}${a.projectName ? ` in ${a.projectName}` : ''}.`)
    }
    case 'open_settings':
      window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT, { detail: { tab: args.tab ?? 'general' } }))
      return nav('Opened Settings.')
    case 'close_panels': {
      const which = args.which ?? 'all'
      if (which === 'all' || which === 'settings') window.dispatchEvent(new CustomEvent(CLOSE_SETTINGS_EVENT))
      if (which === 'all' || which === 'schedules') closeSchedules()
      if (which === 'all' || which === 'transcript') closeTranscriptViewer()
      if (which === 'all' || which === 'share') closeShareToX()
      return nav('Closed.')
    }
    case 'open_transcript':
      openTranscript(project(), args.thread ? { agentId: args.thread } : {})
      return nav(args.thread ? 'Opened the thread’s transcript.' : `Opened ${name}’s transcript.`)
    case 'open_schedules':
      openSchedules(projectId ?? null)
      return nav('Opened Schedules.')
    case 'open_share_to_x':
      openShareToX(projectId ? { projectId } : {})
      return nav('Opened Share to X.')
    case 'show_thread':
      await select('threads')
      later(() => window.dispatchEvent(new CustomEvent('vibedeck:show-thread', { detail: { projectId, agentId: args.thread } })), 120)
      return nav('Showing the thread.')
    case 'scroll_chat_to_bottom': {
      const el = document.querySelector<HTMLElement>('.chat-scroll')
      if (el) el.scrollTop = el.scrollHeight
      return nav('Scrolled to the bottom.')
    }
    case 'pause_listening':
      ctx.pauseListening()
      return done('Paused. Click the microphone to listen again.')
    case 'set_spoken_replies':
      await ctx.setSpeak(!!args.on)
      return done(args.on ? 'Spoken replies are on.' : 'Muted. Replies show on screen.')

    case 'send_task':
    case 'send_next_step': {
      let text = String(args.task ?? '')
      if (a.tool === 'send_next_step') {
        const step = (await api.getNextSteps(projectId!)).steps.find((s) => s.id === args.step)
        if (!step) throw new Error('That next step is gone.')
        text = stepMessage(step)
      }
      if (!ctx.stay) await select()
      await openChat(projectId!)
      // Like typing it into that project's chat: the prompt engineer may turn
      // it into a brief to confirm; otherwise it's sent (or queued if Claude is busy).
      const outcome = await engineerPrompt(projectId!, text, 'voice', a.tool === 'send_task' ? (ctx.images ?? []) : [], (args.mode as SendMode) ?? ctx.busyMode)
      // Sent or queued: out of the Next steps list (main also spots the message itself).
      // A brief to confirm isn't sent yet: the step leaves the list once you send it.
      if (a.tool === 'send_next_step' && outcome.action !== 'card') await api.markNextStepSent(projectId!, args.step).catch(() => {})
      if (outcome.action === 'card') return { message: ctx.stay ? `I've drafted a brief for ${name}: open ${name} to check it.` : `I've drafted a brief for ${name}. Check it on screen.`, action: 'brief' }
      const queued = outcome.queue.chat.some((m) => m.text === text)
      return { message: queued ? `Queued for ${name}.` : `Sent to ${name}.`, action: queued ? 'queued' : 'sent' }
    }
    case 'queue_message':
      await openChat(projectId!)
      // The owner's own spoken words, passed on by Tess: they carry the owner's last word (src/shared/ownerWord.ts).
      await api.sendChat(projectId!, String(args.text), ctx.images ?? [], 'queue', true)
      return { message: `Queued for ${name}.`, action: 'queued' }
    case 'steer_thread':
      await api.sendToThread(projectId!, String(args.thread), String(args.text), 'steer', ctx.images ?? [], true)
      return { message: `Sent to the thread in ${name}.`, action: 'sent' }
    case 'set_next_step_status':
      await api.setNextStepStatus(projectId!, String(args.step), args.status)
      return done(args.status === 'open' ? 'Reopened that next step.' : `Marked that next step ${args.status}.`)
    case 'review_asset':
      await api.viewerReview(projectId!, { key: String(args.asset), status: args.verdict, ...(args.comment ? { comment: String(args.comment) } : {}) })
      return done(args.verdict === 'approved' ? 'Approved.' : args.verdict === 'rejected' ? 'Rejected.' : 'Asked for changes.')
    case 'review_assets_bulk': {
      const keys: string[] = Array.isArray(args.assets) ? args.assets.map(String) : []
      for (const key of keys) await api.viewerReview(projectId!, { key, status: args.verdict })
      return done(`${args.verdict === 'approved' ? 'Approved' : 'Rejected'} ${keys.length} asset${keys.length === 1 ? '' : 's'}.`)
    }
    case 'mark_thread':
      await api.markThread(projectId!, String(args.thread), args.mark === 'clear' ? null : args.mark)
      return done(args.mark === 'clear' ? 'Cleared the mark.' : `Marked it ${args.mark}.`)
    case 'set_chrome':
      ctx.onStateChange(await api.setProjectChrome(projectId!, !!args.on))
      return done(`Chrome is ${args.on ? 'on' : 'off'} for ${name}. It applies when its chat next starts.`)
    // Her own schedules (saved in main, shown in Schedules).
    case 'create_schedule':
      await api.tessCreateSchedule(projectId!, args)
      return done(`Scheduled for ${name}${args.when ? `: ${String(args.when).charAt(0).toLowerCase()}${String(args.when).slice(1)}` : ''}. It's in Schedules.`)
    case 'change_schedule':
      await api.tessChangeSchedule(String(args.schedule), args)
      return done('Changed the schedule.')
    case 'pause_schedule':
      await api.setScheduleEnabled(String(args.schedule), !args.paused)
      return done(args.paused ? 'The schedule is off.' : 'The schedule is back on.')
    case 'delete_schedule':
      await api.deleteSchedule(String(args.schedule))
      return done('Deleted the schedule.')

    // The user's answer to a waiting question (checked by the agent: it's waiting, in this project).
    case 'answer_question': {
      const option = typeof args.option === 'number' ? args.option : undefined
      await api.askAnswer(String(args.id), option !== undefined ? { option } : { text: String(args.text ?? '') })
      return done(`Answered ${name}’s question${args.optionLabel ? `: ${args.optionLabel}` : ''}.`)
    }
    case 'set_permission_mode':
      // Only the four Claude Code modes: CEO mode (OWN-13) is switched on by the owner's own pick in the chat's menu.
      if (!['default', 'acceptEdits', 'plan', 'bypassPermissions'].includes(String(args.mode))) return done('CEO mode is switched on only from the chat’s permission menu.')
      await api.setPermissionMode(projectId!, args.mode)
      return done(`${name}’s orchestrator is now on ${args.mode === 'bypassPermissions' ? 'bypass permissions' : args.mode === 'acceptEdits' ? 'accept edits' : args.mode === 'plan' ? 'plan mode' : 'ask permissions'}.`)

    case 'restart_and_update':
      // The safe pause unless you asked to wait (like the card and the Restart & update window).
      await api.beginUpdate(args.when === 'idle' ? 'idle' : 'now', true, 'voice')
      return done(args.when === 'idle' ? 'Evani.App will restart and update once the running work has finished.' : 'Pausing the work and restarting.')
    case 'pause_and_quit':
      await api.beginQuit(true)
      return done('Pausing the work, then closing Evani.App. It carries on next time it starts.')
    case 'run_schedule_now':
      await api.runScheduleNow(String(args.schedule))
      return done('The schedule is running now.')
    case 'switch_account':
      ctx.onStateChange(await api.setProjectAccount(projectId!, String(args.account), args.mode === 'handoff' ? 'handoff' : 'move'))
      return done(`${name} moved to the other account.`)
    case 'compact_conversation':
      await api.compactChat(projectId!, String(args.focus ?? ''))
      return done(`Compacting ${name}'s conversation.`)
    // You said yes to "Shall I start burn mode…?": it starts, and the Next steps tab shows it.
    case 'burn_next_steps': {
      const view = await api.startBurn(projectId!, args.account ? String(args.account) : undefined)
      // Moved to the account you named: its chat reloads from there.
      if (view.movedFrom) {
        window.dispatchEvent(new Event('vibedeck:reload-state'))
        await openChat(projectId!).catch(() => {})
      }
      await select('next')
      later(() => window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { projectId, tab: 'next' } })))
      const total = view.steps.length + view.remaining
      return done(`Burn mode is on in ${name}${view.accountName ? ` on ${view.accountName}` : ''}: ${total} step${total === 1 ? '' : 's'} to work through. Nothing will be committed.`)
    }
    // "Stop burning": that project's run, or the one project that's burning if it isn't.
    case 'stop_burn': {
      const burning = (await api.burnList()).filter((v) => v.phase !== 'ended')
      const target = burning.find((v) => v.projectId === projectId) ?? (burning.length === 1 ? burning[0] : undefined)
      if (!target) return done(burning.length ? `Burn mode isn't running in ${name}.` : "Burn mode isn't running.")
      const now = !!args.now
      await api.stopBurn(target.projectId, now ? 'now' : 'after-step')
      return done(now ? `Stopped burn mode in ${target.projectName}.` : `Burn mode in ${target.projectName} stops once the current step finishes.`)
    }

    // Pause / Resume / Stop a project's work (the open one if none was named).
    case 'pause_work':
    case 'resume_work':
    case 'stop_work': {
      const target = projectId ?? ctx.state().selectedProjectId
      const label = a.projectName ?? ctx.state().projects.find((p) => p.id === target)?.name ?? 'the project'
      if (!target) throw new Error('No project is open.')
      if (a.tool === 'pause_work') {
        // It reaches a safe point in its own time; the chat shows "Paused" with Resume.
        void api.pauseWork(target).catch((e) => console.warn(`Pause failed: ${(e as Error).message}`))
        return done(`Pausing the work in ${label}. Nothing is lost; say “resume” to carry on.`)
      }
      if (a.tool === 'resume_work') {
        await api.resumeWork(target)
        return done(`Carrying on with the work in ${label}.`)
      }
      // The question about removing what it did shows on screen (StopWorkDialog).
      await api.stopWork(target)
      return done(`Stopped the work in ${label}. Evani.App is asking on screen whether to remove what it did.`)
    }

    // One job (thread) only: the orchestrator and the other jobs carry on. EVANI AI
    // already checked which job (tessAgent.ts), so its name is said back.
    case 'pause_job':
    case 'resume_job': {
      const target = projectId ?? ctx.state().selectedProjectId
      if (!target) throw new Error('No project is open.')
      const job = String(args.job)
      const label = `the ${args.jobName ?? 'job'} job`
      if (a.tool === 'pause_job') {
        // It reaches a safe point in its own time; Threads shows "Paused" with Resume.
        void api.pauseJob(target, job).catch((e) => console.warn(`Pause failed: ${(e as Error).message}`))
        return done(`Pausing ${label} in ${name}. The rest carries on, and nothing is lost; say “resume” to carry it on.`)
      }
      await api.resumeJob(target, job)
      return done(`Carrying on with ${label} in ${name}.`)
    }

    // Stop one job for good; the question about removing what it did shows on screen.
    case 'stop_job': {
      const target = projectId ?? ctx.state().selectedProjectId
      if (!target) throw new Error('No project is open.')
      // The question about removing what it did arrives by itself (workStore.ts listens).
      await api.stopJob(target, String(args.job))
      return done(`Stopped the ${args.jobName ?? 'job'} job in ${name}. Evani.App is asking on screen whether to remove what it did.`)
    }

    case 'open_app_studio': {
      await select('studio')
      const target = projectId ?? ctx.state().selectedProjectId
      later(() => window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { projectId: target, tab: 'studio' } })))
      return nav(`Opened App Studio${a.projectName ? ` in ${a.projectName}` : ''}.`)
    }
    case 'open_design':
      return nav(await studio({ kind: 'open-design', design: String(args.design) }))
    case 'open_app_review':
      return nav(await studio({ kind: 'open-review', ...(args.app ? { app: String(args.app) } : {}) }))
    case 'switch_device':
      return nav(await studio({ kind: 'device', device: String(args.device) }))
    case 'rotate_device':
      return nav(await studio({ kind: 'rotate', orientation: args.orientation ?? 'toggle' }))
    case 'apply_design_edit':
      return { message: await studio({ kind: 'edit', text: String(args.text) }), action: 'sent' }
    case 'undo_design_edit':
      return done(await studio({ kind: 'undo' }))
    case 'redo_design_edit':
      return done(await studio({ kind: 'redo' }))
    // The user said yes to the plan EVANI AI spelled out: the build starts (if the plan is still the same).
    case 'ship_app':
      return done(await studio({ kind: 'ship', ...(args.build ? { build: String(args.build) } : {}) }))
    // Only shows the upload confirmation: it still needs the user's click.
    case 'prepare_play_upload':
      return done(await studio({ kind: 'publish', track: args.track === 'production' ? 'production' : 'internal' }))

    // A command: one that only looks has already run (the agent ran it); any other
    // runs now that you said Run. The main process holds the command; this sends its token.
    case 'run_command': {
      const view = a.command
      if (!view) throw new Error('That command is gone. Ask EVANI AI again.')
      const result = view.result ?? (await api.voiceCommandRun(view.token ?? ''))
      const ok = !result.error && !result.timedOut && result.exitCode === 0
      return { message: result.summary || commandSummary(result), action: ok || result.stopped ? 'done' : 'failed', command: { ...view, result } }
    }
  }
  throw new Error(`EVANI AI can't do “${a.tool}”.`)
}
