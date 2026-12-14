// The progress-shot helper agents run (written to <data folder>/tools/progress-shot.mjs by
// src/main/runLowCore.ts ensureProgressShot, next to run-low.mjs): it copies a screenshot an agent
// took into the project's `.evani/shots/progress/<task>/`, records its caption and time in that
// folder's captions.json, and keeps the newest PROGRESS_KEEP_PER_TASK there (src/shared/progressShots.ts).
// It only ever writes inside that one task folder (and makes `.evani/` self-ignoring when it has to
// create it). Plain Node, no packages. Tests: tests/progressShots.test.mjs.

import { EVANI_GITIGNORE, EVANI_SEARCH_IGNORE, EVANI_SEARCH_IGNORE_NAME } from './evaniDir'
import { PROGRESS_CAPTIONS, PROGRESS_DIR, PROGRESS_KEEP_PER_TASK } from './progressShots'

export const PROGRESS_SHOT_SOURCE = `#!/usr/bin/env node
// Evani.App's progress-shot helper (written by Evani.App; changes are overwritten).
// Saves a screenshot into the project's progress folder so it shows in the Viewer's Progress section.
//   node progress-shot.mjs <picture> --task <name> --caption "<a few words>" [--title "<task title>"] [--project <folder>]
// <picture>: a PNG, JPEG, WebP or GIF you captured from a headless, muted test instance (never the real screen).
import fs from 'node:fs'
import path from 'node:path'

const KEEP = ${PROGRESS_KEEP_PER_TASK}
const DIR = ${JSON.stringify(PROGRESS_DIR)}
const CAPTIONS = ${JSON.stringify(PROGRESS_CAPTIONS)}
const GITIGNORE = ${JSON.stringify(EVANI_GITIGNORE)}
const SEARCH_IGNORE_NAME = ${JSON.stringify(EVANI_SEARCH_IGNORE_NAME)}
const SEARCH_IGNORE = ${JSON.stringify(EVANI_SEARCH_IGNORE)}
const PICTURE = /\\.(png|jpe?g|webp|gif)$/i
const MAX_BYTES = 20 * 1024 * 1024

const fail = (why) => {
  console.error('progress-shot: ' + why)
  process.exit(1)
}
const label = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '')

const args = process.argv.slice(2)
const opts = {}
const rest = []
for (let i = 0; i < args.length; i++) {
  const m = /^--(task|job|caption|title|project|verdict)$/.exec(args[i])
  if (m) {
    if (i + 1 >= args.length) fail('--' + m[1] + ' needs a value')
    opts[m[1] === 'job' ? 'task' : m[1]] = args[++i]
  } else if (args[i] === '--help' || args[i] === '-h') {
    console.log('node progress-shot.mjs <picture> --task <name> --caption "<a few words>" [--verdict progressing|regressed|no-change] [--title "<task title>"] [--project <folder>]')
    process.exit(0)
  } else rest.push(args[i])
}
if (rest.length !== 1) fail('name one picture file (PNG, JPEG, WebP or GIF)')
const src = path.resolve(rest[0])
if (!PICTURE.test(src)) fail('the picture must be a .png, .jpg, .webp or .gif file')
let st
try {
  st = fs.statSync(src)
} catch {
  fail('no such file: ' + src)
}
if (!st.isFile() || st.size === 0) fail('not a picture file: ' + src)
if (st.size > MAX_BYTES) fail('the picture is over 20 MB; save a smaller one')
const task = label(opts.task)
if (!task) fail('give the task a short name with --task (for example --task login-screen)')
const caption = String(opts.caption ?? '').replace(/\\s+/g, ' ').trim().slice(0, 300)

const root = path.resolve(opts.project ?? process.cwd())
if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) fail('no such project folder: ' + root)
// .evani/ ignores itself in git; made that way when this is the first thing in it.
const evani = path.join(root, '.evani')
if (!fs.existsSync(evani)) {
  fs.mkdirSync(evani, { recursive: true })
  fs.writeFileSync(path.join(evani, '.gitignore'), GITIGNORE)
  fs.writeFileSync(path.join(evani, SEARCH_IGNORE_NAME), SEARCH_IGNORE)
}
const dir = path.join(root, ...DIR.split('/'), task)
fs.mkdirSync(dir, { recursive: true })
for (let p = dir; p !== root && p.length > root.length; p = path.dirname(p)) {
  if (fs.lstatSync(p).isSymbolicLink()) fail('the progress folder is a link; not writing through it')
}

const now = Date.now()
const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
const ext = path.extname(src).toLowerCase().replace('.jpeg', '.jpg')
let name = stamp + (label(caption) ? '-' + label(caption).slice(0, 40).replace(/-+$/, '') : '') + ext
for (let n = 2; fs.existsSync(path.join(dir, name)); n++) name = name.replace(/(-\\d+)?(\\.[a-z]+)$/, '-' + n + '$2')
fs.copyFileSync(src, path.join(dir, name))

const capFile = path.join(dir, CAPTIONS)
let data = {}
try {
  data = JSON.parse(fs.readFileSync(capFile, 'utf8')) || {}
} catch {
  data = {}
}
if (!data.shots || typeof data.shots !== 'object') data.shots = {}
if (opts.title) data.title = String(opts.title).trim().slice(0, 200)
data.shots[name] = { caption, at: now }

// Keep the newest few in this task's folder.
const pics = fs.readdirSync(dir).filter((f) => PICTURE.test(f))
const atOf = (f) => (typeof data.shots[f]?.at === 'number' ? data.shots[f].at : fs.statSync(path.join(dir, f)).mtimeMs)
const order = pics.map((f) => ({ f, at: atOf(f) })).sort((a, b) => b.at - a.at || b.f.localeCompare(a.f))
const removed = []
for (const { f } of order.slice(KEEP)) {
  try {
    fs.rmSync(path.join(dir, f), { force: true })
    removed.push(f)
  } catch {
    /* in use: next time */
  }
}
for (const f of Object.keys(data.shots)) if (!pics.includes(f) || removed.includes(f)) delete data.shots[f]
fs.writeFileSync(capFile, JSON.stringify(data, null, 2) + '\\n')

const rel = [DIR, task, name].join('/')
console.log('Saved progress screenshot: ' + rel + " (it shows in the Viewer's Progress section)" + (removed.length ? '; ' + removed.length + ' older one(s) removed, keeping the newest ' + KEEP : ''))
// The line that shows it in your own chat with its progress note (the Evani Bible, WORK-18): put it in your update.
const verdictWord = { progressing: 'Progressing', regressed: 'Regressed', 'no-change': 'No change' }[label(opts.verdict)] || 'Progressing'
const note = caption.replace(/[\\[\\]()]/g, ' ').replace(/\\s+/g, ' ').trim()
console.log('Show it in your chat: ![' + verdictWord + (note ? ': ' + note : '') + '](' + path.join(dir, name).split(path.sep).join('/') + ')')
`
