// html_preview's `save` option: the picture it took goes to a PNG file a helper can list under captures in request_review,
// and a visual-review.json beside it (the numbers file, src/main/qqVisualPacketCore.ts) says what it shows and the numbers
// the capture measured itself. Until 10 Nov the tool only returned the picture to the chat, so a helper had nothing to
// list and the owner got "no visual-review.json was listed under captures". Electron-free: tests/htmlPreviewSave.test.mjs.
// Words for helpers about what to list: QQ_VISUAL_HOWTO (src/shared/bible/stages.ts); rules live there, not here (RULES-01).

import fs from 'node:fs'
import path from 'node:path'
import { evaniLabel } from '../shared/evaniDir'
import { QQ_VISUAL_MAX_BYTES, QQ_VISUAL_MAX_EDGE } from '../shared/qqVisual'
import { evaniShotsDir } from './evaniDirCore'
import { pngFacts } from './qqVisualPacketCore'

export const PREVIEW_MANIFEST = 'visual-review.json'
export const PREVIEW_NUMBERS_FROM = 'Evani.App html_preview: a hidden, muted window; load time is from starting the page load to its second painted frame'

export interface SavedShot {
  picture: string // full path of the PNG
  manifest: string // full path of the visual-review.json beside it
  view: string // the view's name in the manifest
  captures: string[] // what to list under captures in request_review: the manifest (and the picture)
  warnings: string[] // things the packet check would refuse, said now while the helper can still retake
}

export interface SaveShotInput {
  home: string // the folder the page is in (the project or one of its worktrees): .evani/shots/<name> is made inside it
  name: string // the folder name under .evani/shots
  page: string // the previewed page's full path
  png: Buffer
  width: number
  height: number
  loadMs?: number
  view?: string // what the view is called; unset: the page's name and width
}

export type PreviewShotInput = Omit<SaveShotInput, 'png'> & { png: string }

const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim()
const clean = (s: string, max: number) => s.replace(/[\r\n]+/g, ' ').trim().slice(0, max)

// Writes the picture and adds (or replaces) the view in visual-review.json. Throws a plain reason on failure.
export function savePreviewShot(i: SaveShotInput): SavedShot {
  if (!text(i.name)) throw Error('save needs a folder name, e.g. "my-page" (it goes under .evani/shots/).')
  if (!i.png.length) throw Error('The capture was empty; nothing was saved.')
  const dir = evaniShotsDir(i.home, evaniLabel(i.name))
  const page = path.basename(i.page).replace(/\.[^.]+$/, '')
  // The default view name is stable round after round (the same fixed views each round): the page, and its width.
  const view = clean(text(i.view) ? i.view : `${page === 'index' ? path.basename(path.dirname(i.page)) : page} ${i.width}px`, 80)
  const picture = path.join(dir, `${evaniLabel(view)}.png`)
  const manifest = path.join(dir, PREVIEW_MANIFEST)

  let json: any = {}
  if (fs.existsSync(manifest)) {
    try { json = JSON.parse(fs.readFileSync(manifest, 'utf8').replace(/^﻿/, '')) } catch (e) {
      throw Error(`${PREVIEW_MANIFEST} in .evani/shots/${path.basename(dir)} can't be read as JSON (${(e as Error).message.slice(0, 80)}); save under another folder name.`)
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) json = {}
  }
  const numbers: Record<string, number> = { 'page width (px)': i.width, 'page height (px)': i.height }
  if (typeof i.loadMs === 'number' && Number.isFinite(i.loadMs)) numbers['load time (ms)'] = Math.round(i.loadMs)
  const entry = { name: view, parts: [{ label: view, role: 'ours', picture: path.basename(picture), numbers }] }
  const views: any[] = Array.isArray(json.views) ? json.views.filter((v: any) => !(text(v?.name) && v.name.trim().toLowerCase() === view.toLowerCase())) : []
  views.push(entry)
  const next = {
    title: text(json.title) ? json.title : clean(`${view} (page preview)`, 200),
    ...(text(json.build) ? { build: json.build } : {}),
    ...(json.shared && typeof json.shared === 'object' ? { shared: json.shared } : {}),
    views,
    numbers_from: text(json.numbers_from) ? json.numbers_from : PREVIEW_NUMBERS_FROM
  }
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(picture, i.png)
  fs.writeFileSync(manifest, JSON.stringify(next, null, 2))

  const warnings: string[] = []
  const facts = pngFacts(i.png)
  if (!facts) warnings.push('the picture is not a readable PNG: take it again')
  else {
    if (facts.blank) warnings.push('the picture is one flat colour: the page may not have drawn (a missing asset or script?); the review refuses a blank picture, so fix the page and take it again')
    if (Math.max(facts.width, facts.height) > QQ_VISUAL_MAX_EDGE) warnings.push(`the picture is ${facts.width}×${facts.height}; the review takes at most about ${QQ_VISUAL_MAX_EDGE} px on the long edge: take it again with a smaller width/height`)
  }
  if (i.png.length > QQ_VISUAL_MAX_BYTES) warnings.push(`the picture is ${(i.png.length / 1_000_000).toFixed(1)} MB; the review takes under ${(QQ_VISUAL_MAX_BYTES / 1_000_000).toFixed(1)} MB: take it again smaller`)
  return { picture, manifest, view, captures: [manifest, picture], warnings }
}
