// The OpenAI usage accounts as signing an MCP server in (TOOL-37) may see them, and nothing more: each account's id
// and name, whether it signs in with a key, and a ChatGPT sign-in's own Codex folder (its CODEX_HOME). Every field is
// picked by name, so a key, its last four, a sign-in's error or usage, or anything the saved accounts carry later never
// comes along. Pure (no Electron); wired in codexAccountFolders.ts. Tests: tests/codexMcpProfile.test.mjs.

// The saved-account fields read here (a ProviderAccountInfo has more; none of it is read).
export interface OpenAiAccountRow {
  id: string
  provider: string
  label?: string
  method: string
  folder?: string
}

// A ChatGPT sign-in's own Codex folder, where an MCP server's browser sign-in for that account is kept.
export interface CodexAccountFolder {
  id: string
  label: string
  home: string
}

// An OpenAI account as mcp_add's `accounts` can name it. `keyOnly`: it signs in with a key, so it has no Codex folder.
export interface OpenAiAccountName {
  id: string
  label: string
  provider: 'openai'
  keyOnly?: true
}

export function codexFoldersOf(rows: readonly OpenAiAccountRow[]): CodexAccountFolder[] {
  return rows
    .filter((a) => a.provider === 'openai' && a.method === 'subscription' && typeof a.folder === 'string' && !!a.folder)
    .map((a) => ({ id: String(a.id), label: String(a.label || a.id), home: String(a.folder) }))
}

export function openAiNamesOf(rows: readonly OpenAiAccountRow[]): OpenAiAccountName[] {
  return rows
    .filter((a) => a.provider === 'openai')
    .map((a) => ({ id: String(a.id), label: String(a.label ?? ''), provider: 'openai' as const, ...(a.method !== 'subscription' ? { keyOnly: true as const } : {}) }))
}
