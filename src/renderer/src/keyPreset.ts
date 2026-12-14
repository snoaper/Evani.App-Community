// "Add these keys" from another card (an "Add to Evani.App" MCP server that needs keys,
// McpInstallAsk.tsx): opens Settings › Keys with the new-key form filled in with each key's name
// and environment variable, one after the other. The value is typed there, in Evani.App's own key
// form: never in a link or the chat. KeysPanel takes the next one when it shows (or at once if it
// is open) and after each save or cancel.

export interface KeyPreset {
  name: string
  envVar: string
  notes?: string
}

export const KEY_PRESET_EVENT = 'vibedeck:key-preset'

let queue: KeyPreset[] = []

export function askForKeys(list: readonly KeyPreset[]): void {
  queue = list.slice(0, 8)
  window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: { tab: 'accounts', setting: 'keyVault' } }))
  window.dispatchEvent(new CustomEvent(KEY_PRESET_EVENT))
}

export function takeKeyPreset(): KeyPreset | null {
  return queue.shift() ?? null
}
