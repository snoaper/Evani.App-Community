// What kind of file is it? One place for the file-name facts that both "Open" systems
// need: the Open buttons under an agent's steps (src/shared/artifacts.ts) and the
// "What to check" file list on a ready card (src/shared/cardFiles.ts). Plain data and
// helpers, no Electron, no imports.

// The last part of a path, whichever slashes it uses.
export const baseOfFile = (file: string): string => file.slice(Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1)

// "png" for "out/Shot.PNG"; '' when there is none ("Makefile", ".gitignore").
export function extOfFile(file: string): string {
  const name = baseOfFile(file)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

// Shown in Evani.App's own viewer in the conversation (the window can draw them as they are).
export const INLINE_IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']
export const INLINE_VIDEO_EXTENSIONS = ['mp4', 'webm', 'mov']
// Sound, played in a compact player bar (not a video box) in the same places a video plays, and only on the owner's click.
export const INLINE_AUDIO_EXTENSIONS = ['mp3', 'wav', 'ogg', 'oga', 'm4a', 'flac', 'aac', 'opus', 'weba']
// Opened in the Browser tab.
export const PAGE_EXTENSIONS = ['html', 'htm']
// Notes and write-ups: read in Evani.App's own reader, formatted (components/MarkdownReader.tsx).
export const MARKDOWN_EXTENSIONS = ['md', 'markdown']

export const isInlineAudio = (file: string): boolean => INLINE_AUDIO_EXTENSIONS.includes(extOfFile(file))
export const isInlineImage =(file: string): boolean => INLINE_IMAGE_EXTENSIONS.includes(extOfFile(file))

// Never handed to the computer's own app, whatever else says it may be: anything that
// runs, installs or can hold macros. Both Open systems check this list.
export const NEVER_OPEN_EXTENSIONS = new Set(
  [
    'exe', 'bat', 'cmd', 'com', 'ps1', 'psm1', 'psd1', 'ps1xml', 'vbs', 'vbe', 'js', 'jse', 'mjs', 'cjs', 'wsf', 'wsh', 'wsc', 'msi', 'msix', 'msp', 'mst', 'lnk', 'url',
    'scr', 'hta', 'htc', 'reg', 'dll', 'cpl', 'jar', 'appx', 'appxbundle', 'application', 'gadget', 'inf', 'scf', 'pif', 'sys', 'drv', 'ocx', 'docm', 'xlsm', 'pptm', 'dotm',
    'xlam', 'ppam', 'sh', 'py', 'pl', 'rb', 'php', 'app', 'command', 'workflow', 'apk', 'dmg', 'pkg', 'deb', 'rpm', 'bin', 'run', 'msc', 'diagcab', 'library-ms', 'searchConnector-ms'
  ].map((e) => e.toLowerCase())
)
