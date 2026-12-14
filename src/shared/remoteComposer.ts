import type { ImageAttachment } from './types'

// Uploads use bounded calls on the existing sealed channel, never a public URL.
export const PHONE_CHUNK = 96 * 1024
export const PHONE_MAX_FILE = 10 * 1024 * 1024
export const PHONE_MAX_PAYLOAD = 40 * 1024 * 1024
export const PHONE_FILE_ACCEPT = '.txt,.md,.csv,.json,.pdf,.js,.ts,.tsx,.jsx,.py,.html,.css,.xml,.yaml,.yml,.log,image/png,image/jpeg,image/gif,image/webp'
export const PHONE_FILE_EXT = /\.(txt|md|csv|json|pdf|js|ts|tsx|jsx|py|html|css|xml|yaml|yml|log)$/i
// Evani Remote for Android 1.4+ (android/remote, PhoneFileChooser.java) adds this to its user agent: its WebView
// opens Android's document picker and camera for a file input. Older apps ignore a file input (a tap does nothing),
// so the phone page says why instead (phonePickProblem). resources/android/evani-remote.apk must carry it.
export const PHONE_CHOOSER_UA = 'EvaniRemoteChooser/1'
export const PHONE_OLD_APP_TEXT = 'This Evani Remote app can’t open your files or camera. Tap “Get the new app” at the top of the screen to update it (it shows once Evani.App on your PC has updated), or use your phone’s browser.'
export const PHONE_PICK_BUSY_TEXT = 'Still adding your last choice. Try again in a moment.'
export const phoneOldApp = (userAgent: string) => /EvaniRemoteApp\//.test(userAgent) && !userAgent.includes(PHONE_CHOOSER_UA)
// Why a tap on Choose file / Choose photo / Take photo can't open the picker now ('' = it can).
export const phonePickProblem = (userAgent: string, adding: boolean) => phoneOldApp(userAgent) ? PHONE_OLD_APP_TEXT : adding ? PHONE_PICK_BUSY_TEXT : ''
export interface PhoneFile { name: string; data: string }
export interface PhonePayload { images: ImageAttachment[]; files: PhoneFile[] }
export interface PhoneComposerView {
  account: string
  model: string
  effort?: string
  engineer: boolean
  error?: string
  accounts: { id: string; label: string; unavailable?: string }[]
  models: { id: string; name: string; efforts: string[] }[]
}
export type PhoneComposerChange = { kind: 'account' | 'model' | 'effort' | 'engineer'; value: string | boolean }
export interface PhoneComposerApi {
  phoneComposer(project: string, change?: PhoneComposerChange): Promise<PhoneComposerView>
}
