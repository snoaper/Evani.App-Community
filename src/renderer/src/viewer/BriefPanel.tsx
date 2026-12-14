// "What you're reviewing": above the picture or model in the review screen, in
// plain words: what this is, which piece of work made it (with a link to that
// conversation) and what to check. Written once per version of the file by a
// cheap Claude call (src/main/assetBrief.ts); ↻ writes it again. When the file
// has a before/after partner beside it, "Compare with before" shows both.

import { useEffect, useState } from 'react'
import type { Project } from '../../../shared/types'
import { briefCostLine, type BeforeAfter } from '../../../shared/assetBrief'
import type { AssetEntry } from '../../../shared/viewer'
import { openTranscript } from '../transcriptStore'
import { briefEntry, requestBrief, useBriefVersion, type BriefPicture } from './briefs'
import { ago } from './format'

interface Props {
  project: Project
  asset: AssetEntry
  picture: () => Promise<BriefPicture | null>
  pair?: BeforeAfter | null
  comparing: boolean
  onCompare: () => void
}

const COLLAPSED_KEY = 'viewerBriefCollapsed'

export default function BriefPanel({ project, asset, picture, pair, comparing, onCompare }: Props) {
  useBriefVersion()
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSED_KEY) === '1')
  const entry = briefEntry(project.id, asset)
  const brief = entry?.brief

  // Opened for review: write the note if there isn't one for this version.
  useEffect(() => {
    requestBrief(project.id, asset, picture)
  }, [project.id, asset.path, asset.mtimeMs, asset.size])

  const toggle = () => {
    localStorage.setItem(COLLAPSED_KEY, collapsed ? '0' : '1')
    setCollapsed(!collapsed)
  }
  const again = () => requestBrief(project.id, asset, picture, true)
  const origin = brief?.origin
  const openThread = () => origin && openTranscript(project, { ...(origin.sessionId ? { sessionId: origin.sessionId } : {}), ...(origin.agentId ? { agentId: origin.agentId } : {}) })

  const compareButton = pair && (
    <button className={comparing ? 'seg active' : 'seg'} onClick={onCompare} title={`Show this next to its "${pair.side === 'after' ? 'before' : 'after'}" picture`}>
      {comparing ? 'Comparing' : `Compare with ${pair.side === 'after' ? 'before' : 'after'}`}
    </button>
  )

  return (
    <div className={collapsed ? 'brief-panel collapsed' : 'brief-panel'}>
      <div className="brief-head">
        <button className="text-button brief-toggle" onClick={toggle} title={collapsed ? 'Show the note' : 'Hide the note'}>
          {collapsed ? '▸' : '▾'} What you're reviewing
        </button>
        {collapsed && brief && <span className="ellipsis muted small">{brief.what}</span>}
        <span className="spacer" />
        {compareButton}
        {entry?.loading ? (
          <span className="muted small">Working it out…</span>
        ) : (
          <button
            className="icon-button small"
            onClick={again}
            title={`${brief ? `${briefCostLine(brief)}, ${ago(brief.at)}.\n` : ''}Write this note again (one more short Claude call).`}
          >
            ↻
          </button>
        )}
      </div>
      {!collapsed && (
        <div className="brief-body">
          {!brief && entry?.loading && <p className="muted small brief-wait">Looking at the file and the work that made it…</p>}
          {!brief && entry?.error && (
            <p className="error-line small">
              Couldn't write a note: {entry.error}{' '}
              <button className="text-button link" onClick={again}>
                Try again
              </button>
            </p>
          )}
          {brief && (
            <>
              <div className="brief-row">
                <span className="brief-label">What this is</span>
                <span>{brief.what}</span>
              </div>
              <div className="brief-row">
                <span className="brief-label">Why you're seeing it</span>
                <span>
                  {brief.why}
                  {origin && (
                    <>
                      {' '}
                      <button className="text-button link" onClick={openThread} title={`Open the conversation: ${origin.title}`}>
                        {brief.task ? `Open “${brief.task}”` : 'Open the conversation'}
                      </button>
                      {origin.time ? <span className="muted small"> · {ago(origin.time)}</span> : null}
                    </>
                  )}
                  {!origin && brief.commit && <span className="muted small"> · last saved {ago(brief.commit.time)}</span>}
                </span>
              </div>
              {brief.checks.length > 0 && (
                <div className="brief-row">
                  <span className="brief-label">What to check</span>
                  <ul className="brief-checks">
                    {brief.checks.map((c, i) => (
                      <li key={i}>{c}</li>
                    ))}
                  </ul>
                </div>
              )}
              {entry?.error && <p className="error-line small">Couldn't write it again: {entry.error}</p>}
            </>
          )}
        </div>
      )}
    </div>
  )
}
