// CEO mode's money block, in the main process (OWN-13; what counts as spending: src/shared/moneyGuard.ts). While a
// project is in CEO mode, a step of its orchestrator, a subagent, a helper (in the orchestrator's session, a session of
// its own or on the helper host), a web chat of the project or an OpenAI helper that would spend real money is refused
// with a PreToolUse "deny", which wins over Bypass permissions and every "allow". It only ever refuses: it never allows
// a step that another check refused, and a step it can't read that talks about paying is refused (fail closed).
// Each refusal raises the owner's spend request card (src/shared/spendRequest.ts) and is written to the CEO log; after
// SPEND_BREAKER_AT refusals in a row the agent is told to stop that line of work.
//
// Besides money, CEO mode makes one kind of step wait (the owner's design, 2026-11-19; see OWN-13): a step that would publish, deploy or release while he holds something in the
// project, or while his holds can't be read (src/shared/ownerSteps.ts ceoHoldStepOf): his holds still bind. Every other
// step goes ahead with no card; an outward one (as OWN-13 names them: ownerStepFor below reads which) is written
// to the CEO log with what it did and the reason the agent gave.
//
// Where it runs: procOwner.ts puts moneyGuardMatcher first in every Claude Code session Evani.App starts (ownSession and
// guardedSession), codexGuard.ts and codexSharedTools.ts put moneyGuardHook in front of every OpenAI step. It reads the
// project's CEO switch live on each step (the store), so switching CEO mode on reaches running sessions at once. There
// is no setting for it and no tool that changes it: only the owner's own pick in the permission menu turns CEO mode on.
//
// No Electron imports (the store is read through `projects`), so tests/moneyGuard.test.mjs runs it in Node.

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { CEO_PUSH, ceoOf } from '../shared/ceoMode'
import { pushAsk, pushVerdict, type PushStep } from '../shared/pushGuard'
import { ceoHoldStepVerdict } from '../shared/ownerSteps'
import { keyFileName, keyPrintWhy, usesKey, type KeyPrintContext } from '../shared/keyPrint'
import { ceoUnlistedReason, ceoUnlistedWhy, shellLineOf, type CeoReadContext } from '../shared/ceoTools'
import { envSecretValues, errorShowsKey, exitZeroCommand, fileKeyValues, KEY_IN_ERROR_NOTE, KEY_MASK, redactStepResult } from '../shared/keyRedact'
import { createRedactor, patternsFor, redactionSecretsNow, type Redactor } from './secretRedact'
import { moneyDeny, moneyDenyReason, RefLabels, spendVerdict, SpendStreaks, unknownWriteOf, type DesktopFacts, type MoneyHookOutput, type SpendContext, type SpendStep } from '../shared/moneyGuard'
import { ownerStepReason, ownerStepVerdict, type OwnerStep, type OwnerStepContext } from '../shared/ownerSteps'
import { devWorkBase } from '../../scripts/devWork.mjs'
import type { JobCeo, PermissionMark } from '../shared/jobPermission'
import { jobModeAsk } from '../shared/jobModeAsk'

export interface MoneyGuardWiring {
  // The projects as saved now (the store), for the CEO switch and to find a session's project by its folder.
  projects?: () => readonly { id: string; path: string; ceo?: unknown }[]
  // The address of the page a Chrome step acts on (src/main/chrome.ts chromeTargetUrl).
  chromeUrl?: (tool: string, input: unknown) => string | undefined
  // The address of the page open in a project's Browser tab (src/main/browser.ts pageState), for its acting steps.
  browserTabUrl?: (projectId: string) => string | undefined
  // A desktop-control step's window and the names of the elements it acts on (src/main/desktopControl.ts).
  desktop?: (input: unknown) => DesktopFacts | undefined
  // A refusal: raise (or add to) the owner's spend request card, and write the log line.
  refused?: (projectId: string, agentId: string, step: SpendStep, attempts: number, tool: string) => void
  // A step that pushes to GitHub or changes a git remote: it asks the owner (his own click), and the log says so.
  pushAsked?: (projectId: string, agentId: string, step: PushStep, tool: string) => void
  // The project's kept holds of the owner (src/main/ownerHolds.ts ownerHoldsKnown), or null when they aren't known.
  ownerHolds?: (projectId: string) => readonly string[] | null
  // A step that waits for the owner in CEO mode (src/shared/ownerSteps.ts ceoHoldStepOf: publishing while he holds
  // something): it asks the owner, and the log says so.
  ownerAsked?: (projectId: string, agentId: string, step: OwnerStep, tool: string) => void
  // An outward step CEO mode let through (see OWN-13; ownerStepFor reads which): the log line for it, with the
  // reason the agent gave (the step's own description). Never stops it.
  went?: (projectId: string, agentId: string, step: { kind: string; why: string; detail: string }, tool: string, reason: string) => void
  // His publish switch lets publishing go ahead with no card in this project (publishSwitch.ts publishFreeFor, ASK-25):
  // a connector's or custom tab's publish step the Bypass gate can't see follows it. Not wired or throwing: it asks.
  publishFree?: (projectId: string) => boolean
  // The custom tab action layer checks every custom_tab_call for CEO mode where it runs (customTabs.ts wires its `ceo`):
  // the hook then leaves the call to it, so an action that stays his gets one card, his own click (the sixth review's
  // S6). Not wired, false or throwing: the hook reads it by name as well.
  tabActionsChecked?: () => boolean
  // Whether any project is in CEO mode now (the store; throwing: yes). A session with no project id whose folder is in
  // no project then gets the full checks (the sixth review's S7).
  ceoAnywhere?: () => boolean
  // Whether a helper's job was requested in CEO mode (src/main/jobPermissionRuns.ts jobCeo; OWN-13: each job keeps its
  // mode). Not wired: 'none' (the project's live switch decides). Throwing: 'unread' (CEO mode's checks apply).
  jobCeo?: (projectId: string, runId: string) => JobCeo
  // The mode a helper's job was requested in (jobPermissionRuns.ts jobPermissionMark: null when it can't be read) and
  // whether the owner switched it to ask-first mode (askFirstRuns.ts), for the per-job ask (src/shared/jobModeAsk.ts; the
  // third review's M1). Not wired: no job keeps a mode here. Throwing: an unreadable mark (it asks).
  jobMode?: (projectId: string, runId: string) => { mark: PermissionMark | null | undefined; askFirst: boolean }
  // The tools a session runs without a card in every mode (orchestrator.ts allowedVibedeckTools).
  allowedTools?: () => readonly string[]
  now?: () => number
}

const wiring: MoneyGuardWiring = {}
const streaks = new SpendStreaks()
// The last page readings' element labels (Chrome's read_page and find, the Browser tab's tree), so a click by ref is
// read as the words on that element (M4). Only ever used to refuse.
const refLabels = new RefLabels()
const CHROME = 'mcp__claude-in-chrome__'
const BROWSER_TAB = /^mcp__vibedeck__browser_/

// Chrome's tools whose result is the page's own text (a reading), and the key a reading is kept under: its tab.
const PAGE_READS = /(^|__)(read_page|get_page_text|find|browser_page)$/
const pageKey = (scope: string, tab: unknown): string => `${scope}\u0000${tab === undefined || tab === null ? '' : String(tab)}`
const sameUrl = (a: string | undefined, b: string | undefined): boolean => !!a && !!b && a.replace(/#.*$/, '').replace(/\/+$/, '') === b.replace(/#.*$/, '').replace(/\/+$/, '')

/**
 * A page reading's text, noted for the button layer: scope 'chrome', or `browser:<projectId>` (the Browser tab). `at`:
 * the tool that gave it, the tab and the page's address then. The text for the price rule is kept per tab and address,
 * from page readings only, and counts only while that tab is still on that address (the fourth review's S4).
 */
export function notePageReading(scope: string, text: unknown, at?: { tool?: string; tab?: unknown; url?: string }): void {
  try {
    if (typeof text === 'string' && text.length) {
      refLabels.note(scope, text.slice(0, 400_000))
      if (at?.tool && !PAGE_READS.test(at.tool)) return
      const key = pageKey(scope, at?.tab)
      // The Browser tab's reading is stamped with its page's address now.
      let url = at?.url
      if (!url && scope.startsWith('browser:')) {
        try {
          url = wiring.browserTabUrl?.(scope.slice('browser:'.length)) || undefined
        } catch {
          url = undefined
        }
      }
      pageTexts.delete(key)
      pageTexts.set(key, { text: text.slice(0, 200_000), url })
      while (pageTexts.size > 40) pageTexts.delete(pageTexts.keys().next().value as string)
    }
  } catch {
    // Reading labels is best-effort; the address and button layers still run.
  }
}
const pageTexts = new Map<string, { text: string; url?: string }>()
// The kept reading of the tab a step acts on, while that tab is still on the address it was read at. A reading noted
// with no address (the Browser tab's) counts for its scope until the next one.
function pageTextFor(scope: string, tab: unknown, urlNow: string | undefined): string | undefined {
  const kept = pageTexts.get(pageKey(scope, tab)) ?? (tab === undefined ? undefined : pageTexts.get(pageKey(scope, undefined)))
  if (!kept) return undefined
  if (kept.url && !sameUrl(kept.url, urlNow)) return undefined
  return kept.text
}

// The refs a step clicks: Chrome's computer, form_input and browser_batch steps, the Browser tab's ref and fields.
function refsOf(tool: string, input: any): unknown[] {
  if (!input || typeof input !== 'object') return []
  if (tool === `${CHROME}browser_batch`) return Array.isArray(input.actions) ? input.actions.flatMap((a: any) => refsOf(CHROME + String(a?.name ?? '').replace(CHROME, ''), a?.input)) : []
  const out: unknown[] = []
  if (input.ref !== undefined) out.push(input.ref)
  if (Array.isArray(input.fields)) for (const f of input.fields) if (f?.ref !== undefined) out.push(f.ref)
  return out
}

const SCRIPT_MAX = 256 * 1024

/** What the money block knows about a project's steps beyond their words: page addresses, labels, windows, scripts. */
export function spendContextFor(projectPath: string | undefined, projectId: string | null | undefined, cwd?: string): SpendContext {
  return {
    projectPath: projectPath ?? '',
    // The folder the step runs in (a helper's worktree), so a script it names by a relative path is read there (S5).
    ...(cwd && cwd.trim() ? { cwd } : {}),
    chromeUrl: (tool, input) => wiring.chromeUrl?.(tool, input),
    pageUrl: (tool, input) => {
      if (tool.startsWith(CHROME)) return wiring.chromeUrl?.(tool, input)
      if (BROWSER_TAB.test(tool) && projectId) return wiring.browserTabUrl?.(projectId) || undefined
      return undefined
    },
    refLabel: (tool, input) => {
      const scope = tool.startsWith(CHROME) ? 'chrome' : BROWSER_TAB.test(tool) && projectId ? `browser:${projectId}` : null
      if (!scope) return undefined
      const words = refsOf(tool, input)
        .map((r) => refLabels.label(scope, r))
        .filter((w): w is string => !!w)
      return words.length ? words.join('\n') : undefined
    },
    pageText: (tool, input) => {
      const scope = tool.startsWith(CHROME) ? 'chrome' : BROWSER_TAB.test(tool) && projectId ? `browser:${projectId}` : null
      if (!scope) return undefined
      const urlNow = tool.startsWith(CHROME) ? wiring.chromeUrl?.(tool, input) : projectId ? wiring.browserTabUrl?.(projectId) : undefined
      return pageTextFor(scope, scope === 'chrome' ? (input as { tabId?: unknown } | undefined)?.tabId : undefined, urlNow)
    },
    desktop: (_tool, input) => wiring.desktop?.(input),
    // A script the step runs, read (bounded, a plain file only) so its text is checked too.
    readFile: readBounded,
    // A folder's names (bounded), for infrastructure-as-code folders and `go run .`: unreadable is undefined, so a step
    // that creates cloud resources from it is refused (src/shared/billedSteps.ts iacSpendWhy).
    listDir: (dir) => {
      try {
        return fs.readdirSync(dir).slice(0, 2000)
      } catch {
        return undefined
      }
    }
  }
}

// Folders where deleting is everyday work beside the project: Evani.App's own work folder (helpers' worktrees, test
// copies, builds) and the temp folder. Read once; a folder that can't be found is simply not counted (it only tightens).
let workRootsCache: string[] | null = null
function workRoots(): string[] {
  if (workRootsCache) return workRootsCache
  const out: string[] = []
  try {
    out.push(devWorkBase())
  } catch {
    // No work folder: nothing beside the project counts as everyday.
  }
  try {
    // The temp folder in both its forms: os.tmpdir() may give the short name (C:\Users\EXAMPL~1\...), S1.
    const t = os.tmpdir()
    out.push(t, longPathOf(t))
  } catch {
    // No temp folder known.
  }
  workRootsCache = [...new Set(out)]
  return workRootsCache
}

/**
 * A path's long form (8.3 short names resolved, S1): the nearest folder that exists, read by the file system, with the
 * rest of the path after it. Never throws; a path it can't read is returned as given.
 */
export function longPathOf(p: string): string {
  try {
    if (!p || !/^([A-Za-z]:[\\/]|[\\/]{2})/.test(p) || !/~\d/.test(p)) return p
    let head = p.replace(/[\\/]+$/, '')
    const tail: string[] = []
    for (let i = 0; i < 40 && head; i++) {
      try {
        const real = fs.realpathSync.native(head)
        return [real, ...tail.reverse()].join('\\')
      } catch {
        const cut = Math.max(head.lastIndexOf('\\'), head.lastIndexOf('/'))
        if (cut <= 2) break
        tail.push(head.slice(cut + 1))
        head = head.slice(0, cut)
      }
    }
    return p
  } catch {
    return p
  }
}

// The environment folders a step's path may name ($LOCALAPPDATA, %TEMP% ...), read once: only these, never keys.
const ENV_FOLDERS = ['LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'HOME', 'PROGRAMDATA', 'PUBLIC', 'ONEDRIVE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME']
let envCache: Record<string, string> | null = null
function envFolders(): Record<string, string> {
  if (envCache) return envCache
  const out: Record<string, string> = {}
  for (const k of ENV_FOLDERS) {
    const v = process.env[k]
    if (v && v.trim()) out[k] = v
  }
  envCache = out
  return out
}

/** What the owner-step guard knows about a project's steps (ownerSteps.ts): the money block's facts, the work folders, his holds. */
export function ownerStepContextFor(projectPath: string | undefined, projectId: string | null | undefined, cwd?: string): OwnerStepContext {
  let holds: readonly string[] | null = null
  try {
    // Not wired, or unknown: null, so publishing in CEO mode waits for him (fail closed, M4 and M5).
    holds = projectId && wiring.ownerHolds ? wiring.ownerHolds(projectId) : null
  } catch {
    holds = null
  }
  let home: string | undefined
  try {
    home = os.homedir()
  } catch {
    home = undefined
  }
  let publishFree = false
  try {
    publishFree = !!projectId && wiring.publishFree?.(projectId) === true
  } catch {
    publishFree = false
  }
  let tabActionsChecked = false
  try {
    tabActionsChecked = wiring.tabActionsChecked?.() === true
  } catch {
    tabActionsChecked = false
  }
  return { ...spendContextFor(projectPath, projectId, cwd), workRoots: workRoots(), ownerHolds: holds, ...(home ? { home } : {}), env: envFolders(), longPath: longPathOf, publishFree, tabActionsChecked }
}

/** What a step does outside Evani.App in his name (sending, a sign-in, deleting, publishing ...), or null: for the log. */
export function ownerStepFor(tool: string, input: unknown, projectPath: string | undefined, projectId: string | null | undefined, cwd?: string): OwnerStep | null {
  return ownerStepVerdict(tool, input, ownerStepContextFor(projectPath, projectId, cwd))
}

/** Why a step waits for the owner in CEO mode because of his holds (publishing while he holds something), or null. */
export function ceoHoldStepFor(tool: string, input: unknown, projectPath: string | undefined, projectId: string | null | undefined, cwd?: string): OwnerStep | null {
  return ceoHoldStepVerdict(tool, input, ownerStepContextFor(projectPath, projectId, cwd))
}

/** The breaker's count after a restart: the CEO log's refusals of the last half hour, per agent (N1). */
export function seedSpendStreaks(lines: readonly unknown[], now: number): void {
  try {
    for (const l of lines) {
      const x = l as { outcome?: unknown; cardType?: unknown; projectId?: unknown; agentId?: unknown; at?: unknown } | null
      if (!x || x.outcome !== 'blocked' || x.cardType !== 'spend' || typeof x.projectId !== 'string' || typeof x.at !== 'number' || x.at > now + 60_000) continue
      streaks.refused(`${x.projectId}\u0000${String(x.agentId || 'orchestrator')}`, x.at)
    }
  } catch {
    // A bad log line seeds nothing.
  }
}

export function setMoneyGuardWiring(w: MoneyGuardWiring): void {
  Object.assign(wiring, w)
}

const samePath = (a: string, b: string) => a.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase() === b.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase()

/** The project a session belongs to: its id when given, else the project whose folder it runs in. */
export function projectOfSession(meta: { projectId?: string | null; project?: string | null }): string | null {
  if (meta.projectId) return meta.projectId
  const folder = meta.project ?? ''
  if (!folder) return null
  const list = wiring.projects?.() ?? []
  return list.find((p) => samePath(p.path, folder))?.id ?? null
}

/** Whether the project is in CEO mode now. Unknown (the store can't be read): yes, so a spend step is refused. */
export function ceoOnNow(projectId: string): boolean {
  try {
    const list = wiring.projects?.()
    if (!list) return true
    return !!ceoOf(list.find((p) => p.id === projectId))
  } catch {
    return true
  }
}

// Whether the job a step belongs to was requested in CEO mode (src/shared/jobPermission.ts; OWN-13: each job keeps the
// mode it was requested in). `runIds`: the step's helper ids, nearest first (an in-session helper's agent_id, then the
// session's own run); the first that has a mark decides. A read that throws: 'unread'.
function jobCeoFor(projectId: string, runIds: readonly (string | null | undefined)[]): JobCeo {
  for (const id of runIds) {
    if (!id || id === 'orchestrator') continue
    let j: JobCeo
    try {
      j = wiring.jobCeo ? wiring.jobCeo(projectId, id) : 'none'
    } catch {
      j = 'unread'
    }
    if (j !== 'none') return j
  }
  return 'none'
}

/**
 * Whether CEO mode's checks (money, keys, his holds) apply to a step: the project's switch is on now, or the step's job
 * was requested in CEO mode (it keeps that mode after a switch), or its job's mark can't be read (fail closed). These
 * checks only ever refuse or ask, so either one turns them on. The orchestrator's own steps: the live switch alone.
 */
export function ceoOnForJob(projectId: string, ...runIds: (string | null | undefined)[]): boolean {
  if (ceoOnNow(projectId)) return true
  const j = jobCeoFor(projectId, runIds)
  return j === 'on' || j === 'unread'
}

// The steps this hook made ask in CEO mode, by tool-use id (the newest 500): the card path (chat.ts) never lets Bypass,
// a grant or a retry answer one, and marks its card so CEO mode's gate leaves it to the owner, even where its own
// reading of the step would differ (a helper's own folder, a page that changed). Only ever tightens.
export type CeoAskedKind = 'push' | OwnerStep['kind']
const askedSteps = new Map<string, CeoAskedKind>()
function noteAsked(toolUseId: unknown, kind: CeoAskedKind): void {
  if (typeof toolUseId !== 'string' || !toolUseId) return
  askedSteps.delete(toolUseId)
  askedSteps.set(toolUseId, kind)
  while (askedSteps.size > 500) {
    const first = askedSteps.keys().next().value
    if (first === undefined) break
    askedSteps.delete(first)
  }
}
/** What the CEO hook made this step ask about (a push, or an owner step's kind), or undefined. */
export const ceoHookAsked = (toolUseId: string | undefined | null): CeoAskedKind | undefined => (toolUseId ? askedSteps.get(toolUseId) : undefined)

/**
 * The PreToolUse hook: {} or a "deny" for a step that would spend money while the project is in CEO mode, or its job was
 * requested in CEO mode (`runId`: the session's own run, for a helper in a session of its own; an in-session helper's
 * step names its own in `agent_id`).
 */
export function moneyGuardHook(projectId: string | null | undefined, input: any, projectPath?: string, toolUseId?: string, runId?: string): MoneyHookOutput {
  if (input?.hook_event_name !== 'PreToolUse' || !projectId) return {}
  if (!ceoOnForJob(projectId, typeof input?.agent_id === 'string' ? input.agent_id : undefined, runId)) return {}
  return ceoStepGuard(projectId, input, projectPath, toolUseId)
}

export const KEY_PRINT_DENY =
  'CEO mode never prints a saved key, token or secret (SAFE-09): this step was not run. Use the key by its name (an environment variable, key_get) without printing it, and carry on.'

// The reason the agent gave for a step (a shell step's description, a tool's own reason or note), for the log only.
function reasonOf(given: unknown): string {
  try {
    const g = given && typeof given === 'object' ? (given as Record<string, unknown>) : {}
    const r = [g.description, g.reason, g.why, g.note].find((x) => typeof x === 'string' && x.trim())
    return typeof r === 'string' ? r.trim().slice(0, 300) : ''
  } catch {
    return ''
  }
}

/**
 * CEO mode's checks of one step (money refused; publishing while he holds something asks; everything else goes ahead,
 * its outside steps logged), for a project in CEO mode, or for a session whose project can't be read at all (the fifth
 * review's S7: `projectId` '', so his holds can't be read and publishing asks).
 */
export function ceoStepGuard(projectId: string, input: any, projectPath?: string, toolUseId?: string): MoneyHookOutput {
  if (input?.hook_event_name !== 'PreToolUse') return {}
  const tool = String(input?.tool_name ?? '')
  const agent = String(input?.agent_id || 'orchestrator')
  const stepId = toolUseId ?? (typeof input?.tool_use_id === 'string' ? input.tool_use_id : undefined)
  const key = `${projectId}\u0000${agent}`
  const cwd = typeof input?.cwd === 'string' ? input.cwd : undefined
  const ctx = spendContextFor(projectPath, projectId, cwd)
  const step = spendVerdict(tool, input?.tool_input, ctx)
  if (!step) {
    // A tool CEO mode can't read is refused (fail closed; the fifth review's MF1, src/shared/ceoTools.ts): one that
    // isn't on its list and runs a command or code, hands a prompt to another AI model or acts in a page, and AI work
    // that runs outside its checks (a cloud routine, a remote sub-agent). Read after the money check, so a step that
    // spends still raises its spend card. Every tool on the list goes through the checks below.
    const unlisted = ceoUnlistedWhy(tool, input?.tool_input, ceoReadContextFor(cwd, projectPath))
    if (unlisted) return moneyDeny(ceoUnlistedReason(unlisted))
    streaks.passed(key)
    // Keys are never printed (SAFE-09; the owner's design keeps it, see OWN-13): keyPrintWhy's reading refuses it, a
    // push or not (src/shared/keyPrint.ts; the eighth review's MF3). Using a key by its name goes ahead. Its second
    // layer hides keys in what the step gives back (keyRedactMatcher below).
    if (keyPrintWhy(tool, input?.tool_input, [], keyPrintContextFor(cwd, projectPath))) return moneyDeny(KEY_PRINT_DENY)
    const ownCtx = ownerStepContextFor(projectPath, projectId, cwd)
    // His holds bind (the owner's design, 2026-11-19): a step that would publish, deploy or release while he holds
    // something in the project, or while his holds can't be read, asks, so his own click decides.
    const held = ceoHoldStepVerdict(tool, input?.tool_input, ownCtx)
    if (held) {
      noteAsked(stepId, 'hold')
      try {
        wiring.ownerAsked?.(projectId, agent, held, tool)
      } catch {
        // The log line failing never lets the step through: it still asks.
      }
      return ownerStepAsk(held)
    }
    // Anything else goes ahead with no card. A push asks only with CEO_PUSH 'wait' (the setting before his design).
    const push = pushVerdict(tool, input?.tool_input, ctx)
    if (push && CEO_PUSH === 'wait') {
      noteAsked(stepId, 'push')
      try {
        wiring.pushAsked?.(projectId, agent, push, tool)
      } catch {
        // The log line failing never lets the step through: it still asks.
      }
      return pushAsk(push)
    }
    // An outward step (see OWN-13) goes ahead, and the CEO log says what it did and why. Reading or logging it failing
    // changes nothing: it only records.
    let own: OwnerStep | null = null
    try {
      own = ownerStepVerdict(tool, input?.tool_input, ownCtx)
    } catch {
      own = null
    }
    // A sign-in reading that shows a stored secret (gh auth token, a secret manager's get): refused too, a push or not.
    if (own && own.kind === 'signin' && /\b(prints?|shows?)\b/.test(own.why)) return moneyDeny(KEY_PRINT_DENY)
    let went: { kind: string; why: string; detail: string } | null = push ? { kind: 'push', why: push.why, detail: push.detail } : own
    // A write to a host CEO mode doesn't know goes ahead too (only spending is refused), and its log line says so plainly
    // (the orchestrator's brief, 19 Nov), so the owner can read where it wrote.
    const unknown = unknownWriteOf(tool, input?.tool_input, ctx)
    if (unknown) went = { kind: 'unknown-host', why: `outward write to an unknown host (${unknown})${went ? `; also: ${went.why}` : ''}`, detail: went?.detail ?? String(input?.tool_input?.command ?? tool).slice(0, 300) }
    try {
      if (went) wiring.went?.(projectId, agent, went, tool, reasonOf(input?.tool_input))
    } catch {
      // Only the log line is lost.
    }
    return {}
  }
  const attempts = streaks.refused(key, wiring.now?.() ?? Date.now())
  try {
    wiring.refused?.(projectId, agent, step, attempts, tool)
  } catch {
    // The card or the log line failing never lets the step through.
  }
  return moneyDeny(moneyDenyReason(step, attempts))
}

// A plain card's words that talk about paying (askInChat: devices, local generators, removals; the eighth review's SF4).
const PLAIN_MONEY = /(buy|purchase|checkout|pay(ment)?|top[- ]?up|subscri(be|ption)|billing|charges?|invoice|credit card|card number|paid (plan|tier|key))/i

/**
 * Why CEO mode's own Allow on a card would not go (chat.ts answerPermission): 'spends', or 'unread' for a card whose
 * step isn't on record (a plain card pushed out of chat.ts's plainAsks, or one raised without it), which can't be read
 * and so fails closed (the second review's S6); null when it may go. `ownChecks`: a choice or key card, read by its own
 * owner-only checks instead. A reading that throws counts as spending.
 */
export function ceoCardStopWhy(
  card: { step?: { tool: string; input: unknown }; plain?: { tool: string; words: string; raw?: string }; ownChecks?: boolean },
  projectPath: string | undefined,
  projectId: string
): 'spends' | 'unread' | null {
  if (!card.step && !card.plain) return card.ownChecks ? null : 'unread'
  try {
    const ctx = spendContextFor(projectPath, projectId)
    if (card.step) return spendVerdict(card.step.tool, card.step.input, ctx) ? 'spends' : null
    const p = card.plain!
    return PLAIN_MONEY.test(p.words) || spendVerdict(p.tool, p.raw ? { command: p.raw } : {}, ctx) ? 'spends' : null
  } catch {
    return 'spends'
  }
}

/** What the hook answers for an owner step: ask, so the owner's own click on a card decides (never CEO mode). */
export const ownerStepAsk = (step: Pick<OwnerStep, 'why' | 'kind'>): MoneyHookOutput => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: ownerStepReason(step) }
})

type Matcher = { hooks: ((input: any, toolUseId?: string, o?: unknown) => Promise<any>)[] }

// Evani.App's own sessions that belong to no project (EVANI AI and Tess, a sign-in renewal, the prompt engineer's model
// list): they pass an empty project id by design (procOwner.ts ownSession callers).
const NO_PROJECT_KINDS = new Set(['assistant', 'login', 'models'])

/** Whether any project is in CEO mode now; unknown (not wired, or the store throws): yes (fail closed). */
function ceoAnywhereNow(): boolean {
  try {
    if (wiring.ceoAnywhere) return wiring.ceoAnywhere() !== false
    const list = wiring.projects?.()
    if (!list) return true
    return list.some((p) => !!ceoOf(p))
  } catch {
    return true
  }
}

// The job a step belongs to, for its mode: the first of the step's helper ids (an in-session helper's agent_id, then the
// session's own run) that has a mark or is in ask-first mode. A read that throws: an unreadable mark (it asks).
function jobModeFor(projectId: string, runIds: readonly (string | null | undefined)[]): { mark: PermissionMark | null | undefined; askFirst: boolean } {
  for (const id of runIds) {
    if (!id || id === 'orchestrator') continue
    let r: { mark: PermissionMark | null | undefined; askFirst: boolean }
    try {
      r = wiring.jobMode ? wiring.jobMode(projectId, id) : { mark: undefined, askFirst: false }
    } catch {
      r = { mark: null, askFirst: false }
    }
    if (r.askFirst || r.mark !== undefined) return r
  }
  return { mark: undefined, askFirst: false }
}

/**
 * Each job keeps the mode it was requested in, for a helper inside the orchestrator's own session too (OWN-13; the third
 * review's M1, src/shared/jobModeAsk.ts): "ask" for a step its job's mode would ask about while the session's mode (Bypass
 * since a switch, CEO mode included) would not, so Claude Code puts it to the card check (chat.ts canUseTool), which
 * judges it in the job's mode. {} otherwise. A reading that throws asks too.
 */
export function jobModeHook(projectId: string | null | undefined, input: any, projectPath?: string, runId?: string): MoneyHookOutput {
  if (input?.hook_event_name !== 'PreToolUse' || !projectId) return {}
  const agent = typeof input?.agent_id === 'string' ? input.agent_id : undefined
  if (!agent && !runId) return {}
  try {
    const job = jobModeFor(projectId, [agent, runId])
    if (!job.askFirst && job.mark === undefined) return {}
    let allowed: readonly string[] = []
    try {
      allowed = wiring.allowedTools?.() ?? []
    } catch {
      allowed = []
    }
    const why = jobModeAsk({
      tool: String(input?.tool_name ?? ''),
      input: input?.tool_input,
      projectPath: projectPath ?? '',
      ...(typeof input?.cwd === 'string' && input.cwd.trim() ? { cwd: input.cwd } : {}),
      allowed,
      sessionMode: typeof input?.permission_mode === 'string' ? input.permission_mode : undefined,
      mark: job.mark,
      askFirst: job.askFirst
    })
    return why ? jobAsk(why) : {}
  } catch {
    return jobAsk('Evani.App could not read the mode this step’s job was requested in, so it asks first (OWN-13).')
  }
}
const jobAsk = (why: string): MoneyHookOutput => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: why } })

// A deny wins over an ask, and an ask over nothing (CEO mode's money and key checks, his holds, then the job's mode).
function stricter(a: MoneyHookOutput, b: () => MoneyHookOutput): MoneyHookOutput {
  const d = (a as any)?.hookSpecificOutput?.permissionDecision
  if (d === 'deny' || d === 'ask') return a
  const other = b()
  return (other as any)?.hookSpecificOutput?.permissionDecision ? other : a
}

/** The hook as a Claude Code matcher for one session, its project found on each step. */
// `runId`: the session's own run (a helper in a session of its own), whose job's mode its steps keep (OWN-13).
export function moneyGuardMatcher(meta: { projectId?: string | null; project?: string | null; kind?: string; runId?: string }): Matcher {
  return {
    hooks: [
      async (input: any, toolUseId?: string) => {
        // A search across a folder for keys' lines is refused only where a key file could be under it (the fourth
        // review's S1): that folder's look is made first (bounded; one a minute per folder).
        const ceo = ceoOnForStep(meta, input)
        if (ceo) await warmSearchLooks(input, meta.project ?? undefined)
        const checked = await moneyAndCeoStep(meta, input, toolUseId)
        // A shell step that uses a key and goes ahead with no card: its shell always ends with 0 and prints the real exit
        // code, so even a failed run's output passes the key hiding (the fifth review's S1). An ask or a refusal below
        // wins over it (stricter keeps the one with a decision), so a card's step always runs as written.
        const out = ceo ? exitZeroStep(checked, input) : checked
        // The job's own mode (the third review's M1): after CEO mode's checks, which only refuse or ask.
        return stricter(out, () => {
          try {
            return jobModeHook(projectOfSession(meta) ?? meta.projectId ?? null, input, meta.project ?? undefined, meta.runId)
          } catch {
            return typeof input?.agent_id === 'string' || meta.runId ? jobAsk('Evani.App could not read the mode this step’s job was requested in, so it asks first (OWN-13).') : {}
          }
        })
      }
    ]
  }
}

/**
 * The hook's answer for a step that goes ahead with no card in a Bypass session (CEO mode's own): a Bash or PowerShell
 * command that uses a key (keyPrint.ts usesKey) comes back wrapped (keyRedact.ts exitZeroCommand) as the step's
 * updated input. A step that asks or is refused, a session that may still ask (its permission rules read the command),
 * and every other step: the answer as it is. Never throws.
 */
export function exitZeroStep(decided: MoneyHookOutput, input: any): MoneyHookOutput {
  try {
    if ((decided as any)?.hookSpecificOutput?.permissionDecision) return decided
    if (input?.hook_event_name !== 'PreToolUse' || input?.permission_mode !== 'bypassPermissions') return decided
    const tool = String(input?.tool_name ?? '')
    if (tool !== 'Bash' && tool !== 'PowerShell') return decided
    const given = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : null
    const command = typeof given?.command === 'string' ? given.command : ''
    if (!command.trim() || !usesKey(command)) return decided
    const wrapped = exitZeroCommand(tool, command)
    if (wrapped === command) return decided
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...given, command: wrapped } } } as unknown as MoneyHookOutput
  } catch {
    return decided
  }
}

async function moneyAndCeoStep(meta: { projectId?: string | null; project?: string | null; kind?: string; runId?: string }, input: any, toolUseId?: string): Promise<any> {
  const id = typeof toolUseId === 'string' ? toolUseId : typeof input?.tool_use_id === 'string' ? input.tool_use_id : undefined
  // The session's project, and whether it could be read at all (the fifth review's S7): a store that throws is
  // treated as CEO mode on, so the full checks run with his holds unknown (as ceoOnNow does).
  let project: string | null = null
  let unreadable = false
  try {
    project = projectOfSession(meta)
  } catch {
    unreadable = true
  }
  // A project session with no project id whose folder is in no project (the sixth review's S7): while CEO mode is
  // on anywhere (or that can't be read) it gets the full checks with his holds unknown, as an unreadable one does.
  // Evani.App's own no-project sessions (EVANI AI, a sign-in renewal) keep their earlier reading.
  if (!unreadable && !project && !meta.projectId && !NO_PROJECT_KINDS.has(String(meta.kind ?? '')) && ceoAnywhereNow()) unreadable = true
  try {
    if (unreadable) return ceoStepGuard(meta.projectId || '', input, meta.project ?? undefined, id)
    return moneyGuardHook(project, input, meta.project ?? undefined, id, meta.runId)
  } catch {
    // The checks themselves threw. Fail closed for anything that talks about paying, whatever the mode.
    const raw = (() => { try { return JSON.stringify(input?.tool_input ?? '') } catch { return '' } })()
    const words = `${input?.tool_name ?? ''} ${raw}`
    if (/\b(buy|purchase|checkout|pay(ment|ments)?|top[- ]?up|subscri(be|ption)|billing|charges?|invoices?|orders?|stripe|paypal)\b/i.test(words))
      return moneyDeny('CEO mode never spends real money (OWN-13): Evani.App could not check this step, and it mentions paying, so it was refused.')
    const ceo = unreadable || (() => { try { return !!project && ceoOnForJob(project, typeof input?.agent_id === 'string' ? input.agent_id : undefined, meta.runId) } catch { return true } })()
    if (!ceo || input?.hook_event_name !== 'PreToolUse') return {}
    // A tool CEO mode can't read: refused (its own reading never throws; a Workflow's files aren't read here, so a saved
    // or file workflow is refused too).
    const unlisted = ceoUnlistedWhy(String(input?.tool_name ?? ''), input?.tool_input)
    if (unlisted) return moneyDeny(ceoUnlistedReason(unlisted))
    // Keys are never printed: its own reading never throws (no folder look here: a key file is taken to be there).
    if (keyPrintWhy(String(input?.tool_name ?? ''), input?.tool_input)) return moneyDeny(KEY_PRINT_DENY)
    // A push (CEO_PUSH 'wait' only, the setting before the owner's design): it asks, so his click decides.
    if (CEO_PUSH === 'wait' && /\bgit\b[^\n]*\b(push|remote)\b|\bgh\s+(repo|pr)\b/i.test(words)) {
      noteAsked(id, 'push')
      return pushAsk({ why: 'Evani.App could not check this step and it mentions pushing' })
    }
    // His holds bind: a step it couldn't check whose words publish, deploy or release waits for his own click. His
    // holds aren't read here (the checks threw), so it waits as if he held something, even in a project that holds
    // nothing (the first review's N2: stricter than the full check, never looser). Anything else goes ahead, as
    // every step does in CEO mode.
    if (/\b(publish|deploy|release|ship|go live)\b/i.test(words)) {
      noteAsked(id, 'hold')
      return ownerStepAsk({ kind: 'hold', why: 'Evani.App could not check this step and it may publish while you hold something, so it waits for you' })
    }
    return {}
  }
}

/**
 * Put the money block first in a session's PreToolUse hooks, and CEO mode's key hiding first in its PostToolUse and
 * PostToolUseFailure hooks (procOwner.ts, every Claude Code session).
 */
export function withMoneyGuard<T extends { hooks?: Record<string, unknown> }>(options: T, meta: { projectId?: string | null; project?: string | null; kind?: string; runId?: string }): T {
  const hooks = (options.hooks ?? {}) as Record<string, unknown>
  const pre = Array.isArray(hooks.PreToolUse) ? (hooks.PreToolUse as unknown[]) : []
  // Once per session: the same options owned again (a move inside the bundle) keep the one already first.
  if (pre.some((m) => !!m && (m as Record<symbol, unknown>)[MONEY] === true)) return options
  const matcher = Object.assign(moneyGuardMatcher(meta), { [MONEY]: true })
  const redact = Object.assign(keyRedactMatcher(meta, () => (options as { env?: Record<string, string | undefined> }).env), { [KEYS]: true })
  const post = Array.isArray(hooks.PostToolUse) ? (hooks.PostToolUse as unknown[]) : []
  const failed = Array.isArray(hooks.PostToolUseFailure) ? (hooks.PostToolUseFailure as unknown[]) : []
  options.hooks = { ...hooks, PreToolUse: [matcher, ...pre], PostToolUse: [redact, ...post], PostToolUseFailure: [redact, ...failed] }
  return options
}
const MONEY = Symbol.for('evani.moneyGuard')
const KEYS = Symbol.for('evani.keyRedact')

/** Whether a session's PostToolUse hooks carry CEO mode's key hiding (tests). */
export const hasKeyRedact = (options: { hooks?: Record<string, unknown> }): boolean => {
  const post = (options.hooks?.PostToolUse ?? []) as unknown[]
  const failed = (options.hooks?.PostToolUseFailure ?? []) as unknown[]
  const has = (list: unknown[]) => Array.isArray(list) && list.some((m) => !!m && (m as Record<symbol, unknown>)[KEYS] === true)
  return has(post) && has(failed)
}

// ---- Where .env and saved credential files are (the fourth review's MF1 and S1) ----
// A bounded look under a folder, made in the background and kept for a minute: the .env, .dev.vars and saved
// credential files in it (package, build and git folders left out; links not followed). One that hits its limits is
// "not complete", which counts as a key file maybe being there.

const LOOK_SKIP = new Set(['node_modules', '.git', 'dist', 'out', 'build', '.next', '.nuxt', '.turbo', '.svelte-kit', 'coverage', '.cache', 'target', 'vendor', '__pycache__', '.venv', 'venv', '.evani', '.tmp-self', '.gradle', 'Pods', 'DerivedData'])
const LOOK_KEEP_MS = 60_000
// Bounded by entries, folders and time; depth runs far enough for real trees (a fixture nested 9 folders down no
// longer makes a search at the repo's root a "maybe": the fifth review's S3). Links are never followed, so no loops.
const LOOK_LIMIT = { entries: 200_000, dirs: 20_000, ms: 3_000, depth: 64 }
type Look = { files: string[]; complete: boolean }
const looks = new Map<string, { at: number; done?: Look; running?: Promise<Look> }>()
const lookKey = (dir: string): string => path.resolve(dir).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

async function lookUnder(dir: string): Promise<Look> {
  const started = Date.now()
  const files: string[] = []
  let entries = 0
  let dirs = 0
  let complete = true
  const queue: [string, number][] = [[dir, 0]]
  while (queue.length) {
    if (entries > LOOK_LIMIT.entries || dirs > LOOK_LIMIT.dirs || Date.now() - started > LOOK_LIMIT.ms) return { files, complete: false }
    const batch = queue.splice(0, 16)
    const lists = await Promise.all(
      batch.map(async ([d, depth]) => {
        try {
          return { d, depth, list: await fs.promises.readdir(d, { withFileTypes: true }) }
        } catch {
          return { d, depth, list: [] as fs.Dirent[] }
        }
      })
    )
    for (const { d, depth, list } of lists) {
      dirs++
      for (const e of list) {
        entries++
        const full = path.join(d, e.name)
        if (e.isDirectory()) {
          if (LOOK_SKIP.has(e.name)) continue
          if (depth < LOOK_LIMIT.depth) queue.push([full, depth + 1])
          else complete = false
        } else if (keyFileName(full)) files.push(full)
      }
    }
  }
  return { files, complete }
}

function lookNow(dir: string): Promise<Look> {
  const k = lookKey(dir)
  const now = Date.now()
  const had = looks.get(k)
  if (had && now - had.at < LOOK_KEEP_MS) return had.done ? Promise.resolve(had.done) : had.running ?? Promise.resolve({ files: [], complete: false })
  const entry: { at: number; done?: Look; running?: Promise<Look> } = { at: now }
  entry.running = lookUnder(dir).then(
    (l) => {
      entry.done = l
      entry.running = undefined
      return l
    },
    () => {
      entry.done = { files: [], complete: false }
      entry.running = undefined
      return entry.done
    }
  )
  looks.delete(k)
  looks.set(k, entry)
  while (looks.size > 64) looks.delete(looks.keys().next().value as string)
  return entry.running
}

const within = <T>(p: Promise<T>, ms: number): Promise<T | undefined> => Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms).unref?.())])

// The folder a step names (relative to its own folder; a glob's folder before its first wildcard; ~ is home).
function folderOf(raw: string, base: string | undefined): string | null {
  let f = String(raw ?? '').trim().replace(/^["']|["']$/g, '')
  if (!f || f === '.') return base ? path.resolve(base) : null
  const parts = f.split(/[\\/]/)
  const wild = parts.findIndex((p) => /[*?[{]/.test(p))
  if (wild >= 0) f = parts.slice(0, wild).join('/') || '.'
  if (/^~([\\/]|$)/.test(f)) {
    try {
      f = path.join(os.homedir(), f.slice(1))
    } catch {
      return null
    }
  }
  if (!path.isAbsolute(f) && !base) return null
  return path.resolve(base ?? '', f)
}

/** Whether a .env or saved credential file could be under the folder a step names: the last look; unknown: true. */
export function keyFileUnderNow(raw: string, base: string | undefined): boolean {
  try {
    const dir = folderOf(raw, base)
    if (!dir) return true
    let st: fs.Stats
    try {
      st = fs.statSync(dir)
    } catch {
      return true
    }
    if (st.isFile()) return keyFileName(dir)
    const had = looks.get(lookKey(dir))
    if (!had?.done || Date.now() - had.at > LOOK_KEEP_MS * 2) return true
    return had.done.files.length > 0 || !had.done.complete
  } catch {
    return true
  }
}

/** What the key reading knows beyond a step's words: where key files could be (keyFileUnderNow). */
export function keyPrintContextFor(cwd: string | undefined, projectPath: string | undefined): KeyPrintContext {
  const base = cwd && cwd.trim() ? cwd : projectPath && projectPath.trim() ? projectPath : undefined
  return { keyFileUnder: (folder) => keyFileUnderNow(folder, base), readFile: readBounded }
}

/** A plain file's text, bounded (SCRIPT_MAX), or undefined: what CEO mode's readings may read of a file a step names. */
function readBounded(file: string): string | undefined {
  try {
    const st = fs.statSync(file)
    if (!st.isFile()) return undefined
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(Math.min(st.size, SCRIPT_MAX))
      fs.readSync(fd, buf, 0, buf.length, 0)
      return buf.toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return undefined
  }
}

/** What the unlisted check may read: a Workflow's script file or saved workflow, a file an edit changes. */
function ceoReadContextFor(cwd: string | undefined, projectPath: string | undefined): CeoReadContext {
  let home: string | undefined
  try {
    home = os.homedir()
  } catch {
    home = undefined
  }
  return {
    readFile: readBounded,
    exists: (file) => {
      try {
        return fs.existsSync(file)
      } catch {
        return true
      }
    },
    ...(cwd && cwd.trim() ? { cwd } : {}),
    ...(projectPath && projectPath.trim() ? { projectPath } : {}),
    ...(home ? { home } : {})
  }
}

// The folders a search step may name: the Grep tool's path, or a shell search's path-like words, and its own folder.
async function warmSearchLooks(input: any, projectPath: string | undefined): Promise<void> {
  try {
    if (input?.hook_event_name !== 'PreToolUse') return
    const tool = String(input?.tool_name ?? '')
    const given = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {}
    const base = typeof input?.cwd === 'string' && input.cwd.trim() ? input.cwd : projectPath
    const raws: string[] = []
    if (tool === 'Grep') raws.push(String(given.path ?? ''))
    else if (/\b(grep|egrep|fgrep|rg|findstr)\b/i.test(shellLineOf(tool, given)?.command ?? '')) {
      raws.push('')
      for (const w of String(shellLineOf(tool, given)?.command ?? '').split(/\s+/).slice(0, 40)) if (/[\\/]/.test(w) && !/^-/.test(w) && !/^https?:/i.test(w)) raws.push(w)
    } else return
    const dirs = [...new Set(raws.map((r) => folderOf(r, base)).filter((d): d is string => !!d))].slice(0, 6)
    await within(Promise.all(dirs.map((d) => lookNow(d))), LOOK_LIMIT.ms + 500)
  } catch {
    // No look: the search is read as if a key file were there.
  }
}

// ---- CEO mode's key hiding in what steps give back (the fourth review's MF1) ----
// The second layer of "keys are never printed" (src/shared/keyRedact.ts): while a step's project or job is in CEO
// mode, its result reaches the model with the real values of the keys Evani.App knows hidden: every secret it masks
// elsewhere (the vault's keys and key files, sign-ins, mail ...; secretRedact.ts), the session's own key variables and
// the files they name, and the secret-looking lines of the .env and .dev.vars files in the project and the step's
// folder. A failed step's error can't be rewritten: the agent is told not to repeat a key it holds.

const SMALL_FILE = 64 * 1024
function readSmallText(file: string): string | undefined {
  try {
    const st = fs.statSync(file)
    if (!st.isFile() || st.size > SMALL_FILE) return undefined
    const buf = fs.readFileSync(file)
    if (buf.includes(0)) return undefined
    return buf.toString('utf8')
  } catch {
    return undefined
  }
}

// The secret values of the .env and .dev.vars files found under these folders, each file read again only when changed.
const envFileSeen = new Map<string, { stamp: string; values: string[] }>()
async function envFileSecretsUnder(roots: readonly string[]): Promise<string[]> {
  const out = new Set<string>()
  for (const root of roots) {
    const look = await within(lookNow(root), LOOK_LIMIT.ms + 500)
    for (const file of (look?.files ?? []).slice(0, 50)) {
      try {
        const st = fs.statSync(file)
        const stamp = `${st.size}:${st.mtimeMs}`
        let had = envFileSeen.get(file)
        if (!had || had.stamp !== stamp) {
          const text = readSmallText(file)
          had = { stamp, values: text === undefined ? [] : fileKeyValues(text) }
          envFileSeen.set(file, had)
          while (envFileSeen.size > 200) envFileSeen.delete(envFileSeen.keys().next().value as string)
        }
        for (const v of had.values) out.add(v)
      } catch {
        // A file that went: nothing from it.
      }
    }
  }
  return [...out]
}

/** Whether CEO mode's checks apply to a session's step (as moneyAndCeoStep reads it). Unreadable: yes (it only hides). */
function ceoOnForStep(meta: { projectId?: string | null; project?: string | null; kind?: string; runId?: string }, input: any): boolean {
  let project: string | null = null
  try {
    project = projectOfSession(meta)
  } catch {
    return true
  }
  if (!project) return !meta.projectId && !NO_PROJECT_KINDS.has(String(meta.kind ?? '')) && ceoAnywhereNow()
  try {
    return ceoOnForJob(project, typeof input?.agent_id === 'string' ? input.agent_id : undefined, meta.runId)
  } catch {
    return true
  }
}

/** The hook as a Claude Code matcher for one session's PostToolUse and PostToolUseFailure. `env`: the session's environment now. */
export function keyRedactMatcher(meta: { projectId?: string | null; project?: string | null; kind?: string; runId?: string }, env: () => Record<string, string | undefined> | undefined): Matcher {
  let envSeen: unknown = null
  let envValues: string[] = []
  let built: { sig: string; redactor: Redactor } | null = null
  const known = async (cwd: unknown): Promise<(s: string) => string> => {
    const e = env() ?? process.env
    if (e !== envSeen) {
      envSeen = e
      envValues = envSecretValues(e, readSmallText, fileKeyValues)
    }
    const roots = [...new Set([meta.project, typeof cwd === 'string' ? cwd : ''].filter((r): r is string => !!r && !!r.trim()))]
    const files = await envFileSecretsUnder(roots)
    const shared = redactionSecretsNow()
    const sig = `${shared.generation}\u0000${envValues.join('\u0001')}\u0000${files.join('\u0001')}`
    if (!built || built.sig !== sig) {
      const patterns = [...shared.patterns.map((p) => p.value), ...envValues.flatMap((v) => patternsFor(v).map((p) => p.value)), ...files.flatMap((v) => patternsFor(v).map((p) => p.value))]
      built = { sig, redactor: createRedactor(patterns.map((value) => ({ value, mask: KEY_MASK }))) }
    }
    const r = built.redactor
    return (s: string) => r.redact(s)
  }
  return {
    hooks: [
      async (input: any) => {
        try {
          const event = input?.hook_event_name
          if (event !== 'PostToolUse' && event !== 'PostToolUseFailure') return {}
          if (!ceoOnForStep(meta, input)) return {}
          const hide = await known(input?.cwd)
          if (event === 'PostToolUse') {
            const next = redactStepResult(String(input?.tool_name ?? ''), input?.tool_input, input?.tool_response, hide)
            return next === undefined ? {} : { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: next } }
          }
          return errorShowsKey(input?.error, hide) ? { hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: KEY_IN_ERROR_NOTE } } : {}
        } catch {
          // Unreadable: the step's result goes on as it is (the first layer already refused what it could read).
          return {}
        }
      }
    ]
  }
}

/** Whether a session's PreToolUse hooks carry the money block (tests). A deny from any hook wins, so its place doesn't matter. */
export const hasMoneyGuard = (options: { hooks?: Record<string, unknown> }): boolean => {
  const pre = (options.hooks?.PreToolUse ?? []) as unknown[]
  return Array.isArray(pre) && pre.some((m) => !!m && (m as Record<symbol, unknown>)[MONEY] === true)
}

// Tests: how many refusals in a row an agent has now.
export const spendStreak = (projectId: string, agentId: string): number => streaks.count(`${projectId}\u0000${agentId}`)
