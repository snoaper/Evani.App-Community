// "Send to <project>" (see src/shared/handoff.ts), the logic: the
// offer_handoff tool on each orchestrator's in-process `vibedeck` MCP server,
// the offers it makes (kept on disk so the cards outlive a restart), and what
// Send and Dismiss do.
//
//   offer_handoff   The orchestrator thinks your message belongs to another
//                   registered project. The target is matched by name (or id);
//                   unknown or ambiguous names come back as an error listing
//                   the projects, and this project itself is refused. The
//                   message (your latest, or the one `message_ref` quotes) is
//                   copied with its pictures, and a card shows under the reply.
//                   It only proposes: nothing is sent, so it needs no permission.
//   Send            Only on your click. Your words and pictures go to the target
//                   project's orchestrator (on its own account) after one plain
//                   line saying where they came from, by Settings > General:
//                   straight away (queued if it's busy or starting) or into its
//                   message box for you to send. Both chats get a notice.
//   Dismiss         Nothing is sent; the card says so.
//
// Plain logic with everything it touches passed in, so it runs in Node tests
// without Electron or Claude (tests/handoff.test.mjs). handoffControl.ts wires it up.

import { z } from 'zod'
import type { ChatItem, ImageAttachment } from '../shared/types'
import { forwardText, type HandoffCard, type HandoffSendMode } from '../shared/handoff'
import { redactSecrets } from './secretRedact'

export const HANDOFF_TOOL_NAME = 'offer_handoff'
export const HANDOFF_TOOL_FULL_NAME = `mcp__vibedeck__${HANDOFF_TOOL_NAME}`

const MAX_KEPT = 200
const KEEP_RESOLVED_MS = 30 * 24 * 3600 * 1000

export const HANDOFF_TOOL_DESCRIPTION =
  "Offer to send the user's message to another Evani.App project's orchestrator, when it clearly concerns that other project " +
  '(for example a screenshot or bug report about a different app). Evani.App shows a "Send to <project>" button under your reply; ' +
  'nothing is sent unless the user clicks it, and their words and pictures then go to that project as they wrote them. ' +
  "Don't use it when the message belongs to this project, or when you're unsure which project it is (ask instead). " +
  'target_project: the other project\'s name as listed (or its id); an unknown or unclear name returns the list of projects. ' +
  'reason: one short plain sentence the user sees, e.g. "The screenshot shows the Gauntlet game, not Evani.App." ' +
  "message_ref: leave it out for the user's latest message; otherwise a few words quoted from the message you mean. " +
  "After calling it, don't act on the request here; tell the user in one short line that it looks like it's for that project."

export const handoffInputShape = {
  target_project: z.string().trim().min(1).max(200).describe("The other Evani.App project's name (or id)."),
  reason: z.string().trim().min(3).max(300).describe('Why it belongs there, in one short plain sentence the user sees.'),
  message_ref: z
    .string()
    .trim()
    .max(300)
    .optional()
    .describe("Leave out for the user's latest message; otherwise a few words quoted from the message to send.")
}

export const handoffInputSchema = z.object(handoffInputShape)

export interface ProjectRef {
  id: string
  name: string
}

// An offer as kept on disk: the card plus your pictures (dropped once it's sent or dismissed).
export interface StoredOffer extends HandoffCard {
  imageData: ImageAttachment[]
  messageId?: string // the chat item of your message
  toolUseId?: string // the offer_handoff call: the card sits right after it in the chat
}

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

// ---- Finding the project ----

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3)

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const keep = row[j]
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = keep
    }
  }
  return row[b.length]
}

export type ProjectMatch =
  | { ok: true; project: ProjectRef }
  | { ok: false; why: 'self' | 'unknown' | 'ambiguous' | 'none'; candidates: string[] }

// The registered project `query` names: its id, its exact name (ignoring case,
// spaces and punctuation), or the one name it's close to. This project itself
// is never a target.
export function matchProject(projects: ProjectRef[], query: string, selfId: string): ProjectMatch {
  const others = projects.filter((p) => p.id !== selfId)
  const self = projects.find((p) => p.id === selfId)
  const names = (list: ProjectRef[]) => list.map((p) => p.name)
  const fail = (why: 'self' | 'unknown' | 'ambiguous' | 'none', candidates: ProjectRef[]): ProjectMatch => ({ ok: false, why, candidates: names(candidates) })
  if (!others.length) return fail('none', [])
  const q = norm(query)
  const byId = projects.find((p) => p.id === query.trim())
  if (byId) return byId.id === selfId ? fail('self', others) : { ok: true, project: byId }
  if (!q) return fail('unknown', others)

  const exact = projects.filter((p) => norm(p.name) === q)
  const exactOthers = exact.filter((p) => p.id !== selfId)
  if (exactOthers.length === 1) return { ok: true, project: exactOthers[0] }
  if (exactOthers.length > 1) return fail('ambiguous', exactOthers)
  if (exact.length) return fail('self', others)

  // How close each name is: 1 one name contains the other, 2 a typo or two
  // away, 3 they share a distinctive word; 0 not close. Only the closest count.
  const qWords = words(query).filter((w) => !COMMON_WORDS.has(w))
  const closeness = (p: ProjectRef) => {
    const n = norm(p.name)
    if (n.length >= 3 && (n.includes(q) || q.includes(n))) return 1
    if (q.length >= 5 && n.length >= 5 && distance(n, q) <= 2) return 2
    const pWords = words(p.name)
    return qWords.some((w) => pWords.includes(w)) ? 3 : 0
  }
  const scored = projects.map((p) => ({ p, tier: closeness(p) })).filter((x) => x.tier > 0)
  if (!scored.length) return fail('unknown', others)
  const best = Math.min(...scored.map((x) => x.tier))
  const near = scored.filter((x) => x.tier === best).map((x) => x.p)
  const nearOthers = near.filter((p) => p.id !== selfId)
  if (!nearOthers.length) return fail('self', others) // closest to this project's own name
  if (nearOthers.length === 1) return { ok: true, project: nearOthers[0] }
  return fail('ambiguous', nearOthers)
}

// Words too common in project names to pick one out ("the app", "my game").
const COMMON_WORDS = new Set(['the', 'and', 'for', 'app', 'apps', 'game', 'project', 'site', 'web', 'website', 'server', 'tool', 'new', 'one'])

// ---- The controller ----

export interface HandoffDeps {
  load(): StoredOffer[]
  save(offers: StoredOffer[]): void
  projects(): ProjectRef[]
  // One of your messages in a project's chat, with its pictures: the latest, or
  // the latest whose text contains `quote`. Null if there's none.
  message(projectId: string, quote?: string): { id: string; text: string; images: ImageAttachment[] } | null
  sendMode(): HandoffSendMode
  // Open (and start if needed) a project's chat.
  open(projectId: string): Promise<void>
  // Send to its orchestrator now, or queue it if it's busy or starting.
  deliver(projectId: string, text: string, images: ImageAttachment[]): Promise<{ queued: boolean }>
  // Put it in that project's message box (the window switches to it).
  draft(projectId: string, text: string, images: ImageAttachment[]): Promise<void>
  // An item in a project's chat (the same id replaces it), right after `after` if that's there.
  post(projectId: string, item: ChatItem, after?: string): void
  notice(projectId: string, text: string, link?: { projectId: string; label: string }): void
  now(): number
  newId(): string
}

export function createHandoffController(d: HandoffDeps) {
  let offers: StoredOffer[] | null = null
  const sending = new Set<string>()

  const all = (): StoredOffer[] => (offers ??= d.load().filter((o) => o && typeof o.id === 'string'))

  function persist(): void {
    const now = d.now()
    let list = all().filter((o) => o.state === 'offered' || now - (o.sentAt ?? o.createdAt) < KEEP_RESOLVED_MS)
    for (const o of list) if (o.state !== 'offered') o.imageData = []
    if (list.length > MAX_KEPT) list = list.slice(-MAX_KEPT)
    offers = list
    d.save(list)
  }

  const card = ({ imageData: _data, messageId: _m, toolUseId: _t, ...rest }: StoredOffer): HandoffCard => rest
  const itemOf = (o: StoredOffer): ChatItem => ({ kind: 'handoff', id: `handoff-${o.id}`, card: card(o) })
  const show = (o: StoredOffer) => d.post(o.sourceProjectId, itemOf(o), o.toolUseId)
  const nameOf = (projectId: string) => d.projects().find((p) => p.id === projectId)?.name

  const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })

  // The tool call.
  function offer(sourceProjectId: string, args: unknown, toolUseId?: string): ToolResult {
    const parsed = handoffInputSchema.safeParse(args)
    if (!parsed.success) return text(`offer_handoff needs target_project and reason: ${parsed.error.issues.map((i) => i.message).join('; ')}`, true)
    const { target_project, reason, message_ref } = parsed.data
    const match = matchProject(d.projects(), target_project, sourceProjectId)
    if (!match.ok) {
      const list = match.candidates.map((n) => `"${n}"`).join(', ')
      if (match.why === 'none') return text('There are no other Evani.App projects to send it to. Handle the request here.', true)
      if (match.why === 'self')
        return text(`"${target_project}" is this project, so there's nothing to hand off. Handle the request here. (The other projects: ${list}.)`, true)
      if (match.why === 'ambiguous')
        return text(`"${target_project}" could be ${list}. Call offer_handoff again with the exact name, or ask the user which one they mean.`, true)
      return text(
        `No Evani.App project is called "${target_project}". The other projects are: ${list}. Call offer_handoff again with one of these names; if it belongs to none of them, handle it here.`,
        true
      )
    }
    const message = d.message(sourceProjectId, message_ref || undefined)
    if (!message)
      return text(
        message_ref
          ? `None of the user's recent messages contains "${message_ref}". Leave message_ref out to use their latest message.`
          : "There's no message from the user in this chat to send.",
        true
      )
    if (!message.text.trim() && !message.images.length) return text("That message is empty, so there's nothing to send.", true)

    const target = match.project
    // Asked again for the same message and project: update the open card.
    const same = all().find(
      (o) => o.state === 'offered' && o.sourceProjectId === sourceProjectId && o.targetProjectId === target.id && o.messageId === message.id
    )
    const o: StoredOffer = same ?? {
      id: d.newId(),
      sourceProjectId,
      targetProjectId: target.id,
      targetName: target.name,
      reason,
      // A key-vault secret in the message never goes to another project (secretRedact.ts).
      text: redactSecrets(message.text),
      images: message.images.length,
      imageData: message.images,
      messageId: message.id,
      state: 'offered',
      createdAt: d.now()
    }
    Object.assign(o, { reason, targetName: target.name, ...(toolUseId && !same ? { toolUseId } : {}) })
    if (!same) all().push(o)
    persist()
    show(o)
    return text(
      `Offered. The user now sees a "Send to ${target.name}" button under your reply; nothing is sent unless they click it. ` +
        `Don't act on the request here. Tell them in one short line that it looks like it's for ${target.name} and they can send it there with the button.`
    )
  }

  async function send(id: string): Promise<HandoffCard> {
    const o = all().find((x) => x.id === id)
    if (!o) throw new Error('This suggestion is no longer available.')
    if (o.state !== 'offered' || sending.has(id)) return card(o)
    const target = d.projects().find((p) => p.id === o.targetProjectId)
    if (!target) {
      o.error = `${o.targetName} isn't in Evani.App any more.`
      persist()
      show(o)
      throw new Error(o.error)
    }
    const sourceName = nameOf(o.sourceProjectId) ?? 'another project'
    const message = forwardText(sourceName, o.text)
    const mode = d.sendMode()
    const back = { projectId: o.sourceProjectId, label: `Open ${sourceName}` }
    sending.add(id)
    let queued = false
    try {
      await d.open(target.id)
      if (mode === 'draft') {
        await d.draft(target.id, message, o.imageData)
        d.notice(target.id, `Forwarded from ${sourceName}: it's in the message box below, ready for you to send.`, back)
      } else {
        d.notice(target.id, `Forwarded from ${sourceName}`, back)
        queued = (await d.deliver(target.id, message, o.imageData)).queued
      }
    } catch (e) {
      o.error = `Couldn't send it: ${(e as Error).message}`
      persist()
      show(o)
      throw e
    } finally {
      sending.delete(id)
    }
    Object.assign(o, { state: 'sent', sentAt: d.now(), sentAs: mode, queued, targetName: target.name, error: undefined })
    persist()
    show(o)
    const open = { projectId: target.id, label: `Open ${target.name}` }
    if (mode === 'draft') d.notice(o.sourceProjectId, `Put in ${target.name}'s message box ✓`, open)
    else d.notice(o.sourceProjectId, `Sent to ${target.name} ✓${queued ? ` It waits there until ${target.name}'s orchestrator is free.` : ''}`, open)
    return card(o)
  }

  function dismiss(id: string): HandoffCard {
    const o = all().find((x) => x.id === id)
    if (!o) throw new Error('This suggestion is no longer available.')
    if (o.state === 'offered' && !sending.has(id)) {
      Object.assign(o, { state: 'dismissed', sentAt: d.now(), error: undefined })
      persist()
      show(o)
    }
    return card(o)
  }

  // A chat opened (e.g. after a restart): its cards again, each right after its
  // offer_handoff call if that's in the loaded history; open ones regardless.
  function reopen(projectId: string, has: (itemId: string) => boolean): void {
    for (const o of all()) {
      if (o.sourceProjectId !== projectId) continue
      if ((o.toolUseId && has(o.toolUseId)) || o.state === 'offered') show(o)
    }
  }

  return {
    offer,
    send,
    dismiss,
    reopen,
    list: (projectId?: string) => all().filter((o) => !projectId || o.sourceProjectId === projectId).map(card)
  }
}

export type HandoffController = ReturnType<typeof createHandoffController>
