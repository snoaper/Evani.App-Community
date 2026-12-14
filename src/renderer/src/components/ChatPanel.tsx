// The chat side: the project's one orchestrator conversation, shown as a
// normal chat. It starts by itself when you open the project and always picks
// up where it left off. You only talk to the orchestrator; it hands work to
// worker agents (see Threads) and keeps running while you look at other projects.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { switchViewShown } from '../projectSwitchStore'
import { allDrafts, clearSentDraft, DRAFTS_KEY, draftGeneration, draftOf, onDraftsChange, writeDraft } from '../composerDraftStore'
import { ChatStatusBadge, ReadinessBanner } from './ClaudeStatus'
import { CodexChatControls } from './CodexChatControls'
import type { AppState, ChatEffort, ImageAttachment, PermissionChoice, Project } from '../../../shared/types'
import { CEO_LABEL, CEO_MODE, CEO_PICKER_TITLE, JOB_CEO_PICKER_TITLE, ceoOf, composerPickerMode } from '../../../shared/ceoMode'
import { MODEL_LABEL } from '../../../shared/workers'
import { blueSendShows, pinkSendWhy } from '../../../shared/chatSendGate'
import { EFFORT_LABEL } from '../../../shared/modelCatalog'
import { modelChoices } from '../../../shared/modelToggles'
import { useModelCatalog, useModelToggles } from '../modelCatalogStore'
import { autoGrow } from '../autoGrow'
import { useProviderAccounts } from '../providerStore'
import { chatProviderOf } from '../../../shared/projectAccounts'
import { useModelProviders } from '../modelProviderStore'
import { api, errorText } from '../util'
import { openChat, useChat } from '../chatStore'
import { openTranscript } from '../transcriptStore'
import ChatMessages, { type PermissionAnswer } from './ChatMessages'
import ChatSearch from './ChatSearch'
import { useHeaderFit } from '../useHeaderFit'
import { SHRINK_MIN } from '../../../shared/chatHeaderFit'
import type { SendMode } from '../../../shared/types'
import { useQueue } from '../queueStore'
import QueuedMessages, { sendModeFor } from './QueuedMessages'
import { ChromeControl } from './Chrome'
import { AccountControl, AccountSuggestionBanner } from './AccountControl'
import { accountModeOf } from '../../../shared/accountPolicy'
import ContextMeter, { CacheHint, ColdSendNote, noteColdSent, noteColdShortenFailed, coldShortenSkipped, useContextInfo, useKeepWarm } from './ContextMeter'
import ColdAskSheet from './ColdAskSheet'
import { COLD_SHORTENING_STATUS, coldPlan, coldSend, coldSendActionOf, type ColdAnswer, type ColdCompactResult } from '../../../shared/coldCompact'
import { scheduleMessage } from '../scheduleStore'
import type { Settings } from '../../../shared/types'
import { engineerCardKey, engineerCardsLoaded, engineerEnabled, settlePendingCard, startPendingCard, useEngineerCards } from '../promptEngineerStore'
import { engineerGate } from '../../../shared/promptEngineerGate'
import { BLUE_LABEL, PINK_LABEL, blueModeFor, blueTitle, pinkTitle, twoSendButtonsOn, type SendVia } from '../../../shared/twoSendButtons'
import PromptEngineerCard, { SavedToNextSteps } from './PromptEngineerCard'
import { tmsAvailableIn } from '../../../shared/tmsSkill'
import { hiddenTabsFor } from '../../../shared/projectTabs'
import DictationButton from './DictationButton'
import { ChatMenu } from './ConversationMenu'
import HandoffSheet from './HandoffSheet'
import { openHandoff, useHandoff } from '../handoffStore'
import { costUnitOf } from '../../../shared/cacheWarmth'
import { withReferences, type FileRef } from '../../../shared/attachRule'
import { useImageAttach, type PreparedImage } from '../useImageAttach'
import { AttachError, ImagePickButton, ImageThumbs } from './ImageAttach'
import { recall, remember } from '../reloadMemory'
import { PausedBanner } from './WorkControls'
import { TessOrb } from './TessView'
import { openTess } from '../tessStore'
import ThemeToggle from './ThemeToggle'
import { SplitExpandButton } from './SplitExpandButton'
import { ProcButton } from './ProcessManager'
import ReplyChips from './ReplyChips'
import PinnedChips from './PinnedChips'
import { FinishedPins } from './FinishedCards'
import SyncRunOn from './SyncRunOn'
import { LocalPcScope } from './LocalPcBadge'
import { finishedAct, pinnedColumnsNow, recipeNow, useFinished } from '../finishedStore'
import { pinnedColumnsBlock } from '../../../shared/finishedCards'
import { recipeMessage } from '../../../shared/recipe'
import RecipePill from './RecipePill'
import { mixFinished } from '../../../shared/finishedCards'
import { mixFinishedModels } from '../../../shared/finishedModels'
import { useFinishedModels } from '../finishedModelsStore'
import { holdPinsForCard, markPinsSent, pinsOf, settlePinsForCards, usePins } from '../pinStore'
import { buildPinnedContext } from '../../../shared/pinned'
import { removeReplyQuote, replyQuotes, useFocusOnReply } from '../replyStore'
import { quoteImages, replyJobOf, withQuotes } from '../../../shared/replyQuote'
import { withMentionNotes, type MentionPick } from '../../../shared/mentions'
import { useMentionThreads } from '../useMentionThreads'
import { userProjects } from '../../../shared/assistant'
import MentionField from './MentionField'
import { heldPlaceholder } from '../../../shared/heldLabels'
import { useAccounts } from '../accountStore'
import { providerModelGroups } from '../../../shared/providerModelSettings'
import { MODEL_DISCOVERY_UNAVAILABLE, resolveOrchestrator } from '../../../shared/accountOrchestrator'
import { useSentMessageEdits } from '../sentMessageEditsStore'
import SentMessageEditor from './SentMessageEditor'
import CloudModelsControl from './CloudModelsControl'
import { onPhone } from '../onPhone'
import PhoneComposerControls, { PhoneAttachmentPicker } from './PhoneComposerControls'
import { PHONE_FILE_EXT, PHONE_MAX_FILE, type PhoneFile } from '../../../shared/remoteComposer'
import type { SentEditDraft } from '../../../shared/sentMessageEdits'
import { SIDEBAR_TIPS } from '../../../shared/quickChats'
import { createPhoneSend, PHONE_SEND_TIMEOUT_TEXT, restoredDraft, startPhoneSend } from '../../../shared/phoneSend'
import { sentItemIds } from '../../../shared/sentPlace'
import { chatOpenInlineOn } from '../../../shared/chatEmbeds'
import { setChatOpenInline } from '../chatEmbedStore'
import { SendPlaneIcon, SparklesIcon } from './ComposerSendIcons'
import { WorkspaceQuestion } from './WorkspaceQuestion'
import { investigationOnly } from '../../../shared/workspaceQuestion'

// One per page, so a remounted chat panel still sees a send that is waiting for the PC (phone only).
const phoneSend = createPhoneSend({ describe: errorText })

// localStorage key for unsent text, by project id (read by RestartDialog too).
export { DRAFTS_KEY }

const MODES: { value: PermissionChoice; label: string }[] = [
  { value: 'default', label: 'Ask permissions' },
  { value: 'acceptEdits', label: 'Accept edits' },
  { value: 'plan', label: 'Plan mode' },
  { value: 'bypassPermissions', label: 'Bypass permissions' },
  // CEO mode (OWN-13, src/shared/ceoMode.ts): for the next message's job only; it never spends real money.
  { value: CEO_MODE, label: CEO_LABEL }
]

// A text attachment (e.g. an email from the Mail tab): shown as a chip and added
// to the end of the message when you send it.
export interface TextAttachment {
  title: string
  text: string
  phoneFile?: PhoneFile
}

interface Props {
  project: Project | null
  effort: ChatEffort
  settings?: Settings // for the Vibe prompt engineer default
  onStateChange: (state: AppState) => void
  working?: boolean // some of its threads are running (Pause and Stop show for them too)
  projects?: Project[] // every project Evani.App knows: what "@" in the box offers (shared/mentions.ts)
  // EVANI AI's own orchestrator (TessView.tsx): her face, name and words; `above` goes over the chat.
  assistant?: boolean
  above?: React.ReactNode
  // Right-click the chat's name: the chat's own menu (App.tsx: "Open in new window", src/shared/popoutWindows.ts).
  onTitleMenu?: (e: React.MouseEvent) => void
}

export default function ChatPanel({ project, effort, settings, onStateChange, working = false, assistant = false, above, projects, onTitleMenu }: Props) {
  const phone = onPhone()
  // The header bar's fit at its own width: search box or icon, shortened labels, two rows (useHeaderFit.ts).
  const [headerBar, setHeaderBar] = useState<HTMLDivElement | null>(null)
  const header = useHeaderFit(phone ? null : headerBar)
  const phoneSettingsBusy = useRef(false)
  const phoneFilesPending = useRef(new Map<string, number>())
  // Phone only: a message sent but not yet acknowledged by the PC, by project id (shared/phoneSend.ts).
  const [sending, setSending] = useState<Record<string, { text: string; images: number }>>({})
  // "CEO" picked in the permission menu for the next message, by project (OWN-13, the owner's per-job CEO mode): only
  // that message's job runs in CEO mode; cleared once it is sent, so the next job keeps the chat's own mode.
  const [nextJobCeo, setNextJobCeo] = useState<Record<string, true>>({})
  const [questionMode, setQuestionMode] = useState<'read' | 'text' | null>(null)
  useEffect(() => setQuestionMode(null), [project?.id])
  const chat = useChat(project?.id)
  // A switch to this project: its chat and message box are in the page now (the switch's timing, projectSwitchStore.ts).
  const hasChat = !!chat
  useLayoutEffect(() => {
    if (project) switchViewShown(project.id, hasChat)
  }, [project?.id])
  const sentMessages = useSentMessageEdits(project?.id)
  const [messageEdits, setMessageEdits] = useState<Record<string, SentEditDraft>>({})
  const messageEditsNow = useRef(messageEdits)
  messageEditsNow.current = messageEdits
  const openingEdit = useRef(new Set<string>())
  const input = useRef<HTMLTextAreaElement>(null)
  // The models Claude Code offers and the effort levels each takes (src/main/modelCatalog.ts).
  // Only the models and efforts switched on in Settings > Models; a saved one that's off shows the one used instead.
  const fullCatalog = useModelCatalog()
  const toggles = useModelToggles()
  // The active chat account supplies the single orchestrator/prompt-engineer model choice.
  const openaiAccounts = useProviderAccounts()
  const chatOpenAi = project?.chatAccount ? openaiAccounts.find((a) => a.id === project.chatAccount) : undefined
  // The same for models of your own (src/main/modelProviders.ts).
  const customProviders = useModelProviders()
  const claudeAccounts = useAccounts()
  let pick = { model: '', shownModel: '', effort: undefined as ChatEffort | undefined, gone: false, note: undefined as string | undefined, switched: undefined as string | undefined }
  try {
    const route = resolveOrchestrator(settings || { orchestratorEffort: effort } as Settings, project ?? undefined, providerModelGroups(fullCatalog, claudeAccounts, openaiAccounts, customProviders))
    pick = { ...pick, model: route.model, shownModel: route.model, effort: route.effort as ChatEffort | undefined, note: route.note }
  } catch (e) { pick.note = errorText(e) }
  const chatModels = modelChoices(fullCatalog.models, pick.model, toggles)
  const pickEfforts = chatModels.find((m) => m.id === pick.model)?.efforts ?? []
  const chatProv = chatProviderOf(project, customProviders)
  // Vibe prompt engineer: cards waiting for you to confirm (see PromptEngineerCard).
  const engineerCards = useEngineerCards(project?.id)
  // Emails held by a brief card that has gone (its brief was sent) are used up now.
  const pinList = usePins(project?.id)
  useEffect(() => {
    if (project && engineerCardsLoaded(project.id) && pinList.some((p) => p.held)) settlePinsForCards(project.id, new Set(engineerCards.map((c) => c.id)))
  }, [project?.id, engineerCards, pinList])
  const queue = useQueue(project?.id)
  // How full the context window is and whether the prompt cache is hot (ContextMeter).
  const context = useContextInfo(project?.chatAccount ? undefined : project?.id, chat)
  // Keep-warm pings and how this chat is paid for (the cold-send note, the ring's menu, the ⋯ menu).
  const warmth = useKeepWarm(project?.id, chat, project ?? undefined)
  // "Start a new conversation": its sheet above the message box and its background run (handoffStore.ts, shared/handoffSheet.ts).
  const handoff = useHandoff(project?.id)
  // A message sent after the saved context expired (src/shared/coldCompact.ts): the shortening that runs first, and the
  // pop-up from behind the chat that asks first in "Ask me" mode (Settings > Replies). Both leave the words in the box.
  const shortenChat = { chatAccount: project?.chatAccount, chatProvider: project?.chatProvider ?? (chatProv ? 'own' : undefined), busy: !!chat?.busy, phone }
  const shortening = useRef(new Map<string, Promise<ColdCompactResult>>())
  const [shorteningUi, setShorteningUi] = useState<Record<string, boolean>>({})
  const startShortening = (id: string): Promise<ColdCompactResult> => {
    const run = api.coldCompact(id).catch((): ColdCompactResult => ({ status: 'failed' }))
    shortening.current.set(id, run)
    setShorteningUi((all) => ({ ...all, [id]: true }))
    void run.then(() => {
      shortening.current.delete(id)
      setShorteningUi((all) => { const next = { ...all }; delete next[id]; return next })
    })
    return run
  }
  const [coldAsk, setColdAsk] = useState<string | null>(null)
  const coldAskNow = useRef<{ projectId: string; resolve: (a: ColdAnswer) => void } | null>(null)
  const askCold = (id: string): Promise<ColdAnswer> => new Promise((resolve) => {
    coldAskNow.current?.resolve('cancel')
    coldAskNow.current = { projectId: id, resolve }
    setColdAsk(id)
  })
  const answerCold = (answer: ColdAnswer) => {
    const ask = coldAskNow.current
    coldAskNow.current = null
    setColdAsk(null)
    ask?.resolve(answer)
    input.current?.focus()
  }
  // Another project opened (or this closed) while it asks: nothing is sent; the words stay in their box.
  useEffect(() => () => { coldAskNow.current?.resolve('cancel'); coldAskNow.current = null; setColdAsk(null) }, [project?.id])
  // Unsent text per project: one store for every chat box in this window (composerDraftStore.ts), saved as it changes,
  // so an accepted send empties the box you see even if this box was redrawn while it waited.
  const [, redrawDrafts] = useState(0)
  useEffect(() => onDraftsChange(() => redrawDrafts((n) => n + 1)), [])
  const drafts = allDrafts()
  const [error, setError] = useState('')
  // Pictures being attached (paste, drop, the + picker; useImageAttach.ts): kept across a
  // window reload (reloadMemory.ts) if they're for this project. Other files dropped or
  // pasted from Explorer are added to the message by their path, so the orchestrator can read them.
  const [initialImages] = useState<PreparedImage[]>(() => {
    const kept = recall<{ projectId?: string; list: PreparedImage[] }>('composer:attachments')
    return kept && kept.projectId === project?.id && Array.isArray(kept.list) ? kept.list.map((a, i) => ({ ...a, name: a.name || `picture ${i + 1}` })) : []
  })
  // Files linked by their path (not copied) are kept the same way.
  const [initialRefs] = useState<FileRef[]>(() => {
    const kept = recall<{ projectId?: string; refs: FileRef[] }>('composer:references')
    return kept && kept.projectId === project?.id && Array.isArray(kept.refs) ? kept.refs.filter((r) => r && typeof r.path === 'string' && r.path) : []
  })
  const projectNow = useRef(project?.id)
  projectNow.current = project?.id
  const attach = useImageAttach({
    scope: phone ? project?.id : undefined,
    initial: initialImages,
    initialRefs,
    // Any file can be attached on the PC: small pictures go in the message, everything else is linked by its path (shared/attachRule.ts). The phone's own file picker stays as it is.
    references: !phone,
    onOther: (files) => {
      const id = projectNow.current
      if (!id) return false
      if (phone) {
        phoneFilesPending.current.set(id, (phoneFilesPending.current.get(id) || 0) + 1)
        void (async () => {
          try {
            for (const file of files) {
              if (!PHONE_FILE_EXT.test(file.name)) throw Error('Choose a supported text, source, CSV, JSON or PDF file.')
              if (!file.size || file.size > PHONE_MAX_FILE) throw Error('Files must be nonempty and at most 10 MB.')
              if ((docsNow.current[id] || []).filter(d => d.phoneFile).length >= 10) throw Error('Up to 10 files can go with one message.')
              const data = await new Promise<string>((resolve, reject) => {
                const reader = new FileReader()
                reader.onerror = () => reject(Error('That file could not be read. Choose it again.'))
                reader.onload = () => resolve(String(reader.result).split(',')[1])
                reader.readAsDataURL(file)
              })
              writeDocs(id, list => [...list, { title: file.name, text: '', phoneFile: { name: file.name, data } }])
            }
          } catch (e) { if (projectNow.current === id) setError(errorText(e)) }
          finally { phoneFilesPending.current.set(id, Math.max(0, (phoneFilesPending.current.get(id) || 1) - 1)) }
        })()
        return true
      }
      return false // the PC side never gets here: useImageAttach takes every file itself
    }
  })
  const attachments = attach.images
  const attachmentsNow = useRef({ projectId: project?.id, list: attachments })
  attachmentsNow.current = { projectId: project?.id, list: attachments }
  useEffect(() => remember('composer:attachments', () => (attachmentsNow.current.list.length ? attachmentsNow.current : undefined)), [])
  const refsNow = useRef({ projectId: project?.id, refs: attach.refs })
  refsNow.current = { projectId: project?.id, refs: attach.refs }
  useEffect(() => remember('composer:references', () => (refsNow.current.refs.length ? refsNow.current : undefined)), [])
  // Text attachments, by project id (the Mail tab's "Attach to chat").
  const [docs, setDocs] = useState<Record<string, TextAttachment[]>>({})
  const docsNow = useRef(docs)
  const writeDocs = (id: string, update: (list: TextAttachment[]) => TextAttachment[]) => {
    const previous = docsNow.current[id] ?? []
    const next = update(previous)
    if (next === previous) return
    docsNow.current = { ...docsNow.current, [id]: next }
    setDocs(docsNow.current)
  }
  const pendingSubmissions = useRef(new Set<{
    projectId: string
    generation: number
    images: PreparedImage[]
    refs: FileRef[]
    docs: TextAttachment[] | undefined
    quotes: ReturnType<typeof replyQuotes>
  }>())
  const latestSubmission = useRef(new Map<string, object>())

  // "Reply" on a part of a message quotes it above this box (replyStore.ts); the box takes focus.
  useFocusOnReply(project?.id, input)

  // "@" in the box offers every project (not EVANI AI's own); the registry, not the typed text, gives each one's folder.
  const mentionable = useMemo(() => userProjects(projects ?? []).map((p) => ({ id: p.id, name: p.name, path: p.path })), [projects])
  // ... and this project's threads, by title (the note carries each one's id, status and latest report).
  const mentionableThreads = useMentionThreads(project?.id, project?.path)
  // Threads picked from the "@" list in this message, by id (MentionField.tsx): sent as the threads they are, whatever their words.
  const mentionPicks = useRef<MentionPick[]>([])
  const draft = project ? drafts[project.id] ?? '' : ''
  const projectDocs = project ? docs[project.id] ?? [] : []
  const setDraft = (text: string) => project && writeDraft(project.id, text)

  // Open (and if needed start) the selected project's orchestrator.
  // On the phone (remote/remoteApi.ts) also after each reconnection to the PC: an opening cut off by the PC's
  // restart, or refused while it was busy, would otherwise leave the chat empty until another project is picked.
  useEffect(() => {
    if (!project) return
    const open = () => {
      setError('')
      openFailure.current = undefined
      openChat(project.id).catch((e) => { openFailure.current = { text: errorText(e), route: routeNow.current }; setError(errorText(e)) })
    }
    open()
    input.current?.focus()
    return (api as { onRemoteReady?: (cb: () => void) => () => void }).onRemoteReady?.(open)
  }, [project?.id])

  // An opening error belongs to the routing it was made for. Once the project's account,
  // provider or model changes and its orchestrator resolves, the old banner is stale:
  // open again (no message is replayed) and show only what that attempt says.
  const routeKey = JSON.stringify([project?.id, project?.accountId, project?.chatAccount, project?.chatProvider, project?.chatProviderModel, pick.model])
  const routeNow = useRef(routeKey)
  routeNow.current = routeKey
  const openFailure = useRef<{ text: string; route: string } | undefined>(undefined)
  useEffect(() => {
    const failed = openFailure.current
    if (!project || !failed || failed.route === routeKey || error !== failed.text || !pick.model) return
    openFailure.current = undefined
    let current = true
    setError(previous => previous === failed.text ? '' : previous)
    void openChat(project.id).catch(e => {
      if (current) { openFailure.current = { text: errorText(e), route: routeNow.current }; setError(errorText(e)) }
    })
    return () => { current = false }
  }, [routeKey])

  // An earlier opening attempt can fail while discovery is still loading. The
  // composer error is local state, so a catalogue event alone cannot clear it.
  // Retry only this exact recovered condition, without replaying any message.
  useEffect(() => {
    if (!project || error !== MODEL_DISCOVERY_UNAVAILABLE || chatOpenAi?.modelsStatus !== 'ready' || !pick.model || pick.note) return
    let current = true
    void openChat(project.id).then(() => {
      if (current) setError(previous => previous === MODEL_DISCOVERY_UNAVAILABLE ? '' : previous)
    }).catch(e => {
      if (current) setError(previous => previous === MODEL_DISCOVERY_UNAVAILABLE ? errorText(e) : previous)
    })
    return () => { current = false }
  }, [project?.id, project?.chatAccount, error, chatOpenAi?.modelsStatus, pick.model, pick.note])

  // Text handed to the message box from elsewhere (e.g. Next steps' "Put in chat box").
  // It can bring pictures too (the Viewer's review screenshots), and text attachments
  // (an email from the Mail tab), which show as chips until you send.
  const composeProject = useRef<string | undefined>(undefined)
  composeProject.current = project?.id
  // Pictures for a project that isn't shown yet (e.g. "Send to …" switching to it): added once it is.
  const pendingImages = useRef<Record<string, ImageAttachment[]>>({})
  const attachImages = (images: ImageAttachment[]) => attach.addAttachments(images)
  useEffect(() => {
    const onCompose = (e: Event) => {
      const { projectId, text, images, attachments: texts } = (
        e as CustomEvent<{ projectId: string; text?: string; images?: ImageAttachment[]; attachments?: TextAttachment[] }>
      ).detail
      const valid = (texts ?? []).filter((t) => t && typeof t.title === 'string' && typeof t.text === 'string' && t.text)
      if (valid.length) writeDocs(projectId, (list) => [...list, ...valid.map((t) => ({ title: t.title, text: t.text }))])
      if (text) writeDraft(projectId, (draft) => draft.trim() ? `${draft}\n\n${text}` : text)
      if (images?.length && projectId === composeProject.current) attachImages(images)
      else if (images?.length) pendingImages.current[projectId] = [...(pendingImages.current[projectId] ?? []), ...images]
      input.current?.focus()
    }
    window.addEventListener('vibedeck:compose', onCompose)
    return () => window.removeEventListener('vibedeck:compose', onCompose)
  }, [])
  useEffect(() => {
    const waiting = project ? pendingImages.current[project.id] : undefined
    if (!project || !waiting) return
    delete pendingImages.current[project.id]
    attachImages(waiting)
  }, [project?.id])

  // Grow the message box with its text, up to a limit.
  useEffect(() => {
    const el = input.current
    if (!el) return
    autoGrow(el)
  }, [draft])

  // While Claude is working: steer (send now; it reads it at its next step) or
  // queue (sent when its turn ends). Otherwise both just send.
  // `via`: the two send buttons (shared/twoSendButtons.ts) decide this one message; with the option on, every other
  // way of sending (Enter, Queue) is a straight send. Off (or the phone): undefined, the ✨ switch decides as always.
  const send = async (mode: SendMode = 'steer', via?: SendVia) => {
    via = twoSendButtonsOn(settings) && !phone ? via ?? 'straight' : undefined
    const draft = project ? draftOf(project.id) : ''
    const attachments = attach.snapshot()
    const linked = attach.snapshotRefs() // files sent as a link to their path
    const projectDocs = project ? docsNow.current[project.id] ?? [] : []
    if (!project || (!draft.trim() && !attachments.length && !linked.length && !projectDocs.length)) return
    if (!phone && !assistant && !project.quickChat && investigationOnly(draft)) {
      setQuestionMode('read')
      return
    }
    // Phone: one send at a time; a second tap or Enter while the first waits does nothing.
    if (phone && phoneSend.busy(project.id)) return
    if (phoneSettingsBusy.current) return setError('Still saving your chat controls. Send again in a moment.')
    if (phoneFilesPending.current.get(project.id)) return setError('Still adding your files. Send again in a moment.')
    if (attach.adding) return setError('Still adding your pictures; send again in a moment.')
    const submission = {
      projectId: project.id,
      generation: draftGeneration(project.id),
      images: attachments,
      refs: linked,
      docs: docsNow.current[project.id],
      quotes: replyQuotes(project.id)
    }
    // Enter and click can arrive before React renders. Admit this exact draft once.
    if ([...pendingSubmissions.current].some((s) =>
      s.projectId === submission.projectId && s.generation === submission.generation &&
      s.images === submission.images && s.refs === submission.refs && s.docs === submission.docs && s.quotes === submission.quotes
    )) return
    pendingSubmissions.current.add(submission)
    latestSubmission.current.set(project.id, submission)
    setError('')
    // CEO picked in the menu for this message: its job alone runs in CEO mode (src/shared/ceoMode.ts composerPickerMode).
    // Used up now, as it is sent, so a second message sent before this one is accepted never takes it too; it comes back
    // only if this one isn't sent (the per-job CEO review's S1).
    const jobCeo = !phone && !!nextJobCeo[project.id]
    const keepPick = () => { if (jobCeo) setNextJobCeo((all) => ({ ...all, [project.id]: true })) }
    if (jobCeo) setNextJobCeo((all) => { const next = { ...all }; delete next[project.id]; return next })
    // The parts you replied to go in front as a plain quote, and quoted pictures along as pictures (src/shared/replyQuote.ts).
    // This cold period's note has done its job: the message writes the cache again.
    // Saved context expired: shorten the chat into a summary first, then send this same prompt, unchanged (src/shared/coldCompact.ts).
    // The words stay in the box until it has finished; if it fails or is stopped they are still there, with a plain notice.
    // A second send meanwhile waits for the same shortening (never a second one) and goes after it.
    const shorteningNow = shortening.current.get(project.id)
    const plan = shorteningNow ? 'compact' : coldPlan({ info: context, now: Date.now(), chat: shortenChat, action: coldSendActionOf(settings), skipped: coldShortenSkipped(project.id, context) })
    if (plan !== 'none') {
      // Ask mode: the pop-up from behind the chat asks first (shorten, send as it is, always, never, or keep writing).
      const go = await coldSend({
        plan,
        ask: () => askCold(project.id),
        shorten: () => shorteningNow ?? startShortening(project.id),
        saveAction: (action) => { void api.setSettings({ coldSendAction: action }).then(onStateChange).catch(() => {}) },
        failed: () => noteColdShortenFailed(project.id, context)
      })
      if (!go.send) {
        keepPick()
        pendingSubmissions.current.delete(submission)
        if (latestSubmission.current.get(project.id) === submission) latestSubmission.current.delete(project.id)
        if (go.notice && projectNow.current === project.id) setError(go.notice)
        return
      }
    }
    noteColdSent(project.id, context)
    const quotes = submission.quotes
    // Pinned items not yet in this chat go along (an email is taken off the pins once the send succeeds; a file stays pinned); email text in them is marked untrusted data.
    const pinned = buildPinnedContext(pinsOf(project.id))
    // Columns pinned from a tab (the pins of this project right now; an unpinned one is gone at once): one marked data line each,
    // after the pinned items. Only this project's orchestrator chat gets them, never EVANI AI or a quick chat.
    const columns = !assistant && !project.quickChat ? pinnedColumnsBlock(pinnedColumnsNow(project.id)) : ''
    // The game recipe (Evani.commons blocks pinned here, shared/recipe.ts): the whole list once, then a one-line reminder
    // with the changes. The same rule as the columns: this project's orchestrator chat only.
    const recipeView = !assistant && !project.quickChat ? recipeNow(project.id) : null
    const recipe = recipeView ? recipeMessage({ blocks: recipeView.blocks, sent: recipeView.sent, session: project.sessionId ?? null, name: recipeView.name, now: Date.now() }) : null
    const words = projectDocs.length || pinned.text || columns || recipe?.text ? [draft.trim(), ...projectDocs.map((d) => d.text), pinned.text, columns, recipe?.text].filter(Boolean).join('\n\n') : draft
    // Linked files: one plain line each with the file's full path and size (shared/attachRule.ts). The agent opens them itself; nothing is copied or read here.
    const wordsAndLinks = withReferences(words, linked)
    // Projects mentioned with @: the agent also gets each one's name and folder as a last line; the chat shows your words only.
    const text = withMentionNotes(withQuotes(quotes, wordsAndLinks), mentionable, mentionableThreads, draft, mentionPicks.current)
    const images = [...attach.payload(), ...pinned.images, ...quoteImages(quotes)]
    // The main process decides: a prompt engineer card (on, and it asks for work) or straight on.
    // Queued with nothing attached: checked that it's still needed before it goes (queueCheckCore.ts).
    // A reply to a synced job's answer (SyncJobCard.tsx) goes back to the PC that did that work.
    const replyTo = replyJobOf(quotes)
    const deliver = () => api.engineerPrompt(project.id, text, images, mode, 'composer', !images.length && !linked.length && !projectDocs.length && !quotes.length && !pinned.text && !columns && !recipe?.text, phone ? projectDocs.flatMap(d => d.phoneFile ? [d.phoneFile] : []) : undefined, via, replyTo, jobCeo || undefined)
    // This acknowledges a stored card or a send/queue acceptance, not the reply.
    const accepted = (outcome: Awaited<ReturnType<typeof deliver>>) => {
      // The words it took leave the box and the saved copy; a newer draft (even the same words typed again) stays.
      clearSentDraft(project.id, submission.generation)
      if (projectNow.current === project.id) attach.clear(submission.images, submission.refs)
      writeDocs(project.id, (list) => {
        const next = list.filter((doc) => !projectDocs.includes(doc))
        return next.length === list.length ? list : next
      })
      for (const quote of quotes) removeReplyQuote(project.id, quote.id)
      // The per-job CEO pick went with this message (or its card), used up when it was sent: the menu shows the chat's
      // own mode again.
      // A brief card instead of a send: the pins wait on the card and are used up only when it is sent (cancelled: they stay).
      if (outcome.action === 'card') holdPinsForCard(project.id, pinned.keys, outcome.cardId, pinned.text)
      else markPinsSent(project.id, pinned.keys)
      // The recipe went (a card holds it until sent: then the next message carries the whole list again).
      if (recipe?.text && outcome.action !== 'card') void finishedAct(project.id, { kind: 'recipe-sent', sent: recipe.sent })
    }
    const finished = () => {
      pendingSubmissions.current.delete(submission)
      if (latestSubmission.current.get(project.id) === submission) latestSubmission.current.delete(project.id)
    }
    if (phone) {
      // The phone shows "Sending…" on the message at once and blocks a second tap until the PC answers or 15 s pass
      // (shared/phoneSend.ts). The words leave the box now and come back if the send fails.
      const id = project.id
      startPhoneSend(phoneSend, id, deliver, {
        begin: () => {
          setSending((all) => ({ ...all, [id]: { text: draft.trim(), images: attachments.length } }))
          writeDraft(id, '')
          submission.generation = draftGeneration(id)
        },
        end: () => { setSending((all) => { const next = { ...all }; delete next[id]; return next }); finished() },
        // The words go back in front of anything typed since; a late acknowledgement may still clear them again.
        restore: () => { writeDraft(id, (typed) => restoredDraft(draft, typed)); submission.generation = draftGeneration(id) },
        fail: (message) => { if (projectNow.current === id) setError(message) },
        accepted: (outcome, late) => {
          if (late) setError((now) => now === PHONE_SEND_TIMEOUT_TEXT ? '' : now)
          accepted(outcome)
        }
      })
      return
    }
    // The prompt engineer's card at once, "working on it", without waiting for the main process (it can be busy for a
    // moment): the same rule it uses decides (shared/promptEngineerGate.ts), and its real card takes this one's place
    // (shared/pendingEngineerCard.ts). Sent straight on after all, or failed: it goes.
    const pendingId = engineerGate({ enabled: engineerEnabled(project, settings), ownerTyped: true, text, images: images.length, via }) === 'engineer'
      ? startPendingCard(project.id, { text, images: images.length, mode, source: 'composer', jobCeo })
      : undefined
    try {
      const outcome = await deliver()
      if (pendingId) settlePendingCard(project.id, pendingId, outcome.action === 'card' ? outcome.cardId : null)
      accepted(outcome)
    } catch (e) {
      if (pendingId) settlePendingCard(project.id, pendingId, null)
      // Not sent: the CEO pick is still there for it (or for the next message).
      keepPick()
      if (projectNow.current === project.id && latestSubmission.current.get(project.id) === submission) setError(errorText(e))
    } finally {
      finished()
    }
  }

  const openEdit = async (id: string) => {
    if (!project || openingEdit.current.has(project.id)) return
    if (messageEditsNow.current[project.id] || engineerCards.some((c) => c.editOf)) { setError('Finish or cancel your current edit before opening another message. Your unsent draft is kept.'); return }
    const projectId = project.id
    openingEdit.current.add(projectId)
    try {
      const edit = await api.openSentMessageEdit(projectId, id)
      if (!edit.card) { messageEditsNow.current = { ...messageEditsNow.current, [projectId]: edit }; setMessageEdits(messageEditsNow.current) }
    } catch (e) { if (projectNow.current === projectId) setError(errorText(e)) }
    finally { openingEdit.current.delete(projectId) }
  }

  // Finished cards a custom tab posted (FinishedCards.tsx, TOOL-29): only in a project's orchestrator chat, never in
  // EVANI AI or a quick chat. Put in among the messages by time; the pinned columns sit at the top.
  const finishedOn = !!project && !assistant && !project.quickChat
  const finished = useFinished(finishedOn ? project?.id : undefined)
  // A finished Evani.commons column's 3D model (FinishedModelCard.tsx): the same place, put in by time the same way.
  const finishedModels = useFinishedModels(finishedOn ? project?.id : undefined)

  // The chat's items as shown (your edited messages with their edits; the phone's message still sending).
  const chatItems = useMemo(() => mixFinishedModels(mixFinished([
    ...(chat?.items ?? []).map((item) => item.kind === 'user' ? { ...item, submitted: sentMessages.find((s) => sentItemIds(s.id).includes(item.id)) } : item),
    // Phone: the message just sent, "Sending…" until the PC acknowledges it (shared/phoneSend.ts).
    ...(project && sending[project.id] ? [{ kind: 'user' as const, id: `sending-${project.id}`, text: sending[project.id].text, images: sending[project.id].images, time: 0, pending: true }] : [])
  ], finishedOn ? finished.cards : [], !!chat?.earlier), finishedOn ? finishedModels : [], !!chat?.earlier), [chat?.items, sentMessages, sending, project?.id, finishedOn, finished.cards, finishedModels, chat?.earlier])
  // The message list's callbacks, the same functions every render (the list is memoised: ChatMessages.tsx), so the
  // chat re-rendering for its header alone (a divider drag re-fits it) doesn't re-render the whole list.
  const listNow = useRef({ openEdit, project })
  listNow.current = { openEdit, project }
  const listCalls = useRef({
    onEdit: (id: string) => void listNow.current.openEdit(id),
    onEarlier: () => {
      const p = listNow.current.project
      if (p) openTranscript(p)
    },
    onPermission: (id: string, allow: PermissionAnswer) => {
      const p = listNow.current.project
      if (!p) return
      return allow === 'folder'
        ? api.answerPermissionFolder(p.id, id)
        : allow === 'freely' || allow === 'once' || allow === 'app-wide'
          ? api.answerKeyChoice(p.id, id, allow)
          : api.answerPermission(p.id, id, allow)
    }
  }).current

  // Settings › Open things in chat automatically (ChatEmbedView.tsx reads it from chatEmbedStore.ts). Above the start
  // screen's early return: a hook below it crashes the window when a project opens (React error #310,
  // scripts/hook-order-check.mjs).
  const openInline = chatOpenInlineOn(settings)
  useEffect(() => setChatOpenInline(openInline), [openInline])

  if (!project) {
    return (
      <div className="chat">
        <div className="start-screen" data-tour="chat-start">
          <div className="start-screen-corner">
            <ProcButton />
            <ThemeToggle />
          </div>
          <p className="muted">Each project has one orchestrator. Pick or create a project to open it.</p>
          <button className="tess-launch large" data-test="tess-button" onClick={() => openTess()} title="EVANI AI: your assistant for every project (Ctrl+J)">
            <TessOrb size="small" />
            Ask EVANI AI
          </button>
        </div>
      </div>
    )
  }

  const busy = !!chat?.busy
  const engineerOn = engineerEnabled(project, settings)
  // Two send buttons instead of the ✨ switch (Settings > AI & replies > Replies); not on the phone, which has its own controls.
  const twoSend = twoSendButtonsOn(settings) && !phone
  const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)
  const held = !!queue?.held
  const hasDraft = !!draft.trim() || attachments.length > 0 || attach.refs.length > 0 || projectDocs.length > 0
  // The round pink button at the end of the box is only ever Send (Steer while Claude works): it never stops
  // work (owner, 18 Nov 2026; Stop and Pause live in the Threads tab and the project's right-click menu). With
  // nothing to send it is greyed out and says why. The microphone has its own button, always there, so a steer
  // can be dictated mid-turn.
  const pinkWhy = pinkSendWhy({ hasDraft, busy, working, sending: !!sending[project.id] })
  const blueShows = blueSendShows({ hasDraft, busy, working })

  return (
    <div className={`chat${assistant ? ' tess-view' : ''}${attach.drop.over ? ' drop-over' : ''}`} {...attach.drop.props} {...(assistant ? { 'data-test': 'tess-view' } : {})}>
      {attach.drop.over && <div className="drop-hint">Drop files to attach them</div>}
      <div
        className={`toolbar${phone ? '' : ` fit-${header.fit}`}`}
        ref={setHeaderBar}
        style={phone ? undefined : ({ '--title-min': `${header.titleMin}px`, '--shrink-min': `${SHRINK_MIN}px` } as React.CSSProperties)}
      >
        {/* Long names shorten with "…"; hover shows them in full. */}
        {assistant ? (
          <div className="toolbar-title" title="EVANI AI · Your assistant for every project">
            <TessOrb busy={busy || working} size={26} />
            <strong>EVANI AI</strong>
            <span className="muted">Your assistant for every project</span>
          </div>
        ) : (
          <div className="toolbar-title" data-tour="chat-orchestrator" onContextMenu={onTitleMenu} title={`${project.name} · ${project.quickChat ? 'Chat' : 'Orchestrator'}`}>
            <strong title={project.name}>{project.name}</strong>
            {/* A chat in Chats (src/shared/quickChats.ts) is a chat, not a project's orchestrator. */}
            <span className="muted" title={project.quickChat ? SIDEBAR_TIPS.chats : 'Orchestrator'}>{project.quickChat ? 'Chat' : 'Orchestrator'}</span>
          </div>
        )}
        {/* Find words in this chat: highlights them and jumps between them (ChatSearch.tsx); an icon
            that opens a full-width box when the header is short of room. */}
        {!phone && <ChatSearch key={project.id} projectId={project.id} items={chatItems} compact={header.fit !== 'full'} />}
        <ChromeControl project={project} busy={busy} onStateChange={onStateChange} />
        <AccountControl project={project} busy={busy} onStateChange={onStateChange} automatic={accountModeOf(settings) === 'automatic'} />
        <CloudModelsControl />
        <button
          className="text-button toolbar-shrink"
          title="Transcript: the whole conversation: every message, tool call, worker and notice, with search and export"
          onClick={() => openTranscript(project)}
        >
          Transcript
        </button>
        {/* Working / Ready / Starting… / Not signed in, with Try again (ClaudeStatus.tsx) */}
        <ChatStatusBadge project={project} chat={chat} onError={setError} />
        {/* When to tidy this chat, and New conversation with handoff (ConversationMenu.tsx) */}
        <ChatMenu project={project} chat={chat} settings={settings} onStateChange={onStateChange} onError={setError} warmth={warmth} />
        <ProcButton currentProjectId={project.id} />
        <ThemeToggle />
        <SplitExpandButton side="chat" />
      </div>
      <AccountSuggestionBanner project={project} onStateChange={onStateChange} />
      <ReadinessBanner chat={chat} project={project} />
      {chat?.readiness?.state === 'error' && chatProv?.inactiveModels && !pick.model && pick.note && <p className="error-line" role="status" data-test="cloud-model-recovery">{pick.note}</p>}
      {above}

      <LocalPcScope projectId={project.id} off={assistant || !!project.quickChat || phone}>
      <ChatMessages
        key={project.id}
        items={chatItems}
        searchable={!phone}
        onEdit={listCalls.onEdit}
        earlier={!!chat?.earlier}
        onEarlier={listCalls.onEarlier}
        busySince={busy ? chat?.busySince : undefined}
        emptyText={
          assistant
            ? `I’m EVANI AI, your assistant for every project. Ask me anything: what’s running, what’s waiting for you, or work for any project. I plan it, hand tasks to ${MODEL_LABEL} agents and report back here.`
            : `Ask the orchestrator for anything in ${project.name}. It plans the work, hands tasks to ${MODEL_LABEL} agents, and reports back here.`
        }
        onPermission={listCalls.onPermission}
        memoryKey={`chat:${project.id}`}
        projectId={project.id}
        projectRoot={project.path}
        replyKey={project.id}
      />
      </LocalPcScope>

      <div className="composer-wrap">
        {error && <div className="error-line">{error}</div>}
        {messageEdits[project.id] && <SentMessageEditor key={messageEdits[project.id].token} draft={messageEdits[project.id]} view={sentMessages.find((s) => s.id === messageEdits[project.id].submissionId)} onChange={(draft) => setMessageEdits((all) => ({ ...all, [draft.projectId]: draft }))} onClose={() => setMessageEdits((all) => { const next = { ...all }; delete next[project.id]; return next })} onError={setError} />}
        {queue && (queue.chat.length > 0 || held || !!queue.heldStarts?.length) && <QueuedMessages project={project} queue={queue} onError={setError} />}
        <SavedToNextSteps projectId={project.id} />
        {engineerCards.length > 0 && (
          <div className="pe-cards">
            {engineerCards.map((c) => (
              <PromptEngineerCard
                key={engineerCardKey(c.id)}
                project={project}
                reviewSettings={settings?.qqReview}
                reviewRounds={settings?.qqRounds}
                tmsAvailable={tmsAvailableIn(hiddenTabsFor(project, settings))}
                card={c}
                editStatus={c.editOf ? sentMessages.find((s) => s.id === c.editOf!.submissionId) : undefined}
                onError={setError}
                onRestore={(text) => writeDraft(project.id, (draft) => draft.trim() ? `${draft}\n\n${text}` : text)}
              />
            ))}
          </div>
        )}
        {!project.chatAccount && <CacheHint info={context} typing={hasDraft} />}
        {!project.chatAccount && <ColdSendNote
          projectId={project.id}
          info={context}
          typing={hasDraft && !shorteningUi[project.id]}
          action={coldSendActionOf(settings)}
          chat={shortenChat}
          warmth={warmth}
          canStartFresh={!assistant && !!chat?.connected && !busy && !working && !handoff}
          onStartFresh={() => openHandoff(project.id)}
          costUnit={costUnitOf(settings)}
        />}
        <PausedBanner projectId={project.id} />
        {/* Columns pinned from a tab: removable chips directly above the message box; they go with each message (FinishedCards.tsx, shared/finishedCards.ts). */}
        {finishedOn && <FinishedPins projectId={project.id} />}
        {shorteningUi[project.id] && (
          <div className="cache-hint cold-note cold-shortening" role="status" data-test="cold-shortening">
            <span className="cache-dot cold" aria-hidden />
            <span>{COLD_SHORTENING_STATUS}</span>
          </div>
        )}
        {/* Ask me mode (Settings > Replies): Send on an expired chat first asks, from behind the message box, same width as it. */}
        <ColdAskSheet open={coldAsk === project.id} info={context} onAnswer={answerCold} />
        {/* New conversation with handoff: the same kind of sheet, then a status line while it runs in the background. */}
        <HandoffSheet project={project} onStateChange={onStateChange} hidden={coldAsk === project.id} />
        {questionMode && <WorkspaceQuestion key={project.id} projectId={project.id} projectName={project.name} mode={questionMode}
          history={chat?.items} initialText={draft} hasAttachments={!!(attachments.length || attach.refs.length || projectDocs.length)}
          onClose={() => setQuestionMode(null)} />}
        <div className="composer" data-tour="chat-box">
          <ReplyChips threadKey={project.id} />
          <PinnedChips projectId={project.id} />
          {finishedOn && <RecipePill projectId={project.id} />}
          {(attachments.length > 0 || attach.refs.length > 0 || projectDocs.length > 0 || attach.adding) && (
            <ImageThumbs attach={attach}>
              {projectDocs.map((d, i) => (
                <div key={`doc${i}`} className="attachment text-attachment" data-test="text-attachment" title={`${d.title}: sent with your message`}>
                  <span className="text-attachment-icon" aria-hidden="true">
                    ✉
                  </span>
                  <span className="text-attachment-title">{d.title}</span>
                  <button className="icon-button small" title="Remove" onClick={() => writeDocs(project.id, (list) => list.filter((doc) => doc !== d))}>
                    ×
                  </button>
                </div>
              ))}
            </ImageThumbs>
          )}
          <AttachError attach={attach} />
          {phone && <PhoneAttachmentPicker attach={attach} />}
          <MentionField
            inputRef={input}
            projects={mentionable}
            threads={mentionableThreads}
            picksRef={mentionPicks}
            currentId={project.id}
            placeholder={
              held
                ? heldPlaceholder(queue ?? {})
                : busy
                  ? 'Steer the agent now (Enter), or queue for when it’s done (Ctrl+Enter)…'
                  : assistant
                    ? 'Ask EVANI AI to do anything, in any project…'
                    : project?.quickChat
                      ? 'Message…'
                      : 'Message the orchestrator…'
            }
            value={draft}
            onValueChange={setDraft}
            onKeyDown={(e) => {
              // The blue button's shortcut (Ctrl/Cmd+Shift+Enter; Alt too queues): via the prompt engineer.
              const blue = twoSend ? blueModeFor({ key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, altKey: e.altKey, isComposing: e.nativeEvent.isComposing }) : null
              if (blue) {
                e.preventDefault()
                if (hasDraft) send(blue, 'engineer')
                return
              }
              const how = sendModeFor(e)
              if (how) {
                e.preventDefault()
                send(how)
              }
            }}
            onPaste={attach.onPaste}
          />
          <div className="composer-bar">
            <ImagePickButton attach={attach} />
            <select
              className="bare-select perm-select"
              data-tour="chat-permissions"
              value={composerPickerMode(chat?.permissionMode, ceoOf(project), !!nextJobCeo[project.id])}
              onChange={(e) => {
                const value = e.target.value
                if (value === 'investigate' || value === 'temporary') {
                  setQuestionMode(value === 'investigate' ? 'read' : 'text')
                  return
                }
                const choice = value as PermissionChoice
                // CEO: for the next message's job only; nothing changes for the project or other jobs until it is sent.
                if (choice === CEO_MODE) {
                  if (!ceoOf(project)) setNextJobCeo((all) => ({ ...all, [project.id]: true }))
                  return
                }
                setNextJobCeo((all) => { if (!all[project.id]) return all; const next = { ...all }; delete next[project.id]; return next })
                // Back to the mode the chat already has (it was only showing the CEO pick): nothing to switch.
                if (!ceoOf(project) && choice === chat?.permissionMode) return
                void api.setPermissionMode(project.id, choice).then(() => api.getState()).then(onStateChange).catch(() => {})
              }}
              title={nextJobCeo[project.id] ? JOB_CEO_PICKER_TITLE : ceoOf(project) ? CEO_PICKER_TITLE : 'How the orchestrator asks before using tools'}
              data-ceo={nextJobCeo[project.id] ? 'next' : ceoOf(project) ? 'on' : undefined}
            >
              {MODES.map((m) => (
                <option key={m.value} value={m.value} disabled={m.value === CEO_MODE && phone && !ceoOf(project)}>
                  {m.value === CEO_MODE && !ceoOf(project) ? `${m.label} (next message)` : m.label}
                </option>
              ))}
              {!phone && !assistant && !project.quickChat && (
                <optgroup label="One question">
                  <option value="investigate">Investigate only…</option>
                  <option value="temporary">Temporary question…</option>
                </optgroup>
              )}
            </select>
            {/* A project synced with other PCs ("Sync with…"): the sync icon and which PC the next prompts run on (SyncRunOn.tsx). Nothing when it isn't synced. */}
            {!assistant && !project.quickChat && <SyncRunOn projectId={project.id} />}
            {!twoSend && <button
              className={`icon-button pe-toggle${engineerOn ? ' on' : ''}`}
              data-tour="chat-prompt-engineer"
              title={
                (engineerOn
                  ? 'Vibe prompt engineer is on: every message you send becomes a brief you confirm before the orchestrator gets it.'
                  : 'Vibe prompt engineer is off: messages go straight to the orchestrator.') +
                (project.promptEngineer === undefined ? ' (Following Settings; click to set it for this project.)' : ' (Set for this project; Settings has the default.)')
              }
              onClick={async () => {
                try {
                  onStateChange(await api.setProjectPromptEngineer(project.id, !engineerOn))
                } catch (e) {
                  setError(errorText(e))
                }
              }}
            >
              ✨
            </button>}
            {(busy || (held && !queue?.yoursGo)) && hasDraft && (
              <button
                className="queue-button"
                title="Queue: Evani.App holds it and sends it as a new message when the agent's turn ends (Ctrl+Enter)"
                disabled={!hasDraft || !!sending[project.id]}
                onClick={() => send('queue')}
              >
                Queue
              </button>
            )}
            {/* No Pause or Stop here (owner, 18 Nov 2026): they are in the Threads tab and the project's right-click menu. */}
            {/* Dictation: always here, idle or busy (say a steer while Claude works). */}
            <DictationButton className="composer-mic" data-tour="chat-mic" target={input} projectId={project.id} onChange={setDraft} global />
            <span className="spacer" />
            <div className={twoSend ? 'send-pair' : undefined} data-test={twoSend ? 'send-pair' : undefined}>
            <div className="primary-action is-send" data-mode="send">
              <button
                className="pa-layer pa-send send"
                title={pinkWhy ?? (twoSend ? pinkTitle({ orchestrator: !assistant && !project.quickChat }) : busy ? 'Steer: send now; the agent reads it at its next step, without stopping (Enter)' : 'Send (Enter)')}
                aria-label={twoSend ? (!assistant && !project.quickChat ? PINK_LABEL : 'Send straight') : busy ? 'Steer' : 'Send'}
                data-test={twoSend ? 'send-straight' : undefined}
                disabled={!hasDraft || !!sending[project.id]}
                aria-busy={sending[project.id] ? true : undefined}
                data-sending={sending[project.id] ? '1' : undefined}
                onClick={() => send('steer')}
              >
                <SendPlaneIcon />
              </button>
            </div>
            {/* The blue twin: the same round face, via the prompt engineer. While the agent works it shows only
                with something to send (never a button that does nothing). */}
            {twoSend && blueShows && (
              <button
                className="send send-engineer"
                data-test="send-engineer"
                title={blueTitle({ mac, busy })}
                aria-label={BLUE_LABEL}
                aria-keyshortcuts={mac ? 'Meta+Shift+Enter' : 'Control+Shift+Enter'}
                disabled={!hasDraft || !!sending[project.id]}
                aria-busy={sending[project.id] ? true : undefined}
                onClick={() => send('steer', 'engineer')}
              >
                <SparklesIcon />
              </button>
            )}
            </div>
          </div>
        </div>
        {/* Under the box: how full the conversation is, the model and its effort, and Schedule.
            Always one quiet line, so nothing in the box moves or drops out when it's narrow. */}
        {phone && <PhoneComposerControls key={project.id} projectId={project.id} onBusy={busy => { phoneSettingsBusy.current = busy }} />}
        <div className="composer-meta">
          <ContextMeter key={`${project.id}:${project.chatAccount ?? ''}`} project={project} info={context} chat={chat} held={held} heldFor={queue?.heldFor} warmth={warmth} />
          {
            <>
              {/* The chat runs on a model of your own ("Run this project on" in the header): its models
                  replace the Claude model and effort choices (the provider sets its own). */}
              {chatProv && (
                <select
                  className="bare-select model-select provider-model-select"
                  value={pick.shownModel}
                  onChange={async (e) => {
                    try {
                      onStateChange(await api.setProjectChatProviderModel(project.id, e.target.value))
                    } catch (err) {
                      setError(errorText(err))
                    }
                  }}
                  title={pick.note ?? `The chat orchestrator and prompt-engineer model on ${chatProv.name} (${chatProv.badge}). Changing it restarts the conversation when it is idle.`}
                  data-test="provider-model-select"
                >
                  {!pick.model && <option value="">Choose an orchestrator</option>}
                  {modelChoices(chatProv.models.map((id) => ({ id })), pick.model, toggles).map(({ id: m }) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              )}
              {chatOpenAi && <CodexChatControls project={project} account={chatOpenAi} effort={effort} settings={settings} onStateChange={onStateChange} onError={setError} />}
              {!chatProv && !project.chatAccount && (
              <>
              <select
                className="bare-select model-select"
                data-tour="chat-model"
                value={pick.shownModel}
                onChange={async (e) => {
                  try {
                    const r = await api.setChatModel(project.id, e.target.value)
                    onStateChange(r.state)
                  } catch {
                    // Not available here (Evani Remote): the pick isn't saved.
                  }
                }}
                title={pick.note ?? 'The chat orchestrator and prompt-engineer model. Refresh and configure models in Settings > Chat & agents > Models.'}
                data-test="model-select"
              >
                {!pick.model && <option value="">Choose an orchestrator</option>}
                {chatModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
              <select
                className="bare-select effort-select"
                data-tour="chat-effort"
                value={pick.effort ?? ''}
                disabled={!pickEfforts.length}
                onChange={async (e) => onStateChange(await api.setEffort(project.id, e.target.value as ChatEffort))}
                title={pickEfforts.length ? 'The orchestrator’s effort (its agents pick their own)' : 'This model takes no effort setting'}
                data-test="effort-select"
              >
                {!pickEfforts.length && <option value="">No effort</option>}
                {pickEfforts.map((x) => (
                  <option key={x} value={x}>
                    {EFFORT_LABEL[x]}
                  </option>
                ))}
              </select>
              {pick.switched && (
                <span className="muted small model-switched-note" title={pick.note} data-test="model-switched-note">
                  {pick.switched}
                </span>
              )}
              </>
              )}
            </>
          }
          <button
            className="icon-button small schedule-button"
            title="Schedule this message instead of sending it now (images aren't included)"
            disabled={!draft.trim()}
            onClick={() => {
              const projectId = project.id
              scheduleMessage({ projectId, prompt: draft, onSaved: () => writeDraft(projectId, '') })
            }}
          >
            ⏰
          </button>
        </div>
      </div>
    </div>
  )
}
