// Titles for changed files in the Git tab that need no model (describe.ts).
// Mechanical changes say what they are from git's own facts: a deleted file, a
// new or replaced picture, sound, video or other binary file, a lock file of
// installed package versions, a change with no text in it. Then plain rules
// from the file's type, its place in the project and how big the change is:
// notes, tests, settings, styles, built output and tiny edits. Only real
// changes to code that the rules can't read go to the small model (Haiku)
// (docs/deterministic-audit.md). Pure, so tests/describe.test.mjs runs it
// without Electron or git.

const KINDS: [RegExp, string][] = [
  [/\.(png|jpe?g|gif|webp|bmp|ico|icns|svg|avif|tiff?|psd)$/i, 'picture'],
  [/\.(mp3|wav|ogg|flac|m4a|aac|opus)$/i, 'sound'],
  [/\.(mp4|mov|webm|mkv|avi|m4v)$/i, 'video'],
  [/\.(ttf|otf|woff2?)$/i, 'font'],
  [/\.(pdf|docx?|xlsx?|pptx?)$/i, 'document'],
  [/\.(zip|7z|rar|tar|gz|tgz)$/i, 'archive'],
  [/\.(glb|gltf|fbx|obj|blend|stl|usdz?)$/i, '3D model'],
  [/\.(exe|dll|apk|aab|msi|so|dylib|wasm|bin)$/i, 'program file']
]

const LOCK_FILES = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock|go\.sum|uv\.lock)$/

const nameOf = (path: string) => path.split('/').pop() || path
const folderOf = (path: string) => {
  const parts = path.split('/')
  return parts.length > 1 ? parts.slice(0, -1).join('/') : ''
}
const inFolder = (path: string) => (folderOf(path) ? ` in ${folderOf(path)}` : '')
export const kindOf = (path: string): string | null => KINDS.find(([re]) => re.test(path))?.[1] ?? null

// ---- Size of a change ----

export interface ChangeSize {
  added: number // lines added (a new file counts all its lines)
  removed: number // lines taken out
  isNew: boolean
}

// Counts the added and removed lines of a whole (unclipped) unified diff.
export function diffSize(diff: string): ChangeSize {
  let added = 0
  let removed = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) added++
    else if (line.startsWith('-')) removed++
  }
  return { added, removed, isNew: false }
}

// Which plain family a text file belongs to, from its path alone. Code is null:
// the rules can't say what a code change does.
export type TextFamily = 'notes' | 'tests' | 'settings' | 'styles' | 'output' | 'picture'
export function familyOf(path: string): TextFamily | null {
  const p = path.toLowerCase()
  if (/(^|\/)(dist|out|build|coverage|\.next|node_modules)\//.test(p) || /\.(min\.(js|css)|map)$/.test(p)) return 'output'
  if (/\.svg$/.test(p)) return 'picture'
  if (/(^|\/)(tests?|__tests__|spec)\//.test(p) || /\.(test|spec)\.[a-z]+$/.test(p)) return 'tests'
  if (/\.(md|mdx|txt|rst|adoc)$/.test(p) || /(^|\/)(license|changelog|readme)[^/]*$/.test(p)) return 'notes'
  if (/\.(css|scss|sass|less)$/.test(p)) return 'styles'
  if (/\.(json|jsonc|ya?ml|toml|ini|cfg|conf|env|properties|editorconfig)$/.test(p) || /(^|\/)\.[^/]+rc$/.test(p) || /(^|\/)(\.gitignore|\.gitattributes|dockerfile)$/.test(p)) return 'settings'
  return null
}

const TINY = 4 // a code change this small (lines added + removed) is described from its own lines

const firstChangedLine = (text: string): string => {
  const line = text.split('\n').find((l) => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l) && l.slice(1).trim())
  if (!line) return ''
  const body = line.slice(1).trim()
  return body.length > 80 ? body.slice(0, 77) + '...' : body
}

const countsText = (s: ChangeSize): string =>
  [s.added && `${s.added} line${s.added === 1 ? '' : 's'} added`, s.removed && `${s.removed} removed`].filter(Boolean).join(', ')

// `text` is describe.ts's changeText: 'file deleted', 'new file (binary or large, N KB)',
// 'new file:\n…', 'changed (no text diff)', or a unified diff (clipped). `size` is the
// real size of the change (from the whole diff); without it only the mechanical rules apply.
export function ruleDescription(path: string, text: string, size?: ChangeSize): { title: string; detail: string } | null {
  const name = nameOf(path)
  const kind = kindOf(path)
  if (text === 'file deleted') {
    return { title: `Removed ${kind ? `the ${kind} ` : ''}${name}`, detail: `The file ${name}${inFolder(path)} was deleted.` }
  }
  if (LOCK_FILES.test(path)) {
    return { title: 'Updated the installed package versions', detail: `${name} records the exact versions of the packages the project uses; it changes when packages are added, removed or updated.` }
  }
  const newBinary = /^new file \(binary or large, (\d+) KB\)$/.exec(text)
  if (newBinary) {
    return { title: `Added ${kind ? `a ${kind}` : 'a large file'}: ${name}`, detail: `A new ${kind ?? 'binary or large'} file${inFolder(path)} (${newBinary[1]} KB).` }
  }
  if (text === 'new file') return { title: `Added ${name}`, detail: `A new file${inFolder(path)} that couldn't be read.` }
  if (text === 'new file:\n' || text === 'new file:') return { title: `Added an empty file: ${name}`, detail: `A new, empty file${inFolder(path)}.` }
  // A binary file's diff is only this line.
  if (/^diff --git[\s\S]*\nBinary files [\s\S]* differ\s*$/.test(text) || (kind && /\nBinary files /.test(text))) {
    return { title: `Replaced ${kind ? `the ${kind}` : 'the file'} ${name}`, detail: `${name}${inFolder(path)} was replaced with a new version.` }
  }
  if (text === 'changed (no text diff)') return { title: `Changed ${name}'s settings only`, detail: 'Its content is the same; only file details such as its permissions changed.' }
  return sizeRule(path, text, size)
}

// Rules from the file's family and the size of the change. Null = needs the model.
function sizeRule(path: string, text: string, size?: ChangeSize): { title: string; detail: string } | null {
  if (!size) return null
  const name = nameOf(path)
  const family = familyOf(path)
  const total = size.added + size.removed
  const counts = countsText(size)
  const size_ = size.isNew ? 'New file' : total <= TINY ? 'Small change' : total <= 40 ? 'Medium change' : 'Large change'
  const lines = `${size_}${inFolder(path)}${counts ? `: ${counts}` : ''}.`
  const verb = size.isNew ? 'Added' : total <= TINY ? 'Small edit to' : total > 200 ? 'Reworked' : 'Updated'
  if (family === 'output') return { title: `${size.isNew ? 'Added' : 'Rebuilt'} generated file ${name}`, detail: `${name} is produced by the build, not written by hand. ${lines}` }
  if (family === 'picture') return { title: `${size.isNew ? 'Added' : 'Changed'} the picture ${name}`, detail: `${name} is a drawing stored as text. ${lines}` }
  if (family === 'tests') return { title: `${verb} the tests in ${name}`, detail: `Checks that the app still works as expected. ${lines}` }
  if (family === 'notes') return { title: `${verb} the notes in ${name}`, detail: `Written text, not program code. ${lines}` }
  if (family === 'settings') return { title: `${verb} the settings in ${name}`, detail: `A settings or data file. ${lines}` }
  if (family === 'styles') return { title: `${verb} the look in ${name}`, detail: `Colours, spacing or layout rules. ${lines}` }
  // Code: only a tiny edit can be told from its own lines; the rest needs a model.
  if (!size.isNew && total > 0 && total <= TINY) {
    const line = firstChangedLine(text)
    return { title: `Small edit to ${name}`, detail: `${lines}${line ? ` For example: ${line}` : ''}` }
  }
  return null
}
