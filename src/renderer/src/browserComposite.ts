// The Browser tab's screenshot with the marks drawn in: the page as captured
// (without the in-page overlay), each mark's outline and its numbered badge,
// placed by layoutMarkers (shared/browser.ts) and shrunk to a size Claude reads
// well. Like Annotator.tsx, but the marks come from the page script's positions.

import { layoutMarkers, type BrowserCapture, type MarkerPlacement, type MarkKind, type Offscreen } from '../../shared/browser'

const ACCENT = '#339cff'
const MAX_SIDE = 1568 // Claude sees images up to about this size without shrinking them
const MAX_PNG = 4_500_000 // base64 characters; larger becomes a JPEG

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('The screenshot couldn’t be read.'))
    img.src = src
  })
}

function drawBoxes(ctx: CanvasRenderingContext2D, m: MarkerPlacement): void {
  ctx.save()
  for (const b of m.boxes) {
    if (m.kind === 'text') {
      ctx.fillStyle = 'rgba(255, 196, 0, 0.35)'
      ctx.fillRect(b.x, b.y, b.width, b.height)
      ctx.fillStyle = ACCENT
      ctx.fillRect(b.x, b.y + b.height - 2, b.width, 2)
      continue
    }
    if (m.kind === 'area') {
      ctx.fillStyle = 'rgba(51, 156, 255, 0.10)'
      ctx.fillRect(b.x, b.y, b.width, b.height)
    }
    ctx.lineJoin = 'round'
    ctx.setLineDash([])
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)'
    ctx.lineWidth = 5
    ctx.strokeRect(b.x, b.y, b.width, b.height)
    ctx.strokeStyle = ACCENT
    ctx.lineWidth = 3
    ctx.setLineDash(m.kind === 'element' ? [8, 5] : [])
    ctx.strokeRect(b.x, b.y, b.width, b.height)
  }
  ctx.restore()
}

// A small triangle by the badge pointing to where the mark is. The badge sits
// on that edge, so the triangle goes on its inner side, its tip toward the edge.
function drawArrow(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, way: Offscreen): void {
  const d = r + 3
  const s = 6
  const [tx, ty, ax, ay, bx, by] =
    way === 'above'
      ? [x, y + d, x - s, y + d + s, x + s, y + d + s]
      : way === 'below'
        ? [x, y - d, x - s, y - d - s, x + s, y - d - s]
        : way === 'left'
          ? [x + d, y, x + d + s, y - s, x + d + s, y + s]
          : [x - d, y, x - d - s, y - s, x - d - s, y + s]
  ctx.beginPath()
  ctx.moveTo(tx, ty)
  ctx.lineTo(ax, ay)
  ctx.lineTo(bx, by)
  ctx.closePath()
  ctx.fill()
}

function drawBadge(ctx: CanvasRenderingContext2D, m: MarkerPlacement): void {
  const { x, y, r } = m.badge
  ctx.save()
  ctx.shadowColor = 'rgba(0, 0, 0, 0.5)'
  ctx.shadowBlur = 4
  ctx.fillStyle = '#ffffff'
  ctx.beginPath()
  ctx.arc(x, y, r + 2, 0, Math.PI * 2)
  ctx.fill()
  ctx.shadowBlur = 0
  ctx.fillStyle = ACCENT
  ctx.beginPath()
  ctx.arc(x, y, r, 0, Math.PI * 2)
  ctx.fill()
  if (m.offscreen) drawArrow(ctx, x, y, r, m.offscreen)
  ctx.fillStyle = '#ffffff'
  ctx.font = `700 ${m.n > 9 ? 11 : 13}px system-ui, sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(String(m.n), x, y + 0.5)
  ctx.restore()
}

export async function compositeShot(
  shot: BrowserCapture,
  marks: { id: string; kind: MarkKind }[]
): Promise<{ mediaType: 'image/png' | 'image/jpeg'; data: string; offscreen: Record<string, Offscreen | null> }> {
  const img = await loadImage(`data:image/png;base64,${shot.png}`)
  const geometry = shot.geometry
  const layout = layoutMarkers({
    imageWidth: img.naturalWidth,
    imageHeight: img.naturalHeight,
    viewportWidth: geometry?.viewport.width ?? img.naturalWidth,
    viewportHeight: geometry?.viewport.height ?? img.naturalHeight,
    maxSide: MAX_SIDE,
    marks: marks.map((m, i) => ({ n: i + 1, kind: m.kind, rects: geometry?.items.find((g) => g.id === m.id)?.rects ?? [] }))
  })
  const canvas = document.createElement('canvas')
  canvas.width = layout.width
  canvas.height = layout.height
  const ctx = canvas.getContext('2d')!
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(img, 0, 0, layout.width, layout.height)
  for (const m of layout.marks) drawBoxes(ctx, m)
  for (const m of layout.marks) drawBadge(ctx, m)
  const offscreen: Record<string, Offscreen | null> = {}
  marks.forEach((m, i) => (offscreen[m.id] = layout.marks.find((p) => p.n === i + 1)?.offscreen ?? null))
  let data = canvas.toDataURL('image/png').slice('data:image/png;base64,'.length)
  if (data.length <= MAX_PNG) return { mediaType: 'image/png', data, offscreen }
  data = canvas.toDataURL('image/jpeg', 0.88).slice('data:image/jpeg;base64,'.length)
  return { mediaType: 'image/jpeg', data, offscreen }
}
