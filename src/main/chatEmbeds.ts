// What the orchestrator shows inside its chat (the Evani Bible ORCH-35; src/shared/chatEmbeds.ts), Electron's side:
// the show_in_chat tool's work, the window's calls (chatEmbed:open, chatEmbed:system), the asset route's files and the
// store's sweep. The logic and the retention hold are in chatEmbedsCore.ts.

import { app, shell, type BrowserWindow } from 'electron'
import { headless } from './health'
import path from 'node:path'
import { embedMarker, type ChatEmbed, type EmbedOpen, type EmbedPlaceInfo } from '../shared/chatEmbeds'
import { assetSegments, phoneFileView, phonePageView } from './phoneCardsCore'
import { assetBase, setChatEmbedSource } from './assetProtocol'
import { servePage } from './artifactsControl'
import { CHAT_EMBEDS_DIR, embedFileForSystem, embedFileOf, embedPlaceOf, framingRefused, keptFileOf, makeEmbed, openEmbedItem, revealEmbedItem, setChatEmbedsBase, sweepChatEmbeds } from './chatEmbedsCore'
import { keysFolder } from './keyFolderGate'
import { setShowInChatHandler, type ShowInChatArgs } from './showInChatTool'
import { findProject, getState } from './store'
import { setViewerKeptSource } from './viewer'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

// The window went full screen for a chat page (chatEmbed:fullscreen); a test copy's is only pretended.
let fullForPage = false
let pretendFull = false

const SWEEP_FIRST_MS = 6 * 60_000 // never while the app is starting: its projects load first
const SWEEP_EVERY_MS = 6 * 60 * 60_000

const storeBase = (): string => path.join(app.getPath('userData'), CHAT_EMBEDS_DIR)
const keys = (): string[] => [keysFolder()].filter(Boolean)

const KIND_WORDS: Record<string, string> = { image: 'picture', video: 'video', audio: 'sound', model: '3D model', page: 'web page', markdown: 'note', text: 'text', pdf: 'PDF', file: 'file' }

// An address, looked at once before its frame opens: does it answer, and may another app show it? (A few seconds at
// most; the page itself is then loaded by the frame, not here.)
async function probeUrl(url: string): Promise<'ok' | 'down' | 'refuses'> {
  try {
    const r = await fetch(url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(4000) })
    void r.body?.cancel().catch(() => undefined)
    return framingRefused((n) => r.headers.get(n)) ? 'refuses' : 'ok'
  } catch {
    return 'down'
  }
}

export function showInChatText(embed: ChatEmbed, notes: string[]): string {
  const what = embed.items.map((i) => KIND_WORDS[i.kind] ?? i.kind).join(', ')
  return [
    `Shown in your chat: "${embed.title}" (${embed.items.length === 1 ? what : `${embed.items.length} side by side: ${what}`}). It opens by itself under this step unless the owner switched that off, and stays for as long as the chat is kept. Don't also tell him where to find it.`,
    ...notes,
    embedMarker(embed)
  ].join('\n')
}

async function show(projectId: string, args: ShowInChatArgs) {
  const project = findProject(projectId)
  const items = args.items?.length ? args.items : [{ path: args.path, url: args.url, title: args.title }]
  const made = await makeEmbed(storeBase(), project, { title: args.items?.length ? args.title : undefined, items }, { keysFolders: keys() })
  if (!made.ok) return { content: [{ type: 'text' as const, text: made.message }], isError: true }
  return { content: [{ type: 'text' as const, text: showInChatText(made.embed, made.notes) }] }
}

// One item of a chat viewer on the paired phone (embed.view: show_in_chat, and an update card's Before and After):
// its content, phone-sized (src/main/phoneCardsCore.ts). Nothing opens on the PC.
const PHONE_ASSET = 'phone-asset:'
const PHONE_PAGE = 'phone-page:'
export async function phoneEmbedOpen(projectId: string, embedId: string, key: string): Promise<EmbedOpen> {
  try {
    const project = findProject(projectId)
    const r = await openEmbedItem(storeBase(), project, embedId, key, { assetBase: PHONE_ASSET, keysFolders: keys(), servePage: async () => PHONE_PAGE })
    // Sound isn't played on the phone: it shows the plain file card, as sound files did before.
    if (r.action === 'audio') return { action: 'file', name: r.name, canOpen: false }
    if (r.action === 'image' || r.action === 'video' || r.action === 'pdf' || r.action === 'model') {
      const segments = assetSegments(r.src, PHONE_ASSET, project.id, embedId, key)
      const file = segments ? embedFileOf(storeBase(), project.id, embedId, key, segments, keys()) : null
      return file ? await phoneFileView(file, r.name) : { action: 'gone', message: 'This is no longer available.' }
    }
    if (r.action === 'page') {
      if (r.url !== PHONE_PAGE) return await phonePageView(r.url, r.name)
      const f = await embedFileForSystem(storeBase(), project, embedId, key, keys())
      return f ? await phoneFileView(f.full, f.name) : { action: 'gone', message: 'This is no longer available.' }
    }
    return r
  } catch {
    return { action: 'error', message: 'This didn’t open here. Try again.' }
  }
}

// The file behind one chat viewer item, found exactly as phoneEmbedOpen finds it, for the parts of a big picture, video
// or PDF (card.media, src/shared/phoneMedia.ts): null when it is gone or isn't a file.
export async function phoneEmbedFile(projectId: string, embedId: string, key: string): Promise<{ file: string; name: string } | null> {
  const project = findProject(projectId)
  const r = await openEmbedItem(storeBase(), project, embedId, key, { assetBase: PHONE_ASSET, keysFolders: keys(), servePage: async () => PHONE_PAGE })
  if (r.action === 'image' || r.action === 'video' || r.action === 'pdf') {
    const segments = assetSegments(r.src, PHONE_ASSET, project.id, embedId, key)
    const file = segments ? embedFileOf(storeBase(), project.id, embedId, key, segments, keys()) : null
    return file ? { file, name: r.name } : null
  }
  return null
}

export function registerChatEmbeds(handle: Handle, mainWindow: () => BrowserWindow | null): void {
  setChatEmbedsBase(storeBase())
  setShowInChatHandler((project, args) => show(project.id, args))
  setChatEmbedSource((projectId, embedId, key, segments) => {
    try {
      findProject(projectId)
      return embedFileOf(storeBase(), projectId, embedId, key, segments, keys())
    } catch {
      return null
    }
  })
  // The Viewer tab's "Open in Viewer tab" for a model the project's folder doesn't hold (viewerPinsCore.ts): the chat's
  // kept copy of it, found exactly as the chat viewer finds it (its address after the asset base, and its real file).
  setViewerKeptSource(async (projectId, embedId, key) => {
    try {
      return await keptFileOf(storeBase(), findProject(projectId), embedId, key, keys())
    } catch {
      return null
    }
  })
  handle('chatEmbed:open', async (projectId: unknown, embedId: unknown, key: unknown) => {
    try {
      const project = findProject(String(projectId))
      return await openEmbedItem(storeBase(), project, String(embedId), String(key), {
        assetBase,
        keysFolders: keys(),
        probeUrl,
        servePage: async (full, root) => (await servePage(full, root)).url
      })
    } catch {
      return { action: 'error', message: 'This didn’t open here. Try again, or open it in its tab.' }
    }
  })
  // A web page in the chat shown full screen (ChatEmbedView.tsx): the page only fills the window, so the window goes full
  // screen too, and back afterwards only if it went full screen for the page. A test copy only pretends (it stays off
  // every screen).
  handle('chatEmbed:fullscreen', (on: unknown) => {
    const w = mainWindow()
    if (headless) {
      pretendFull = on === true
      return pretendFull
    }
    if (!w) return false
    if (on === true) {
      if (!w.isFullScreen()) {
        fullForPage = true
        w.setFullScreen(true)
      }
    } else if (fullForPage) {
      fullForPage = false
      if (w.isFullScreen()) w.setFullScreen(false)
    }
    return w.isFullScreen()
  })
  // A plain file: the computer's own app (documents, pictures, sound and video only), or File Explorer.
  handle('chatEmbed:system', async (projectId: unknown, embedId: unknown, key: unknown, how: unknown) => {
    try {
      const project = findProject(String(projectId))
      // "Open folder": the original selected in Explorer, else Evani.App's kept copy, else plain words why not.
      if (how === 'folder') return await revealEmbedItem(storeBase(), project, String(embedId), String(key), keys(), { showItemInFolder: (p) => shell.showItemInFolder(p) })
      const f = await embedFileForSystem(storeBase(), project, String(embedId), String(key), keys())
      if (!f) return { ok: false, message: 'This is no longer available: Evani.App no longer has its file.' }
      if (how === 'open' && f.safe) {
        const why = await shell.openPath(f.full)
        return why ? { ok: false, message: 'That didn’t open. Try again in a moment.' } : { ok: true }
      }
      shell.showItemInFolder(f.full)
      return { ok: true }
    } catch {
      return { ok: false, message: 'That didn’t open. Try again in a moment.' }
    }
  })
  // "Copy path" / "Copy link": the full path of the file one item shows (or a url item's address), nothing else.
  handle('chatEmbed:place', (projectId: unknown, embedId: unknown, key: unknown): EmbedPlaceInfo => {
    try {
      return embedPlaceOf(storeBase(), findProject(String(projectId)), String(embedId), String(key))
    } catch {
      return { ok: false, message: 'That didn’t work. Try again in a moment.' }
    }
  })
  const sweep = () =>
    void sweepChatEmbeds(storeBase(), { projectExists: (id) => getState().projects.some((p) => p.id === id), log: (line) => console.log(line) }).catch((e) =>
      console.log(`chat embeds: ${(e as Error).message}`)
    )
  setTimeout(sweep, SWEEP_FIRST_MS).unref?.()
  setInterval(sweep, SWEEP_EVERY_MS).unref?.()
}

// Hidden test copies only (VIBEDECK_HEADLESS=1 and VIBEDECK_CHAT_TEST=1; scripts/remote-cards-check.mjs): show_in_chat's
// own result for a made-up step, so a check can put a real viewer (a PDF, a big picture or video) into a chat.
if (process.env.VIBEDECK_HEADLESS === '1' && process.env.VIBEDECK_CHAT_TEST === '1') {
  ;(globalThis as any).__vibedeckEmbedTest = {
    show: async (projectId: string, args: ShowInChatArgs) => (await show(projectId, args)).content.map((c) => c.text).join('\n'),
    fullscreen: () => pretendFull // what chatEmbed:fullscreen last asked of the window (scripts/chat-embed-resize-live.mjs)
  }
}
