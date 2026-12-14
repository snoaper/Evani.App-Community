// Settings ("Design 1: sidebar of groups", docs/concepts/settings/): a
// full-window panel with a slim header (title, close), a sidebar on the left
// (the search box, then the 8 groups with a one-line description each, and For
// developers kept apart at the bottom; a strip along the top when the window is
// narrow), and the chosen group's cards on the right, careful actions last.
// Everything is visible: there is no Advanced switch. Every change saves
// straight away (switches and lists at once, typed values when you leave the
// box or press Enter). The groups, the cards, every setting's plain wording,
// the old section names ("vibedeck:open-settings" with { tab, setting }) and
// the search live in shared/settingsSections.ts.

import { GoogleSettings } from './GoogleSetup'
import { Fragment, lazy, Suspense, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { AppState, Project, Settings } from '../../../shared/types'
import { modelChoices } from '../../../shared/modelToggles'
import { useProviderAccounts } from '../providerStore'
import { useModelProviders } from '../modelProviderStore'
import { workerModelChoices, workerModelFor } from '../../../shared/projectAccounts'
import ModelsRefreshRow from './ModelsRefreshRow'
import { useModelToggles } from '../modelCatalogStore'
import { WORKER_MODELS, userRoster, workerPolicyOf, workerRunOf, type WorkerModel, type WorkerPolicy } from '../../../shared/workers'
import { api, errorText } from '../util'
import { bindSettingsWindow } from '../settingsWindow'
import UsageValuePanel from './UsageValuePanel'
import AccountsPanel from './AccountsPanel'
import XSettingsPanel from './XSettingsPanel'
import PromptEngineerSettings, { type EngineerPart } from './PromptEngineerSettings'
import ResearchSourcesSettings from './ResearchSourcesSettings'
import { LessonListRow, LessonMemoryRow } from './LessonMemorySettings'
import TabsSettings from './TabsSettings'
import { ShortcutSettings } from './ClaudeStatus'
import UpdateSettings from './UpdateSettings'
import RecoverSettings from './RecoverSettings'
import VersionSyncSettings from './VersionSyncSettings'
import LicenceCredits from './LicenceCredits'
import HowWeKnowSettings from './HowWeKnowSettings'
import { SettingGroup, SettingRow, SettingsProjectContext, Toggle, controlId } from './SettingRow'
import { MAX_ASK_MAX_WAIT_MINUTES, askMaxWaitMinutes } from '../../../shared/askUser'
import { QQ_ROUNDS_MAX, QQ_ROUNDS_MIN, qqRoundsOf } from '../../../shared/qqLoop'
import type { QQReviewSettings } from '../../../shared/qqReviewKinds'
import { QQCodeReviewerRow, QQVisualReviewRow } from './QQReviewSettings'
import { webSearchOn } from '../../../shared/webSearch'
import { timeSplitOn } from '../../../shared/timeSplit'
import { directWorkOn } from '../../../shared/directProjectWork'
import { appHeartbeatOn, HEARTBEAT_MORE } from '../../../shared/appHeartbeat'
import { TAB_USAGE_NOTE } from '../../../shared/tabUsage'
import { smoothDesktopOn } from '../../../shared/smoothDesktop'
import { strayConsolesOn } from '../../../shared/strayConsoles'
import { safeguardRetryOn } from '../../../shared/safeguardRetry'
import { twoSendButtonsOn } from '../../../shared/twoSendButtons'
import { COLD_SEND_OPTIONS, coldSendActionOf, type ColdSendAction } from '../../../shared/coldCompact'
import { COST_UNIT_OPTIONS, costUnitOf, type CostUnit } from '../../../shared/cacheWarmth'
import { chatOpenInlineOn } from '../../../shared/chatEmbeds'
import { THREAD_CHECK_MINUTES, stuckWorkOn, threadChecksOf } from '../../../shared/keepGoalMoving'
import { REPLY_DETAIL_OPTIONS, replyDetailOf, type ReplyDetail } from '../../../shared/replyDetail'
import { HANDOFF_SEND_OPTIONS, handoffSendModeOf, type HandoffSendMode } from '../../../shared/handoff'
import {
  MAX_AUTO_PAUSE_PERCENT,
  MAX_SHRINK_THRESHOLD,
  MIN_AUTO_PAUSE_PERCENT,
  MIN_SHRINK_THRESHOLD,
  autoPauseOf,
  shrinkSettingsOf
} from '../../../shared/shrink'
import {
  SETTINGS_SECTIONS,
  crumbOf,
  filterSettings,
  matchCounts,
  sectionForTab,
  settingEntry,
  settingForTab,
  type LegacySettingsTab,
  type SettingEntry,
  type SettingsSection
} from '../../../shared/settingsSections'
import Dictate from './Dictate'
import { TIDY_CHOICES, tidyLabel, tidyPercentOf } from '../../../shared/autoTidy'
import { busyCardOn } from '../../../shared/busyCard'
import { MAX_BUDGET_PERCENT, MIN_BUDGET_PERCENT, budgetPercentOf, normalizeBudgetPercent } from '../../../shared/resourceBudget'
import { helperLimits, type HelperLimits } from '../../../shared/helperLimits'
import { AwaySettingsRows } from './AwayControls'
import GraphicsSetting from './GraphicsSetting'
import RtxSetting from './RtxSetting'
import DailyCreditLimitSettings from './DailyCreditLimitSettings'
import ComputerQueueSettings from './ComputerQueueSettings'
import CrashReportSetting from './CrashReportSetting'
import ThemeSetting from './ThemeSetting'
import TutorialsSetting from './TutorialsSetting'
import HelperSetting from './HelperSetting'
import SafetySettings from './SafetySettings'
import AdminPromptsSettings from './AdminPromptsSettings'
import DesktopControlSettings from './DesktopControlSettings'
import BrowserSitesSetting from './BrowserSitesSetting'
import BrowserAgentPolicySetting from './BrowserAgentPolicySetting'
import DiskCleanupSettings from './DiskCleanupSettings'
import AntivirusHealthSettings from './AntivirusHealthSettings'
import LinkMovedNote from './LinkMovedNote'
import { ADDIN_FIELDS, ADDIN_TEXT, addinsOf, type AddinId, type AddinSettings } from '../../../shared/addins'

interface Props {
  settings: Settings
  onChange: (state: AppState) => void
  onClose: () => void
  initialTab?: SettingsTab // open on this group (old section names and aliases still work)
  initialSetting?: string // and scroll to and highlight this setting (a SETTINGS_INDEX id)
  voiceNotice?: string // why Voice was opened (e.g. dictation needs the model)
  // The project on screen (its scope chips, Worker models, X account, safety guide ...).
  project?: { id: string; name: string; workerModels?: WorkerPolicy; accountId?: string; accountPin?: string; workerAccount?: string; workerModel?: string; chatProvider?: string; chatProviderModel?: string; geminiWorkers?: import('../../../shared/geminiWorker').ProjectGemini }
  projects?: Project[] // every project (Settings › Tabs › One project)
}

// What "vibedeck:open-settings" may ask for: a group, an old section name or an alias.
export type SettingsTab = LegacySettingsTab | SettingsSection | string

const LAST_SECTION_KEY = 'settingsSection'

// Loaded only when their group is opened.
const VoiceSettings = lazy(() => import('./VoiceSettings'))
const KeysPanel = lazy(() => import('./KeysPanel'))
const PasswordsPanel = lazy(() => import('./PasswordsPanel'))
const GitHubSettings = lazy(() => import('./GitHubSettings'))
const EvaniLibrarySettings = lazy(() => import('./EvaniLibrarySettings'))
const EvaniAccountSettings = lazy(() => import('./EvaniAccountSettings'))
const MailAssistSettings = lazy(() => import('./MailAssistSettings'))
const EvaniPlusSettings = lazy(() => import('./EvaniPlusSettings'))
const PremiumSettings = lazy(() => import('./PremiumSettings'))
const LocalModelsSettings = lazy(() => import('./LocalModelsSettings'))

// The prompt engineer's rows, which its own panel draws.
const PE_PARTS: Record<string, EngineerPart> = { promptEngineer: 'toggle', glossary: 'glossary' }

// Where Settings opens: the group (and setting) asked for, else the last group
// used (old section names are mapped), else Accounts & plan.
function startAt(tab?: string, setting?: string): { section: SettingsSection; setting?: string } {
  const asked = settingForTab(tab)
  const entry = setting ? settingEntry(setting) : undefined
  if (asked) return { section: asked.section, setting: setting ?? asked.setting }
  if (entry) return { section: entry.section, setting: entry.id }
  let last: string | null = null
  try {
    last = localStorage.getItem(LAST_SECTION_KEY)
  } catch {
    // no storage
  }
  return { section: sectionForTab(last) ?? 'accounts' }
}

export default function SettingsDialog({ settings, onChange, onClose, initialTab, initialSetting, voiceNotice, project, projects }: Props) {
  const [computerUse, setComputerUse] = useState(settings.computerUse)
  // Browser-tab pages in a process of their own (src/main/browserHostCore.ts); unset: on.
  const [browserOwnProcess, setBrowserOwnProcess] = useState(settings.browserOwnProcess !== false)
  // Workers' CPU cap and quiet priorities (src/main/smoothDesktop.ts); unset: on.
  const [smoothDesktop, setSmoothDesktop] = useState(smoothDesktopOn(settings))
  // Save power (src/shared/savePower.ts); unset: off.
  const [savePower, setSavePower] = useState(settings.savePower === true)
  // Empty project console windows hidden (src/main/strayConsole.ts); unset: on.
  const [hideStrayConsoles, setHideStrayConsoles] = useState(strayConsolesOn(settings))
  const [webSearch, setWebSearch] = useState(webSearchOn(settings))
  // "Where time goes" (src/shared/timeSplit.ts); unset: on.
  const [timeSplit, setTimeSplit] = useState(timeSplitOn(settings))
  const [directWork, setDirectWork] = useState(directWorkOn(settings))
  // "Learn from earlier jobs" (src/shared/lessonMemory.ts); unset: off.
  const [lessonMemory, setLessonMemory] = useState(settings.lessonMemory === true)
  // "Count this copy as in use" (src/shared/appHeartbeat.ts); unset: on.
  const [heartbeat, setHeartbeat] = useState(appHeartbeatOn(settings))
  // Trying again by itself after a safety-check stop (src/shared/safeguardRetry.ts); unset: on.
  const [safeguardRetry, setSafeguardRetry] = useState(safeguardRetryOn(settings))
  // Two send buttons in the message box (src/shared/twoSendButtons.ts); off unless on.
  const [twoSend, setTwoSend] = useState(twoSendButtonsOn(settings))
  // What the AI shows in the chat opens there by itself (src/shared/chatEmbeds.ts); on unless off.
  const [openInline, setOpenInline] = useState(chatOpenInlineOn(settings))
  const [fullAccess, setFullAccess] = useState(settings.fullAccess !== false)
  // "Keep the goal moving" (src/shared/keepGoalMoving.ts); unset: on, every 20 minutes.
  const [fixesStuck, setFixesStuck] = useState(stuckWorkOn(settings))
  const [threadChecks, setThreadChecks] = useState(threadChecksOf(settings).on)
  const [threadCheckMinutes, setThreadCheckMinutes] = useState(threadChecksOf(settings).minutes)
  // Threads grouped by topic (src/shared/threadTopics.ts); unset: on.
  const [byTopic, setByTopic] = useState(settings.threadGrouping !== 'request')
  const [claudePath, setClaudePath] = useState(settings.claudePath ?? '')
  const [projectsRoot, setProjectsRoot] = useState(settings.projectsRoot)
  const [promptEngineer, setPromptEngineer] = useState(!!settings.promptEngineer)
  const [askWait, setAskWait] = useState(String(askMaxWaitMinutes(settings)))
  const [qqRounds, setQqRounds] = useState(String(qqRoundsOf(settings.qqRounds)))
  const [replyDetail, setReplyDetail] = useState<ReplyDetail>(replyDetailOf(settings))
  // A message after the saved context expired: ask, shorten first, or just send (src/shared/coldCompact.ts).
  const [coldSend, setColdSend] = useState<ColdSendAction>(coldSendActionOf(settings))
  // How the expired-saved-context notice names its cost: this week's plan usage or API price (src/shared/cacheWarmth.ts).
  const [costUnit, setCostUnit] = useState<CostUnit>(costUnitOf(settings))
  const [handoffSend, setHandoffSend] = useState<HandoffSendMode>(handoffSendModeOf(settings))
  // Short notes before a pause, and pausing near the plan limit (src/shared/shrink.ts).
  const [shrinkOn, setShrinkOn] = useState(shrinkSettingsOf(settings).enabled)
  const [shrinkK, setShrinkK] = useState(String(Math.round(shrinkSettingsOf(settings).threshold / 1000)))
  const [autoPauseOn, setAutoPauseOn] = useState(autoPauseOf(settings).enabled)
  const [autoPercent, setAutoPercent] = useState(String(autoPauseOf(settings).percent))
  // Tidying long orchestrator chats (src/shared/autoTidy.ts): 0 is off.
  const [tidyPercent, setTidyPercent] = useState(tidyPercentOf(settings))
  // How much of the PC's RAM, CPU and GPU agents' work may use before Evani.App asks you (src/shared/resourceBudget.ts).
  const [budgetPercent, setBudgetPercent] = useState(String(budgetPercentOf(settings)))
  const [limits, setLimits] = useState(() => helperLimits(settings.helperLimits))
  // The busy-computer card (src/shared/busyCard.ts): on unless turned off here.
  const [busyCard, setBusyCard] = useState(busyCardOn(settings))
  // The usage and quality add-ins (src/shared/addins.ts): all on unless turned off.
  const [addins, setAddins] = useState<AddinSettings>(addinsOf(settings))
  const [start] = useState(() => startAt(initialTab, initialSetting))
  const [section, setSection] = useState<SettingsSection>(start.section)
  const [query, setQuery] = useState('')
  const [flash, setFlash] = useState<string | null>(start.setting ?? null) // a setting to scroll to and highlight
  const [saveError, setSaveError] = useState('')
  const bodyRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)

  // Saved straight away; the app state comes back with the change in it.
  const save = async (patch: Partial<Settings>) => {
    setSaveError('')
    try {
      onChange(await api.setSettings(patch))
    } catch (e) {
      setSaveError(errorText(e))
    }
  }

  const saveQQReview = (next: QQReviewSettings) => void api.setSettings({ qqReview: next }).then(onChange)
  // Typed values (folders, minutes, percents) save when you leave the box, press Enter or close Settings.
  const pending = (): Partial<Settings> => {
    const patch: Partial<Settings> = {}
    const path = claudePath.trim()
    if (path !== (settings.claudePath ?? '')) patch.claudePath = path
    const root = projectsRoot.trim() || settings.projectsRoot
    if (root !== settings.projectsRoot) patch.projectsRoot = root
    const wait = askMaxWaitMinutes({ askUserMaxWaitMinutes: Number(askWait) })
    if (wait !== askMaxWaitMinutes(settings)) patch.askUserMaxWaitMinutes = wait
    const rounds = qqRoundsOf(Number(qqRounds))
    if (rounds !== qqRoundsOf(settings.qqRounds)) patch.qqRounds = rounds
    const budget = normalizeBudgetPercent(budgetPercent)
    if (budget !== budgetPercentOf(settings)) patch.resourceBudgetPercent = budget
    const savedLimits = helperLimits(settings.helperLimits)
    const nextLimits = helperLimits(limits)
    if (JSON.stringify(savedLimits) !== JSON.stringify(nextLimits)) patch.helperLimits = nextLimits
    const shrink = shrinkSettingsOf({ shrinkBeforePause: shrinkOn, shrinkThreshold: Number(shrinkK) * 1000 })
    if (shrink.threshold !== shrinkSettingsOf(settings).threshold) patch.shrinkThreshold = shrink.threshold
    const pause = autoPauseOf({ autoPauseUsage: autoPauseOn, autoPausePercent: Number(autoPercent) })
    if (pause.percent !== autoPauseOf(settings).percent) patch.autoPausePercent = pause.percent
    return patch
  }
  const commit = () => {
    const patch = pending()
    // Show what was kept (a value out of range is brought inside it).
    setProjectsRoot(patch.projectsRoot ?? (projectsRoot.trim() || settings.projectsRoot))
    setAskWait(String(patch.askUserMaxWaitMinutes ?? askMaxWaitMinutes({ askUserMaxWaitMinutes: Number(askWait) })))
    setQqRounds(String(patch.qqRounds ?? qqRoundsOf(Number(qqRounds))))
    setBudgetPercent(String(patch.resourceBudgetPercent ?? normalizeBudgetPercent(budgetPercent)))
    setLimits(helperLimits(limits))
    setShrinkK(String(Math.round((patch.shrinkThreshold ?? shrinkSettingsOf({ shrinkThreshold: Number(shrinkK) * 1000 }).threshold) / 1000)))
    setAutoPercent(String(patch.autoPausePercent ?? autoPauseOf({ autoPausePercent: Number(autoPercent) }).percent))
    if (Object.keys(patch).length) void save(patch)
  }
  const commitKeys = {
    onBlur: commit,
    onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        commit()
      }
    }
  }
  const close = () => {
    const patch = pending()
    if (Object.keys(patch).length) void save(patch)
    onClose()
  }

  // Asked for another group or setting while open (e.g. "Hey Evani, open the accounts settings").
  const firstAsk = useRef(true)
  useEffect(() => {
    if (firstAsk.current) {
      firstAsk.current = false
      return
    }
    const asked = initialTab || initialSetting ? startAt(initialTab, initialSetting) : undefined
    if (asked) {
      setQuery('')
      setSection(asked.section)
      setFlash(asked.setting ?? null)
    }
  }, [initialTab, initialSetting])

  // Remember the last group for next time.
  useEffect(() => {
    try {
      localStorage.setItem(LAST_SECTION_KEY, section)
    } catch {
      // not remembered
    }
  }, [section])

  // A new group starts at the top.
  useEffect(() => {
    if (!flash) bodyRef.current?.scrollTo({ top: 0 })
  }, [section])

  // Esc closes (after clearing the search, if you're typing in it). Fields that
  // use Esc themselves (the push-to-talk recorder) mark it handled.
  const latest = useRef({ query, onClose: close })
  latest.current = { query, onClose: close }
  useEffect(() => {
    if (dialogRef.current && searchRef.current) return bindSettingsWindow(dialogRef.current, searchRef.current, () => latest.current, () => setQuery(''))
  }, [])

  // Scroll to the setting a search result or a link pointed at (some panels load lazily, so look for a moment).
  useEffect(() => {
    if (!flash) return
    let tries = 0
    let timer: ReturnType<typeof setTimeout>
    const look = () => {
      const el = bodyRef.current?.querySelector<HTMLElement>(`[data-setting="${CSS.escape(flash)}"]`)
      if (el) {
        el.scrollIntoView({ block: 'center' })
        el.classList.remove('set-flash')
        void el.offsetWidth
        el.classList.add('set-flash')
        setFlash(null)
      } else if (tries++ < 40) timer = setTimeout(look, 50)
      else setFlash(null)
    }
    look()
    return () => clearTimeout(timer)
  }, [flash, section])

  const go = (to: SettingsSection, settingId?: string) => {
    setQuery('')
    setSection(to)
    setFlash(settingId ?? null)
  }

  const matches = useMemo(() => filterSettings(query), [query])
  const counts = matchCounts(matches)
  const searching = query.trim().length > 0

  const awayRows = () => <AwaySettingsRows />
  // One add-in's switch, with the proposal's wording (src/shared/addins.ts).
  const addinRow = (id: AddinId, more: ReactNode) => (
    <SettingRow id={ADDIN_FIELDS[id]} label={ADDIN_TEXT[id].label} description={ADDIN_TEXT[id].description} more={more}>
      <Toggle
        id={ADDIN_FIELDS[id]}
        checked={addins[id]}
        onChange={(on) => {
          setAddins({ ...addins, [id]: on })
          void save({ [ADDIN_FIELDS[id]]: on } as Partial<Settings>)
        }}
      />
    </SettingRow>
  )
  // The rows drawn here, by their SETTINGS_INDEX id (groups and search both use them).
  const limitRow = (id: string, key: keyof HelperLimits, unit: string) => (
    <SettingRow id={id} more="Set zero to switch this limit off. The limits apply to managed helpers across accounts, including restarts and continuations. Usage limits are checked as reports arrive, so an in-flight call can take usage over the threshold.">
      <input id={controlId(id)} type="number" min={0} step={key === 'dollars' ? 0.01 : 1}
        value={limits[key] || ''} placeholder="Off"
        onChange={e => setLimits({ ...limits, [key]: Number(e.target.value) })} {...commitKeys} />
      <span className="set-unit">{unit}</span>
    </SettingRow>
  )

  const rows: Record<string, () => ReactNode> = {
    projectsRoot: () => (
      <SettingRow
        id="projectsRoot"
        more="Each project can only write files inside its own folder: anything outside it stops and asks you first (unless Full computer access is on)."
      >
        <Dictate>
          <input id={controlId('projectsRoot')} value={projectsRoot} onChange={(e) => setProjectsRoot(e.target.value)} {...commitKeys} spellCheck={false} />
        </Dictate>
      </SettingRow>
    ),
    claudePath: () => (
      <SettingRow id="claudePath">
        <Dictate>
          <input
            id={controlId('claudePath')}
            value={claudePath}
            onChange={(e) => setClaudePath(e.target.value)}
            {...commitKeys}
            placeholder="claude (from PATH)"
            spellCheck={false}
          />
        </Dictate>
      </SettingRow>
    ),
    webSearch: () => (
      <SettingRow
        id="webSearch"
        more="A simple yes or no for every agent: the orchestrator, its workers (also on other accounts), EVANI AI and chats started from your phone. When off, they can’t search the web or read web pages, and say so if asked to. It applies from the next step of a running chat. Anything else they do, such as the Browser tab or your own MCP servers, is not changed."
      >
        <Toggle id="webSearch" checked={webSearch} onChange={(on) => { setWebSearch(on); void save({ webSearch: on }) }} />
      </SettingRow>
    ),
    directProjectWork: () => (
      <SettingRow
        id="directProjectWork"
        more="When you send a request straight to a project, the same chat can inspect files, make changes and run checks. Confirmed briefs, selected workers and requested reviews keep their usual workflow. Your permission settings still apply."
      >
        <Toggle id="directProjectWork" checked={directWork} onChange={(on) => { setDirectWork(on); void save({ directProjectWork: on }) }} />
      </SettingRow>
    ),
    timeSplit: () => (
      <SettingRow
        id="timeSplit"
        more="Each thread then shows a short line such as “12 min: model 5 min, tools 4 min, waiting on you 2 min”, and the Costs tab shows the last 7 or 30 days. Only times, tool names and counts are kept, never what was said or which files were touched. It stays on this PC, in Evani.App’s own data folder, and anything older than 30 days is deleted. Off: nothing new is recorded."
      >
        <Toggle id="timeSplit" checked={timeSplit} onChange={(on) => { setTimeSplit(on); void save({ timeSplit: on }) }} />
      </SettingRow>
    ),
    appHeartbeat: () => (
      <SettingRow id="appHeartbeat" more={HEARTBEAT_MORE}>
        <Toggle id="appHeartbeat" checked={heartbeat} onChange={(on) => { setHeartbeat(on); void save({ appHeartbeat: on }) }} />
      </SettingRow>
    ),
    chatOpenInline: () => (
      <SettingRow
        id="chatOpenInline"
        more="When the AI wants you to look at something (a picture, a video, a 3D model, a web page, a note, a PDF or a file), it shows it right in the chat, full width under its message. With this on it opens by itself; off, it waits behind a button. Either way, once you scroll it out of view it closes to keep Evani.App light, and a click opens it again. Each one also has Open in tab. Evani.App keeps its own copy for as long as the chat is kept; web pages are shown locked down and muted."
      >
        <Toggle id="chatOpenInline" checked={openInline} onChange={(on) => { setOpenInline(on); void save({ chatOpenInline: on }) }} />
      </SettingRow>
    ),
    twoSendButtons: () => (
      <SettingRow
        id="twoSendButtons"
        more="With this on, the chat’s message box has two round send buttons instead of the ✨ switch. The pink one sends your message straight to the orchestrator; the blue one sends it via the prompt engineer first, so you confirm a brief. Whichever you press decides for that message only. Enter sends straight; Ctrl+Shift+Enter (⌘⇧Enter on a Mac) sends via the prompt engineer, and adding Alt queues it while the agent is working. Your ✨ choice is kept for when you turn this off."
      >
        <Toggle id="twoSendButtons" checked={twoSend} onChange={(on) => { setTwoSend(on); void save({ twoSendButtons: on }) }} />
      </SettingRow>
    ),
    safeguardRetry: () => (
      <SettingRow
        id="safeguardRetry"
        more="Sometimes Claude’s safety check stops an ordinary message. When this is on, Evani.App waits a few seconds, starts a new session that keeps a short summary of the chat, and sends the stopped message again exactly as it was. If it’s stopped again, you get the usual card with its choices. It never changes the model, and the previous conversation stays in the Transcript. A worker that is stopped this way gets one fresh start with the same task."
      >
        <Toggle id="safeguardRetry" checked={safeguardRetry} onChange={(on) => { setSafeguardRetry(on); void save({ safeguardRetry: on }) }} />
      </SettingRow>
    ),
    replyDetail: () => (
      <SettingRow
        id="replyDetail"
        description={REPLY_DETAIL_OPTIONS.find((o) => o.value === replyDetail)?.description}
        more="How much the orchestrator writes back in the chat, and how much EVANI AI says aloud. Questions, problems and decisions for you are always included."
      >
        <select id={controlId('replyDetail')} value={replyDetail} onChange={(e) => { const v = e.target.value as ReplyDetail; setReplyDetail(v); void save({ replyDetail: v }) }}>
          {REPLY_DETAIL_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </SettingRow>
    ),
    coldSendAction: () => (
      <SettingRow
        id="coldSendAction"
        description={COLD_SEND_OPTIONS.find((o) => o.value === coldSend)?.description}
        more="A chat only stays ready for a while (an hour on accounts that have a 1-hour window, 5 minutes on those that don’t). Come back after that and your next message makes the AI read the whole conversation again, which uses a lot of your usage. Compacting sums up the earlier conversation so the chat carries on with less to resend. Ask me: a pop-up above the message box offers Compact chat first (your message is sent right after, exactly as typed) or sends it as it is. Compact automatically: it always compacts first. Just send: never asks and never compacts. Compacting only replaces the long history for the AI; you can still scroll back through the whole chat on screen. Chats on another provider are never compacted this way."
      >
        <select id={controlId('coldSendAction')} value={coldSend} onChange={(e) => { const v = e.target.value as ColdSendAction; setColdSend(v); void save({ coldSendAction: v }) }}>
          {COLD_SEND_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </SettingRow>
    ),
    costUnit: () => (
      <SettingRow
        id="costUnit"
        description={COST_UNIT_OPTIONS.find((o) => o.value === costUnit)?.description}
        more="When a chat’s saved context has expired, a note above the message box says what your next message will cost to re-read the conversation. Share of this week’s plan usage: on a plan, it names an estimated share of this week’s usage allowance, worked out from how your plan’s usage has moved against what this computer sent (labelled as an estimate; before enough use has been measured it uses a typical rate and says roughly). API price: the note names dollars at API list prices. Where no plan is known it always shows dollars."
      >
        <select id={controlId('costUnit')} value={costUnit} onChange={(e) => { const v = e.target.value as CostUnit; setCostUnit(v); void save({ costUnit: v }) }}>
          {COST_UNIT_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </SettingRow>
    ),
    modelList: () => <ModelsRefreshRow settings={settings} onChange={onChange} />,
    workerModels: () => <WorkerModelsRow project={project} onChange={onChange} />,
    // "I'm away" (AwayControls.tsx): the switch, the slider and the wait, saved straight away.
    // One block for all three (search shows it once).
    away: awayRows,
    awayLevel: awayRows,
    awayWait: awayRows,
    awayLessons: awayRows,
    researchSources: () => <ResearchSourcesSettings project={project} />,
    lessonMemory: () => <LessonMemoryRow on={lessonMemory} onSave={(on) => { setLessonMemory(on); void save({ lessonMemory: on }) }} />,
    lessonList: () => <LessonListRow project={project} on={lessonMemory} />,
    askWait: () => (
      <SettingRow
        id="askWait"
        more="When a thread is stuck it can ask you a question (it shows above the usage meter, as a notification and in the chat). If it chose to wait for your answer, it waits this long, then carries on without it; your answer still reaches it later. This is separate from “I'm away” (above): while you're away, its “Wait before deciding for you” can answer the question for you sooner, if that wait is shorter than this one."
      >
        <input
          id={controlId('askWait')}
          type="number"
          min={1}
          max={MAX_ASK_MAX_WAIT_MINUTES}
          value={askWait}
          onChange={(e) => setAskWait(e.target.value)}
          {...commitKeys}
        />
        <span className="set-unit">minutes</span>
      </SettingRow>
    ),
    qqVisualReview: () => (
      <QQVisualReviewRow settings={settings} save={saveQQReview} />
    ),
    qqCodeReviewer: () => (
      <QQCodeReviewerRow settings={settings} save={saveQQReview} />
    ),
    qqRounds: () => (
      <SettingRow
        id="qqRounds"
        more="For new jobs with QQloop ticked in the prompt engineer: each runs up to this many rounds, stopping early when review passes. This setting does not switch any review on. A job's own − / + overrides it."
      >
        <input id={controlId('qqRounds')} type="number" min={QQ_ROUNDS_MIN} max={QQ_ROUNDS_MAX} value={qqRounds} onChange={(e) => setQqRounds(e.target.value)} {...commitKeys} />
        <span className="set-unit">rounds</span>
      </SettingRow>
    ),
    helperParallel: () => limitRow('helperParallel', 'parallel', 'helpers'),
    helperMinutes: () => limitRow('helperMinutes', 'minutes', 'min'),
    helperTokens: () => limitRow('helperTokens', 'tokens', 'tokens'),
    helperDollars: () => limitRow('helperDollars', 'dollars', 'USD'),
    resourceBudget: () => (
      <SettingRow
        id="resourceBudget"
        more={`Work that Evani.App's agents start should keep your whole computer under this share of its memory, processor and graphics card (default 80%), so a busy project never makes it slow down or crash. Agents check how much room is free before heavy work and ask you first if they need more. While memory is above it, new heavy jobs (tests, builds, renders) wait in the computer queue instead of starting; one always runs, so nothing waits forever. If your computer goes over it for about half a minute because of their jobs, Evani.App asks whether you would like to pause any of them; nothing is stopped without your click. From ${MIN_BUDGET_PERCENT} to ${MAX_BUDGET_PERCENT}.`}
      >
        <input id={controlId('resourceBudget')} type="number" min={MIN_BUDGET_PERCENT} max={MAX_BUDGET_PERCENT} value={budgetPercent} onChange={(e) => setBudgetPercent(e.target.value)} {...commitKeys} />
        <span className="set-unit">% of RAM, CPU and GPU</span>
      </SettingRow>
    ),
    busyCard: () => (
      <SettingRow
        id="busyCard"
        more={
          <>
            <p>
              When the jobs your projects started keep your computer above the limit above for about half a minute, Evani.App can ask
              whether you would like to pause some of them. That card shows at most once every 12 hours, however busy the computer
              stays, and nothing is paused unless you click.
            </p>
            <p>Turned off, the card never shows, Evani.App never pauses jobs on its own, and your jobs simply carry on.</p>
          </>
        }
      >
        <Toggle id="busyCard" checked={busyCard} onChange={(on) => { setBusyCard(on); void save({ busyCardOff: !on }) }} />
      </SettingRow>
    ),
    handoffSend: () => (
      <SettingRow
        id="handoffSend"
        more={
          <>
            When you write to a project about something that belongs to another one, its orchestrator can offer a “Send to …” button.
            Clicking it sends your message and pictures to that project: straight away (it starts that project's orchestrator if needed,
            and waits its turn if it's busy), or into that project's message box for you to check and send. Nothing is sent until you
            click. Orchestrators offer this once they've restarted after the next Restart &amp; update.
          </>
        }
      >
        <select id={controlId('handoffSend')} value={handoffSend} onChange={(e) => { const v = e.target.value as HandoffSendMode; setHandoffSend(v); void save({ handoffSend: v }) }}>
          {HANDOFF_SEND_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </SettingRow>
    ),
    tidyPercent: () => (
      <SettingRow
        id="tidyPercent"
        more={
          <>
            <p>
              Every message re-sends the whole conversation, so a long orchestrator chat makes every turn cost more. Once a chat is this
              full, Evani.App tidies it at the end of a turn: Claude Code compacts it into a summary that keeps the goal, open threads and
              their ids, pending decisions, your preferences, the plan and recent results. The chat says “Tidied the conversation: 412k →
              38k tokens”.
            </p>
            <p>
              It only tidies while the chat is idle and its prompt cache is still warm (so writing the summary is cheap), never while an
              agent's report is on its way in or Evani.App is pausing, and at most once every 30 minutes. Each project can set its own
              level in the chat's ⋯ menu, which also has “New conversation with handoff”.
            </p>
          </>
        }
      >
        <select id={controlId('tidyPercent')} value={String(tidyPercent)} onChange={(e) => { const v = Number(e.target.value); setTidyPercent(v); void save({ tidyPercent: v }) }}>
          {TIDY_CHOICES.map((p) => (
            <option key={p} value={String(p)}>
              {tidyLabel(p)}
            </option>
          ))}
        </select>
      </SettingRow>
    ),
    shrinkBeforePause: () => (
      <SettingRow
        id="shrinkBeforePause"
        more={
          <>
            <p>
              When Evani.App pauses work near your plan limit until it resets, every resumed conversation would otherwise re-send
              everything it has read, at the full price, because its cache has gone by then. A few long ones can use
              several percent of a 5-hour session in a couple of minutes.
            </p>
            <p>
              So, just before that pause, each agent with a long conversation writes a short handoff note (its goal, what's done, what's
              left, key files and the next step), and long orchestrator chats are compacted. Afterwards a fresh agent starts from the note
              instead. If a note or a compaction doesn't work out in time, that conversation carries on the usual way. Restart &amp; update
              and Pause all and quit don't write notes or compact: they save every conversation within seconds and carry on from it.
            </p>
          </>
        }
      >
        <Toggle id="shrinkBeforePause" checked={shrinkOn} onChange={(on) => { setShrinkOn(on); void save({ shrinkBeforePause: on }) }} />
        <span className="set-unit">over</span>
        <input
          type="number"
          aria-label="Only for conversations longer than this many thousand tokens"
          min={MIN_SHRINK_THRESHOLD / 1000}
          max={MAX_SHRINK_THRESHOLD / 1000}
          step={10}
          value={shrinkK}
          disabled={!shrinkOn}
          onChange={(e) => setShrinkK(e.target.value)}
          {...commitKeys}
        />
        <span className="set-unit">k tokens</span>
      </SettingRow>
    ),
    autoPauseUsage: () => (
      <SettingRow
        id="autoPauseUsage"
        more={
          <>
            <p>
              When a Claude account reaches this share of its 5-hour session or its weekly limit, Evani.App pauses that account's
              projects at a safe point (other accounts carry on): agents finish the step they're on, long ones save short notes, and long
              chats compact, using a little of what's left. Messages you send meanwhile are held.
            </p>
            <p>
              A banner in the sidebar says when the limit resets. Shortly after it does, Evani.App checks the usage again and carries on by
              itself: fresh agents start from the notes and held messages are sent. “Resume now anyway” carries on straight away.
            </p>
          </>
        }
      >
        <Toggle id="autoPauseUsage" checked={autoPauseOn} onChange={(on) => { setAutoPauseOn(on); void save({ autoPauseUsage: on }) }} />
        <span className="set-unit">at</span>
        <input
          type="number"
          aria-label="Pause at this percent of the session or week"
          min={MIN_AUTO_PAUSE_PERCENT}
          max={MAX_AUTO_PAUSE_PERCENT}
          value={autoPercent}
          disabled={!autoPauseOn}
          onChange={(e) => setAutoPercent(e.target.value)}
          {...commitKeys}
        />
        <span className="set-unit">%</span>
      </SettingRow>
    ),
    addinRightSize: () =>
      addinRow(
        'rightSize',
        <>
          <p>
            The orchestrator starts each task with the cheapest worker that will do it well: Sonnet at high effort for clear, well-described work,
            Opus for design, unclear specs, security or problems that cross many parts. The most expensive effort (xhigh) is kept for the
            hardest kinds of work, or for a second try after high effort fell short.
          </p>
          <p>
            When a worker's checks fail twice, or you press Needs changes, the next try moves up one step (for example Sonnet to Opus, or high
            to xhigh), never sideways. Each project's Worker models choice and Burn mode's floor (never below Sonnet at high) still apply.
            Off: the orchestrator chooses as before.
          </p>
        </>
      ),
    addinDoneGate: () =>
      addinRow(
        'doneGate',
        <>
          <p>
            When a worker that changed files says it's done, Evani.App looks at what it ran. If no test, type-check, build or run of the changed
            script has passed since its last change, it's asked once to run one, or to say plainly why it can't. It runs the check under your
            safety level like any other step, so at "Ask me for everything" you're still asked first. Its ready card then says "Not checked: …"
            if it couldn't, and shows what you asked for in the brief, ticked.
          </p>
          <p>It never asks twice, never runs anything itself, and leaves research and read-only workers alone.</p>
        </>
      ),
    addinAskFirst: () =>
      addinRow(
        'askBeforeStart',
        <>
          <p>
            With this on, workers don't stop to ask you about small things; they pick the sensible option and tell you what they picked. The
            prompt engineer's brief lists the few choices the work will face (at most three), each with a sensible default you can change
            before you confirm. Workers then take those defaults, or the obvious choice, for small things that can be undone inside the project,
            and say what they picked on their card instead of stopping to ask.
          </p>
          <p>Anything that can't be undone or goes outward (deleting, publishing, sending, paying) still stops and asks, exactly as before.</p>
        </>
      ),
    addinLean: () =>
      addinRow(
        'keepLean',
        <>
          <p>
            Every step re-sends a worker's whole memory, so long workers get slower and cost more with every call. A worker that asks for all of
            a very big file is pointed to the part it needs instead (with an outline of the file); asking again for the whole file still works.
          </p>
          <p>
            When a worker's memory gets very long for its model (about 200k tokens, or about 400k on models with a 1M memory such as Fable and
            Opus), it's first told how much room is left and to finish what it's delivering; if it keeps growing, it writes a short handoff
            note and a fresh worker of the same type carries on from it, with the same safety level and your safety guide. A worker that has
            only just started gets a fair chance first. Never while it's waiting on you or about to do something that can't be undone.
          </p>
        </>
      ),
    addinFreshHands: () =>
      addinRow(
        'freshFollowups',
        <>
          <p>
            Sending more work to a worker that finished a while ago makes it reload its whole memory at full price. When that memory is long and
            has gone cold, the orchestrator starts a fresh worker of the same type instead, with a short note: the task, the worker's report and
            the files it changed (with any secrets masked).
          </p>
          <p>Short or recent follow-ups still go to the same worker. If a follow-up really needs the old worker's memory, the orchestrator can still send it.</p>
        </>
      ),
    computerUse: () => (
      <SettingRow
        id="computerUse"
        more={
          <>
            <p>
              This is the default for every project: when on, orchestrators start with <code>--chrome</code>; when off, with{' '}
              <code>--no-chrome</code>. Each project can override it with the 🌐 Chrome button in its chat header (or in its MCP tab); a
              change applies when that chat next starts, and the button offers “Restart chat now”, which continues the same conversation.
              Worker agents get Chrome whenever their project has it on.
            </p>
            <p>
              It needs Chrome or Edge with the Claude in Chrome extension, signed in to claude.ai with the same account as Claude Code. This switch is only for the web browser; using Windows apps is the separate “Let agents use Windows apps” switch below, and works with this one on or off.
            </p>
          </>
        }
      >
        <Toggle id="computerUse" checked={computerUse} onChange={(on) => { setComputerUse(on); void save({ computerUse: on }) }} />
      </SettingRow>
    ),
    browserOwnProcess: () => (
      <SettingRow
        id="browserOwnProcess"
        more={
          <>
            <p>
              Some pages, like 3D games, keep the graphics card busy for a long time while they load (building their shaders). If they
              ran inside Evani.App, everything else would freeze until they finished, the chat included. With this on, the Browser tab's
              pages run in a separate process with its own graphics, shown in a borderless window that sits exactly over the tab. A heavy
              page can then only slow itself down.
            </p>
            <p>
              It uses a few hundred MB more memory while a page is open. Your sign-ins in the Browser tab carry over either way. If that
              process keeps stopping, pages run inside Evani.App again until the next restart. Windows only for now.
            </p>
          </>
        }
      >
        <Toggle id="browserOwnProcess" checked={browserOwnProcess} onChange={(on) => { setBrowserOwnProcess(on); void save({ browserOwnProcess: on }) }} />
      </SettingRow>
    ),
    smoothDesktop: () => (
      <SettingRow
        id="smoothDesktop"
        more={
          <>
            <p>
              Helpers (builds, tests, test browsers, the video model) never get the whole PC: they can use at most 80% of it, and 50%
              while you’re moving the mouse or typing, going back up after about 30 seconds without input. Their disk, memory and graphics
              use also gives way to the programs you’re using, and build tools use two cores fewer.
            </p>
            <p>Turned off, helpers run as before: at lower priority, but free to use the whole PC.</p>
          </>
        }
      >
        <Toggle id="smoothDesktop" checked={smoothDesktop} onChange={(on) => { setSmoothDesktop(on); void save({ smoothDesktop: on }) }} />
      </SettingRow>
    ),
    savePower: () => (
      <SettingRow
        id="savePower"
        more={
          <>
            <p>
              Things that move for show hold still: EVANI AI’s face, the project pets and robots, and the pulsing dots and spinning
              circles. A reply being typed in the chat appears a few times a second instead of smoothly. Everything else works the same.
            </p>
            <p>Evani.Live can also switch this on by itself while you’re live on stream (its Save power switch).</p>
          </>
        }
      >
        <Toggle id="savePower" checked={savePower} onChange={(on) => { setSavePower(on); void save({ savePower: on }) }} />
      </SettingRow>
    ),
    hideStrayConsoles: () => (
      <SettingRow
        id="hideStrayConsoles"
        more={
          <>
            <p>
              Sometimes a project’s background program (a test server, a scheduled task) opens an empty black window on your screen.
              Evani.App hides it. Nothing is closed: the program keeps running. Windows you opened yourself, or have clicked on, are never touched.
            </p>
            <p>Turned off, those windows stay where they are.</p>
          </>
        }
      >
        <Toggle id="hideStrayConsoles" checked={hideStrayConsoles} onChange={(on) => { setHideStrayConsoles(on); void save({ hideStrayConsoles: on }) }} />
      </SettingRow>
    ),
    fullAccess: () => (
      <SettingRow
        id="fullAccess"
        more={
          <>
            <p>
              Orchestrators and their agents can run PowerShell and Command Prompt commands and change files anywhere on this computer, with
              no permission prompts and no folder lock. Claude Code's own safety checks and your deny rules still apply, and commands run as
              you, not as administrator, so Windows still asks before anything that needs admin rights.
            </p>
            <p>
              Web chats can be reached from claude.ai and your phone, so they start in Ask permissions: approve each step here or on
              claude.ai, or switch one to Bypass from its mode picker. Restart a chat to apply a change now.
            </p>
          </>
        }
      >
        <Toggle id="fullAccess" checked={fullAccess} onChange={(on) => { setFullAccess(on); void save({ fullAccess: on }) }} />
      </SettingRow>
    ),
    orchestratorFixesStuck: () => (
      <SettingRow
        id="orchestratorFixesStuck"
        more={
          <>
            <p>
              When a thread is stuck (in Pending action, a blocked step, a delivery that isn’t confirmed, a failed end or an open help
              request), the orchestrator may fix its state itself with the thread repair tools: edit, repair, restart, archive or restore
              it, and keep a short lesson in its own notes. Everything else still goes to a worker, and every direct fix is written to
              Evani.App’s log.
            </p>
            <p>
              It never publishes, deletes your data, spends money, installs anything or restarts Evani.App without your approval card,
              and your safety guide always applies. Turned off, the orchestrator works exactly as before: it hands every step to a worker.
              Applies to chats started after the change.
            </p>
          </>
        }
      >
        <Toggle id="orchestratorFixesStuck" checked={fixesStuck} onChange={(on) => { setFixesStuck(on); void save({ orchestratorFixesStuck: on }) }} />
      </SettingRow>
    ),
    threadChecks: () => (
      <SettingRow
        id="threadChecks"
        more={
          <>
            <p>
              While at least one helper is working, Evani.App reads the Threads list every few minutes, without using the AI. Only when a
              thread has stalled (no activity for 15 minutes), asks for help, or ended more than 10 minutes ago without a report does it
              send the orchestrator one short note naming those threads. A healthy check sends nothing.
            </p>
            <p>
              The same thread isn’t raised again for 30 minutes, and checks that find nothing space themselves out (up to once an hour).
              No checks run while no helper is working, or while work is paused for an update.
            </p>
          </>
        }
      >
        <select
          aria-label="How often"
          value={String(threadCheckMinutes)}
          disabled={!threadChecks}
          onChange={(e) => { const v = Number(e.target.value); setThreadCheckMinutes(v); void save({ threadCheckMinutes: v }) }}
        >
          {THREAD_CHECK_MINUTES.map((m) => (
            <option key={m} value={String(m)}>
              Every {m} min
            </option>
          ))}
        </select>
        <Toggle id="threadChecks" checked={threadChecks} onChange={(on) => { setThreadChecks(on); void save({ threadChecks: on }) }} />
      </SettingRow>
    ),
    threadGrouping: () => (
      <SettingRow
        id="threadGrouping"
        more={
          <p>
            Each job has a topic, named by the orchestrator when it starts the job, or worked out from its title. Reviews, checks and
            “part N” follow-ups join the job they follow. Turning this off changes only how the list is grouped; no job or its history changes.
          </p>
        }
      >
        <Toggle id="threadGrouping" checked={byTopic} onChange={(on) => { setByTopic(on); void save({ threadGrouping: on ? 'topic' : 'request' }) }} />
      </SettingRow>
    ),
    shortcut: () => (
      <SettingRow id="shortcut" stack labelFor={false}>
        <ShortcutSettings />
      </SettingRow>
    ),
    updates: () => (
      <SettingRow id="updates" stack labelFor={false}>
        <UpdateSettings onClose={onClose} />
      </SettingRow>
    ),
    pcSync: () => (
      <SettingRow id="pcSync" stack labelFor={false}>
        <VersionSyncSettings />
      </SettingRow>
    ),
    recover: () => (
      <SettingRow id="recover" stack labelFor={false}>
        <RecoverSettings onClose={onClose} />
      </SettingRow>
    )
  }


  const engineer = (parts?: EngineerPart[]) => (
    <PromptEngineerSettings
      enabled={promptEngineer}
      onEnabled={(on) => {
        setPromptEngineer(on)
        void save({ promptEngineer: on })
      }}
      parts={parts}
    />
  )
  const projectRef = project ? { id: project.id, name: project.name } : undefined

  // Each group's cards, in the order of shared/settingsSections.ts; careful actions last.
  const sectionBody = (s: SettingsSection): ReactNode => {
    switch (s) {
      case 'accounts':
        return (
          <>
            <AccountsPanel settings={settings} onChange={onChange} project={project} parts={['accounts', 'assign']} />
            <SettingGroup title="Google" settingId="googleAgy">
              <GoogleSettings project={project} />
            </SettingGroup>
            <LocalModelsSettings />
            <EvaniAccountSettings parts={['account']} />
            <PremiumSettings parts={['plan']} />
            <KeysPanel project={project} />
            <PasswordsPanel />
            <SettingGroup title="X" settingId="xAccount" plain>
              <XSettingsPanel projectId={project?.id} projectName={project?.name} parts={['account']} />
            </SettingGroup>
            <SettingGroup title="GitHub">
              <GitHubSettings parts={['account']} />
            </SettingGroup>
            <SettingGroup title="Evani library">
              <EvaniLibrarySettings projectId={project?.id} parts={['library']} />
            </SettingGroup>
            <EvaniAccountSettings parts={['signout']} />
          </>
        )
      case 'models':
        return (
          <>
            <SettingGroup title="Starting model" settingId="modelList">
              {rows.modelList()}
            </SettingGroup>
            <SettingGroup title="Helpers">
              {rows.workerModels()}
              {rows.addinRightSize()}
              {rows.addinDoneGate()}
              {rows.addinAskFirst()}
              {rows.addinLean()}
              {rows.addinFreshHands()}
              {rows.lessonMemory()}
              {rows.lessonList()}
            </SettingGroup>
            <SettingGroup title="Replies">
              {rows.replyDetail()}
              {rows.directProjectWork()}
              {engineer(['toggle'])}
              {rows.chatOpenInline()}
              {rows.twoSendButtons()}
              {rows.coldSendAction()}
              {rows.costUnit()}
              {engineer(['glossary'])}
              {rows.safeguardRetry()}
            </SettingGroup>
            <SettingGroup title="Research">
              {rows.webSearch()}
              {rows.researchSources()}
              {rows.timeSplit()}
            </SettingGroup>
            <SettingGroup title="Between projects">
              {rows.handoffSend()}
            </SettingGroup>
            <SettingGroup title="QQloop">
              {rows.qqVisualReview()}
              {rows.qqCodeReviewer()}
              {rows.qqRounds()}
            </SettingGroup>
          </>
        )
      case 'safety':
        return (
          <>
            <SettingGroup title="While you’re away">
              {rows.away()}
              {rows.askWait()}
            </SettingGroup>
            <SettingGroup title="What agents may do alone">
              <SafetySettings project={projectRef} settings={settings} onChange={onChange} parts={['level']} />
              {rows.fullAccess()}
              {rows.orchestratorFixesStuck()}
              {rows.threadChecks()}
              <SafetySettings project={projectRef} settings={settings} onChange={onChange} parts={['bypass']} />
              <AdminPromptsSettings />
            </SettingGroup>
            <SettingGroup title="Your rules">
              <SafetySettings project={projectRef} parts={['guides']} />
            </SettingGroup>
            <SettingGroup title="Things you’ve allowed">
              <SafetySettings project={projectRef} parts={['allowed']} />
            </SettingGroup>
            <SettingGroup title="Folders & keys">
              <SafetySettings project={projectRef} parts={['folders']} />
            </SettingGroup>
            <MailAssistSettings projectId={project?.id} projectName={project?.name} parts={['permissions']} />
            <VoiceSettings settings={settings} onChange={onChange} parts={['commands']} />
          </>
        )
      case 'usage':
        return (
          <>
            <SettingGroup title="Plan limits">
              {rows.autoPauseUsage()}
              {rows.shrinkBeforePause()}
            </SettingGroup>
            <SettingGroup title="What your plan bought" settingId="usageValue" plain>
              <UsageValuePanel />
            </SettingGroup>
            <SettingGroup title="Credit limits" settingId="dailyLimitOpenAi">
              <DailyCreditLimitSettings settings={settings} save={save} />
            </SettingGroup>
            <AccountsPanel settings={settings} onChange={onChange} project={project} parts={['failover']} />
            <SettingGroup title="Long chats">{rows.tidyPercent()}</SettingGroup>
          </>
        )
      case 'voice':
        return <VoiceSettings settings={settings} onChange={onChange} notice={voiceNotice} parts={['voice']} />
      case 'computer':
        return (
          <>
            <SettingGroup title="Browser">
              {rows.computerUse()}
              <BrowserAgentPolicySetting settings={settings} save={save} />
              <BrowserSitesSetting />
              {rows.browserOwnProcess()}
            </SettingGroup>
            <SettingGroup title="Windows apps" settingId="desktopControl" plain>
              <DesktopControlSettings />
            </SettingGroup>
            {/* The computer queue (ComputerQueueSettings.tsx): the Threads panel's limit and pause; "Open the queue" closes Settings. */}
            <ComputerQueueSettings onOpenQueue={close} />
            <SettingGroup title="Speed">
              {rows.smoothDesktop()}
              {rows.savePower()}
              {rows.hideStrayConsoles()}
              {rows.resourceBudget()}
              {rows.helperParallel()}
              {rows.helperMinutes()}
              {rows.helperTokens()}
              {rows.helperDollars()}
              {rows.busyCard()}
              <GraphicsSetting />
              <RtxSetting settings={settings} save={save} />
            </SettingGroup>
            <SettingGroup title="Disk space">
              <DiskCleanupSettings settings={settings} onChange={onChange} />
            </SettingGroup>
            {/* Windows Defender against Evani.App's own files, and the Dev Drive offer (AntivirusHealthSettings.tsx) */}
            <AntivirusHealthSettings />
            {/* Evani.Link moved to Evani Plus (LinkAgentSettings.tsx): only a pointer stays here (LinkMovedNote.tsx) */}
            <LinkMovedNote onGo={() => go('plus', 'evaniLink')} />
          </>
        )
      case 'plus':
        return <EvaniPlusSettings projectId={project?.id} projectName={project?.name} />
      case 'tabs':
        return <TabsSettings settings={settings} projects={projects} project={projectRef} onChange={onChange} />
      case 'app':
        return (
          <>
            <SettingGroup title="Projects">{rows.projectsRoot()}</SettingGroup>
            <SettingGroup title="Look">
              <ThemeSetting value={settings.theme} />
              {rows.threadGrouping()}
            </SettingGroup>
            <SettingGroup title="Help">
              <TutorialsSetting settings={settings} onChange={onChange} />
              <HelperSetting settings={settings} onChange={onChange} />
              <LicenceCredits />
            </SettingGroup>
            <SettingGroup title="Crash reports">
              <CrashReportSetting parts={['reports']} />
            </SettingGroup>
            <HowWeKnowSettings />
            <SettingGroup title="Privacy">
              {rows.appHeartbeat()}
              {/* Always on: no switch (src/shared/tabUsage.ts), so the row only says what is counted. */}
              <SettingRow id="tabUsage" more={TAB_USAGE_NOTE} />
            </SettingGroup>
            <SettingGroup title="Updates">
              {rows.updates()}
              {rows.pcSync()}
              {rows.shortcut()}
              {rows.claudePath()}
            </SettingGroup>
            <SettingGroup title="Careful" danger>
              {rows.recover()}
            </SettingGroup>
          </>
        )
      case 'dev':
        return (
          <>
            <EvaniAccountSettings parts={['dev']} />
            <SettingGroup title="Crash report address">
              <CrashReportSetting parts={['dev']} />
            </SettingGroup>
            <PremiumSettings parts={['dev']} />
            <SettingGroup title="GitHub app">
              <GitHubSettings parts={['dev']} />
            </SettingGroup>
            <SettingGroup title="X developer app" settingId="xSetup" plain>
              <XSettingsPanel projectId={project?.id} projectName={project?.name} parts={['setup']} />
            </SettingGroup>
          </>
        )
    }
  }

  // Search results in one card, best first: each with where it lives (choose
  // it to go there), then the real control where it's drawn here, otherwise a
  // "Go to setting" button to the panel that has it.
  const results = (): ReactNode => {
    const q = query.trim()
    if (!matches.length) return <p className="muted settings-empty">No settings match “{q}”.</p>
    const shown = new Set<() => ReactNode>() // rows several entries share are shown once
    const list = matches.slice(0, 40)
    return (
      <>
        <div className="settings-results-head muted">
          {matches.length} result{matches.length === 1 ? '' : 's'} for “{q}”
        </div>
        <section className="set-group">
          <div className="set-group-body settings-results">
            {list.map((m) => {
              const row = rows[m.id]
              if (row && shown.has(row)) return null
              if (row) shown.add(row)
              return (
                <div className="set-result" key={m.id}>
                  <button type="button" className="set-crumb" title="Go to this setting" onClick={() => go(m.section, m.id)}>
                    {crumbOf(m)} ›
                  </button>
                  {PE_PARTS[m.id] ? engineer([PE_PARTS[m.id]]) : row ? <Fragment>{row()}</Fragment> : <JumpRow entry={m} onGo={go} />}
                </div>
              )
            })}
          </div>
        </section>
        {matches.length > list.length && <p className="muted small">{matches.length - list.length} more: add a word to narrow it down.</p>}
      </>
    )
  }

  const navButton = (s: (typeof SETTINGS_SECTIONS)[number]) => (
    <button
      key={s.id}
      type="button"
      className={`settings-nav-item${!searching && section === s.id ? ' active' : ''}${searching && !counts[s.id] ? ' dim' : ''}${s.dev ? ' dev' : ''}`}
      aria-current={!searching && section === s.id ? 'page' : undefined}
      data-section={s.id}
      data-tour={`settings-nav-${s.id}`}
      title={s.description}
      onClick={() => go(s.id)}
    >
      <span className="settings-nav-icon" aria-hidden>
        {s.icon}
      </span>
      <span className="settings-nav-label">{s.label}</span>
      {searching && counts[s.id] ? <span className="settings-nav-count">{counts[s.id]}</span> : null}
      <span className="settings-nav-desc">{s.description}</span>
    </button>
  )
  const current = SETTINGS_SECTIONS.find((s) => s.id === section)

  return (
    <SettingsProjectContext.Provider value={{ project: projectRef }}>
      <div className="modal-backdrop settings-backdrop" onMouseDown={close}>
        <div
          className="modal settings-modal"
          ref={dialogRef}
          data-dialog="settings"
          role="dialog"
          aria-modal="true"
          aria-labelledby="settings-title"
          onMouseDown={(e) => e.stopPropagation()}
        >
          <header className="settings-head">
            <h2 id="settings-title">Settings</h2>
            <span className="spacer" />
            <button className="icon-button settings-close" title="Close (Esc)" aria-label="Close settings" onClick={close}>
              ×
            </button>
          </header>

          <div className="settings-main">
            <aside className="settings-side">
              <div className="settings-search" data-tour="settings-search">
                <span className="settings-search-icon" aria-hidden>
                  ⌕
                </span>
                <Dictate>
                  <input
                    ref={searchRef}
                    type="search"
                    placeholder="Search settings"
                    aria-label="Search settings"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </Dictate>
                {query && (
                  <button className="icon-button small settings-search-clear" title="Clear the search" onClick={() => setQuery('')}>
                    ×
                  </button>
                )}
              </div>
              <nav className="settings-nav" aria-label="Settings groups">
                {SETTINGS_SECTIONS.filter((s) => !s.dev).map(navButton)}
                <div className="settings-nav-sep" role="separator" />
                {SETTINGS_SECTIONS.filter((s) => s.dev).map(navButton)}
              </nav>
            </aside>

            <div className="settings-body" ref={bodyRef} data-section={searching ? 'search' : section}>
              <div className="settings-inner">
                {searching ? (
                  results()
                ) : (
                  <>
                    <div className="settings-section-head">
                      <h2>{current?.label}</h2>
                      <div className="muted">{current?.description}</div>
                    </div>
                    <Suspense fallback={<p className="muted small">Loading…</p>}>{sectionBody(section)}</Suspense>
                  </>
                )}
              </div>
            </div>
          </div>

          <footer className="settings-foot">
            {saveError ? (
              <span className="set-error" role="alert">
                Couldn’t save: {saveError}
              </span>
            ) : (
              <span className="muted small">Changes save straight away · Esc to close</span>
            )}
            <span className="spacer" />
            <button onClick={close}>Close</button>
          </footer>
        </div>
      </div>
    </SettingsProjectContext.Provider>
  )
}

// A search result for a setting that lives in a panel (Voice, Accounts, ...).
function JumpRow({ entry, onGo }: { entry: SettingEntry; onGo: (s: SettingsSection, id: string) => void }) {
  return (
    <SettingRow id={entry.id} labelFor={false}>
      <button className="text-button set-jump" onClick={() => onGo(entry.section, entry.id)}>
        Go to setting ›
      </button>
    </SettingRow>
  )
}

// Settings › AI & replies › Helpers › Which AI helpers may use: which models the project on
// screen's workers may use (src/shared/workers.ts). Saved straight away for
// that project; its chat uses it when it next starts.
const POLICY_MODES: { value: WorkerPolicy['mode']; label: string }[] = [
  { value: 'auto', label: 'Let the orchestrator choose' },
  { value: 'opus', label: 'Opus only' },
  { value: 'allowed', label: 'Allowed models…' }
]

function WorkerModelsRow({ project, onChange }: { project?: Props['project']; onChange: (state: AppState) => void }) {
  useModelToggles()
  const openai = useProviderAccounts()
  const own = useModelProviders()
  const [policy, setPolicy] = useState<WorkerPolicy>(() => workerPolicyOf(project))
  const [error, setError] = useState('')
  useEffect(() => setPolicy(workerPolicyOf(project)), [project?.id])
  const more = (
    <>
      The orchestrator hands each task to a suitable enabled model. You can also choose the worker for one request on the prompt engineer’s card.
      Changes apply when this project’s chat next starts. Models switched off above are hidden from new choices.
    </>
  )
  if (!project) {
    return <SettingRow id="workerModels" more={more} labelFor={false} />
  }
  const save = async (next: WorkerPolicy) => {
    setPolicy(next)
    setError('')
    try {
      onChange(await api.setProjectWorkerModels(project.id, next))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }
  const allowed = policy.mode === 'allowed' ? (policy.allowed ?? []) : []
  const providerId = project.workerAccount || project.chatProvider
  const account = openai.find((a) => a.id === providerId)
  const custom = own.find((p) => p.id === providerId)
  const saved = project.workerAccount ? project.workerModel : project.chatProviderModel
  const providerChoices = account ? workerModelChoices(account, saved) : custom ? modelChoices(custom.models.map((id) => ({ id, name: id })), saved) : undefined
  if (providerChoices) return <SettingRow id="workerModels" description={<>Which models the agents in <b>{project.name}</b> may use.{error && <span className="set-error"> {error}</span>}</>} more="Choose a model for this project. Models switched off above stay available only while this project already uses them." labelFor={false}>
    <select value={workerModelFor(providerChoices, saved) || ''} disabled={!providerChoices.length} onChange={async (e) => {
      try { onChange(await (project.workerAccount ? api.setProjectWorkerModel(project.id, e.target.value) : api.setProjectChatProviderModel(project.id, e.target.value))); setError('') } catch (err) { setError(String(err)) }
    }}>{providerChoices.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select>
  </SettingRow>
  // Manual models too (userRoster): a Manual Fable can still be allowed here, for hand picks.
  const usableWorkers = userRoster({ mode: 'auto' })
  const enabledFamilies = WORKER_MODELS.filter((m) => usableWorkers.some((w) => w.model === m))
  const toggle = (m: WorkerModel, on: boolean) => save({ mode: 'allowed', allowed: WORKER_MODELS.filter((x) => (x === m ? on : allowed.includes(x))) })
  return (
    <SettingRow
      id="workerModels"
      description={<>Which models the agents in <b>{project.name}</b> may use.{error && <span className="set-error"> Couldn’t save: {error}</span>}</>}
      more={more}
    >
      <select
        id={controlId('workerModels')}
        value={policy.mode}
        onChange={(e) => {
          const mode = e.target.value as WorkerPolicy['mode']
          void save(mode === 'allowed' ? { mode, allowed: policy.mode === 'allowed' ? allowed : [...WORKER_MODELS] } : { mode })
        }}
      >
        {POLICY_MODES.filter((o) => o.value !== 'opus' || enabledFamilies.includes('opus')).map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
            {o.value === 'auto' ? ' (default)' : ''}
          </option>
        ))}
      </select>
      {policy.mode === 'allowed' && (
        <span className="set-checks">
          {enabledFamilies.map((m) => (
            <label key={m}>
              <input type="checkbox" checked={allowed.includes(m)} onChange={(e) => void toggle(m, e.target.checked)} /> {workerRunOf(usableWorkers.find((w) => w.model === m)!).label}
            </label>
          ))}
          {!allowed.length && <span className="muted small"> None ticked: Opus only.</span>}
        </span>
      )}
    </SettingRow>
  )
}
