// "How to upload": the Evani library's instruction packet, in plain words. There's
// no upload form anywhere: you fill in the template and send it to the project's
// orchestrator, which checks the folder (evani_publish_check) and raises a Publish
// card; only your click on that card uploads. The guide is built from the same
// rulebook the app and the server check with (platform/protocol/uploadGuide.ts),
// so it can't drift. Copy copies the template; "Put in the message box" hands it
// to the chat's message box (ChatPanel listens for 'vibedeck:compose') and never sends.

import { useEffect, useState } from 'react'
import { UPLOAD_TEMPLATE, uploadGuide } from '../../../../platform/protocol/uploadGuide'
import type { Sort } from '../../../../platform/protocol/uploadRules'
import '../website.css'

const GUIDE = uploadGuide()

// Only two things are published: biomes (with their engines, HUD and code inside) and
// model assets. The guide lists just those two; the older sorts keep a name for safety.
const TAB: Record<Sort, string> = {
  biome: 'Playground',
  engine: 'Engine (older items only)',
  codepack: 'Code Pack (older items only)',
  art: 'Asset (a model or model pack)'
}

// "**biome**" in the guide's lines: bold, without Markdown.
function Bold({ text }: { text: string }) {
  return (
    <>
      {text.split('**').map((part, i) => (i % 2 ? <b key={i}>{part}</b> : <span key={i}>{part}</span>))}
    </>
  )
}

export default function EvaniHowToUpload({ projectId, projectName, onClose }: { projectId?: string; projectName?: string; onClose: () => void }) {
  const [sort, setSort] = useState<Sort>('biome')
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null)
  const k = GUIDE.kinds.find((g) => g.sort === sort) ?? GUIDE.kinds[0]

  useEffect(() => {
    // Esc closes only this panel, not Settings underneath it (marked handled, first).
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(UPLOAD_TEMPLATE)
      setNote({ text: 'Copied. Paste it into the orchestrator’s message box, fill it in, then send.' })
    } catch {
      setNote({ text: 'Couldn’t copy here. Select the template and copy it instead.', bad: true })
    }
  }

  const putInMessageBox = () => {
    if (!projectId) return
    window.dispatchEvent(new CustomEvent('vibedeck:compose', { detail: { projectId, text: UPLOAD_TEMPLATE } }))
    setNote({ text: `Put in ${projectName ? `${projectName}’s` : 'the'} orchestrator’s message box. Fill in Name and Folder (and the rest if you can), then send it. Nothing is sent until you do.` })
  }

  return (
    <div className="modal-backdrop evani-howto-backdrop" onMouseDown={onClose}>
      <div className="modal evani-howto" role="dialog" aria-modal="true" aria-label="How to upload" onMouseDown={(e) => e.stopPropagation()}>
        <div className="evani-howto-head">
          <h2>How to upload to the Evani library</h2>
          <button className="icon-button" title="Close" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="evani-howto-body">
          <p>{GUIDE.intro}</p>
          <section>
            <div className="evani-howto-label">The one rule: playgrounds and assets only</div>
            <ul>
              {GUIDE.onlyRule.map((s) => (
                <li key={s}>
                  <Bold text={s} />
                </li>
              ))}
            </ul>
          </section>
          <p className="evani-howto-open">{GUIDE.open}</p>
          <ul className="evani-howto-whose">
            {GUIDE.whose.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
          <ol className="evani-howto-steps">
            {GUIDE.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>

          <section className="evani-howto-template">
            <div className="evani-howto-label">The template</div>
            <pre className="mono">{UPLOAD_TEMPLATE}</pre>
            <div className="row wrap evani-howto-buttons">
              <button onClick={() => void copy()}>Copy</button>
              {projectId && (
                <button className="primary" onClick={putInMessageBox} title="Puts the template in this project’s message box. It isn’t sent.">
                  Put in the message box
                </button>
              )}
            </div>
            {note && <div className={note.bad ? 'error-line evani-howto-note' : 'info-line evani-howto-note'}>{note.text}</div>}
          </section>

          <section>
            <div className="evani-howto-label">Every item needs</div>
            <ul>
              {GUIDE.everyItem.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ul>
          </section>

          <section>
            <div className="evani-howto-label">What kind is it?</div>
            <ul className="evani-howto-kindlist">
              {GUIDE.whatGoesWhere.map((s) => (
                <li key={s}>
                  <Bold text={s} />
                </li>
              ))}
            </ul>
            <p className="evani-howto-onekind">{GUIDE.oneKind}</p>
            <p className="muted small">Pick it by what it does, in this order:</p>
            <ol>
              {GUIDE.decision.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ol>
            <p className="muted small">{GUIDE.usesRule}</p>
            <p className="muted small">The agent picks the kind with a one-line reason and you confirm it on the card; Evani checks it against the code:</p>
            <ul>
              {GUIDE.detection.map((s) => (
                <li key={s}>
                  <Bold text={s} />
                </li>
              ))}
            </ul>
          </section>

          <section>
            <div className="evani-howto-label">What a playground includes</div>
            <ul>
              {GUIDE.includes.map((s) => (
                <li key={s}>
                  <Bold text={s} />
                </li>
              ))}
            </ul>
          </section>

          <section>
            <div className="evani-howto-label">How big can a playground be?</div>
            <ul>
              {GUIDE.size.map((s) => (
                <li key={s}>
                  <Bold text={s} />
                </li>
              ))}
            </ul>
          </section>

          <section className="evani-howto-kinds">
            <div className="row evani-howto-tabs" role="tablist" aria-label="How to upload each kind">
              {GUIDE.kinds.map((g) => (
                <button key={g.sort} role="tab" aria-selected={g.sort === sort} className={g.sort === sort ? 'on' : ''} title={`How to upload: ${g.short}`} onClick={() => setSort(g.sort)}>
                  {TAB[g.sort]}
                </button>
              ))}
            </div>
            <p>
              {k.what} <span className="muted">For example: {k.examples}.</span>
            </p>
            <p className="evani-howto-nothere">{k.notHere}</p>
            <ul>
              {k.lines.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ul>
            <div className="evani-howto-label">Checklist</div>
            <ul className="evani-howto-checklist">
              {k.checklist.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ul>
            <div className="evani-howto-label">Example folder</div>
            <pre className="mono">{k.layout.join('\n')}</pre>
          </section>

          <section>
            <div className="evani-howto-label">Never allowed</div>
            <ul>
              {GUIDE.neverAllowed.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ul>
          </section>

          <p className="evani-howto-unlisted">{GUIDE.unlisted}</p>
        </div>
      </div>
    </div>
  )
}
