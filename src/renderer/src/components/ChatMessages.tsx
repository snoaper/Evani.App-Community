// The conversation: your messages on the right, the orchestrator's replies as
// formatted text, and its tool calls folded into one-line "steps" you can open.
//
// Only the rows on screen (and a margin) are drawn (VirtualList.tsx), and a row
// only re-renders when its own items change, so a long chat scrolls smoothly
// and a reply streaming in only redraws itself. Rows taken off the page keep
// their state (open steps, a typed answer) for when they come back. The chat
// keeps the latest few hundred items (src/shared/chatWindow.ts); everything
// before is in the Transcript.

import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { ChatItem } from '../../../shared/types'
import { permissionSuggestionOf, type PermissionPick } from '../../../shared/cardSuggest'
import { TOOL_GRANT_LABELS } from '../../../shared/permissionRegister'
import { estimateBlock, foldedText, toBlocks, type ChatBlock } from '../../../shared/chatWindow'
import { chromeToolShort, isChromeTool } from '../../../shared/chrome'
import { useAskFocus, useAsks } from '../askStore'
import ToolImages from './ToolImages'
import GeneratedImage from './GeneratedImage'
import { generateImagePromptOf, generatedImageOfToolOutput } from '../../../shared/generatedImages'
import ArtifactBar from './ArtifactBar'
import ChatEmbedView from './ChatEmbedView'
import { embedOfTool } from '../../../shared/chatEmbeds'
import { setChatEmbedOrder } from '../chatEmbedStore'
import { WatchBar } from './WatchButtons'
import ReplyArtifacts from './ReplyArtifacts'
import { AskCard } from './AskUser'
import RestartFold from './RestartFold'
import { useUpdatePending } from '../updatePendingStore'
import { usePendingWork } from '../pendingWorkStore'
import { inRunningBuild, type PendingWorkItem } from '../../../shared/pendingWork'
import { foldWaiting, type FoldContext } from '../../../shared/restartFold'
import { itemIsFocusedCard, ownCardItemId } from '../../../shared/askShow'
import { ReplyBlock, ReplyKey, replyComponents } from './ReplyBlocks'
import { LocalArtifactScope, artifactUrlTransform } from './LocalArtifact'
import { stripQQMarkers } from '../../../shared/qqLoop'
import { messageTime } from '../../../shared/messageTime'
import { messageOrigin, orchestratorNote } from '../../../shared/messageOrigin'
import { liftRawSvg } from '../../../shared/richBlocks'
import { paragraphsOf, parseQuoted, textQuote } from '../../../shared/replyQuote'
import HandoffCard, { ProjectLink } from './HandoffCard'
import StudioReviewCard from './StudioReviewCard'
import DeliveryCard from './DeliveryCard'
import SyncJobCard from './SyncJobCard'
import PriorArtCard from './PriorArtCard'
import SafeguardCard from './SafeguardCard'
import NoticeSourceLine, { SHOW_CHAT_ITEM } from './NoticeSourceLine'
import DiskAllChatCard from './DiskAllChatCard'
import OwnModelDownCard from './OwnModelDownCard'
import RootCauseCard from './RootCauseCard'
import { FinishedStack } from './FinishedCards'
import { FinishedModelStack } from './FinishedModelCard'
import { finishedModelCardId } from '../../../shared/finishedModels'
import XDraftNotice from './XDraftNotice'
import QueueSkippedNote from './QueueSkippedNote'
import { PhoneGenericCard } from './PhoneCards'
import { onPhone } from '../onPhone'
import PcBadge from './PcBadge'
import { LocalPcContext } from './LocalPcBadge'
import { localBadgeTitle } from '../../../shared/syncBadge'
import CardComment from './CardComment'
import DismissableCard, { type DismissCall } from './CardDismiss'
import { CardDismissSlot } from './CardDismissSlot'
import { dismissWayOf, finishedCardId } from '../../../shared/cardDismiss'
import { api } from '../util'
import { openChat } from '../chatStore'
import { STOPPED_NOTE } from '../../../shared/chatRetry'
import VirtualList, { type VirtualListHandle } from './VirtualList'
import { isShownInFull, setShownInFull, useChatSearch } from '../chatSearchStore'
import { matchOffsets, searchNeedle } from '../../../shared/chatSearch'
// Right-click > Copy message (contextTarget.ts).
import { messageCopyRef } from '../contextTarget'
import { isNotSentNote } from '../../../shared/sentPlace'
import '../promptEngineer.css'
import '../sentMessageEdits.css'

type ToolItem = Extract<ChatItem, { kind: 'tool' }>

// e.g. "Handed out 2 tasks · read 3 files · ran a command"
function stepsSummary(tools: ToolItem[]): string {
  const count = (names: string[]) => tools.filter((t) => names.includes(t.name)).length
  const plural = (n: number, one: string, many: string) => (n === 1 ? one : `${n} ${many}`)
  const parts: string[] = []
  const agents = count(['Agent', 'Task'])
  const reads = count(['Read', 'Grep', 'Glob'])
  const edits = count(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])
  const commands = count(['Bash', 'PowerShell'])
  const web = count(['WebFetch', 'WebSearch'])
  const browser = tools.filter((t) => isChromeTool(t.name)).length
  const shown = tools.filter((t) => embedOfTool(t.name, t.output, t.isError)).length
  const other = tools.length - agents - reads - edits - commands - web - browser - shown
  if (agents) parts.push(`handed out ${plural(agents, 'a task', 'tasks')}`)
  if (reads) parts.push(`looked through ${plural(reads, 'a file', 'files')}`)
  if (edits) parts.push(`edited ${plural(edits, 'a file', 'files')}`)
  if (commands) parts.push(`ran ${plural(commands, 'a command', 'commands')}`)
  if (web) parts.push(`checked ${plural(web, 'the web', 'web pages')}`)
  if (shown) parts.push(`showed you ${plural(shown, 'something', 'things')}`)
  if (browser) parts.push(`used Chrome${browser > 1 ? ` (${browser} steps)` : ''}`)
  if (other) parts.push(plural(other, 'one other step', 'other steps'))
  const text = parts.join(' · ')
  return text.charAt(0).toUpperCase() + text.slice(1)
}

// Steps you've opened (and the step opened in each), by block id, kept while
// their rows are off the page.
const openSteps = new Map<string, string | null>()

const Steps = memo(function Steps({ id, tools, projectId, root }: { id: string; tools: ToolItem[]; projectId?: string; root?: string }) {
  const [open, setOpenState] = useState(() => openSteps.has(id))
  const [openTool, setOpenToolState] = useState<string | null>(() => openSteps.get(id) ?? null)
  const setOpen = (on: boolean) => {
    if (on) openSteps.set(id, openTool)
    else openSteps.delete(id)
    setOpenState(on)
  }
  const setOpenTool = (tool: string | null) => {
    if (openSteps.has(id)) openSteps.set(id, tool)
    setOpenToolState(tool)
  }
  const running = tools.find((t) => !t.done)
  const failed = tools.some((t) => t.isError)
  // Screenshots and other pictures stay visible while the steps are folded.
  const images = tools.flatMap((t) => t.images ?? [])
  // Pictures ChatGPT made for a Claude thread (generate_image): shown full width under the steps, folded or not,
  // found again from the step's own result after a reload (src/shared/generatedImages.ts).
  const made = tools.flatMap((t) => {
    const path = generatedImageOfToolOutput(t.name, t.output)
    return path ? [{ id: t.id, path, prompt: generateImagePromptOf(t.input) }] : []
  })
  // What the orchestrator showed in its chat (show_in_chat, ORCH-35): opened right here, full width (ChatEmbedView.tsx).
  const embeds = tools.flatMap((t) => {
    const e = embedOfTool(t.name, t.output, t.isError)
    return e ? [e] : []
  })
  return (
    <div className="steps">
      <button className="steps-header" onClick={() => setOpen(!open)}>
        {running ? <span className="spinner" /> : <span className={failed ? 'steps-mark error' : 'steps-mark'}>{failed ? '!' : '✓'}</span>}
        <span className="ellipsis">{running ? running.label : stepsSummary(tools)}</span>
        <span className="chevron">{open ? '▾' : '›'}</span>
      </button>
      {!open && images.length > 0 && <ToolImages images={images.slice(-4)} more={images.length - 4} />}
      {projectId && made.length > 0 && (
        <div className="gen-images">
          {made.map((m) => (
            <GeneratedImage key={m.id} projectId={projectId} path={m.path} prompt={m.prompt} where="steps" />
          ))}
        </div>
      )}
      {projectId && embeds.map((e) => <ChatEmbedView key={e.id} projectId={projectId} embed={e} />)}
      {/* Open beside what these steps made: pictures, videos, pages (src/shared/artifacts.ts) */}
      {projectId && root && <ArtifactBar projectId={projectId} root={root} tools={tools} />}
      {/* Open beside an agent driving Chrome, Blender or an app right now: a live, watch-only view (src/shared/watch.ts) */}
      {projectId && <WatchBar projectId={projectId} tools={tools} />}
      {open && (
        <div className="steps-list">
          {tools.map((t) => (
            <div key={t.id} className="step">
              <button className="step-row" onClick={() => setOpenTool(openTool === t.id ? null : t.id)}>
                <span className={t.isError ? 'step-dot error' : t.done ? 'step-dot' : 'step-dot running'} />
                <span className="ellipsis">{t.label}</span>
              </button>
              {openTool !== t.id && t.images && <ToolImages images={t.images} />}
              {openTool === t.id && (
                <div className="step-detail">
                  <div className="step-detail-title">{isChromeTool(t.name) ? chromeToolShort(t.name) : t.name}</div>
                  <pre>{t.input}</pre>
                  {t.output !== undefined && (
                    <>
                      <div className="step-detail-title">{t.isError ? 'Error' : 'Result'}</div>
                      <pre>{t.output || '(no output)'}</pre>
                    </>
                  )}
                  {t.images && <ToolImages images={t.images} />}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
})

// Confirmed briefs you've unfolded, by item id, kept while their rows are off the page.
const openBriefs = new Set<string>()

// A very long message (e.g. a pasted log) shows its start and "Show all"; opened ones, by item id
// (kept in chatSearchStore.ts: the chat's search looks through what's shown).

// A message's words. With Reply on, each paragraph (split at blank lines) has its own Reply button;
// the words themselves are exactly what they were (ReplyBlocks.tsx).
function Words({ text }: { text: string }) {
  const replyable = useContext(ReplyKey) !== null
  if (!replyable) return <>{text}</>
  return (
    <>
      {paragraphsOf(text).map((p, i) => (
        <ReplyBlock key={i} tag="div" noun="paragraph" className="bubble-para" draft={textQuote('text', p)}>
          {p}
        </ReplyBlock>
      ))}
    </>
  )
}

// Your message: the parts you replied to (if any) as quotes, then your own words.
function UserText({ id, text }: { id: string; text: string }) {
  const { quotes, body } = useMemo(() => parseQuoted(text), [text])
  return (
    <>
      {quotes.length > 0 && (
        <div className="bubble-quotes" data-test="bubble-quotes">
          {quotes.map((q, i) => (
            <blockquote key={i} className="bubble-quote" title={q}>
              {q}
            </blockquote>
          ))}
        </div>
      )}
      {(body.trim() || !quotes.length) && <LongText id={id} text={body} />}
    </>
  )
}

function LongText({ id, text }: { id: string; text: string }) {
  const [all, setAll] = useState(() => isShownInFull(id))
  const folded = foldedText(text)
  if (!folded) return <Words text={text} />
  const toggle = () => {
    setShownInFull(id, !all)
    setAll(!all)
  }
  return (
    <>
      <Words text={all ? text : folded} />
      <div className="bubble-note">
        <button className="text-button bubble-more" onClick={toggle} title={all ? 'Fold it away again' : `The whole message (${text.length.toLocaleString()} characters)`}>
          {all ? 'Show less' : 'Show all'}
        </button>
      </div>
    </>
  )
}

// Each reply's formatted text, made once (by its text) rather than every time
// its row comes back on screen. A reply still streaming in isn't kept.
const MARKDOWN_KEPT = 300
const markdownMade = new Map<string, ReactElement>()
// Links open in your browser; localhost ones can also open in the Browser tab (BrowserLink).
// Code blocks are coloured with a Copy button, and mermaid / svg fences are shown as pictures (RichBlocks.tsx).
// Each block gets a Reply button when the chat has a message box to quote into (ReplyBlocks.tsx holds all of this).
const markdownOptions = {
  remarkPlugins: [remarkGfm],
  urlTransform: artifactUrlTransform,
  components: replyComponents
}

function markdown(text: string, streaming?: boolean): ReactElement {
  const made = markdownMade.get(text)
  if (made) {
    markdownMade.delete(text)
    markdownMade.set(text, made)
    return made
  }
  const element = Markdown({ ...markdownOptions, children: liftRawSvg(text) })
  if (streaming) return element
  markdownMade.set(text, element)
  while (markdownMade.size > MARKDOWN_KEPT) markdownMade.delete(markdownMade.keys().next().value!)
  return element
}

type MessageProps = { item: ChatItem; onPermission: (id: string, allow: PermissionAnswer) => void; projectId?: string; onEdit?: (id: string) => void; onDismiss?: DismissCall }

// Every card has the same Dismiss above it (CardDismiss.tsx, src/shared/cardDismiss.ts); messages and steps have none.
export const Message = memo(function Message(props: MessageProps) {
  // A finished stack is not in the chat's items: each of its cards is dismissed by its own id.
  const stack = props.item.kind === 'finished' ? props.item.stack : null
  const models = props.item.kind === 'finished-model' ? props.item.stack : null
  const onDismiss: DismissCall | undefined =
    stack && props.projectId && !props.onDismiss
      ? async () => { for (const c of stack) await api.dismissCard(props.projectId!, finishedCardId(c.tab, c.ref)) }
      : models && props.projectId && !props.onDismiss
        ? async () => { for (const c of models) await api.dismissCard(props.projectId!, finishedModelCardId(c.id)) }
        : props.onDismiss
  const body = <MessageBody item={props.item} onPermission={props.onPermission} projectId={props.projectId} onEdit={props.onEdit} />
  if (dismissWayOf(props.item.kind) === 'none') return body
  return (
    <DismissableCard item={props.item} projectId={props.projectId} onDismiss={onDismiss}>
      {body}
    </DismissableCard>
  )
})

// A message the engine never answered because the owner stopped its retries (REPO-46): Try again starts it again (the
// same conversation) and sends it, once.
function UnansweredNote({ projectId }: { projectId?: string }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const again = async () => {
    if (!projectId) return
    setBusy(true)
    setError('')
    try {
      await api.restartChat(projectId)
      await openChat(projectId)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="bubble-note bubble-unanswered" role="status" data-test="bubble-unanswered">
      <span>{STOPPED_NOTE}</span>
      {projectId && (
        <button type="button" className="text-button" data-test="bubble-try-again" disabled={busy} onClick={again} title="Start the chat again and send this message">
          {busy ? 'Starting…' : 'Try again'}
        </button>
      )}
      {error && <span className="error-line" title={error}>{error}</span>}
    </div>
  )
}

const MessageBody = memo(function MessageBody({ item, onPermission, projectId, onEdit }: Omit<MessageProps, 'onDismiss'>) {
  switch (item.kind) {
    case 'user': {
      // A reminder from Evani.App meant only for the orchestrator: one small closed line, its words inside.
      const note = orchestratorNote(item)
      if (note)
        return (
          <details className="msg-orchestrator-note" data-test="orchestrator-note">
            <summary title="Sent to the assistant, not to you">{note}</summary>
            <div className="msg-orchestrator-note-text">{item.text}</div>
          </details>
        )
      return (
        // A worker's report or an Evani.App / agent message gets the pale blue card (src/shared/messageOrigin.ts); colour only.
        <div className={messageOrigin(item) === 'ai' ? 'msg-user msg-ai' : 'msg-user'}>
          <div className={item.thread !== undefined ? 'bubble to-thread' : 'bubble'} ref={messageCopyRef(item.submitted?.revisions.at(-1)?.text ?? item.text)}>
            {item.remote && (
              <div className="bubble-note bubble-head" title="Typed on claude.ai or in the Claude phone app">
                From the web
              </div>
            )}
            {item.workerReport && (
              <div className="bubble-note bubble-head" title="Not from you: a finished helper's report, delivered to the orchestrator">
                Report from {item.workerReport.worker} on {item.workerReport.account}: {item.workerReport.task}
              </div>
            )}
            {item.forwardedFrom !== undefined && (
              <div className="bubble-note bubble-head" title="You sent this to that project first; it was forwarded here with Send to …">
                Forwarded from {item.forwardedFrom}
              </div>
            )}
            {item.thread !== undefined && (
              <div className="bubble-note bubble-head" title="The orchestrator passes this on to that thread's agent, word for word">
                To thread “{item.thread}”
              </div>
            )}
            <UserText id={item.id} text={item.submitted?.revisions.at(-1)?.text ?? item.text} />
            {item.images > 0 && <div className="bubble-note">📎 {item.images === 1 ? '1 image' : `${item.images} images`}</div>}
            {item.pending && <div className="bubble-note bubble-sending" role="status" data-test="bubble-sending">Sending…</div>}
            {/* The owner stopped the retries of an engine that never answered it (REPO-46): kept, and Try again sends it. */}
            {item.unanswered && <UnansweredNote projectId={projectId} />}
            {item.brief && (
              <details
                className="bubble-brief"
                open={openBriefs.has(item.id)}
                onToggle={(e) => (e.currentTarget.open ? openBriefs.add(item.id) : openBriefs.delete(item.id))}
              >
                <summary title="Sent with the brief you confirmed in the Vibe prompt engineer">✨ Confirmed brief</summary>
                <pre>{item.submitted?.revisions.at(-1)?.brief ?? item.brief}</pre>
              </details>
            )}
            {item.steer && !item.submitted?.revisions.length && (
              <div
                className="bubble-note"
                title="Sent while the agent was working: it reads it at its next step, without stopping what it's doing"
              >
                {item.seen ? 'Steer · read' : 'Steer · the agent reads it at its next step'}
              </div>
            )}
            {!!item.submitted?.revisions.length && <details className="sent-edit-history"><summary>Edited · {item.submitted.note}</summary><pre>Originally submitted: {item.text}</pre>{item.submitted.revisions.map((r) => <div key={r.revision}>Revision {r.revision} · {r.delivery}<pre>{r.text}</pre></div>)}</details>}
            {item.submitted && !item.submitted.eligible && (item.submitted.state === 'queued' || item.submitted.state === 'running' || item.submitted.state === 'failed' || item.submitted.note?.startsWith('Replacement canceled') || isNotSentNote(item.submitted.note)) && <div className="bubble-note" role="status">{item.submitted.note}</div>}
            {item.submitted?.eligible && onEdit && <div className="bubble-edit-actions"><button type="button" className="text-button bubble-edit" aria-label="Edit submitted message" title="Edit until this message’s reply finishes" onClick={() => onEdit(item.submitted!.id)}>Edit</button></div>}
          </div>
        </div>
      )
    }
    case 'assistant':
      return (
        <>
          {/* QQloop's hidden marker lines are never shown (src/shared/qqLoop.ts) */}
          {(() => {
            const shown = stripQQMarkers(item.text)
            return shown.trim() || item.text.trim() === '' ? <div className="msg-assistant markdown" ref={messageCopyRef(shown)}>{markdown(shown, item.streaming)}</div> : null
          })()}
          {/* Open on HTML pages and React components in the reply: the locked-down viewer (ReplyArtifacts.tsx) */}
          {!item.streaming && <ReplyArtifacts text={item.text} />}
        </>
      )
    case 'permission': {
      // The suggested choice (src/shared/cardSuggest.ts): a mark and a reason only; nothing is picked.
      // "Once" on a card without a once button is its Allow; never "Allow edits in <folder>".
      const suggest = item.decided ? undefined : permissionSuggestionOf(item)
      const recPick: PermissionPick | undefined = suggest && (suggest.pick === 'once' && !item.onceLabel ? 'allow' : suggest.pick)
      const recClass = (pick: PermissionPick, base?: string) => [base, recPick === pick ? 'recommended' : ''].filter(Boolean).join(' ') || undefined
      const recBadge = (pick: PermissionPick) => recPick === pick && <span className="rec-badge">Recommended</span>
      return (
        <div className={item.decided ? 'permission' : 'permission permission-edit'}>
          {/* Dismiss: top right inside the card, on its own short line above the words and buttons (CardDismiss.tsx). */}
          <CardDismissSlot />
          <div>
            <strong>{item.label}</strong>
            {item.scopedTool && <div className="permission-target small">{item.scopedTool}</div>}
            {(item.who || item.site) && (
              <div className="permission-target small">
                {item.who && <span title="The project and thread asking">{item.who}</span>}
                {item.site && (
                  <span className="permission-site" title={item.site}>
                    🌐 {item.site}
                  </span>
                )}
              </div>
            )}
            {/* permission-detail: its lines as written (one job's card lists what the job will do: cardDeskCore.ts jobCardDetail). */}
            {item.detail && <div className={item.consequence ? 'permission-consequence permission-detail small' : 'muted permission-detail small'}>{item.detail}</div>}
            {!item.decided && item.rememberUnavailable && (
              <div className="muted small" data-test="permission-remember-reason">Always allow is unavailable because {item.rememberUnavailable}.</div>
            )}
            {/* The raw command or file: only here, closed (src/shared/plainPermission.ts); an outside edit's
                full file path too, never on the card's face (src/shared/cardContract.ts). */}
            {(item.raw || (item.outsideEdit && item.file)) && (
              <details className="permission-details small">
                <summary>Details</summary>
                {item.outsideEdit && item.file && (
                  <div className="permission-file small" title={item.file} data-test="permission-file">
                    {item.file}
                  </div>
                )}
                {item.raw && <pre>{item.raw}</pre>}
              </details>
            )}
            {suggest && (
              <div className="rec-why small" data-test="permission-rec-why">
                <strong>Recommended:</strong> {suggest.why}
              </div>
            )}
            {!item.decided && !onPhone() && (
              <CardComment cardKey={`permission:${item.id}`} projectId={projectId} card={{ kind: 'Permission', title: item.label, worker: item.who }} decline={{ run: () => onPermission(item.id, false) }} />
            )}
          </div>
          {item.decided ? (
            <span className="muted small">
              {item.decided !== 'allow'
                ? (item.declinedLabel ?? 'Declined')
                : item.granted
                  ? `Allowed edits in ${item.grantLabel ?? 'that folder'}`
                  : item.grantedScope
                    ? (item.grantedScope === 'app' ? 'Always allowed across Evani.App' : 'Always allowed in this project')
                  : item.onceLabel && item.keyChoice !== 'freely'
                    ? (item.onceAllowedLabel ?? 'Allowed once')
                    : (item.allowedLabel ?? 'Allowed')}
            </span>
          ) : (
            // The same buttons on the paired phone: its calls run the PC's own (src/shared/remoteCards.ts, card.act).

            <div className="row permission-actions">
              <button className={recClass('decline')} onClick={() => onPermission(item.id, false)}>
                {item.declineLabel ?? 'Decline'}
                {recBadge('decline')}
              </button>
              {/* An edit outside the project: this change only, or the folder from now on (src/shared/editGrant.ts). */}
              {item.grantFolder && (
                <button
                  data-test="permission-allow-folder"
                  title={`Let this project edit files in ${item.grantFolder} and its subfolders without asking. You can remove it in Settings › Chat & agents › Safety.`}
                  onClick={() => onPermission(item.id, 'folder')}
                >
                  Allow edits in {item.grantLabel ?? 'this folder'}
                </button>
              )}
              {item.onceLabel ? (
                <>
                  <button className={recClass('allow')} data-test="permission-allow" onClick={() => onPermission(item.id, 'freely')}>
                    {item.scopedTool ? TOOL_GRANT_LABELS.project : item.allowLabel ?? 'Always allow'}
                    {recBadge('allow')}
                  </button>
                  {item.scopedTool && (
                    <button data-test="permission-allow-app" onClick={() => onPermission(item.id, 'app-wide')}>
                      {TOOL_GRANT_LABELS.app}
                    </button>
                  )}
                  <button className={recClass('once', 'primary')} data-test="permission-once" onClick={() => onPermission(item.id, 'once')}>
                    {item.onceLabel}
                    {recBadge('once')}
                  </button>
                </>
              ) : (
                <>
                  {item.rememberUnavailable && <button data-test="permission-always-unavailable" disabled>Always allow</button>}
                  <button className={recClass('allow', 'primary')} data-test="permission-allow" onClick={() => onPermission(item.id, true)}>
                    {item.allowLabel ?? (item.outsideEdit ? 'Allow this change' : 'Allow once')}
                    {recBadge('allow')}
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      )
    }
    case 'notice':
      return (
        <div className={item.tone === 'error' ? 'notice error' : 'notice'} title={item.detail}>
          {item.text}
          {item.link && <ProjectLink projectId={item.link.projectId} label={item.link.label} />}
          {(item.source || item.next) && <NoticeSourceLine source={item.source} next={item.next} projectId={projectId} />}
        </div>
      )
    case 'generated-image':
      // A picture ChatGPT made in this chat, from its saved file in the project (GeneratedImage.tsx).
      return projectId ? <GeneratedImage projectId={projectId} path={item.path} prompt={item.prompt} where="chat" /> : <div className="notice">Picture from ChatGPT: {item.path}</div>
    case 'ask':
      return <AskCard askId={item.askId} />
    case 'handoff':
      return <HandoffCard card={item.card} />
    case 'studio-review':
      return <StudioReviewCard card={item.card} />
    case 'delivery':
      // A finished file handed to the owner (deliver_file, ASK-21): its name, next step and Open folder.
      return <DeliveryCard card={item.card} />
    case 'sync-job':
      // A prompt of a project synced with other PCs: where it runs and how far it is ("Sync with…", SyncJobCard.tsx).
      return <SyncJobCard card={item.card} />
    case 'x-draft':
      return <XDraftNotice card={item.card} />
    case 'prior-art':
      return <PriorArtCard card={item.card} />
    case 'queue-skipped':
      return <QueueSkippedNote projectId={item.projectId} skipId={item.skipId} />
    case 'safeguard':
      return <SafeguardCard card={item.card} projectId={projectId} />
    case 'disk-reminder':
      // An old "time to check" card saved in a project's chat before Disk clean-up moved to EVANI AI alone (2 Dec 2026):
      // it draws nothing, on the PC and the phone, so it can neither open nor grey out anything in a project.
      return null
    case 'disk-all':
      return <DiskAllChatCard id={item.id} at={item.at} />
    case 'guide':
      // A fixed how-to from Evani.App (a button posted it; no model call): its words and links.
      return (
        <div className="msg-assistant markdown chat-guide" data-testid="chat-guide" aria-label={item.title} ref={messageCopyRef(item.text)}>
          <CardDismissSlot float />
          {markdown(item.text)}
          <div className="notice">From Evani.App · no AI was used</div>
        </div>
      )
    case 'own-model-down':
      return <OwnModelDownCard card={item.card} />
    case 'root-cause':
      return <RootCauseCard card={item.card} />
    case 'finished':
      // Finished columns or jobs a custom tab posted (FinishedCards.tsx): information only, added by ChatPanel.
      return <FinishedStack stack={item.stack} projectId={projectId} />
    case 'finished-model':
      // A finished Evani.commons column's 3D model, circling by itself (FinishedModelCard.tsx), added by ChatPanel.
      return <FinishedModelStack stack={item.stack} projectId={projectId} />
    default:
      // A card kind this build doesn't know (a newer PC): the phone shows its title and plain text, never nothing.
      return onPhone() ? <PhoneGenericCard item={item} /> : null
  }
})

// The quiet time under a message (src/shared/messageTime.ts); none for a reply with nothing to show.
function timeOf(item: ChatItem) {
  if (item.kind === 'assistant' && !stripQQMarkers(item.text).trim()) return null
  return messageTime(item.time)
}

function elapsed(since: number): string {
  const s = Math.floor((Date.now() - since) / 1000)
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
}

// "Working · 12s": ticks by itself, so the rest of the chat isn't redrawn every second.
function WorkingLine({ since }: { since: number }) {
  const [, setTick] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 1000)
    return () => clearInterval(timer)
  }, [since])
  return (
    <div className="working">
      <span className="spinner" /> Working · {elapsed(since)}
    </div>
  )
}

// A permission card's answer: Allow (true), Decline (false), "Allow edits in <folder>" on an
// edit outside the project (src/shared/editGrant.ts), or a key card's "Use it freely in this project" /
// "Just this once" (src/shared/keyFolderKeys.ts; its "Don't use it" is false).
export type PermissionAnswer = boolean | 'folder' | 'freely' | 'once' | 'app-wide'

interface Props {
  items: ChatItem[]
  busySince?: number
  emptyText: string
  // Earlier items aren't in the chat any more: a line at the top that opens the Transcript.
  earlier?: boolean
  onEarlier?: () => void
  onPermission: (id: string, allow: PermissionAnswer) => void
  // Where it's scrolled to survives a window reload under this name (reloadMemory.ts).
  memoryKey?: string
  // The project these messages belong to: things its agents made get an Open button (ArtifactBar.tsx).
  projectId?: string
  projectRoot?: string
  // The thread key of the message box that Reply quotes into (replyStore.ts); none: no Reply buttons.
  replyKey?: string
  onEdit?: (id: string) => void
  // The orchestrator chat: the header's search box highlights its matches here (ChatSearch.tsx).
  searchable?: boolean
  // Dismiss on a card, when it isn't a project chat's (EVANI AI's own chat): Tess's call. Default: the project's chat.
  onDismiss?: DismissCall
}

type Row =
  | { key: string; kind: 'earlier' }
  | { key: string; kind: 'block'; block: ChatBlock }
  | { key: string; kind: 'fold'; waiting: PendingWorkItem[] } // finished work waiting for Restart & update, as one line (restartFold.ts, pendingWork.ts)
  | { key: string; kind: 'working' }

// Which messages of a synced project carry the small PC badge for this PC (LocalPcBadge.tsx): the owner's own typed
// messages, and the first answer after each of them. (A synced job's own messages carry theirs: SyncJobCard.tsx.)
function localBadgeOf(rows: Row[], i: number, item: ChatItem): 'user' | 'ai' | null {
  if (item.kind === 'user') return !orchestratorNote(item) && messageOrigin(item) !== 'ai' && !item.remote && !item.workerReport && item.forwardedFrom === undefined && item.thread === undefined ? 'user' : null
  if (item.kind !== 'assistant') return null
  for (let k = i - 1; k >= 0; k--) {
    const r = rows[k]
    if (r.kind !== 'block' || r.block.type !== 'item') continue
    if (r.block.item.kind === 'assistant') return null
    if (r.block.item.kind === 'user') return localBadgeOf(rows, k, r.block.item) === 'user' ? 'ai' : null
  }
  return null
}

// Each block's estimated height, worked out once: the list adds up every row not
// yet drawn on each update, and a long chat's texts needn't be re-split per streamed word.
const estimates = new WeakMap<ChatBlock, number>()
function estimated(block: ChatBlock): number {
  let h = estimates.get(block)
  if (h === undefined) estimates.set(block, (h = estimateBlock(block)))
  return h
}

// Memoised: the chat around it re-renders for its own reasons (its header re-fitting while a divider is dragged, the
// draft box), and the list only needs to when its own inputs change.
export default memo(ChatMessages)

function ChatMessages({ items, busySince, emptyText, earlier, onEarlier, onPermission, memoryKey, projectId, projectRoot, replyKey, onEdit, searchable, onDismiss }: Props) {
  const list = useRef<VirtualListHandle>(null)
  const localPc = useContext(LocalPcContext) // this PC's name in a synced project's chat, else '' (no badge)
  // The chat's embeds, oldest first: only the newest few open by themselves (chatEmbedStore.ts).
  useEffect(() => {
    setChatEmbedOrder(items.flatMap((i) => (i.kind === 'tool' ? (embedOfTool(i.name, i.output, i.isError)?.id ?? []) : [])))
  }, [items])

  // The same functions every render, so rows don't re-render for new ones.
  const permissionRef = useRef(onPermission)
  permissionRef.current = onPermission
  const answer = useCallback((id: string, allow: PermissionAnswer) => permissionRef.current(id, allow), [])
  const editRef = useRef(onEdit)
  editRef.current = onEdit
  const edit = useCallback((id: string) => editRef.current?.(id), [])
  const earlierRef = useRef(onEarlier)
  earlierRef.current = onEarlier


  // Blocks unchanged since last time are the same objects, so their rows don't re-render.
  const previous = useRef<ChatBlock[]>([])
  const blocks = useMemo(() => (previous.current = toBlocks(items, previous.current)), [items])
  // A question card shows nothing until its request is known (AskCard): no row for it meanwhile.
  const asks = useAsks()
  const byId = useMemo(() => new Map(asks.map((r) => [r.id, r])), [asks])
  // Cards you set to "Check after restart" wait in one line at the end of the chat, and come back as
  // cards (in their place) once the running Evani.App has their change (src/shared/restartFold.ts).
  const update = useUpdatePending()
  const updatePending = update ? update.pending : null
  const ctx = useMemo<FoldContext>(
    () => ({ updatePending, runningBuiltAt: update?.runningBuiltAt, startedAt: update?.startedAt }),
    [updatePending, update?.runningBuiltAt, update?.startedAt]
  )
  // The same list "What's in this update" shows: finished work not in the installed build yet.
  const pending = usePendingWork()
  // (A build that comes in takes work off the list at once, before the list is read again.)
  const builtAt = update?.runningBuiltAt
  const mine = useMemo(
    () => (projectId ? pending.filter((i) => i.projectId === projectId && !inRunningBuild(i.endedAt, { updatePending, runningBuiltAt: builtAt })) : []),
    [pending, projectId, updatePending, builtAt]
  )
  const foldIds = useMemo(() => new Set(mine.flatMap((i) => i.cardIds)), [mine])
  const working = !!busySince
  const rows = useMemo(() => {
    const out: Row[] = []
    if (earlier) out.push({ key: 'earlier', kind: 'earlier' })
    const shown = blocks.filter((block) => !(block.type === 'item' && block.item.kind === 'ask' && !byId.has(block.item.askId)))
    const { rows: kept } = foldWaiting(shown, (b) => (b.type === 'item' && b.item.kind === 'ask' ? byId.get(b.item.askId) : undefined), ctx, foldIds)
    for (const block of kept) out.push({ key: block.id, kind: 'block', block })
    if (mine.length) out.push({ key: 'restart-fold', kind: 'fold', waiting: mine })
    if (working) out.push({ key: 'working', kind: 'working' })
    return out
  }, [blocks, byId, ctx, earlier, working, mine, foldIds])

  const itemKey = useCallback((i: number) => rows[i].key, [rows])
  const estimate = useCallback((i: number) => {
    const row = rows[i]
    return (row.kind === 'block' ? estimated(row.block) : 32) + (i === 0 ? 8 : 0)
  }, [rows])

  // A question card shown from a tag, a notification or Threads: bring its row
  // on screen; the card then centres itself (AskCard).
  const focus = useAskFocus()
  const jumped = useRef<string | null>(null)
  useEffect(() => {
    if (!focus) jumped.current = null
    if (!focus || jumped.current === focus) return
    // (A folded card: the line that holds it, which opens its list.)
    // (A permission request's Allow card, or a Research pick's Prior art card, is the chat's own item, named inside the request's key.)
    const ownItemId = ownCardItemId(asks.find((a) => a.id === focus) ?? { source: undefined, key: undefined, projectId: '' })
    const index = rows.findIndex(
      (r) => (r.kind === 'block' && r.block.type === 'item' && itemIsFocusedCard(r.block.item, focus, ownItemId)) || (r.kind === 'fold' && r.waiting.some((w) => w.cardIds.includes(focus)))
    )
    if (index < 0) return
    jumped.current = focus
    list.current?.scrollToIndex(index)
    // Then let the card's own smooth scroll take over.
    setTimeout(() => list.current?.stopScrolling(), 50)
  }, [focus, rows])

  // A safety-check notice's link to the message it stopped (NoticeSourceLine): bring that message on screen.
  useEffect(() => {
    const show = (e: Event) => {
      const d = (e as CustomEvent<{ projectId?: string; itemId?: string }>).detail
      if (!d?.itemId || (projectId && d.projectId !== projectId)) return
      const index = rows.findIndex((r) => r.kind === 'block' && r.block.type === 'item' && r.block.item.id === d.itemId)
      if (index >= 0) list.current?.scrollToIndex(index)
    }
    window.addEventListener(SHOW_CHAT_ITEM, show)
    return () => window.removeEventListener(SHOW_CHAT_ITEM, show)
  }, [projectId, rows])

  // The header's search box (ChatSearch.tsx): highlight its matches in the rows drawn, and bring the
  // active one on screen, even from a row not drawn yet (scrolled to first, then painted).
  const search = useChatSearch(searchable ? projectId : undefined)
  const rowsRef = useRef(rows)
  rowsRef.current = rows
  const revealing = useRef(0)
  useEffect(() => {
    if (!search.reveal || !search.spot) return
    const index = rowsRef.current.findIndex((r) => r.key === search.spot!.key)
    if (index < 0) return
    revealing.current = search.reveal
    list.current?.scrollToIndex(index)
  }, [search.reveal])
  const searchNow = useRef(search)
  searchNow.current = search
  useEffect(() => {
    if (!searchable) return
    const root = list.current?.element()
    let frame = 0
    const paint = () => {
      frame = 0
      const { query, spot, reveal } = searchNow.current
      const active = paintChatSearch(root ?? list.current?.element() ?? null, searchNeedle(query), spot)
      if (active && revealing.current === reveal && reveal) {
        revealing.current = 0
        list.current?.stopScrolling()
        revealRange(active, list.current?.element() ?? null)
      }
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(paint) }
    schedule()
    if (!root) return () => cancelAnimationFrame(frame)
    const observer = new MutationObserver(schedule)
    observer.observe(root, { childList: true, subtree: true, characterData: true })
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [searchable, search, rows.length > 0])
  useEffect(() => () => clearChatSearchPaint(), [])

  // One value per project: a new object each render re-rendered every file link in the chat.
  // A hook, so it stays above the early return below.
  const artifactScope = useMemo(() => ({ projectId, projectPath: projectRoot }), [projectId, projectRoot])

  if (!rows.length) {
    return (
      <div className="chat-scroll">
        <div className="chat-column">
          <p className="chat-empty">{emptyText}</p>
        </div>
      </div>
    )
  }

  // Each row is a slice of the chat's column: the same width, padding and gaps.
  const render = (i: number) => {
    const row = rows[i]
    const className = `chat-row${i === 0 ? ' first' : ''}${i === rows.length - 1 ? ' last' : ''}`
    if (row.kind === 'earlier')
      return (
        <div className={className}>
          <div className="notice">
            Earlier messages are in the{' '}
            <button className="text-button handoff-link" title="The whole conversation, with search and export" onClick={() => earlierRef.current?.()}>
              Transcript
            </button>
          </div>
        </div>
      )
    if (row.kind === 'fold')
      return (
        <div className={className}>
          <RestartFold waiting={row.waiting} />
        </div>
      )
    if (row.kind === 'working')
      return (
        <div className={className}>
          <WorkingLine since={busySince!} />

        </div>
      )
    const b = row.block
    if (b.type === 'steps') return <div className={className}><Steps id={b.id} tools={b.tools} projectId={projectId} root={projectRoot} /></div>
    // Its time, unless the message just before it (one reply in pieces) shows the same one.
    const stamp = timeOf(b.item)
    const before = rows[i - 1]
    const same = !!stamp && before?.kind === 'block' && before.block.type === 'item' && before.block.item.kind === b.item.kind && timeOf(before.block.item)?.text === stamp.text
    const message = <Message item={b.item} onPermission={answer} projectId={projectId} onEdit={onEdit ? edit : undefined} onDismiss={onDismiss} />
    const side = localPc ? localBadgeOf(rows, i, b.item) : null
    return (
      <div className={className}>
        {side ? (
          <div className={side === 'user' ? 'pc-local-user' : 'pc-local-ai'} data-test="local-pc-message">
            <PcBadge pc={localPc} title={localBadgeTitle(localPc, side === 'user' ? 'typed' : 'ran')} part={side === 'user' ? 'typed' : 'ran'} test="local-pc-badge" />
            {message}
          </div>
        ) : (
          message
        )}
        {((stamp && !same) || !!b.repeats) && (
          <div className={b.item.kind === 'notice' || orchestratorNote(b.item) ? 'msg-time mid' : b.item.kind === 'user' ? 'msg-time mine' : 'msg-time'} title={stamp?.title}>
            {stamp && !same ? stamp.text : ''}
            {b.repeats ? `${stamp && !same ? ' · ' : ''}shown ${b.repeats} times` : ''}
          </div>
        )}
      </div>
    )
  }

  return (
    <LocalArtifactScope.Provider value={artifactScope}><ReplyKey.Provider value={replyKey ?? null}>
      <VirtualList ref={list} className="chat-scroll" count={rows.length} itemKey={itemKey} estimate={estimate} render={render} stickWithin={80} memoryKey={memoryKey} />
    </ReplyKey.Provider></LocalArtifactScope.Provider>
  )
}

// ---- Search highlights (the header's search box, ChatSearch.tsx) ----
// Marked with the CSS Custom Highlight API: the drawn messages, their markdown, code and
// links are left exactly as they are. Only the words of your messages and the orchestrator's
// replies are looked through (src/shared/chatSearch.ts says which).

const MATCH = 'chat-search-match'
const CURRENT = 'chat-search-current'
type Registry = Map<string, unknown>
const registry = (): Registry | undefined => (globalThis as { CSS?: { highlights?: Registry } }).CSS?.highlights

export function clearChatSearchPaint(): void {
  registry()?.delete(MATCH)
  registry()?.delete(CURRENT)
}

// Not searched: buttons (Reply, Copy, Show all), notes on a bubble, a code block's head,
// pictures drawn from svg, folded details.
const SKIP = 'button, .bubble-note, .rich-head, svg, details, style, script, [aria-hidden="true"]'
const BLOCK = /^(P|DIV|LI|PRE|TD|TH|H[1-6]|BLOCKQUOTE|TR|UL|OL|TABLE)$/

// A message's drawn words as one string (a line break between blocks, as the search counts them),
// with each text node's place in it.
function drawnText(area: HTMLElement): { text: string; nodes: { node: Text; at: number }[] } {
  const nodes: { node: Text; at: number }[] = []
  let text = ''
  let lastBlock: Element | null = null
  const walker = document.createTreeWalker(area, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest(SKIP) && area.contains(n.parentElement.closest(SKIP)) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT)
  })
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    let block: Element | null = node.parentElement
    while (block && block !== area && !BLOCK.test(block.tagName)) block = block.parentElement
    if (lastBlock && block !== lastBlock && text && !text.endsWith('\n')) text += '\n'
    lastBlock = block
    nodes.push({ node, at: text.length })
    text += node.data
  }
  return { text, nodes }
}

function rangeOf(nodes: { node: Text; at: number }[], start: number, end: number): Range | null {
  const range = new Range()
  let started = false
  for (let i = 0; i < nodes.length; i++) {
    const { node, at } = nodes[i]
    const stop = at + node.data.length
    if (!started && start >= at && start < stop) {
      range.setStart(node, start - at)
      started = true
    }
    if (started && end > at && end <= stop) {
      range.setEnd(node, end - at)
      return range
    }
  }
  return null
}

// Paints every match in what's drawn; returns the active match's range when it's drawn.
export function paintChatSearch(root: HTMLElement | null, needle: string, spot: { key: string; occurrence: number } | null): Range | null {
  const reg = registry()
  const Highlight = (globalThis as { Highlight?: new (...r: Range[]) => { add: (r: Range) => void } }).Highlight
  if (!reg || !Highlight) return null
  if (!root || !needle) {
    clearChatSearchPaint()
    return null
  }
  const all = new Highlight()
  let active: Range | null = null
  for (const row of root.querySelectorAll<HTMLElement>('[data-key]')) {
    const ranges: Range[] = []
    for (const area of row.querySelectorAll<HTMLElement>('.msg-user .bubble, .msg-assistant')) {
      const { text, nodes } = drawnText(area)
      for (const at of matchOffsets(text, needle)) {
        const range = rangeOf(nodes, at, at + needle.length)
        if (range) ranges.push(range)
      }
    }
    for (const r of ranges) all.add(r)
    if (spot && row.dataset.key === spot.key && ranges.length) active = ranges[Math.min(spot.occurrence, ranges.length - 1)]
  }
  reg.set(MATCH, all)
  if (active) reg.set(CURRENT, new Highlight(active))
  else reg.delete(CURRENT)
  return active
}

// Scrolls the chat so the match sits a third of the way down (and a code block holding it, sideways or down).
function revealRange(range: Range, root: HTMLElement | null): void {
  if (!root) return
  const inner = range.startContainer.parentElement?.closest('pre')
  if (inner) {
    const box = range.getBoundingClientRect()
    const area = inner.getBoundingClientRect()
    if (inner.scrollHeight > inner.clientHeight && (box.top < area.top || box.bottom > area.bottom)) inner.scrollTop += box.top - (area.top + inner.clientHeight / 3)
    if (inner.scrollWidth > inner.clientWidth && (box.left < area.left || box.right > area.right)) inner.scrollLeft += box.left - (area.left + inner.clientWidth / 3)
  }
  const box = range.getBoundingClientRect()
  const view = root.getBoundingClientRect()
  if (box.top < view.top + 40 || box.bottom > view.bottom - 40) root.scrollTop += box.top - (view.top + view.height / 3)
}
