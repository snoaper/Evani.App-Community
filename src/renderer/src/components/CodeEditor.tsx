// The code editor, loaded the first time a file is opened (FilesPanel lazy-loads this module),
// so Monaco and its workers stay out of the start-up bundle. '../monaco' points the editor at
// the copy bundled with the app before the first editor mounts.
import '../monaco'

export { default } from '@monaco-editor/react'
