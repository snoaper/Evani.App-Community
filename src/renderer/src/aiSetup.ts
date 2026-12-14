// Which AI accounts this person has (shared/aiReady.ts), for the words that depend on them: the
// sidebar's ready line, the chat header, the setup tour's AI step and the first-run reminder.
// `project`: the one on screen; its chat on a model of your own (Project.chatProvider) needs no Claude.

import { useMemo } from 'react'
import type { Project } from '../../shared/types'
import { aiSetupOf, type AiSetup } from '../../shared/aiReady'
import { chatProviderOf } from '../../shared/projectAccounts'
import { useAiAccounts } from './aiAccountStore'
import { useModelProviders } from './modelProviderStore'
import { useChat } from './chatStore'

// Ask for the Connect panel (Claude Code installed when missing, then Claude's sign-in): the
// first-run reminder (FirstRunReminder.tsx) opens it.
export const CONNECT_AI_EVENT = 'evani:connect-ai'
export const openConnectAi = (): void => void window.dispatchEvent(new CustomEvent(CONNECT_AI_EVENT))
export const CHOOSE_AI_ACCOUNT_EVENT = 'evani:choose-ai-account'
export const openAccountChooser = (projectId: string): void => void window.dispatchEvent(new CustomEvent(CHOOSE_AI_ACCOUNT_EVENT, { detail: projectId }))

export function useAiSetup(project: Pick<Project, 'id' | 'chatProvider' | 'chatAccount'> | null | undefined): AiSetup {
  const allAccounts = useAiAccounts()
  const claude = allAccounts.flatMap((a) => a.provider === 'claude' ? [a.account] : [])
  const openai = allAccounts.flatMap((a) => a.provider === 'openai' ? [a.account] : [])
  const own = useModelProviders()
  const chat = useChat(project?.id)
  const ownChat = chatProviderOf(project, own)?.name ?? (project?.chatAccount ? openai.find((a) => a.id === project.chatAccount)?.label ?? 'OpenAI' : undefined)
  const ready = !!chat?.connected || chat?.readiness?.state === 'ready'
  return useMemo(() => ({ ...aiSetupOf(claude, openai, ready, ownChat), ...(project?.chatAccount ? { ownEngine: 'openai' as const } : {}) }), [claude, openai, ready, ownChat, project?.chatAccount])
}
