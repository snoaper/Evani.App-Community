// What's New panel (opened by the sidebar's What's New button, whatsNewStore.ts): every version,
// newest first, with its date and plain-language notes. An entry with a motion graphic shows it as a
// muted video with controls and a poster; an entry without one is text only. Mounted once, in App.

import { useEffect } from 'react'
import { compareVersions, mediaUrl, type ChangelogEntry } from '../../../shared/changelog'
import { closeWhatsNew, useWhatsNewEntries, useWhatsNewOpen, whatsNewSeenBefore } from '../whatsNewStore'
import '../whatsNew.css'

const MEDIA_BASE = new URL('whats-new/', document.baseURI).href

function niceDate(day: string): string {
  const d = new Date(`${day}T12:00:00`)
  return Number.isNaN(d.getTime()) ? day : d.toLocaleDateString('en', { year: 'numeric', month: 'long', day: 'numeric' })
}

export default function WhatsNewDialog() {
  const open = useWhatsNewOpen()
  return open ? <Panel /> : null
}

function Panel() {
  const entries = useWhatsNewEntries()
  const seen = whatsNewSeenBefore()
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && closeWhatsNew()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  return (
    <div className="modal-backdrop" onMouseDown={closeWhatsNew}>
      <div className="modal wn-modal" role="dialog" aria-label="What's New" data-test="whatsnew-dialog" onMouseDown={(e) => e.stopPropagation()}>
        <div className="wn-head">
          <h2>What’s New</h2>
          <button className="icon-button" aria-label="Close What’s New" title="Close" onClick={closeWhatsNew}>
            ✕
          </button>
        </div>
        <div className="wn-list">
          {entries.map((e, i) => (
            // Nothing seen yet (first time): only the newest is tagged, not the whole history.
            <Entry key={e.version} entry={e} isNew={seen ? compareVersions(e.version, seen) > 0 : i === 0} />
          ))}
        </div>
      </div>
    </div>
  )
}

function Entry({ entry, isNew }: { entry: ChangelogEntry; isNew: boolean }) {
  const m = entry.media
  return (
    <section className="wn-entry" data-test="whatsnew-entry" data-version={entry.version}>
      <div className="wn-entry-head">
        <span className="wn-version">{entry.upcoming ? 'Next update' : `Version ${entry.version}`}</span>
        {isNew && <span className="wn-new">New</span>}
        <span className="wn-date">
          {entry.upcoming ? 'Work so far, ' : ''}
          {niceDate(entry.date)}
        </span>
      </div>
      <h3>{entry.title}</h3>
      {m && (
        <video
          className="wn-video"
          data-test="whatsnew-video"
          src={mediaUrl(MEDIA_BASE, m.file)}
          poster={m.poster ? mediaUrl(MEDIA_BASE, m.poster) : undefined}
          controls
          muted
          playsInline
          preload="metadata"
        />
      )}
      <ul>
        {entry.notes.map((n, i) => (
          <li key={i}>{n}</li>
        ))}
      </ul>
    </section>
  )
}
