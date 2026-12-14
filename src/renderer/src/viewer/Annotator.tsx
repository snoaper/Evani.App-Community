// Marking up a review screenshot: arrows, circles and text, then Done gives
// back the picture with the marks drawn in (PNG, base64).

import { useEffect, useRef, useState } from 'react'
import Dictate from '../components/Dictate'

type Tool = 'arrow' | 'circle' | 'text'
type Mark =
  | { kind: 'arrow'; x1: number; y1: number; x2: number; y2: number; color: string }
  | { kind: 'circle'; x1: number; y1: number; x2: number; y2: number; color: string }
  | { kind: 'text'; x: number; y: number; text: string; color: string }

const COLORS = ['#ff4d3d', '#ffd23f', '#ffffff', '#4dd2ff']

function draw(ctx: CanvasRenderingContext2D, image: HTMLImageElement, marks: Mark[]) {
  const { width, height } = ctx.canvas
  ctx.clearRect(0, 0, width, height)
  ctx.drawImage(image, 0, 0)
  const line = Math.max(3, Math.round(Math.min(width, height) / 220))
  for (const m of marks) {
    ctx.strokeStyle = m.color
    ctx.fillStyle = m.color
    ctx.lineWidth = line
    ctx.lineCap = 'round'
    ctx.shadowColor = 'rgba(0,0,0,0.6)'
    ctx.shadowBlur = line
    if (m.kind === 'arrow') {
      const angle = Math.atan2(m.y2 - m.y1, m.x2 - m.x1)
      const head = line * 5
      ctx.beginPath()
      ctx.moveTo(m.x1, m.y1)
      ctx.lineTo(m.x2, m.y2)
      ctx.stroke()
      ctx.beginPath()
      ctx.moveTo(m.x2, m.y2)
      ctx.lineTo(m.x2 - head * Math.cos(angle - 0.45), m.y2 - head * Math.sin(angle - 0.45))
      ctx.lineTo(m.x2 - head * Math.cos(angle + 0.45), m.y2 - head * Math.sin(angle + 0.45))
      ctx.closePath()
      ctx.fill()
    } else if (m.kind === 'circle') {
      ctx.beginPath()
      ctx.ellipse((m.x1 + m.x2) / 2, (m.y1 + m.y2) / 2, Math.abs(m.x2 - m.x1) / 2 || 1, Math.abs(m.y2 - m.y1) / 2 || 1, 0, 0, Math.PI * 2)
      ctx.stroke()
    } else {
      ctx.font = `600 ${line * 7}px system-ui, sans-serif`
      ctx.textBaseline = 'top'
      ctx.fillText(m.text, m.x, m.y)
    }
  }
  ctx.shadowBlur = 0
}

export default function Annotator({ image, onDone, onCancel }: { image: string; onDone: (png: string) => void; onCancel: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const img = useRef<HTMLImageElement | null>(null)
  const [marks, setMarks] = useState<Mark[]>([])
  const [drawing, setDrawing] = useState<Mark | null>(null)
  const [tool, setTool] = useState<Tool>('arrow')
  const [color, setColor] = useState(COLORS[0])
  const [typing, setTyping] = useState<{ x: number; y: number; left: number; top: number; text: string } | null>(null)

  useEffect(() => {
    const el = new Image()
    el.onload = () => {
      img.current = el
      canvas.current!.width = el.naturalWidth
      canvas.current!.height = el.naturalHeight
      draw(canvas.current!.getContext('2d')!, el, [])
    }
    el.src = `data:image/png;base64,${image}`
  }, [image])

  useEffect(() => {
    if (img.current) draw(canvas.current!.getContext('2d')!, img.current, drawing ? [...marks, drawing] : marks)
  }, [marks, drawing])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !typing) {
        e.stopPropagation()
        onCancel()
      }
      if (e.key === 'z' && (e.ctrlKey || e.metaKey) && !typing) setMarks((m) => m.slice(0, -1))
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [typing])

  // Mouse position in the picture's own pixels.
  const at = (e: React.MouseEvent) => {
    const rect = canvas.current!.getBoundingClientRect()
    return {
      x: ((e.clientX - rect.left) / rect.width) * canvas.current!.width,
      y: ((e.clientY - rect.top) / rect.height) * canvas.current!.height,
      left: e.clientX - rect.left,
      top: e.clientY - rect.top
    }
  }

  const down = (e: React.MouseEvent) => {
    const p = at(e)
    if (tool === 'text') {
      setTyping({ ...p, text: '' })
      return
    }
    setDrawing({ kind: tool, x1: p.x, y1: p.y, x2: p.x, y2: p.y, color })
  }
  const move = (e: React.MouseEvent) => {
    if (!drawing || drawing.kind === 'text') return
    const p = at(e)
    setDrawing({ ...drawing, x2: p.x, y2: p.y })
  }
  const up = () => {
    if (drawing && drawing.kind !== 'text' && Math.hypot(drawing.x2 - drawing.x1, drawing.y2 - drawing.y1) > 4) setMarks((m) => [...m, drawing])
    setDrawing(null)
  }
  const commitText = () => {
    if (typing?.text.trim()) setMarks((m) => [...m, { kind: 'text', x: typing.x, y: typing.y, text: typing.text.trim(), color }])
    setTyping(null)
  }

  return (
    <div className="modal-backdrop annotate-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="annotate">
        <div className="row">
          <strong>Mark up the screenshot</strong>
          <span className="spacer" />
          {(['arrow', 'circle', 'text'] as Tool[]).map((t) => (
            <button key={t} className={tool === t ? 'seg active' : 'seg'} onClick={() => setTool(t)}>
              {t === 'arrow' ? 'Arrow' : t === 'circle' ? 'Circle' : 'Text'}
            </button>
          ))}
          {COLORS.map((c) => (
            <button key={c} className={color === c ? 'swatch active' : 'swatch'} style={{ background: c }} title={c} onClick={() => setColor(c)} />
          ))}
          <button disabled={!marks.length} onClick={() => setMarks((m) => m.slice(0, -1))} title="Undo (Ctrl+Z)">
            Undo
          </button>
          <button onClick={onCancel}>Cancel</button>
          <button className="primary" onClick={() => onDone(canvas.current!.toDataURL('image/png').replace(/^data:image\/png;base64,/, ''))}>
            Done
          </button>
        </div>
        <div className="annotate-canvas">
          <canvas ref={canvas} onMouseDown={down} onMouseMove={move} onMouseUp={up} onMouseLeave={up} />
          {typing && (
            <Dictate>
              <input
                autoFocus
                className="annotate-text"
                style={{ left: typing.left, top: typing.top, color }}
                value={typing.text}
                placeholder="Type, then Enter"
                onChange={(e) => setTyping({ ...typing, text: e.target.value })}
                onKeyDown={(e) => {
                  e.stopPropagation()
                  if (e.key === 'Enter') commitText()
                  if (e.key === 'Escape') setTyping(null)
                }}
                onBlur={commitText}
              />
            </Dictate>
          )}
        </div>
      </div>
    </div>
  )
}
