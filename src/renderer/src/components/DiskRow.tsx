// One item of the Disk clean-up list (DiskAllProjectsPanel.tsx, DiskList.tsx): its name, size, what it is, how old it is,
// and its verdict, Keep or Remove, with the reason (9 Dec 2026). For looking only: no tick box. Show in folder and Keep
// (the owner's own override: Clean up now never removes what he marked Keep) are on every row that can use them.

import type { ReactNode } from 'react'
import { categoryInfo, originText } from '../../../shared/diskCategories'
import { ageText, bytesText, classInfo, type DiskItem } from '../../../shared/diskRetention'
import { adviceOf, verdictWords } from '../../../shared/diskView'
import { driveOf, tailPath } from '../../../shared/diskVersions'
import { ownId } from '../../../shared/diskPicks'
import { mapNoteText, mapNoteTitle, type MapCleanupNote } from '../../../shared/evaniMap'


// What a row is: its category's plain name (shared/diskCategories.ts), or its clean-up kind when it has none.
const kindText = (i: DiskItem): string => (i.category ? categoryInfo(i.category).label : classInfo(i.cls).label)
// How Evani.App knows what it is; left out where the category's own name already says "unknown origin".
const knownText = (i: DiskItem): string => (!i.origin || (i.origin === 'none' && (i.category === 'leftover' || i.category === 'outside')) ? '' : originText(i))

// `detail`: a group card is open (DiskParts.tsx GroupTiles), so the row also shows its full path, its verdict and why it
// is in that group. `actions`: Show in folder and Keep / Undo keep. Neither button moves or deletes anything.
export interface RowDetail {
  advice: ReactNode
  reason: string
}
export interface RowActions {
  onReveal?: () => void
  onKeep?: (on: boolean) => void
}

// `map`: Evani.Map's note on it (docs/evani-map.md, "Disk Clean Up: advice only"): a line of words, and a mark on the row
// when nothing in the project links to it. It comes beside the list, never in it, and changes no tick box, verdict or button.
// `ai`: "Review with AI" says it could go (DiskReviewAi.tsx), with why: a mark only; the tick box is unchanged.
export function Row({ item, now, detail, actions, map, ai }: { item: DiskItem; now: number; detail?: RowDetail; actions?: RowActions; map?: MapCleanupNote; ai?: string }) {
  const tag = item.keptByYou ? 'Kept by you' : item.listOnly ? 'Listed only' : ''
  // Its firm verdict, with the reason and (for a keep) when it ends: "Keep until 12 Dec: a job’s notes".
  const advice = adviceOf(item)
  const verdict = verdictWords(item, now)
  const known = knownText(item)
  // What is outside the project folder shows its last two folders and its drive (the whole path in the tooltip).
  const drive = item.cls === 'archive' || item.external ? driveOf(item.path) : ''
  // (The temp folder's leftovers are one row for many entries: its name is the folder they are in.)
  // (In the all-projects list an id carries its project too: shared/diskPicks.ts acrossId.)
  const id = ownId(item.id)
  const name = item.cls === 'external' ? tailPath(item.path) : item.outside ? tailPath(id) : id
  return (
    <li className={`disk-row${advice === 'safe' ? '' : ' kept'}${map ? ` map-${map.verdict}` : ''}${ai !== undefined ? ' ai-could-go' : ''}`} data-map={map?.verdict} data-advice={advice}>
      <span className="disk-row-gap" aria-hidden="true" />
      <div className="disk-row-main">
        <div className="disk-row-head">
          <span className="disk-row-name" title={item.path}>
            {name}
          </span>
          {tag && <span className="disk-badge">{tag}</span>}
          {drive && (
            <span className="disk-drive" title={`On drive ${drive}`}>
              {drive}
            </span>
          )}
          <span className="disk-row-size">{bytesText(item.bytes)}</span>
        </div>
        <div className="disk-row-detail muted">
          <span className={`disk-row-verdict ${advice === 'review' ? 'keep' : advice}`} data-advice={advice} data-testid="disk-row-verdict" title={verdict}>
            {verdict}
          </span>
          {' · '}
          {kindText(item)} · {item.newest ? ageText(now - item.newest) : 'age unknown'}
          {known && (
            <>
              {' · '}
              <span className="disk-origin" title={item.purpose ? `Made for: ${item.purpose}` : undefined} data-origin={item.origin}>
                {known}
              </span>
            </>
          )}
        </div>
        {map && (
          <div className={`disk-row-map ${map.verdict}`} title={mapNoteTitle(map)} data-testid="disk-row-map">
            <span className="disk-row-map-mark" aria-hidden="true" />
            <span className="disk-row-map-text">Map: {mapNoteText(map)}</span>
          </div>
        )}
        {ai !== undefined && (
          <div className="disk-row-ai" title={ai} data-testid="disk-row-ai">
            AI: could go{ai ? ` — ${ai}` : ''}
          </div>
        )}
        {(detail || actions?.onReveal || actions?.onKeep) && (
          <div className="disk-row-more" data-testid="disk-row-more">
            {detail && (
              <>
                <span className="disk-row-path" title={item.path}>
                  {item.path}
                </span>
                <span className="disk-row-reason muted">
                  {detail.advice} {detail.reason}
                </span>
              </>
            )}
            <span className="disk-row-actions">
              {actions?.onReveal && (
                <button type="button" className="link" onClick={actions.onReveal} title="Opens File Explorer with it selected" data-testid="disk-reveal">
                  Show in folder
                </button>
              )}
              {actions?.onKeep && (
                <button
                  type="button"
                  className="link"
                  onClick={() => actions.onKeep!(!item.keptByYou)}
                  title={item.keptByYou ? 'Let the check decide it again: Clean up now removes it if it is marked Remove' : 'Keep it: Clean up now never removes it, until you press Undo keep'}
                  data-testid="disk-keep"
                >
                  {item.keptByYou ? 'Undo keep' : 'Keep'}
                </button>
              )}
            </span>
          </div>
        )}
      </div>
    </li>
  )
}
