import { useMemo } from 'react'
import { aiAccounts } from '../../shared/aiAccounts'
import { useAccounts } from './accountStore'
import { useProviderAccounts } from './providerStore'

// Subscribes to both existing transports, including connect/rename/remove updates.
export function useAiAccounts() {
  const claude = useAccounts()
  const openai = useProviderAccounts()
  return useMemo(() => aiAccounts(claude, openai), [claude, openai])
}
