// The mail assistant, Electron side (the work itself is in mailAssistCore.ts): prompt rules,
// the important-mail memory and the orchestrator's mail tools, wired to the Mail tab's own
// store and service (mail.ts hands them in, so there is no import cycle).
//
//   - What it keeps: userData/mail-data/assist/<scope>.json per Mail tab, and settings.json for
//     the switches (reviewer model, "Let the orchestrator send / delete mail"). mail-data is out
//     of agents' reach (dataGuardCore.ts). No password or token is ever in there.
//   - The reviewer: one `claude -p` call per batch of new mail (runModel, like describe.ts), no
//     tools, no session kept, the model from Settings (Haiku by default). A headless test copy
//     (VIBEDECK_MAIL_TEST=1) never calls Claude: it uses a stand-in reviewer.
//   - When it looks: every 10 minutes for connected accounts of each project, and right after the
//     Mail tab loads the first page of an Inbox (at most once a minute per account). Only mail past
//     the watermark; "Apply to existing mail" in Settings is the only way to the backlog.
//   - When you're back (the "I'm away" switch goes off, or the window comes back after more than
//     30 minutes away): one "While you were away" card per project with flagged important mail.
//   - Console lines carry counts only, never mail text or a secret.
//
// The adapters (see src/shared/mailAgent.ts) are in mailAssistAdapters.ts, wired to the other mail pieces:
//   - archive, trash and delete forever: mailCore's own actions (delete forever only after the
//     user's click on its card: toolDelete always raises one); flag: setFlagged.
//   - sentTo: the addresses in the account's Sent mail (the Focus / Other store reads them).
//   - scam: the deterministic scam scorer (shared/mailScamCore.ts), no model calls.
//   - archive: the imported-mail archive's search (mailImport.ts); its emails read as "archive:<folder>".

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { runModel } from './runModel'
import { createMailAssist, type MailAssist, type ScopeState } from './mailAssistCore'
import { setMailAssistHandlers, MAIL_ASSIST_TOOL_FULL_NAMES } from './mailAssistTool'
import { awaySettings, raiseAttention, settleAttention } from './askUserControl'
import { onHookEvent } from './activity'
import { queue } from './queueControl'
import * as chat from './chat'
import { findProject } from './store'
import { sourceOf, type AskRequest } from '../shared/askUser'
import { mailArchiveApi } from './mailImport' // Import old mail: the archive's search
import { createMailAssistAdapters } from './mailAssistAdapters'
import type { MailService, MailStore } from './mailCore'
import type { MailDraft, MailMessageView } from '../shared/mail'
import { isAssistCardKey, type MailAssistView, type MemoryEntry } from '../shared/mailAgent'

export interface AssistHost {
  store: () => MailStore
  service: () => MailService
  scopeOf: (projectId: unknown) => string // a project's id (or EVANI AI's Mail tab), checked
  projectScopes: () => string[] // every project (EVANI AI's Mail tab gets no cards: they belong to a project)
  handle: (channel: string, fn: (...args: any[]) => unknown) => void
  send: (channel: string, payload: unknown) => void // to the window
  testMode: boolean
  headless: boolean
}

export interface AssistWiring {
  assist: MailAssist
  // mail.ts's card handler: an assistant card's answer (undefined when it isn't one of ours).
  answer(r: AskRequest): AskRequest['delivery'] | undefined
  afterList(projectId: string, accountId: string, folder: string, query: string, offset: number): void
  opened(projectId: string, accountId: string, view: MailMessageView): void
  sent(projectId: string, accountId: string, draft: MailDraft): void
}

const REVIEW_EVERY_MS = 10 * 60_000
const AFTER_LIST_GAP_MS = 60_000
const BACK_AFTER_MS = 30 * 60_000

export function setupMailAssist(host: AssistHost): AssistWiring {
  const dir = () => path.join(app.getPath('userData'), 'mail-data', 'assist')
  const fileOf = (scope: string) => path.join(dir(), `${scope.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120)}.json`)
  const readJson = <T>(file: string): T | null => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) as T
    } catch {
      return null
    }
  }
  const writeJson = (file: string, value: unknown) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(value))
      fs.renameSync(tmp, file)
    } catch (e) {
      console.error(`[mail-assist] couldn't save: ${(e as Error).message}`)
    }
  }

  // ---- The adapters: the Mail tab's own actions, the scam scorer and the archive search ----

  const { actions, scam, archive } = createMailAssistAdapters(host, mailArchiveApi)

  // ---- The reviewer: one small Claude call (or the test stand-in) ----

  const testHook: { reviewer?: (prompt: string, model: string) => string | Promise<string>; told: { scope: string; agentId: string; text: string }[]; reviewerCalls: number } = {
    told: [],
    reviewerCalls: 0
  }
  const reviewerDir = () => {
    const d = path.join(dir(), 'reviewer')
    fs.mkdirSync(d, { recursive: true })
    return d
  }
  // `scope`: the project the mail rule belongs to, so a project on a model of its own reviews on it.
  async function reviewer(prompt: string, model: string, system: string, scope?: string): Promise<string> {
    if (host.testMode || host.headless) {
      testHook.reviewerCalls++
      return testHook.reviewer ? await testHook.reviewer(prompt, model) : '{"matches":[],"important":[]}'
    }
    const out = await runModel({
      kind: 'Mail assist',
      args: ['-p', '--safe-mode', '--model', model, '--effort', 'low', '--system-prompt', system, '--tools', '', '--no-session-persistence', '--output-format', 'json'],
      cwd: reviewerDir(),
      timeoutMs: 120_000,
      input: prompt,
      keepModel: true, // the reviewer model is the owner's own pick in Settings: never swapped (REPO-30)
      ...(scope ? { projectId: scope } : {})
    })
    return String(JSON.parse(out).result ?? '')
  }

  // ---- Telling the orchestrator (or the worker that asked) ----

  let quiet = false // the "while you were away" list only goes to a chat that is already open
  async function tell(scope: string, agentId: string, text: string): Promise<void> {
    if (host.testMode || host.headless) {
      testHook.told.push({ scope, agentId, text })
      return
    }
    let project
    try {
      project = findProject(scope)
    } catch {
      return
    }
    if (agentId === 'orchestrator') {
      if (!chat.chatStatus(scope).open) {
        if (quiet) return
        await chat.openChat(project)
      }
      queue.send(scope, text, [], 'steer')
    } else await queue.sendToThread(scope, agentId, text, 'steer')
  }

  const assist = createMailAssist({
    actions,
    scam,
    archive,
    reviewer,
    load: (scope) => readJson<ScopeState>(fileOf(scope)),
    save: (scope, state) => writeJson(fileOf(scope), state),
    loadSettings: () => readJson(path.join(dir(), 'settings.json')),
    saveSettings: (s) => writeJson(path.join(dir(), 'settings.json'), s),
    // Cards belong to a project: EVANI AI's Mail tab keeps its lists without cards.
    raise: (input) => (host.projectScopes().includes(input.projectId) ? raiseAttention(input) : null),
    settle: (key, why) => void settleAttention((r) => sourceOf(r) === 'mail' && r.key === key, why),
    tell,
    changed: (scope) => host.send('mailAssist:changed', { projectId: scope }),
    openImportant: (scope) => host.send('mailAssist:openImportant', { projectId: scope }),
    newId: () => randomUUID(),
    nonce: () => randomBytes(6).toString('hex'),
    now: Date.now,
    log: (line) => console.log(line)
  })

  // Who called a tool (the orchestrator or a worker), from the PreToolUse hook (like mail.ts).
  const callers = new Map<string, string>()
  onHookEvent((_project, event, _activity, input) => {
    if (event !== 'PreToolUse' || !MAIL_ASSIST_TOOL_FULL_NAMES.includes(String(input?.tool_name)) || !input?.tool_use_id) return
    callers.set(String(input.tool_use_id), String(input.agent_id || 'orchestrator'))
    while (callers.size > 50) callers.delete(callers.keys().next().value!)
  })
  const caller = (toolUseId: string | undefined): string => (toolUseId && callers.get(toolUseId)) || 'orchestrator'

  setMailAssistHandlers({
    list: (p, args) => assist.tools.list(host.scopeOf(p), args),
    read: (p, args) => assist.tools.read(host.scopeOf(p), args),
    search: (p, args) => assist.tools.search(host.scopeOf(p), args),
    flag: (p, args) => assist.tools.flag(host.scopeOf(p), args),
    move: (p, args) => assist.tools.move(host.scopeOf(p), args),
    archive: (p, args) => assist.tools.archive(host.scopeOf(p), args),
    trash: (p, args, id) => assist.tools.trash(host.scopeOf(p), args, caller(id)),
    send: (p, args, id) => assist.tools.send(host.scopeOf(p), args, caller(id)),
    deletePermanently: (p, args, id) => assist.tools.deletePermanently(host.scopeOf(p), args, caller(id))
  })

  // ---- Looking at new mail ----

  const lastLook = new Map<string, number>()
  async function lookAt(scope: string, accountId: string): Promise<void> {
    lastLook.set(`${scope}\0${accountId}`, Date.now())
    try {
      const r = await assist.review(scope, accountId, 'new')
      if (r.checked || r.problem) host.send('mailAssist:changed', { projectId: scope })
      if (r.problem) console.warn(`[mail-assist] ${r.problem}`)
    } catch (e) {
      // the account may be signed out or offline: the next look tries again
      console.warn(`[mail-assist] couldn't look at new mail: ${(e as Error).message.slice(0, 160)}`)
    }
  }
  const worthLooking = (scope: string) => assist.rules(scope).some((r) => r.enabled) || assist.settings().watchImportant
  async function lookEverywhere(): Promise<void> {
    for (const scope of host.projectScopes()) {
      if (!worthLooking(scope)) continue
      for (const a of actions.accounts(scope).filter((x) => x.connected)) await lookAt(scope, a.id)
    }
  }
  if (!host.headless) {
    const t = setInterval(() => void lookEverywhere(), REVIEW_EVERY_MS)
    t.unref?.()
  }

  // ---- You're back ----

  function backEverywhere(): number {
    let cards = 0
    quiet = true
    try {
      for (const scope of host.projectScopes()) if (assist.userBack(scope).raised) cards++
    } finally {
      quiet = false
    }
    return cards
  }
  let wasAway = (() => {
    try {
      return awaySettings().on
    } catch {
      return false
    }
  })()
  const awayPoll = setInterval(() => {
    let on = false
    try {
      on = awaySettings().on
    } catch {
      return
    }
    if (wasAway && !on) backEverywhere()
    wasAway = on
  }, 15_000)
  awayPoll.unref?.()
  let blurredAt = 0
  app.on('browser-window-blur', () => {
    blurredAt = Date.now()
  })
  app.on('browser-window-focus', () => {
    if (blurredAt && Date.now() - blurredAt > BACK_AFTER_MS) backEverywhere()
    blurredAt = 0
  })

  // ---- The window: Settings › Mail assistant and the Mail tab's Important list ----

  const view = (scope: string): MailAssistView => ({
    scope,
    settings: assist.settings(),
    rules: assist.rules(scope),
    activity: assist.activity(scope, 100),
    memory: assist.memory(scope),
    important: assist.important(scope)
  })
  host.handle('mailAssist:get', (projectId: string) => view(host.scopeOf(projectId)))
  host.handle('mailAssist:setSettings', (patch: unknown) => assist.setSettings(patch))
  host.handle('mailAssist:saveRule', (projectId: string, rule: unknown) => {
    const scope = host.scopeOf(projectId)
    assist.saveRule(scope, rule)
    return view(scope)
  })
  host.handle('mailAssist:deleteRule', (projectId: string, ruleId: string) => {
    const scope = host.scopeOf(projectId)
    assist.deleteRule(scope, String(ruleId))
    return view(scope)
  })
  // "Apply to existing mail": the newest emails of each connected account, for one rule or all.
  host.handle('mailAssist:applyExisting', async (projectId: string, ruleId?: string) => {
    const scope = host.scopeOf(projectId)
    let checked = 0
    let applied = 0
    let waiting = 0
    const problems: string[] = []
    for (const a of actions.accounts(scope).filter((x) => x.connected)) {
      try {
        const r = await assist.review(scope, a.id, 'existing', ruleId ? String(ruleId) : undefined)
        checked += r.checked
        applied += r.applied
        waiting += r.waiting
        if (r.problem) problems.push(r.problem)
      } catch (e) {
        problems.push(`${a.address}: ${(e as Error).message.slice(0, 160)}`)
      }
    }
    return { checked, applied, waiting, problems, view: view(scope) }
  })
  host.handle('mailAssist:editMemory', (projectId: string, kind: MemoryEntry['kind'], key: string, patch: { note?: string; remove?: boolean }) => {
    const scope = host.scopeOf(projectId)
    assist.editMemory(scope, kind, String(key), patch ?? {})
    return view(scope)
  })
  host.handle('mailAssist:clearMemory', (projectId: string) => {
    const scope = host.scopeOf(projectId)
    assist.clearMemory(scope)
    return view(scope)
  })
  host.handle('mailAssist:setImportant', (projectId: string, ids: string[], state: 'opened' | 'dismissed') => {
    const scope = host.scopeOf(projectId)
    assist.setImportantState(scope, (Array.isArray(ids) ? ids : [ids]).map(String), state === 'opened' ? 'opened' : 'dismissed', true)
    return view(scope)
  })

  // Test copies only (headless, VIBEDECK_MAIL_TEST=1): the tools as the orchestrator calls them,
  // a stand-in reviewer, "you're back", and what the orchestrator was told (scripts/mailrules-ui-check.mjs).
  if (host.testMode) {
    ;(globalThis as any).__vibedeckMailAssistTest = {
      hook: testHook,
      setReviewer: (fn: (prompt: string, model: string) => string) => {
        testHook.reviewer = fn
      },
      tool: (name: keyof MailAssist['tools'], projectId: string, args: unknown, agentId = 'orchestrator') =>
        (assist.tools[name] as (s: string, a: unknown, id: string) => Promise<unknown>)(host.scopeOf(projectId), args, agentId),
      review: (projectId: string, accountId: string, mode: 'new' | 'existing' = 'new') => assist.review(host.scopeOf(projectId), accountId, mode),
      back: () => backEverywhere(),
      view: (projectId: string) => view(host.scopeOf(projectId)),
      audit: (projectId: string) => assist.audit(host.scopeOf(projectId))
    }
  }

  return {
    assist,
    answer(r) {
      if (!isAssistCardKey(r.key)) return undefined
      const out = assist.answer(r)
      void out.work
        ?.then(() => host.send('mailAssist:changed', { projectId: r.projectId }))
        .catch((e) => console.warn(`[mail-assist] a card's action failed: ${(e as Error).message.slice(0, 160)}`))
      host.send('mailAssist:changed', { projectId: r.projectId })
      return out.delivery
    },
    afterList(projectId, accountId, folder, query, offset) {
      if (folder.toUpperCase() !== 'INBOX' || query || offset) return
      let scope: string
      try {
        scope = host.scopeOf(projectId)
      } catch {
        return
      }
      if (!host.projectScopes().includes(scope) || !worthLooking(scope)) return
      const k = `${scope}\0${accountId}`
      if (Date.now() - (lastLook.get(k) ?? 0) < AFTER_LIST_GAP_MS) return
      void lookAt(scope, accountId)
    },
    // The user's own signals for the memory: opening an email, answering one.
    opened(projectId, accountId, v) {
      try {
        const scope = host.scopeOf(projectId)
        assist.recordSignal(scope, { from: v.from[0]?.address ?? '', subject: v.subject }, 'opened')
        const hit = assist.important(scope).filter((x) => x.accountId === accountId && x.folder === v.folder && x.uid === v.uid)
        if (hit.length) {
          assist.setImportantState(scope, hit.map((x) => x.id), 'opened')
          host.send('mailAssist:changed', { projectId: scope })
        }
      } catch {
        // only a hint for the memory
      }
    },
    sent(projectId, _accountId, draft) {
      if (draft.mode !== 'reply' && draft.mode !== 'replyAll') return
      try {
        const to = String(draft.to ?? '').split(/[,;]/)[0]?.match(/[^\s<>"]+@[^\s<>"]+/)?.[0] ?? ''
        if (to) assist.recordSignal(host.scopeOf(projectId), { from: to, subject: draft.subject }, 'replied')
      } catch {
        // only a hint for the memory
      }
    }
  }
}
