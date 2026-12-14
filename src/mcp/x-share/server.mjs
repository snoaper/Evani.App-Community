#!/usr/bin/env node
// x-share: a small MCP server (stdio) that lets Claude DRAFT posts for X.
//
// Claude can only draft. A draft is written to Evani.App's data folder, where
// Evani.App picks it up and puts it in the project's X tab › Drafts list (one
// list for both drafting tools; nothing pops up). Nothing is posted until the
// user reviews it there and posts it. This server has no X credentials, never
// talks to X, and has no tool that posts.
//
// Evani.App starts it for orchestrator chats (src/main/xShare.ts) with:
//   VIBEDECK_X_DIR        Evani.App's x-share data folder (drafts/, history.json)
//   VIBEDECK_PROJECT      the project folder (relative media paths start here)
//   VIBEDECK_PROJECT_ID   the project: its drafts are tagged with it, and it only
//                         lists its own drafts and posts (set: project-scoped)
//   VIBEDECK_X_WEB_DIR    the X tabs' records (x-web/<project id>/posts.json),
//                         read only, so x_list_drafts lists the Drafts list
//
// This is the Share to X panel's route (the X API connection in Settings, good
// for video). The project's own X account in its X tab has its own tools on
// Evani.App's server (mcp__vibedeck__x_*).
//
// Plain Node, no dependencies: newline-delimited JSON-RPC 2.0 on stdin/stdout.

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const DIR = process.env.VIBEDECK_X_DIR
const PROJECT = process.env.VIBEDECK_PROJECT || process.cwd()
const PROJECT_ID = /^[A-Za-z0-9_-]{1,100}$/.test(process.env.VIBEDECK_PROJECT_ID ?? '') ? process.env.VIBEDECK_PROJECT_ID : ''
// Set: only this project's drafts and posts.
const mine = (item) => !PROJECT_ID || item?.projectId === PROJECT_ID
const DRAFTS = DIR ? path.join(DIR, 'drafts') : ''
const HISTORY = DIR ? path.join(DIR, 'history.json') : ''
const WEB_DIR = process.env.VIBEDECK_X_WEB_DIR || ''
const MAX_PENDING = 20 // not yet moved into the X tab's list
const MAX_WAITING = 50 // in the X tab's Drafts list (DRAFTS_MAX in src/shared/xweb.ts)
// X's size limits, as Evani.App checks them when it takes a draft in (X_LIMITS in src/shared/xshare.ts).
const MB = 1024 * 1024
const MAX_BYTES = { image: 5 * MB, gif: 15 * MB, video: 512 * MB }

const IMAGE = ['.jpg', '.jpeg', '.png', '.webp']
const GIF = ['.gif']
const VIDEO = ['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi']

const GUIDELINES = `X media limits (Evani.App checks these again and can fix files with ffmpeg):
- Up to 4 images (JPG, PNG, WEBP; 5 MB each), OR one GIF (15 MB, 1280x1080, 350 frames), OR one video.
- Video: MP4 or MOV, H.264 (High profile) with AAC-LC audio, yuv420p, 60 fps or less, aspect between 1:3 and 3:1,
  documented max 1280x1024. Standard accounts: keep it to 140 s and 512 MB to be safe (X's current docs allow more);
  Premium accounts can post longer videos.
- Post text: 280 characters for standard accounts; each link counts as 23; emoji and CJK count as 2.

What works for game clips:
- Hook in the first 1-2 seconds: start on the most striking moment, not a menu or a fade-in.
- Short loops (6-20 s) of one mechanic, effect or before/after get replayed and shared most.
- One short sentence on what's happening and why it's interesting; ask a question or say what's next.
- 1-3 relevant hashtags (#gamedev #indiedev, the engine's tag, #ScreenshotSaturday on Saturdays); more looks spammy.
- Put links (Steam, itch.io, devlog) in a reply rather than the main post when reach matters.`

// ---- Tools ----

const TOOLS = [
  {
    name: 'x_draft_post',
    description:
      "Draft a post for X, with optional media (up to 4 images, or one video, or one GIF) and optional thread replies. The draft goes into the " +
      "project's X tab › Drafts list in Evani.App (nothing pops up; the chat shows a small \"Draft saved\" card). The user reviews it there and " +
      'posts it themselves. You cannot post. Make as many drafts as are useful (e.g. a few options), but to change one of yours, call again ' +
      'with replaces: "<draft id>" (from this tool or x_list_drafts) instead of adding a near-copy; identical drafts are kept once. Use absolute ' +
      'paths, or paths relative to the project folder. Call x_media_guidelines first if unsure about limits.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The post text (280 characters for standard accounts; links count as 23).' },
        mediaPaths: { type: 'array', items: { type: 'string' }, description: 'Files to attach: images, one GIF or one video.' },
        replies: { type: 'array', items: { type: 'string' }, description: 'Optional thread replies, posted under the main post in order.' },
        note: { type: 'string', description: 'Optional note for the user, e.g. why you picked this clip or what to check.' },
        replaces: { type: 'string', description: 'The id of an earlier draft of yours that is still waiting: it is updated in place instead of adding another.' }
      },
      required: ['text'],
      additionalProperties: false
    }
  },
  {
    name: 'x_list_recent_posts',
    description: "List the user's recent posts made from Evani.App (text, links, media), newest first. Read-only.",
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: 'How many (default 10, at most 50).' } },
      additionalProperties: false
    }
  },
  {
    name: 'x_list_drafts',
    description: "List the drafts waiting in the project's X tab › Drafts list for the user to review (with their ids, for replaces). Read-only.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'x_media_guidelines',
    description: "X's media limits and what tends to work for game clips, GIFs and screenshots. Read-only.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  }
]

// Roughly how X counts: links are 23, emoji and CJK 2 (Evani.App shows the exact count).
export function roughCount(text) {
  const rest = text.replace(/https?:\/\/\S+/g, () => '\u0000'.repeat(23))
  let n = 0
  for (const ch of rest) n += ch.codePointAt(0) <= 4351 ? 1 : 2
  return n
}

function kindOf(file) {
  const ext = path.extname(file).toLowerCase()
  if (IMAGE.includes(ext)) return 'image'
  if (GIF.includes(ext)) return 'gif'
  if (VIDEO.includes(ext)) return 'video'
  return null
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function pendingDrafts() {
  try {
    return fs
      .readdirSync(DRAFTS)
      .filter((n) => n.endsWith('.json'))
      .map((n) => readJson(path.join(DRAFTS, n), null))
      .filter((d) => d && mine(d))
      .sort((a, b) => a.createdAt - b.createdAt)
  } catch {
    return []
  }
}

const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })

function draftPost(args) {
  if (!DIR) return text('x-share is not set up: VIBEDECK_X_DIR is missing. It only works inside Evani.App.', true)
  const body = typeof args.text === 'string' ? args.text : ''
  const mediaIn = Array.isArray(args.mediaPaths) ? args.mediaPaths.filter((p) => typeof p === 'string' && p.trim()) : []
  const replies = Array.isArray(args.replies) ? args.replies.filter((r) => typeof r === 'string' && r.trim()).slice(0, 25) : []
  const note = typeof args.note === 'string' ? args.note.slice(0, 2000) : undefined
  const replaces = typeof args.replaces === 'string' && /^[\w-]{1,100}$/.test(args.replaces) ? args.replaces : undefined
  if (!body.trim() && !mediaIn.length) return text('A draft needs text or media.', true)
  if (body.length > 25000) return text('That text is far too long for a post.', true)

  const problems = []
  const media = []
  // Real paths (links and junctions followed), so a file is only attached if it
  // really is in the project folder. Evani.App checks the same when it takes the draft in.
  let root = null
  if (mediaIn.length) {
    try {
      root = fs.realpathSync(PROJECT)
    } catch {
      return text('Draft not saved: the project folder is missing.', true)
    }
  }
  for (const p of mediaIn) {
    let full
    let stat
    try {
      full = fs.realpathSync(path.resolve(PROJECT, p))
      stat = fs.statSync(full)
    } catch {
      problems.push(`${p}: not found`)
      continue
    }
    const rel = path.relative(root, full)
    const kind = kindOf(full)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) problems.push(`${p}: only files from the project folder can be attached`)
    else if (!stat.isFile()) problems.push(`${p}: not a file`)
    else if (!kind) problems.push(`${p}: not an image, GIF or video`)
    else if (stat.size > MAX_BYTES[kind])
      problems.push(`${p}: too big for X (${Math.round(stat.size / MB)} MB; images up to 5 MB, GIFs 15 MB, videos 512 MB)`)
    else media.push(full)
  }
  if (problems.length) return text(`Draft not saved. Fix these media paths:\n- ${problems.join('\n- ')}`, true)
  const kinds = media.map(kindOf)
  const moving = kinds.filter((k) => k !== 'image').length
  if (moving > 1 || (moving && kinds.length > 1)) return text('Draft not saved: attach up to 4 images, or one video, or one GIF.', true)
  if (kinds.length > 4) return text('Draft not saved: at most 4 images.', true)
  if (pendingDrafts().length >= MAX_PENDING) return text(`Draft not saved: ${MAX_PENDING} drafts are already waiting for the user.`, true)
  // A new draft (not a newer version of a waiting one) only while the Drafts list has room.
  const inTab = tabDrafts()
  const replacing = replaces && inTab.some((p) => p.id === replaces)
  if (!replacing && inTab.filter((p) => p.state === 'draft').length >= MAX_WAITING)
    return text(`Draft not saved: ${MAX_WAITING} drafts are already waiting in the X tab. Replace one of yours (replaces), or ask the user to post or discard some first.`, true)

  const draft = {
    id: randomUUID(),
    text: body,
    media,
    replies,
    ...(note ? { note } : {}),
    ...(replaces ? { replaces } : {}),
    project: PROJECT,
    ...(PROJECT_ID ? { projectId: PROJECT_ID } : {}),
    createdAt: Date.now()
  }
  fs.mkdirSync(DRAFTS, { recursive: true })
  const tmp = path.join(DRAFTS, `${draft.id}.tmp`)
  fs.writeFileSync(tmp, JSON.stringify(draft, null, 2))
  fs.renameSync(tmp, path.join(DRAFTS, `${draft.id}.json`)) // Evani.App only reads finished .json files

  const notes = []
  const count = roughCount(body)
  if (count > 280) notes.push(`The text is about ${count} characters; standard accounts allow 280, so the user will need to shorten it (or you can draft again).`)
  replies.forEach((r, i) => roughCount(r) > 280 && notes.push(`Reply ${i + 1} is over 280 characters.`))
  return text(
    `Draft ${replaces ? `saved as the new version of ${replaces}` : `saved (id ${draft.id})`} with ${media.length ? media.length + ' media file(s)' : 'no media'}` +
      `${replies.length ? ` and ${replies.length} repl${replies.length > 1 ? 'ies' : 'y'}` : ''}, in the project's X tab › Drafts list. ` +
      'It has NOT been posted: the user reviews it there and posts it themselves. Tell the user the draft is waiting in X tab › Drafts.' +
      (notes.length ? `\nNotes:\n- ${notes.join('\n- ')}` : '')
  )
}

function listRecent(args) {
  const limit = Math.min(Math.max(Math.floor(Number(args.limit) || 10), 1), 50)
  const all = readJson(HISTORY, [])
  const history = Array.isArray(all) ? all.filter(mine) : []
  if (!history.length) return text('No posts from Evani.App yet.')
  const lines = history.slice(0, limit).map((p) => {
    const media = p.media?.length ? ` [${p.media.map((m) => m.kind).join(', ')}]` : ''
    const replies = p.replies?.length ? ` (+${p.replies.length} repl${p.replies.length > 1 ? 'ies' : 'y'})` : ''
    return `- ${new Date(p.postedAt).toISOString().slice(0, 16).replace('T', ' ')} @${p.handle}: ${p.url}${media}${replies}\n  ${String(p.text).replace(/\s+/g, ' ').slice(0, 280)}`
  })
  return text(lines.join('\n'))
}

// The project's X tab › Drafts list (waiting ones), and any not moved there yet.
function tabDrafts() {
  if (!WEB_DIR || !PROJECT_ID) return []
  const list = readJson(path.join(WEB_DIR, PROJECT_ID, 'posts.json'), [])
  return Array.isArray(list) ? list.filter((p) => p && p.projectId === PROJECT_ID && (p.state === 'draft' || p.state === 'pending')) : []
}

function listDrafts() {
  const inTab = tabDrafts()
  const moved = new Set(inTab.map((p) => p.importedFrom).filter(Boolean))
  const fresh = pendingDrafts().filter((d) => !moved.has(d.id))
  const lines = [
    ...inTab.map((p) => `- ${p.id} (${p.kind === 'reply' ? 'reply, ' : ''}${p.media?.length ?? 0} media${p.state === 'pending' ? ', waiting for approval' : ''}): ${String(p.text).replace(/\s+/g, ' ').slice(0, 200)}`),
    ...fresh.map((d) => `- ${d.id} (${d.media?.length ?? 0} media): ${String(d.text).replace(/\s+/g, ' ').slice(0, 200)}`)
  ]
  if (!lines.length) return text('No drafts waiting.')
  return text(`Drafts waiting in the X tab › Drafts list (${lines.length}):\n${lines.join('\n')}`)
}

export function callTool(name, args = {}) {
  switch (name) {
    case 'x_draft_post':
      return draftPost(args)
    case 'x_list_recent_posts':
      return listRecent(args)
    case 'x_list_drafts':
      return listDrafts()
    case 'x_media_guidelines':
      return text(GUIDELINES)
    default:
      return text(`Unknown tool ${name}. x-share can only draft posts; posting is done by the user in Evani.App.`, true)
  }
}

// ---- JSON-RPC over stdio ----

function reply(id, result, error) {
  process.stdout.write(JSON.stringify(error ? { jsonrpc: '2.0', id, error } : { jsonrpc: '2.0', id, result }) + '\n')
}

function handle(message) {
  const { id, method, params } = message
  const isRequest = id !== undefined && id !== null
  try {
    switch (method) {
      case 'initialize':
        return reply(id, {
          protocolVersion: params?.protocolVersion || '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'x-share', version: '1.0.0' },
          instructions:
            'Draft posts for X (formerly Twitter) for the user to review in Evani.App. You can only draft; the user posts. ' +
            'Media: game clips, screen recordings, GIFs and screenshots from the project.'
        })
      case 'ping':
        return isRequest && reply(id, {})
      case 'tools/list':
        return reply(id, { tools: TOOLS })
      case 'tools/call':
        return reply(id, callTool(params?.name, params?.arguments ?? {}))
      default:
        if (isRequest && !String(method).startsWith('notifications/')) reply(id, undefined, { code: -32601, message: `Method not found: ${method}` })
    }
  } catch (e) {
    if (isRequest) reply(id, text(`x-share failed: ${e?.message ?? e}`, true))
  }
}

const isMain = !!process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
if (isMain) {
  const rl = readline.createInterface({ input: process.stdin })
  rl.on('line', (line) => {
    if (!line.trim()) return
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return reply(null, undefined, { code: -32700, message: 'Parse error' })
    }
    for (const m of Array.isArray(message) ? message : [message]) handle(m)
  })
  rl.on('close', () => process.exit(0))
}
