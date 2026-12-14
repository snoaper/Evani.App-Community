// The one door from signing an MCP server in on OpenAI accounts (TOOL-37: mcpSignIn.ts, mcpAdd.ts) to the OpenAI
// accounts: ids, names and each ChatGPT sign-in's own Codex folder (codexAccountFoldersCore.ts picks those fields),
// the Codex program's path and the settings a new Codex folder starts with. No key, sign-in or credential goes through
// here: the module that keeps them is imported by no agent tool or MCP module (tests/providerAccounts.test.mjs,
// "credentials stay in the main process"; tests/codexMcpProfile.test.mjs checks this door).

import { codexProgram, listProviderAccounts } from './providerAccounts'
import { CODEX_CONFIG } from './providerAccountsCore'
import { codexFoldersOf, openAiNamesOf, type CodexAccountFolder, type OpenAiAccountName } from './codexAccountFoldersCore'

export type { CodexAccountFolder, OpenAiAccountName }

// The OpenAI accounts signed in with ChatGPT, each with its own Codex folder. None readable: none.
export function codexAccountFolders(): CodexAccountFolder[] {
  try {
    return codexFoldersOf(listProviderAccounts())
  } catch {
    return []
  }
}

// Every OpenAI account by name, key accounts marked. None readable: none.
export function openAiAccountNames(): OpenAiAccountName[] {
  try {
    return openAiNamesOf(listProviderAccounts())
  } catch {
    return []
  }
}

// This computer's Codex program, or null when it isn't installed.
export const codexProgramPath = (): string | null => codexProgram()

// What a new Codex folder's config.toml starts with (a setting, no secret: Codex keeps its sign-in in a file there).
export const CODEX_FOLDER_BASE_CONFIG: string = CODEX_CONFIG
