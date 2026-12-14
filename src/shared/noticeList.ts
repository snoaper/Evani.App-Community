// The notification list: the rows the sidebar shows above the usage meter ("Evani.App · Add a thing · ready to
// check"), and the same rows in the phone's bell. One list, one source: the computer's open requests
// (sidebarTags in askUser.ts). Nothing here stores anything; the only state is `AskRequest.noticed`, set when a
// row is opened on the computer or on a phone and kept by the computer, so both show the same new count.
//
//   noticeStatus(r)          the words after the thread's title ("ready to check", "build failed"...)
//   noticeRows(list, names)  the rows, newest first (the order they read on the computer's sidebar)
//   newNoticeCount(rows)     how many rows haven't been opened yet

import { firstWords, sidebarTags, sourceOf, type AskRequest } from './askUser'

// What the row says after its thread: the card's kind in plain words, else the question's first words.
export function noticeStatus(r: AskRequest): string {
  if (typeof r.notice === 'string' && r.notice) return r.notice // a phone: the words the computer worked out
  const source = sourceOf(r)
  switch (source) {
    case 'ready':
      return 'ready to check'
    case 'xpost':
      return 'approve an X post'
    case 'publish':
      return 'publish to claude.ai?'
    case 'studio':
      return 'approve in App Studio'
    case 'build':
      return 'build failed'
    case 'brief':
      return 'confirm the brief'
    case 'mail':
      if (r.mail) return 'finish adding email'
      break
    case 'realinput':
      return 'use your mouse and keyboard?'
    case 'desktop':
      return 'let an agent use an app?'
    case 'failed':
      return "couldn't finish"
    case 'reset':
      return 'use a free usage reset?'
    case 'restart':
      return r.restart?.quit ? 'pause and close?' : 'restart Evani.App?'
    case 'lookguard':
      return 'approve a look?'
    case 'tabaccess':
      return r.key?.startsWith('tabinstall:') ? 'install an optional tab?' : 'show a hidden tab?'
    case 'browsersite':
      return 'let a helper use a website?'
    case 'modeluse':
      if (r.fyi) break
      return 'use a paid model?'
    case 'adminjob':
      return 'admin rights for a job?'
    case 'resource':
      return 'your computer is busy'
    case 'register':
      if (r.fyi) break
      return 'clean up old job files?'
    case 'qqreview':
    case 'qqloop':
      if (!r.fyi) return 'QQloop review: change what you saw?'
      break
    case 'evani':
      if (!r.fyi) return 'publish to the Evani library?'
      break
  }
  return firstWords(r.question)
}

export interface NoticeRow {
  id: string
  projectId: string
  agentId: string
  where: string // "Project · Thread title"
  status: string // noticeStatus
  seen: boolean
  createdAt: number
}

// A list from an older computer has no `notice` words and no `agentId`: the words are worked out here from what it
// does send, and a row with no thread still opens its project.
export function noticeRows(list: AskRequest[], names: Record<string, string>, seenHere: ReadonlySet<string> = new Set()): NoticeRow[] {
  return sidebarTags(list)
    .reverse()
    .map((r) => ({
      id: r.id,
      projectId: r.projectId,
      agentId: r.agentId ?? '',
      where: `${names[r.projectId] ?? 'Project'} · ${r.thread}`,
      status: noticeStatus(r),
      seen: !!r.noticed || seenHere.has(r.id),
      createdAt: r.createdAt
    }))
}

export const newNoticeCount = (rows: readonly NoticeRow[]): number => rows.filter((r) => !r.seen).length
