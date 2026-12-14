// Which AI accounts this person has, and what that means for the words Evani.App shows them:
// the sidebar's "Claude ready" line (renderer ClaudeStatus.tsx), the chat header's badge and
// banner, the setup tour's "is your AI ready" step (shared/tours.ts tourFor) and the first-time
// setup's AI step (components/FirstRun.tsx). Pure: tests/aiReady.test.mjs.
//
// Supported chat engines (shared/projectAccounts.ts):
//   Claude    the chat (the orchestrator, which plans the work and starts agents) and the agents.
//   ChatGPT   chat and agents through Codex; an OpenAI API key alone cannot run Codex agents.
//   Your own  a project whose chat runs on a model provider of your own (Project.chatProvider,
//             main/modelProviders.ts) needs no Claude account at all: its line names that model.
// The words for someone with Claude stay exactly as they were.

import type { ClaudeReadiness } from './types'
import { openAiUnusable } from './projectAccounts'

//   claude       Claude signed in (or still being checked), no usable ChatGPT
//   both         Claude, and a ChatGPT sign-in that can run agents
//   openai-only  no Claude sign-in, but an OpenAI account is connected
//   none         neither
export type AiMix = 'claude' | 'both' | 'openai-only' | 'none'

export interface AiSetup {
  mix: AiMix
  // openai-only: the OpenAI account is an API key, which can't run agents even with Claude.
  openAiKeyOnly?: boolean
  // The selected project's chat runs on a model provider of your own: its name. That project
  // doesn't need Claude, so it is never told it does, and its line names the model, not Claude.
  ownChat?: string
  ownEngine?: 'openai'
}

type ClaudeLike = { status: string }
type OpenAiLike = { provider?: string; method: string; status: string; state?: string; models?: { id: string; name: string }[] }

// Claude: 'yes' signed in; 'maybe' not known yet (the list hasn't loaded, a check or a sign-in is
// running), which keeps the Claude words; 'no' not signed in (or Claude Code isn't there).
export function claudeSignIn(claude: readonly ClaudeLike[], chatReady = false): 'yes' | 'maybe' | 'no' {
  if (chatReady || claude.some((a) => a.status === 'signed-in')) return 'yes'
  if (!claude.length || claude.some((a) => a.status === 'checking' || a.status === 'signing-in')) return 'maybe'
  return 'no'
}

// OpenAI: 'agents' a ChatGPT sign-in that can run agents; 'key' connected, but only with an
// API key (or one that offers no Codex models); 'none'.
export function openAiSignIn(openai: readonly OpenAiLike[]): 'agents' | 'key' | 'none' {
  const live = openai.filter((a) => (a.provider ?? 'openai') === 'openai' && (a.status === 'connected' || (a.status === 'checking' && a.state === 'connected')))
  if (live.some((a) => !openAiUnusable(a as Parameters<typeof openAiUnusable>[0]))) return 'agents'
  return live.length ? 'key' : 'none'
}

export function aiSetupOf(claude: readonly ClaudeLike[], openai: readonly OpenAiLike[], chatReady = false, ownChat?: string): AiSetup {
  const c = claudeSignIn(claude, chatReady && !ownChat)
  const o = openAiSignIn(openai)
  const own = ownChat ? { ownChat } : {}
  if (c !== 'no') return { mix: o === 'agents' ? 'both' : 'claude', ...own }
  if (o === 'none') return { mix: 'none', ...own }
  return { mix: 'openai-only', ...(o === 'key' ? { openAiKeyOnly: true } : {}), ...own }
}

// ---- The sidebar line and the chat header ----

export type ReadyTone = '' | 'live' | 'starting' | 'bad'

export interface ReadyLine {
  text: string
  tone: ReadyTone
  title: string // the tooltip: the reason in full
  // What its button does: start the chat again, or open the Connect panel (Claude Code installed
  // when missing, then Claude's own sign-in: FirstRunReminder.tsx ConnectAiDialog).
  action: 'retry' | 'connect' | 'choose-account' | null
  actionLabel?: string
}

export const OPENAI_ONLY_REASON =
  'Your ChatGPT account is connected. Choose it in the chat header’s account menu to run this project’s chat and agents through Codex. You can also connect Claude if you want this project to use Claude.'
export const OPENAI_KEY_ONLY_REASON =
  'Your OpenAI key is connected for direct model calls. Codex chat and agents need a ChatGPT sign-in, not a key. Connect Claude or sign in with ChatGPT to run this project.'

export const openAiOnlyReason = (ai: AiSetup): string => (ai.openAiKeyOnly ? OPENAI_KEY_ONLY_REASON : OPENAI_ONLY_REASON)

// An unstarted project still configured on Claude needs either its Claude login
// or an explicit choice of the connected Codex account. Never for an active own chat.
export function needsClaude(ai: AiSetup, readiness: ClaudeReadiness | undefined, connected: boolean): boolean {
  if (ai.mix !== 'openai-only' || ai.ownChat) return false
  if (readiness?.state === 'ready' || readiness?.state === 'starting') return false
  return readiness?.state === 'error' || !connected
}

// The sidebar's line for the selected project. Neutral ("Chat ready"): the chat names its model only
// when it is a model of your own; sign-in problems still say Claude, because that is the account.
export function readyLine(projectName: string, readiness: ClaudeReadiness | undefined, connected: boolean, ai: AiSetup): ReadyLine {
  if (needsClaude(ai, readiness, connected)) {
    if (!ai.openAiKeyOnly) return { text: 'Choose a chat account', tone: '', title: openAiOnlyReason(ai), action: 'choose-account', actionLabel: 'Choose account' }
    return { text: 'Chat needs a Claude account', tone: 'bad', title: openAiOnlyReason(ai), action: 'connect', actionLabel: 'Connect Claude' }
  }
  const failed = readiness?.state === 'error'
  const who = ai.ownChat ?? 'The chat'
  const short = ai.ownChat ?? 'Chat'
  const text = failed
    ? readiness.signedOut && !ai.ownChat
      ? 'Claude not signed in'
      : `${who} couldn’t start`
    : readiness?.state === 'starting' && readiness.retry
      ? `Retrying ${ai.ownChat ?? 'chat'} (try ${readiness.retry.phase === 'trying' ? Math.max(1, readiness.retry.count) : readiness.retry.count + 1})…`
      : readiness?.state === 'starting'
      ? `Starting ${ai.ownChat ?? 'chat'}…`
      : connected
        ? `${short} ready · ${projectName}`
        : `${short} not started · ${projectName}`
  const tone: ReadyTone = failed ? 'bad' : readiness?.state === 'starting' ? 'starting' : connected ? 'live' : ''
  return { text, tone, title: failed ? (readiness.reason ?? text) : text, action: failed ? 'retry' : null, ...(failed ? { actionLabel: 'Try again' } : {}) }
}

// The chat header's badge: Working / Ready / Starting… / Not signed in / Needs Claude / Stopped.
export function chatBadge(busy: boolean, readiness: ClaudeReadiness | undefined, connected: boolean, ai: AiSetup): { text: string; tone: ReadyTone; title: string } {
  const who = ai.ownChat ?? 'The chat'
  if (busy) return { text: 'Working', tone: 'live', title: `${who} is working on a reply` }
  if (needsClaude(ai, readiness, connected)) return { text: ai.openAiKeyOnly ? 'Needs Claude' : 'Choose account', tone: ai.openAiKeyOnly ? 'bad' : '', title: openAiOnlyReason(ai) }
  const r = readiness
  // The engine didn't answer and Evani.App tries again by itself (REPO-46): the line under the header has the count and Stop.
  if (r?.state === 'starting' && r.retry) return { text: 'Retrying…', tone: 'starting', title: 'The chat didn’t answer, so Evani.App is trying again by itself; anything you send now waits and goes once it answers' }
  if (r?.state === 'starting') return { text: 'Starting…', tone: 'starting', title: ai.ownChat ? `The chat on ${who} is starting; anything you send now is queued and sent once it’s ready` : 'The chat is starting; anything you send now is queued and sent once it’s ready' }
  if (r?.state === 'error') return { text: r.signedOut && !ai.ownChat ? 'Not signed in' : 'Couldn’t start', tone: 'bad', title: r.reason ?? '' }
  if (connected) return { text: 'Ready', tone: 'live', title: `${who} is ready for your message` }
  return { text: 'Stopped', tone: '', title: 'The orchestrator isn’t running' }
}

// The banner under the chat header when it can't start: the reason, in words that fit this person.
export function bannerReason(readiness: ClaudeReadiness | undefined, connected: boolean, ai: AiSetup): string | null {
  if (readiness?.state !== 'error') return null
  if (needsClaude(ai, readiness, connected)) return openAiOnlyReason(ai)
  return readiness.reason || null
}

// ---- The setup tour's step about the AI account (shared/tours.ts) ----

export interface AiStepText {
  title: string
  body: string
}

// Main: pointing at the sidebar line (a project is open). Fallback: no project open yet.
export function aiTourStep(ai: AiSetup): { main: AiStepText; fallback: AiStepText } {
  if (ai.ownChat) {
    if (ai.ownEngine === 'openai') {
      const body = `This project’s chat and agents run on ${ai.ownChat} through Codex with your ChatGPT sign-in. This line says Ready once it is running; if it could not start, press Try again.`
      return { main: { title: `Your chat runs on ${ai.ownChat}`, body }, fallback: { title: `Your chat runs on ${ai.ownChat}`, body } }
    }
    // The open project runs on a model of your own: true whatever accounts there are.
    const body = `This project’s chat and its agents run on ${ai.ownChat}, a model of your own, so it doesn’t need a Claude account. This line says Ready once it is running; if it says it couldn’t start, press Try again.`
    return {
      main: { title: `Your chat runs on ${ai.ownChat}`, body },
      fallback: { title: `Your chat runs on ${ai.ownChat}`, body }
    }
  }
  if (ai.mix === 'openai-only') {
    if (!ai.openAiKeyOnly) {
      const body = 'Your ChatGPT account is connected. Open a project and choose that account in the chat header to run chat and agents through Codex. This line says Ready once its chat starts.'
      return { main: { title: 'Choose your project’s account', body }, fallback: { title: 'Choose your project’s account', body } }
    }
    const body = 'Your OpenAI API key supports direct model calls. Codex chat and agents need a ChatGPT sign-in, not a key. Connect Claude or sign in with ChatGPT, then choose the account in your project’s chat header.'
    return {
      main: {
        title: 'Connect a chat account',
        body
      },
      fallback: {
        title: 'Connect a chat account',
        body
      }
    }
  }
  if (ai.mix === 'none') {
    const body = 'Connect Claude or sign in with ChatGPT to run chat and agents. Choose the account in a project’s chat header; its status says Ready once the chat starts.'
    return { main: { title: 'Connect your AI', body }, fallback: { title: 'Connect your AI', body } }
  }
  if (ai.mix === 'both') {
    const body = 'Your Claude and ChatGPT accounts can run chat and agents. Choose an account in the project’s chat header; this status describes the selected chat.'
    return {
      main: {
        title: 'Choose your project’s account',
        body
      },
      fallback: {
        title: 'Choose your project’s account',
        body
      }
    }
  }
  // Claude, or nothing yet: the words as they were.
  return {
    main: {
      title: 'Claude must be signed in',
      body: 'Evani.App works through your Claude account. This line says Ready once you are signed in; if it says Not signed in, sign in to Claude Code on this computer and press Try again.'
    },
    fallback: {
      title: 'Claude must be signed in',
      body: 'Evani.App works through your Claude account. Once you open a project, a line at the bottom left says Ready when you are signed in, or Not signed in with a Try again button.'
    }
  }
}

// ---- First-time setup's AI step (components/FirstRun.tsx) ----

export const AI_STEP_LEAD =
  'Choose Evani Cloud, a local model, Claude, or ChatGPT. Evani Cloud and local models need no Claude or OpenAI account.'

// The line under each provider on the AI step. `otherLinked`: the other one is connected (with
// ChatGPT there, Claude's line names the job only Claude can do, as the lead above says).
export const AI_PROVIDER_LINE: Record<'claude' | 'openai', (tool: string, otherLinked?: boolean) => string> = {
  claude: (tool) => `Your Anthropic account. Runs the chat and the agents. Works through ${tool}, installed for you if needed.`,
  openai: (tool) => `Your OpenAI account. Runs the chat and the agents with your ChatGPT sign-in. Works through ${tool}, installed for you if needed.`
}

// A note under the AI step's buttons, by what is connected (null: nothing to add).
export function aiStepNote(linked: { claude: boolean; openai: boolean; custom?: boolean }, canSkip: boolean): string | null {
  if (linked.custom) return 'Your local or cloud model is connected. Claude and OpenAI accounts are optional.'
  if (linked.claude) return null
  if (linked.openai) return 'Choose your OpenAI account in a project’s chat header to run chat and agents through Codex. Codex needs a ChatGPT sign-in; an API key alone supports direct model calls.'
  return canSkip ? 'You can skip this and connect Evani Cloud, a local model, Claude, or ChatGPT later to start work.' : null
}

// The reminder over the main window after "Skip for now" with nothing connected.
export const AI_REMINDER = 'Connect Evani Cloud, a local model, Claude, or ChatGPT so Evani.App can start work for you.'
