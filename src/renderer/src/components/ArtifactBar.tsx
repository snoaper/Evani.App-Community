// "Open" beside the things agents made, under a row of steps in the conversation:
// pictures, videos, web pages (an HTML file or an address on this computer) and
// documents. They are found in the chat's saved tool calls and results
// (src/shared/artifacts.ts), and for a worker (an Agent step) in its saved
// transcript, so they're there again after a reload or restart.
//
// Nothing opens by itself: a click asks the main process (artifactsControl.ts),
// which checks the file or address again and answers with what to show:
//   a page             the Browser tab, served from this computer (htmlServeCore.ts); a
//                      "Locked-down preview" button beside it opens ArtifactFrameViewer.tsx
//                      (no internet, no logins)
//   an address         the Browser tab        a picture / video   the viewer below
//   a .md file         the reader (MarkdownReader.tsx), as formatted text
//   a document         the computer's own app (documents, pictures and sound only)
//   a file outside the project: the computer's own app (a page: the Browser tab)
//   a file that could run (exe, bat, ps1, js, lnk...): shown in File Explorer, never run
// A missing file gets a plain sentence, nothing else.
//
// A helper's files are kept with the conversation (src/main/keptPicturesCore.ts): Open, Open in Browser tab and
// Locked-down preview show the file while it is there and that copy once it is gone, so they still open after the
// helper removed its work folder. A file with neither gets no chip at all, and neither does a working file the clean-up
// will remove; a main-chat file shows only once the main process has seen it is there. When none is left the strip
// isn't drawn (the owner's rule of 2026-11-13, REPO-17: src/shared/chipVisibility.ts).

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ARTIFACT_ICONS,
  ARTIFACT_MESSAGES,
  artifactsFromTools,
  keptSkipNote,
  mergeArtifacts,
  openButtonHint,
  openButtonText,
  workerIdOf,
  type Artifact,
  type ToolLike
} from '../../../shared/artifacts'
import { pathsToCheck, presenceKey, visibleArtifacts } from '../../../shared/chipVisibility'
import { isClearedText } from '../../../shared/clearedPicture'
import { openArtifactViewer } from '../artifactViewerHost'
import { openInBrowserTab } from '../browserStore'
import { api, errorText } from '../util'
import { openHtmlInBrowserTab } from './CardLinks'
import ArtifactViewer, { type Viewing } from './ArtifactViewer'
import MarkdownReader, { type Reading } from './MarkdownReader'
import '../artifacts.css'

const SHOWN = 6
const POLL_MS = 10_000

// What each worker made, as last read, by project and worker: a row drawn again
// (scrolled back on screen, or the chat opened again) shows its bar at once at
// its full height instead of popping it in a moment later and moving the chat.
const workerArtifacts = new Map<string, Artifact[]>()
const WORKERS_KEPT = 400

// Whether a main-chat file is there, as last checked, by project and path: a row drawn again shows its chips at once,
// then checks again in the background (a file can go at any time).
const presence = new Map<string, boolean>()
const PRESENCE_KEPT = 2000
function notePresence(projectId: string, path: string, there: boolean): void {
  const k = presenceKey(projectId, path)
  presence.delete(k)
  presence.set(k, there)
  while (presence.size > PRESENCE_KEPT) presence.delete(presence.keys().next().value!)
}

export default memo(function ArtifactBar({ projectId, root, tools }: { projectId: string; root: string; tools: ToolLike[] }) {
  const local = useMemo(() => artifactsFromTools(tools, root), [tools, root])
  // The workers these steps started: what they made comes from their own saved transcripts.
  const workerIds = useMemo(() => [...new Set(tools.map(workerIdOf).filter((x): x is string => !!x))], [tools])
  const [fromWorkers, setFromWorkers] = useState<Record<string, Artifact[]>>(() =>
    Object.fromEntries(workerIds.flatMap((id) => (workerArtifacts.has(`${projectId}:${id}`) ? [[id, workerArtifacts.get(`${projectId}:${id}`)!]] : [])))
  )
  const [all, setAll] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [note, setNote] = useState('')
  // Chips found gone by a click (a helper's list says so itself: Artifact.gone): they go from the strip.
  const [goneKeys, setGoneKeys] = useState<ReadonlySet<string>>(() => new Set())
  const [, setChecked] = useState(0) // a presence check came back: draw again
  const [viewing, setViewing] = useState<Viewing | null>(null)
  // A document being read, and where it was opened from (a helper's file: that helper): its comments go back there.
  const [reading, setReading] = useState<{ reading: Reading; agentId?: string } | null>(null)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => {
    if (!workerIds.length) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    const load = async () => {
      let again = false
      for (const id of workerIds) {
        const r = await api.artifactsOfWorker(projectId, id).catch(() => null)
        if (stopped || !r) continue
        workerArtifacts.delete(`${projectId}:${id}`)
        workerArtifacts.set(`${projectId}:${id}`, r.artifacts)
        while (workerArtifacts.size > WORKERS_KEPT) workerArtifacts.delete(workerArtifacts.keys().next().value!)
        setFromWorkers((prev) => (JSON.stringify(prev[id]) === JSON.stringify(r.artifacts) ? prev : { ...prev, [id]: r.artifacts }))
        if (r.running) again = true
      }
      if (again && !stopped) timer = setTimeout(load, POLL_MS)
    }
    void load()
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
    }
  }, [projectId, workerIds.join(',')])

  const artifacts = useMemo(() => {
    const ofWorkers = workerIds.map((id) => fromWorkers[id] ?? [])
    // The same picture named in the chat (the helper's report) and in its transcript: the helper's entry wins, as it
    // knows the kept copy and whether the file is gone. The order stays the chat's.
    const byKey = new Map(ofWorkers.flat().map((a) => [a.key, a] as const))
    return mergeArtifacts(local, ...ofWorkers).map((a) => byKey.get(a.key) ?? a)
  }, [local, fromWorkers, workerIds.join(',')])

  // The main chat's own files: asked about once per change of the list, and again each time the row is drawn.
  useEffect(() => {
    const paths = pathsToCheck(artifacts, () => undefined)
    if (!paths.length || !api.artifactsPresent) return
    let stopped = false
    void api
      .artifactsPresent(projectId, paths)
      .then((there) => {
        if (stopped || !Array.isArray(there)) return
        paths.forEach((p, i) => notePresence(projectId, p, there[i] === true))
        setChecked((n) => n + 1)
      })
      .catch(() => undefined)
    return () => {
      stopped = true
    }
  }, [projectId, artifacts.map((a) => a.key).join('|')])

  const open = useCallback(
    async (a: Artifact) => {
      setNote('')
      if (a.gone && !a.kept) return
      // A page an agent wrote: served from this computer and shown in the Browser tab (file:// and the
      // locked-down viewer both come up blank for pages that use modules or fetch). The viewer stays one click away.
      if (a.kind === 'page' && a.path) {
        setBusy(a.key)
        try {
          await openHtmlInBrowserTab(projectId, a.path, a.worker)
        } catch (e) {
          if (alive.current) setNote(errorText(e))
        } finally {
          if (alive.current) setBusy(null)
        }
        return
      }
      setBusy(a.key)
      try {
        const r = await api.artifactOpen(projectId, a.url ? { url: a.url } : { path: a.path, ...(a.worker ? { worker: a.worker } : {}) })
        if (!alive.current) return
        if (r.action === 'error' && r.gone) {
          // The file is gone and no copy was kept: its chip just goes (REPO-17), with no note.
          console.warn(`[artifacts] file no longer available, chip hidden: ${a.path ?? a.label}`)
          if (a.path && !a.worker) notePresence(projectId, a.path, false)
          setGoneKeys((prev) => (prev.has(a.key) ? prev : new Set(prev).add(a.key)))
          return
        }
        if (r.action === 'browser') openInBrowserTab(r.url, projectId)
        else if (r.action === 'image' || r.action === 'video' || r.action === 'audio') setViewing({ kind: r.action, src: r.src, name: r.name })
        else if (r.action === 'markdown') setReading({ reading: { name: r.name, text: r.text, clipped: r.clipped, ...(a.path ? { path: a.path } : {}) }, ...(a.worker ? { agentId: a.worker } : {}) })
        else if (r.action === 'system') setNote(`Opened ${r.name} with the app on your computer.`)
        else if (r.action === 'folder') setNote(`Showed ${r.name} in File Explorer. Evani.App doesn't run this kind of file.`)
        else if (r.action === 'error' && isClearedText(r.message)) setViewing({ kind: 'image', src: '', name: a.label, cleared: true })
        else setNote(r.message)
      } catch {
        if (alive.current) setNote(ARTIFACT_MESSAGES.failed)
      } finally {
        if (alive.current) setBusy(null)
      }
    },
    [projectId]
  )

  // Only what can be opened and stays; none left: no strip at all (and no gap), the steps line stays as it is.
  const visible = visibleArtifacts(artifacts, (p) => presence.get(presenceKey(projectId, p)), goneKeys)
  if (!visible.length && !viewing && !reading) return null
  // The newest first matter most: the last few made.
  const shown = all ? visible : visible.slice(-SHOWN)
  const hidden = visible.length - shown.length

  return (
    <div className="artifact-bar" aria-label="Things made">
      {hidden > 0 && (
        <button className="text-button artifact-more" onClick={() => setAll(true)} title="Show the earlier ones too">
          +{hidden} earlier
        </button>
      )}
      {shown.map((a) => {
        const skipNote = !a.kept ? keptSkipNote(a) : ''
        return (
        <span key={a.key} className={`artifact ${a.kind}`} data-test="artifact">
          <span className="artifact-icon" aria-hidden>
            {ARTIFACT_ICONS[a.kind]}
          </span>
          <span className="artifact-name ellipsis" title={a.url ?? a.path}>
            {a.label}
          </span>
          <button
            className="artifact-open"
            disabled={busy === a.key}
            title={openButtonHint(a)}
            onClick={() => void open(a)}
          >
            {openButtonText(a)}
          </button>
          {skipNote && (
            <span className="artifact-skip small" title={skipNote} data-test="artifact-no-copy">
              {a.keptSkip === 'too-big' ? 'too big to keep' : 'no copy kept'}
            </span>
          )}
          {a.kind === 'page' && a.path && (
            <button
              className="artifact-open artifact-preview"
              title="Show it in a locked-down viewer instead: no internet, no logins, no saved data (pages that use modules or fetch may stay blank there)"
              onClick={() =>
                openArtifactViewer({
                  request: { projectId, path: a.path!, title: a.label, ...(a.worker ? { worker: a.worker } : {}) },
                  title: a.label,
                  projectId,
                  path: a.path,
                  ...(a.worker ? { worker: a.worker } : {})
                })
              }
            >
              Locked-down preview
            </button>
          )}
        </span>
        )
      })}
      {all && visible.length > SHOWN && (
        <button className="text-button artifact-more" onClick={() => setAll(false)}>
          Show fewer
        </button>
      )}
      {note && (
        <span className="artifact-note small" role="status">
          {note}
        </span>
      )}
      {viewing && createPortal(<ArtifactViewer viewing={viewing} onClose={() => setViewing(null)} />, document.body)}
      {reading && createPortal(<MarkdownReader reading={reading.reading} target={{ projectId, ...(reading.agentId ? { agentId: reading.agentId } : {}) }} onClose={() => setReading(null)} />, document.body)}
    </div>
  )
})
