import type { ChatItem } from './types'

// Only completed, visible conversation text. A temporary branch never copies
// tool requests, pending approvals, hidden context or an attachment.
export function branchText(items: readonly ChatItem[]): string {
  const recent: string[] = []
  for (let i = items.length - 1; i >= 0 && recent.length < 6; i--) {
    const item = items[i]
    if (item.kind === 'assistant' && !item.streaming && item.text.trim()) recent.push('Assistant: ' + item.text.slice(-2000))
    if (item.kind === 'user' && item.text.trim() && !item.fromAi && !item.workerReport && !item.pending && !item.thread) {
      recent.push('User: ' + item.text.slice(-2000))
    }
  }
  return recent.reverse().join('\n\n')
}

// Explicit scope at the start of the owner's draft. Mentions in quoted material,
// generated briefs and tool results never change the request's permissions.
export function investigationOnly(text: string): boolean {
  return /^\s*(?:please\s+)?(?:investigate\s+only|investigation[- ]only|only\s+investigate)(?=$|[\s:,.!?—-])/i.test(text)
}
