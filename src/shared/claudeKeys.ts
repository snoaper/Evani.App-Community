// Claude API-key accounts: the Claude side of an API key from the Claude Console. No Electron, no OpenAI accounts:
// the Claude account code (accounts.ts, tess.ts, burn.ts, usage) imports this, never the OpenAI provider modules.
//
// "Untested" on the Claude API-key choice and on a Claude key account's row until its key has passed a check.
export const UNTESTED_CLAUDE_KEY = 'Not tried with a real Claude API key yet.'

// A Claude account is either signed in with a Claude plan (`claude auth login`) or uses an API key from the
// Claude Console. A key account is a Claude account like any other (its own config folder, the Claude bundle's
// list, Threads' account picker), but it costs money per use and has no plan limits:
//   - its key is saved encrypted with the OpenAI keys (main/providerAccountsCore.ts secrets.bin, under
//     claudeKeyRef(id)), masked wherever Evani.App shows text, and put only in its sessions' environment
//     (ANTHROPIC_API_KEY, main/accountDirs.ts applyAccountEnv): never in a file, a log, the window or a prompt;
//   - Evani.App never puts work on it by itself (bundle moves, the 95% move, failover, routing, helper picks:
//     AccountReading.paidKey): only the owner's own pick (his card Yes, his pick in Threads, or his own
//     message naming it; ORCH-12, OWN-08);
//   - for a custom tab's budget it is paid use ("credit", shared/tabAbilities.ts);
//   - it shows "Pay per use" instead of plan bars (no 5-hour or weekly limits).
export type ClaudeKeyState = 'connected' | 'bad-key' | 'unreachable'

export const isClaudeKeyAccount = (a: { method?: unknown } | null | undefined): boolean => a?.method === 'api-key'

// Where a Claude account's key sits in the encrypted key file (never an OpenAI account's id, which starts "oai-").
export const claudeKeyRef = (accountId: string): string => `claude:${accountId}`

// The usage line a Claude key account shows instead of plan bars.
export const CLAUDE_KEY_USAGE_NOTE = 'Pay per use: API keys have no plan limits. Anthropic bills each use to the key’s Console account.'
export const CLAUDE_KEY_AUTO_NOTE = 'Costs money per use, so Evani.App only uses it when you choose it.'

// The key's last four characters, to tell keys apart (the same hint the OpenAI keys show).
export const claudeKeyHint = (key: string): string => (key.length >= 8 ? key.slice(-4) : '')
