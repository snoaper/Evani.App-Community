// Visual review's KPI sheet (docs/qqloop.md "Visual review", the owner's sea example of 3 Nov 2026): one picture per
// view for the owner, put in the helper's thread. A title bar with the view's name, then each panel with its label bar,
// its picture and its numbers in a strip under it, and the settings every panel shares in the footer:
//
//   Low 1.5 m eye in the troughs (rough sea)
//   Ultra-Water (three.js)                       <- label bar
//   [picture]
//   crests 88.0% · foam 0.54% · luma 0.32 · 2.49 ms   <- that panel's numbers
//   Evani.Dev (ours) · Ultra · 149a95ac
//   [picture]
//   crests 70.3% · ...
//   Same settings: Camera 0,1.5,0 m, ... · Wind 15 m/s from 20°
//
// This builds the page; src/main/qqVisualSheetCore.ts writes it next to the round's pictures and has it photographed
// by the app's own hidden capture. Every height is fixed here so the photograph is exactly the page. Pure: no Electron,
// no files. The reviewer never gets these sheets: it gets the pictures and numbers as they always were.

import type { QQNumbers, QQVisualPacket, QQVisualPart, QQVisualView } from './qqVisual'

export const SHEET_WIDTH = 1080
export const SHEET_MAX_PANELS = 4 // panels on one sheet; a view with more is split over sheets
export const SHEET_MAX_SHEETS = 6 // sheets made per round
const TITLE_H = 54
const LABEL_H = 46
const NUMBERS_H = 34
const FOOTER_LINE_H = 24
const FOOTER_PAD = 18
const FOOTER_CHARS = 112 // what one footer line holds at 15 px, on the safe side
const MAX_PICTURE_H = 900

export interface SheetPicture { file: string; width: number; height: number } // the round's copy, by its file name
export interface SheetPlan { name: string; html: string; width: number; height: number; panels: number }

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
export const sheetNumbersLine = (n: QQNumbers): string => Object.entries(n).map(([k, v]) => `${k} ${v}`).join(' · ')
const sharedLine = (n: QQNumbers): string => Object.entries(n).map(([k, v]) => `${k} ${v}`).join(' · ')

// How tall a picture shows at the sheet's width (never stretched up, never taller than MAX_PICTURE_H).
export function sheetPictureHeight(p: Pick<SheetPicture, 'width' | 'height'>): number {
  const w = p.width > 0 ? p.width : 16
  const h = p.height > 0 ? p.height : 9
  return Math.max(60, Math.min(MAX_PICTURE_H, Math.round((SHEET_WIDTH * h) / w)))
}

function footerLines(text: string): number {
  if (!text) return 0
  return text.split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(line.length / FOOTER_CHARS)), 0)
}

// The label bar of a panel: its label, "(the reference)" for one, and the build for ours (as the owner's "· 149a95ac").
function labelOf(part: QQVisualPart, build?: string): string {
  return part.role === 'reference' ? part.label : build && !part.label.includes(build) ? `${part.label} · ${build}` : part.label
}

// One sheet: a view, or a run of its panels when it has more than SHEET_MAX_PANELS. `pictureOf` gives each part's
// file name in the round's folder and its size.
export function qqSheetHtml(o: { view: QQVisualView; parts: readonly QQVisualPart[]; packet: Pick<QQVisualPacket, 'build' | 'shared' | 'numbersFrom' | 'noNumbersWhy'>; pictureOf: (part: QQVisualPart) => SheetPicture; part?: { index: number; of: number } }): SheetPlan {
  const title = `${o.view.name}${o.part ? ` (part ${o.part.index} of ${o.part.of})` : ''}`
  const shared = sharedLine(o.packet.shared)
  const footer = [shared ? `Same settings: ${shared}` : '', o.packet.numbersFrom ? `Numbers measured by: ${o.packet.numbersFrom}` : o.packet.noNumbersWhy ? `No numbers this time: ${o.packet.noNumbersWhy}` : ''].filter(Boolean).join('\n')
  const footH = footer ? footerLines(footer) * FOOTER_LINE_H + FOOTER_PAD : 0
  let height = TITLE_H
  const panels = o.parts.map((p) => {
    const pic = o.pictureOf(p)
    const h = sheetPictureHeight(pic)
    const nums = sheetNumbersLine(p.numbers)
    height += LABEL_H + h + (nums ? NUMBERS_H : 0)
    return `<section class="panel"><div class="label" title="${esc(labelOf(p, o.packet.build))}">${esc(labelOf(p, o.packet.build))}</div>` +
      `<img src="${encodeURIComponent(pic.file)}" style="height:${h}px" alt="${esc(p.label)}">` +
      (nums ? `<div class="nums" title="${esc(nums)}">${esc(nums)}</div>` : '') + '</section>'
  })
  height += footH
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:${SHEET_WIDTH}px;height:${height}px;overflow:hidden;background:#0f1318;color:#e6e9ee;font-family:"Segoe UI",system-ui,sans-serif}
.title{height:${TITLE_H}px;line-height:${TITLE_H}px;padding:0 16px;font-size:24px;font-weight:600;color:#fff;background:#11161c;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.label{height:${LABEL_H}px;line-height:${LABEL_H}px;padding:0 16px;font-size:21px;font-weight:600;color:#f2c46d;background:#1e2733;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
img{display:block;width:${SHEET_WIDTH}px;object-fit:contain;background:#000}
.nums{height:${NUMBERS_H}px;line-height:${NUMBERS_H}px;padding:0 16px;font-size:17px;color:#d7dce3;background:#11161c;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}
.foot{height:${footH}px;padding:${FOOTER_PAD / 2}px 16px;font-size:15px;line-height:${FOOTER_LINE_H}px;color:#9aa3ae;background:#11161c;white-space:pre-wrap;overflow:hidden;border-top:1px solid #222a35}
</style></head><body><div class="title" title="${esc(title)}">${esc(title)}</div>${panels.join('')}${footer ? `<div class="foot">${esc(footer)}</div>` : ''}</body></html>`
  return { name: title, html, width: SHEET_WIDTH, height, panels: o.parts.length }
}

// Every sheet of a round, in view order: big views split, at most SHEET_MAX_SHEETS in all.
export function qqSheetPlans(packet: QQVisualPacket, pictureOf: (part: QQVisualPart) => SheetPicture): SheetPlan[] {
  const out: SheetPlan[] = []
  for (const view of packet.views) {
    const runs: QQVisualPart[][] = []
    for (let i = 0; i < view.parts.length; i += SHEET_MAX_PANELS) runs.push(view.parts.slice(i, i + SHEET_MAX_PANELS))
    for (const [i, parts] of runs.entries()) {
      if (out.length >= SHEET_MAX_SHEETS) return out
      out.push(qqSheetHtml({ view, parts, packet, pictureOf, ...(runs.length > 1 ? { part: { index: i + 1, of: runs.length } } : {}) }))
    }
  }
  return out
}

// The line the helper's review result ends with: the sheets by their full paths, so its thread shows them as pictures.
export function qqSheetsLine(sheets: readonly string[]): string {
  if (!sheets.length) return ''
  return `This round's pictures with their numbers (also in your thread):\n${sheets.map((f) => `- ${f.replace(/\\/g, '/')}`).join('\n')}`
}
