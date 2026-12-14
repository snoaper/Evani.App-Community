// The short animation at the top of Settings › Evani Plus: one scene for each
// benefit (reach Evani from anywhere, share files, Link your PCs, its own mailbox), about 14
// seconds in all, then a still summary with Replay. It plays again every time
// the section opens (Settings mounts it afresh). Under reduced motion it shows
// the summary straight away. Drawn with SVG and CSS only (evaniPlus.css);
// scenes and timing: shared/plusBenefits.ts.

import { useEffect, useState } from 'react'
import { PLUS_BENEFITS, PLUS_NAME, plusSceneAt, type PlusScene } from '../../../shared/plusBenefits'
import { LINK_PREVIEW_LABEL, LINK_PREVIEW_TITLE } from '../../../shared/linkPreview'
import EvaniWordmark from './EvaniWordmark'
import '../evaniPlus.css'

const reducedMotion = (): boolean => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

// `startAt` (seconds) starts part-way through; test pages use it to show a given moment.
export default function PlusBenefits({ startAt = 0 }: { startAt?: number }) {
  const [run, setRun] = useState(0) // bumped by Replay
  const [scene, setScene] = useState<number | 'summary'>(() => (reducedMotion() ? 'summary' : plusSceneAt(startAt)))

  useEffect(() => {
    if (reducedMotion()) {
      setScene('summary')
      return
    }
    const t0 = performance.now() - (run ? 0 : startAt) * 1000
    const tick = () => {
      const s = plusSceneAt((performance.now() - t0) / 1000)
      setScene(s)
      if (s === 'summary') window.clearInterval(timer)
    }
    const timer = window.setInterval(tick, 150)
    tick()
    return () => window.clearInterval(timer)
  }, [run, startAt])

  const summary = scene === 'summary'
  const current = summary ? null : PLUS_BENEFITS[scene]
  return (
    <section className={`pb${summary ? ' pb-done' : ''}`} data-test="plus-benefits" data-scene={summary ? 'summary' : current!.scene} aria-label={`What ${PLUS_NAME} gives you`}>
      {current ? (
        <div className="pb-scene" key={`${run}-${current.scene}`} aria-live="polite">
          <div className="pb-art" aria-hidden="true">
            <SceneArt scene={current.scene} />
          </div>
          <div className="pb-words">
            <h3 className="pb-title">
              {current.title}
              {current.preview && <PreviewTag />}
            </h3>
            <p className="pb-line">{current.line}</p>
          </div>
        </div>
      ) : (
        <div className="pb-summary" key={`${run}-summary`}>
          <div className="pb-brand">
            <EvaniWordmark className="pb-mark" />
            <span className="pb-plus">Plus</span>
          </div>
          <ul className="pb-list">
            {PLUS_BENEFITS.map((b) => (
              <li key={b.scene}>
                <span className={`pb-dot pb-dot-${b.scene}`} aria-hidden="true" />
                <span>
                  <b>
                    {b.title}
                    {b.preview && <PreviewTag />}
                  </b>
                  <span className="pb-list-line">{b.line}</span>
                </span>
              </li>
            ))}
          </ul>
          <button type="button" className="pb-replay" data-test="plus-replay" onClick={() => setRun((r) => r + 1)}>
            ↻ Replay
          </button>
        </div>
      )}
      {current && (
        <ol className="pb-steps" aria-hidden="true">
          {PLUS_BENEFITS.map((b, i) => (
            <li key={b.scene} className={i === scene ? 'on' : i < (scene as number) ? 'past' : ''} />
          ))}
        </ol>
      )}
    </section>
  )
}

const PreviewTag = () => (
  <span className="pb-preview" title={LINK_PREVIEW_TITLE}>
    {LINK_PREVIEW_LABEL}
  </span>
)

// A phone and a computer, drawn in the same style for each scene.
const Phone = ({ x, y }: { x: number; y: number }) => (
  <g className="pb-dev" transform={`translate(${x} ${y})`}>
    <rect width="26" height="46" rx="5" />
    <rect className="pb-screen" x="3" y="6" width="20" height="32" rx="2" />
    <circle className="pb-ink" cx="13" cy="42" r="1.6" />
  </g>
)
const Computer = ({ x, y }: { x: number; y: number }) => (
  <g className="pb-dev" transform={`translate(${x} ${y})`}>
    <rect width="58" height="38" rx="4" />
    <rect className="pb-screen" x="4" y="4" width="50" height="28" rx="2" />
    <path className="pb-stand" d="M22 38 L20 46 H38 L36 38" />
  </g>
)

function SceneArt({ scene }: { scene: PlusScene }) {
  if (scene === 'anywhere')
    return (
      <svg viewBox="0 0 240 110" className="pb-svg pb-svg-anywhere">
        <g className="pb-globe">
          <circle cx="120" cy="55" r="34" />
          <ellipse cx="120" cy="55" rx="14" ry="34" />
          <path d="M86 55 H154 M91 38 H149 M91 72 H149" />
        </g>
        <Computer x={8} y={34} />
        <Phone x={204} y={32} />
        <path id="pb-arc" className="pb-arc" d="M204 48 C170 -6 70 -6 64 40" />
        <circle className="pb-ping" r="5">
          <animateMotion dur="1.8s" repeatCount="indefinite" keyPoints="0;1" keyTimes="0;1" calcMode="linear">
            <mpath href="#pb-arc" />
          </animateMotion>
        </circle>
        <circle className="pb-pin" cx="217" cy="22" r="4" />
      </svg>
    )
  if (scene === 'files')
    return (
      <svg viewBox="0 0 240 110" className="pb-svg pb-svg-files">
        <Phone x={20} y={34} />
        <Computer x={164} y={34} />
        <path className="pb-arc" d="M52 60 H156" />
        <g className="pb-file pb-file-a">
          <path d="M0 0 H14 L20 6 V26 H0 Z" />
          <path className="pb-fold" d="M14 0 V6 H20" />
        </g>
        <g className="pb-file pb-file-b">
          <rect width="22" height="18" rx="2" />
          <path className="pb-hill" d="M2 16 L9 8 L14 13 L17 10 L20 16 Z" />
        </g>
        <path className="pb-tick" d="M185 50 L191 56 L203 44" />
      </svg>
    )
  if (scene === 'link')
    return (
      <svg viewBox="0 0 240 110" className="pb-svg pb-svg-link">
        <Computer x={14} y={34} />
        <Computer x={168} y={34} />
        <path className="pb-arc" d="M76 54 H162" />
        <g className="pb-file pb-file-a">
          <path d="M0 0 H14 L20 6 V26 H0 Z" />
          <path className="pb-fold" d="M14 0 V6 H20" />
        </g>
        <path className="pb-cursor" d="M0 0 L0 15 L4 11.5 L7 18 L10 16.6 L7 10.4 L12 10 Z" />
      </svg>
    )
  return (
    <svg viewBox="0 0 240 110" className="pb-svg pb-svg-mail">
      <g className="pb-letter">
        <rect x="-18" y="-12" width="36" height="24" rx="3" />
        <path d="M-18 -10 L0 3 L18 -10" />
      </g>
      <g className="pb-box">
        <path d="M86 58 H154 V96 H86 Z" />
        <path className="pb-box-lip" d="M80 58 H160" />
      </g>
      <g className="pb-badge">
        <circle cx="154" cy="58" r="11" />
        <text x="154" y="62.5" textAnchor="middle">E</text>
      </g>
      <g className="pb-sorted">
        <rect x="178" y="30" width="44" height="7" rx="3.5" />
        <rect x="178" y="44" width="34" height="7" rx="3.5" />
        <rect x="178" y="58" width="40" height="7" rx="3.5" />
      </g>
    </svg>
  )
}
