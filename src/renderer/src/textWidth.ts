// How wide a line of text draws in a font, measured once on a canvas and remembered (no layout, no DOM nodes):
// the lane's tab bar uses it to decide which tabs fit before drawing them (ProjectPanel.tsx, tabWorkspaces.ts).

let ctx: CanvasRenderingContext2D | null | undefined
const cache = new Map<string, number>()

export function textWidth(text: string, font: string): number {
  const key = font + '\n' + text
  const hit = cache.get(key)
  if (hit !== undefined) return hit
  if (ctx === undefined) ctx = typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d') : null
  let w = text.length * 7.5 // no canvas: a fair guess for a 13 px font
  if (ctx) {
    ctx.font = font
    w = ctx.measureText(text).width
  }
  if (cache.size > 5000) cache.clear()
  cache.set(key, w)
  return w
}
