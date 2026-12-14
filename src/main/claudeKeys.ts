// A Claude API-key account's key, for the Claude account code (accounts.ts) only. It is checked with Anthropic and
// kept encrypted in the same file as the OpenAI keys, by the same code (providerAccounts.ts, providerAccountsCore.ts:
// secrets.bin under claudeKeyRef(id), masked wherever Evani.App shows text). Nothing here lists, picks or changes an
// OpenAI account. Nothing returns a key to the window, the phone or an agent: it goes only into that account's
// sessions' environment (accountDirs.ts applyAccountEnv).
export { checkClaudeKey, claudeKeyOf, claudeKeyTwin, forgetClaudeKey, recheckClaudeKey, saveClaudeKey } from './providerAccounts'
