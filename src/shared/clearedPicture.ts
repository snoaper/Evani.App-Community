// A picture Evani.App's Disk clean-up removed (old screenshots, QQloop round pictures, Monitor
// packets, .evani/shots folders and the older .evani-shot-* ones). Wherever the app shows a picture from a project file, a file
// that is gone must not show a broken image or an error: it shows a small plain note instead,
// with exactly this text. The pure rules live here; the picture itself is
// src/renderer/src/components/ClearedPicture.tsx.

export const PICTURE_CLEARED_TEXT = 'Picture cleared to save space'

const PICTURE_FILE = /\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i

// A file name that is a picture (what the clean-up removes), as opposed to a video, page or document.
export const isPictureFile = (file: string): boolean => PICTURE_FILE.test(file.trim())

// An address the app builds for a project file (vibedeck-asset://, file://, or a relative path),
// as opposed to a picture held in memory (data:, blob:) or one from the web (http, https), whose
// failure is not about a cleared file.
export function isProjectPictureSrc(src: string | null | undefined): boolean {
  const s = (src ?? '').trim()
  if (!s) return false
  return !/^(data|blob|https?):/i.test(s)
}

// Should the placeholder be shown? When the source is known to be missing; or when a project
// file picture failed to load (the file is gone or unreadable). Never for a picture from memory
// or the web: those keep their own behaviour.
export function showClearedPicture(input: { src?: string | null; failed?: boolean; missing?: boolean }): boolean {
  if (input.missing) return true
  return !!input.failed && isProjectPictureSrc(input.src)
}

// Does an error text from reading a file mean "the file is not there"?
export const isMissingFileText = (text: string | null | undefined): boolean => /ENOENT|no such file|isn['’]t there any more/i.test(text ?? '')

// The text a main-process reader gives back for a file it could not read: for a missing picture,
// the placeholder text (the window then shows the placeholder); anything else is passed through.
export function missingPictureMessage(file: string, message: string): string {
  return isMissingFileText(message) && isPictureFile(file) ? PICTURE_CLEARED_TEXT : message
}

export const isClearedText = (text: string | null | undefined): boolean => text === PICTURE_CLEARED_TEXT
