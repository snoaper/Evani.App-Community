// A custom tab's own parent row in Threads (TOOL-26; docs/custom-tabs.md, "One parent row per column"): a tab that
// starts helpers with agents.start({ parent: { key, title } }) gets exactly one Threads parent row per (tab, project,
// parent key), titled by the parent title, with every helper started under that key (its author, its reviewer, a
// replacement) as its children. Such helpers are filed under this tab-owned request, never under whatever request the
// orchestrator happened to be working on, so two columns never share a row (2026-11-05: the Evani.commons's Pebbles row
// listed "Child … (Oak trees) is running").
//
// The request is Evani.App's own, made from the tab's id and its parent key (never from the tab's words, except the
// title it shows). It has no sent message behind it: no prompt engineer stages, no shared review, no orchestrator
// report (a tab helper's turn goes to its tab: tabAgentSink.ts). Its row keeps the lightning like any request row (the
// computer queue boosts every helper shown under it: requestBoost.ts). Pure: no Node, no Electron.

import type { SubmittedRequest } from './submittedRequest'

export const TAB_PARENT_PREFIX = 'tab-parent:'
export const TAB_PARENT_OWNER = 'custom-tab'
export const PARENT_TITLE_MAX = 120
export const PARENT_KEY_RE = /^[A-Za-z0-9_.:-]{1,100}$/

export interface TabParent {
  key: string // the tab's own name for the column, e.g. "as-col7" (stable across starts and restarts)
  title: string // what the row shows, e.g. "Evani.commons · Column 7: Pebbles · Photoreal"
}

// One line of plain text: no control characters or markup, at most PARENT_TITLE_MAX characters. Null: nothing left.
export function cleanParentTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  // eslint-disable-next-line no-control-regex
  const t = raw.replace(/[\u0000-\u001f\u007f<>{}]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!t) return null
  return t.length > PARENT_TITLE_MAX ? `${t.slice(0, PARENT_TITLE_MAX - 1).trimEnd()}…` : t
}

// The tab-owned request for one column of one tab in one project (the same key always gives the same row).
export function tabParentRequest(o: { projectId: string; folder: string; tabId: string; key: string; title: string }): SubmittedRequest {
  return {
    submissionId: `${TAB_PARENT_PREFIX}${o.tabId}:${o.key}`,
    projectId: o.projectId,
    // requestInProject reads the project and folder from here (the row belongs to this project only).
    owner: JSON.stringify([o.projectId, o.folder, TAB_PARENT_OWNER, o.tabId]),
    text: cleanParentTitle(o.title) ?? o.key
  }
}

export const isTabParentRequest = (r: Pick<SubmittedRequest, 'submissionId'> | null | undefined): boolean =>
  !!r && typeof r.submissionId === 'string' && r.submissionId.startsWith(TAB_PARENT_PREFIX)

// Is a thread's original request this project's own work? Submitted under the project's owner (its folder, engine and
// account: workerResume.ts ownerOf), or a tab's parent row in this project, whose owner is the tab's scope and never an
// account. 2026-11-19 (Holy Hell, column 28): a tab helper's ask_orchestrator was held as "belongs to a different account
// or project" four times, then dropped when the helper ended, because only the first form was accepted.
export function ownRequest(r: SubmittedRequest, projectOwner: string, projectId: string, folder: string): boolean {
  if (r.projectId !== projectId) return false
  if (r.owner === projectOwner) return true
  if (!isTabParentRequest(r)) return false
  try {
    const scope = JSON.parse(r.owner)
    return Array.isArray(scope) && scope[0] === projectId && scope[1] === folder && scope[2] === TAB_PARENT_OWNER
  } catch {
    return false
  }
}

// A child's title under its parent row: its role first ("Author: Pebbles"), unless the title already starts with it.
export function childTitle(title: string, role: string | undefined): string {
  const r = (role ?? '').replace(/\s+/g, ' ').trim()
  if (!r || title.toLowerCase().startsWith(r.toLowerCase())) return title
  return `${r[0].toUpperCase()}${r.slice(1)}: ${title}`
}

// Why a replacement's thread carries on an earlier helper's (agents.start({ continues })), on its Threads row.
export const TAB_CONTINUES_WHY = 'The tab started a replacement for this helper (it carries on the same task)'
