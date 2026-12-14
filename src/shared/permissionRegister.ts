// The permission register as the window shows it (Settings › Safety › "Things you've allowed"): the rules and the
// store are src/main/permissionRegisterCore.ts and permissionRegister.ts (ask once: the Evani Bible's REPO-23).

export type ToolGrantScope = 'project' | 'app'

export const TOOL_GRANT_LABELS = {
  project: 'Always allow in this project',
  app: 'Always allow across Evani.App'
} as const

export interface PermissionGrantView {
  id: string
  projectId: string
  project: string // the project's name
  tool: string
  kind: 'command' | 'path' | 'url' | 'input' | 'site' | 'domain' | 'codex-read' | 'tool-read'
  label: string // plain words: "Run: npm run build", "Change: c:/…/notes.md"
  target: string // the exact command, file, address or input it matches (for the tooltip)
  grantedAt: number
  source: 'card' | 'imported' | 'owner' // 'owner': his own word in chat, not a card
  lastUsedAt?: number
  uses?: number
}

/** "Allowed on a card, 13 Nov 2026" / "Brought in from an earlier approval, 13 Nov 2026". */
export function grantWhen(g: Pick<PermissionGrantView, 'grantedAt' | 'source'>, locale?: string): string {
  const day = new Date(g.grantedAt).toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' })
  if (g.source === 'owner') return `You asked for this in chat, ${day}`
  return g.source === 'imported' ? `Brought in from an earlier approval, ${day}` : `Allowed on a card, ${day}`
}

/** The plain line in the chat when a grant lets a step go ahead with no card. */
export function grantUsedNote(label: string, grantedAt: number, count = 1): string {
  const day = new Date(grantedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
  const what = count > 1 ? `${count} steps you allowed earlier went ahead with no card` : `You allowed this on ${day}, so it went ahead with no card`
  return `${what} (${label}). Settings › Safety lists everything you’ve allowed; revoke one there and it asks again.`
}
