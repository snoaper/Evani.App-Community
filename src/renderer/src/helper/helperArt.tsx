// The Evani helper's drawing: the Evani "?" as a sticker (helper.css colours it for each theme).
// A thick hot-pink "?" with an ink outline, a white die-cut rim and a hard offset shadow, the yellow
// dot from the Evani logo, googly eyes on the hook, and ink arms and legs with white hands and violet
// shoes. One inline SVG; every moving part is its own group with its pivot at the joint (helper.css
// sets transform-origin), and each pose is a data-state on the <svg>. Our own art (no borrowed sprites).

import type { CSSProperties } from 'react'

export type HelperPose = 'zipOpen' | 'climbOut' | 'jump' | 'wave' | 'walk' | 'climbEdge' | 'hop' | 'point' | 'exit' | 'idle'

// The "?" as one stroked line (round ends): outline, rim and shadow are the same line, wider.
const HOOK = 'M33 54 C33 22 89 18 89 50 C89 70 60 70 60 90 L60 100'
const DOT = { cx: 60, cy: 136 }

export const ART_W = 120
export const ART_H = 164

interface Props {
  pose: HelperPose
  angle?: number // the pointing arm, degrees (helperRoute.ts)
  look?: { x: number; y: number } // the pupils, -1..1 each way
  onEdge?: boolean // hanging on an edge: the free hand holds on
  className?: string
}

export function HelperFigure({ pose, angle = 0, look = { x: 0.6, y: 0 }, onEdge = false, className }: Props) {
  const style = { '--eh-angle': `${angle}deg`, '--eh-look-x': `${look.x * 2.4}px`, '--eh-look-y': `${look.y * 2.4}px` } as CSSProperties
  return (
    <svg className={`eh-svg${className ? ' ' + className : ''}`} viewBox={`0 0 ${ART_W} ${ART_H}`} data-state={pose} data-edge={onEdge ? '1' : undefined} style={style} aria-hidden="true" focusable="false">
      <g className="eh-all">
        {/* Sticker shadow and die-cut rim: the body's own shape, wider and offset. */}
        <g className="eh-shadow">
          <path d={HOOK} strokeWidth={40} />
          <circle cx={DOT.cx} cy={DOT.cy} r={15} />
        </g>
        <g className="eh-rim">
          <path d={HOOK} strokeWidth={48} />
          <circle cx={DOT.cx} cy={DOT.cy} r={19} />
        </g>

        {/* Legs hang from the dot; arms come out of the stem, drawn straight out and turned into a pose
            by helper.css. Each limb has the sticker's die-cut rim under its ink, so it reads on any background. */}
        <g className="eh-leg eh-leg-l">
          <path className="eh-lrim" d="M55 146 L51 157" />
          <ellipse className="eh-lrim" cx={47} cy={158} rx={9} ry={5.2} />
          <path d="M55 146 L51 157" />
          <ellipse cx={47} cy={158} rx={9} ry={5.2} />
        </g>
        <g className="eh-leg eh-leg-r">
          <path className="eh-lrim" d="M65 146 L69 157" />
          <ellipse className="eh-lrim" cx={73} cy={158} rx={9} ry={5.2} />
          <path d="M65 146 L69 157" />
          <ellipse cx={73} cy={158} rx={9} ry={5.2} />
        </g>
        <g className="eh-arm eh-arm-l">
          <path className="eh-lrim" d="M47 92 Q35 89 25 92" />
          <circle className="eh-lrim" cx={21} cy={92} r={7.2} />
          <path d="M47 92 Q35 89 25 92" />
          <circle cx={21} cy={92} r={7.2} />
        </g>
        <g className="eh-arm eh-arm-r">
          <path className="eh-lrim" d="M73 92 Q85 89 95 92" />
          <path className="eh-lrim eh-finger" d="M104 90.5 L112 90.5" />
          <circle className="eh-lrim" cx={99} cy={92} r={7.2} />
          <path d="M73 92 Q85 89 95 92" />
          <path className="eh-finger" d="M104 90.5 L112 90.5" />
          <circle cx={99} cy={92} r={7.2} />
        </g>

        <g className="eh-body">
          <path className="eh-ink" d={HOOK} strokeWidth={40} />
          <path className="eh-fill" d={HOOK} strokeWidth={30} />
          {/* Sticker shine on the hook. */}
          <path className="eh-shine" d="M30 46 C31 34 39 26 48 22" />
          <g className="eh-face">
            <g className="eh-eyes">
              <g className="eh-eye">
                <ellipse className="eh-white" cx={50} cy={27} rx={8.6} ry={10} />
                <g className="eh-pupil">
                  <circle cx={51.5} cy={28.5} r={4.4} />
                  <circle className="eh-glint" cx={53} cy={26.6} r={1.5} />
                </g>
              </g>
              <g className="eh-eye">
                <ellipse className="eh-white" cx={70} cy={26} rx={8.6} ry={10} />
                <g className="eh-pupil">
                  <circle cx={71.5} cy={27.5} r={4.4} />
                  <circle className="eh-glint" cx={73} cy={25.6} r={1.5} />
                </g>
              </g>
            </g>
            {/* Happy eyes (waving, clicked): two little arches in place of the round ones. */}
            <g className="eh-happy">
              <path d="M43 30 Q50 20 57 30" />
              <path d="M63 29 Q70 19 77 29" />
            </g>
            <path className="eh-mouth" d="M56 39.5 Q61 44 66 39.5" />
          </g>
        </g>

        <g className="eh-dot">
          <circle cx={DOT.cx} cy={DOT.cy} r={12.5} />
          <path className="eh-dot-shine" d="M53 131 Q55 127 59 126" />
        </g>
      </g>
    </svg>
  )
}

// The tiny zipper it climbs out of: blue tape, two rows of teeth that part, a dark gap that opens
// behind the yellow pull tab.
const TEETH = Array.from({ length: 11 }, (_, i) => 10 + i * 8)

export function HelperZipper({ state }: { state: 'open' | 'close' }) {
  return (
    <svg className="eh-zipsvg" viewBox="0 0 104 30" data-zip={state} aria-hidden="true" focusable="false">
      <rect className="eh-zip-rim" x={0} y={2} width={104} height={26} rx={13} />
      <rect className="eh-zip-tape" x={3} y={5} width={98} height={20} rx={10} />
      <g className="eh-zip-gap">
        <ellipse cx={52} cy={15} rx={44} ry={4.6} />
      </g>
      <g className="eh-zip-teeth eh-zip-top">
        {TEETH.map((x) => (
          <rect key={`t${x}`} x={x} y={8.5} width={4.6} height={5.2} rx={1.2} />
        ))}
      </g>
      <g className="eh-zip-teeth eh-zip-bottom">
        {TEETH.map((x) => (
          <rect key={`b${x}`} x={x + 4} y={16.3} width={4.6} height={5.2} rx={1.2} />
        ))}
      </g>
      <g className="eh-zip-tab">
        <rect x={-1} y={5.5} width={11} height={19} rx={3} />
        <rect className="eh-zip-pull" x={1} y={19} width={7} height={11} rx={3.5} />
        <circle className="eh-zip-hole" cx={4.5} cy={26} r={1.5} />
      </g>
    </svg>
  )
}
