// The words a helper waiting between turns gets with its mail (waitingInbox.ts). Pure: no Electron.

export const WAITING_INBOX_HEAD =
  'Messages for you arrived while you waited on your background work (they would otherwise have waited until it ended). Read them, act on what they change, and keep waiting on your background work if it still matters.'

// The mail as one message, or null when there is none.
export function waitingInboxText(parts: readonly (string | null | undefined)[]): string | null {
  const body = parts.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).join('\n\n')
  return body ? `${WAITING_INBOX_HEAD}\n\n${body}` : null
}
