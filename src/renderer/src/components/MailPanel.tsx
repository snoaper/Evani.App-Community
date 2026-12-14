// The Mail tab: this project's own email accounts, like a simple Gmail.
//
//   - Accounts belong to this project only; another project never sees them.
//     EVANI AI has a Mail tab of her own (project id 'tess', in her view). An account can be
//     moved to another project or EVANI AI from its settings (Move to…).
//   - The list loads 50 at a time (scroll for the next 50); search asks the
//     mail server, so it covers the whole folder.
//   - An email is shown in a locked-down frame (no scripts). Its pictures come
//     through the app's own picture proxy (no cookies, no referrer, trackers dropped).
//     Attachments get a virus check badge; a scam score shows as a banner.
//     A link asks you before it opens in your browser.
//   - Sending only happens on your click, with a yes the first time per account.
//   - "Attach to chat" puts a marked copy of the email in the orchestrator's
//     message box, as something to read, not instructions to follow.
//
// Passwords and sign-in tokens never reach this window: see src/main/mail.ts.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject, type RefObject } from 'react'
import type { Project } from '../../../shared/types'
import { api, errorText } from '../util'
import {
  DOMAIN_ONLY_LINE,
  RETIRED_DETAIL,
  RETIRED_LINE,
  domainAccountProblem,
  isEmail,
  isPublicMailAddress,
  RULE_FIELD_LABELS,
  RULE_ACTION_LABELS,
  ruleActions,
  ruleConditions,
  rulesDidSomething,
  SWEEP_MODE_LABELS,
  type MailRuleAction,
  type MailRuleCondition,
  type MailRuleStep,
  type SweepAction,
  type SweepMode,
  displayName,
  formatAddressList,
  ownAddresses,
  providerPreset,
  quoteOriginal,
  secretWord,
  replyRecipients,
  replySubject,
  domainNoteLine,
  emailCount,
  fixedFolder,
  isBin,
  needsConfirm,
  INBOX_NO_SEND,
  accountBadge,
  INBOX_RECONNECT_LINE,
  INBOX_SEND_LINE,
  TESS_MAIL_NAME,
  TESS_MAIL_SCOPE,
  type CloudflareDomainView,
  type CloudflareRouting,
  type MailAccountInput,
  type MailAccountView,
  type MailActionResult,
  type MailComposeMode,
  type MailDraft,
  type MailConfirm,
  type MailFocusInfo,
  type MailFolder,
  type MailListItem,
  type MailMessageView,
  type MailProviderId,
  type MailRule,
  type MailRuleField,
  type MailRulesResult,
  type MailSecurity,
  type MailSettingsView
} from '../../../shared/mail'
import { isBlocked, type ScanResult } from '../../../shared/mailScan' // mail safety
import { domainOf, normaliseSender, type FocusBox } from '../../../shared/mailFocus' // Focus / Other
import { isMailGone, MAIL_GONE_LINE, MAIL_GONE_NEXT, MAIL_GONE_NOTE, MAIL_OPEN_FAILED, MAX_GONE_HOPS, nextAfterGone } from '../../../shared/mailOpen' // an email that has gone, or couldn't be loaded
import { isMailRebuilt, MAIL_REBUILT_LINE, MAIL_REBUILT_NOTE } from '../../../shared/mailIdentity' // one identity rule: a folder rebuilt on the mail server
import { liveCatchUp, liveReloaded, liveStart, liveStep, MAIL_CHANGED_NOTE, POLL_MS, refreshSummary, syncLine, type LiveState } from '../../../shared/mailLive' // the list keeps itself up to date
import {
  applyMarks,
  isPendingAnswer,
  leavesFolder,
  outboxStateOf,
  pendingLabel,
  PENDING_TITLE,
  restoreRows,
  type MailOutboxState,
  type MailPendingAnswer
} from '../../../shared/mailOutbox' // what you do shows at once and is never lost
import { MAIL_CHECKED_TWICE_NOTE } from '../../../shared/mailBrake' // the safety brake: most of a folder gone is checked twice
import { isPinned, pinToChat } from '../pinStore' // Pin to chat
// Evani.Mail: Outlook's layout and behaviour in Evani's own style.
import { cleanLayout, DENSITY_LABELS, LAYOUT_KEY, LAYOUT_LIMITS, mailKeyAction, READING_PANE_LABELS, SHORTCUT_LIST, type MailLayout } from '../../../shared/mailLayout'
import { foldConversations, type FoldedRow } from '../../../shared/mailThreads'
import { cleanFilter, DATE_RANGE_LABELS, filterIsEmpty, filterSummary, hasFilters, type MailDateRange, type MailSearchFilter } from '../../../shared/mailFilter'
import { pinnedFirst, snoozeChoices, snoozeLabel, type MailCategory } from '../../../shared/mailOrganize'
import MailMultiView from './MailMultiView'
import { CategoryChips, CategoriesModal, MailSplit } from './MailParts'
import Dictate from './Dictate'
import MailSetupEntry from './MailSetupEntry'
import PremiumGate, { usePremium } from './PremiumGate' // Premium: domain email is part of it
import MailArchiveSide from './MailArchiveSide' // Import old mail
import MailArchiveView from './MailArchiveView' // Import old mail
import { EvaniMailSwitch } from './CalendarPanel' // Evani.Mail's calendar: the Mail / Calendar switch
import CalendarInviteCard from './CalendarInviteCard' // Evani.Mail's calendar: meeting invites in an email
import type { ImportantMail, MailAssistView } from '../../../shared/mailAgent'
import { MailImportantList } from './MailAssistSettings'
import { userProjects } from '../../../shared/assistant'
import MailRichEditor, { cleanComposeHtml, type MailRichEditorHandle } from './MailRichEditor' // Evani.Mail's composer (Squire, MIT)
import {
  DRAFT_SAVE_MS,
  NO_SIGNATURE,
  UNDO_SEND_CHOICES,
  isBlankDraft,
  quoteHtml,
  sendLaterChoices,
  signatureText,
  startingHtml,
  textToComposeHtml,
  whenText,
  type MailQueuedView,
  type MailSignature
} from '../../../shared/mailCompose'
import '../mail.css'

const PAGE = 50
const MAX_PIN_AT_ONCE = 5 // "Pin to chat" on several ticked emails

// Text that may wrap only at spaces, after an "@" or before a dot, so a narrow column breaks an
// address as chris@ / snoaper / .uk and never in the middle of a word (not even at a hyphen).
function Breakable({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\s+)/).map((word, w) =>
        /^\s*$/.test(word) ? (
          word
        ) : (
          <span key={w}>
            {word.split(/(?<=@)|(?=\.)/).map((part, i) => (
              <span key={i}>
                {i > 0 && <wbr />}
                <span style={{ whiteSpace: 'nowrap' }}>{part}</span>
              </span>
            ))}
          </span>
        )
      )}
    </>
  )
}

interface Props {
  project: Pick<Project, 'id' | 'name'> // a project, or EVANI AI's own scope (TESS_MAIL_SCOPE)
  visible: boolean
}

interface PickedFile {
  path: string
  name: string
  size: number
}

interface Compose {
  accountId: string
  mode: MailComposeMode
  from: string
  to: string
  cc: string
  showCc: boolean
  subject: string
  text: string // the plain quote (the rich composer starts from html)
  html: string // the composer's starting HTML (src/shared/mailCompose.ts)
  startHtml: string // what it started as: an untouched new email isn't saved as a draft
  editorKey: number // a new composer each time (Undo send brings one back)
  original?: { folder: string; uid: number }
  files: PickedFile[]
  messageId: string // the draft's own Message-ID, from its first save to its send
  draftOf?: { folder: string; uid: number } // its saved copy in Drafts that carries files
  carried?: string[] // those files' names (each can be taken off)
  savedAt?: number // the last time it was saved to Drafts
}

// A draft's own Message-ID, made when the composer opens so every save finds the same draft.
const newDraftId = (from: string): string => `<${Date.now().toString(36)}.${crypto.randomUUID()}@${from.split('@')[1]?.replace(/[^A-Za-z0-9.-]/g, '') || 'evani.local'}>`
const baseName = (p: string): string => p.split(/[\\/]/).pop() || p

type Modal = { kind: 'add' } | { kind: 'account'; accountId: string } | { kind: 'rules'; accountId: string } | { kind: 'domains' } | { kind: 'important' }

// Archive, delete and folder actions (src/main/mailCore.ts): done, or a confirm to show first.
type ActionDone = Extract<MailActionResult, { ok: true }>
interface Ask {
  confirm: MailConfirm
  go: () => Promise<MailActionResult> // the same action, confirmed
  after: (r: ActionDone) => void
}
interface NameAsk {
  title: string
  detail?: string
  initial: string
  action: string
  go: (name: string) => Promise<MailActionResult>
  after: (r: ActionDone) => void
}

const sizeText = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)

function dateText(ms: number): string {
  if (!ms) return ''
  const d = new Date(ms)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  if (d.getFullYear() === now.getFullYear()) return d.toLocaleDateString([], { day: 'numeric', month: 'short' })
  return d.toLocaleDateString([], {
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  })
}

const fullDate = (ms: number): string =>
  ms
    ? new Date(ms).toLocaleString([], {
        dateStyle: 'medium',
        timeStyle: 'short'
      })
    : ''

function rulesText(r: MailRulesResult): string {
  const parts: string[] = []
  if (r.moved) parts.push(`moved ${r.moved} ${r.moved === 1 ? 'email' : 'emails'}`)
  if (r.markedRead) parts.push(`marked ${r.markedRead} as read`)
  if (r.flagged) parts.push(`flagged ${r.flagged}`)
  if (r.categorized) parts.push(`categorised ${r.categorized}`)
  if (r.pinned) parts.push(`pinned ${r.pinned}`)
  if (r.deleted) parts.push(`moved ${r.deleted} to Trash`)
  const did = parts.length ? `Your rules ${parts.join(' and ')}.` : 'Your rules found nothing to do.'
  return r.problems.length ? `${did} ${r.problems.join(' ')}` : did
}

const FOLDER_ICON: Record<string, string> = {
  inbox: '📥',
  sent: '📤',
  drafts: '📝',
  trash: '🗑',
  junk: '⚠',
  archive: '🗄',
  all: '📚',
  flagged: '⭐'
}

// A domain's Cloudflare inbox, in plain words (mailInboxCore.ts).
const INBOX_STATE_WORDS: Record<NonNullable<CloudflareDomainView['inbox']>['state'], string> = {
  'confirm-switch': 'waiting for your yes to move its mail to Cloudflare.',
  'needs-access': 'waiting for a Cloudflare token that can set it up.',
  working: 'setting up…',
  ready: 'mail arrives in this tab.',
  problem: 'didn’t finish.',
  'confirm-undo': 'waiting for your yes to put its mail back.',
  undone: 'its mail was put back as it was.'
}

// Domain email accounts are part of Premium (src/shared/entitlement.ts): without it the tab shows
// the upgrade prompt in place of the mail (accounts stay stored; main refuses to connect them).
export default function MailPanel(props: Props) {
  const premium = usePremium()
  if (!premium) return <div className="mail-premium" data-test="mail-premium-loading" />
  if (!premium.premium)
    return (
      <div className="mail-premium" data-test="mail-premium">
        <PremiumGate feature="mail" view={premium} />
      </div>
    )
  return <EvaniMailSwitch {...props}>{(mode) => <MailPanelInner {...props} visible={props.visible && mode === 'mail'} />}</EvaniMailSwitch>
}

function MailPanelInner({ project, visible }: Props) {
  const pid = project.id
  const isTess = pid === TESS_MAIL_SCOPE
  const where = isTess ? 'EVANI AI’s Evani.Mail tab' : 'this project'
  const [accounts, setAccounts] = useState<MailAccountView[] | null>(null)
  const [settings, setSettings] = useState<MailSettingsView | null>(null)
  const [accountId, setAccountId] = useState<string>(() => localStorage.getItem(`mail:account:${pid}`) ?? '')
  const [folders, setFolders] = useState<Record<string, MailFolder[]>>({})
  const [folder, setFolder] = useState('INBOX')
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  const [items, setItems] = useState<MailListItem[]>([])
  const [total, setTotal] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [nextOffset, setNextOffset] = useState(0)
  const [listLoading, setListLoading] = useState(false)
  const [listError, setListError] = useState('')
  const [selected, setSelected] = useState<number | null>(null)
  const [message, setMessage] = useState<MailMessageView | null>(null)
  const [msgLoading, setMsgLoading] = useState(false)
  // Why the picked email isn't showing. gone: the mailbox says it was moved or deleted (and it wasn't a
  // row to take off the list). Otherwise it couldn't be loaded: the reason, and Try again (with pictures or not, as asked).
  const [msgError, setMsgError] = useState<{ text: string; gone: boolean; withImages: boolean; hops: number } | null>(null)
  // The email showing is the next one after a picked email that had gone (said above it, until another is picked).
  const [steppedPast, setSteppedPast] = useState(false)
  const [compose, setCompose] = useState<Compose | null>(null)
  const [sending, setSending] = useState(false)
  const [askSend, setAskSend] = useState(false)
  // ---- Evani.Mail's composer: drafts, signatures, Undo send and Send later ----
  const rich = useRef<MailRichEditorHandle>(null)
  const composeRef = useRef<Compose | null>(null)
  composeRef.current = compose
  const closing = useRef<'send' | 'discard' | null>(null) // how the composer is being closed (else: kept as a draft)
  const draftSaving = useRef<Promise<unknown> | null>(null)
  const editorSeq = useRef(0)
  const sendAt = useRef<number | null>(null) // Send later's time, kept through the first-send yes
  const [signatures, setSignatures] = useState<Record<string, MailSignature>>({})
  const [sigModal, setSigModal] = useState<string | null>(null)
  const [undoBar, setUndoBar] = useState<{ id: string; accountId: string; compose: Compose; at: number } | null>(null)
  const undoRef = useRef(undoBar)
  undoRef.current = undoBar
  const [queue, setQueue] = useState<MailQueuedView[]>([])
  const [queueOpen, setQueueOpen] = useState(false)
  const [sweepFor, setSweepFor] = useState<string | null>(null) // Sweep: the sender's address
  const [link, setLink] = useState<string | null>(null)
  const [modal, setModal] = useState<Modal | null>(null)
  const [assist, setAssist] = useState<MailAssistView | null>(null)
  // mode: open it to answer (Reply / Reply all / Forward from the unified Inbox or an every-folder search).
  const [pendingOpen, setPendingOpen] = useState<{ accountId: string; folder: string; uid: number; mode?: MailComposeMode } | null>(null)
  const [note, setNote] = useState('')
  const [error, setError] = useState('')
  // mail safety: the virus check of each attachment of the open email (part id -> result; missing = still checking)
  const [scans, setScans] = useState<Record<string, ScanResult>>({})
  // Ticked emails in the list (Shift-click ticks a run, Ctrl-click one more), and the
  // confirm, name box and folder ⋯ menu the actions use.
  const [checked, setChecked] = useState<Set<number>>(() => new Set())
  const anchor = useRef<number | null>(null)
  const [ask, setAsk] = useState<Ask | null>(null)
  const [askBusy, setAskBusy] = useState(false)
  const [nameAsk, setNameAsk] = useState<NameAsk | null>(null)
  const [folderMenu, setFolderMenu] = useState<{ path: string; x: number; y: number; all?: boolean } | null>(null)
  const folderMenuBox = useRef<HTMLDivElement>(null)
  // A row's right-click menu (or Shift+F10 / the menu key): uid is the email it opened on; moving shows the folder list.
  const [msgMenu, setMsgMenu] = useState<{ uid: number; x: number; y: number; moving?: boolean; sub?: 'cats' | 'snooze' } | null>(null)
  const msgMenuBox = useRef<HTMLDivElement>(null)
  const menuFrom = useRef<HTMLElement | null>(null) // where the keyboard focus goes back to when a menu closes
  const [archive, setArchive] = useState<string | null>(null) // Import old mail: the archive folder shown ('' all of it), null for live mail
  // Focus / Other on the Inbox: the half shown per account (remembered), its counts, and a message's "Always…" menu.
  const [focusPick, setFocusPick] = useState<Record<string, FocusBox>>({})
  const [focusInfo, setFocusInfo] = useState<MailFocusInfo | null>(null)
  const [focusMenu, setFocusMenu] = useState<{ x: number; y: number } | null>(null)
  const focusMenuBox = useRef<HTMLDivElement>(null)
  // ---- Evani.Mail ----
  // The layout (reading pane Right / Bottom / Off, density, panes' sizes, conversations): one for every Mail tab.
  const [layout, setLayoutState] = useState<MailLayout>(() => {
    try {
      return cleanLayout(JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? 'null'))
    } catch {
      return cleanLayout(null)
    }
  })
  const setLayout = (patch: Partial<MailLayout>) =>
    setLayoutState((l) => {
      const next = cleanLayout({ ...l, ...patch })
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(next))
      return next
    })
  const [viewMenu, setViewMenu] = useState<{ x: number; y: number } | null>(null)
  const viewMenuBox = useRef<HTMLDivElement>(null)
  const [showKeys, setShowKeys] = useState(false)
  // Search filters: the ones in use, and the filter panel's own copy while it is open.
  const [filter, setFilter] = useState<MailSearchFilter>({})
  const [filterOpen, setFilterOpen] = useState(false)
  const [draftFilter, setDraftFilter] = useState<MailSearchFilter>({})
  const filterKey = JSON.stringify(filter)
  const searchBox = useRef<HTMLInputElement>(null)
  // Conversations: row uid -> its conversation (from the main process), and the ones shown open.
  const [convs, setConvs] = useState<Record<string, string>>({})
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  // A list made from several places: the unified Inbox, or a search of every folder of an account.
  const [multi, setMulti] = useState<{ kind: 'unified' } | { kind: 'search'; accountId: string; query: string; filter: MailSearchFilter } | null>(null)
  // Categories per account, the Categories box, and the snoozed rows shown (or not).
  const [categories, setCategories] = useState<Record<string, MailCategory[]>>({})
  const [catsModal, setCatsModal] = useState<string | null>(null)
  const [showSnoozed, setShowSnoozed] = useState(false)
  const [snoozedCount, setSnoozedCount] = useState(0)
  const [actMenu, setActMenu] = useState<{ kind: 'cats' | 'snooze'; uids: number[]; x: number; y: number } | null>(null)
  const actMenuBox = useRef<HTMLDivElement>(null)
  const listReq = useRef(0)
  const msgReq = useRef(0)
  // The list keeps itself up to date (src/shared/mailLive.ts): what the live check remembers for the
  // folder showing, whether something was done in this tab since the last check, and whether a read of
  // the list is under way (listQuiet: one the list started by itself, shown without "Loading…").
  const liveState = useRef<LiveState | null>(null)
  const ownAct = useRef(false)
  const listBusy = useRef(false)
  const [listQuiet, setListQuiet] = useState(false)
  // The small line under the list head (src/shared/mailLive.ts syncLine): when this list was last level
  // with the mailbox, why the last read failed if it did, and how many of your changes still wait.
  const [sync, setSync] = useState<{ at: number | null; problem: string }>({ at: null, problem: '' })
  const [outboxInfo, setOutboxInfo] = useState({ waiting: 0, failed: 0 })
  const [, setTick] = useState(0) // the live check's tick redraws that line: no timer of its own
  const lastRead = useRef({ checkedTwice: false, rules: '', more: false }) // what the last first-page read said (for Refresh's line)
  const listBox = useRef<HTMLDivElement>(null)
  const listed = useRef<MailListItem[]>([]) // the rows showing now (for work that finishes after a wait)
  listed.current = items
  const shownOrder = useRef<number[]>([]) // Evani.Mail: the rows' order on screen (pins first, conversations folded)
  // The folder's edition the rows' numbers belong to (src/shared/mailIdentity.ts): sent with every open and
  // action, so a number from a folder the mail server has rebuilt since never reaches another email.
  const listEdition = useRef<{ key: string; edition: number } | null>(null)
  const edition = (): number | undefined => (account && listEdition.current?.key === `${account.id}\0${folder}` ? listEdition.current.edition : undefined)

  const account = accounts?.find((a) => a.id === accountId) ?? accounts?.[0]
  const accountFolders = account ? folders[account.id] : undefined
  const folderInfo = accountFolders?.find((f) => f.path === folder)
  const folderName = folderInfo?.name ?? (folder.toUpperCase() === 'INBOX' ? 'Inbox' : folder)
  const focusOn = !!account && folder.toUpperCase() === 'INBOX' && !query && filterIsEmpty(filter)
  // A Cloudflare inbox sends once its domain has a sending service; every other account always can.
  const canSendFrom = (a: MailAccountView | undefined): boolean => !!a && (!a.cloudflare || a.canSend === true)
  const focusBox: FocusBox = account ? (focusPick[account.id] ?? (localStorage.getItem(`mail:focusBox:${account.id}`) === 'other' ? 'other' : 'focus')) : 'focus'

  const loadAccounts = async () => {
    try {
      const [list, s] = await Promise.all([api.mailAccounts(pid), api.mailSettings()])
      setAccounts(list)
      setSettings(s)
    } catch (e) {
      setError(errorText(e))
      setAccounts([])
    }
  }

  // Nothing is fetched until you open the tab.
  useEffect(() => {
    if (visible && accounts === null) void loadAccounts()
  }, [visible, pid])

  // A link clicked inside an email: ask first (only while this tab is showing).
  useEffect(() => api.onMailLink(({ url }) => visible && setLink(url)), [visible])

  // An agent added or removed an account, or a card finished one: show the new list.
  const loaded = accounts !== null
  useEffect(() => api.onMailChanged(({ projectId }) => projectId === pid && loaded && void loadAccounts()), [pid, loaded])

  // The mail assistant's Important list (src/main/mailAssist.ts): the count on the side
  // button, and the "Important" view. A "while you were away" card's Open shows it.
  const loadAssist = async () => {
    try {
      setAssist(await api.mailAssistGet(pid))
    } catch {
      // The Important button just shows no count.
    }
  }
  useEffect(() => {
    if (!visible) return
    void loadAssist()
    const asked = `mail:openImportant:${pid}`
    if (sessionStorage.getItem(asked)) {
      sessionStorage.removeItem(asked)
      setModal({ kind: 'important' })
    }
  }, [visible, pid])
  useEffect(() => api.onMailAssistChanged(({ projectId }) => projectId === pid && visible && void loadAssist()), [pid, visible])
  useEffect(
    () =>
      api.onMailAssistOpenImportant(({ projectId }) => {
        if (projectId !== pid) return
        void loadAssist()
        setModal({ kind: 'important' })
      }),
    [pid]
  )
  const importantNew = assist?.important.filter((x) => x.state === 'new' || x.state === 'shown') ?? []

  const loadFolders = async (id: string): Promise<MailFolder[] | undefined> => {
    try {
      const list = await api.mailFolders(pid, id)
      setFolders((f) => ({ ...f, [id]: list }))
      return list
    } catch (e) {
      setListError(errorText(e))
      return undefined
    }
  }

  // Returns the rows it read (nothing when it failed or a newer read took over).
  // quiet: the list reading itself again (the live check): no "Loading…" line, and a failure leaves
  // the list as it is (the next check tries again).
  const loadList = async (offset: number, quiet = false): Promise<MailListItem[] | undefined> => {
    if (!account) return
    const req = ++listReq.current
    listBusy.current = true
    setListLoading(true)
    setListQuiet(quiet)
    if (offset === 0 && !quiet) setListError('')
    try {
      const page = await api.mailList(pid, account.id, folder, query, offset, focusOn ? focusBox : undefined, filterIsEmpty(filter) ? undefined : filter, { showSnoozed })
      if (req !== listReq.current) return
      // Evani.Mail: the conversations of every row read so far, and how many are snoozed out of sight.
      setConvs(page.convs ?? {})
      if (offset === 0) setSnoozedCount(page.snoozed ?? 0)
      else if (page.snoozed) setSnoozedCount((n) => n + (page.snoozed ?? 0))
      if (offset === 0) {
        // Level with the mailbox again: nothing left to catch up with.
        if (liveState.current) liveState.current = liveReloaded(liveState.current)
        setListError('')
        setSync({ at: Number(page.syncedAt) > 0 ? Number(page.syncedAt) : Date.now(), problem: '' })
        const ruleLine = page.rules && rulesDidSomething(page.rules) ? rulesText(page.rules) : ''
        lastRead.current = { checkedTwice: page.checkedTwice === true, rules: ruleLine, more: page.hasMore === true }
        setNote((n) => (n === MAIL_CHANGED_NOTE ? '' : n))
      }
      if (offset === 0 && page.edition) {
        // The same folder read again under another edition: the mail server rebuilt it. The open email and
        // the ticks (numbers of the old edition) are let go, with one plain line saying why.
        const key = `${account.id}\0${folder}`
        const was = listEdition.current
        listEdition.current = { key, edition: page.edition }
        if (was && was.key === key && was.edition !== page.edition && (selected !== null || checked.size > 0)) {
          closeMessage()
          setChecked(new Set())
          anchor.current = null
          setNote(MAIL_REBUILT_NOTE)
        }
      }
      if (offset === 0 || page.focus) setFocusInfo(page.focus ?? null)
      setItems((prev) => {
        if (offset === 0) return page.items
        const have = new Set(prev.map((i) => i.uid))
        return [...prev, ...page.items.filter((i) => !have.has(i.uid))]
      })
      setTotal(page.total)
      setHasMore(page.hasMore)
      setNextOffset(offset + PAGE)
      if (page.rules && rulesDidSomething(page.rules)) setNote(rulesText(page.rules))
      // Most of the folder has gone since it was last read (somewhere else): said once, in plain words.
      if (offset === 0 && page.checkedTwice === true) setNote(MAIL_CHECKED_TWICE_NOTE)
      if (offset === 0 && page.rules?.moved) void loadFolders(account.id)
      if (account.cloudflare && (account.needsReconnect || account.problem)) void loadAccounts() // it reads again: the "reconnect" note goes away by itself
      return page.items
    } catch (e) {
      if (req === listReq.current) {
        // The next 50 of a list whose folder was rebuilt meanwhile: the list starts again from the top.
        if (errorText(e) === MAIL_REBUILT_LINE) {
          onRebuilt()
          return
        }
        // The list on screen is older than the mailbox now: the small line says so, and from when it is.
        // It stays as it is, and the next check that reaches the mailbox reads it again (also after a Refresh that couldn't).
        if (offset === 0) {
          setSync((s) => ({ ...s, problem: errorText(e) }))
          if (liveState.current) liveState.current = { ...liveState.current, stale: true }
        }
        if (quiet) return
        setListError(errorText(e))
        if (account.cloudflare) void loadAccounts() // shows "reconnect" if the Cloudflare token is the reason
      }
    } finally {
      if (req === listReq.current) {
        listBusy.current = false
        setListLoading(false)
        setListQuiet(false)
      }
    }
  }

  // A different account, folder or search: start the list again from the newest.
  // (An account still waiting for its password has nothing to load yet: "Finish setting up".)
  // A Gmail / Microsoft account from before domain-only is kept but never loads (RETIRED_LINE).
  const accountRetired = !!account?.retired
  const accountNeedsSignIn = !!account && !accountRetired && account.status === 'needs-sign-in'
  const accountWaiting = accountNeedsSignIn || accountRetired
  useEffect(() => {
    if (!visible || !account || accountWaiting) return
    setItems([])
    setTotal(0)
    setHasMore(false)
    setSync({ at: null, problem: '' })
    setChecked(new Set())
    anchor.current = null
    if (listBox.current) listBox.current.scrollTop = 0
    if (!folders[account.id]) void loadFolders(account.id)
    void loadList(0)
  }, [visible, account?.id, folder, query, accountWaiting, focusBox, filterKey, showSnoozed])

  // Evani.Mail: each account's colour categories (kept on this computer).
  const loadCategories = async (id: string) => {
    try {
      const r = await api.mailOrganize(pid, id)
      setCategories((c) => ({ ...c, [id]: r.categories }))
      setSignatures((x) => ({ ...x, [id]: r.signature ?? NO_SIGNATURE }))
    } catch {
      // the rows just show no categories
    }
  }
  useEffect(() => {
    if (visible && account && !accountWaiting && !categories[account.id]) void loadCategories(account.id)
  }, [visible, account?.id, accountWaiting])

  // Focus / Other: which half of the Inbox shows (remembered per account).
  const pickFocusBox = (box: FocusBox) => {
    if (!account || box === focusBox) return
    localStorage.setItem(`mail:focusBox:${account.id}`, box)
    setFocusPick((p) => ({ ...p, [account.id]: box }))
  }

  // "Always Focus / Always Other" for the open email's sender or its whole domain (box null: forget both).
  const chooseFocus = (box: FocusBox | null, scope: 'sender' | 'domain', from: string | undefined = message?.from[0]?.address) =>
    run(async () => {
      setFocusMenu(null)
      setMsgMenu(null)
      if (!account) return
      const sender = normaliseSender(from)
      if (!sender) return
      const who = scope === 'domain' ? `everyone at ${domainOf(sender)}` : sender
      if (box) {
        const r = await api.mailFocusChoose(pid, account.id, sender, box, scope)
        setNote(`Mail from ${who} now always goes to ${box === 'focus' ? 'Focus' : 'Other'}${r.moved ? ` (${r.moved} ${r.moved === 1 ? 'email' : 'emails'} moved)` : ''}.`)
      } else {
        await api.mailFocusChoose(pid, account.id, sender, null, 'sender')
        await api.mailFocusChoose(pid, account.id, sender, null, 'domain')
        setNote(`Your choice for ${sender} is cleared; its mail is sorted by the usual rules again.`)
      }
      void loadFolders(account.id) // the Inbox number counts only Focus mail
      await loadList(0)
    })

  const pickAccount = (id: string) => {
    if (id === account?.id) return
    localStorage.setItem(`mail:account:${pid}`, id)
    setAccountId(id)
    setArchive(null) // Import old mail
    setFolder('INBOX')
    setSearch('')
    setQuery('')
    setFilter({})
    setMulti(null)
    closeMessage()
  }

  const pickFolder = (id: string, path: string) => {
    if (id !== account?.id) pickAccount(id)
    setArchive(null) // Import old mail
    setMulti(null) // Evani.Mail: back from the unified Inbox or an every-folder search
    setFolder(path)
    setSearch('')
    setQuery('')
    setFilter({})
    setExpanded(new Set())
    closeMessage()
  }

  const closeMessage = () => {
    msgReq.current++
    setSelected(null)
    setMessage(null)
    setMsgError(null)
    setSteppedPast(false)
    setCompose(null)
  }

  const onScroll = () => {
    const el = listBox.current
    if (!el) return
    catchUp() // back at the top: a list that fell behind is read again
    if (listLoading || !hasMore) return
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 160) void loadList(nextOffset)
  }

  // hops: how many gone emails in a row this open has already stepped past (goneOnOpen).
  const openMessage = async (uid: number, withImages = false, hops = 0): Promise<MailMessageView | undefined> => {
    if (!account) return
    const req = ++msgReq.current
    setSelected(uid)
    setCompose(null)
    setMsgError(null)
    if (!hops && !withImages) setSteppedPast(false) // another email was picked
    setMsgLoading(true)
    if (!withImages) setMessage(null)
    ownAct.current = true // opening marks it read: the tab's own change
    try {
      const m = await api.mailMessage(pid, account.id, folder, uid, withImages, edition())
      ownAct.current = true
      if (req !== msgReq.current) return
      if (isMailGone(m)) {
        await goneOnOpen(uid, req, hops)
        return
      }
      if (isMailRebuilt(m)) {
        onRebuilt()
        return
      }
      setMessage(m)
      setItems((list) => list.map((i) => (i.uid === uid ? { ...i, seen: true } : i)))
      return m
    } catch (e) {
      if (req !== msgReq.current) return
      // Only the mailbox's own "it has gone" counts as gone (a paired phone gets it as these exact words);
      // anything else is a load that failed: say why, and offer to try again.
      const text = errorText(e)
      if (text === MAIL_GONE_LINE) await goneOnOpen(uid, req, hops)
      else if (text === MAIL_REBUILT_LINE) onRebuilt()
      else setMsgError({ text, gone: false, withImages, hops })
    } finally {
      if (req === msgReq.current) setMsgLoading(false)
    }
  }

  // The email turned out to be gone (moved or deleted somewhere else since the list was read): its row
  // comes off the list, the list is read again, and the next email shows instead.
  const goneOnOpen = async (uid: number, req: number, hops: number) => {
    if (!account) return
    const before = listed.current.map((i) => i.uid)
    if (!before.includes(uid)) {
      // Not a row of this list (opened from the Important view): nothing to take off, so say it plainly.
      setMsgError({ text: MAIL_GONE_LINE, gone: true, withImages: false, hops })
      return
    }
    setItems((list) => list.filter((i) => i.uid !== uid))
    setTotal((t) => Math.max(0, t - 1))
    setChecked((c) => {
      if (!c.has(uid)) return c
      const n = new Set(c)
      n.delete(uid)
      return n
    })
    void loadFolders(account.id) // the Inbox number
    // Read the list again when its top is showing (as live updates do); further down, or with emails
    // ticked, the row just comes off and the place is kept.
    const fresh = nextOffset <= PAGE && !checked.size ? await loadList(0) : undefined
    if (req !== msgReq.current) return // something else was opened meanwhile
    // Nothing to step to, or too many gone in a row: back to the list.
    const next = nextAfterGone(before, uid, fresh?.map((i) => i.uid))
    if (next === null || hops >= MAX_GONE_HOPS) {
      closeMessage()
      setMsgLoading(false)
      setNote(MAIL_GONE_NOTE)
      return
    }
    setSteppedPast(true)
    void openMessage(next, false, hops + 1)
  }

  // Open from the Important view: switch to its account and folder first, then open it once
  // those are showing (openMessage reads the current account and folder).
  const openImportant = (x: ImportantMail) => {
    setModal(null)
    setArchive(null) // Import old mail: back to live mail
    if (!accounts?.some((a) => a.id === x.accountId)) return setError('That email’s account isn’t in this Evani.Mail tab any more.')
    if (x.accountId !== account?.id || x.folder !== folder) pickFolder(x.accountId, x.folder)
    setPendingOpen({ accountId: x.accountId, folder: x.folder, uid: x.uid })
  }
  useEffect(() => {
    if (!pendingOpen || !account || account.id !== pendingOpen.accountId || folder !== pendingOpen.folder) return
    const { uid, mode } = pendingOpen
    setPendingOpen(null)
    void openMessage(uid).then((m) => {
      if (m && mode) startCompose(mode, m)
    })
  }, [pendingOpen, account?.id, folder])

  // The folder was rebuilt on the mail server since its list was read (src/shared/mailIdentity.ts): nothing
  // was opened or changed. The open email and the ticks are let go and the list is read again, quietly.
  const onRebuilt = () => {
    closeMessage()
    setMsgLoading(false)
    setChecked(new Set())
    anchor.current = null
    setNote(MAIL_REBUILT_NOTE)
    if (account) void loadFolders(account.id)
    void loadList(0)
  }

  // Everything done in this tab goes through here (or confirmAsk, or opening an email): the live check
  // is told, so the tab's own change, which its rows already show, is not taken for one made elsewhere.
  const run = async (fn: () => Promise<void>) => {
    setError('')
    ownAct.current = true
    try {
      await fn()
    } catch (e) {
      if (errorText(e) === MAIL_REBUILT_LINE) onRebuilt()
      else setError(errorText(e))
    } finally {
      ownAct.current = true // also when a check came and went while it ran
    }
  }

  // ---- What you do shows at once and is never lost (src/shared/mailOutbox.ts, src/main/mailOutboxCore.ts) ----
  // Archive, delete (to Trash), move, read / unread and flag show on the rows straight away. When the
  // mailbox can't be reached the action is kept and done later: its row says "Waiting to …" until then.
  // Refused for good, the row says "Couldn't …" with Try again and Leave it. Not done and not kept
  // (anything else going wrong), the rows go back to what they were and the reason is said.

  // Rows off the list (rows only: safe to call again once the mailbox has answered).
  const rowsOff = (uids: number[]) => {
    const gone = new Set(uids)
    const n = listed.current.filter((i) => gone.has(i.uid)).length
    if (!n) return
    setItems((list) => list.filter((i) => !gone.has(i.uid)))
    setTotal((t) => Math.max(0, t - n))
  }

  // The marks as they are now. A row whose action was waiting and is no longer kept has left this folder
  // (its archive, delete or move went through): it comes off the list by itself.
  // True when a mark came off a row or turned into "couldn't …" (something went through, or was refused).
  const settleMarks = (st: MailOutboxState): boolean => {
    const kept = new Map(st.marks.map((m) => [m.uid, m]))
    const marked = listed.current.filter((i) => i.pending)
    const left = marked.filter((i) => i.pending?.state === 'waiting' && leavesFolder(i.pending.kind) && !kept.has(i.uid)).map((i) => i.uid)
    const settled = marked.some((i) => kept.get(i.uid)?.state !== i.pending?.state)
    if (left.length) {
      rowsOff(left)
      if (account) void loadFolders(account.id) // the folders' numbers
    }
    setItems((list) => applyMarks(list, st.marks))
    setOutboxInfo((o) => (o.waiting === st.waiting && o.failed === st.failed ? o : { waiting: st.waiting, failed: st.failed }))
    if (st.notices.length) setNote(st.notices.join(' '))
    return settled
  }

  // Reads what is kept for this account and folder (nothing is asked of the mailbox).
  // True when something has gone through or was refused since the rows were last marked.
  const syncOutbox = async (): Promise<boolean> => {
    if (!account || archive !== null) return false
    const key = liveKey
    try {
      const st = outboxStateOf(await api.mailOutboxState(pid, account.id, folder))
      if (liveState.current && liveState.current.key !== key) return false // another account or folder is showing by now
      return settleMarks(st)
    } catch {
      return false // the marks come with the next read of the list
    }
  }

  // Read / unread and flag: on the rows at once. True when it was kept for later instead of done.
  const markRows = async (uids: number[], change: { seen?: boolean; flagged?: boolean }, go: () => Promise<void | MailPendingAnswer>): Promise<boolean> => {
    const set = new Set(uids)
    const was = new Map(listed.current.filter((i) => set.has(i.uid)).map((i) => [i.uid, i]))
    setItems((list) => list.map((i) => (set.has(i.uid) ? { ...i, ...change } : i)))
    let r: void | MailPendingAnswer
    try {
      r = await go()
    } catch (e) {
      // Not done: the rows show what they showed before.
      setItems((list) =>
        list.map((i) => {
          const w = was.get(i.uid)
          return w ? { ...i, ...(change.seen !== undefined ? { seen: w.seen } : {}), ...(change.flagged !== undefined ? { flagged: w.flagged } : {}) } : i
        })
      )
      throw e
    }
    if (!isPendingAnswer(r)) return false
    setNote(r.note)
    await syncOutbox()
    return true
  }

  const markUnread = () =>
    run(async () => {
      if (!account || !message) return
      const id = account.id
      const uid = message.uid
      closeMessage()
      await markRows([uid], { seen: false }, () => api.mailSetSeen(pid, id, folder, [uid], false, edition()))
      void loadFolders(id)
    })

  // A row that says "Couldn't …": Try again does it now; Leave it lets the action go (the email stays as it is).
  const retryPending = (m: MailListItem) =>
    run(async () => {
      if (!account || !m.pending) return
      const { id, kind } = m.pending
      setItems((list) => list.map((i) => (i.uid === m.uid && i.pending ? { ...i, pending: { id, kind, state: 'waiting' as const } } : i)))
      settleMarks(outboxStateOf(await api.mailOutboxRetry(pid, account.id, id, folder)))
    })
  const leavePending = (m: MailListItem) =>
    run(async () => {
      if (!account || !m.pending) return
      settleMarks(outboxStateOf(await api.mailOutboxForget(pid, account.id, m.pending.id, folder)))
      reloadSoon() // the row shows what the mailbox has
    })

  // ---- Archive, delete, move (one email or the ticked ones) and folders ----

  // Runs an action; one that can't be undone comes back as a confirm, shown before it runs.
  const act = (go: (confirmed: boolean) => Promise<MailActionResult>, after: (r: ActionDone) => void) =>
    run(async () => {
      const r = await go(false)
      if (needsConfirm(r)) {
        setAsk({ confirm: r.confirm, go: () => go(true), after })
        return
      }
      setNote(r.note)
      after(r)
    })

  const confirmAsk = async () => {
    if (!ask) return
    setAskBusy(true)
    setError('')
    ownAct.current = true
    try {
      const r = await ask.go()
      if (!needsConfirm(r)) {
        setNote(r.note)
        ask.after(r)
      }
    } catch (e) {
      if (errorText(e) === MAIL_REBUILT_LINE) onRebuilt()
      else setError(errorText(e))
    } finally {
      ownAct.current = true
      setAskBusy(false)
      setAsk(null)
    }
  }

  // The emails an action is for: the ticked ones, else the one that's open.
  const targetUids = (): number[] => (checked.size ? items.filter((i) => checked.has(i.uid)).map((i) => i.uid) : message && selected === message.uid ? [message.uid] : [])

  // They left this folder: off the list, untick, close the open one if it went too.
  // counts: read the folders' numbers again (not yet when the mailbox has still to do it).
  const dropUids = (uids: number[], counts = true) => {
    const gone = new Set(uids)
    rowsOff(uids)
    setChecked(new Set())
    anchor.current = null
    if (selected !== null && gone.has(selected)) closeMessage()
    if (counts && account) void loadFolders(account.id)
  }

  // Archive, delete (to Trash) and move: the rows leave at once, then the mailbox is asked.
  //   done: they stay gone;
  //   kept for later (the mailbox couldn't be reached): they come back marked "Waiting to …";
  //   it must ask first (it would be for good), or it wasn't done: they come back as they were.
  const leaveNow = (uids: number[], go: (confirmed: boolean) => Promise<MailActionResult | MailPendingAnswer | void>, doneNote = '') =>
    run(async () => {
      if (!account) return
      const id = account.id
      const before = listed.current
      const putBack = () => {
        const want = new Set(uids)
        const missing = before.filter((r) => want.has(r.uid) && !listed.current.some((x) => x.uid === r.uid)).length
        if (!missing) return
        setItems((now) => restoreRows(before, now, uids))
        setTotal((t) => t + missing)
      }
      dropUids(uids, false)
      let r: MailActionResult | MailPendingAnswer | void
      try {
        r = await go(false)
      } catch (e) {
        putBack()
        throw e
      }
      if (isPendingAnswer(r)) {
        putBack()
        setNote(r.note)
        await syncOutbox()
        return
      }
      if (r && needsConfirm(r)) {
        putBack()
        setAsk({ confirm: r.confirm, go: () => go(true) as Promise<MailActionResult>, after: () => dropUids(uids) })
        return
      }
      rowsOff(uids) // also if the list read itself again while the mailbox was busy
      void loadFolders(id)
      setNote(r?.note ?? doneNote)
    })

  const inTrash = folderInfo?.special === 'trash'
  const canArchive = folderInfo?.special !== 'archive' && folderInfo?.special !== 'all'

  const archiveMail = (uids: number[]) => {
    if (!account || !uids.length || !canArchive) return
    const id = account.id
    void leaveNow(uids, () => api.mailArchive(pid, id, folder, uids, edition()))
  }

  // Delete: to Trash. In Trash (or Junk) it's for good, so the main process asks first and nothing
  // leaves the list before your yes.
  const deleteMail = (uids: number[]) => {
    if (!account || !uids.length) return
    const id = account.id
    const go = (ok: boolean) => api.mailTrash(pid, id, folder, uids, ok, edition())
    if (isBin(folderInfo)) void act(go, () => dropUids(uids))
    else void leaveNow(uids, go)
  }

  const moveMail = (uids: number[], dest: string) => {
    if (!account || !uids.length || !dest || dest === folder) return
    const id = account.id
    const where = accountFolders?.find((f) => f.path === dest)?.name ?? dest
    return leaveNow(uids, () => api.mailMove(pid, id, folder, uids, dest, edition()), `Moved ${uids.length === 1 ? 'it' : emailCount(uids.length)} to ${where}.`)
  }

  const moveTo = (dest: string) => message && moveMail([message.uid], dest)

  // Ticking: a click ticks one; Shift ticks the run from the last one ticked.
  // with: the other emails ticked with it (a closed conversation's row ticks all of its emails).
  const tick = (uid: number, shift: boolean, with_: number[] = []) => {
    const last = anchor.current // read now: the update below runs after anchor moves on
    const order = shownOrder.current.length ? shownOrder.current : items.map((i) => i.uid)
    setChecked((prev) => {
      const next = new Set(prev)
      const from = shift && last !== null ? order.indexOf(last) : -1
      const to = order.indexOf(uid)
      if (from >= 0 && to >= 0) for (const u of order.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(u)
      else if (next.has(uid)) for (const u of [uid, ...with_]) next.delete(u)
      else for (const u of [uid, ...with_]) next.add(u)
      return next
    })
    anchor.current = uid
  }

  // A folder renamed, moved into Archive (to) or deleted (no to): keep showing the same mail.
  const folderMoved = (from: string, to?: string) => {
    if (!account) return
    const id = account.id
    const shown = folder
    void loadFolders(id).then((list) => {
      // A folder inside the deleted one (a Cloudflare inbox's folders have their own ids): back to the Inbox.
      if (!to && list && shown !== 'INBOX' && !list.some((f) => f.path === shown)) pickFolder(id, 'INBOX')
    })
    const within = folder === from || (folder.startsWith(from) && /[/.\\]/.test(folder.charAt(from.length)))
    if (!within) return
    if (to) {
      closeMessage()
      setFolder(to + folder.slice(from.length))
    } else pickFolder(account.id, 'INBOX')
  }

  const newFolder = (parent?: MailFolder) => {
    if (!account) return
    const id = account.id
    setFolderMenu(null)
    setNameAsk({
      title: parent ? `New folder inside ${parent.name}` : 'New folder',
      detail: account.cloudflare
        ? `It’s kept with the ${account.address} inbox online, so it shows on your other devices too.`
        : `It’s made on the mail server for ${account.address}, so it shows on your other devices too.`,
      initial: '',
      action: 'Make folder',
      go: (name) => api.mailCreateFolder(pid, id, name, parent?.path),
      after: () => void loadFolders(id)
    })
  }

  const renameFolder = (f: MailFolder) => {
    if (!account) return
    const id = account.id
    setFolderMenu(null)
    setNameAsk({
      title: `Rename ${f.name}`,
      detail: 'Folders inside it keep their place under it.',
      initial: f.name,
      action: 'Rename',
      go: (name) => api.mailRenameFolder(pid, id, f.path, name),
      after: (r) => folderMoved(f.path, r.folder)
    })
  }

  const archiveFolder = (f: MailFolder) => {
    if (!account) return
    const id = account.id
    setFolderMenu(null)
    void act(() => api.mailArchiveFolder(pid, id, f.path), (r) => folderMoved(f.path, r.folder))
  }

  const deleteFolder = (f: MailFolder) => {
    if (!account) return
    const id = account.id
    setFolderMenu(null)
    void act((ok) => api.mailDeleteFolder(pid, id, f.path, ok), () => folderMoved(f.path))
  }

  const emptyFolder = (f: MailFolder) => {
    if (!account) return
    const id = account.id
    setFolderMenu(null)
    void act(
      (ok) => api.mailEmptyFolder(pid, id, f.path, ok),
      () => {
        void loadFolders(id)
        if (folder === f.path) {
          setItems([])
          setTotal(0)
          setHasMore(false)
          setChecked(new Set())
          closeMessage()
        }
      }
    )
  }

  // What a folder's ⋯ menu (and its right-click menu) offers. The server's own folders (Inbox,
  // Sent, Trash…) keep their names and place; Trash and Junk can be emptied. A Cloudflare inbox's
  // own folders work the same way (kept in its storage online).
  const folderActions = (f: MailFolder, all = false): { label: string; test: string; danger?: boolean; run: () => void }[] => {
    const out: { label: string; test: string; danger?: boolean; run: () => void }[] = []
    if (isBin(f)) out.push({ label: `Empty ${f.name}…`, test: 'mail-folder-empty', danger: true, run: () => emptyFolder(f) })
    if (fixedFolder(f)) {
      // Right-click on Inbox, Sent, Archive…: a new folder still has a place (next to them).
      if (all) out.push({ label: 'New folder…', test: 'mail-folder-new', run: () => newFolder() })
      return out
    }
    out.push(
      { label: 'New folder inside…', test: 'mail-folder-new-inside', run: () => newFolder(f) },
      { label: 'Rename…', test: 'mail-folder-rename', run: () => renameFolder(f) },
      { label: 'Archive folder', test: 'mail-folder-archive', run: () => archiveFolder(f) },
      { label: 'Delete folder…', test: 'mail-folder-delete', danger: true, run: () => deleteFolder(f) }
    )
    return out
  }

  // The Focus / Other menu closes on a click elsewhere or Esc.
  useMenuClose(focusMenuBox, !!focusMenu, () => setFocusMenu(null))

  // The folder menu and a row's menu close on a click elsewhere or Esc (focus goes back where it was).
  useMenuClose(folderMenuBox, !!folderMenu, () => setFolderMenu(null), menuFrom)
  useMenuClose(msgMenuBox, !!msgMenu, () => setMsgMenu(null), menuFrom)
  useMenuClose(viewMenuBox, !!viewMenu, () => setViewMenu(null))
  useMenuClose(actMenuBox, !!actMenu, () => setActMenu(null))

  // Where a menu opens: at the pointer, or (from the keyboard) under the folder or row.
  const menuSpot = (e: { clientX?: number; clientY?: number } | null, el: HTMLElement): { x: number; y: number } => {
    if (e && (e.clientX || e.clientY)) return { x: e.clientX ?? 0, y: e.clientY ?? 0 }
    const r = el.getBoundingClientRect()
    return { x: r.left + 24, y: r.top + Math.min(r.height, 28) }
  }
  const isMenuKey = (e: ReactKeyboardEvent) => e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')

  const openFolderMenu = (f: MailFolder, el: HTMLElement, e: { clientX?: number; clientY?: number } | null) => {
    if (!folderActions(f, true).length) return
    menuFrom.current = el
    setMsgMenu(null)
    setFolderMenu({ path: f.path, ...menuSpot(e, el), all: true })
  }

  const openRowMenu = (uid: number, el: HTMLElement, e: { clientX?: number; clientY?: number } | null) => {
    menuFrom.current = el
    setFolderMenu(null)
    setFocusMenu(null)
    setMsgMenu({ uid, ...menuSpot(e, el) })
  }

  // ---- What a row's menu does (the ticked emails when the row is one of them, else that one) ----
  const menuUids = (uid: number): number[] => (checked.has(uid) && checked.size > 1 ? items.filter((i) => checked.has(i.uid)).map((i) => i.uid) : [uid])

  const replyFromMenu = (uid: number, mode: MailComposeMode) =>
    run(async () => {
      setMsgMenu(null)
      const m = message && message.uid === uid ? message : await openMessage(uid)
      if (m) startCompose(mode, m)
    })

  const setSeenFromMenu = (uids: number[], seen: boolean) =>
    run(async () => {
      setMsgMenu(null)
      if (!account) return
      const id = account.id
      await markRows(uids, { seen }, () => api.mailSetSeen(pid, id, folder, uids, seen, edition()))
      void loadFolders(id)
    })

  const setFlaggedFromMenu = (uids: number[], flagged: boolean) =>
    run(async () => {
      setMsgMenu(null)
      if (!account) return
      const id = account.id
      const kept = await markRows(uids, { flagged }, () => api.mailSetFlagged(pid, id, folder, uids, flagged, edition()))
      if (!kept) setNote(flagged ? `Flagged ${uids.length === 1 ? 'it' : emailCount(uids.length)}.` : `Took the flag off ${uids.length === 1 ? 'it' : emailCount(uids.length)}.`)
    })

  // ---- Evani.Mail: categories, Pin to top, Snooze (kept on this computer, shown on the rows at once) ----
  const rowRefs = (uids: number[]) => listed.current.filter((i) => uids.includes(i.uid)).map((i) => ({ uid: i.uid, ...(i.messageId ? { messageId: i.messageId } : {}) }))

  // category null: take every category off. on: put it on (off when false).
  const categorize = (uids: number[], category: string | null, on: boolean) =>
    run(async () => {
      setMsgMenu(null)
      setActMenu(null)
      if (!account || !uids.length) return
      const set = new Set(uids)
      await api.mailCategorize(pid, account.id, folder, rowRefs(uids), category, on)
      setItems((list) =>
        list.map((i) => {
          if (!set.has(i.uid)) return i
          const cats = category === null ? [] : on ? [...new Set([...(i.cats ?? []), category])] : (i.cats ?? []).filter((c) => c !== category)
          return { ...i, cats }
        })
      )
      const name = categories[account.id]?.find((c) => c.id === category)?.name
      setNote(category === null ? 'Categories cleared.' : `${on ? 'Added' : 'Removed'} ${name ? `“${name}”` : 'the category'} ${on ? 'to' : 'from'} ${uids.length === 1 ? 'it' : emailCount(uids.length)}.`)
    })

  const pinTop = (uids: number[], pinned: boolean) =>
    run(async () => {
      setMsgMenu(null)
      if (!account || !uids.length) return
      const set = new Set(uids)
      await api.mailPinTop(pid, account.id, folder, rowRefs(uids), pinned)
      const at = Date.now()
      setItems((list) => list.map((i) => (set.has(i.uid) ? { ...i, pinned: pinned ? at : undefined } : i)))
      setNote(pinned ? `Pinned ${uids.length === 1 ? 'it' : emailCount(uids.length)} to the top of ${folderName}.` : 'Unpinned.')
    })

  // until 0: bring snoozed emails back now.
  const snooze = (uids: number[], until: number) =>
    run(async () => {
      setMsgMenu(null)
      setActMenu(null)
      if (!account || !uids.length) return
      await api.mailSnooze(pid, account.id, folder, rowRefs(uids), until)
      if (until) {
        dropUids(uids, false)
        setSnoozedCount((n) => n + uids.length)
        setNote(`Snoozed ${uids.length === 1 ? 'it' : emailCount(uids.length)} until ${snoozeLabel(until, Date.now())}. It comes back here then, marked unread.`)
      } else {
        const set = new Set(uids)
        setItems((list) => list.map((i) => (set.has(i.uid) ? { ...i, snoozedUntil: undefined } : i)))
        setSnoozedCount((n) => Math.max(0, n - uids.length))
        setNote(uids.length === 1 ? 'It’s back in the list.' : `${emailCount(uids.length)} are back in the list.`)
      }
    })

  // "Pin to chat" (a row's menu): the email, with the attachments the chat agent can read, is pinned to this project's chat
  // (pinStore.ts: a chip above its message box). The same email twice changes nothing.
  const pinFromMenu = (uids: number[]) =>
    run(async () => {
      setMsgMenu(null)
      if (!account) return
      const pinned: string[] = []
      let already = 0
      const left: string[] = []
      for (const uid of uids.slice(0, MAX_PIN_AT_ONCE)) {
        if (isPinned(pid, `mail:${account.id}:${folder}:${uid}`)) {
          already++
          continue
        }
        const p = await api.mailPinData(pid, account.id, folder, uid, folderName)
        if (pinToChat(pid, { key: p.key, ref: p.ref, kind: 'email', title: p.title, text: p.text, images: p.images }) === 'added') {
          pinned.push(p.title)
          left.push(...p.notes)
        } else already++
      }
      const extra = uids.length > MAX_PIN_AT_ONCE ? ` Only the first ${MAX_PIN_AT_ONCE} were pinned.` : ''
      const skipped = left.length ? ` Left out: ${left.slice(0, 3).join('; ')}${left.length > 3 ? '…' : ''}.` : ''
      if (pinned.length) setNote(`Pinned ${pinned.length === 1 ? `“${pinned[0]}”` : emailCount(pinned.length)} to the chat. Say what you want done with it, then send.${skipped}${extra}`)
      else if (already) setNote(uids.length === 1 ? 'That email is already pinned to the chat.' : 'Those emails are already pinned to the chat.')
    })

  // ---- The list keeps itself up to date (src/shared/mailLive.ts) ----
  // While the tab shows, it asks every POLL_MS for a small token about the open folder. A changed token
  // (new mail, a move, delete, read or flag mark made somewhere else or by an agent's mail tool) makes
  // the folders and the list read again by themselves: at once when you are at the top of the list with
  // nothing ticked, otherwise as soon as you are (catchUp). Nothing runs while the tab is not showing.
  const liveKey = account ? `${account.id}\0${folder}` : ''
  const canReloadNow = (): boolean => (listBox.current?.scrollTop ?? 0) <= 40 && !checked.size && !listBusy.current
  const readAgain = () => {
    if (!account) return
    void loadFolders(account.id)
    void loadList(0, true)
  }
  // Read again now when you are at the top with nothing ticked, otherwise as soon as you are.
  const reloadSoon = () => {
    const s = liveState.current
    if (!s || s.key !== liveKey || archive !== null) return
    if (canReloadNow()) readAgain()
    else liveState.current = { ...s, stale: true }
  }
  // Something kept for this account changed (an action was kept, went through, or was refused): the
  // rows' marks are brought level. When one went through or was refused, the list is read again too,
  // so every row shows what the mailbox has.
  const onOutbox = useRef<() => void>(() => {})
  onOutbox.current = () => {
    void syncOutbox().then((settled) => {
      if (settled) reloadSoon()
    })
  }
  useEffect(
    () => api.onMailOutbox(({ projectId, accountId: id }) => projectId === pid && visible && id === account?.id && onOutbox.current()),
    [pid, visible, account?.id]
  )
  // Back at the top with nothing ticked: a list known to be behind is read again at once.
  const catchUp = () => {
    const s = liveState.current
    if (!s || s.key !== liveKey || archive !== null) return
    const r = liveCatchUp(s, canReloadNow())
    liveState.current = r.next
    if (r.act === 'reload') readAgain()
  }
  const pollNow = useRef<() => void>(() => {})
  pollNow.current = () => {
    if (!account || accountWaiting || archive !== null || document.hidden) return
    setTick((n) => n + 1) // "Updated 2 min ago" moves on
    const key = liveKey
    void api
      .mailPoll(pid, account.id, folder)
      .then((answer) => {
        const s = liveState.current
        if (!s || s.key !== key) return // another account or folder is showing by now
        const token = typeof answer === 'string' ? answer : ''
        const r = liveStep(s, { token, ownAct: ownAct.current, canReload: canReloadNow(), loading: listBusy.current, ownDomain: !!account.cloudflare })
        liveState.current = r.next
        ownAct.current = false
        if (r.say) setNote(MAIL_CHANGED_NOTE)
        if (r.act === 'reload') readAgain()
      })
      .catch(() => {
        // A failed check just waits for the next one (the list shows any real problem).
      })
  }
  const pollEvery = settings?.testMode ? 2000 : POLL_MS
  useEffect(() => {
    if (!visible || !account || accountWaiting) return
    liveState.current = liveStart(liveKey)
    ownAct.current = false
    void syncOutbox() // anything kept for this account while the tab wasn't showing (a line to show once)
    pollNow.current()
    const t = window.setInterval(() => pollNow.current(), pollEvery)
    return () => window.clearInterval(t)
  }, [visible, liveKey, accountWaiting, pollEvery])
  // The ticks were cleared: catch up if the list fell behind meanwhile.
  useEffect(() => {
    if (!checked.size) catchUp()
  }, [checked.size])

  // Keys, while this tab shows and you're not typing (and no box is open): E archives,
  // Delete or # deletes, Ctrl+A ticks every email listed, Esc unticks (or closes the email).
  const onKey = useRef<(e: KeyboardEvent) => void>(() => {})
  onKey.current = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement | null
    const inField = !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)
    // Evani.Mail: Ctrl+N starts an email from anywhere in the tab (not while writing one).
    if (!compose && !ask && !nameAsk && archive === null && multi === null && !document.querySelector('.modal-backdrop') && mailKeyAction(e) === 'new') {
      if (!inField && account && canSendFrom(account) && !accountWaiting) {
        e.preventDefault()
        startCompose('new')
      }
      return
    }
    if (inField || e.altKey || compose || ask || nameAsk || folderMenu || focusMenu || msgMenu || viewMenu || actMenu || archive !== null || multi !== null || document.querySelector('.modal-backdrop')) return
    // Shift+F10 or the menu key with nothing focused: the menu of the open (or first ticked) email.
    if ((e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) && !t?.closest('.mail-row, .mail-folder')) {
      const uid = selected ?? items.find((i) => checked.has(i.uid))?.uid
      const row = uid !== undefined ? document.querySelector<HTMLElement>(`.mail-row[data-uid="${uid}"]`) : null
      if (uid !== undefined && row) {
        e.preventDefault()
        openRowMenu(uid, row, null)
      }
      return
    }
    // Outlook's keys (src/shared/mailLayout.ts mailKeyAction).
    const act = mailKeyAction(e)
    if (!act) return
    if (act === 'selectAll') {
      if (!items.length) return
      e.preventDefault()
      setChecked(new Set(items.map((i) => i.uid)))
      return
    }
    if (act === 'find') {
      e.preventDefault()
      setFilterOpen(false)
      searchBox.current?.focus()
      searchBox.current?.select()
      return
    }
    if (act === 'escape') {
      if (checked.size) setChecked(new Set())
      else if (selected !== null) closeMessage()
      return
    }
    if (act === 'reply' || act === 'replyAll' || act === 'forward') {
      e.preventDefault()
      if (message && selected === message.uid && account && canSendFrom(account)) startCompose(act)
      return
    }
    const uids = targetUids()
    if (!uids.length) return
    e.preventDefault()
    if (act === 'archive') archiveMail(uids)
    else if (act === 'delete') deleteMail(uids)
    else if (act === 'read' || act === 'unread') void setSeenFromMenu(uids, act === 'read')
    else if (act === 'flag') {
      const rows = items.filter((i) => uids.includes(i.uid))
      void setFlaggedFromMenu(uids, !(rows.length > 0 && rows.every((i) => i.flagged)))
    }
  }
  useEffect(() => {
    if (!visible) return
    const fn = (e: KeyboardEvent) => onKey.current(e)
    window.addEventListener('keydown', fn)
    return () => window.removeEventListener('keydown', fn)
  }, [visible])

  const attachToChat = () =>
    run(async () => {
      if (!account || !message) return
      const block = await api.mailChatText(pid, account.id, folder, message.uid, folderName)
      window.dispatchEvent(
        new CustomEvent('vibedeck:compose', {
          detail: { projectId: pid, attachments: [block] }
        })
      )
      setNote('Added to the orchestrator’s message box. Say what you want done with it, then send.')
    })

  const saveAttachment = (partId: string) =>
    run(async () => {
      if (!account || !message) return
      const where = await api.mailSaveAttachment(pid, account.id, folder, message.uid, partId)
      if (where) setNote(`Saved to ${where}`)
    })

  // mail safety: every attachment is checked for viruses when its email opens (the badge)
  useEffect(() => {
    setScans({})
    if (!account || !message || !message.attachments.length) return
    let live = true
    const uid = message.uid
    for (const a of message.attachments) {
      api
        .mailScanAttachment(pid, account.id, folder, uid, a.id)
        .then((r) => live && setScans((s) => ({ ...s, [a.id]: r })))
        .catch(() =>
          live &&
          setScans((s) => ({
            ...s,
            [a.id]: { status: 'unavailable', method: 'none', label: 'Couldn’t scan (protection off or blocked)', detail: 'The check could not run, so this file is not known to be safe.' }
          }))
        )
    }
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [message?.uid, account?.id, folder])

  // mail safety: Open sends the file to its usual program only after the check; one that couldn't be checked asks a second time
  const openAttachment = (partId: string) =>
    run(async () => {
      if (!account || !message) return
      const uid = message.uid
      const r = await api.mailOpenAttachment(pid, account.id, folder, uid, partId, false)
      if (r.needsConfirm) {
        // A risky file in doubtful mail, or one that couldn't be checked: the in-app confirm says why first.
        setAsk({
          confirm: {
            title: r.risky ? 'Open a risky attachment?' : 'Open an unchecked attachment?',
            detail: `${r.message ?? 'This file could not be checked.'} Only open it if you trust who sent it.`,
            action: 'Open anyway',
            count: 1
          },
          go: async () => {
            const again = await api.mailOpenAttachment(pid, account.id, folder, uid, partId, true)
            if (!again.opened) throw new Error(again.message ?? 'It wasn’t opened.')
            return { ok: true, note: 'Opened.', count: 1 }
          },
          after: () => {}
        })
        return
      }
      if (!r.opened && r.message) setError(r.message)
      else if (r.opened) setNote('Opened.')
    })

  // A reply or forward of the open email, or of one given (from a row's right-click menu).
  const startCompose = (mode: MailComposeMode, of?: MailMessageView) => {
    if (!account) return
    const m = of ?? message
    setNote('')
    closing.current = null
    const sig = signatures[account.id]
    const editorKey = ++editorSeq.current
    if (mode === 'new' || !m) {
      setSelected(null)
      setMessage(null)
      const html = startingHtml('new', sig, '')
      setCompose({
        accountId: account.id,
        mode: 'new',
        from: account.address,
        to: '',
        cc: '',
        showCc: false,
        subject: '',
        text: '',
        html,
        startHtml: html,
        editorKey,
        files: [],
        messageId: newDraftId(account.address)
      })
      return
    }
    const r = replyRecipients(m, mode, ownAddresses(account))
    const html = startingHtml(mode, sig, quoteHtml(m, mode))
    setCompose({
      accountId: account.id,
      mode,
      from: m.replyFrom || account.address,
      to: formatAddressList(r.to),
      cc: formatAddressList(r.cc),
      showCc: r.cc.length > 0,
      subject: replySubject(m.subject, mode),
      text: quoteOriginal(m, mode),
      html,
      startHtml: html,
      editorKey,
      original: { folder, uid: m.uid },
      files: [],
      messageId: newDraftId(m.replyFrom || account.address)
    })
  }

  // The composer's email as the main process takes it (the HTML went through DOMPurify in the editor).
  const draftFrom = (c: Compose, html: string): MailDraft => ({
    from: c.from,
    to: c.to,
    cc: c.cc,
    subject: c.subject,
    text: '',
    html,
    mode: c.mode,
    ...(c.original ? { original: c.original } : {}),
    attachments: c.files.map((f) => f.path),
    messageId: c.messageId,
    ...(c.draftOf ? { draftOf: c.draftOf, carried: c.carried ?? [] } : {})
  })

  // Save the draft into the mailbox's Drafts folder (one at a time; the newest replaces the last).
  // c: the composer as it was (it may have closed since: then it is saved one last time).
  const saveDraft = async (c: Compose, html: string): Promise<void> => {
    if (!c.savedAt && isBlankDraft({ ...c, html }, c.startHtml)) return
    const run = (async () => {
      await draftSaving.current?.catch(() => undefined)
      const now = composeRef.current?.editorKey === c.editorKey ? composeRef.current : c
      const r = await api.mailSaveDraft(pid, c.accountId, draftFrom({ ...c, draftOf: now.draftOf, carried: now.carried, messageId: c.messageId }, html))
      const patch: Partial<Compose> = { savedAt: Date.now(), ...(now.draftOf && r.uid ? { draftOf: { folder: r.folder, uid: r.uid } } : {}) }
      setCompose((cur) => (cur && cur.editorKey === c.editorKey ? { ...cur, ...patch } : cur))
      if (folderInfo?.special === 'drafts' && c.accountId === account?.id) void loadList(0)
    })()
    draftSaving.current = run
    try {
      await run
    } catch (e) {
      setError(`The draft couldn’t be saved: ${errorText(e)}`)
    } finally {
      if (draftSaving.current === run) draftSaving.current = null
    }
  }

  // Send (after the undo wait, or at the time picked for Send later): through the send queue.
  const send = async (confirmed: boolean, at: number | null = sendAt.current) => {
    if (!account || !compose) return
    const c = compose
    const html = rich.current?.html() ?? c.html
    sendAt.current = at
    setSending(true)
    setError('')
    try {
      await draftSaving.current?.catch(() => undefined)
      const latest = composeRef.current?.editorKey === c.editorKey ? composeRef.current : c
      const r = await api.mailQueueSend(pid, account.id, draftFrom(latest, html), confirmed, at, layout.undoSend)
      if ('confirm' in r) {
        setAskSend(true)
        return
      }
      setAskSend(false)
      sendAt.current = null
      closing.current = 'send'
      setCompose(null)
      if ('queued' in r) {
        if (r.queued.undo) setUndoBar({ id: r.queued.id, accountId: account.id, compose: { ...latest, html, editorKey: ++editorSeq.current }, at: r.queued.at })
        else setNote(`Scheduled: it sends ${whenText(r.queued.at, new Date())}. It waits under Scheduled until then.`)
        void loadQueue(account.id)
      } else setNote(r.savedToSent ? 'Sent. A copy is in your Sent folder.' : 'Sent.')
      if (!account.sendConfirmed) setAccounts((list) => list?.map((a) => (a.id === account.id ? { ...a, sendConfirmed: true } : a)) ?? null)
    } catch (e) {
      setAskSend(false)
      setError(errorText(e))
    } finally {
      setSending(false)
    }
  }

  // Discard: the composer closes and its saved draft goes from Drafts.
  const discard = () => {
    const c = compose
    closing.current = 'discard'
    setCompose(null)
    if (!c || (!c.savedAt && !draftSaving.current)) return
    void (async () => {
      await draftSaving.current?.catch(() => undefined)
      const n = await api.mailDiscardDraft(pid, c.accountId, c.messageId).catch(() => 0)
      if (n) setNote('Draft discarded.')
      if (folderInfo?.special === 'drafts' && c.accountId === account?.id) void loadList(0)
    })()
  }

  // Undo send: the email comes back into the composer, as it was.
  const undoSend = async () => {
    const u = undoRef.current
    if (!u) return
    setUndoBar(null)
    try {
      const r = await api.mailTakeBack(pid, u.accountId, u.id)
      if (!r) return setNote('Too late: it has already gone.')
      closing.current = null
      setSelected(null)
      setMessage(null)
      setCompose(u.compose)
      setNote('Not sent. It’s back in the editor.')
      void loadQueue(u.accountId)
    } catch (e) {
      setError(errorText(e))
    }
  }

  // Emails waiting to go (Send later, and any undo wait still running).
  const loadQueue = async (id: string) => {
    try {
      const list = await api.mailQueue(pid, id)
      if (id === account?.id) setQueue(list)
    } catch {
      // the Scheduled line just doesn't show
    }
  }
  useEffect(() => {
    if (visible && account && !accountWaiting) void loadQueue(account.id)
    else setQueue([])
  }, [visible, account?.id, accountWaiting])
  useEffect(
    () =>
      api.onMailQueue((e) => {
        if (e.projectId !== pid) return
        const u = undoRef.current
        if (e.outcome === 'sent' && u?.id === e.id) {
          setUndoBar(null)
          setNote(e.savedToSent ? 'Sent. A copy is in your Sent folder.' : 'Sent.')
        } else if (e.outcome === 'sent') setNote(`Sent: “${e.subject || '(no subject)'}”.`)
        else {
          if (u?.id === e.id) setUndoBar(null)
          setError(`“${e.subject || '(no subject)'}” couldn’t be sent yet: ${e.problem ?? 'the mail server didn’t take it'}. It is tried again by itself; Scheduled shows it.`)
        }
        if (e.accountId === account?.id) void loadQueue(e.accountId)
      }),
    [pid, account?.id]
  )
  // The undo bar counts down (and goes, at the latest, a little after its time).
  const [, setUndoTick] = useState(0)
  useEffect(() => {
    if (!undoBar) return
    const t = setInterval(() => {
      setUndoTick((n) => n + 1)
      if (Date.now() > undoBar.at + 15_000) setUndoBar(null)
    }, 500)
    return () => clearInterval(t)
  }, [undoBar])

  // A draft (in Drafts, or from Scheduled) back in the composer.
  const composeFrom = (accountId: string, d: { from: string; to: string; cc: string; subject: string; html?: string; text: string; mode?: MailComposeMode; messageId?: string }, extra: Partial<Compose>): Compose => {
    const html = cleanComposeHtml(d.html || textToComposeHtml(d.text || ''))
    return {
      accountId,
      mode: d.mode ?? 'new',
      from: d.from,
      to: d.to,
      cc: d.cc,
      showCc: !!d.cc.trim(),
      subject: d.subject,
      text: '',
      html,
      startHtml: html,
      editorKey: ++editorSeq.current,
      files: [],
      messageId: d.messageId || newDraftId(d.from),
      ...extra
    }
  }
  const editDraft = async () => {
    if (!account || !message) return
    try {
      const d = await api.mailOpenDraft(pid, account.id, folder, message.uid)
      closing.current = null
      const c = composeFrom(account.id, d, { draftOf: { folder, uid: message.uid }, carried: d.files, savedAt: Date.now() })
      setSelected(null)
      setMessage(null)
      setCompose(c)
    } catch (e) {
      setError(errorText(e))
    }
  }
  const editQueued = async (q: MailQueuedView) => {
    try {
      const r = await api.mailTakeBack(pid, q.accountId, q.id)
      void loadQueue(q.accountId)
      if (!r) return setNote('Too late: it has already gone.')
      const d = r.draft
      closing.current = null
      setQueueOpen(false)
      setSelected(null)
      setMessage(null)
      setCompose(
        composeFrom(q.accountId, d, {
          ...(d.original ? { original: d.original } : {}),
          ...(d.draftOf ? { draftOf: d.draftOf, carried: d.carried ?? [] } : {}),
          files: (d.attachments ?? []).map((p) => ({ path: p, name: baseName(p), size: 0 })),
          savedAt: Date.now()
        })
      )
      setNote('Taken off Scheduled: it’s in the editor. Send it again (or later) when it’s ready.')
    } catch (e) {
      setError(errorText(e))
    }
  }

  // Refresh says what it found (src/shared/mailLive.ts refreshSummary). When it couldn't, the line above
  // the list says why, and the small line under the list head says how old the list on screen is.
  const refresh = async () => {
    if (!account) return
    setNote('')
    const before = listed.current
    void loadFolders(account.id)
    const after = await loadList(0)
    if (!after) return
    const { checkedTwice, rules, more } = lastRead.current
    const said = checkedTwice ? MAIL_CHECKED_TWICE_NOTE : !before.length && after.length ? 'Up to date.' : refreshSummary({ before, after, more })
    setNote(rules ? `${said} ${rules}` : said)
  }

  // Evani.Mail: a search with its filters. All folders: a list of its own (MailMultiView); this folder: the list, as before.
  const applySearch = (words: string, f: MailSearchFilter) => {
    if (!account) return
    closeMessage()
    const { scope, words: _w, ...rest } = cleanFilter(f)
    if (scope === 'all' && (words || !filterIsEmpty(rest))) {
      setMulti({ kind: 'search', accountId: account.id, query: words, filter: { ...rest, scope: 'all' } })
      return
    }
    setMulti(null)
    setQuery(words)
    setFilter(rest)
  }

  const onAccountsChanged = (list: MailAccountView[], pick?: string) => {
    setAccounts(list)
    if (pick) pickAccount(pick)
    else if (account && !list.some((a) => a.id === account.id)) {
      setAccountId(list[0]?.id ?? '')
      setFolder('INBOX')
      closeMessage()
    }
  }

  // ---- What you see ----

  if (accounts === null) return <p className="muted padded">Loading Evani.Mail…</p>

  const modals = (
    <>
      {modal?.kind === 'add' && settings && (
        <AddAccountModal
          projectId={pid}
          projectName={isTess ? TESS_MAIL_NAME : project.name}
          isTess={isTess}
          settings={settings}
          onClose={() => setModal(null)}
          onAsked={(msg) => {
            setModal(null)
            setNote(msg)
          }}
          onDomains={() => setModal({ kind: 'domains' })}
          onAdded={(a) => {
            setModal(null)
            onAccountsChanged([...(accounts ?? []), a], a.id)
            setNote(`${a.address} is added to ${project.name}.`)
          }}
        />
      )}
      {modal?.kind === 'account' && accounts.find((a) => a.id === modal.accountId) && (
        <AccountModal
          projectId={pid}
          where={where}
          account={accounts.find((a) => a.id === modal.accountId)!}
          onClose={() => setModal(null)}
          onChanged={(a) => setAccounts((list) => list?.map((x) => (x.id === a.id ? a : x)) ?? null)}
          onRemoved={(list) => {
            setModal(null)
            onAccountsChanged(list)
          }}
        />
      )}
      {modal?.kind === 'rules' && accounts.find((a) => a.id === modal.accountId) && (
        <RulesModal
          projectId={pid}
          account={accounts.find((a) => a.id === modal.accountId)!}
          folders={folders[modal.accountId] ?? []}
          categories={categories[modal.accountId] ?? []}
          onClose={() => setModal(null)}
          onRan={(r) => {
            setNote(rulesText(r))
            if (account?.id === modal.accountId) refresh()
          }}
        />
      )}
      {modal?.kind === 'domains' && <DomainsModal projectId={pid} accounts={accounts} onClose={() => setModal(null)} />}
      {modal?.kind === 'important' && (
        <div className="modal-backdrop" onMouseDown={() => setModal(null)}>
          <div className="modal mail-modal mail-important-modal" role="dialog" aria-modal="true" data-test="mail-important" onMouseDown={(e) => e.stopPropagation()}>
            <h2>Important mail</h2>
            <p className="muted small">
              Emails your mail assistant or orchestrator flagged as really important, with why. Open one to read it; Dismiss takes it off this list. Settings › Mail
              assistant has the rules and the memory behind it.
            </p>
            {assist ? (
              <MailImportantList projectId={pid} items={importantNew} onChange={setAssist} onOpen={openImportant} />
            ) : (
              <p className="muted small">Loading…</p>
            )}
            <div className="modal-actions">
              <button onClick={() => setModal(null)}>Close</button>
            </div>
          </div>
        </div>
      )}
      {link && (
        <div className="modal-backdrop" onMouseDown={() => setLink(null)}>
          <div className="modal mail-modal" role="dialog" aria-modal="true" data-test="mail-link-ask" onMouseDown={(e) => e.stopPropagation()}>
            <h2>Open this link?</h2>
            <p className="muted small">It came from an email. Only open it if you trust who sent it. It opens in your web browser.</p>
            <div className="mail-link-url">{link}</div>
            <div className="row end">
              <button onClick={() => setLink(null)}>Cancel</button>
              <button
                className="primary"
                onClick={() => {
                  void api.mailOpenLink(link)
                  setLink(null)
                }}
              >
                Open in browser
              </button>
            </div>
          </div>
        </div>
      )}
      {askSend && account && compose && (
        <div className="modal-backdrop" onMouseDown={() => !sending && setAskSend(false)}>
          <div className="modal mail-modal" role="dialog" aria-modal="true" data-test="mail-send-confirm" onMouseDown={(e) => e.stopPropagation()}>
            <h2>Send your first email from <Breakable text={account.address} />?</h2>
            <p>
              This sends a real email from <strong>{compose.from}</strong> to <strong>{[compose.to, compose.cc].filter((s) => s.trim()).join(', ')}</strong>. People will see it
              come from you.
            </p>
            <p className="muted small">Evani.App only asks this once for each account. Mail is only ever sent when you press Send; agents can’t send email.</p>
            <div className="row end">
              <button
                disabled={sending}
                onClick={() => {
                  sendAt.current = null
                  setAskSend(false)
                }}
              >
                Not now
              </button>
              <button className="primary" disabled={sending} data-test="mail-send-yes" onClick={() => void send(true, sendAt.current)}>
                {sending ? 'Sending…' : 'Yes, send it'}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Something that can't be undone (delete forever, Empty Trash, a folder with mail): what it does, first. */}
      {ask && (
        <div className="modal-backdrop" onMouseDown={() => !askBusy && setAsk(null)}>
          <div className="modal mail-modal mail-confirm" role="alertdialog" aria-modal="true" data-test="mail-confirm" onMouseDown={(e) => e.stopPropagation()}>
            <h2>{ask.confirm.title}</h2>
            <p>{ask.confirm.detail}</p>
            <div className="row end">
              <button disabled={askBusy} onClick={() => setAsk(null)} autoFocus>
                Cancel
              </button>
              <button className="primary danger" disabled={askBusy} data-test="mail-confirm-yes" onClick={() => void confirmAsk()}>
                {askBusy ? 'Working…' : ask.confirm.action}
              </button>
            </div>
          </div>
        </div>
      )}
      {nameAsk && <NameModal ask={nameAsk} onClose={() => setNameAsk(null)} onDone={(r) => setNote(r.note)} />}
    </>
  )

  // No accounts yet: what the tab is for, and how to start.
  if (!accounts.length || !account) {
    return (
      <div className="mail-empty" data-test="mail-empty">
        <div className="mail-empty-card">
          <div className="mail-empty-icon" aria-hidden="true">
            ✉
          </div>
          <h2>Evani.Mail for {isTess ? TESS_MAIL_NAME : project.name}</h2>
          <p>Add an email account to read, search, answer and sort its mail here. You can add several.</p>
          <ul className="mail-empty-points">
            <li>
              {isTess ? 'Accounts here belong to EVANI AI. Projects never see them.' : 'Accounts you add here belong to this project only. Other projects never see them.'} You can move one to another place from its ⋯ settings.
            </li>
            {!isTess && <li>“Attach to chat” hands an email to the orchestrator so you can ask it to deal with it.</li>}
            <li>Only you can send mail, with your own click. Agents can’t send or read your accounts.</li>
          </ul>
          {error && <div className="error-line">{error}</div>}
          {note && <p className="small" data-test="mail-note">{note}</p>}
          <div className="row">
            <button className="primary" data-test="mail-add" disabled={!settings} onClick={() => setModal({ kind: 'add' })}>
              Add an email account
            </button>
            <button className="text-button" onClick={() => setModal({ kind: 'domains' })}>
              Your own domain on Cloudflare…
            </button>
          </div>
          {settings && !settings.encryption && <p className="muted small">This computer can’t encrypt saved passwords, so accounts can’t be added here.</p>}
        </div>
        {modals}
      </div>
    )
  }

  const shownFolders = (accountFolders ?? []).filter((f) => f.selectable)
  const moveOptions = shownFolders
    .filter((f) => f.path !== folder)
    .map((f) => (
      <option key={f.path} value={f.path}>
        {f.name}
      </option>
    ))
  const ticked = items.reduce((n, i) => n + (checked.has(i.uid) ? 1 : 0), 0)
  const allTicked = items.length > 0 && ticked === items.length
  const menuFolder = folderMenu ? shownFolders.find((f) => f.path === folderMenu.path) : undefined
  // A row's menu: the email it opened on, and every email it acts on (the ticked ones when it's one of them).
  const menuItem = msgMenu ? items.find((i) => i.uid === msgMenu.uid) : undefined
  const menuUidList = msgMenu ? menuUids(msgMenu.uid) : []
  const menuRows = items.filter((i) => menuUidList.includes(i.uid))
  const menuAllSeen = menuRows.length > 0 && menuRows.every((i) => i.seen)
  const menuAllFlagged = menuRows.length > 0 && menuRows.every((i) => i.flagged)
  const menuSender = menuUidList.length === 1 && menuItem ? normaliseSender(menuItem.from[0]?.address) : ''
  const menuAllPinned = menuRows.length > 0 && menuRows.every((i) => !!i.pinned)
  // Evani.Mail: the Categorize and Snooze menus' items (a row's menu and the ▾ buttons share them).
  const catItems = (uids: number[]) => {
    const on = items.filter((i) => uids.includes(i.uid))
    return (
      <>
        {(categories[account.id] ?? []).map((c) => {
          const has = on.length > 0 && on.every((i) => i.cats?.includes(c.id))
          return (
            <button key={c.id} role="menuitemcheckbox" aria-checked={has} className="mail-menu-cat" data-test="mail-cat-item" data-cat={c.id} onClick={() => void categorize(uids, c.id, !has)}>
              <span className={`mail-cat-dot cat-${c.color}`} aria-hidden="true" />
              <span className="ellipsis">{c.name}</span>
              {has && <span className="mail-menu-key">✓</span>}
            </button>
          )
        })}
        <div className="context-menu-sep" />
        <button role="menuitem" data-test="mail-cats-clear" onClick={() => void categorize(uids, null, false)}>
          Clear categories
        </button>
        <button
          role="menuitem"
          data-test="mail-cats-manage"
          onClick={() => {
            setMsgMenu(null)
            setActMenu(null)
            setCatsModal(account.id)
          }}
        >
          Manage categories…
        </button>
      </>
    )
  }
  const snoozeItems = (uids: number[]) => {
    const snoozedNow = items.filter((i) => uids.includes(i.uid)).some((i) => !!i.snoozedUntil)
    return (
      <>
        {snoozeChoices(Date.now()).map((c) => (
          <button key={c.id} role="menuitem" data-test="mail-snooze-choice" data-choice={c.id} onClick={() => void snooze(uids, c.at)}>
            {c.label}
            <span className="mail-menu-key">{new Date(c.at).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}</span>
          </button>
        ))}
        {snoozedNow && (
          <>
            <div className="context-menu-sep" />
            <button role="menuitem" data-test="mail-unsnooze" onClick={() => void snooze(uids, 0)}>
              Unsnooze (show it now)
            </button>
          </>
        )}
      </>
    )
  }

  // ---- Evani.Mail: the rows as shown ----
  // Conversations folded (each under its newest email), then pinned ones on top (latest pin first).
  const cats = categories[account.id]
  const folded: FoldedRow<MailListItem>[] = layout.conversations
    ? foldConversations(items, (i) => String(i.uid), (i) => convs[String(i.uid)], expanded)
    : items.map((i) => ({ item: i, conv: '', size: 1, depth: 0 as const, head: true, members: [i] }))
  const blocks: FoldedRow<MailListItem>[][] = []
  for (const r of folded) {
    if (r.head || !blocks.length) blocks.push([r])
    else blocks[blocks.length - 1].push(r)
  }
  const rows = pinnedFirst(blocks, (b) => Math.max(0, ...b[0].members.map((m) => m.pinned ?? 0)) || undefined).flat()
  // A closed conversation's row stands for all of its emails (ticking, Shift-runs, actions).
  const rowMembers = (r: FoldedRow<MailListItem>): MailListItem[] => (r.head && r.size > 1 && !expanded.has(r.conv) ? r.members : [r.item])
  shownOrder.current = rows.flatMap((r) => rowMembers(r).map((m) => m.uid))
  const toggleConv = (conv: string) =>
    setExpanded((s) => {
      const n = new Set(s)
      if (n.has(conv)) n.delete(conv)
      else n.add(conv)
      return n
    })
  const openActMenu = (kind: 'cats' | 'snooze', uids: number[], el: HTMLElement) => {
    const r = el.getBoundingClientRect()
    setActMenu({ kind, uids, x: Math.max(8, Math.min(r.left, window.innerWidth - 260)), y: Math.min(r.bottom + 2, window.innerHeight - 260) })
  }
  const filterLine = filterSummary({ ...filter, words: query || undefined })
  const usable = accounts.filter((a) => !a.retired && a.status !== 'needs-sign-in')
  const openItem = message ? items.find((i) => i.uid === message.uid) : undefined
  const paneStyle = { '--mail-folders-w': `${layout.foldersWidth}px`, '--mail-list-w': `${layout.listWidth}px`, '--mail-list-h': `${layout.listHeight}px` } as CSSProperties

  return (
    <div
      className={`mail-panel pane-${layout.readingPane} density-${layout.density}${layout.foldersOpen ? '' : ' folders-closed'}${selected !== null || compose ? ' reading' : ''}`}
      style={paneStyle}
      data-test="mail-panel"
      data-pane={layout.readingPane}
      data-density={layout.density}
    >
      <aside className="mail-side" hidden={!layout.foldersOpen} data-test="mail-side">
        <div className="mail-side-scroll">
          {/* Evani.Mail: every account's Inbox in one list (with two or more accounts). */}
          {usable.length > 1 && (
            <div
              className={`mail-folder mail-unified${multi?.kind === 'unified' ? ' selected' : ''}`}
              role="button"
              tabIndex={0}
              title="Every account’s Inbox in one list, newest first"
              data-test="mail-unified"
              onClick={() => {
                setArchive(null)
                closeMessage()
                setMulti({ kind: 'unified' })
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  setArchive(null)
                  closeMessage()
                  setMulti({ kind: 'unified' })
                }
              }}
            >
              <span className="mail-folder-icon" aria-hidden="true">
                📥
              </span>
              <span className="ellipsis">All inboxes</span>
            </div>
          )}
          {accounts.map((a) => (
            <div key={a.id} className="mail-account-block" data-test="mail-account">
              <div className={`mail-account${a.id === account.id && multi?.kind !== 'unified' ? ' selected' : ''}`} onClick={() => pickAccount(a.id)} title={a.name ? `${a.name}\n${a.address}` : a.address}>
                <span className="mail-avatar" aria-hidden="true">
                  {(a.name || a.address).slice(0, 1).toUpperCase()}
                </span>
                <span className="mail-account-text">
                  {/* Wraps (up to two lines each) rather than cutting off in a narrow Evani.Mail tab. */}
                  <span className="mail-account-line mail-account-name" data-test="mail-account-name">
                    <Breakable text={a.name || a.address} />
                  </span>
                  {a.name && <span className="mail-account-line muted small"><Breakable text={a.address} /></span>}
                  {a.status === 'needs-sign-in' && !a.retired ? (
                    <span className="mail-needs-signin" data-test="mail-needs-signin">
                      Needs sign-in
                    </span>
                  ) : (
                    (() => {
                      const b = accountBadge(a)
                      return (
                        <span className={`mail-account-badge ${b.tone}`} title={b.detail} data-test="mail-account-badge" data-tone={b.tone}>
                          {b.label}
                        </span>
                      )
                    })()
                  )}
                </span>
                {a.problem && a.status !== 'needs-sign-in' && !a.retired && (
                  <span className="mail-problem-dot" title={a.problem}>
                    !
                  </span>
                )}
                <button
                  className="icon-button small mail-account-menu"
                  title="Account settings"
                  aria-label={`Settings for ${a.address}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    setModal({ kind: 'account', accountId: a.id })
                  }}
                >
                  ⋯
                </button>
              </div>
              {a.id === account.id && !accountWaiting && (
                <div className="mail-folders">
                  {!accountFolders && <div className="muted small mail-folder-loading">Loading folders…</div>}
                  {shownFolders.map((f) => {
                    const actions = folderActions(f)
                    return (
                      <div
                        key={f.path}
                        className={`mail-folder${f.path === folder && archive === null && multi === null ? ' selected' : ''}${folderMenu?.path === f.path ? ' menu-open' : ''}`}
                        style={{ paddingLeft: 10 + Math.min(f.depth, 4) * 12 }}
                        onClick={() => pickFolder(a.id, f.path)}
                        onContextMenu={(e) => {
                          e.preventDefault()
                          openFolderMenu(f, e.currentTarget, e)
                        }}
                        onKeyDown={(e) => {
                          if (e.target !== e.currentTarget) return
                          if (isMenuKey(e)) {
                            e.preventDefault()
                            openFolderMenu(f, e.currentTarget, null)
                          } else if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            pickFolder(a.id, f.path)
                          }
                        }}
                        tabIndex={0}
                        role="button"
                        aria-haspopup="menu"
                        title={a.cloudflare ? f.name : f.path}
                        data-test="mail-folder"
                        data-path={f.path}
                      >
                        <span className="mail-folder-icon" aria-hidden="true">
                          {(f.special && FOLDER_ICON[f.special]) || '📁'}
                        </span>
                        <span className="ellipsis">{f.name}</span>
                        {!!f.unread && <span className="mail-count">{f.unread}</span>}
                        {actions.length > 0 && (
                          <button
                            className="icon-button small mail-folder-menu"
                            title={`More for ${f.name}`}
                            aria-label={`More for ${f.name}`}
                            aria-haspopup="menu"
                            data-test="mail-folder-menu"
                            onMouseDown={(e) => e.stopPropagation()}
                            onClick={(e) => {
                              e.stopPropagation()
                              if (folderMenu?.path === f.path) return setFolderMenu(null)
                              const r = e.currentTarget.getBoundingClientRect()
                              setFolderMenu({ path: f.path, x: Math.min(r.left, window.innerWidth - 220), y: Math.min(r.bottom + 2, window.innerHeight - 180) })
                            }}
                          >
                            ⋯
                          </button>
                        )}
                      </div>
                    )
                  })}
                  {a.id === account?.id && queue.some((q) => !q.undo) && (
                    <button className="mail-folder mail-scheduled" data-test="mail-scheduled" title="Emails waiting for the time you picked (Send later)" onClick={() => setQueueOpen(true)}>
                      <span className="mail-folder-icon" aria-hidden="true">
                        🕓
                      </span>
                      <span className="ellipsis">Scheduled</span>
                      <span className="mail-folder-count">{queue.filter((q) => !q.undo).length}</span>
                    </button>
                  )}
                  {accountFolders && (
                    <button
                      className="text-button small mail-new-folder"
                      data-test="mail-new-folder"
                      title={a.cloudflare ? `Make a folder in the ${a.address} inbox` : `Make a folder on the mail server for ${a.address}`}
                      onClick={() => newFolder()}
                    >
                      + New folder
                    </button>
                  )}
                  {/* Import old mail: the "Archive (imported)" tree and the import link */}
                  <MailArchiveSide
                    projectId={pid}
                    account={a}
                    selected={archive}
                    onPick={(f) => {
                      closeMessage()
                      setArchive(f)
                    }}
                  />
                </div>
              )}
            </div>
          ))}
        </div>
        <div className="mail-side-foot">
          <button className="text-button" data-test="mail-add" onClick={() => setModal({ kind: 'add' })}>
            + Add account
          </button>
          <button
            className="text-button"
            title="Emails flagged as really important, with why"
            data-test="mail-important-open"
            onClick={() => {
              void loadAssist()
              setModal({ kind: 'important' })
            }}
          >
            Important{importantNew.length ? ` (${importantNew.length})` : ''}
          </button>
          <button className="text-button" title="Forwarding for your own domain on Cloudflare" onClick={() => setModal({ kind: 'domains' })}>
            Domains
          </button>
        </div>
      </aside>
      {layout.foldersOpen && (
        <MailSplit
          dir="col"
          value={layout.foldersWidth}
          min={LAYOUT_LIMITS.foldersWidth[0]}
          max={LAYOUT_LIMITS.foldersWidth[1]}
          onChange={(v) => setLayout({ foldersWidth: v })}
          label="Folder pane width"
          test="mail-split-folders"
        />
      )}

      {/* Added by an agent (or its password is missing): finish it here, as on its card. */}
      {/* Gmail / Microsoft from before domain-only: kept as it was, no syncing. Remove asks first (Account settings). */}
      {accountRetired && (
        <section className="mail-setup-pane" data-test="mail-retired-pane">
          <div className="mail-empty-card">
            <h2>
              <Breakable text={account.address} />
            </h2>
            <p className="mail-retired-line">{RETIRED_LINE}</p>
            <p className="muted small">{RETIRED_DETAIL}</p>
            {note && <p className="small" data-test="mail-note">{note}</p>}
            <div className="row">
              <button className="danger" data-test="mail-retired-remove" onClick={() => setModal({ kind: 'account', accountId: account.id })}>
                Remove…
              </button>
              <button
                data-test="mail-retired-keep"
                onClick={() => {
                  const next = accounts.find((a) => !a.retired)
                  if (next) pickAccount(next.id)
                  setNote(`${account.address} is kept as it was. It won’t sync; you can remove it any time from its ⋯ settings.`)
                }}
              >
                Keep for now
              </button>
            </div>
          </div>
        </section>
      )}
      {accountNeedsSignIn && account.cloudflare && (
        <section className="mail-setup-pane" data-test="mail-setup-pane">
          <div className="mail-empty-card">
            <InboxReconnect
              projectId={pid}
              account={account}
              onDone={(msg) => {
                setNote(msg)
                void loadAccounts()
              }}
            />
          </div>
        </section>
      )}
      {accountNeedsSignIn && !account.cloudflare && (
        <section className="mail-setup-pane" data-test="mail-setup-pane">
          <div className="mail-empty-card">
            <h2>Finish setting up <Breakable text={account.address} /></h2>
            <p className="muted small">
              {account.setup ? `${account.setup.agentId === 'orchestrator' ? 'Your orchestrator' : 'A worker'} added it. ` : 'Its saved sign-in is missing (your mail and settings are still here). '}
              {account.signIn === 'password'
                ? `Enter its ${secretWord(account.provider)} to connect it. ${account.provider === 'other' ? '' : (providerPreset(account.provider)?.note ?? '')}`
                : `Sign in with ${account.signIn === 'microsoft' ? 'Microsoft' : 'Google'} in your web browser to connect it.`}
            </p>
            <MailSetupEntry
              key={account.id}
              projectId={pid}
              setup={{ kind: 'account', id: account.id, label: account.address, signIn: account.signIn, provider: providerPreset(account.provider)?.label ?? account.provider }}
              onDone={(msg) => {
                setNote(msg)
                void loadAccounts()
              }}
            />
            <div className="row">
              <button className="text-button" onClick={() => setModal({ kind: 'account', accountId: account.id })}>
                Account settings…
              </button>
            </div>
          </div>
        </section>
      )}

      <div className={`mail-main${selected !== null || compose ? ' reading' : ''}`} hidden={accountWaiting || archive !== null || multi !== null} data-test="mail-main">
      <section className="mail-list-pane" hidden={accountWaiting || archive !== null /* Import old mail */}>
        <div className="mail-toolbar">
          <button
            className="icon-button mail-folders-toggle"
            title={layout.foldersOpen ? 'Hide the folder pane' : 'Show the folder pane'}
            aria-label={layout.foldersOpen ? 'Hide the folder pane' : 'Show the folder pane'}
            aria-pressed={layout.foldersOpen}
            data-test="mail-folders-toggle"
            onClick={() => setLayout({ foldersOpen: !layout.foldersOpen })}
          >
            ☰
          </button>
          <form
            className="mail-search"
            onSubmit={(e) => {
              e.preventDefault()
              applySearch(search.trim(), filter)
            }}
          >
            <Dictate>
              <input
                ref={searchBox}
                value={search}
                placeholder={`Search ${folderName}`}
                aria-label="Search mail"
                data-test="mail-search"
                onChange={(e) => {
                  setSearch(e.target.value)
                  if (!e.target.value && query) setQuery('')
                }}
              />
            </Dictate>
            <button
              type="button"
              className={`mail-act mail-filter-btn${hasFilters(filter) ? ' on' : ''}`}
              title="Search filters: From, To, Subject, attachments, unread, dates, every folder"
              aria-expanded={filterOpen}
              data-test="mail-filter-open"
              onClick={() => {
                setDraftFilter({ ...filter, words: undefined })
                setFilterOpen((o) => !o)
              }}
            >
              Filters{hasFilters(filter) ? ' •' : ''}
            </button>
          </form>
          {!canSendFrom(account) ? (
            // A Cloudflare inbox whose domain can't send yet: no Compose (a greyed one still looked
            // usable), just why, on its own line under the search box.
            <span className="muted small mail-inbox-readonly" data-test="mail-inbox-readonly">
              {INBOX_NO_SEND}
            </span>
          ) : (
            <button className="primary" data-test="mail-compose" title={account.sendNote ?? 'Write a new email (Ctrl+N)'} onClick={() => startCompose('new')}>
              New email
            </button>
          )}
          <button
            className="mail-act mail-view-btn"
            aria-haspopup="menu"
            title="Reading pane, density, conversations and keyboard shortcuts"
            data-test="mail-view"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              if (viewMenu) return setViewMenu(null)
              const r = e.currentTarget.getBoundingClientRect()
              setViewMenu({ x: Math.max(8, Math.min(r.left, window.innerWidth - 250)), y: Math.min(r.bottom + 2, window.innerHeight - 340) })
            }}
          >
            View ▾
          </button>
        </div>
        {filterOpen && (
          // Evani.Mail's search filters: what to look for, and where (this folder or every folder).
          <form
            className="mail-filter"
            data-test="mail-filter"
            onSubmit={(e) => {
              e.preventDefault()
              setFilterOpen(false)
              applySearch(search.trim(), cleanFilter(draftFilter))
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation()
                setFilterOpen(false)
              }
            }}
          >
            {(['from', 'to', 'subject'] as const).map((k) => (
              <label key={k} className="mail-filter-field">
                <span>{k === 'from' ? 'From' : k === 'to' ? 'To' : 'Subject'}</span>
                <Dictate>
                  <input value={draftFilter[k] ?? ''} onChange={(e) => setDraftFilter((f) => ({ ...f, [k]: e.target.value }))} data-test={`mail-filter-${k}`} />
                </Dictate>
              </label>
            ))}
            <label className="mail-filter-field">
              <span>Date</span>
              <select value={draftFilter.date ?? ''} onChange={(e) => setDraftFilter((f) => ({ ...f, date: e.target.value as MailDateRange }))} data-test="mail-filter-date">
                <option value="">Any time</option>
                {Object.entries(DATE_RANGE_LABELS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            <label className="mail-filter-field">
              <span>Look in</span>
              <select value={draftFilter.scope ?? 'folder'} onChange={(e) => setDraftFilter((f) => ({ ...f, scope: e.target.value === 'all' ? 'all' : undefined }))} data-test="mail-filter-scope">
                <option value="folder">{folderName}</option>
                <option value="all">All folders</option>
              </select>
            </label>
            <div className="mail-filter-checks">
              {(
                [
                  ['hasAttachment', 'Has attachments'],
                  ['unread', 'Unread'],
                  ['flagged', 'Flagged']
                ] as const
              ).map(([k, label]) => (
                <label key={k}>
                  <input type="checkbox" checked={draftFilter[k] === true} onChange={(e) => setDraftFilter((f) => ({ ...f, [k]: e.target.checked || undefined }))} data-test={`mail-filter-${k}`} />
                  {label}
                </label>
              ))}
            </div>
            <div className="mail-filter-actions">
              <button type="button" className="text-button" data-test="mail-filter-clear" onClick={() => setDraftFilter({})}>
                Clear
              </button>
              <button type="button" onClick={() => setFilterOpen(false)}>
                Cancel
              </button>
              <button type="submit" className="primary" data-test="mail-filter-apply">
                Search
              </button>
            </div>
          </form>
        )}
        <div className={`mail-list-head${ticked ? ' selecting' : ''}`} data-test={ticked ? 'mail-selbar' : undefined}>
          <input
            type="checkbox"
            className="mail-check"
            aria-label={allTicked ? 'Untick all' : 'Tick every email listed'}
            title={allTicked ? 'Untick all (Esc)' : 'Tick every email listed (Ctrl+A)'}
            disabled={!items.length}
            checked={allTicked}
            ref={(el) => {
              if (el) el.indeterminate = ticked > 0 && !allTicked
            }}
            onChange={() => setChecked(allTicked ? new Set() : new Set(items.map((i) => i.uid)))}
            data-test="mail-check-all"
          />
          {ticked ? (
            // Ticked emails: what to do with them all at once.
            <>
              <strong className="ellipsis" data-test="mail-selected">
                {ticked} selected
              </strong>
              <span className="spacer" />
              {canArchive && (
                <button className="mail-act" title="Archive them (E)" data-test="mail-sel-archive" onClick={() => archiveMail(targetUids())}>
                  Archive
                </button>
              )}
              <button className={`mail-act${inTrash ? ' danger' : ''}`} title={inTrash ? 'Delete them for good (asks first)' : 'Move them to Trash (Delete)'} data-test="mail-sel-delete" onClick={() => deleteMail(targetUids())}>
                {inTrash ? 'Delete forever' : 'Delete'}
              </button>
              <select className="mail-move" value="" aria-label="Move the ticked emails to a folder" title="Move them to another folder" data-test="mail-sel-move" onChange={(e) => moveMail(targetUids(), e.target.value)}>
                <option value="">Move to…</option>
                {moveOptions}
              </select>
              {/* Evani.Mail: the rest of what Outlook's bar offers for several emails at once. */}
              <button className="mail-act" title="Mark them read (Ctrl+Q)" data-test="mail-sel-read" onClick={() => void setSeenFromMenu(targetUids(), true)}>
                Read
              </button>
              <button className="mail-act" title="Mark them unread (Ctrl+U)" data-test="mail-sel-unread" onClick={() => void setSeenFromMenu(targetUids(), false)}>
                Unread
              </button>
              <button
                className="mail-act"
                title="Flag them, or take the flag off (Insert)"
                data-test="mail-sel-flag"
                onClick={() => {
                  const u = targetUids()
                  void setFlaggedFromMenu(u, !items.filter((i) => u.includes(i.uid)).every((i) => i.flagged))
                }}
              >
                Flag
              </button>
              <button className="mail-act" aria-haspopup="menu" title="Colour categories" data-test="mail-sel-cats" onMouseDown={(e) => e.stopPropagation()} onClick={(e) => openActMenu('cats', targetUids(), e.currentTarget)}>
                Categorize ▾
              </button>
              <button className="mail-act" aria-haspopup="menu" title="Hide them until later" data-test="mail-sel-snooze" onMouseDown={(e) => e.stopPropagation()} onClick={(e) => openActMenu('snooze', targetUids(), e.currentTarget)}>
                Snooze ▾
              </button>
              <button className="text-button" title="Untick all (Esc)" onClick={() => setChecked(new Set())}>
                Clear
              </button>
            </>
          ) : (
            <>
              {focusOn && focusInfo ? (
                // Focus / Other: the Inbox in two halves, like Outlook's Focused Inbox.
                <div className="mail-focus-toggle" role="tablist" aria-label="Focus or Other" data-test="mail-focus-toggle">
                  {(['focus', 'other'] as const).map((b) => {
                    const unread = b === 'other' ? focusInfo.otherUnread : focusInfo.focusUnread
                    return (
                      <button
                        key={b}
                        role="tab"
                        aria-selected={focusBox === b}
                        className={focusBox === b ? 'on' : undefined}
                        title={b === 'focus' ? 'Mail from people and things you need to see' : `Newsletters, offers and automatic mail${focusInfo.sorting ? ` (still sorting ${focusInfo.sorting} older)` : ''}`}
                        onClick={() => pickFocusBox(b)}
                        data-test={`mail-focus-${b}`}
                      >
                        {b === 'focus' ? 'Focus' : 'Other'}
                        {unread > 0 && (b === 'other' || focusBox !== 'focus') && (
                          <span className="mail-focus-count" aria-label={`${unread} unread`} data-test={`mail-focus-${b}-unread`}>
                            {unread}
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
              ) : (
                <strong className="ellipsis" title={filterLine || folderName} data-test="mail-list-title">
                  {filterLine ? `Search: ${filterLine}` : folderName}
                </strong>
              )}
              <span className="muted small" data-test="mail-count">
                {listLoading && !items.length ? '' : filterLine ? `${total} found` : `${total} ${total === 1 ? 'email' : 'emails'}`}
              </span>
              {filterLine && (
                <button
                  className="text-button small"
                  title="Clear the search and its filters"
                  data-test="mail-search-clear"
                  onClick={() => {
                    setSearch('')
                    applySearch('', {})
                  }}
                >
                  Clear
                </button>
              )}
              {(snoozedCount > 0 || showSnoozed) && (
                <button
                  className="text-button small"
                  title={showSnoozed ? 'Hide the snoozed emails again' : 'Show the emails snoozed until later'}
                  data-test="mail-show-snoozed"
                  onClick={() => setShowSnoozed((s) => !s)}
                >
                  {showSnoozed ? 'Hide snoozed' : `${snoozedCount} snoozed`}
                </button>
              )}
              <span className="spacer" />
              {!account.cloudflare && (
                <button className="text-button" title="Your rules for this account’s Inbox" data-test="mail-rules" onClick={() => setModal({ kind: 'rules', accountId: account.id })}>
                  Rules
                </button>
              )}
              <button className="text-button" title="Check for new mail (and run your rules on it)" disabled={listLoading && !listQuiet} data-test="mail-refresh" onClick={() => void refresh()}>
                Refresh
              </button>
            </>
          )}
        </div>
        {(() => {
          // When the list was last level with the mailbox ("Updated 2 min ago"), or that it couldn't be updated.
          const text = accountWaiting ? '' : syncLine({ at: sync.at, problem: sync.problem, errorShown: !!listError, waiting: outboxInfo.waiting, failed: outboxInfo.failed, now: Date.now() })
          if (!text) return null
          return (
            <div className={`mail-sync-line ellipsis${sync.problem ? ' problem' : ''}`} data-test="mail-sync-line" title={`${text}${sync.at ? ` (${new Date(sync.at).toLocaleString()})` : ''}`}>
              {text}
            </div>
          )
        })()}
        {account.cloudflare && account.needsReconnect && !accountWaiting && (
          <InboxReconnect
            projectId={pid}
            account={account}
            onDone={(msg) => {
              setNote(msg)
              void loadAccounts()
              void loadFolders(account.id)
              void loadList(0)
            }}
          />
        )}
        {account.problem && !listError && !(account.cloudflare && account.needsReconnect) && <div className="error-line">{account.problem}</div>}
        {listError && !(account.cloudflare && account.needsReconnect) && (
          <div className="error-line">
            {listError}{' '}
            {!account.cloudflare && (
              <button className="text-button" onClick={() => setModal({ kind: 'account', accountId: account.id })}>
                Sign in again
              </button>
            )}
          </div>
        )}
        {note && (
          <div className="mail-note" data-test="mail-note">
            <span>{note}</span>
            <button className="icon-button small" title="Hide" onClick={() => setNote('')}>
              ×
            </button>
          </div>
        )}
        <div className="mail-list" ref={listBox} onScroll={onScroll} data-test="mail-list">
          {rows.map((r) => {
            const m = r.item
            // A closed conversation's row: what its emails have between them (unread, flags, files, categories).
            const all = rowMembers(r)
            const isConv = r.head && r.size > 1
            const open = isConv && expanded.has(r.conv)
            const unread = all.some((x) => !x.seen)
            const flagged = all.some((x) => x.flagged)
            const files = all.some((x) => x.hasAttachments)
            const rowCats = [...new Set(all.flatMap((x) => x.cats ?? []))]
            const pinned = all.some((x) => !!x.pinned)
            const isTicked = all.every((x) => checked.has(x.uid))
            const isSel = all.some((x) => x.uid === selected)
            const who =
              folderInfo?.special === 'sent'
                ? `To: ${m.to.map(displayName).join(', ')}`
                : isConv
                  ? [...new Set(all.map((x) => displayName(x.from[0])).filter(Boolean))].slice(0, 3).join(', ') || '(unknown)'
                  : m.from.map(displayName).join(', ') || '(unknown)'
            const tags = (
              <>
                {m.scam && m.scam.level !== 'safe' && (
                  <span
                    className={`mail-scam-dot ${m.scam.level === 'likely scam' ? 'scam' : 'caution'}`}
                    title={`${m.scam.level === 'likely scam' ? 'Looks like a scam' : 'Be careful'}: ${m.scam.reasons[0] ?? ''}`}
                    aria-label={m.scam.level === 'likely scam' ? 'Looks like a scam' : 'Be careful with this email'}
                    data-test="mail-scam-dot"
                  >
                    {m.scam.level === 'likely scam' ? 'Scam?' : 'Careful'}
                  </span>
                )}
                {m.focus?.box === 'other' && (
                  <span className="mail-other-tag" title={`In Other: ${m.focus.reason}`} data-test="mail-other-tag">
                    Other
                  </span>
                )}
                {pinned && (
                  <span className="mail-pin-mark" title="Pinned to the top" aria-label="Pinned to the top" data-test="mail-pinned">
                    📌
                  </span>
                )}
                {flagged && (
                  <span className="mail-flag" title="Flagged" aria-label="Flagged" data-test="mail-flag">
                    ⚑
                  </span>
                )}
                {files && (
                  <span className="mail-clip" title="Has attachments" aria-label="Has attachments">
                    📎
                  </span>
                )}
              </>
            )
            return (
              <div
                key={m.uid}
                className={`mail-row${unread ? ' unread' : ''}${isSel ? ' selected' : ''}${isTicked ? ' ticked' : ''}${msgMenu?.uid === m.uid ? ' menu-open' : ''}${m.pending ? (m.pending.state === 'failed' ? ' not-done' : ' pending') : ''}${r.depth ? ' in-conv' : ''}${isConv ? ' conv' : ''}`}
                onMouseDown={(e) => {
                  if (e.shiftKey) e.preventDefault() // no text selection on Shift-click
                }}
                onClick={(e) => {
                  // Ctrl-click ticks one more, Shift-click a run; a plain click opens it (a conversation: its newest email).
                  if (e.shiftKey || e.ctrlKey || e.metaKey) tick(m.uid, e.shiftKey, all.map((x) => x.uid).filter((u) => u !== m.uid))
                  else void openMessage(m.uid)
                }}
                onContextMenu={(e) => {
                  e.preventDefault()
                  // A closed conversation's menu acts on all of its emails.
                  if (isConv && !open && !all.every((x) => checked.has(x.uid))) setChecked(new Set(all.map((x) => x.uid)))
                  openRowMenu(m.uid, e.currentTarget, e)
                }}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return
                  if (isMenuKey(e)) {
                    e.preventDefault()
                    openRowMenu(m.uid, e.currentTarget, null)
                  } else if (e.key === 'Enter') {
                    e.preventDefault()
                    void openMessage(m.uid)
                  } else if (isConv && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
                    e.preventDefault()
                    if ((e.key === 'ArrowRight') !== open) toggleConv(r.conv)
                  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault()
                    const next = (e.key === 'ArrowDown' ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling) as HTMLElement | null
                    if (next?.classList.contains('mail-row')) next.focus()
                  }
                }}
                tabIndex={0}
                aria-haspopup="menu"
                aria-expanded={isConv ? open : undefined}
                data-test="mail-row"
                data-uid={m.uid}
                data-conv-size={isConv ? r.size : undefined}
              >
                <input
                  type="checkbox"
                  className="mail-check"
                  checked={isTicked}
                  aria-label={`Tick ${m.subject || 'this email'}${isConv && !open ? ` (${r.size} emails)` : ''}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    tick(m.uid, e.shiftKey, all.map((x) => x.uid).filter((u) => u !== m.uid))
                  }}
                  onChange={() => {}}
                  data-test="mail-row-check"
                />
                {layout.density === 'full' && (
                  <span className="mail-avatar mail-row-avatar" aria-hidden="true">
                    {(displayName(m.from[0]) || '?').slice(0, 1).toUpperCase()}
                  </span>
                )}
                {isConv ? (
                  <button
                    type="button"
                    className={`mail-conv-toggle${open ? ' open' : ''}`}
                    title={open ? 'Close the conversation' : `Show all ${r.size} emails of this conversation`}
                    aria-label={open ? 'Close the conversation' : `Show all ${r.size} emails`}
                    data-test="mail-conv-toggle"
                    onClick={(e) => {
                      e.stopPropagation()
                      toggleConv(r.conv)
                    }}
                  >
                    ›
                  </button>
                ) : (
                  layout.conversations && <span className="mail-conv-space" aria-hidden="true" />
                )}
                <div className="mail-row-main">
                  <div className="mail-row-top">
                    <span className="mail-from ellipsis" title={who}>
                      {who}
                    </span>
                    {isConv && (
                      <span className="mail-conv-count" title={`${r.size} emails in this conversation`} data-test="mail-conv-count">
                        {r.size}
                      </span>
                    )}
                    {layout.density === 'compact' && (
                      <span className="mail-subject mail-subject-inline ellipsis" title={m.subject}>
                        {m.subject || '(no subject)'}
                      </span>
                    )}
                    {layout.density === 'compact' && <CategoryChips ids={rowCats} categories={cats} max={1} />}
                    {tags}
                    <span className="mail-date">{dateText(m.date)}</span>
                  </div>
                  {layout.density !== 'compact' && (
                    <div className="mail-subject-line">
                      <span className="mail-subject ellipsis" title={m.subject}>
                        {m.subject || '(no subject)'}
                      </span>
                      {layout.density === 'medium' && <CategoryChips ids={rowCats} categories={cats} max={2} />}
                    </div>
                  )}
                  {layout.density === 'full' && (
                    <div className="mail-row-meta">
                      <span className="muted small ellipsis">{folderInfo?.special === 'sent' ? `From ${displayName(m.from[0])}` : `To ${m.to.map(displayName).join(', ') || '(nobody)'}`}</span>
                      <CategoryChips ids={rowCats} categories={cats} max={4} />
                    </div>
                  )}
                  {m.snoozedUntil && (
                    <div className="mail-snoozed-line muted small" data-test="mail-snoozed">
                      Snoozed until {snoozeLabel(m.snoozedUntil, Date.now())}
                    </div>
                  )}
                  {m.pending && (
                    // Something you did to it that hasn't reached the mailbox yet, or that the mailbox refused.
                    <div className={`mail-pending${m.pending.state === 'failed' ? ' failed' : ''}`} data-test="mail-pending" data-state={m.pending.state}>
                      <span className="mail-pending-label ellipsis" title={m.pending.state === 'failed' ? m.pending.why || 'The mailbox didn’t do it.' : PENDING_TITLE}>
                        {pendingLabel(m.pending.kind, m.pending.state)}
                      </span>
                      {m.pending.state === 'failed' && (
                        <>
                          <button
                            className="text-button"
                            title="Try it again now"
                            data-test="mail-pending-retry"
                            onClick={(e) => {
                              e.stopPropagation()
                              void retryPending(m)
                            }}
                          >
                            Try again
                          </button>
                          <button
                            className="text-button"
                            title="Don’t do it: the email stays as it is"
                            data-test="mail-pending-leave"
                            onClick={(e) => {
                              e.stopPropagation()
                              void leavePending(m)
                            }}
                          >
                            Leave it
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )
          })}
          {listLoading && !listQuiet && <div className="muted small mail-list-more">{items.length ? 'Loading the next 50…' : 'Loading…'}</div>}
          {(!listLoading || listQuiet) && hasMore && (
            <button className="text-button mail-list-more" onClick={() => void loadList(nextOffset)}>
              Load the next 50
            </button>
          )}
          {(!listLoading || listQuiet) && !items.length && !listError && <p className="muted padded">{query ? 'Nothing matches that search.' : 'No email in this folder.'}</p>}
        </div>
      </section>
      {layout.readingPane !== 'off' && (
        <MailSplit
          dir={layout.readingPane === 'bottom' ? 'row' : 'col'}
          value={layout.readingPane === 'bottom' ? layout.listHeight : layout.listWidth}
          min={layout.readingPane === 'bottom' ? LAYOUT_LIMITS.listHeight[0] : LAYOUT_LIMITS.listWidth[0]}
          max={layout.readingPane === 'bottom' ? LAYOUT_LIMITS.listHeight[1] : LAYOUT_LIMITS.listWidth[1]}
          onChange={(v) => setLayout(layout.readingPane === 'bottom' ? { listHeight: v } : { listWidth: v })}
          label={layout.readingPane === 'bottom' ? 'Message list height' : 'Message list width'}
          test="mail-split-list"
        />
      )}

      <section className="mail-read-pane" hidden={accountWaiting || archive !== null /* Import old mail */}>
        {error && <div className="error-line">{error}</div>}
        {steppedPast && selected !== null && !compose && (
          <div className="mail-note" data-test="mail-gone-next">
            <span>{MAIL_GONE_NEXT}</span>
            <button className="icon-button small" title="Hide" onClick={() => setSteppedPast(false)}>
              ×
            </button>
          </div>
        )}
        {compose ? (
          <ComposeView
            key={compose.editorKey}
            account={account}
            projectId={pid}
            compose={compose}
            sending={sending}
            editor={rich}
            closing={closing}
            onChange={setCompose}
            onSend={(at) => void send(false, at)}
            onCancel={discard}
            onSave={(c, html) => void saveDraft(c, html)}
            onError={setError}
          />
        ) : selected === null ? (
          <div className="mail-read-empty muted">
            <span aria-hidden="true">✉</span>
            <p>Pick an email to read it.</p>
          </div>
        ) : msgError ? (
          <div className="padded mail-open-problem" data-test={msgError.gone ? 'mail-open-gone' : 'mail-open-failed'}>
            <div className="error-line">{msgError.gone ? msgError.text : `${MAIL_OPEN_FAILED} ${msgError.text}`}</div>
            <div className="mail-open-problem-actions">
              {!msgError.gone && (
                <button className="primary" disabled={msgLoading} onClick={() => void openMessage(selected, msgError.withImages, msgError.hops)} data-test="mail-open-retry">
                  Try again
                </button>
              )}
              <button onClick={closeMessage}>Back</button>
            </div>
          </div>
        ) : !message ? (
          <p className="muted padded">Opening…</p>
        ) : (
          <div className="mail-message" data-test="mail-message">
            <div className="mail-actions">
              <button className="icon-button mail-back" title="Back to the list" onClick={closeMessage}>
                ←
              </button>
              {!canSendFrom(account) ? (
                <span className="muted small" data-test="mail-inbox-noreply">
                  {INBOX_NO_SEND}
                </span>
              ) : (
                <>
                  {folderInfo?.special === 'drafts' && (
                    <button className="primary" onClick={() => void editDraft()} data-test="mail-edit-draft" title="Open this draft in the editor">
                      Edit draft
                    </button>
                  )}
                  <button onClick={() => startCompose('reply')} data-test="mail-reply">
                    Reply
                  </button>
                  <button onClick={() => startCompose('replyAll')}>Reply all</button>
                  <button onClick={() => startCompose('forward')}>Forward</button>
                </>
              )}
              {!isTess && (
              <button
                className="mail-attach-chat"
                title="Put this email in the orchestrator’s message box, marked as untrusted email"
                onClick={attachToChat}
                data-test="mail-attach-chat"
              >
                Attach to chat
              </button>
              )}
              <span className="spacer" />
              {focusOn && focusInfo && message.from[0]?.address && (
                <button
                  className={`mail-act mail-focus-btn${focusMenu ? ' open' : ''}`}
                  aria-haspopup="menu"
                  title="Choose where mail from this sender goes"
                  data-test="mail-focus-menu"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    if (focusMenu) return setFocusMenu(null)
                    const r = e.currentTarget.getBoundingClientRect()
                    setFocusMenu({ x: Math.max(8, Math.min(r.left, window.innerWidth - 300)), y: Math.min(r.bottom + 2, window.innerHeight - 220) })
                  }}
                >
                  {items.find((i) => i.uid === message.uid)?.focus?.box === 'other' ? 'In Other' : 'In Focus'} ▾
                </button>
              )}
              {!account.cloudflare && message.from[0]?.address && (
                <button className="mail-act" title="Clear out mail from this sender, now or from now on" data-test="mail-sweep" onClick={() => setSweepFor(message.from[0].address)}>
                  Sweep…
                </button>
              )}
              {canArchive && (
                <button className="mail-act" title="Archive (E)" data-test="mail-archive" onClick={() => archiveMail([message.uid])}>
                  Archive
                </button>
              )}
              <button
                className={`mail-act${inTrash ? ' danger' : ''}`}
                title={inTrash ? 'Delete it for good (asks first)' : 'Move it to Trash (Delete)'}
                data-test="mail-delete"
                onClick={() => deleteMail([message.uid])}
              >
                {inTrash ? 'Delete forever' : 'Delete'}
              </button>
              <select className="mail-move" value="" aria-label="Move to folder" title="Move to another folder" data-test="mail-move" onChange={(e) => moveTo(e.target.value)}>
                <option value="">Move to…</option>
                {moveOptions}
              </select>
              {/* Evani.Mail: flag, categories, Pin to top and Snooze for the open email. */}
              <button
                className={`mail-act${openItem?.flagged ? ' on' : ''}`}
                title={openItem?.flagged ? 'Take the flag off (Insert)' : 'Flag it (Insert)'}
                aria-pressed={!!openItem?.flagged}
                data-test="mail-flag-btn"
                onClick={() => void setFlaggedFromMenu([message.uid], !openItem?.flagged)}
              >
                {openItem?.flagged ? 'Flagged' : 'Flag'}
              </button>
              <button className="mail-act" aria-haspopup="menu" title="Colour categories" data-test="mail-cats-btn" onMouseDown={(e) => e.stopPropagation()} onClick={(e) => openActMenu('cats', [message.uid], e.currentTarget)}>
                Categorize ▾
              </button>
              <button
                className={`mail-act${openItem?.pinned ? ' on' : ''}`}
                title={openItem?.pinned ? 'Unpin it' : 'Keep it at the top of this folder'}
                aria-pressed={!!openItem?.pinned}
                data-test="mail-pin-btn"
                onClick={() => void pinTop([message.uid], !openItem?.pinned)}
              >
                {openItem?.pinned ? 'Unpin' : 'Pin'}
              </button>
              <button className="mail-act" aria-haspopup="menu" title="Hide it until later" data-test="mail-snooze-btn" onMouseDown={(e) => e.stopPropagation()} onClick={(e) => openActMenu('snooze', [message.uid], e.currentTarget)}>
                Snooze ▾
              </button>
              <button className="text-button" title="Mark as unread (Ctrl+U)" onClick={markUnread}>
                Mark unread
              </button>
            </div>
            <div className="mail-headers">
              <h2 className="mail-title">{message.subject || '(no subject)'}</h2>
              <div className="mail-meta">
                <span>
                  <strong>{message.from.map(displayName).join(', ') || '(unknown)'}</strong>{' '}
                  <span className="muted small">{message.from.map((a) => `<${a.address}>`).join(' ')}</span>
                </span>
                <span className="muted small mail-meta-date">{fullDate(message.date)}</span>
              </div>
              <div className="muted small ellipsis" title={formatAddressList([...message.to, ...message.cc])}>
                To {formatAddressList(message.to) || '(nobody)'}
                {message.cc.length > 0 && <> · Cc {formatAddressList(message.cc)}</>}
              </div>
              {openItem?.cats?.length ? <CategoryChips ids={openItem.cats} categories={cats} max={8} /> : null}
            </div>
            {message.scam && message.scam.level !== 'safe' && (
              <div className={`mail-scam-banner ${message.scam.level === 'likely scam' ? 'scam' : 'caution'}`} role="alert" data-test="mail-scam-banner" data-level={message.scam.level}>
                <strong>{message.scam.level === 'likely scam' ? 'This looks like a scam' : 'Be careful with this email'}</strong>
                <ul>
                  {message.scam.reasons.slice(0, 8).map((r, i) => (
                    <li key={i}>{r}</li>
                  ))}
                </ul>
              </div>
            )}
            {(message.trackersRemoved ?? 0) > 0 && (
              <div className="mail-images-note" data-test="mail-trackers-removed">
                <span>
                  {message.trackersRemoved === 1 ? '1 tracking picture blocked' : `${message.trackersRemoved} tracking pictures blocked`}. It could have told the sender you opened this.
                </span>
              </div>
            )}
            {message.blockedImages > 0 && !message.imagesLoaded && (
              <div className="mail-images-note" data-test="mail-images-blocked">
                <span>
                  {message.blockedImages === 1 ? '1 picture from the internet is' : `${message.blockedImages} pictures from the internet are`} blocked. They can tell the sender you
                  opened this.
                </span>
                <button disabled={msgLoading} onClick={() => void openMessage(message.uid, true)} data-test="mail-load-images">
                  {msgLoading ? 'Loading…' : 'Load images'}
                </button>
              </div>
            )}
            {account && <CalendarInviteCard projectId={pid} accountId={account.id} folder={message.folder} uid={message.uid} attachments={message.attachments} />}
            <iframe className="mail-frame" title="Email" sandbox="" srcDoc={message.html} referrerPolicy="no-referrer" data-test="mail-frame" />
            {message.attachments.length > 0 && (
              <div className="mail-attachments">
                {message.attachments.map((a) => {
                  const scan = scans[a.id]
                  const blocked = isBlocked(scan)
                  return (
                    <div key={a.id} className={`mail-file-box${blocked ? ' blocked' : ''}`} data-test="mail-attachment" data-scan={scan?.status ?? 'checking'}>
                      <span aria-hidden="true">📎</span>
                      <span className="ellipsis mail-file-name" title={a.name}>
                        {a.name}
                      </span>
                      <span className="muted small">{sizeText(a.size)}</span>
                      <span
                        className={`mail-scan-badge ${scan ? scan.status : 'checking'}`}
                        title={scan ? scan.detail : 'Checking this file for viruses…'}
                        data-test="mail-scan-badge"
                      >
                        {scan ? scan.label : 'Checking…'}
                      </span>
                      <button
                        className="mail-file"
                        disabled={blocked}
                        title={blocked ? 'Blocked: a virus was found in this file' : `Save ${a.name}`}
                        onClick={() => saveAttachment(a.id)}
                        data-test="mail-attachment-save"
                      >
                        Save
                      </button>
                      <button
                        className="mail-file"
                        disabled={blocked || !scan}
                        title={blocked ? 'Blocked: a virus was found in this file' : `Open ${a.name}`}
                        onClick={() => openAttachment(a.id)}
                        data-test="mail-attachment-open"
                      >
                        Open
                      </button>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </section>
      </div>
      {multi !== null && !accountWaiting && (
        <MailMultiView
          key={multi.kind === 'unified' ? 'unified' : `search:${multi.accountId}:${multi.query}:${JSON.stringify(multi.filter)}`}
          projectId={pid}
          accounts={accounts}
          mode={multi}
          layout={layout}
          categories={categories}
          canSend={(id) => canSendFrom(accounts.find((a) => a.id === id))}
          onLayout={setLayout}
          onClose={() => setMulti(null)}
          onOpenFolder={(id, path, uid) => {
            pickFolder(id, path)
            if (uid) setPendingOpen({ accountId: id, folder: path, uid })
          }}
          onReply={(id, path, uid, mode) => {
            pickFolder(id, path)
            setPendingOpen({ accountId: id, folder: path, uid, mode })
          }}
          onLoadCategories={(id) => !categories[id] && void loadCategories(id)}
        />
      )}
      {folderMenu && menuFolder && (
        <div className="context-menu mail-folder-pop" role="menu" ref={folderMenuBox} style={{ left: folderMenu.x, top: folderMenu.y }} data-test="mail-folder-pop">
          <div className="context-menu-path">{menuFolder.name}</div>
          {folderActions(menuFolder, folderMenu.all).map((x) => (
            <button key={x.test} role="menuitem" className={x.danger ? 'mail-menu-danger' : undefined} data-test={x.test} onClick={x.run}>
              {x.label}
            </button>
          ))}
        </div>
      )}
      {msgMenu && menuItem && account && (
        // A row's menu: what you can do with that email (or the ticked ones, when it's one of them).
        <div className="context-menu mail-msg-pop" role="menu" ref={msgMenuBox} style={{ left: msgMenu.x, top: msgMenu.y }} data-test="mail-msg-pop">
          <div className="context-menu-path">{menuUidList.length > 1 ? `${menuUidList.length} emails` : menuItem.subject || '(no subject)'}</div>
          {msgMenu.sub ? (
            <>
              <button role="menuitem" data-test="mail-menu-sub-back" onClick={() => setMsgMenu({ ...msgMenu, sub: undefined })}>
                ← {msgMenu.sub === 'cats' ? 'Categorize' : 'Snooze'}
              </button>
              <div className="context-menu-sep" />
              {msgMenu.sub === 'cats' ? catItems(menuUidList) : snoozeItems(menuUidList)}
            </>
          ) : msgMenu.moving ? (
            <>
              <button role="menuitem" data-test="mail-menu-move-back" onClick={() => setMsgMenu({ ...msgMenu, moving: false })}>
                ← Move to…
              </button>
              <div className="context-menu-sep" />
              <div className="mail-menu-folders">
                {shownFolders
                  .filter((f) => f.selectable && f.path !== folder)
                  .map((f) => (
                    <button
                      key={f.path}
                      role="menuitem"
                      style={{ paddingLeft: 10 + Math.min(f.depth, 4) * 10 }}
                      data-test="mail-menu-move-to"
                      data-path={f.path}
                      onClick={() => {
                        setMsgMenu(null)
                        void moveMail(menuUidList, f.path)
                      }}
                    >
                      {(f.special && FOLDER_ICON[f.special]) || '📁'} {f.name}
                    </button>
                  ))}
              </div>
            </>
          ) : (
            <>
              {menuUidList.length === 1 && canSendFrom(account) && (
                <>
                  <button role="menuitem" data-test="mail-menu-reply" onClick={() => void replyFromMenu(menuItem.uid, 'reply')}>
                    Reply
                  </button>
                  <button role="menuitem" data-test="mail-menu-reply-all" onClick={() => void replyFromMenu(menuItem.uid, 'replyAll')}>
                    Reply all
                  </button>
                  <button role="menuitem" data-test="mail-menu-forward" onClick={() => void replyFromMenu(menuItem.uid, 'forward')}>
                    Forward
                  </button>
                  <div className="context-menu-sep" />
                </>
              )}
              {canArchive && (
                <button
                  role="menuitem"
                  data-test="mail-menu-archive"
                  onClick={() => {
                    setMsgMenu(null)
                    archiveMail(menuUidList)
                  }}
                >
                  Archive<span className="mail-menu-key">E</span>
                </button>
              )}
              <button
                role="menuitem"
                className={inTrash ? 'mail-menu-danger' : undefined}
                data-test="mail-menu-delete"
                onClick={() => {
                  setMsgMenu(null)
                  deleteMail(menuUidList)
                }}
              >
                {inTrash ? 'Delete forever…' : 'Delete'}
                <span className="mail-menu-key">Del</span>
              </button>
              <button
                role="menuitem"
                data-test="mail-menu-move"
                onClick={() => {
                  setMsgMenu({ ...msgMenu, moving: true })
                  window.setTimeout(() => msgMenuBox.current?.querySelector<HTMLElement>('[data-test="mail-menu-move-to"]')?.focus(), 0)
                }}
              >
                Move to…<span className="mail-menu-key">▸</span>
              </button>
              <button role="menuitem" data-test="mail-menu-pin" onClick={() => void pinFromMenu(menuUidList)}>
                Pin to chat
              </button>
              <div className="context-menu-sep" />
              {menuAllSeen ? (
                <button role="menuitem" data-test="mail-menu-unread" onClick={() => void setSeenFromMenu(menuUidList, false)}>
                  Mark unread
                </button>
              ) : (
                <button role="menuitem" data-test="mail-menu-read" onClick={() => void setSeenFromMenu(menuUidList, true)}>
                  Mark read
                </button>
              )}
              {menuAllFlagged ? (
                <button role="menuitem" data-test="mail-menu-unflag" onClick={() => void setFlaggedFromMenu(menuUidList, false)}>
                  Remove flag
                </button>
              ) : (
                <button role="menuitem" data-test="mail-menu-flag" onClick={() => void setFlaggedFromMenu(menuUidList, true)}>
                  Flag
                </button>
              )}
              <button role="menuitem" data-test="mail-menu-cats" onClick={() => setMsgMenu({ ...msgMenu, sub: 'cats' })}>
                Categorize<span className="mail-menu-key">▸</span>
              </button>
              <button role="menuitem" data-test="mail-menu-pin-top" onClick={() => void pinTop(menuUidList, !menuAllPinned)}>
                {menuAllPinned ? 'Unpin' : 'Pin to top'}
              </button>
              <button role="menuitem" data-test="mail-menu-snooze" onClick={() => setMsgMenu({ ...msgMenu, sub: 'snooze' })}>
                Snooze<span className="mail-menu-key">▸</span>
              </button>
              {menuSender && folderInfo?.special !== 'sent' && (
                <>
                  <div className="context-menu-sep" />
                  <button role="menuitem" data-test="mail-menu-always-focus" onClick={() => void chooseFocus('focus', 'sender', menuSender)}>
                    Always Focus for this sender
                  </button>
                  <button role="menuitem" data-test="mail-menu-always-other" onClick={() => void chooseFocus('other', 'sender', menuSender)}>
                    Always Other for this sender
                  </button>
                </>
              )}
            </>
          )}
        </div>
      )}
      {focusMenu && message && account && (
        // Focus / Other: where this sender's mail goes from now on (and its mail already here).
        <div className="context-menu mail-focus-pop" role="menu" ref={focusMenuBox} style={{ left: focusMenu.x, top: focusMenu.y }} data-test="mail-focus-pop">
          <div className="context-menu-path">{normaliseSender(message.from[0]?.address)}</div>
          <button role="menuitem" data-test="mail-always-focus" onClick={() => chooseFocus('focus', 'sender')}>
            Always Focus for this sender
          </button>
          <button role="menuitem" data-test="mail-always-other" onClick={() => chooseFocus('other', 'sender')}>
            Always Other for this sender
          </button>
          <button role="menuitem" data-test="mail-always-focus-domain" onClick={() => chooseFocus('focus', 'domain')}>
            Always Focus for @{domainOf(normaliseSender(message.from[0]?.address))}
          </button>
          <button role="menuitem" data-test="mail-always-other-domain" onClick={() => chooseFocus('other', 'domain')}>
            Always Other for @{domainOf(normaliseSender(message.from[0]?.address))}
          </button>
          <button role="menuitem" data-test="mail-focus-clear" onClick={() => chooseFocus(null, 'sender')}>
            Clear my choice
          </button>
        </div>
      )}
      {viewMenu && (
        // Evani.Mail's View menu: where the reading pane sits, how dense the list is, conversations, the keys.
        <div className="context-menu mail-view-pop" role="menu" ref={viewMenuBox} style={{ left: viewMenu.x, top: viewMenu.y }} data-test="mail-view-pop">
          <div className="context-menu-path">Reading pane</div>
          {(['right', 'bottom', 'off'] as const).map((p) => (
            <button key={p} role="menuitemradio" aria-checked={layout.readingPane === p} data-test="mail-view-pane" data-pane={p} onClick={() => setLayout({ readingPane: p })}>
              {READING_PANE_LABELS[p]}
              {layout.readingPane === p && <span className="mail-menu-key">✓</span>}
            </button>
          ))}
          <div className="context-menu-sep" />
          <div className="context-menu-path">Density</div>
          {(['full', 'medium', 'compact'] as const).map((d) => (
            <button key={d} role="menuitemradio" aria-checked={layout.density === d} data-test="mail-view-density" data-density={d} onClick={() => setLayout({ density: d })}>
              {DENSITY_LABELS[d]}
              {layout.density === d && <span className="mail-menu-key">✓</span>}
            </button>
          ))}
          <div className="context-menu-sep" />
          <button role="menuitemcheckbox" aria-checked={layout.conversations} data-test="mail-view-conversations" onClick={() => setLayout({ conversations: !layout.conversations })}>
            Group by conversation
            {layout.conversations && <span className="mail-menu-key">✓</span>}
          </button>
          <button role="menuitemcheckbox" aria-checked={layout.foldersOpen} data-test="mail-view-folders" onClick={() => setLayout({ foldersOpen: !layout.foldersOpen })}>
            Folder pane
            {layout.foldersOpen && <span className="mail-menu-key">✓</span>}
          </button>
          <div className="context-menu-sep" />
          <button
            role="menuitem"
            data-test="mail-view-cats"
            onClick={() => {
              setViewMenu(null)
              setCatsModal(account.id)
            }}
          >
            Categories…
          </button>
          <button
            role="menuitem"
            data-test="mail-view-signature"
            onClick={() => {
              setViewMenu(null)
              setSigModal(account.id)
            }}
          >
            Signature…
          </button>
          <div className="context-menu-sep" />
          <div className="context-menu-path">Undo send</div>
          {UNDO_SEND_CHOICES.map((n) => (
            <button key={n} role="menuitemradio" aria-checked={layout.undoSend === n} data-test="mail-view-undo" data-undo={n} onClick={() => setLayout({ undoSend: n })}>
              {n === 0 ? 'Off' : `${n} seconds`}
              {layout.undoSend === n && <span className="mail-menu-key">✓</span>}
            </button>
          ))}
          <div className="context-menu-sep" />
          <button
            role="menuitem"
            data-test="mail-view-keys"
            onClick={() => {
              setViewMenu(null)
              setShowKeys(true)
            }}
          >
            Keyboard shortcuts…
          </button>
        </div>
      )}
      {actMenu && (
        <div className="context-menu mail-act-pop" role="menu" ref={actMenuBox} style={{ left: actMenu.x, top: actMenu.y }} data-test={actMenu.kind === 'cats' ? 'mail-cats-pop' : 'mail-snooze-pop'}>
          <div className="context-menu-path">{actMenu.kind === 'cats' ? 'Categorize' : 'Snooze until'}</div>
          {actMenu.kind === 'cats' ? catItems(actMenu.uids) : snoozeItems(actMenu.uids)}
        </div>
      )}
      {undoBar && (
        <div className="mail-undo-bar" role="status" data-test="mail-undo-bar">
          <span>Sending in {Math.max(0, Math.ceil((undoBar.at - Date.now()) / 1000))} s…</span>
          <button className="primary small" onClick={() => void undoSend()} data-test="mail-undo">
            Undo
          </button>
        </div>
      )}
      {queueOpen && (
        <div className="modal-backdrop" onMouseDown={() => setQueueOpen(false)}>
          <div
            className="modal mail-modal mail-queue"
            role="dialog"
            aria-modal="true"
            data-test="mail-queue"
            onMouseDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.key === 'Escape' && setQueueOpen(false)}
          >
            <h2>Scheduled</h2>
            {queue.filter((q) => !q.undo).length === 0 ? (
              <p className="muted">Nothing is waiting to go.</p>
            ) : (
              <ul className="mail-queue-list">
                {queue
                  .filter((q) => !q.undo)
                  .map((q) => (
                    <li key={q.id} data-test="mail-queue-item">
                      <div className="mail-queue-what">
                        <strong className="ellipsis" title={q.subject}>
                          {q.subject || '(no subject)'}
                        </strong>
                        <span className="muted small ellipsis" title={q.to}>
                          To {q.to}
                        </span>
                        <span className="small">Sends {whenText(q.at, new Date())}</span>
                        {q.problem && <span className="error-line small">Not sent yet: {q.problem}</span>}
                      </div>
                      <div className="row">
                        <button onClick={() => void editQueued(q)} data-test="mail-queue-edit">
                          Edit
                        </button>
                        <button
                          className="primary"
                          data-test="mail-queue-now"
                          onClick={async () => {
                            try {
                              const r = await api.mailSendNow(pid, q.accountId, q.id)
                              setQueue(r.queue)
                              if (r.sent) setNote('Sent.')
                            } catch (e) {
                              setError(errorText(e))
                            }
                          }}
                        >
                          Send now
                        </button>
                      </div>
                    </li>
                  ))}
              </ul>
            )}
            <div className="row end">
              <button onClick={() => setQueueOpen(false)}>Close</button>
            </div>
          </div>
        </div>
      )}
      {sweepFor && account && (
        <SweepModal
          projectId={pid}
          account={account}
          folder={folder}
          folderName={folderName}
          sender={sweepFor}
          folders={accountFolders ?? []}
          onClose={() => setSweepFor(null)}
          onDone={(line) => {
            setSweepFor(null)
            closeMessage()
            // The list is read again first (its own summary line), then Sweep's line is what shows.
            void refresh().finally(() => setNote(line))
          }}
        />
      )}
      {sigModal && accounts.find((a) => a.id === sigModal) && (
        <SignatureModal
          projectId={pid}
          accountId={sigModal}
          address={accounts.find((a) => a.id === sigModal)!.address}
          signature={signatures[sigModal] ?? NO_SIGNATURE}
          onClose={() => setSigModal(null)}
          onSaved={(sig) => {
            const id = sigModal
            setSignatures((x) => ({ ...x, [id]: sig }))
            setNote(sig.html ? 'Signature saved. New emails start with it.' : 'Signature removed.')
          }}
        />
      )}
      {catsModal && accounts.find((a) => a.id === catsModal) && (
        <CategoriesModal
          projectId={pid}
          accountId={catsModal}
          address={accounts.find((a) => a.id === catsModal)!.address}
          categories={categories[catsModal] ?? []}
          onClose={() => setCatsModal(null)}
          onSaved={(list) => {
            const id = catsModal
            setCategories((c) => ({ ...c, [id]: list }))
            if (id === account.id) {
              const kept = new Set(list.map((c) => c.id))
              setItems((rowsNow) => rowsNow.map((i) => (i.cats?.some((c) => !kept.has(c)) ? { ...i, cats: i.cats.filter((c) => kept.has(c)) } : i)))
            }
            setNote('Categories saved.')
          }}
        />
      )}
      {showKeys && (
        <div className="modal-backdrop" onMouseDown={() => setShowKeys(false)}>
          <div className="modal mail-modal" role="dialog" aria-modal="true" data-test="mail-keys" onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === 'Escape' && setShowKeys(false)}>
            <h2>Keyboard shortcuts</h2>
            <p className="muted small">They work while Evani.Mail shows and you’re not typing in a box.</p>
            <table className="mail-keys-table">
              <tbody>
                {SHORTCUT_LIST.map((k) => (
                  <tr key={k.keys}>
                    <td>
                      <kbd>{k.keys}</kbd>
                    </td>
                    <td>{k.what}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="row end">
              <button autoFocus onClick={() => setShowKeys(false)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Import old mail: reading the local archive */}
      {archive !== null && !accountWaiting && <MailArchiveView projectId={pid} account={account} folder={archive} onClose={() => setArchive(null)} />}
      {modals}
    </div>
  )
}

// ---- A folder's name (new folder, rename) ----

function NameModal({ ask, onClose, onDone }: { ask: NameAsk; onClose: () => void; onDone: (r: ActionDone) => void }) {
  const [name, setName] = useState(ask.initial)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const box = useRef<HTMLInputElement>(null)
  useEffect(() => {
    box.current?.focus()
    box.current?.select()
  }, [])
  const save = async () => {
    setBusy(true)
    setProblem('')
    try {
      const r = await ask.go(name)
      if (!needsConfirm(r)) {
        onDone(r)
        ask.after(r)
      }
      onClose()
    } catch (e) {
      setProblem(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="modal-backdrop" onMouseDown={() => !busy && onClose()}>
      <form
        className="modal mail-modal"
        role="dialog"
        aria-modal="true"
        data-test="mail-name-ask"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.key === 'Escape' && !busy && onClose()}
        onSubmit={(e) => {
          e.preventDefault()
          if (name.trim() && !busy) void save()
        }}
      >
        <h2>{ask.title}</h2>
        {ask.detail && <p className="muted small">{ask.detail}</p>}
        <label className="mail-field">
          <span>Name</span>
          <Dictate>
            <input ref={box} value={name} maxLength={100} onChange={(e) => setName(e.target.value)} data-test="mail-name-input" />
          </Dictate>
        </label>
        {problem && <div className="error-line">{problem}</div>}
        <div className="row end">
          <button type="button" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy || !name.trim()} data-test="mail-name-save">
            {busy ? 'Working…' : ask.action}
          </button>
        </div>
      </form>
    </div>
  )
}

// ---- Writing an email ----

// A small menu (⋯, right-click, Shift+F10 or the menu key): its first item takes the keyboard
// focus; arrow keys, Home and End move between items; Esc, Tab or a click elsewhere closes it
// (and the focus goes back to where the menu came from).
function useMenuClose(box: RefObject<HTMLDivElement | null>, open: boolean, close: () => void, from?: MutableRefObject<HTMLElement | null>) {
  const closeNow = useRef(close)
  closeNow.current = close
  useLayoutEffect(() => {
    if (!open) return
    const el = box.current
    if (!el) return
    // Keep it on screen.
    const r = el.getBoundingClientRect()
    if (r.right > window.innerWidth - 4) el.style.left = `${Math.max(4, window.innerWidth - r.width - 4)}px`
    if (r.bottom > window.innerHeight - 4) el.style.top = `${Math.max(4, window.innerHeight - r.height - 4)}px`
  })
  useEffect(() => {
    if (!open) return
    const items = () => [...(box.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [])]
    if (from?.current) items()[0]?.focus({ preventScroll: true }) // opened from a right-click or the keyboard
    const shut = (refocus: boolean) => {
      closeNow.current()
      if (refocus && from?.current?.isConnected) from.current.focus({ preventScroll: true })
      if (from) from.current = null
    }
    const onDown = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) shut(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Tab') {
        e.preventDefault()
        e.stopPropagation()
        return shut(true)
      }
      if (!box.current?.contains(document.activeElement) && !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
      const list = items()
      if (!list.length) return
      const at = list.indexOf(document.activeElement as HTMLElement)
      const go = e.key === 'ArrowDown' ? (at + 1) % list.length : e.key === 'ArrowUp' ? (at <= 0 ? list.length - 1 : at - 1) : e.key === 'Home' ? 0 : e.key === 'End' ? list.length - 1 : -1
      if (go < 0) return
      e.preventDefault()
      list[go].focus({ preventScroll: true })
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open])
}

function ComposeView({
  account,
  projectId,
  compose,
  sending,
  editor,
  closing,
  onChange,
  onSend,
  onCancel,
  onSave,
  onError
}: {
  account: MailAccountView
  projectId: string
  compose: Compose
  sending: boolean
  editor: RefObject<MailRichEditorHandle | null>
  closing: RefObject<'send' | 'discard' | null>
  onChange: (c: Compose) => void
  onSend: (at: number | null) => void
  onCancel: () => void
  onSave: (c: Compose, html: string) => void
  onError: (e: string) => void
}) {
  const cRef = useRef(compose)
  cRef.current = compose
  const dirty = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [later, setLater] = useState(false)
  const [pickAt, setPickAt] = useState('')
  const [dropping, setDropping] = useState(false)
  // A draft is saved a few seconds after you stop typing (src/shared/mailCompose.ts DRAFT_SAVE_MS).
  const touched = () => {
    dirty.current = true
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      timer.current = null
      if (!dirty.current) return
      dirty.current = false
      onSave(cRef.current, editor.current?.html() ?? cRef.current.html)
    }, DRAFT_SAVE_MS)
  }
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    []
  )
  const set = (patch: Partial<Compose>) => {
    onChange({ ...compose, ...patch })
    touched()
  }
  const froms = ownAddresses(account)
  const addFiles = async (files: File[]) => {
    if (!files.length) return
    try {
      const got = await api.mailDropFiles(files)
      if (!got.length) return onError('Those files can’t be attached (each can be 20 MB at most).')
      const have = new Set(cRef.current.files.map((f) => f.path))
      onChange({ ...cRef.current, files: [...cRef.current.files, ...got.filter((p) => !have.has(p.path))] })
      touched()
    } catch (e) {
      onError(errorText(e))
    }
  }
  const title = compose.mode === 'new' ? (compose.draftOf ? 'Draft' : 'New email') : compose.mode === 'forward' ? 'Forward' : compose.mode === 'replyAll' ? 'Reply all' : 'Reply'
  const canSend = !sending && !!(compose.to.trim() || compose.cc.trim())
  const choices = sendLaterChoices(new Date())
  return (
    <form
      className={`mail-compose${dropping ? ' dropping' : ''}`}
      data-test="mail-compose-form"
      onSubmit={(e) => {
        e.preventDefault()
        onSend(null)
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault()
          setDropping(true)
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false)
      }}
      onDrop={(e) => {
        // Files dropped anywhere but the text are attached (pictures dropped on the text go into it).
        setDropping(false)
        const files = [...e.dataTransfer.files]
        if (!files.length) return
        e.preventDefault()
        void addFiles(files)
      }}
    >
      <div className="mail-compose-head">
        <strong>{title}</strong>
        {compose.savedAt && (
          <span className="muted small" data-test="mail-draft-saved" title="Kept in your Drafts folder as you write">
            Draft saved {new Date(compose.savedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
          </span>
        )}
        <span className="spacer" />
        <button type="button" className="text-button" onClick={onCancel} data-test="mail-discard" title="Close it and throw the draft away">
          Discard
        </button>
      </div>
      {account.sendNote && (
        <div className="mail-images-note mail-send-note" data-test="mail-send-note">
          <span>{account.sendNote}</span>
        </div>
      )}
      <label className="mail-field">
        <span>From</span>
        {froms.length > 1 ? (
          <select value={compose.from} onChange={(e) => set({ from: e.target.value })} data-test="mail-from">
            {froms.map((f) => (
              <option key={f} value={f}>
                {account.name ? `${account.name} <${f}>` : f}
              </option>
            ))}
          </select>
        ) : (
          <span className="mail-field-value">{account.name ? `${account.name} <${compose.from}>` : compose.from}</span>
        )}
      </label>
      <label className="mail-field">
        <span>To</span>
        <Dictate>
          <input
            value={compose.to}
            onChange={(e) => set({ to: e.target.value })}
            placeholder="name@example.com"
            data-test="mail-to"
            autoFocus={compose.mode === 'new' || compose.mode === 'forward'}
          />
        </Dictate>
        {!compose.showCc && (
          <button type="button" className="text-button" onClick={() => set({ showCc: true })}>
            Cc
          </button>
        )}
      </label>
      {compose.showCc && (
        <label className="mail-field">
          <span>Cc</span>
          <Dictate>
            <input value={compose.cc} onChange={(e) => set({ cc: e.target.value })} data-test="mail-cc" />
          </Dictate>
        </label>
      )}
      <label className="mail-field">
        <span>Subject</span>
        <Dictate>
          <input value={compose.subject} onChange={(e) => set({ subject: e.target.value })} data-test="mail-subject" />
        </Dictate>
      </label>
      <MailRichEditor
        ref={editor}
        initialHtml={compose.html}
        startAtTop={compose.mode === 'reply' || compose.mode === 'replyAll'}
        projectId={projectId}
        onDirty={touched}
        onFiles={(files) => void addFiles(files)}
        onError={onError}
        onSubmit={() => canSend && onSend(null)}
        onLeave={(html) => {
          // Closed some other way than Send or Discard (another email picked, the tab left):
          // what was written since the last save is kept in Drafts.
          if (timer.current) clearTimeout(timer.current)
          if (dirty.current && !closing.current) onSave(cRef.current, html)
          dirty.current = false
        }}
      />
      {(compose.files.length > 0 || (compose.carried?.length ?? 0) > 0) && (
        <div className="mail-attachments" data-test="mail-compose-files">
          {(compose.carried ?? []).map((name) => (
            <span key={`c:${name}`} className="mail-file" data-test="mail-compose-file">
              <span aria-hidden="true">📎</span>
              <span className="ellipsis" title={name}>
                {name}
              </span>
              <button type="button" className="icon-button small" title="Remove" onClick={() => set({ carried: (compose.carried ?? []).filter((x) => x !== name) })}>
                ×
              </button>
            </span>
          ))}
          {compose.files.map((f) => (
            <span key={f.path} className="mail-file" data-test="mail-compose-file">
              <span aria-hidden="true">📎</span>
              <span className="ellipsis" title={f.name}>
                {f.name}
              </span>
              {f.size > 0 && <span className="muted small">{sizeText(f.size)}</span>}
              <button type="button" className="icon-button small" title="Remove" onClick={() => set({ files: compose.files.filter((x) => x.path !== f.path) })}>
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="mail-compose-foot">
        <button type="submit" className="primary" disabled={!canSend} data-test="mail-send" title="Send (Ctrl+Enter)">
          {sending ? 'Sending…' : 'Send'}
        </button>
        <button type="button" disabled={!canSend} aria-expanded={later} data-test="mail-send-later" onClick={() => setLater((o) => !o)} title="Pick when it goes">
          Send later ▾
        </button>
        <button
          type="button"
          onClick={async () => {
            try {
              const picked = await api.mailPickFiles()
              const have = new Set(cRef.current.files.map((f) => f.path))
              set({
                files: [...cRef.current.files, ...picked.filter((p) => !have.has(p.path))]
              })
            } catch (e) {
              onError(errorText(e))
            }
          }}
        >
          Attach files
        </button>
        <span className="muted small mail-compose-hint">{compose.mode === 'forward' ? 'The email’s own attachments go with it.' : 'Drop files here to attach them.'}</span>
      </div>
      {later && (
        <div className="mail-send-later" data-test="mail-send-later-pop">
          {choices.map((c) => (
            <button
              key={c.label}
              type="button"
              data-test="mail-send-later-choice"
              onClick={() => {
                setLater(false)
                onSend(c.at)
              }}
            >
              {c.label} <span className="muted small">{whenText(c.at, new Date())}</span>
            </button>
          ))}
          <span className="mail-send-later-pick">
            <input type="datetime-local" value={pickAt} onChange={(e) => setPickAt(e.target.value)} aria-label="Send at" data-test="mail-send-later-at" />
            <button
              type="button"
              className="primary"
              disabled={!pickAt}
              data-test="mail-send-later-go"
              onClick={() => {
                const at = new Date(pickAt).getTime()
                if (!Number.isFinite(at) || at < Date.now() + 60_000) return onError('Pick a time at least a minute from now.')
                setLater(false)
                onSend(at)
              }}
            >
              Schedule
            </button>
          </span>
        </div>
      )}
    </form>
  )
}

// Sweep (Outlook's idea, in Evani's words): clear out mail from one sender, now or from now on.
function SweepModal({
  projectId,
  account,
  folder,
  folderName,
  sender,
  folders,
  onClose,
  onDone
}: {
  projectId: string
  account: MailAccountView
  folder: string
  folderName: string
  sender: string
  folders: MailFolder[]
  onClose: () => void
  onDone: (note: string) => void
}) {
  const [mode, setMode] = useState<SweepMode>('now')
  const [action, setAction] = useState<SweepAction>('delete')
  const [target, setTarget] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const targets = folders.filter((f) => f.selectable && f.special !== 'inbox' && f.special !== 'trash')
  return (
    <div className="modal-backdrop" onMouseDown={() => !busy && onClose()}>
      <div className="modal mail-modal" role="dialog" aria-modal="true" data-test="mail-sweep-box" onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === 'Escape' && onClose()}>
        <h2>
          Sweep mail from <Breakable text={sender} />
        </h2>
        <div className="mail-sweep-options" role="radiogroup" aria-label="What to sweep">
          {(Object.keys(SWEEP_MODE_LABELS) as SweepMode[]).map((m) => (
            <label key={m} className="mail-inline">
              <input type="radio" name="sweep-mode" checked={mode === m} onChange={() => setMode(m)} data-test="mail-sweep-mode" data-mode={m} />
              <span>
                {SWEEP_MODE_LABELS[m]}
                <span className="muted small"> {m === 'now' ? `(in ${folderName})` : '(in the Inbox, with a rule)'}</span>
              </span>
            </label>
          ))}
        </div>
        <label className="row mail-inline">
          <span>Then</span>
          <select value={action} onChange={(e) => setAction(e.target.value as SweepAction)} data-test="mail-sweep-action">
            <option value="delete">delete it (to Trash)</option>
            <option value="archive">archive it</option>
            <option value="move">move it to</option>
          </select>
          {action === 'move' && (
            <select value={target} onChange={(e) => setTarget(e.target.value)} data-test="mail-sweep-target">
              <option value="">pick a folder</option>
              {targets.map((f) => (
                <option key={f.path} value={f.path}>
                  {f.path}
                </option>
              ))}
            </select>
          )}
        </label>
        {problem && <div className="error-line">{problem}</div>}
        <div className="row end">
          <button disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            className="primary"
            disabled={busy || (action === 'move' && !target)}
            data-test="mail-sweep-go"
            onClick={async () => {
              setBusy(true)
              setProblem('')
              try {
                const r = await api.mailSweep(projectId, account.id, folder, sender, mode, action, action === 'move' ? target : undefined)
                onDone(r.note)
              } catch (e) {
                setProblem(errorText(e))
              } finally {
                setBusy(false)
              }
            }}
          >
            {busy ? 'Sweeping…' : 'Sweep'}
          </button>
        </div>
      </div>
    </div>
  )
}

// The account's signature: plain lines, added to new emails and (or) replies and forwards.
function SignatureModal({
  projectId,
  accountId,
  address,
  signature,
  onClose,
  onSaved
}: {
  projectId: string
  accountId: string
  address: string
  signature: MailSignature
  onClose: () => void
  onSaved: (s: MailSignature) => void
}) {
  const [text, setText] = useState(() => signatureText(signature.html))
  const [onNew, setOnNew] = useState(signature.onNew)
  const [onReply, setOnReply] = useState(signature.onReply)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  return (
    <div className="modal-backdrop" onMouseDown={() => !busy && onClose()}>
      <div className="modal mail-modal" role="dialog" aria-modal="true" data-test="mail-signature" onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === 'Escape' && onClose()}>
        <h2>
          Signature for <Breakable text={address} />
        </h2>
        <Dictate>
          <textarea className="mail-signature-text" rows={6} value={text} onChange={(e) => setText(e.target.value)} placeholder={'Ann Smith\nShop support'} data-test="mail-signature-text" />
        </Dictate>
        <label className="row mail-inline">
          <input type="checkbox" checked={onNew} onChange={(e) => setOnNew(e.target.checked)} data-test="mail-signature-new" /> Add it to new emails
        </label>
        <label className="row mail-inline">
          <input type="checkbox" checked={onReply} onChange={(e) => setOnReply(e.target.checked)} data-test="mail-signature-reply" /> Add it to replies and forwards
        </label>
        {problem && <div className="error-line">{problem}</div>}
        <div className="row end">
          <button disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            className="primary"
            disabled={busy}
            data-test="mail-signature-save"
            onClick={async () => {
              setBusy(true)
              try {
                const s = await api.mailSetSignature(projectId, accountId, { text, onNew, onReply })
                onSaved(s)
                onClose()
              } catch (e) {
                setProblem(errorText(e))
              } finally {
                setBusy(false)
              }
            }}
          >
            Save
          </button>
        </div>
      </div>
    </div>
  )
}

// ---- Adding an account ----

// Add an account: only email on your own domain (Premium). The recommended way hands the job
// to the orchestrator (EVANI AI on her own Mail tab), which uses mail_add_domain_inbox /
// mail_add_domain / mail_add_account and asks for anything secret on a card. Setting it up
// yourself is the second choice: an address on your own domain with its IMAP / SMTP servers,
// or the domain on Cloudflare (Domains).
function AddAccountModal({
  projectId,
  projectName,
  isTess,
  settings,
  onClose,
  onAdded,
  onAsked,
  onDomains
}: {
  projectId: string
  projectName: string
  isTess: boolean
  settings: MailSettingsView
  onClose: () => void
  onAdded: (a: MailAccountView) => void
  onAsked: (note: string) => void
  onDomains: () => void
}) {
  const [way, setWay] = useState<'ai' | 'manual'>('ai')
  const [wanted, setWanted] = useState('')
  const [name, setName] = useState('')
  const [address, setAddress] = useState('')
  const [password, setPassword] = useState('')
  const [username, setUsername] = useState('')
  const [imapHost, setImapHost] = useState('')
  const [imapPort, setImapPort] = useState('993')
  const [imapSec, setImapSec] = useState<MailSecurity>('tls')
  const [smtpHost, setSmtpHost] = useState('')
  const [smtpPort, setSmtpPort] = useState('465')
  const [smtpSec, setSmtpSec] = useState<MailSecurity>('tls')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const who = isTess ? 'EVANI AI' : 'your orchestrator'
  const securities: { id: MailSecurity; label: string }[] = [
    { id: 'tls', label: 'Encrypted (SSL/TLS)' },
    { id: 'starttls', label: 'STARTTLS' },
    ...(settings.testMode ? [{ id: 'plain-test' as MailSecurity, label: 'None (test only)' }] : [])
  ]

  const pick = (w: 'ai' | 'manual') => {
    setWay(w)
    setError('')
  }

  // The recommended way: one queued message to the orchestrator; it does the rest with the mail tools and cards.
  const askAi = async () => {
    const want = wanted.trim()
    if (want && !isEmail(want)) return setError(`“${want}” isn’t an email address (like support@yourshop.com).`)
    if (want && isPublicMailAddress(want)) return setError(DOMAIN_ONLY_LINE)
    setBusy(true)
    setError('')
    try {
      await api.sendChat(projectId, aiSetupMessage(want, projectName), [], 'queue')
      onAsked(`Asked ${who} to set up ${want || 'an email account on your domain'}. It shows a card if it needs anything from you.`)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const submit = async () => {
    const problem = domainAccountProblem({ provider: 'other', address: address.trim() })
    if (problem) return setError(problem)
    setBusy(true)
    setError('')
    try {
      const input: MailAccountInput = {
        name: name.trim(),
        address: address.trim(),
        provider: 'other',
        password,
        username: username.trim() || address.trim(),
        imap: { host: imapHost.trim(), port: Number(imapPort), security: imapSec },
        smtp: { host: smtpHost.trim(), port: Number(smtpPort), security: smtpSec }
      }
      onAdded(await api.mailAddAccount(projectId, input))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const ready = !!address.trim() && !!password && !!imapHost.trim() && !!smtpHost.trim()

  return (
    <div className="modal-backdrop" onMouseDown={() => !busy && onClose()}>
      <div className="modal mail-modal mail-add" role="dialog" aria-modal="true" data-test="mail-add-form" onMouseDown={(e) => e.stopPropagation()}>
        <h2>Add an email account to {projectName}</h2>
        <p className="muted small">{DOMAIN_ONLY_LINE}</p>
        <div className="mail-add-ways" role="radiogroup" aria-label="How to set it up">
          <button type="button" role="radio" aria-checked={way === 'ai'} className={`mail-add-way${way === 'ai' ? ' picked' : ''}`} data-test="mail-add-ai" onClick={() => pick('ai')}>
            <span className="mail-add-way-title">Let the AI set it up (recommended)</span>
            <span className="mail-add-way-text">{isTess ? 'EVANI AI' : 'Your orchestrator'} connects your domain and sets up the inbox. It asks you on a card for anything it needs.</span>
          </button>
          <button type="button" role="radio" aria-checked={way === 'manual'} className={`mail-add-way${way === 'manual' ? ' picked' : ''}`} data-test="mail-add-manual" onClick={() => pick('manual')}>
            <span className="mail-add-way-title">Set it up yourself</span>
            <span className="mail-add-way-text">Type the address, its password and your mail host’s servers.</span>
          </button>
        </div>
        {way === 'ai' ? (
          <form
            className="mail-add-body"
            onSubmit={(e) => {
              e.preventDefault()
              if (!busy) void askAi()
            }}
          >
            <label>
              Which address? (optional)
              <Dictate>
                <input value={wanted} onChange={(e) => setWanted(e.target.value)} placeholder="support@yourshop.com" autoFocus data-test="mail-ai-address" />
              </Dictate>
            </label>
            <p className="muted small">
              It uses your domain on Cloudflare when it’s there (a new inbox, with the mail kept on Cloudflare), or your mail host’s servers. Passwords and keys only ever go
              into a secure card, never the chat.
            </p>
            {error && <div className="error-line">{error}</div>}
            <div className="row end">
              <button type="button" disabled={busy} onClick={onClose}>
                Cancel
              </button>
              <button type="submit" className="primary" disabled={busy} data-test="mail-ai-ask">
                {busy ? 'Asking…' : `Ask ${who}`}
              </button>
            </div>
          </form>
        ) : (
          <form
            className="mail-add-body"
            onSubmit={(e) => {
              e.preventDefault()
              if (ready && !busy) void submit()
            }}
          >
            <div className="row mail-two">
              <label>
                Email address
                <Dictate>
                  <input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="you@yourshop.com" autoFocus data-test="mail-address" />
                </Dictate>
              </label>
              <label>
                Name (optional)
                <Dictate>
                  <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Shop support" />
                </Dictate>
              </label>
            </div>
            <label>
              Password
              <Dictate>
                <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" data-test="mail-password" />
              </Dictate>
            </label>
            <label>
              Username (if it isn’t the email address)
              <Dictate>
                <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder={address || 'usually your email address'} />
              </Dictate>
            </label>
            <div className="row mail-three">
              <label>
                Incoming (IMAP) server
                <Dictate>
                  <input value={imapHost} onChange={(e) => setImapHost(e.target.value)} placeholder="imap.yourshop.com" data-test="mail-imap-host" />
                </Dictate>
              </label>
              <label className="mail-port">
                Port
                <Dictate>
                  <input value={imapPort} onChange={(e) => setImapPort(e.target.value.replace(/\D/g, ''))} data-test="mail-imap-port" />
                </Dictate>
              </label>
              <label>
                Security
                <select value={imapSec} onChange={(e) => setImapSec(e.target.value as MailSecurity)} data-test="mail-imap-sec">
                  {securities.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="row mail-three">
              <label>
                Outgoing (SMTP) server
                <Dictate>
                  <input value={smtpHost} onChange={(e) => setSmtpHost(e.target.value)} placeholder="smtp.yourshop.com" data-test="mail-smtp-host" />
                </Dictate>
              </label>
              <label className="mail-port">
                Port
                <Dictate>
                  <input value={smtpPort} onChange={(e) => setSmtpPort(e.target.value.replace(/\D/g, ''))} data-test="mail-smtp-port" />
                </Dictate>
              </label>
              <label>
                Security
                <select value={smtpSec} onChange={(e) => setSmtpSec(e.target.value as MailSecurity)} data-test="mail-smtp-sec">
                  {securities.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <p className="muted small">
              Your mail host’s help pages list its incoming and outgoing servers. This account only shows in {projectName}; its password is kept encrypted on this computer and
              agents can’t read it.
            </p>
            <div className="row">
              <button type="button" className="text-button" data-test="mail-add-domains" onClick={onDomains}>
                Domain on Cloudflare? Set it up under Domains…
              </button>
            </div>
            {error && <div className="error-line">{error}</div>}
            <div className="row end">
              <button type="button" disabled={busy} onClick={onClose}>
                Cancel
              </button>
              <button type="submit" className="primary" disabled={!ready || busy} data-test="mail-add-submit">
                {busy ? 'Checking…' : 'Add account'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  )
}

// What "Let the AI set it up" sends to the orchestrator (queued, so it never interrupts a reply).
function aiSetupMessage(address: string, projectName: string): string {
  return [
    `Please set up ${address ? `the email address ${address}` : 'an email account on my own domain'} in ${projectName}'s Evani.Mail tab.`,
    'Only addresses on my own domain can be added (not Gmail, Outlook or other webmail).',
    'If the domain is on Cloudflare, use mail_add_domain_inbox (or mail_add_domain for forwarding only); if it is hosted elsewhere, use mail_add_account with its IMAP and SMTP servers.',
    address ? '' : 'If you can’t tell which address I want, ask me first.',
    'Ask me on a card for anything you need. Never ask me to paste a password or token into the chat.'
  ]
    .filter(Boolean)
    .join(' ')
}

// ---- One account's settings ----

function AccountModal({
  projectId,
  where,
  account,
  onClose,
  onChanged,
  onRemoved
}: {
  projectId: string
  where: string // 'this project' or 'EVANI AI’s Mail tab'
  account: MailAccountView
  onClose: () => void
  onChanged: (a: MailAccountView) => void
  onRemoved: (list: MailAccountView[]) => void
}) {
  const [name, setName] = useState(account.name)
  const [sendAs, setSendAs] = useState(account.sendAs.join(', '))
  const [saveSent, setSaveSent] = useState(account.saveSent)
  const [password, setPassword] = useState('')
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState('')
  // Move to…: EVANI AI and every project except where it is now.
  const [places, setPlaces] = useState<{ id: string; name: string }[]>([])
  const [moveTo, setMoveTo] = useState('')
  useEffect(() => {
    let live = true
    void api.getState().then((s) => live && setPlaces([{ id: TESS_MAIL_SCOPE, name: TESS_MAIL_NAME }, ...userProjects(s.projects).map((p) => ({ id: p.id, name: p.name }))].filter((p) => p.id !== projectId)))
    return () => {
      live = false
    }
  }, [projectId])
  const act = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError('')
    setDone('')
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="modal-backdrop" onMouseDown={() => !busy && onClose()}>
      <div className="modal mail-modal" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <h2><Breakable text={account.address} /></h2>
        {account.problem && <div className="error-line">{account.problem}</div>}
        <label>
          Name
          <Dictate>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Shop support" />
          </Dictate>
        </label>
        <label>
          Also send as (other addresses, separated by commas)
          <Dictate>
            <input value={sendAs} onChange={(e) => setSendAs(e.target.value)} placeholder="hello@yourdomain.com" />
          </Dictate>
        </label>
        <p className="muted small">
          For addresses that arrive in this account, like your own domain forwarded by Cloudflare. Replies go out from the address the email was sent to. Your mail provider must allow
          sending as it.
        </p>
        <label className="checkbox">
          <input type="checkbox" checked={saveSent} onChange={(e) => setSaveSent(e.target.checked)} />
          Save a copy of sent mail in the Sent folder (some providers already do this)
        </label>
        <div className="row end">
          <button
            className="primary"
            disabled={busy}
            onClick={() =>
              act(async () => {
                onChanged(
                  await api.mailUpdateAccount(projectId, account.id, {
                    name,
                    sendAs: sendAs
                      .split(/[,;\s]+/)
                      .map((s) => s.trim())
                      .filter(Boolean),
                    saveSent
                  })
                )
                setDone('Saved.')
              })
            }
          >
            Save
          </button>
        </div>
        {account.cloudflare ? null : <h3 className="mail-modal-sub">Sign in again</h3>}
        {account.cloudflare ? (
          <p className="muted small">It’s read with its domain’s Cloudflare key, so there is nothing to sign in to. {INBOX_SEND_LINE}</p>
        ) : account.retired ? (
          <p className="muted small" data-test="mail-account-retired">
            {RETIRED_LINE}. {RETIRED_DETAIL}
          </p>
        ) : account.signIn === 'password' ? (
          <div className="row">
            <Dictate>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="New password or app password"
                autoComplete="off"
                style={{ flex: 1 }}
              />
            </Dictate>
            <button
              disabled={busy || !password}
              onClick={() =>
                act(async () => {
                  onChanged(await api.mailSignInAgain(projectId, account.id, password))
                  setPassword('')
                  setDone('Signed in.')
                })
              }
            >
              Sign in
            </button>
          </div>
        ) : (
          <div className="row">
            <span className="muted small" style={{ flex: 1 }}>
              Opens {account.signIn === 'microsoft' ? 'Microsoft' : 'Google'} in your web browser.
            </span>
            <button
              disabled={busy}
              onClick={() =>
                act(async () => {
                  onChanged(await api.mailSignInAgain(projectId, account.id))
                  setDone('Signed in.')
                })
              }
            >
              Sign in again
            </button>
          </div>
        )}
        <h3 className="mail-modal-sub">Move to…</h3>
        <div className="row">
          <select value={moveTo} onChange={(e) => setMoveTo(e.target.value)} aria-label="Move this account to" data-test="mail-move-to" style={{ flex: 1 }}>
            <option value="">Another Evani.Mail tab…</option>
            {places.map((p) => (
              <option key={p.id} value={p.id}>
                {p.id === TESS_MAIL_SCOPE ? `${p.name} (assistant)` : p.name}
              </option>
            ))}
          </select>
          <button
            disabled={busy || !moveTo}
            data-test="mail-move-go"
            onClick={() =>
              act(async () => {
                const r = await api.mailMoveAccount(projectId, account.id, moveTo)
                if (!r.ok) throw new Error(r.message)
                onRemoved(await api.mailAccounts(projectId))
              })
            }
          >
            Move
          </button>
        </div>
        <p className="muted small">Its saved sign-in and stored mail go with it. Nothing changes on the mail server.</p>
        {done && <p className="mail-done small">{done}</p>}
        {error && <div className="error-line">{error}</div>}
        <div className="row mail-modal-foot">
          {confirmRemove ? (
            <>
              <span className="small">Remove it from {where}? Its saved password and stored mail on this computer are deleted. The mail stays on the server.</span>
              <button disabled={busy} onClick={() => setConfirmRemove(false)}>
                Keep
              </button>
              <button className="danger" disabled={busy} onClick={() => act(async () => onRemoved(await api.mailRemoveAccount(projectId, account.id)))}>
                Remove
              </button>
            </>
          ) : (
            <>
              <button className="danger" disabled={busy} onClick={() => setConfirmRemove(true)}>
                Remove account…
              </button>
              <span className="spacer" />
              <button disabled={busy} onClick={onClose}>
                Close
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

// ---- Rules ----

function RulesModal({
  projectId,
  account,
  folders,
  categories,
  onClose,
  onRan
}: {
  projectId: string
  account: MailAccountView
  folders: MailFolder[]
  categories: MailCategory[]
  onClose: () => void
  onRan: (r: MailRulesResult) => void
}) {
  const [rules, setRules] = useState<Partial<MailRule>[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState('')
  const moveTargets = useMemo(() => folders.filter((f) => f.selectable && f.special !== 'inbox'), [folders])
  useEffect(() => {
    api
      .mailRules(projectId, account.id)
      // Each rule as conditions and actions (a rule from before them reads as one of each).
      .then((list) => setRules(list.map((r) => ({ ...r, conditions: ruleConditions(r), actions: ruleActions(r) }))))
      .catch((e) => {
        setError(errorText(e))
        setRules([])
      })
  }, [account.id])
  const edit = (i: number, patch: Partial<MailRule>) => setRules((list) => list!.map((r, j) => (j === i ? { ...r, ...patch } : r)))
  const save = async (): Promise<boolean> => {
    setError('')
    setDone('')
    try {
      setRules(
        await api.mailSetRules(
          projectId,
          account.id,
          (rules ?? []).filter((r) => (r.conditions ?? []).some((c) => c.contains.trim()))
        ).then((list) => list.map((r) => ({ ...r, conditions: ruleConditions(r), actions: ruleActions(r) })))
      )
      return true
    } catch (e) {
      setError(errorText(e))
      return false
    }
  }
  return (
    <div className="modal-backdrop" onMouseDown={() => !busy && onClose()}>
      <div className="modal modal-wide mail-modal mail-rules" role="dialog" aria-modal="true" data-test="mail-rules-form" onMouseDown={(e) => e.stopPropagation()}>
        <h2>Rules for <Breakable text={account.name || account.address} /></h2>
        <p className="muted small">
          Evani.App runs these on new mail in the Inbox each time you open or refresh this tab, top to bottom (a rule set to stop keeps later rules off the mail it took). They run on this computer, not at your
          provider, so they only work while Evani.App is open. “Run rules now” also sorts the mail already in the Inbox.
        </p>
        {rules === null ? (
          <p className="muted">Loading…</p>
        ) : (
          <div className="mail-rule-list">
            {!rules.length && <p className="muted small">No rules yet.</p>}
            {rules.map((r, i) => {
              const conds = r.conditions ?? []
              const acts = r.actions ?? []
              const setConds = (list: MailRuleCondition[]) => edit(i, { conditions: list })
              const setActs = (list: MailRuleStep[]) => edit(i, { actions: list })
              return (
                <div key={r.id ?? `new${i}`} className="mail-rule mail-rule-card" data-test="mail-rule">
                  <div className="mail-rule-line">
                    <input type="checkbox" checked={r.enabled !== false} title="On" aria-label="Rule on" onChange={(e) => edit(i, { enabled: e.target.checked })} />
                    <strong>If</strong>
                    {conds.length > 1 ? (
                      <select value={r.match === 'any' ? 'any' : 'all'} onChange={(e) => edit(i, { match: e.target.value === 'any' ? 'any' : 'all' })} data-test="mail-rule-match">
                        <option value="all">all of these fit</option>
                        <option value="any">any of these fits</option>
                      </select>
                    ) : null}
                    {r.sweep && <span className="muted small">(made by Sweep)</span>}
                    <span className="spacer" />
                    <button className="icon-button small" title="Delete this rule" aria-label="Delete this rule" onClick={() => setRules(rules.filter((_, j) => j !== i))}>
                      ×
                    </button>
                  </div>
                  {conds.map((c, k) => (
                    <div key={k} className="mail-rule-line mail-rule-sub" data-test="mail-rule-cond">
                      <select value={c.field} onChange={(e) => setConds(conds.map((x, j) => (j === k ? { ...x, field: e.target.value as MailRuleField } : x)))} data-test="mail-rule-field">
                        {(Object.keys(RULE_FIELD_LABELS) as MailRuleField[]).map((f) => (
                          <option key={f} value={f}>
                            {RULE_FIELD_LABELS[f]}
                          </option>
                        ))}
                      </select>
                      <span>{c.field === 'olderThanDays' ? 'is' : 'contains'}</span>
                      <Dictate>
                        <input
                          className="mail-rule-words"
                          value={c.contains}
                          onChange={(e) => setConds(conds.map((x, j) => (j === k ? { ...x, contains: e.target.value } : x)))}
                          placeholder={c.field === 'olderThanDays' ? 'days, like 10' : 'words'}
                          data-test="mail-rule-words"
                        />
                      </Dictate>
                      {conds.length > 1 && (
                        <button className="icon-button small" title="Take this condition off" aria-label="Take this condition off" onClick={() => setConds(conds.filter((_, j) => j !== k))}>
                          ×
                        </button>
                      )}
                    </div>
                  ))}
                  <div className="mail-rule-line mail-rule-sub">
                    <button className="text-button small" data-test="mail-rule-add-cond" onClick={() => setConds([...conds, { field: 'subject', contains: '' }])} disabled={conds.length >= 10}>
                      + Condition
                    </button>
                  </div>
                  <div className="mail-rule-line">
                    <strong>Then</strong>
                  </div>
                  {acts.map((s, k) => (
                    <div key={k} className="mail-rule-line mail-rule-sub" data-test="mail-rule-step">
                      <select
                        value={s.type}
                        onChange={(e) => setActs(acts.map((x, j) => (j === k ? { type: e.target.value as MailRuleAction } : x)))}
                        data-test="mail-rule-action"
                      >
                        {(Object.keys(RULE_ACTION_LABELS) as MailRuleAction[]).map((t) => (
                          <option key={t} value={t} disabled={t !== s.type && acts.some((x) => x.type === t)}>
                            {RULE_ACTION_LABELS[t]}
                          </option>
                        ))}
                      </select>
                      {s.type === 'move' && (
                        <select value={s.folder ?? ''} onChange={(e) => setActs(acts.map((x, j) => (j === k ? { ...x, folder: e.target.value } : x)))} data-test="mail-rule-folder">
                          <option value="">pick a folder</option>
                          {moveTargets.map((f) => (
                            <option key={f.path} value={f.path}>
                              {f.path}
                            </option>
                          ))}
                        </select>
                      )}
                      {s.type === 'categorize' && (
                        <select value={s.category ?? ''} onChange={(e) => setActs(acts.map((x, j) => (j === k ? { ...x, category: e.target.value } : x)))} data-test="mail-rule-category">
                          <option value="">pick a category</option>
                          {categories.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                      )}
                      {acts.length > 1 && (
                        <button className="icon-button small" title="Take this action off" aria-label="Take this action off" onClick={() => setActs(acts.filter((_, j) => j !== k))}>
                          ×
                        </button>
                      )}
                    </div>
                  ))}
                  <div className="mail-rule-line mail-rule-sub">
                    <button
                      className="text-button small"
                      data-test="mail-rule-add-step"
                      disabled={acts.length >= (Object.keys(RULE_ACTION_LABELS) as MailRuleAction[]).length}
                      onClick={() => {
                        const free = (Object.keys(RULE_ACTION_LABELS) as MailRuleAction[]).find((t) => !acts.some((x) => x.type === t))
                        if (free) setActs([...acts, { type: free }])
                      }}
                    >
                      + Action
                    </button>
                    <span className="spacer" />
                    <label className="small mail-inline mail-rule-stop" title="Later rules leave alone the mail this rule took">
                      <input type="checkbox" checked={r.stop !== false} onChange={(e) => edit(i, { stop: e.target.checked })} /> Stop after this rule
                    </label>
                  </div>
                </div>
              )
            })}
            <div>
              <button
                className="text-button"
                data-test="mail-rule-add"
                onClick={() =>
                  setRules([
                    ...rules,
                    {
                      enabled: true,
                      field: 'fromOrSubject',
                      contains: '',
                      action: 'move',
                      conditions: [{ field: 'fromOrSubject', contains: '' }],
                      actions: [{ type: 'move' }]
                    }
                  ])
                }
              >
                + Add a rule
              </button>
            </div>
          </div>
        )}
        {done && (
          <p className="mail-done small" data-test="mail-rules-done">
            {done}
          </p>
        )}
        {error && <div className="error-line">{error}</div>}
        <div className="row end">
          <button disabled={busy} onClick={onClose}>
            Close
          </button>
          <button
            disabled={busy || rules === null}
            data-test="mail-rules-run"
            onClick={async () => {
              setBusy(true)
              try {
                if (!(await save())) return
                const r = await api.mailRunRules(projectId, account.id)
                setDone(rulesText(r))
                onRan(r)
              } catch (e) {
                setError(errorText(e))
              } finally {
                setBusy(false)
              }
            }}
          >
            {busy ? 'Running…' : 'Save and run rules now'}
          </button>
          <button
            className="primary"
            disabled={busy || rules === null}
            data-test="mail-rules-save"
            onClick={async () => {
              setBusy(true)
              if (await save()) setDone('Saved. They’ll run on new mail.')
              setBusy(false)
            }}
          >
            Save
          </button>
        </div>
      </div>
    </div>
  )
}

// A Cloudflare inbox whose domain token is missing or no longer accepted: plain words and the same
// token entry the domain's setup card uses (MailSetupEntry). It goes away by itself once mail reads again.
function InboxReconnect({ projectId, account, onDone }: { projectId: string; account: MailAccountView; onDone: (message: string) => void }) {
  const [open, setOpen] = useState(false)
  const domainId = account.cloudflare?.domainId ?? ''
  return (
    <div className="mail-reconnect" data-test="mail-inbox-reconnect">
      <div className="error-line" data-test="mail-inbox-reconnect-line">
        {INBOX_RECONNECT_LINE}{' '}
        {!open && (
          <button className="text-button" data-test="mail-inbox-reconnect-open" onClick={() => setOpen(true)}>
            Reconnect
          </button>
        )}
      </div>
      {open && domainId && (
        <MailSetupEntry
          key={domainId}
          projectId={projectId}
          autoFocus
          setup={{ kind: 'domain', id: domainId, label: account.address.split('@')[1] ?? account.address, signIn: 'cloudflare', provider: 'Cloudflare' }}
          onDone={onDone}
        />
      )}
    </div>
  )
}

// ---- Cloudflare domains (forwarding rules only) ----

function DomainsModal({ projectId, accounts, onClose }: { projectId: string; accounts: MailAccountView[]; onClose: () => void }) {
  const [domains, setDomains] = useState<CloudflareDomainView[] | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [routing, setRouting] = useState<CloudflareRouting | null>(null)
  const [domain, setDomain] = useState('')
  const [token, setToken] = useState('')
  const [address, setAddress] = useState('')
  const [forwardTo, setForwardTo] = useState(accounts[0]?.address ?? '')
  const [catchTo, setCatchTo] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const act = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    api
      .mailDomains(projectId)
      .then((d) => {
        setDomains(d)
        if (d[0]) setOpenId(d[0].id)
      })
      .catch((e) => setError(errorText(e)))
  }, [projectId])
  const open = domains?.find((d) => d.id === openId)
  // Added by an agent and still waiting for its token: nothing to ask Cloudflare yet.
  const openWaiting = !!open && !open.hasToken
  useEffect(() => {
    setRouting(null)
    if (openId && !openWaiting) void act(async () => setRouting(await api.mailRouting(projectId, openId)))
  }, [openId, openWaiting])
  return (
    <div className="modal-backdrop" onMouseDown={() => !busy && onClose()}>
      <div className="modal modal-wide mail-modal" role="dialog" aria-modal="true" data-test="mail-domains" onMouseDown={(e) => e.stopPropagation()}>
        <h2>Your own domain on Cloudflare</h2>
        <p className="small">
          Cloudflare Email Routing forwards mail sent to your domain (like hello@yourshop.com) to a mailbox you already have. For a real inbox in this tab instead, ask your
          orchestrator to add the address: it sets one up by itself (recommended). Forwarding only passes mail on: the mailbox it goes to isn’t added to this tab unless it’s
          on your own domain too.
        </p>
        {domains === null ? (
          <p className="muted">Loading…</p>
        ) : (
          <>
            {domains.length > 0 && (
              <div className="row wrap">
                {domains.map((d) => (
                  <button key={d.id} className={d.id === openId ? 'primary' : ''} onClick={() => setOpenId(d.id)}>
                    {d.domain}
                    {!d.hasToken && <span className="mail-needs-signin">Needs token</span>}
                  </button>
                ))}
              </div>
            )}
            {open && (
              <div className="mail-domain">
                {open.inbox && (
                  <p className="small mail-inbox-state" data-test="mail-domain-inbox">
                    Inbox for {open.inbox.addresses.join(', ')}: {INBOX_STATE_WORDS[open.inbox.state]}
                    {open.inbox.problem ? ` ${open.inbox.problem}` : ''}
                  </p>
                )}
                {openWaiting ? (
                  <>
                    <div className="section-title">Finish setting up {open.domain}</div>
                    <p className="muted small">
                      {open.note ? `${domainNoteLine(open.note)} ` : ''}{open.setup && open.setup.agentId !== 'user' ? `${open.setup.agentId === 'orchestrator' ? 'Your orchestrator' : 'A worker'} added it. ` : ''}Paste its Cloudflare API token (made as in “Add a domain” below)
                      to connect it.
                    </p>
                    <MailSetupEntry
                      key={open.id}
                      projectId={projectId}
                      setup={{ kind: 'domain', id: open.id, label: open.domain, signIn: 'cloudflare', provider: 'Cloudflare' }}
                      onDone={() => void api.mailDomains(projectId).then(setDomains).catch((e) => setError(errorText(e)))}
                    />
                  </>
                ) : !routing ? (
                  <p className="muted small">{busy ? 'Asking Cloudflare…' : ''}</p>
                ) : (
                  <>
                    <div className="section-title">Forwarding for {routing.domain}</div>
                    {!routing.rules.length && <p className="muted small">No addresses are forwarded yet.</p>}
                    {routing.rules.map((r) => (
                      <div key={r.id} className="mail-route">
                        <input
                          type="checkbox"
                          checked={r.enabled}
                          disabled={busy}
                          title="On"
                          onChange={(e) => act(async () => setRouting(await api.mailSetRouteEnabled(projectId, open.id, r.id, e.target.checked)))}
                        />
                        <span className="ellipsis">
                          <strong>{r.address || r.name}</strong>
                          <span className="muted"> → {r.action === 'forward' ? r.forwardTo.join(', ') : r.action === 'drop' ? 'dropped' : r.action === 'worker' && open.inbox?.addresses.includes(r.address.toLowerCase()) ? ['the inbox in this tab', ...(open.inbox.forwards?.[r.address.toLowerCase()] ?? [])].join(', ') : 'handled another way'}</span>
                        </span>
                      </div>
                    ))}
                    <form
                      className="row mail-route-add"
                      onSubmit={(e) => {
                        e.preventDefault()
                        void act(async () => {
                          setRouting(
                            await api.mailSaveRoute(projectId, open.id, {
                              address,
                              forwardTo,
                              enabled: true
                            })
                          )
                          setAddress('')
                        })
                      }}
                    >
                      <Dictate>
                        <input value={address} onChange={(e) => setAddress(e.target.value)} placeholder={`hello@${open.domain}`} />
                      </Dictate>
                      <span className="muted">→</span>
                      <Dictate>
                        <input value={forwardTo} onChange={(e) => setForwardTo(e.target.value)} placeholder="the mailbox to forward to" />
                      </Dictate>
                      <button type="submit" disabled={busy || !address.trim() || !forwardTo.trim()}>
                        Forward it
                      </button>
                    </form>
                    <p className="muted small">
                      The address you forward to must be confirmed once in Cloudflare first (Email Routing → Destination addresses; Cloudflare emails it a link).
                    </p>
                    <div className="section-title">Everything else at {routing.domain}</div>
                    <div className="row">
                      <span className="small" style={{ flex: 1 }}>
                        {routing.catchAll?.enabled && routing.catchAll.action === 'forward'
                          ? `Forwarded to ${routing.catchAll.forwardTo.join(', ')}`
                          : routing.catchAll?.enabled
                            ? 'Handled another way'
                            : 'Not forwarded (bounced)'}
                      </span>
                      <Dictate>
                        <input value={catchTo} onChange={(e) => setCatchTo(e.target.value)} placeholder="forward to…" />
                      </Dictate>
                      <button
                        disabled={busy || !catchTo.trim()}
                        onClick={() =>
                          act(async () =>
                            setRouting(
                              await api.mailSetCatchAll(projectId, open.id, {
                                enabled: true,
                                forwardTo: catchTo
                              })
                            )
                          )
                        }
                      >
                        Forward all
                      </button>
                      {routing.catchAll?.enabled && (
                        <button
                          disabled={busy}
                          onClick={() =>
                            act(async () =>
                              setRouting(
                                await api.mailSetCatchAll(projectId, open.id, {
                                  enabled: false,
                                  forwardTo: ''
                                })
                              )
                            )
                          }
                        >
                          Stop
                        </button>
                      )}
                    </div>
                  </>
                )}
                <div className="row end">
                  <button
                    className="text-button"
                    disabled={busy}
                    onClick={() =>
                      act(async () => {
                        const left = await api.mailRemoveDomain(projectId, open.id)
                        setDomains(left)
                        setOpenId(left[0]?.id ?? null)
                      })
                    }
                  >
                    Remove {open.domain} from Evani.App
                  </button>
                </div>
              </div>
            )}
            <details className="mail-help" open={!domains.length}>
              <summary>Add a domain</summary>
              <ol className="small">
                <li>
                  In Cloudflare, open your domain → <strong>Email → Email Routing</strong> and turn it on (Cloudflare adds the mail records for you).
                </li>
                <li>
                  Make an API token: <strong>My Profile → API Tokens → Create Token → Create Custom Token</strong> with <strong>Zone → Email Routing Rules → Edit</strong> and{' '}
                  <strong>Zone → Zone → Read</strong>, for this domain only.
                </li>
                <li>Paste the domain and the token here. The token is kept encrypted on this computer. Leave the token empty to use the Cloudflare key already saved on this computer, if it can manage the domain.</li>
              </ol>
              <form
                className="row"
                onSubmit={(e) => {
                  e.preventDefault()
                  void act(async () => {
                    const d = await api.mailAddDomain(projectId, domain, token)
                    setDomains([...(domains ?? []), d])
                    setOpenId(d.id)
                    setDomain('')
                    setToken('')
                  })
                }}
              >
                <Dictate>
                  <input value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="yourdomain.com" style={{ flex: 1 }} />
                </Dictate>
                <Dictate>
                  <input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="Cloudflare API token (or leave empty to use the saved key)" autoComplete="off" style={{ flex: 1 }} />
                </Dictate>
                <button type="submit" disabled={busy || !domain.trim()}>
                  Add domain
                </button>
              </form>
            </details>
          </>
        )}
        {error && <div className="error-line">{error}</div>}
        <div className="row end">
          <button onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  )
}
