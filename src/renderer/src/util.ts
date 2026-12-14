import { ipcErrorText } from '../../shared/ipcError'

export const api = window.api

// Errors from the main process arrive as "Error invoking remote method 'x': Error: message".
// Keep just the message (src/shared/ipcError.ts; the preload already strips it for api calls).
export const errorText = (error: unknown): string => ipcErrorText(error)
