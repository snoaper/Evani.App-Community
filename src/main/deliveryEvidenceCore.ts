// The orchestrator's own zero-token delivery check (the record and the card's words:
// src/shared/deliveryEvidence.ts). Before a thread whose work is done but whose delivery is
// unconfirmed or blocked takes an orchestrator turn or reaches you, Evani.App looks itself:
//   - its final report is there (and is its own, not a handoff note);
//   - every file its report lists shows a change in git (uncommitted, new, or in a commit since it
//     started), or is an output file git ignores, or sits outside the project and exists;
//   - its transcript shows a check (tests, type-checker, build, the changed command) passed after
//     its last change, or it changed no code that needed one; a report that says its checks passed
//     while none ran after its last change doesn't match.
// All of it matching: the delivery is confirmed with no model call. Anything missing or not
// matching: the orchestrator is told what was checked and what wasn't there, and the card says so.
//
// It never weakens the delivery gate: open plan steps, unmet acceptance ticks, a send-back or a
// failed review keep a thread out of here (promptGroups.ts childProgress decides those first).
// Pure: no files, no git, no model calls (threadRepair.ts wires it; tests/deliveryEvidence.test.mjs).

import path from 'node:path'
import type { DeliveryEvidence, EvidenceItem, MissingKey, ConflictKey } from '../shared/deliveryEvidence'
import { doneGateDecision, type CheckFacts } from './doneGateCore'

// How a file its report lists stands in git (deliveryEvidence.ts gitFileStates).
//   changed     uncommitted change, new or deleted
//   committed   in a commit made since it started
//   ignored     git ignores it (screenshots, temp output) and it exists
//   unchanged   tracked, no change and no commit since it started
//   absent      doesn't exist (and isn't a deletion git shows)
//   outside     outside the project's repository and exists
//   outside-absent  outside the repository and doesn't exist
//   folder      a folder that exists, with nothing changed or committed in it that git shows (a report often names the
//               folder its pictures or notes went to: that it is there is the match)
export type FileState = 'changed' | 'committed' | 'ignored' | 'unchanged' | 'absent' | 'outside' | 'outside-absent' | 'folder'

export interface EvidenceInput {
  report: string | null | undefined
  handover?: boolean // its last words are a handoff note, or its job was finished some other way
  // The files its report lists, with their git state; null: git couldn't be read.
  files: { file: string; state: FileState }[] | null
  facts: CheckFacts | null // its steps from its transcript; null: couldn't be read
  // Set when the AI it ran on has no work log Evani.App can read (workLogCore.ts UNREADABLE, in plain
  // words): unverified code checks go to the orchestrator for independent confirmation.
  logUnreadable?: string
  folder?: string // for shorter file names in the detail lines
}

const FILES_MAX = 40
const DOC_FILE = /\.(md|mdx|markdown|txt|rst|adoc|png|jpe?g|gif|webp|mp4|webm)$/i // notes and output: no check needed

// A note written after a path: a bracketed one with a space or comma in it (or right after a folder's slash), or one
// after a spaced long dash ("C:\x\a.ts — the new check"; a plain " - " can be part of a file name, so it stays).
// Backticks around the path are dropped with it.
export function stripNote(line: string): string {
  let out = line.replace(/\s+[—–]\s+.*$/, '')
  const bracket = /^(.*?[^\s])\s*(\(([^()]|\([^()]*\))*\))\s*$/.exec(out)
  if (bracket && (/[\s,]/.test(bracket[2]) || /[\\/]$/.test(bracket[1])) && /^`*[A-Za-z]:[\\/]/.test(bracket[1])) out = bracket[1]
  return out.replace(/^`+|`+$/g, '').trim()
}

// The full paths a report lists, one per line (the report format workers are given), in order.
// Bullets, backticks and a trailing note in brackets are dropped; Git Bash paths (/c/...) are read
// as Windows ones. Lines with prose around a path are left alone.
export function reportedFiles(report: string | null | undefined): string[] {
  const out: string[] = []
  for (const raw of String(report ?? '').split(/\r?\n/)) {
    let line = raw.trim().replace(/^(?:[-*•]|\d+[.)])\s+/, '').replace(/^`+|`+$/g, '').trim()
    line = line.replace(/\s+\((?:new|changed|edited|added|created|updated|deleted|removed|output|screenshot)[^)]*\)\s*$/i, '').replace(/`+$/, '').trim()
    // Any other note after the path: "C:\…\film\ (24 review pictures, `visual-review.json` and the numbers copy)" (10 Nov
    // 2026: three folders that existed read as "doesn't exist", the note taken as part of the name), or one after a dash.
    // A bracket with no space in it that ends the name ("Copy (2)") is part of the name and stays.
    line = stripNote(line)
    const bash = /^\/([a-zA-Z])\/(.+)$/.exec(line)
    if (bash) line = `${bash[1].toUpperCase()}:/${bash[2]}`
    if (!/^[A-Za-z]:[\\/][^<>"|?*\n]+$/.test(line)) continue
    // A path, not a sentence: no ": " or sentence ending after it.
    if (/:\s/.test(line.slice(2)) || /[.!?]\s+\S/.test(line)) continue
    const file = line.replace(/[\\/]+$/, '')
    if (!out.some((f) => f.toLowerCase() === file.toLowerCase())) out.push(file)
    if (out.length >= FILES_MAX) break
  }
  return out
}

// The report says its checks (tests, type-checker, build) passed.
export const CLAIMS_CHECKS_RE = /\b(?:typecheck|type-check|type check|tsc|tests?|test suite|npm test|build|lint)\b[^\n]{0,80}?\b(?:pass(?:ed|es|ing)?|green|clean|succeed(?:ed|s)?|ok)\b/i
export const claimsChecks = (report: string | null | undefined): boolean => CLAIMS_CHECKS_RE.test(String(report ?? ''))

const shortName = (file: string, folder?: string): string => {
  if (!folder) return file
  const rel = path.relative(folder, file)
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.replace(/\\/g, '/') : file
}

export function judgeEvidence(i: EvidenceInput, now: number, endedAt?: number): DeliveryEvidence {
  const checked: string[] = []
  const missing: EvidenceItem<MissingKey>[] = []
  const conflicts: EvidenceItem<ConflictKey>[] = []
  const report = String(i.report ?? '').trim()

  // Its final report, its own.
  if (!report) missing.push({ key: 'report', text: 'No final report.' })
  else if (i.handover) missing.push({ key: 'handover', text: 'Its last words are a handoff note, or its job was finished some other way.' })
  else checked.push('Its final report is there.')

  // Its checks, from its transcript.
  const reportedCodeChange = i.files?.some(f => (f.state === 'changed' || f.state === 'committed') && !DOC_FILE.test(f.file))
  if (!i.facts && i.logUnreadable) {
    // A changed file proves an edit, but a worker's assertion alone cannot prove its test result.
    const why = i.logUnreadable.replace(/[.\s]+$/, '')
    if (reportedCodeChange || claimsChecks(report)) missing.push({ key: 'check', text: `A passing check could not be verified because ${why}.` })
    else checked.push(`It changed no code files that its report lists, so no check was needed (${why}).`)
  } else if (!i.facts) missing.push({ key: 'transcript', text: "Its transcript couldn't be read, so its checks couldn't be seen." })
  else {
    const check = doneGateDecision({ enabled: false, facts: i.facts, stopHookActive: false }).check
    const last = i.facts.checks.filter((c) => !c.denied && !c.pending).at(-1)
    const cmd = last ? `: ${last.command.replace(/\s+/g, ' ').slice(0, 120)}` : ''
    switch (check?.state) {
      case 'passed':
        checked.push(last?.ok ? `A check passed after its last change${cmd}.` : 'It looked at the page in the browser after its last change.')
        break
      case 'none':
        if (reportedCodeChange && !last?.ok && !i.facts.visualCheck) {
          missing.push({ key: 'check', text: 'Git shows a code change in the report, but the transcript has no check confirming it.' })
        } else if (reportedCodeChange) checked.push('The transcript records a check for the reported change.')
        else checked.push('It changed no code files, so no check was needed.')
        break
      case 'failing':
        conflicts.push({ key: 'check-failed', text: `Its last check after its last change failed${cmd}.` })
        break
      case 'others':
        conflicts.push({ key: 'check-others', text: `Its last check fails, only in files it didn't change${cmd}.` })
        break
      default:
        if (claimsChecks(report)) conflicts.push({ key: 'check-claim', text: 'Its report says its checks passed, but its transcript shows none ran after its last change.' })
        else missing.push({ key: 'check', text: `No check passed after its last change${check?.note ? ` (${check.note.replace(/[.\s]+$/, '')})` : ''}.` })
    }
  }

  // The files its report lists, against git.
  if (i.files === null) missing.push({ key: 'git', text: "Git couldn't be read, so the files its report lists couldn't be checked." })
  else if (!i.files.length) checked.push(i.facts?.changed.length ? `Its report lists no files; its transcript shows ${i.facts.changed.length} code file${i.facts.changed.length === 1 ? '' : 's'} changed.` : 'Its report lists no files.')
  else {
    const fine: string[] = []
    for (const { file, state } of i.files) {
      const name = shortName(file, i.folder)
      if (state === 'changed') fine.push(`${name} (changed, not committed yet)`)
      else if (state === 'committed') fine.push(`${name} (in a commit since it started)`)
      else if (state === 'ignored') fine.push(`${name} (an output file git ignores)`)
      else if (state === 'outside') fine.push(`${name} (outside the project, there)`)
      else if (state === 'folder') fine.push(`${name} (a folder, there)`)
      else if (state === 'unchanged') conflicts.push({ key: 'files-unchanged', text: `${name}: listed in its report, but git shows no change to it since it started.` })
      else conflicts.push({ key: 'files-absent', text: `${name}: listed in its report, but it doesn't exist.` })
    }
    if (fine.length) checked.push(`Git shows the files its report lists: ${fine.join(', ')}.`)
  }

  const verdict = conflicts.length ? 'conflict' : missing.length ? 'missing' : 'match'
  return { at: now, ...(endedAt !== undefined ? { endedAt } : {}), verdict, checked, missing, conflicts }
}

// The plain sentence a confirmed delivery records (AgentRun.deliveryConfirmed.why).
export const confirmedWhy = (ev: DeliveryEvidence): string =>
  `Checked with no model call: ${ev.checked.map((c) => c.replace(/[.\s]+$/, '')).join('; ')}.`.slice(0, 400)
