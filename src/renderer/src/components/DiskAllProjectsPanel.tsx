// EVANI AI's Disk clean-up: every Evani.App project together, in its tab and inline in its chat (DiskAllChatCard.tsx).
// It is the one Disk clean-up (a project has no tab of its own since 2 Dec 2026).
//
// The two verdicts (see SAFE-52):
//   - the header has exactly two buttons, both enabled whenever no check is running: "Clean up now" (the main, purple
//     one: api.diskAllScan(true) checks every project, decides Keep or Remove for each thing, and removes everything
//     marked Remove, with no question) and "Check only" (api.diskAllScan(false): the same check and lists, removes
//     nothing). While a check runs: its progress line and Cancel. Opening the tab starts nothing.
//   - show disk space, the two actions, actual expiry dates and project
//     amounts first. The saved row is enough even after an application restart.
//   - open file details to read the full lists, tool results and project
//     history. No search, Keep override, E.Map note or recovery action is lost.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { allFigures, checkedAtText, cleanupCoverage, countOf, interruptedText, listCoverage, listedRows, liveRows, mergeAllStatus, progressText, projectShares, projectGroupHint, scannedText, stillToRead, type DiskAllStatus, type DiskProjectRow, type ListState } from '../../../shared/diskAll'
import { CHECK_ONLY_LABEL, CLEAN_UP_LABEL, RETENTION_CLASSES, bytesText, type DiskItem, type DiskScan } from '../../../shared/diskRetention'
import { inGroup, withKept, type ProjectOf } from '../../../shared/diskView'
import type { DiskVerdict } from '../../../shared/diskCategories'
import { breakdownOfItems, byFreeable, projectBreakdowns, type ProjectBreakdown } from '../../../shared/diskProjects'
import { acrossId, splitAcrossId } from '../../../shared/diskPicks'
import { api, errorText } from '../util'
import DiskArchiveTip from './DiskArchiveTip'
import DiskAutoOnNote from './DiskAutoOnNote'
import DiskList from './DiskList'
import DiskDecisions from './DiskDecisions'
import DiskReviewAi from './DiskReviewAi'
import { REVIEW_GROUPS, type ReviewGroup } from '../../../shared/diskReviewAi'
import { groupOfItem } from '../../../shared/diskCategories'
import { DiskDrives, DiskProjectSummary, DiskSummary } from './DiskOverview'
import DiskRescuedList from './DiskRescuedList'
import { Tile } from './DiskTiles'
import { CleanUpNote, EXTERNAL_HINT, ExternalSummary, GroupTiles, LastCleanLine } from './DiskParts'
import { toolExtras, toolsLine, useDiskTools } from './DiskToolGroups'
import DiskDeleteProgress from './DiskDeleteProgress'
import { refreshDeleteJob, useDeleteJob } from '../diskDeleteStore'
import { isLive } from '../../../shared/diskDeleteJob'
import { onPhone } from '../onPhone'
import '../disk.css'

// The main button's words (the owner, 9 Dec 2026: "the purple button").
export { CLEAN_UP_LABEL }

// How many projects' lists are read at the same time (each is one call; a big project's list can be a megabyte).
const READ_AT_ONCE = 2

// Every project's items in one list: each id carries its project (shared/diskPicks.ts acrossId). Made once per preview.
const across = new WeakMap<DiskScan, DiskItem[]>()
function itemsOf(projectId: string, scan: DiskScan): DiskItem[] {
  let out = across.get(scan)
  if (!out) {
    out = scan.items.map((i) => ({ ...i, id: acrossId(projectId, i.id) }))
    across.set(scan, out)
  }
  return out
}
const sameIds = (a?: readonly string[], b?: readonly string[]) => (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((x, i) => x === b?.[i])
// Each project's last check and what you marked Keep in it (its record). `readFor`: the all-projects check's preview it
// was read for (its list may be newer, or gone since Evani.App restarted).
type ProjectList = { scan: DiskScan | null; kept?: string[]; readFor?: string }

export default function DiskAllProjectsPanel({ visible, embedded }: { visible: boolean; embedded?: boolean }) {
  const [status, setStatus] = useState<DiskAllStatus | null>(null)
  const [error, setError] = useState('')
  // Each project's last check (its list), by project id.
  const [lists, setLists] = useState<Record<string, ProjectList>>({})
  // The group card that is open (Remove, Keep, Not made by Evani.App): the list shows only its items, every project's.
  const [verdict, setVerdict] = useState<DiskVerdict | null>(null)
  // "Review with AI" (DiskReviewAi.tsx): the group it reviews, and what it says could go (marked only).
  const [aiGroup, setAiGroup] = useState<ReviewGroup | null>(null)
  const [aiMarks, setAiMarks] = useState<ReadonlyMap<string, string>>(new Map())
  useEffect(() => {
    if (aiGroup && verdict !== aiGroup) {
      setAiGroup(null)
      setAiMarks(new Map())
    }
  }, [verdict, aiGroup])
  // A delete job started before the two verdicts (or by an older window) is still shown until it ends; nothing here
  // starts one any more.
  const job = useDeleteJob()
  const jobLive = isLive(job)
  // Tool and system clean-ups (DiskToolGroups.tsx): looked at again with every press; opened groups.
  const [toolLooks, setToolLooks] = useState(0)
  const [toolOpen, setToolOpen] = useState<ReadonlySet<string>>(new Set())
  const [details, setDetails] = useState(false)
  const tools = useDiskTools(toolLooks, details && visible)
  // On the paired phone (EVANI AI's card, DiskAllChatCard.tsx): the same view; Show in folder stays on the PC.
  const phone = onPhone()
  const alive = useRef(true)
  useEffect(
    () => () => {
      alive.current = false
    },
    []
  )

  const load = () =>
    api
      .diskAllStatus()
      .then((s) => {
        if (!alive.current) return
        setStatus(s)
        setError('')
      })
      .catch((e) => alive.current && setError(errorText(e)))
  // `forScan`: read for that row of the all-projects check (the reading counter counts it as read, whatever it held).
  const readList = useCallback(
    (projectId: string, forScan?: string) =>
      api
        .diskStatus(projectId)
        .then((s) => {
          if (!alive.current) return
          const scan = s.scan ?? null
          const kept = s.record?.kept
          setLists((l) => {
            const readFor = forScan ?? l[projectId]?.readFor
            return l[projectId]?.scan === scan && sameIds(l[projectId]?.kept, kept) && l[projectId]?.readFor === readFor ? l : { ...l, [projectId]: { scan, kept, readFor } }
          })
        })
        .catch(() => {
          // (Unreadable, e.g. taken out of Evani.App: no list, but read, so the counter never waits for it.)
          if (alive.current && forScan) setLists((l) => ({ ...l, [projectId]: { scan: l[projectId]?.scan ?? null, kept: l[projectId]?.kept, readFor: forScan } }))
        }),
    []
  )

  useEffect(() => api.onDiskAllUpdate(s => setStatus(prev => mergeAllStatus(prev, s))), [])
  useEffect(() => {
    if (!details || !visible) return
    return api.onDiskUpdate(id => void readList(id))
  }, [details, visible, readList])
  // Opened (or shown again): the remembered check is read at once. No check starts by itself here (9 Dec 2026).
  useEffect(() => {
    if (visible) {
      load()
      refreshDeleteJob()
    }
  }, [visible])

  const scan = status?.scan ?? null
  const running = !!status?.running
  const removing = !!status?.removing
  const checking = running || removing
  const progress = status?.progress ?? null
  const now = status?.now ?? Date.now()
  // A check pressed in this window counts up from zero (shared/diskAll.ts allFigures); any other (one started elsewhere,
  // the weekly clean-up) shows the remembered figures, changing in place.
  const [pressed, setPressed] = useState(false)
  useEffect(() => {
    if (!checking) setPressed(false)
  }, [checking])
  // The window's own clock: the progress line's time moves every second while a check runs.
  const [clock, setClock] = useState(() => Date.now())
  useEffect(() => {
    setClock(Date.now())
    if (!checking || !visible) return
    const t = setInterval(() => setClock(Date.now()), 1000)
    return () => clearInterval(t)
  }, [checking, visible])
  // The remembered check's rows, each project a running check has sorted since already swapped for its new row (liveRows).
  const rows: DiskProjectRow[] = useMemo(() => liveRows(status), [scan, running, status?.fresh])
  const listed = useMemo(() => listedRows(rows), [rows])
  // Each project's list as the counter sees it (shared/diskAll.ts ListState).
  const states = useMemo(() => {
    const out: Record<string, ListState> = {}
    for (const [id, l] of Object.entries(lists)) out[id] = { scanId: l.scan?.id ?? null, ...(l.readFor ? { readFor: l.readFor } : {}) }
    return out
  }, [lists])
  // The lists still to read: a project whose list wasn't read for this check yet (shared/diskAll.ts stillToRead).
  const toReadRows = listed.filter((r) => stillToRead(r, states[r.projectId]))
  const toRead = toReadRows.map((r) => r.projectId)
  const readKey = toReadRows.map((r) => `${r.projectId}:${r.scanId}`).join('|')
  useEffect(() => {
    if (!visible || !details || !toReadRows.length) return
    let stop = false
    const queue = [...toReadRows]
    const next = async (): Promise<void> => {
      const r = queue.shift()
      if (!r || stop) return
      await readList(r.projectId, r.scanId)
      return next()
    }
    for (let i = 0; i < READ_AT_ONCE; i++) void next()
    return () => {
      stop = true
    }
  }, [readKey, details, visible, readList])

  const names = useMemo(() => new Map([...rows, ...(progress?.rows ?? [])].map((r) => [r.projectId, r.name])), [rows, progress])
  // Each project's group says its whole footprint under its name.
  const hints = useMemo(() => new Map(rows.map((r) => [r.projectId, projectGroupHint(r)])), [rows])
  const projectOf: ProjectOf = useCallback(
    (i) => {
      const id = splitAcrossId(i.id)?.projectId ?? ''
      return { id, label: names.get(id) ?? id, hint: hints.get(id) ?? '' }
    },
    [names, hints]
  )
  const items = useMemo(() => {
    const out: DiskItem[] = []
    for (const [id, l] of Object.entries(lists)) if (l.scan) out.push(...withKept(itemsOf(id, l.scan), l.kept?.map((k) => acrossId(id, k))))
    return out
  }, [lists])
  // The Projects view's rows (shared/diskProjects.ts): after a check, one per scanned project from the check's own figures;
  // while one runs, the projects whose lists have arrived so far. Most that will be removed first.
  const coverage = useMemo(() => listCoverage(rows, states), [rows, states])
  const noList = useMemo(() => new Set(coverage.none.map((x) => x.projectId)), [coverage])
  const projects: ProjectBreakdown[] = useMemo(() => {
    const withHint = (b: ProjectBreakdown): ProjectBreakdown => ({ ...b, hint: hints.get(b.projectId), ...(noList.has(b.projectId) ? { noList: true } : {}) })
    if (scan)
      return projectBreakdowns(rows, (r) => {
        const l = lists[r.projectId]?.scan
        return l && l.id === r.scanId ? l.items : undefined
      }).map(withHint)
    const out: ProjectBreakdown[] = []
    for (const [id, l] of Object.entries(lists)) if (l.scan) out.push(withHint(breakdownOfItems(id, names.get(id) ?? id, l.scan.items)))
    return out.sort(byFreeable)
  }, [scan, rows, lists, names, hints, noList])

  // `removing`: "Clean up now" (the only call that says the owner started it himself: it removes with no question).
  const checkAll = (remove: boolean) => {
    setPressed(true)
    setError('')
    // The cards go to zero at once, before the check's first word arrives (it then counts them up).
    setStatus((s) => (s ? { ...s, running: true, progress: null } : s))
    setToolLooks((n) => n + 1)
    api.diskAllScan(remove).catch((e) => {
      setError(errorText(e))
      load()
    })
  }

  // Show in folder and Keep on a row go to that item's own project (its id says which).
  const reveal = (id: string) => {
    const at = splitAcrossId(id)
    if (at) api.diskReveal(at.projectId, at.id).catch((e) => setError(errorText(e)))
  }
  const keepItem = (id: string, on: boolean) => {
    const at = splitAcrossId(id)
    if (!at) return
    api
      .diskKeep(at.projectId, at.id, on)
      .then(() => readList(at.projectId))
      .catch((e) => setError(errorText(e)))
  }
  const keptByGroup = useMemo(() => {
    const out: Partial<Record<DiskVerdict, number>> = {}
    for (const i of items) if (i.keptByYou) for (const v of ['disposable', 'needed', 'unknown'] as const) if (inGroup(i, v)) out[v] = (out[v] ?? 0) + 1
    return out
  }, [items])

  // What the cards show: while a check runs only this check's figures, from zero; else the last finished check.
  const fig = useMemo(() => allFigures(status, { fromZero: pressed }), [status, pressed])
  const classes = fig.classes
  const breakdown = cleanupCoverage(fig)
  const weekly = !!status?.settings.autoRemove
  const groups = fig.groups
  const firstRun = running && (!scan || pressed)
  const summaryRows = firstRun ? status?.fresh ?? [] : rows
  const runNo = useRef(0)
  const wasRunning = useRef(running)
  if (running && !wasRunning.current && (!scan || pressed)) runNo.current++
  wasRunning.current = running
  // Each project's row in the list: a bar for its size against the biggest (this check's sizes so far while it runs).
  const shares = useMemo(() => projectShares(status, { fromZero: pressed }), [status, pressed])
  const groupBar = useCallback((groupId: string) => (groupId.startsWith('project:') ? (shares.get(groupId.slice('project:'.length)) ?? 0) : undefined), [shares])
  // Before anything is known (the tab has just opened), every card says "Counting…".
  const reading = !status && !error
  const readingLists = toRead.length > 0
  const loadingNote = reading
    ? 'Reading the last check…'
    : running && !scan && !items.length
      ? 'Checking every project… each project’s list appears here as soon as it is sorted.'
      : readingLists
        ? `Reading each project’s list… ${listed.length - toRead.length} of ${listed.length}`
        : undefined
  const showList = reading || !!scan || running || items.length > 0
  const toolToggle = useCallback(
    (id: string) =>
      setToolOpen((o) => {
        const next = new Set(o)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      }),
    []
  )
  // (A tool's clean-up done: its figures are asked for again a moment later, the group's result line stays meanwhile.)
  const extra = useMemo(() => toolExtras(tools.look, toolOpen, toolToggle, () => setTimeout(tools.refresh, 4000)), [tools.look, toolOpen, toolToggle, tools.refresh])
  const toolsNote = toolsLine(tools.look)
  const low = scan?.volumes?.some(v => v.free != null && v.free < (v.reserve ?? 0))

  return (
    <div className={`disk-panel${embedded ? ' disk-embedded' : ''}`} data-testid="disk-all-panel">
      <header className="disk-head">
        <div className="disk-head-text">
          <h2>{embedded ? 'All projects' : 'Disk clean-up: all projects'}</h2>
          <p className="disk-start muted" title={scan ? scannedText(scan) : undefined}>
            {scan ? checkedAtText(scan.at, clock) : running ? 'First check under way' : reading ? 'Reading the last check…' : 'Not checked yet'}
            {running && scan ? ' · ' + scannedText(scan) + ' · checking again now' : ''}
            {status?.stopped && !running ? ' · Stopped. Showing the previous check.' : ''}
          </p>
          {!!scan?.volumes?.length && <DiskDrives volumes={scan.volumes} />}
          {(reading || scan || running) && (
            <DiskSummary rows={summaryRows} ready={fig.reclaimBytes} scanned={fig.bytes} now={now} pending={reading} />
          )}
        </div>
        <div className="disk-head-actions">
          {checking ? (
            <button type="button" className="scanning" onClick={() => void api.diskAllCancel().catch(() => {})} data-testid="disk-all-cancel">
              Cancel
            </button>
          ) : (
            <>
              <button type="button" className="primary" onClick={() => checkAll(true)} title="Checks every project, decides Keep or Remove for each thing Evani.App made, and removes everything under Remove. No questions." data-testid="disk-clean-now">
                {CLEAN_UP_LABEL}
              </button>
              <button type="button" onClick={() => checkAll(false)} title="Checks every project and shows the Keep and Remove lists. Removes nothing." data-testid="disk-all-check-only">
                {CHECK_ONLY_LABEL}
              </button>
            </>
          )}
        </div>
        {!checking && <CleanUpNote weekly={weekly} />}
        {!checking && low && <p className="disk-low-note" role="status">Space is low. Some removals may be permanent immediately.</p>}
      </header>

      {job && (
        <div className="disk-job-wrap">
          <DiskDeleteProgress
            view={job}
            onCancel={() => void api.diskDeleteCancel().catch((e) => setError(errorText(e)))}
            onDismiss={() => void api.diskDeleteDismiss().catch((e) => setError(errorText(e)))}
          />
        </div>
      )}
      {(error || status?.error) && <p className="disk-error">{error || status?.error}</p>}
      {!phone && <DiskAutoOnNote settings={status?.settings} />}
      {!phone && <DiskArchiveTip settings={status?.settings} />}
      {running && (
        <p className="disk-note disk-progress" role="status" data-testid="disk-all-progress">
          {progressText(progress, clock, removing)}
        </p>
      )}
      {removing && !running && (
        <p className="disk-note disk-progress" role="status" data-testid="disk-all-removing">
          The check is done. Removing everything marked Remove, one project after another…
        </p>
      )}
      {status?.interrupted && !checking && (
        <p className="disk-note disk-interrupted" role="status" data-testid="disk-interrupted">
          {interruptedText(status.interrupted, now, CLEAN_UP_LABEL)}
        </p>
      )}
      {status && !scan && !running && (
        <p className="disk-empty muted">
          Press “{CLEAN_UP_LABEL}” to check every project and remove what can go, or “{CHECK_ONLY_LABEL}” to see the Keep and Remove lists first without removing anything. Either runs gently in the background.
        </p>
      )}
      {status?.removedByItself && !checking && (
        <details className="disk-last">
          <summary>
            Last clean-up · {status.removedByItself.count
              ? status.removedByItself.heldBytes == null
                ? bytesText(status.removedByItself.freed) + ' removed'
                : bytesText(Math.max(0, status.removedByItself.freed - status.removedByItself.heldBytes)) + ' freed immediately (estimate)'
              : 'Nothing removed'}
          </summary>
          <LastCleanLine removed={status.removedByItself} now={clock} />
        </details>
      )}
      <DiskProjectSummary rows={summaryRows} now={now} />
      {!running && !!scan?.skipped?.length && (
        <p className="disk-note" data-testid="disk-skipped">
          Skipped {scan.skipped.map(x => x.name + ' (' + x.why + ')').join(', ')}.
        </p>
      )}
      <details className="disk-advanced" data-testid="disk-details" onToggle={e => setDetails(e.currentTarget.open)}>
        <summary>File details, filters and tools</summary>
        {details && <>
      {!!scan && !running && groups && (
        <p className="disk-hint muted" data-testid="disk-scan-breakdown">
          Of {bytesText(fig.bytes)} scanned, {bytesText(breakdown.classified)} has a cleanup decision.{' '}
          {bytesText(breakdown.listed)} is listed for information only.{' '}
          {breakdown.overlap
            ? `Categories overlap by ${bytesText(breakdown.overlap)}.`
            : `${bytesText(breakdown.outside)} is other project data outside these categories.`}{' '}
          Only {bytesText(breakdown.remove)} is marked for removal.
        </p>
      )}
      {!!scan && <DiskDecisions rows={summaryRows} now={now} running={running} />}

      {(reading || scan || running) && (
        <section key={`tiles-${runNo.current}`} className="disk-tiles" data-testid="disk-all-tiles" data-run={runNo.current} aria-busy={firstRun || reading || undefined}>
          <Tile main label="All projects" scanning={firstRun || reading} pending={reading} bytes={fig.bytes} count={fig.files} note={(n) => countOf(n.count, 'file')} />
          <Tile main label="Marked Remove" scanning={firstRun || reading} pending={reading} bytes={fig.reclaimBytes} count={fig.reclaimProjects} note={(n) => `in ${countOf(n.count, 'project')}`} />
          {RETENTION_CLASSES.filter((c) => c.id !== 'keep').map((c) => (
            <Tile key={c.id} label={c.label} title={c.hint} scanning={firstRun || reading} pending={reading} bytes={classes[c.id].bytes} reclaim={classes[c.id].reclaimBytes} note={(n) => (classes[c.id].reclaimBytes || firstRun ? `${bytesText(n.reclaim)} to remove` : 'Nothing to remove')} />
          ))}
        </section>
      )}
      {(running || scan) && groups && <GroupTiles key={`groups-${runNo.current}`} groups={groups} scanning={firstRun} picked={verdict} onPick={setVerdict} kept={firstRun ? undefined : keptByGroup} asOf={!running && coverage.noneBytes > 0 ? 'at the last check' : undefined} />}

      {showList && (
        <DiskList
          items={items}
          now={now}
          scannedBytes={scan || running ? fig.bytes : undefined}
          checking={running}
          projectOf={projectOf}
          verdict={verdict}
          onVerdict={setVerdict}
          onReviewAi={phone ? undefined : (v) => (REVIEW_GROUPS as readonly string[]).includes(v) && setAiGroup(v as ReviewGroup)}
          aiMarks={aiMarks}
          aiPanel={
            aiGroup ? (
              <DiskReviewAi
                key={aiGroup}
                group={aiGroup}
                projects={[...new Set(items.filter((i) => groupOfItem(i) === aiGroup).map((i) => splitAcrossId(i.id)?.projectId ?? ''))].filter(Boolean).map((id) => ({ id, name: names.get(id) ?? id }))}
                nameOf={(key) => {
                  const k = splitAcrossId(key)
                  return k ? `${names.get(k.projectId) ?? k.projectId}: ${k.id}` : key
                }}
                onMarks={setAiMarks}
                onClose={() => {
                  setAiGroup(null)
                  setAiMarks(new Map())
                }}
              />
            ) : undefined
          }
          onReveal={phone ? undefined : reveal}
          onKeep={keepItem}
          stateKey={embedded ? 'all-projects-chat' : 'all-projects'}
          groupBar={groupBar}
          projects={projects}
          extra={extra}
          loading={reading || readingLists || (firstRun && !items.length)}
          loadingNote={loadingNote}
          note={
            <>
              <p className="disk-hint muted">
                Open a project to see its files. Keep protects an item until you undo it.
                {items.some((i) => i.external) ? ` ${EXTERNAL_HINT}` : ''}
              </p>
              {(tools.look?.tasks.length || toolsNote) && (
                <p className="disk-hint muted" data-testid="disk-tools-note">
                  Developer tools’ own caches are listed too, each cleaned only by its own tool after you preview it.
                  {toolsNote ? ` ${toolsNote}.` : ''}
                  {tools.looking ? ' Asking the tools…' : ''}
                </p>
              )}
              {items.length > 0 && loadingNote && (
                <p className="disk-hint muted disk-progress" role="status" data-testid="disk-all-lists">
                  {loadingNote}
                </p>
              )}
            </>
          }
        />
      )}

      {scan?.other && (
        <details className="disk-section disk-kept">
          <summary>
            Other folders next to your projects ({scan.other.parts.length}) · {bytesText(scan.other.bytes)}
          </summary>
          <p className="disk-hint muted">Not part of any project, so only shown here. Nothing in them is ever removed.</p>
          <ul className="disk-rows">
            {scan.other.parts.slice(0, 50).map((p) => (
              <li key={p.path} className="disk-row kept">
                <span className="disk-row-gap" aria-hidden="true" />
                <div className="disk-row-main">
                  <div className="disk-row-head">
                    <span className="disk-row-name" title={p.path}>
                      {p.label}
                    </span>
                    <span className="disk-row-size">{bytesText(p.bytes)}</span>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}

      <ExternalSummary rows={rows} temp={scan?.temp} />

      {/* Rescued work, project by project (each shows only when it has some). Read only; on the PC's tab. */}
      {!embedded && !phone && listed.map((r) => <DiskRescuedList key={r.projectId} projectId={r.projectId} name={r.name} refresh={r.scanId} />)}

      {scan && (
        <p className="disk-hint muted disk-foot">
          {scan.engine === 'node'
            ? 'Sizes are file sizes (the quick scanner wasn’t available, so files kept only online may count in full). A file with two names counts once, and shortcuts to other folders are never followed.'
            : 'Sizes are the space taken on disk. A file with two names counts once, files kept only online count as 0, and shortcuts to other folders are never followed.'}
        </p>
      )}
        </>}
      </details>
    </div>
  )
}
