// "What to check" on a card (src/shared/cardFiles.ts; chosen by src/main/cardFiles.ts):
// the files on this computer it asks you to look at or listen to. Each row:
//   Play            audio and video play right on the card (Evani.App's own player)
//   Open            web pages (.html) are served from this computer and open in the Browser tab
//                   ("Open in Browser tab"); pictures the window can draw in the same viewer as the Open buttons in
//                   the conversation (ArtifactViewer); other pictures and models in the Viewer
//                   tab; documents, web pages, PDFs and media the player can't play in the
//                   system's own app
//   Show in folder  File Explorer with it selected
// and "Open folder" for the folder they share. The first few are shown, the
// rest behind "+N more".
// Every button opens what is there NOW (src/shared/cardTarget.ts, asked when the card is shown and again
// on each click): the helper's own copy while its change isn't in the project folder, else the project's
// version; a file that is gone says so instead of a button that does nothing, and a page that is one of
// Evani.App's tabs opens that tab. Why something didn't open shows under the list (CardNoticeLine.tsx).

import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { CARD_FILES_SHOWN, canOpenFile, canPlayFile, cardFileDetail, folderLabel, type CardFile, type CardFiles } from '../../../shared/cardFiles'
import { isInlineImage } from '../../../shared/fileKinds'
import { isClearedText } from '../../../shared/clearedPicture'
import { encodeRelPath } from '../../../shared/viewer'
import { isHtmlFile } from './CardLinks'
import { api, errorText } from '../util'
import { targetsNote, type CardTargets } from '../../../shared/cardTarget'
import { openCardPage, openCardTab, type CardNotice } from '../cardOpen'
import { openProjectTab } from '../projectTabOpen'
import { useCustomTabs } from '../customTabsStore'
import CardNoticeLine from './CardNoticeLine'
import { assetBase } from '../viewer/urls'
import { requestViewerOpen } from '../viewer/openRequest'
import ArtifactViewer, { type Viewing } from './ArtifactViewer'

const ICONS: Record<CardFile['kind'], string> = {
  video: '▶',
  audio: '♪',
  image: '▣',
  model: '◆',
  web: '◎',
  pdf: '▤',
  doc: '▤',
  text: '≡',
  code: '‹›'
}

const expandedCards = new Set<string>() // cards with "+N more" open, by request id

export default function CardFilesList({ askId, projectId, outputs, title = 'What to check' }: { askId: string; projectId: string; outputs: CardFiles; title?: string }) {
  const [expanded, setExpandedState] = useState(() => expandedCards.has(askId))
  const setExpanded = (open: boolean) => {
    if (open) expandedCards.add(askId)
    else expandedCards.delete(askId)
    setExpandedState(open)
  }
  const [playing, setPlaying] = useState<string | null>(null)
  const [base, setBase] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [viewing, setViewing] = useState<Viewing | null>(null)
  const [notice, setNotice] = useState<CardNotice | null>(null)
  const [targets, setTargets] = useState<CardTargets | null>(null)
  const customTabs = useCustomTabs()
  useEffect(() => {
    if (playing && !base) assetBase().then(setBase, (e) => setError(errorText(e)))
  }, [playing])
  // Where the files are now: when the card is shown, and again on each click (refresh below). No timer.
  const refresh = () =>
    api
      .cardTargets(askId)
      .then((t) => (setTargets(t), t))
      .catch(() => null)
  useEffect(() => {
    void refresh()
  }, [askId])
  // One of Evani.App's tabs, by its manifest id or name, among the tabs installed here.
  const tabFor = (page: { id: string; name: string }) => customTabs.find((v) => v.id === page.id || v.name === page.name)?.key ?? null

  const files = outputs.files
  if (!files.length) return null
  const shown = expanded ? files : files.slice(0, CARD_FILES_SHOWN)
  const more = files.length - shown.length

  const run = (fn: () => Promise<void>) => {
    setError('')
    setNotice(null)
    fn()
      .catch((e) => setError(errorText(e)))
      .finally(() => void refresh())
  }
  const open = (f: CardFile) =>
    run(async () => {
      // A web page is served from where it is now and shown in the Browser tab (file:// comes up blank); one of
      // Evani.App's tab pages opens its tab instead (cardOpen.ts).
      if (isHtmlFile(f.path)) setNotice(await openCardPage(projectId, f.path, tabFor))
      // A picture opens the way it does under an agent's step: the same checks, the same viewer.
      else if (f.kind === 'image' && isInlineImage(f.path)) {
        const r = await api.artifactOpen(projectId, { path: f.path })
        if (r.action === 'image') setViewing({ kind: 'image', src: r.src, name: r.name })
        else if (r.action === 'error' && isClearedText(r.message)) setViewing({ kind: 'image', src: '', name: f.name, cleared: true })
        else if (r.action === 'error') setError(r.message)
      } else if (f.viewer) {
        const outcome = await openProjectTab(projectId, 'viewer')
        if (outcome === 'opened') setTimeout(() => requestViewerOpen(projectId, f.path), 60)
        else setNotice(await openCardTab(projectId, 'viewer'))
      } else await api.cardFileOpen(projectId, f.path)
    })

  return (
    <div className="card-files" aria-label={title}>
      <div className="card-files-head">
        <span className="card-files-title">{title}</span>
        <span className="muted small ellipsis" title={folderLabel(outputs.folder)}>
          in {folderLabel(outputs.folder)}
        </span>
        <span className="spacer" />
        {targets?.folder !== 'missing' && (
          <button type="button" className="text-button" title="Open this folder in File Explorer" onClick={() => run(() => api.cardFolderOpen(projectId, outputs.folder))}>
            Open folder
          </button>
        )}
      </div>
      {targetsNote(targets) && <div className="card-files-note muted">{targetsNote(targets)}</div>}
      {shown.map((f) => {
        const playable = (f.kind === 'audio' || f.kind === 'video') && canPlayFile(f.path)
        const at = targets?.files.find((t) => t.path === f.path)
        const gone = at?.where === 'missing'
        // A file that is gone keeps its buttons, greyed out, beside "Not there any more" (the owner's default, 2026-11-15).
        const openable = !!f.viewer || canOpenFile(f.path)
        const isPlaying = playing === f.path
        const tabPage = at?.tab
        return (
          <div key={f.path} className="card-file">
            <div className="card-file-row">
              <span className={`card-file-icon ${f.kind}`} aria-hidden>
                {ICONS[f.kind]}
              </span>
              <span className="card-file-text">
                <span className="card-file-name ellipsis" title={f.path}>
                  {f.name}
                </span>
                <span className="card-file-detail muted small ellipsis">{cardFileDetail(f)}</span>
              </span>
              {gone && (
                <span className="card-file-gone muted" title="It was removed or moved after the work finished">
                  Not there any more
                </span>
              )}
              {playable && !gone && (
                <button type="button" className={isPlaying ? 'active' : undefined} title={isPlaying ? 'Close the player' : 'Play it here'} onClick={() => setPlaying(isPlaying ? null : f.path)}>
                  {isPlaying ? 'Close' : 'Play'}
                </button>
              )}
              {openable && (
                <button
                  type="button"
                  disabled={gone}
                  data-testid="card-file-open"
                  title={gone ? "It couldn't be found: it was removed or moved after the work finished" : tabPage ? `This page is Evani.App's ${tabPage.name} tab: open it there` : isHtmlFile(f.path) ? 'Serve it from this computer and open it in the Browser tab' : f.kind === 'image' && isInlineImage(f.path) ? 'Look at this picture here in Evani.App' : f.viewer ? 'Open it in the Viewer tab' : "Open it with this computer's app for it"}
                  onClick={() => open(f)}
                >
                  {tabPage ? 'Open its tab' : isHtmlFile(f.path) ? 'Open in Browser tab' : 'Open'}
                </button>
              )}
              <button type="button" disabled={gone} title={gone ? "It couldn't be found, so there's no folder to show it in" : 'Show it in File Explorer'} onClick={() => run(() => api.cardFileReveal(projectId, f.path))}>
                Show in folder
              </button>
            </div>
            {isPlaying && base && (
              <div className="card-file-player">
                {f.kind === 'video' ? (
                  <video controls autoPlay preload="metadata" src={`${base}/m/${projectId}/${encodeRelPath(f.path)}`} />
                ) : (
                  <audio controls autoPlay preload="metadata" src={`${base}/m/${projectId}/${encodeRelPath(f.path)}`} />
                )}
              </div>
            )}
          </div>
        )
      })}
      {(more > 0 || expanded) && files.length > CARD_FILES_SHOWN && (
        <button type="button" className="text-button card-files-more" onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Show fewer' : `+${more} more`}
        </button>
      )}
      {error && <div className="error-line">{error}</div>}
      <CardNoticeLine notice={notice} onChange={setNotice} />
      {viewing && createPortal(<ArtifactViewer viewing={viewing} onClose={() => setViewing(null)} />, document.body)}
    </div>
  )
}
