// Types shared by the main process, the preload bridge and the React UI.

export interface Project {
  promptArchives?: Record<string, ThreadArchive & {revision?:number}>
  // Request rows brought back from Archived (row key → when): Evani.App's own automatic archive of
  // stale rows leaves them alone from then on (src/main/requestRowCore.ts agedOutRequestRows).
  promptRestores?: Record<string, number>
  id: string
  name: string
  path: string
  // Set (when): its Shred project stopped part way (src/main/shred.ts): the list marks it "Partly shredded" and nothing
  // starts for it until the owner presses Try again or Leave it in its Shred dialog.
  shredStopped?: number
  // Set (when): it is being shredded in the background (src/main/shred.ts, SAFE-50): the list shows it greyed out and
  // marked "Shredding" with a progress note. A start that finds it set marks it "Partly shredded" instead.
  shredding?: number
  // Set: this is a chat in the sidebar's Chats, not a project (src/shared/quickChats.ts). It runs like a
  // project's orchestrator (the same agent picker, tools, threads and workers) in its own folder inside
  // "Evani Chats" next to the project folders, and is listed under Chats instead of Projects.
  // lobbyId: the Lobby web chat it was moved from (the one-time move; quickChatsCore.ts).
  quickChat?: { createdAt: number; lobbyId?: string }
  // Folders outside the project that you've allowed it to write to.
  allowedPaths?: string[]
  // API keys in your keys folder this project may use freely ("Use it freely in this project" on a key
  // card, src/shared/keyFolderKeys.ts): the key's file (full path) and field ('' = the whole file).
  // Remove in Settings › Chat & agents › Safety.
  keyUseGrants?: { file: string; field: string }[]
  // "Allow for this project" on a "read your whole keys folder?" card: every thread in this project may
  // read the whole keys folder without asking. The keys folder as it was then (it counts only while
  // that is still the keys folder). Remove in Settings › Chat & agents › Safety.
  keysFolderGrant?: string
  // Before keys were counted one by one: whole key files (full paths). Turned into keyUseGrants for
  // the keys in those files the first time Evani.App looks (src/main/keyFolderGate.ts).
  keyGrants?: string[]
  // The Claude Code session id of the project's one orchestrator conversation.
  sessionId?: string
  // OpenAI orchestrator choice; Claude keeps accountId/sessionId for switching back.
  chatAccount?: string
  chatCodexModel?: string
  // Per-project user choice, independent of the default for new conversations.
  chatModel?: string
  chatModelUserSelected?: boolean
  // Trusted chat choices, scoped to [engine, account id]; switching accounts never lends consent.
  chatOrchestrators?: Record<string, { model: string; effort?: string; userSelected?: boolean }>
  orchestratorDefaultApplied?: boolean
  // Legacy choices retained for history; these lacked a job identity and cannot grant access.
  userWorkerModels?: { worker: string; model: string; account?: string }[]
  // Issued only by confirmed cards/worker switches, activated by trusted message metadata.
  workerModelJobs?: Record<string, { worker?: string; model: string; account: string; codexEffort?: string }[]>
  // Account selections from confirmed UI only; prompt text never creates these grants.
  workerAccountJobs?: Record<string, { worker?: string; account: string }[]>
  activeWorkerModelJob?: string
  // The task you last chose (sent, resumed, Try again); '' when your last request had none.
  // activeWorkerModelJob also follows Evani.App's own messages; recovery goes by this one (workerModelJobs.ts userJobOf).
  userWorkerModelJob?: string
  // The request the orchestrator's turn read last, saved so a helper start after a restart still knows it
  // (Stage 5 S3, CHAT-102: src/main/startBinding.ts; switch jobs.binding). Ids only, never the words.
  startTurn?: { submissionId: string; owner: string; at: number }
  // Trusted per-task checkbox evidence; old QQ state/caps are never consent.
  qqTasks?: Record<string, import('./qqLoop').QQTask>
  activeQQTaskId?: string
  codexSessionIds?: Record<string, string>
  codexSessionStartedAt?: Record<string, number>
  codexEarlierThreads?: Record<string, { id: string; at: number }[]>
  // You allowed this project's Claude threads to ask ChatGPT for pictures (generate_image's card, "Allow in this
  // project": src/main/generateImageTool.ts). Unset: the first use asks.
  imageGenAllowed?: boolean
  // The permission mode you picked for this project's chat (else your Claude default).
  permissionMode?: PermissionModeName
  // CEO mode (OWN-13, src/shared/ceoMode.ts): the owner picked "CEO" in the permission menu, so the orchestrator decides
  // for him (its session runs on Bypass permissions) and never spends real money. Only his own pick sets or clears it.
  ceo?: { on: true; since: number }
  // Claude in Chrome for this project's chat: on or off; unset follows Settings > Computer & browser > Chrome browser.
  chrome?: boolean
  // The Claude account everything in this project runs on (see Account); unset is Account 1.
  accountId?: string
  // "Keep this project on Account 2": the account it's pinned to. It starts and stays there while that
  // has room; inside the Claude bundle a pin is never a lock, so near its limit it moves like any other
  // (the move carries the pin along). An OpenAI pin keeps it (src/shared/accountPolicy.ts).
  accountPin?: string
  // "Run this project on <an OpenAI account>" (the chat header's account menu): the chat stays on
  // its Claude account, and the project's workers run on this OpenAI account as Codex agents
  // (src/shared/projectAccounts.ts, src/main/workerAccount.ts). Unset: workers run on the Claude account.
  workerAccount?: string
  // "Helpers in this project use Gemini" (Settings › Accounts & plan › Google): set only by the person; its helpers
  // then run on Google's agy with their own Google sign-in, one at a time, never scheduled or unattended
  // (src/shared/geminiWorker.ts, src/main/geminiWorker.ts, SAFE-53).
  geminiWorkers?: import('./geminiWorker').ProjectGemini
  // The Claude account this project's workers run on, apart from its orchestrator (the Move
  // popover's "Workers only", or "Orchestrator only" keeping them where they were). Unset: they
  // follow the orchestrator's account. workerAccount (OpenAI or a model of your own) comes first.
  workerClaudeAccount?: string
  // "Move as soon as it's free": an account switch waiting for a safe moment (src/shared/pendingAccountSwitch.ts).
  pendingAccountSwitch?: import('./pendingAccountSwitch').PendingAccountSwitch
  // The Codex model those workers use (always one of the models that account's Codex offers); unset: its Astra model.
  // When workerAccount is a model provider of your own ("mp-…"): one of its models; unset: its first.
  workerModel?: string
  workerModelUserSelected?: boolean
  // "Run this project on <your own model>" (a local or custom model provider, src/shared/modelProviders.ts):
  // the chat (and the workers inside it) talk to that provider's address instead of Anthropic's. Unset: Claude.
  chatProvider?: string
  // The provider model the chat uses (one of its models); unset: its first.
  chatProviderModel?: string
  // A model disabled while this project's chat used it. Kept until the chat model
  // changes; never inherited by a newly created project.
  retainedChatModel?: string
  // Vibe prompt engineer for this project (the composer toggle); unset follows Settings.
  promptEngineer?: boolean
  // The claude.ai/design design system it's linked to (the Design tab, src/main/design.ts).
  design?: import('./design').DesignLink
  // Design-system inheritance (src/shared/designLink.ts): the master design system
  // other projects follow, or a subscriber following one. Unset: standalone.
  designRole?: import('./designLink').DesignRole
  // Optional: what the project is for and what "done" looks like, in your words
  // (≤ 1,000 chars; src/shared/projectGoal.ts). Unset or empty: no goal.
  goal?: string
  // Tidy (compact) its orchestrator's conversation once it's this % full (src/shared/autoTidy.ts):
  // 30-90, 0 = off; unset follows Settings.
  tidyPercent?: number
  // Keep its orchestrator's saved context (prompt cache) warm with small pings between
  // your messages (the chat's "⋯" menu; src/main/keepWarm.ts). Unset: off.
  keepWarm?: boolean
  // Which models its orchestrator's workers may use (Settings > Chat & agents > Worker models);
  // unset: the orchestrator chooses from all of them. Read with workerPolicyOf (src/shared/workers.ts).
  workerModels?: import('./workers').WorkerPolicy
  // "Research first" go-to sources of its own, on top of Settings' list (src/shared/research.ts).
  researchSources?: import('./research').SourceTopic[]
  // "Stop, then Remove" took the stopped turn out of the orchestrator's conversation
  // (src/main/stopWork.ts): the next start resumes `sessionId` only up to `at` (the
  // last entry before your message `prompt`), as a new conversation. Undo clears it.
  rewind?: { sessionId: string; at: string; prompt: string }
  // Its robot in the sidebar (src/shared/robotCore.ts): the automatic one saved the first
  // time it's shown, plus your own choice from right-click "Choose robot…" (src/main/projectMascot.ts).
  mascot?: import('./robotCore').MascotLock
  // Tabs hidden in this project (right-click › "Customize tabs…", src/shared/projectTabs.ts): ids
  // of tabs that are off. Unset: every tab shows. Hidden tabs' tools are closed to its agents
  // (src/shared/tabTools.ts) until the user shows the tab again. Nothing in a hidden tab is deleted.
  // This project's own "off" choices: they win over Settings › Tabs' default list.
  hiddenTabs?: string[]
  // This project's own "on" choices: tabs shown here even when Settings › Tabs hides them by
  // default. Unset: none. Read with hiddenTabsFor (src/shared/projectTabs.ts).
  shownTabs?: string[]
  // The order of this project's top tabs, saved when a tab is dragged (or moved with Ctrl+Shift+Left/Right):
  // a plain list of tab ids (src/shared/tabOrder.ts). Unset: the default order. Tabs missing from it
  // go at the end; ids of removed or hidden tabs are skipped. Older versions ignore it.
  tabOrder?: string[]
  // "Change path…" (right-click a project; src/shared/projectPath.ts): a move waiting for the project's
  // work to finish, the folder it moved from (kept until "Remove old copy"), and extra linked folders.
  pendingPathMove?: import('./projectPath').PendingPathMove
  oldCopy?: import('./projectPath').OldCopy
  linkedPaths?: import('./projectPath').LinkedPath[]
}

export type Effort = 'low' | 'medium' | 'high' | 'xhigh'
// The chat's own effort: also "max", for the models that take it (src/shared/modelCatalog.ts).
export type ChatEffort = Effort | 'max'

export interface Settings {
  // Evani.Map, the project knowledge graph (src/shared/evaniMap.ts evaniMapSettingsOf): on unless switched off, and
  // where the maps are kept (empty: Evani.App's own data folder). Left out: the defaults.
  evaniMap?: { enabled?: boolean; dir?: string }
  // E.Mesh's folder, the owner's own choice (Settings › Tabs › E.Mesh; src/shared/emeshService.ts chooseEmeshDir, TOOL-47): where
  // the E.Mesh tab's Start, Stop and Install run E.Mesh's own emesh.cmd. Left out: %LOCALAPPDATA%\E.Mesh (outside Evani.App's install folder). Only its own
  // channel (emesh:chooseDir, emesh:useSuggested, emesh:useDefaultDir) changes it; settings:set keeps it (keepEmeshDir).
  emeshDir?: string
  // The owner chose a fresh copy of E.Mesh, downloaded into %LOCALAPPDATA%\E.Mesh the way customers get it, over the E.Mesh in his
  // project folder (Settings › Tabs › E.Mesh "Use a fresh copy instead", TOOL-47). Only its own channel (emesh:fresh, his
  // click) changes it; settings:set keeps it (keepEmeshFresh).
  emeshFresh?: boolean
  // Evani.commons: which flow runs (src/shared/commons.ts commonsFlowOf). Left out or "old": the tab's own flow, as
  // before. "new": the clean rebuild's (src/main/commons/). No Settings row: the owner's switch-over sets it.
  commons?: { flow?: 'old' | 'new' }
  // Off by default. When on, chats start with `claude --chrome` (a project can override it).
  computerUse: boolean
  // Full computer access (on unless turned off; src/shared/fullAccess.ts): orchestrators,
  // workers and web chats run PowerShell and Command Prompt commands and write files
  // anywhere, with no permission prompts and no folder lock.
  fullAccess?: boolean
  // "Let the orchestrator fix stuck work itself" (on unless turned off; src/shared/keepGoalMoving.ts):
  // the orchestrator may call the thread repair tools directly on a stuck thread. Off: as before.
  orchestratorFixesStuck?: boolean
  // "Check threads regularly" (on unless turned off) and how often, in minutes (10/20/30/60, default 20):
  // a no-model timer that notices stalled or help-needed threads while workers run (keepGoalMoving.ts).
  threadChecks?: boolean
  threadCheckMinutes?: number
  // How the Threads tab groups jobs (src/shared/threadTopics.ts): by topic unless set to 'request'
  // (the earlier grouping, by the request each job was filed under).
  threadGrouping?: 'topic' | 'request'
  // QQloop (docs/qqloop.md): how many full review rounds a run gets before it finishes anyway
  // (src/shared/qqLoop.ts qqRoundsOf; default 3, 1-10). A brief's "QQloop rounds: N" line or the
  // thread's - / + overrides it for one run.
  qqRounds?: number
  // QQ review's two kinds (src/shared/qqReviewKinds.ts): whether Visual review is offered, and who reviews each. Absent: today's QQ loop.
  qqReview?: import('./qqReviewKinds').QQReviewSettings
  // Evani.App's own optional guard on OpenAI credits (src/shared/codexCreditGuard.ts): the balance floor's switch
  // and figure, in credits. Absent or saved without on: true: off (CREDIT_GUARD_DEFAULTS). An old dailyCeiling is moved to
  // dailyCreditLimits.openai, switched off, at start-up (dailyCreditLimits.ts migrateDailyCreditLimits).
  openAiCreditGuard?: import('./codexCreditGuard').CreditGuardSettings
  // The owner's optional daily credit limits, one per kind of credit (src/shared/dailyCreditLimits.ts): a switch and
  // a typed figure each. Absent or off: no daily limit.
  dailyCreditLimits?: import('./dailyCreditLimits').DailyCreditLimits
  // On Bypass permissions, still ask before spending money / publishing something live
  // (each on unless turned off; src/shared/bypass.ts bypassAsksOf).
  bypassAsk?: { spend?: boolean; publish?: boolean }
  // Your API keys folder: seeing key names is free, using a key asks per project and key (freely /
  // just this once / don't), changing it asks every time, in every mode (src/shared/keyFolderKeys.ts).
  // Unset: DEFAULT_KEYS_FOLDER.
  keysFolder?: string
  // Allow internet search (src/shared/webSearch.ts): on unless false; off blocks WebSearch and WebFetch for every agent.
  webSearch?: boolean
  // "Where time goes" (src/shared/timeSplit.ts, src/main/timeSplit.ts): record each job's time split
  // (model, tools, waiting on you, waiting in Evani.App, other) on this PC for 30 days. On unless false.
  timeSplit?: boolean
  // Ordinary owner requests can use the project chat's native tools. Off restores delegation.
  directProjectWork?: boolean
  // "Learn from earlier jobs" (src/shared/lessonMemory.ts, docs/lesson-memory.md): helpers end with one short lesson and
  // later helpers of the same project get the best few as hints. Off unless true.
  lessonMemory?: boolean
  // "Count this copy as in use" (src/shared/appHeartbeat.ts): while signed in, tell the Evani
  // server every 5 minutes that this copy is open (a random install id only), and check in on
  // open and about every 6 hours for the owner's installs roster (linked to the account). On unless false.
  appHeartbeat?: boolean
  // Try again by itself (a fresh start, the same message unchanged) when Claude's safety
  // check stops a message (src/shared/safeguardRetry.ts): on unless false.
  safeguardRetry?: boolean
  // Two send buttons in the chat's message box: pink sends straight, blue sends via the prompt engineer
  // (src/shared/twoSendButtons.ts). Off unless true.
  twoSendButtons?: boolean
  // A message sent after a chat's saved context expired: 'ask' (a pop-up: shorten the chat first, or send as it is),
  // 'compact' (shorten first by itself) or 'send' (never ask, never shorten). Unset is 'ask'
  // (src/shared/coldCompact.ts, read with coldSendActionOf).
  coldSendAction?: 'ask' | 'compact' | 'send'
  // What the cache-expiry notice names its cost in: 'api' (dollars at API prices) or 'week' (an estimated share of this
  // week's plan allowance). Unset is DEFAULT_COST_UNIT (src/shared/cacheWarmth.ts, read with costUnitOf).
  costUnit?: 'api' | 'week'
  // What the orchestrator shows in its chat (show_in_chat) opens there by itself; false: a button opens each one
  // (src/shared/chatEmbeds.ts chatOpenInlineOn). On unless false.
  chatOpenInline?: boolean
  // Leave empty to find `claude` on PATH. Set a full path to override.
  claudePath: string
  // Effort for each project's orchestrator (its workers pick their own).
  orchestratorEffort: ChatEffort
  // Legacy global model; migrated only to Claude's original default account.
  orchestratorModel?: string
  modelModes?: Record<string, import('./modelToggles').ModelMode | boolean>
  defaultOrchestrator?: { providerId: string; model: string; userSelected?: boolean }
  newProjectProvider?: string // explicit user choice for new projects; never changes existing chats
  // One starting orchestrator per connection. Keys are JSON [engine, stable account id].
  // Legacy global/PE fields remain readable on disk, but cannot override these choices.
  accountOrchestrators?: Record<string, { model: string; effort?: string; userSelected?: boolean }>
  // The starting model (and effort) for orchestrators on every Claude account of the bundle, chosen once
  // in Settings › AI & replies › Models (src/shared/accountOrchestrator.ts claudeBundleOrchestrator). No model:
  // "Default" (Evani.App's usual pick). Unset: never chosen yet, carried over from the old per-account
  // choices in accountOrchestrators (kept on disk, unchanged, for older versions).
  claudeOrchestrator?: { model?: string; effort?: string }
  // Settings > Chat & agents > Models: model ids and effort levels switched off for everyone (you,
  // orchestrators, workers, EVANI AI, web chats, the phone); unset: all on. An effort off is off for
  // every model; at least one model and one effort stay on (src/shared/modelToggles.ts).
  disabledModels?: string[]
  disabledEfforts?: ChatEffort[]
  // Settings > Models > Evani Cloud: the model preferred for image, video and audio generation (a model id
  // each; unset: no preference). cloudCreditsAdded: set once credits have been added or seen (a balance above
  // zero, or a paid receipt); Evani Cloud first applies only after (src/shared/cloudMediaPreference.ts).
  cloudMediaPreferred?: import('./cloudMediaPreference').CloudMediaPreferred
  cloudCreditsAdded?: boolean
  // Per-model effort switches; absent models/levels remain on. v1 keeps explicit model
  // switches even when a provider temporarily offers no enabled model.
  disabledModelEfforts?: Record<string, string[]>
  modelSettingsVersion?: 1 | 2
  // The model ids each OpenAI account has listed so far (key: its account id), so a model it lists
  // for the first time starts Off (src/shared/modelDefaults.ts newModelsOff).
  knownProviderModels?: Record<string, string[]>
  // Where "New project" creates folders.
  projectsRoot: string
  // Moving a project to another Claude account when its own runs low (off unless you turn it on).
  failover?: FailoverSettings
  // How projects get a Claude account: 'manual' (unset; you choose) or 'automatic' (the one with
  // the most usage left, moved between turns; src/shared/accountPolicy.ts, src/main/accountAuto.ts).
  accountMode?: 'manual' | 'automatic'
  // Vibe prompt engineer: turn casual requests into a confirmed brief before agents start (src/main/promptEngineer.ts).
  promptEngineer?: boolean
  // "Research first" go-to sources for every project (src/shared/research.ts); unset: DEFAULT_SOURCE_TOPICS.
  researchSources?: import('./research').SourceTopic[]
  // Inert legacy prompt-engineer choices, retained for readable backwards compatibility.
  promptEngineerModel?: string
  promptEngineerProvider?: string // inert legacy connection; never an active override
  promptEngineerEffort?: import('./promptEngineer').EngineerEffort
  // Voice control ("Hey Evani"), off by default; missing fields use VOICE_DEFAULTS (src/shared/voice.ts).
  voice?: Partial<import('./voice').VoiceSettings>
  // EVANI AI's spoken voice (Settings > Voice); missing fields use TESS_VOICE_DEFAULTS (src/shared/tts.ts).
  tessVoice?: Partial<import('./tts').TessVoiceSettings>
  // How long an agent's ask_user call with wait: true waits for your answer, in
  // minutes (unset: DEFAULT_ASK_MAX_WAIT_MINUTES in src/shared/askUser.ts).
  askUserMaxWaitMinutes?: number
  // "I'm away": decide questions for you after a wait while you're away (src/shared/away.ts,
  // read with awayOf). Unset: off. Global; room for per-project overrides later.
  away?: Partial<import('./away').AwaySettings>
  // How long and detailed the orchestrator's chat replies (and EVANI AI's spoken ones) are;
  // unset or invalid is 'brief' (src/shared/replyDetail.ts, read with replyDetailOf).
  replyDetail?: import('./replyDetail').ReplyDetail
  // Light, dark or Sticker Shop (retro; light underneath): the switch in the top bar, Settings › General.
  // Unset: follow Windows' own setting.
  theme?: 'dark' | 'light' | 'sticker'
  // "Send to <project>" cards (src/shared/handoff.ts): send at once (unset) or put it in that
  // project's message box for you to send ('draft'); read with handoffSendModeOf.
  handoffSend?: import('./handoff').HandoffSendMode
  // Before a pause (Restart & update, Pause all and quit, a usage pause), long workers write a
  // handoff note and long orchestrators compact, so they restart cheaply (src/shared/shrink.ts).
  // Unset: on, over 150k tokens; read with shrinkSettingsOf.
  shrinkBeforePause?: boolean
  shrinkThreshold?: number
  // Tidy (compact) an orchestrator's conversation at the end of a turn once it's this % full
  // (src/shared/autoTidy.ts): 30-90, 0 = off. Unset: 50%; read with tidyPercentOf.
  tidyPercent?: number
  // How much of the PC's RAM, CPU and GPU the work Evani.App's agents start may use, in %
  // (src/shared/resourceBudget.ts): 30-95, unset: 70; read with budgetPercentOf.
  resourceBudgetPercent?: number
  helperLimits?: import('./helperLimits').HelperLimits
  // The busy-computer card (src/shared/busyCard.ts, SAFE-43): true turns it off (unset: on; read with busyCardOn), and
  // when it was last shown on this PC, ms since 1970: it shows at most once every 12 hours (read with busyCardShownAtOf).
  busyCardOff?: boolean
  busyCardShownAt?: number
  // Disk clean-up (src/shared/diskRetention.ts, Settings > Computer & browser > Disk clean-up):
  // screenshot auto-delete and lifetime, builds kept besides the live one, reminder interval.
  // Unset: on, 1 day, 2, 7 days; read with diskSettingsOf.
  diskClean?: Partial<import('./diskRetention').DiskSettings>
  // The file register (src/shared/fileRegister.ts, WORK-23): how long a job may go without a sign of life before it
  // counts as ended (1-48 hours, unset: 6) and the size of what a project's jobs made that raises a warning (1-500 GB, unset:
  // 20). Read with registerSettingsOf; Settings > Computer & browser > Disk space.
  fileRegister?: { heartbeatHours?: number; sizeLimitGb?: number }
  // Pause work (and tidy it up as above) when an account reaches this share of its 5-hour
  // session or weekly limit, and carry on once it resets (src/main/usagePause.ts).
  // Unset: on, at 98%; read with autoPauseOf.
  autoPauseUsage?: boolean
  autoPausePercent?: number
  // "Continue until usage runs out (all jobs)" (src/shared/bundleRunOut.ts): set only by the owner's own click on the
  // bundle card, ends by itself at the bundle's next weekly reset; a window may only turn it off (index.ts settings:set).
  bundleRunOut?: import('./bundleRunOut').BundleRunOut
  // Browser-tab pages run in a process of their own, so a heavy page (a 3D game
  // compiling shaders) can't freeze Evani.App (src/main/browserHostCore.ts).
  // Unset: on (Windows). Read once per run, when the first page opens.
  browserOwnProcess?: boolean
  // What the AI may do in the Browser tab: on or off, Ask for permission or Block list, and the
  // blocked sites (src/shared/browserAgentPolicy.ts; enforced in src/main/browserAgentPolicyCore.ts).
  // Unset: on, Ask for permission, nothing blocked. Read with browserAgentPolicyOf.
  browserAgent?: Partial<import('./browserAgentPolicy').BrowserAgentPolicy>
  // "Let helpers make pictures with Google in the Browser tab" (browser_make_image, src/shared/googlePictures.ts; TOOL-34):
  // Google AI Mode in a hidden tab of its own, no card per picture. Unset: on. Read with googlePicturesOn.
  googlePictures?: boolean
  // "Keep my mouse and apps smooth while helpers work": workers' CPU cap, quiet
  // disk/memory/GPU priority and build-tool limits (src/main/smoothDesktop.ts). Unset: on.
  smoothDesktop?: boolean
  // "Save power" (src/shared/savePower.ts): moving decorations hold still and a reply being typed is redrawn a few times
  // a second instead of every frame. Unset: off.
  savePower?: boolean
  // Evani.Live's "Save power while I'm live": Save power is on while a stream is on air, and back off after it. Unset: off.
  liveSavePower?: boolean
  // "Hide empty project console windows": an empty console window a project's background program left on the screen
  // (a scheduled task or WMI start in a project folder, or Evani's own) is hidden, never closed (src/main/strayConsole.ts,
  // SAFE-16). Unset: on.
  hideStrayConsoles?: boolean
  // "Approve Windows admin prompts for jobs" (src/shared/adminPrompts.ts, src/main/adminPrompts.ts; SAFE-33): on only
  // on the PC and Windows user it was switched on by (pc: pcIdOf). Unset: off. Changed only through its own channel.
  adminPrompts?: { on: boolean; pc: string; at?: number }
  // "RTX acceleration" for Blender Cycles renders (src/shared/rtxRender.ts, src/main/rtxRenderNow.ts; the Evani Bible,
  // SAFE-27): 'auto' uses an NVIDIA RTX card's OptiX with a safe fallback. Unset: off (the owner turns it on).
  rtxAcceleration?: 'auto' | 'off'
  // The content-growth concept picked in the Evani.app tab's overlay
  // (ContentGrowthConcepts.tsx, docs/evani-content-growth-concepts.md). Set: its button goes.
  contentGrowthPick?: { n: number; title: string; at: string }
  // The usage and quality add-ins (docs/addins-proposal.md 1-5; src/shared/addins.ts,
  // read with addinsOf). Unset: on; false turns one off and restores how it worked before.
  addinDoneGate?: boolean
  addinAskFirst?: boolean
  addinLean?: boolean
  addinFreshHands?: boolean
  addinRightSize?: boolean
  // First-use walkthroughs already shown: tour id -> when, and the tour's version then
  // (src/shared/tours.ts, toursSeen.ts). Missing: none seen, so each shows once.
  toursSeen?: Record<string, { at: number; version: number }>
  // The Evani helper (src/shared/helperCore.ts, read with helperOf): on/off, its shortcut key, the
  // day's ignore count, when it last came out and the tips whose card was opened. Unset: on, Ctrl+Shift+H.
  helper?: import('./helperCore').HelperSettings
  // Settings › Tabs: tabs off by default in every project (ids, e.g. "x", "custom:notes").
  // A project's own choice wins (Project.hiddenTabs / shownTabs; src/shared/projectTabs.ts).
  // Unset: every tab shows by default.
  defaultHiddenTabs?: string[]
  // Settings › Tabs › Optional: the optional tabs installed, by id (src/shared/tabCatalog.ts).
  // Unset: none, so an optional tab (X account) is off in every project until installed.
  installedTabs?: Record<string, import('./tabCatalog').InstalledTab>
  // The one-time upgrade check that keeps optional tabs a profile already used (tabCatalog.ts).
  tabCatalogChecked?: number
  // Settings › Tabs › Labs: early features switched on, by tab id (src/shared/collab.ts). Unset: none,
  // so Evani.Collaborate stays off the tab bar and its agent tools closed.
  labsTabs?: string[]
  // The right-hand lane's workspaces, pins and the next new tab's workspace (src/shared/tabWorkspaces.ts).
  // Navigation only: which tabs a project shows is still the lists above. Unset: made on first use
  // from the tabs you have, in your order (one "Core" workspace, nothing hidden).
  tabWorkspaces?: import('./tabWorkspaces').TabWorkspaces
  // Evani.Collaborate: the name other people see for this PC's owner (unset: the Windows user name).
  collabName?: string
}

// A web chat: a plain Claude Code chat with Remote Control on, so it's also at
// claude.ai/code and in the Claude phone app, both ways, while Evani.App runs
// (src/main/webChats.ts). Each project's orchestrator is its local chat: it
// never leaves Evani.App. A web chat sits under its project. (The old Lobby's ones, with no
// project, are moved into Chats once at start: src/main/quickChatsCore.ts.)
export interface WebChat {
  id: string // 'web-<uuid>'
  title: string
  projectId: string | null // null: an old Lobby chat (not about one project), moved into Chats
  // Its Claude Code session id: every start continues that conversation.
  sessionId?: string
  // Its claude.ai/code session, reattached on each start so the link stays the same.
  remote?: { bridgeSessionId: string; url: string }
  createdAt: number
}

export interface AppState {
  bundleFallbacks?: import('../main/bundleFallbackCore').BundleFallbackRecord[]
  bundleHeldStarts?: import('../main/bundleFallbackCore').HeldStart[] // worker launches and resumes held for room (bundleFallback.ts)
  bundleRoomPauses?: import('../main/bundleFallbackCore').RoomPause[] // jobs you paused to make room; they carry on by themselves
  claudePlacement?: import('./claudePlacement').ClaudePlacementState
  claudeDispatches?: import('./claudePlacement').ClaudePendingDispatch[]
  // Evani.App's own messages for an OpenAI or own-model orchestrator, kept until it has read them (main/orchestratorOutbox.ts).
  appOutbox?: import('./claudePlacement').ClaudePendingDispatch[]
  claudePlacementModels?: Record<string, { at: number; models: string[]; failed?: boolean }>
  // Each OpenAI sign-in's credits spent today, from its balance readings (main/codexCreditGuard.ts).
  openAiCreditSpend?: Record<string, import('./codexCreditGuard').CreditSpendDay>
  // Evani credits spent today, from the Evani Cloud wallet's readings (main/evaniDailyCredits.ts).
  evaniCreditSpend?: import('./dailyCreditLimits').CreditSpendDay
  projects: Project[]
  selectedProjectId: string | null
  // Web chats under projects (see WebChat).
  webChats?: WebChat[]
  // The web chat open in the chat side; unset: the selected project's orchestrator.
  selectedWebChatId?: string | null
  settings: Settings
  // Claude accounts you've added (Account 1, the default login, may have an entry for its name).
  accounts?: Account[]
  // The project you last switched to: its orchestrator starts with Evani.App (launcherCore.ts).
  lastActiveProjectId?: string | null
  // "Evani.App is still running in the tray" has been shown once (tray.ts).
  trayNoticeShown?: boolean
  // Collapsible groups in the sidebar's project list (src/shared/projectGroups.ts). Only ids: no project is touched.
  projectGroups?: import('./projectGroups').ProjectGroup[]
  // The order you dragged the projects into (ids; src/shared/projectGroups.ts). Missing: today's order.
  projectOrder?: string[]
}

export interface McpServer {
  name: string
  target: string // command line or URL
  status: string // e.g. "✓ Connected"
  scope?: string // user, local, project, claude.ai ... (filled in by a second call)
}

export interface McpAddInput {
  name: string
  scope: 'local' | 'user' | 'project'
  transport: 'stdio' | 'http' | 'sse'
  commandOrUrl: string
  args: string // space-separated; use quotes for args with spaces
  argv?: string[] // the arguments one by one (an evani://mcp/install link, mcpInstallLink.ts); used instead of args when given
  env: string // one KEY=value per line
  headers: string // one "Header: value" per line
}

export interface FileEntry {
  name: string
  path: string // relative to the project root, forward slashes
  isDir: boolean
  mtimeMs?: number // last changed (files)
  size?: number // bytes (files)
}

export interface FileContent {
  content: string
  binary: boolean
  tooLarge: boolean
}

export interface GitFile {
  path: string
  index: string // status letter in the index (staged side)
  workingDir: string // status letter in the working tree
  modifiedAt?: number // last change on disk (ms), if the file exists
  deletedAt?: number // when the file was deleted (ms), best guess, if it's gone
  deletedApprox?: boolean // deletedAt is an estimate (from its folder's last change)
  archivedAt?: number // you archived this change in Evani.App (hidden from Pending)
}

// A change you archived in the Git tab. Evani.App-only: nothing in the repo
// changes. It stays archived while the file looks the same as when archived.
export interface ArchivedChange {
  deleted?: boolean // archived while deleted
  mtimeMs?: number
  size?: number
  hash?: string // sha1 of the content (small sets only)
  archivedAt: number
}

// A bundle of related changes in the Git tab, sent to Claude for one
// plain-English title (instead of one per file when there are lots).
export interface ChangeGroupSummary {
  key: string
  label: string // e.g. "src/game/" or "Images in assets/"
  count: number
  letters: string // e.g. "12 modified, 400 new, 3 deleted"
  paths: string[] // a sample of the files
  newest?: number // newest change (ms), so an edited group gets a fresh title
}

export interface ChangeGroupDescription {
  key: string
  title: string
  detail: string
}

// ---- The chat (the project's orchestrator conversation) ----

// `time` (ms): when the item was created or first shown; items from old saved history have none (src/shared/messageTime.ts).
export type ChatItem = ChatItemKinds & { time?: number }
type ChatItemKinds =
  // `steer`: sent while Claude was working (`seen` once its turn took it in).
  // `thread`: a message for one thread, relayed by the orchestrator.
  // `forwardedFrom`: sent here from that project with "Send to …" (src/shared/handoff.ts).
  // `remote`: typed on claude.ai or the Claude phone app (a web chat's Remote Control).
  // `workerReport`: not yours: a finished worker's report delivered to the orchestrator (src/shared/workerReportFrame.ts); `text` is its report.
  // `fromAi`: not yours: Evani.App or another agent sent it ("[From Evani.App] …", "[Agent message] …"); shown in the pale blue card (src/shared/messageOrigin.ts).
  | { kind: 'user'; id: string; text: string; images: number; time: number; steer?: boolean; seen?: boolean; thread?: string; brief?: string; forwardedFrom?: string; remote?: boolean; pending?: boolean; submitted?: import('./sentMessageEdits').SentMessageView; workerReport?: { runId: string; worker: string; account: string; task: string; status: import('./workerReportFrame').WorkerReportStatus }; fromAi?: boolean; unanswered?: boolean }
  | { kind: 'assistant'; id: string; text: string; streaming?: boolean }
  // One tool call by the orchestrator. `label` is a one-line description.
  // `images`: pictures in its result (e.g. Chrome screenshots), fetched when shown.
  | { kind: 'tool'; id: string; name: string; label: string; input: string; output?: string; isError?: boolean; done: boolean; images?: ChatImage[] }
  // Claude Code asking whether a tool may run (only outside bypass mode).
  // `site`: the site a browser action targets; `who`: the thread asking (Chrome tools).
  // `toolUseId`: the step it asks about; one card per step (permissionDedupeCore.ts, chatStore.ts).
  | {
      kind: 'permission'
      id: string
      label: string
      detail: string
      decided?: 'allow' | 'deny'
      site?: string
      who?: string
      toolUseId?: string
      consequence?: string
      raw?: string
      // An edit outside the project (src/shared/editGrant.ts): its Allow reads "Allow this change", and
      // `grantFolder` (when it may be granted) is offered as "Allow edits in <grantLabel>".
      outsideEdit?: boolean
      file?: string // the file it would change, shown on the card
      grantFolder?: string
      grantLabel?: string
      // Answered with "Allow edits in <folder>".
      granted?: boolean
      // A step that uses your API keys (src/shared/keyFolderKeys.ts): its buttons' words ("Use it freely
      // in this project" / "Just this once" / "Don't use it", or "Allow this once" / "Not now" for the
      // whole folder or a change to it), and what the card says once answered (`keyChoice`).
      keyUse?: 'read' | 'broad' | 'write'
      allowLabel?: string
      onceLabel?: string
      declineLabel?: string
      allowedLabel?: string
      onceAllowedLabel?: string
      declinedLabel?: string
      keyChoice?: 'freely' | 'once' | 'no'
      scopedTool?: string
      grantedScope?: import('./permissionRegister').ToolGrantScope
      rememberUnavailable?: string
      // "Allow this time" is the main button and "Allow, don't ask again" the second (a custom tab's
      // change action: chat.ts askChoiceInChat).
      primaryOnce?: boolean
    }
  // `link`: a button that switches to that project (e.g. "Sent to Gauntlet ✓" then "Open Gauntlet").
  // `detail`: more about it, shown only on hover (e.g. a safety-check retry's category and try number).
  // source: the job and message it came from (a safety-check stop, a model switch: src/shared/noticeSource.ts);
  // next: one plain sentence on whether you need to do anything.
  | { kind: 'notice'; id: string; text: string; tone: 'info' | 'error'; link?: { projectId: string; label: string }; detail?: string; source?: import('./noticeSource').NoticeSource; next?: string }
  // A thread or the orchestrator needs you (ask_user, see src/shared/askUser.ts): the
  // card shows the request's live state from the window's ask store.
  | { kind: 'ask'; id: string; askId: string }
  // The orchestrator thinks your message is for another project (offer_handoff):
  // "Send to <project>" / Dismiss (src/shared/handoff.ts, src/main/handoffCore.ts).
  | { kind: 'handoff'; id: string; card: import('./handoff').HandoffCard }
  // The orchestrator opened a before/after review in App Studio (studio_review, see
  // src/shared/appStudioApps.ts and src/main/appStudioReviewCore.ts): "Open in App Studio".
  | { kind: 'studio-review'; id: string; card: import('./appStudioApps').StudioReviewCard }
  // A finished file handed to the owner (deliver_file, ASK-21: src/shared/deliveryCard.ts, src/main/deliveryCardCore.ts):
  // its name, the next step and "Open folder" (DeliveryCard.tsx). Kept and put back after a restart.
  | { kind: 'delivery'; id: string; card: import('./deliveryCard').DeliveryCard }
  // A prompt of a project synced with other PCs ("Sync with…", src/shared/projectSync.ts, docs/sync-with.md): where it
  // was typed, which PC runs it and how far it is (SyncJobCard.tsx). Rebuilt from the sync logs when the chat opens.
  | { kind: 'sync-job'; id: string; card: import('./projectSync').SyncJobCard }
  // Claude saved a post draft for X (either drafting tool): a quiet "Draft saved,
  // see X tab › Drafts" with Open (src/shared/xweb.ts, src/main/xWeb.ts).
  | { kind: 'x-draft'; id: string; card: import('./xweb').XDraftNoticeCard }
  // A research worker's "Prior art" report (src/shared/research.ts, src/main/researchCore.ts):
  // findings with links and licences, "Use this approach" / "Build fresh".
  | { kind: 'prior-art'; id: string; card: import('./research').PriorArtCard }
  // A queued message held back as no longer needed (src/main/queueCheckCore.ts): its reason,
  // your words and Send it anyway, live from the project's queue (QueueSkippedNote.tsx).
  | { kind: 'queue-skipped'; id: string; projectId: string; skipId: string }
  // Claude's safety check stopped a message (src/shared/safeguardBlock.ts): a plain
  // card with "Start a new session" / "Try another model" instead of the raw error.
  | { kind: 'safeguard'; id: string; card: import('./safeguardBlock').SafeguardCard }
  // Disk space hasn't been checked for a while (src/shared/diskRetention.ts, src/main/diskClean.ts):
  // Evani.App's own card, no model call: "Open Disk clean-up" / "Later" (DiskReminderCard.tsx).
  | { kind: 'disk-reminder'; id: string; card: import('./diskRetention').DiskReminderCard }
  // EVANI AI's disk_scan looked at every project (src/main/diskClean.ts): the Disk clean-up tab's all-projects view,
  // inline in its chat (DiskAllChatCard.tsx). The owner ticks and confirms there; the AI never ticks or deletes.
  | { kind: 'disk-all'; id: string; at: number }
  // A fixed how-to from Evani.App itself, posted by a button (no model call): its title and its words
  // in markdown (e.g. the Live Stream tab's "How to get your key", src/main/youtubeApiKeyCore.ts).
  | { kind: 'guide'; id: string; title: string; text: string }
  // The project's own model can't be reached (src/shared/ownModel.ts, chat.ts): why, in plain words,
  // with "Try again" and "Switch this project to Claude" (OwnModelDownCard.tsx). It never switches by itself.
  | { kind: 'own-model-down'; id: string; card: OwnModelDownCard }
  // A problem request's 5 Whys, posted by its worker (share_root_cause: src/shared/fiveWhys.ts): information
  // only, with a comment box that sends to that worker's thread. The work never waits for it (RootCauseCard.tsx).
  | { kind: 'root-cause'; id: string; card: import('./fiveWhys').RootCauseCard }
  // A picture ChatGPT made in this chat (src/shared/generatedImages.ts): only its path inside the project
  // (generated-images/<name>.png) and the request, never the picture; the window loads the file when shown.
  | { kind: 'generated-image'; id: string; path: string; prompt?: string }
  // Finished columns or jobs a custom tab posted (src/shared/finishedCards.ts, TOOL-29), stacked when they came within
  // 10 minutes: added by the window itself (ChatPanel.tsx mixFinished), never stored in the chat's history. Information only.
  | { kind: 'finished'; id: string; stack: import('./finishedCards').FinishedCard[] }
  // A finished Evani.commons column's 3D model (src/shared/finishedModels.ts): the chat's 3D viewer, circling it by itself,
  // the newest of a stack shown and the rest listed. Added by the window itself (ChatPanel.tsx mixFinishedModels), never stored.
  | { kind: 'finished-model'; id: string; stack: import('./finishedModels').FinishedModelCard[] }

export interface OwnModelDownCard {
  projectId: string
  name: string // the provider's name, e.g. "Ollama on this PC"
  reason: string // why it can't be used, in plain words
  resolved?: 'ready' // it answered later: the card says so and its buttons go
}

export type PermissionModeName = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions'
// What the permission menu can pick: a Claude Code mode, or CEO mode (OWN-13; it runs on 'bypassPermissions').
export type PermissionChoice = PermissionModeName | 'ceo'

export interface ChatStatus {
  connected: boolean // the orchestrator process is running
  busy: boolean // working on a reply
  busySince?: number
  model?: string
  permissionMode?: string
  compacting?: boolean // compacting the conversation (see contextInfo.ts)
  codexContext?: import('./codexConversation').CodexContext
  inChatTasks?: number // workers or background commands running inside the orchestrator's own session ("Restart chat" waits: chatRestart.ts)
  earlier?: boolean // earlier messages aren't in the chat, only in the Transcript (src/shared/chatWindow.ts)
  readiness?: ClaudeReadiness // can it take a message yet (see chat.ts)
  // Web chats only: its claude.ai/code link, and Remote Control's state
  // ('connecting', 'ready', 'connected', 'reconnecting', 'failed', 'off').
  remoteUrl?: string
  remoteState?: string
}

// Whether a project's Claude Code has started and is signed in, so a message is
// received (chat.ts; the rules are in launcherCore.ts). Messages sent while it's
// starting or not signed in wait in the queue and go once it's ready.
export interface ClaudeReadiness {
  state: 'idle' | 'starting' | 'ready' | 'error'
  reason?: string // for 'error': in plain words
  signedOut?: boolean // for 'error': it isn't signed in
  // For 'error': the project runs on this model of the user's own, and it can't be reached
  // (src/shared/ownModel.ts). Never a Claude sign-in problem; messages wait until it answers.
  ownModel?: { id: string; name: string }
  // While it is starting: the engine didn’t answer in time and Evani.App is trying again by itself (REPO-46,
  // shared/chatRetry.ts): the live line with its try count and Stop.
  retry?: import('./chatRetry').ChatRetryView
  // For 'error': the owner pressed Stop on the retries; nothing starts again until Try again or his own message.
  retryStopped?: boolean
  since?: number
}

// Settings > General > "Create Evani.App shortcut" (src/main/shortcut.ts).
export interface ShortcutState {
  file: string
  exists: boolean
  problem?: string // it exists but doesn't launch this Evani.App properly
}

export interface ShortcutStatus {
  unavailable?: string // why it can't be made here
  command: string // the same, to run by hand in PowerShell
  startMenu: ShortcutState
  desktop: ShortcutState | null // null: there's no desktop shortcut
}

export interface ChatState extends ChatStatus {
  items: ChatItem[]
}

export interface ImageAttachment {
  mediaType: string // e.g. image/png
  data: string // base64
}

// A plain-English label for one changed file, written by Claude.
export interface ChangeDescription {
  path: string
  title: string // a few words: what the change does
  detail: string // a sentence or three
}

// A thread on the project side: one task the orchestrator handed to a worker
// agent, tracked through Claude Code's hooks.
export interface AgentRun {
  helperMeter?: import('./helperLimits').HelperMeter
  claudeCheckpoint?: { at: number; session: string; model: string; safe: boolean; effort?: string; estimate?: number }
  editReplaced?: boolean // original run was stopped for a user-confirmed scoped replacement
  id: string // Claude Code's agent_id
  worker: string // e.g. "opus-high"
  workerModelJob?: string // trusted launch provenance; never inferred from a continuation's prose
  submittedRequest?: import('./submittedRequest').SubmittedRequest | null // null: launch attribution was ambiguous
  // Its start brief carried a Launch Pad release run token ("Launch Pad release run: lp-…", src/shared/launchPad.ts): the
  // one-run release grant serves only the first such helper of its request (launchPadGrantCore.ts, ASK-26).
  launchPadToken?: string
  // Started during a scheduled run (ASK-16): that schedule's name. Its questions take their recommended option, with no card.
  scheduled?: string
  // The request it was filed under before the load-time re-sort moved it to its piece of work's request
  // (src/main/requestResortCore.ts). Undo: put `from` back as submittedRequest and keep this record (a
  // run carrying it is never moved again).
  requestMovedFrom?: { from: import('./submittedRequest').SubmittedRequest | null; at: number; why: string }
  // Its job, task and request, set by Evani.App at its start (Stage 5 S3, src/shared/startPacket.ts; switch
  // jobs.binding): saved with it, so its report lands on that job whenever it arrives and a resumed or
  // replacement helper keeps the same job. `mode` "shadow": recorded and compared only; "on": it decided.
  start?: import('./startPacket').StartIds
  qqTaskId?: string // main-process task identity, saved across continuations
  modelUserSelected?: boolean
  // The owner's own model decision for this task, from his answered card in this project (Evani.App checked the card;
  // an agent's words never set it): `keep` true keeps it on its model and it waits for that model's room (no Opus
  // fallback); otherwise its next pick-up carries on in the same thread on `model` (shared/ownerModel.ts).
  ownerModel?: import('./ownerModel').OwnerModelChoice
  task: string // the short description the orchestrator gave it
  // What it's about, for the Threads tab's grouping (src/shared/threadTopics.ts): named by the
  // orchestrator ("Topic:" in the brief), carried on, inferred at start, or set by the one-off
  // re-sort of older threads. Saved alongside: submittedRequest and the thread links are untouched.
  topic?: string
  topicFrom?: import('./threadTopics').TopicFrom
  // A clearer heading for the topic's group, set by the orchestrator (thread_edit group_title): shown
  // instead of the topic's name; the latest one in the group wins. The topic itself stays as it was.
  topicTitle?: string
  topicTitleAt?: number
  now?: string // what it's doing right now (its latest tool call)
  steps: number // tool calls so far
  startedAt: number
  endedAt?: number
  summary?: string // its final report
  resolved?: boolean // you marked it resolved
  // You paused just this job (src/main/jobPause*.ts): it ended its turn at a
  // safe point and waits for Resume, so it still counts as unfinished.
  paused?: boolean
  files?: string[] // files it wrote or edited (full paths)
  // Stage 5b C5: its task's own copy of the project, made by Evani.App (checkpoints carry it: jobBridgeCore.ts)
  copy?: { folder: string; branch: string; base?: string; head?: string }
  account?: string // the Claude account it ran on (see Account; unset: Account 1)
  // Not one of the orchestrator's workers (e.g. an App Studio design edit, worker
  // "app-studio"): its model's label and effort, and its own session (for its transcript).
  model?: string
  // Execution identity, captured when this run starts. `account` above remains
  // the transcript's storage owner and is not the provider for a custom model.
  modelProvider?: { id: string; name: string; managedCloud?: boolean }
  effort?: Effort
  sessionId?: string
  // "Done means checked" (src/main/doneGateCore.ts): whether a check passed after its
  // last edit when it finished, and how many check runs failed (for "Right-size workers").
  check?: import('./doneCheck').RunCheck
  // You pressed Needs changes on its ready card ("Right-size workers": the next try moves up).
  sentBack?: boolean
  // Its memory got very long and it handed over to a fresh worker ("Keep workers lean",
  // src/main/leanCore.ts): not finished, so no ready card of its own.
  handedOver?: boolean
  handedOverWhy?: string // why, when it wasn't its memory (e.g. "you switched it to Sonnet · medium")
  // You switched its worker from the Threads row (src/shared/workerSwitch.ts): where that
  // stands, and a plain remark when a switch was called off.
  switchTo?: import('./workerSwitch').WorkerSwitch
  switchNote?: import('./workerSwitch').SwitchNote
  // It was started on a model or effort switched off in Settings > Models and runs on the nearest
  // that's on: the one line its thread shows (workerSwitchedNote, src/shared/workers.ts).
  modelNote?: string
  // Automatic accounts started it on another model or account than the orchestrator asked, for
  // usage: the one plain line its thread shows (src/shared/workerRoute.ts, main/workerRouteCore.ts).
  routeNote?: string
  // What it left running that Evani.App shut down once it finished, and what it kept (src/main/helperLeftovers.ts, SAFE-15).
  shutDownNote?: string
  // It carries on another worker's thread (src/shared/threadChain.ts): that run's id, and
  // why that one handed over. Threads shows the chain as one row.
  continues?: string
  continuesWhy?: string
  // The helper whose own Agent call started this one (activity.ts, from the PreToolUse hook's agent id of that call; never
  // from words). Evani.commons treats a helper, the helpers it starts and the one that started it as one line
  // (commons.ts runLineage): a column's author never reviews it through a helper of its own.
  launchedBy?: string
  // How Evani.App saw it start (activity.ts): the orchestrator's Agent call, a helper's (launchedBy), a tab's start, Evani.App's
  // own start of a session, or "unknown" (no launch matched it, or its caller couldn't be read). `launchRival`: it was matched
  // to its launch by order while another caller's launch of the same type was pending, until its ticket confirmed it. A
  // review is never taken from a helper whose line holds a run started in a way Evani.App can't vouch for (commons.ts).
  launchedFrom?: 'orchestrator' | 'helper' | 'tab' | 'app' | 'unknown'
  launchRival?: true
  // Evani.App itself handed `from`'s task to this run (src/shared/adminJobChain.ts): written by activity.ts only, when it
  // links the run, and dropped by a later relink. Only these hand-overs carry a job's owner-approved admin yes on (SAFE-33).
  appHandover?: import('./adminJobChain').AppHandover
  // Ask-first mode, the owner's own choice for this job after an automatic check blocked a step (src/shared/askFirst.ts,
  // SAFE-29): this run and every run that carries it on ask him before each step that needs approval, whatever the
  // project's mode is. Set on the fresh run that started in that mode; kept in Evani.App's own records only.
  askFirst?: { at: number; blocked: string; from?: string }
  // The permission mode the owner's chat was in when this job was requested: its mode, whether CEO mode was on, and
  // when (src/shared/jobPermission.ts, OWN-13). Set when the run starts; a run carrying a job on reads its job's first.
  permission?: import('./jobPermission').PermissionMark
  // Its automatic-check card, on the run whose step was refused: open, or how the owner answered it (one card per job).
  askFirstOffer?: 'open' | 'accepted' | 'declined'
  // Its task's root brief, kept in Evani.App's brief store (src/main/taskBriefs.ts) by this key when it started:
  // its own first brief, or, for a carry-on, the root brief of the worker it carries on (src/shared/rootBrief.ts).
  // Carry-on prompts take "the original task" from here, so it is never dug out of nested prompt text.
  briefKey?: string
  // The link it had before it was moved to the worker it really carries on (workerResume.ts repair).
  relinkedFrom?: string
  // It handed over and this run carries its work on (src/shared/carriedOn.ts): written on the OLD run whenever a
  // carry-on is linked (a start that names it, a relink, a tab's fresh helper, thread_edit carried_on), so a hand-over
  // is a state, "Carried on by …", never an ending that raises stuck, unfinished or needs-help alarms. Saved with the
  // activity file, so it survives a restart and a move of the chat to another account.
  carriedOnBy?: import('./carriedOn').CarriedOnBy
  // The orchestrator moved this task out of the request it was misfiled under (thread_edit move_out, 11 Dec 2026): the
  // request it was under, when, why, and where it went. Its request, token, QQ task and start ids now name where it went.
  movedOut?: { from?: string; to: string; at: number; by: 'orchestrator'; why: string }
  // Where on the plan the job stood when this worker took over (src/shared/handoverMark.ts):
  // the plan bar draws a marker there. Unset when the worker before had no plan.
  handoverAt?: import('./handoverMark').HandoverAt
  // Its tool-call count when its current milestone began (so the point above matches the bar).
  phaseMark?: import('./handoverMark').PhaseMark
  // Its QQloop (docs/qqloop.md): the reviews it asked for, each round's issues, where the loop stands.
  qq?: import('./qqLoop').QQState
  qqRecommendation?: import('./qqReviewerRoute').QQRecommendation
  qqDefaultCap?: number // settings snapshot at job creation; per-job override still wins
  // It carried on a plan and sent one of its own: milestones done before it stay in front,
  // so its step n is step n + this on the bar (src/shared/planCarry.ts).
  planStepOffset?: number
  // Its milestone plan (submit_plan; src/shared/milestones.ts), shown as a bar on its row.
  plan?: import('./milestones').MilestonePlan
  // Thread tidy (src/main/threadTidyCore.ts): when it last took a step; how it ended when
  // it wasn't its own final report; and, once tidied out of the list, why (Restore brings it back).
  lastAt?: number
  endedHow?: EndedHow
  archived?: ThreadArchive
  // Being closed while a helper of it still worked (src/main/closingArchiveCore.ts): its row reads "Closing…" until
  // nothing of it runs, then `archive` is applied and this is cleared. Saved, so a restart still completes it.
  closing?: ThreadClosing
  restoredAt?: number // you brought it back from Archived: not tidied again unless it does more
  // Who brought it back and why, when it was not a deliberate restore (a custom tab woke it for its next round:
  // src/shared/tabHelper.ts tabWakeArchive), e.g. "by its tab (Evani.commons) for its next round; it had been archived
  // by the orchestrator: …". Shown on its timeline and its job.
  restoredBy?: string
  // Its last check's settled place (Verified, Committed, Done, Resolved) for this very end, so a restart shows it
  // there until the session's own check comes in (src/shared/rememberedReview.ts). Optional: older runs have none.
  lastReview?: import('./rememberedReview').RememberedReview
  // It ended early (stopped on purpose, or failed and being picked back up): src/shared/workerEnd.ts.
  end?: import('./workerEnd').WorkerEnd
  // Its row was added but its helper never started (src/main/ghostWorkerCore.ts): ended and archived, out of the thread it was added to.
  neverStarted?: { at: number; why: string; continued?: string }
  // It is running but made no progress for a while, and asks for help (src/shared/threadHelp.ts).
  // Optional: older saved threads have none (a stuck ended one's request comes from `end`).
  help?: import('./threadHelp').HelpRequest
  // Help requests closed when the thread was archived, with the archive reason (threadTidyCore.ts closeArchivedRun). Old text is kept, never deleted.
  helpHistory?: (import('./threadHelp').HelpRequest & { resolvedAt: number; resolvedBy: string })[]
  // What Evani.App's progress checks on it found, newest last (at most CHECKS_KEPT; threadHelp.ts).
  // Optional: older saved threads have none.
  checks?: import('./threadHelp').StallCheck[]
  // The last zero-token look at it after a quiet stretch (src/main/sessionLifeCore.ts): alive (its AI
  // still streams, a step is open, a command it waits for still works) or what was wrong, in plain
  // words. The row's status chip reads it (src/shared/runStatus.ts). Optional: older threads have none.
  life?: { at: number; busy: boolean; what: string; waitsFor?: string } // waitsFor: its own background run it only waits for ("its test run"; workingTruth.ts)
  // A check found it healthy while it was quiet (the orchestrator's thread_edit healthy, or Check now's
  // own look finding it alive): the row shows "Checked · healthy" instead of Stuck for one full quiet
  // window after it (src/shared/runStatus.ts), and the stall watch waits that long too. Any new step
  // clears it. Optional: older threads have none.
  healthy?: import('./runStatus').HealthyMark
  // Its branch in the merge line (MERGE-04; src/shared/mergeLine.ts, src/main/mergeLineCore.ts): waiting its turn, being
  // merged, sent back with the reason, or merged with its commit. Kept on the thread so the row can say so, a handed-in
  // helper counts as finished, and the line can be rebuilt from the threads after a restart. Optional: most have none.
  mergeLine?: import('./mergeLine').RunMergeLine
  // The stall the stuck sweep already told its orchestrator about (its stamp: last move and healthy check,
  // src/main/stuckNoticeCore.ts), saved so a restart never tells it again (ORCH-32). Optional: none means never told.
  stuckTold?: string
  // Times Evani.App asked the orchestrator to get this ended thread going before asking you
  // (at most ORCHESTRATOR_TRIES over a thread, threadHelp.ts). Optional: none means 0.
  orchestratorAsks?: number
  // Its own support requests to the orchestrator (ask_orchestrator) and their answers, newest last
  // (at most 6; src/shared/askOrchestrator.ts). Optional: older saved threads have none.
  orchestratorRequests?: import('./askOrchestrator').OrchestratorRequestEntry[]
  // Stage 5 S6 (jobs.plans on): a step it still marked "blocked" (an older prompt) went to the orchestrator as its own
  // request; until the orchestrator answers (or its next plan step) its task reads "Working · orchestrator helping".
  stepHelp?: { at: number; step: number; why: string }
  // Messages with other agents through the message hub (src/shared/agentHub.ts), newest last (at most 30).
  agentMessages?: import('./agentHub').AgentMessageEntry[]
  // Durable automatic recovery budget for this exact original-human task.
  incompleteRecovery?: { taskKey: string; attempts: number }
  // In Needs help: the orchestrator's recovery attempts (at most two), then your help card, and
  // what the orchestrator did (src/shared/threadRecovery.ts). Optional: older threads have none.
  recovery?: import('./threadRecovery').ThreadRecovery
  // A helper a custom tab started (TOOL-26, src/shared/tabHelper.ts): its turns end by design and the tab wakes it with
  // agents.send, so a normal end is "waiting for its tab", never unfinished. settledAt: its tab's run ended, so it is done.
  // stalledAt: its column is in its tab's open run but nothing of it has run or moved for the stall time (needs a look).
  tabHelper?: { tabId: string; settledAt?: number; stalledAt?: number }
  // It only waits for other running or unfinished work (src/shared/dependencyWait.ts): the Threads
  // tab files it under Waiting, never Needs help. Optional: older saved threads have none.
  waitingFor?: import('./dependencyWait').WaitingFor
  // What it waits for, recorded by the part of Evani.App that made it wait (Stage 5 S1, src/shared/jobWaits.ts;
  // switch jobs.waits): a card of yours, another task, a review, usage, the update, a device, the internet …, each
  // with what ends it. `mode` "shadow": recorded and compared only; "on": every screen reads "Waiting for …", and
  // the repair desk, the stall watch, the heartbeat and the end-of-run tries leave it alone until it ends.
  wait?: import('./jobWaits').RunWait
  // The last wait it had, once it ended (what arrived), for its row and its timeline: "Resumed after your decision".
  waitEnded?: import('./jobWaits').WaitEndedMark
  // How its task ended, decided by Evani.App from its record when its turn ended (Stage 5 S5, src/shared/jobEndings.ts;
  // switch jobs.endings): Done, Done with notes, Failed or Stopped, or who carries it on (picking back up, fixing, the
  // orchestrator helping). For one end only (endedAt). `mode` "shadow": recorded and compared only; "on": every screen
  // reads it, and the repair desk, the confirmation pass and the check-ins leave an ended task alone.
  ending?: import('./jobEndings').RunEnding
  // The ends at which Evani.App sent it back once, and asked the orchestrator once, for a real gap of its own (S5).
  endingTries?: import('./jobEndings').EndingTries
  // Its final report as the one form (Stage 6 T10, submit_report; switch tools.reports): the fields, their rendering in
  // the report format, and when it arrived (saved the moment it arrived, before any check). S5 decides from its fields.
  formReport?: import('./reportForm').FormReport
  // Its turn ended waiting for its own wake-up (ScheduleWakeup), due then: past it with no step, its turn simply ended.
  wakeAt?: number
  // It handed over, and the job was finished without a fresh worker (the orchestrator did the
  // rest itself, or its work is committed): no longer waiting for one, never "Couldn't finish".
  finishedElsewhere?: import('./workerEnd').FinishedElsewhere
  // Its delivery was confirmed after it ended without a recorded final report or passing check
  // (src/main/deliveryConfirmCore.ts): by Evani.App from its transcript, or by the orchestrator
  // (thread_edit delivered). Counts only for the end it was made for (endedAt).
  // outside: it changed files outside this project's folder (another copy or worktree).
  deliveryConfirmed?: { by: 'evani' | 'orchestrator'; at: number; endedAt: number; why: string; outside?: boolean }
  // A research helper's Prior art report, saved into .vibedeck/research/ (src/main/research.ts):
  // its delivery. Cleared when it starts again (src/shared/researchDelivered.ts).
  researchReport?: { file: string; at: number }
  // The confirmation pass asked it to finish or fix its work once (the end it was asked at).
  deliveryRerun?: number
  // The end (endedAt) the confirmation pass last looked at: it looks once per end, also across restarts.
  deliveryChecked?: number
  // The group's one completion report was posted (src/main/deliveryReportCore.ts), keyed by group.
  // text: the short copy its row shows.
  deliveryReport?: { key: string; at: number; text?: string }
  // The usage account you chose for this worker's thread (src/shared/workerAccount.ts): it
  // beats the project's pin and automatic assignment from the worker's next start. Unset:
  // automatic. Every worker of the thread carries it; `account` above is what it ran on.
  accountChoice?: string
  accountChoiceProvenance?: 'user' | 'job' // legacy unmarked choices cannot authorize an override
  // The Claude account the owner's own words or click chose for this worker (OWN-01): binding until Claude itself
  // refuses it, kept for its resumes (src/shared/claudePlacement.ts ownerChoice). Unset: no such choice.
  ownerAccount?: string
  // It ran on a different account from its orchestrator, so in a session of its own
  // (src/main/workerAccount.ts): that session's id, for its transcript.
  workerSessionId?: string
  routedCheckout?: { folder: string; branch: string } // required on every continuation of a routed writer
  codexThreadId?: string // the helper's own resumable Codex conversation
  codexModel?: string // exact model id, independent of its display label
  codexEffort?: string // includes levels outside Claude's Effort
  // Pictures ChatGPT made in this thread (src/shared/generatedImages.ts): their paths inside the project only,
  // shown in the thread view. Optional: older threads go without.
  generatedImages?: import('./generatedImages').GeneratedImage[]
}

//   stopped      it was stopped (by you or the orchestrator) before it reported
//   failed       Claude Code reported it failed (e.g. its API calls kept failing)
//   lost         it vanished with no final event
//   closed       its orchestrator's session ended while it worked
//   interrupted  Evani.App closed or restarted while it worked
export type EndedHow = 'stopped' | 'failed' | 'lost' | 'closed' | 'interrupted'

// A thread taken out of the Threads list: kept with its history, shown under Archived.
// A close asked for while a helper still worked (src/main/closingArchiveCore.ts).
export interface ThreadClosing {
  at: number // asked for
  deadline: number // a helper still running then is stopped (at + 30 s)
  key: string // the close it belongs to: its thread head, or the request row key
  by: "owner" | "orchestrator" | "app"
  archive: ThreadArchive // applied once nothing of it runs
  row?: string // a whole request row (threadTidy.ts setPromptArchived) closed with it
  owner?: true // the owner's own archive of that row
  forced?: number // when Evani.App stopped a helper that had not finished in time
}

export interface ThreadArchive {
  at: number
  reason: string // plain words, e.g. "Its worker's record is gone and it changed no files."
  label?: string // a short tag on its row, e.g. "Stopped on purpose"
  auto?: boolean // tidied automatically (not by the orchestrator)
  // The owner's own Archive click (the Threads tab's threads:archivePrompt, src/main/threadTidy.ts).
  // Absolute: nothing automatic brings it back, only the owner's Restore (src/shared/ownerArchive.ts).
  byUser?: true
}

// Something that needs you.
//   blocked  a write outside the project folder was stopped (Allow or Dismiss)
//   notice   Claude is asking for permission or waiting for your reply
export interface WaitingItem {
  id: string
  kind: 'blocked' | 'notice'
  agentId: string // 'orchestrator' or a worker's agent_id
  time: number
  text: string
  path?: string // the blocked file
}

export interface ProjectActivity {
  runs: AgentRun[] // newest first
  waiting: WaitingItem[] // newest first
  // Threads that started before this may have been dropped from `runs` (it keeps only the newest
  // RUNS_KEPT): a mark that only moves forward (promptGroups.ts nextHistoryFrom), so a list that dips
  // below full (a Stop removing a thread) never makes older requests' helpers look lost. Saved.
  historyFrom?: number
  // The orchestrator itself: whether it's mid-turn, and the files it has
  // written or edited during that turn (full paths).
  orchestrator?: { busy: boolean; files: string[] }
  // Legacy execution plan only. Reconciled to history on restoration/lifecycle boundaries.
  orchestratorPlan?: import('./milestones').MilestonePlan
  retiredOrchestratorPlans?: import('./milestones').RetiredOrchestratorPlan[]
  // The orchestrator's own QQloop, when it changed files itself (a worker's is on its run).
  orchestratorQQ?: import('./qqLoop').QQState
  // What each agent is on right now, from its own task list (src/shared/stepHint.ts), by agent id
  // ('orchestrator' or a worker's). A hint for the plan bar only; not saved.
  stepHints?: Record<string, import('./stepHint').StepHint>
  // The last automatic tidy that took leftovers out of the list (src/main/threadTidy.ts).
  tidied?: { at: number; count: number }
  // Stage 5 S2 (switch jobs.readers): the job record's views, so every view reads one record (src/shared/jobStatus.ts).
  // Not saved: added to each update sent to the window and the phone (src/main/activity.ts activityForViews).
  jobs?: import('./jobStatus').ActivityJobs
}

// ---- Thread lifecycle (see src/main/threadReview.ts) ----
// Where a finished thread stands, worked out from its transcript and git:
//   waiting    its report asks you a question or needs a decision
//   review     its changes are uncommitted (Ready for review)
//   verified   you've checked it; not committed yet
//   committed  every file it changed is in a commit made after it started
//   done       it changed no files (shown under Resolved)
//   resolved   you closed it with ✓
export type ThreadMark = 'verified' | 'resolved'
export type ThreadState = 'waiting' | 'review' | 'verified' | 'committed' | 'done' | 'resolved'

export interface ThreadCommit {
  hash: string
  short: string
  subject: string
  time: number // ms
}

export interface ThreadReview {
  agentId: string
  state: ThreadState
  mark?: ThreadMark // what you set by hand
  uncommitted: string[] // files it changed that aren't committed (repo-relative)
  committed: string[] // files it changed that are in a later commit
  commit?: ThreadCommit // the latest commit with its files
  commits: number // how many commits its files are in
  ownCommits?: ThreadCommit[] // commits made while it worked, with its files (newest first; threadScopeCore.ts)
  ownFiles?: string[] // its files in those commits (repo-relative)
  question?: string // the line of its report that asks you something
  unknown?: boolean // its transcript wasn't found, so its files are unknown
  noGit?: boolean // the project isn't a git repository
  report?: string // its full final report, when the run's own summary had to be cut short
}

export interface ThreadReviews {
  reviews: Record<string, ThreadReview> // by agent id (finished threads only)
  checkedAt: number
  gitRoot?: string // the repository the paths are relative to (when there are open threads)
}

// One of your Claude plan limits, e.g. the 5-hour session or the week.
export interface UsageLimit {
  label: string
  percent: number // 0-100 used
  resetsAt: string // ISO time
  model?: string // absent: account-wide; otherwise only this reported model/family
  checkedAt?: number // when THIS window was observed; partial updates preserve others
  estimated?: boolean // the meter moved it on from the last reading (shared/usageEstimate.ts): shown "~"
  uncapped?: boolean // Session only: the last full reading had no 5-hour window (no session cap), kept as 0%
}

export interface GitCommit {
  hash: string
  subject: string
  body: string
  author: string
  date: string // ISO
}

// ---- Restart & update (see src/main/update.ts and scripts/updater.mjs) ----

// What a build was made from; written by the updater to out/main/vibedeck-build.json.
export interface BuildInfo {
  commit: string
  short: string
  dirty: boolean // built with uncommitted changes
  changedFiles: number
  subject: string // the commit's subject line
  builtAt: string // ISO
  // Hash of the files it was built from (scripts/buildFingerprint.mjs); absent
  // in builds from older updaters. See src/main/updatePending.ts.
  fingerprint?: string
  version?: string // the app's version (the Rust app's updater carries it)
  // The window's version label (src/shared/buildLabel.ts), stamped when the build was made (rust-shell/scripts/buildStamp.mjs).
  count?: number | null // commits up to `commit`; null when Git couldn't say
  unsaved?: boolean // built with changes that aren't in `commit` (the label's "+")
  kind?: string // 'self' (Restart & update), 'release' (the website build), 'test' or 'beta'
  // Its window was updated without a restart (src/main/liveUpdate.ts): the
  // background bundles were checked to be the same as this tree's.
  live?: boolean
}

// The outcome of the last update, from the updater (update/last-result.json).
export interface UpdateResult {
  id: string
  result: 'success' | 'failed'
  time: string // ISO
  build?: BuildInfo // the new build (success)
  previous?: string // the build it replaced or went back to
  step?: string // the step that failed
  reason?: string
  changed?: boolean // failed after changing the build, so it was rolled back
  report?: string // error report file (failed)
  seen?: boolean
  live?: boolean // only the window was updated, without pausing any work (src/main/liveUpdate.ts)
  // The updater stopped part-way without a result; Evani.App noticed on its
  // next start (src/main/updateRecoveryCore.ts).
  interrupted?: boolean
  // Settings › Recover put the earlier version back (or tried to: failed means
  // the version before the Recover runs again). src/main/recover.ts.
  recovered?: boolean
  // How long it took, phase by phase (rust-shell/scripts/shellInstall.mjs updateTimings).
  timings?: UpdateTimings
}

// Each phase of a Restart & update and where the owner was meanwhile: `running` (built and
// test-started while Evani.App kept running), `paused` (the safe pause), `closed` (Evani.App
// closed: the swap and the start until it reported healthy). `complete` false: written before
// the new version started, so its start isn't counted yet.
export interface UpdateTimings {
  phases: { phase: string; ms: number; while: 'running' | 'paused' | 'closed' }[]
  runningMs: number
  pausedMs: number
  closedMs: number
  totalMs: number
  complete: boolean
}

// Settings › Recover (src/main/recover.ts): the one earlier version kept, and whether it can go back.
export interface RecoverInfo {
  available: boolean
  why?: string // plain, when it can't: shown under the disabled button
  version?: string // the version it goes back to
  label?: string // its build ("410fd3e + 3 uncommitted changes") or "version 0.2.2"
  keptAt?: string // ISO: when it was kept
  current?: string // the version running now
  currentLabel?: string
  how?: 'app-files' | 'install' | 'release' // where it comes from: kept on this PC, or downloaded again
  sizeMb?: number // disk the kept copy uses
  dataNote?: string // plain, when the older version may not read today's data
}

export interface UpdateStatus {
  // Why Restart & update can't be used right now (e.g. in `npm run dev`), if so.
  unavailable?: string
  build: BuildInfo | null // the build that's running
  lastResult: UpdateResult | null // only when you haven't dismissed it yet
  reopenChats: string[] // projects whose orchestrators were running before the restart
  // What shrinking long sessions saved before the restart (src/shared/shrink.ts), if anything.
  shrink?: import('./shrink').ShrinkSummary
}

// ---- Pausing work for an update (see src/main/pause.ts) ----

// One worker agent that's running (from Threads).
export interface WorkingAgent {
  id: string // Claude Code's agent id (SendMessage resumes it)
  worker: string // e.g. "opus-high"
  task: string // its title
  // Its handoff note, written just before the pause (src/shared/shrink.ts): a fresh
  // worker starts from it instead of this one being resumed with its whole context.
  note?: string
  // After the restart: it couldn't be resumed (src/main/pausedWorkersCore.ts), so a
  // fresh worker of the same type carries on from where it got to, with this prompt.
  continuation?: string
  // The step it was in the middle of when the pause closed its session (cut
  // off): after the restart it checks whether it took effect and runs it again.
  step?: string
  // What that step was (src/shared/pauseSteps.ts): an outward one is checked before it is run
  // again, a git one starts with git status, a heavy one (tests, a build) was stopped and runs again.
  stepHold?: import('./pauseSteps').StepHold
  stepHeavy?: boolean
}

// What's running in one project right now.
export interface ProjectWork {
  projectId: string
  name: string
  orchestratorBusy: boolean // mid-turn
  agents: WorkingAgent[]
  held: number // messages the queue is holding until after the update
}

// What's running across all projects (only projects with something going on).
export interface WorkSummary {
  projects: ProjectWork[]
  busyOrchestrators: number
  workingAgents: number
  heldMessages: number
  // Helpers on the helper host that keep running through Restart & update (src/shared/restartKeepsGoing.ts): not in
  // `projects` or the counts above, since nothing pauses or waits for them. Unset or empty: none (or a disruptive update).
  keepsRunning?: import('./restartKeepsGoing').KeptHelper[]
  // The merge line's check under way (its branch, and when the line began on it): it keeps running through Restart &
  // update (src/shared/restartDialog.ts mergeCheckLine). Unset: none.
  mergeCheck?: { branch: string; startedAt: number }
}

// 'idle': wait until everything has finished; the queue holds new messages.
// 'now':  pause at a safe point: no new step starts, each agent finishes the
//         step it's on and ends its turn, so it can carry on with its context
//         after the restart (see src/main/pause.ts).
export type PauseMode = 'idle' | 'now'

// Why the work is being paused: Restart & update, or "Pause all and quit"
// (Evani.App closes and picks the work up next time it starts).
// 'usage': the account is nearly at its plan limit (src/main/usagePause.ts): work
// stays paused, without quitting, until the limit resets.
// 'user': you pressed Pause (a chat, its threads, Burn mode or EVANI AI; src/main/workPause.ts):
// that project's work stays paused until you press Resume, even across a restart.
export type PausePurpose = 'update' | 'shutdown' | 'usage' | 'user'

// A step (tool call) an orchestrator or agent is still in the middle of.
export interface InFlightStep {
  projectId: string
  projectName: string
  who: string // "Orchestrator" or the thread's title
  what: string // e.g. "Bash: npm run build"
  since: number // when it started (ms)
  agentId?: string // the worker's agent id ('orchestrator' for the orchestrator's own steps)
  toolUseId?: string // the tool call (a heavy one is stopped by its process tree)
  // What it is (src/shared/pauseSteps.ts classifyStep): a git step, a file write or an outward one
  // is waited for; a heavy one (tests, a build) is stopped at once; anything else gets CUT_MS.
  hold?: import('./pauseSteps').StepHold
  heavy?: string // the computer queue's kind: 'tests', 'build' …
  doing?: string // "finishing a merge"
}

export interface PauseState {
  // waiting:  "Wait until all work has finished"
  // pausing:  stopping at a safe point (no new steps start; running ones finish)
  // stuck:    something hasn't stopped within the timeout: Force or Cancel
  // updating: saving, checking the folder builds, closing and handing over to the updater
  // held:     the update failed (its last check, its start, or its build): all work
  //           stays paused while the orchestrator of Evani.App's own project fixes
  //           it; it unpauses after a successful update or when you resume anyway
  phase: 'none' | 'waiting' | 'pausing' | 'stuck' | 'updating' | 'held'
  hold?: UpdateHold // held: what failed
  mode?: PauseMode
  purpose?: PausePurpose // absent: 'update'
  resumeWork?: boolean
  summary?: WorkSummary // what was running when the pause began
  step?: string // plain words for what's happening, e.g. "Pausing 3 agents…"
  inFlight?: InFlightStep[] // pausing/stuck: the steps still finishing
  // pausing: the projects not saved yet, each with why and how long (src/shared/pauseSteps.ts).
  waitingFor?: import('./pauseSteps').PauseWaitRow[]
  startedAt?: number // pausing/stuck: when the safe pause began (ms); waiting: when the wait began
  timeoutMs?: number // pausing: how long before it counts as stuck; waiting: when it pauses safely instead
  error?: string // the update couldn't start (work carries on)
  startedOn?: 'phone' // started from Evani Remote's phone (the confirm window says so)
  recoverTo?: string // Settings › Recover: the pause is for going back to this version (src/main/recover.ts)
  // Restart & update builds first (src/main/updateStage.ts): the new version is being built and
  // test-started while everything keeps running (phase none, or held); the pause comes after.
  staging?: { startedAt: number; step: string }
  // "Save to GitHub, then restart & update" (src/main/shipPipelineCore.ts): its step list while it runs, and after it
  // stopped or waits (which step, and why); absent when this PC never sends to GitHub.
  pipeline?: import('./shipPipeline').ShipPipelineView
}

// Shown in each resumed chat after a restart (see pause.ts, resumeNotice).
export interface ResumeNotice {
  projectId: string
  text: string
  tone: 'info' | 'error'
}

// Saved before the updater starts, and carried out once by the next healthy
// start (the new version, or the previous one after a rollback):
// update/resume-plan.json in the app-data folder. Held messages aren't in it:
// the queue keeps them (message-queue.json) and sends them afterwards.
export interface ResumePlan {
  version: 2
  createdAt: number
  mode: PauseMode | 'bootstrap' // bootstrap: written by the updater's --resume-plan
  resumeWork: boolean // "Resume paused work after restart"
  // 'shutdown': written by "Pause all and quit" (or Windows shutting down
  // mid-pause); the next normal start carries it out. Absent: 'update'.
  source?: PausePurpose
  // source 'usage' on Automatic accounts: the work was moved to this account (its
  // label) at the safe point instead of pausing, and carries on there at once.
  switchedTo?: string
  projects: ResumePlanProject[] // each one's orchestrator is started again
  // Added by the updater: how the update went (a rollback names its report).
  // 'cancelled': never saved; the app uses it when you cancel a safe pause.
  // `reason`: set by the app when the update didn't finish (src/main/updateRecoveryCore.ts).
  outcome?: { result: 'success' | 'failed' | 'cancelled'; report?: string; reason?: string }
  // The build running when the pause began: after the restart, "Resumed after
  // the update" is only said if a different (the new) build is running.
  from?: { fingerprint?: string; commit?: string; version?: string } // version: an installed copy's (appUpdateCore.ts)
  // What shrinking long sessions did just before the pause (src/shared/shrink.ts).
  shrink?: import('./shrink').ShrinkSummary
  // EVANI AI's own conversation when the pause closed it (src/main/tessHomeCore.ts).
  tess?: { busy: boolean; request?: string }
  // How long the pause took to save every session (ms).
  savedInMs?: number
  // The update failed and the work is on hold (src/main/pause.ts): this plan is
  // carried out only after a successful update, or when you resume anyway.
  hold?: UpdateHold
  // Work asked for while the pause was pending, queued instead of started
  // (src/main/pauseGateCore.ts): each runs once after the restart. Absent in older plans.
  starts?: ResumeStart[]
}

// One start the update pause queued instead of running (src/main/pauseGateCore.ts).
export interface ResumeStart {
  id: string // runs once: claimed by id
  kind: 'orchestrator' | 'webChat'
  projectId: string // the project, or the web chat's id
  text: string
  shown?: string // what the chat shows instead of the full text
  auto?: boolean // sent by Evani.App itself (a worker's report), not you
  label: string // in plain words, for the log
  at: number // when it was asked for (ms)
}

// A Restart & update that failed, with all work kept paused until it is fixed (src/main/pause.ts).
export interface UpdateHold {
  since: number // ms
  // check: the check after pausing (type check, import check) failed, so nothing closed
  // start: the updater didn't start; build: the build or install failed and was rolled back
  stage: 'check' | 'start' | 'build'
  error: string // what failed, for the orchestrator (can be several lines)
  report?: string // the error report (update-reports/<id>.md)
  ownerProjectId: string // the project whose orchestrator fixes it (Evani.App's own)
  ownerName?: string
}

export interface ResumePlanProject {
  projectId: string
  sessionId?: string // the orchestrator conversation that continues
  orchestratorWasBusy: boolean // interrupted mid-turn
  interrupted: WorkingAgent[] // workers paused by "Pause now" (not the ones that finished by themselves)
  message?: string // send this instead of the usual resume message
  compacted?: { pre: number; post?: number } // its orchestrator compacted just before the pause
  // How the pause closed its session: 'clean' (no step running), 'cut' (a
  // step was cut off at the grace deadline), 'forced' (it didn't close in time
  // and was left to end with Evani.App). Absent: plans from before the fast pause.
  stopped?: 'clean' | 'cut' | 'forced'
  ownStep?: string // the orchestrator's own step that was cut off
  ownStepHold?: import('./pauseSteps').StepHold // what it was (src/shared/pauseSteps.ts)
  ownStepHeavy?: boolean
  // You sent it a message while the pause refused its steps (src/main/pause.ts yourMessage):
  // afterwards it's told to carry that message out, even with "Carry on with paused work" off.
  yourMessage?: boolean
  // Helpers its orchestrator tried to start while the update waited (src/main/toolGate.ts held
  // starts), by task: start each once after the restart. `startedNow`: you chose Send now on
  // them during the wait, so they already ran and aren't started again.
  heldStarts?: string[]
  startedNow?: string[]
  // When its chat was last in use (ms): after the restart the window starts at once only the chats with something to
  // carry on and the 2 idle ones used most recently (src/main/chatIdleCore.ts reopenAfterRestart; SAFE-20).
  lastActiveAt?: number
  // Stage 5 S4 (jobs.resume on): workers Evani.App picks back up itself after the restart, each as the same job from its
  // last checkpoint (its own conversation, or a new helper for the same task): the orchestrator is only told, never
  // asked to SendMessage them or start a fresh worker (src/main/pausedWorkers.ts, src/main/jobResume.ts).
  appResumed?: { id: string; task: string; worker: string }[]
  // When carrying this entry out began (ms), written to the saved plan just before it starts and the entry removed once
  // done (src/main/pause.ts carryOut): one still marked at the next start was cut off part-way, so it isn't run again
  // (its helpers could start twice); its orchestrator is told instead.
  attemptedAt?: number
}

// A helper launch the update's wait held (src/main/toolGate.ts): shown in the project's held list
// with Send now, which starts it straight away. Not saved; gone once the wait ends.
export interface HeldStartItem {
  id: string
  task: string
  createdAt: number
}

// The orchestrator asking for a restart (it shows the same confirmation as the button).
export interface RestartRequest {
  projectName?: string
  reason?: string
  quit?: boolean // "Pause all and quit" instead of Restart & update
  projectId?: string // the project whose orchestrator asked (its chat gets the Restart now / Later card)
  live?: boolean // only the window changed: the update needs no pause (src/shared/updateKind.ts)
  disruptive?: boolean // a one-off update that needs work to pause (src/shared/disruptiveUpdate.ts)
}

export interface GitStatus {
  isRepo: boolean
  root: string // the repository folder on disk
  prefix: string // the project folder inside the repo ('' at the root)
  branch: string
  tracking: string | null
  ahead: number
  behind: number
  files: GitFile[]
  branches: string[]
  remotes: string[]
}

// ---- Next steps (see src/main/nextsteps.ts) ----
// A short, ranked list of what to do next in a project. A cheap review (Haiku)
// updates it once work has finished; you can edit, reorder, finish or dismiss.

export type StepSize = 'S' | 'M' | 'L' | 'XL'

export interface NextStep {
  id: string
  title: string // a short header
  detail: string // one line
  size: StepSize
  effort: Effort // the worker effort it suggests
  model?: import('./workers').WorkerModel // the worker model it suggests (unset: Opus, as before models could differ)
  estimate?: number // estimated usage, % of the session limit
  // sent: handed to the orchestrator; out of the open list (see nextStepsCore.ts)
  status: 'open' | 'done' | 'dismissed' | 'sent'
  source: 'review' | 'you'
  edited?: boolean // you changed the wording; reviews keep it
  createdAt: number
  doneAt?: number
  doneBy?: 'you' | 'review' | 'claude' // who closed it (claude: the orchestrator's next_steps_update tool)
  addedBy?: 'claude' // added by the orchestrator (source 'you': reviews keep it)
  sentAt?: number // you sent it to the orchestrator
  actual?: number // usage of the agents that did it, % of the session limit
  actualRuns?: number // how many agent runs that covers
  // While sent (see nextStepsCore.ts):
  sentFrom?: number // its place in the open list when it was sent (restored there)
  deliveredAt?: number // the orchestrator got it (unset: waiting in the message queue)
  firstTurn?: 'ok' | 'error' | 'stopped' // how the turn that took it ended
  settledAt?: number // its work finished: it stays out of the list
  returnedAt?: number // sent, but the work didn't finish: back in the list
  // When it starts by itself: at a time, after threads, or after other steps (src/shared/stepTriggers.ts).
  trigger?: StepTrigger
  // How many pictures you attached (kept beside the list: src/main/stepPictures.ts); they go with it when sent.
  images?: number
  // A finished prompt-engineer brief saved for later (the card's "Add to next steps"). Starting it reopens the
  // brief card for review instead of sending a message (src/shared/savedPlan.ts). Old entries have none.
  plan?: import('./promptEngineer').SavedPlan
}

// A step's start trigger. Stored with the step, so it outlives a restart; the
// scheduler (src/main/stepTriggerCore.ts) sends the step once, through the same
// path as the ↑ button, when it's due. One kind per step.
export interface StepTrigger {
  kind: 'time' | 'threads' | 'steps'
  local?: string // time: "2026-10-14T15:00" on the PC's clock
  at?: number // time: the same moment, ms since 1970
  threads?: { id: string; task: string }[] // threads: each one's first worker id, and its task (for showing)
  steps?: string[] // steps: the steps it waits for (all of them done)
  setAt: number // when it was set or retried: a step that came back before this doesn't count
  state: 'waiting' | 'blocked' | 'missed' | 'started'
  reason?: string // blocked or missed: why, in plain words
  cascade?: boolean // blocked because a step it waits for is blocked (Try again on that one clears it too)
  note?: string // waiting: how far along, e.g. "1 of 2 threads finished"
  heldSince?: number // due while Evani.App was paused: it starts once work carries on
  firedAt?: number // when it started the step (once)
  startedBy?: 'trigger' | 'you' // you: you sent it yourself first
}

// One review of the list: when, and what it cost.
export interface NextStepsReview {
  at: number
  trigger: 'auto' | 'manual'
  ok: boolean
  error?: string
  model?: string
  // Set when it ran on another model than its first choice (REPO-30: that one was off or couldn't be
  // reached): the model used and why, in plain words (src/shared/modelLadder.ts reviewedWith).
  fallback?: { used: string; because: string }
  costUsd?: number // as reported by Claude Code
  tokens?: number // input + output (including cache)
  percent?: number // % of the session limit, once calibrated
  changes?: string // e.g. "2 done, 1 new"
}

// The figures estimates are based on: median usage of past agent runs.
export interface UsageReference {
  calibrating: boolean // no measured runs yet
  samples: number
  byEffort: Partial<Record<ChatEffort, { median: number; count: number }>>
  bySize: Partial<Record<string, { median: number; count: number }>> // key "high/M"
  // byEffort and bySize are Opus runs (every run before workers could use other models).
  // The same by model: keys "sonnet/medium" and "sonnet/medium/M" (src/shared/workerEstimate.ts).
  byWorker?: Partial<Record<string, { median: number; count: number }>>
  byWorkerSize?: Partial<Record<string, { median: number; count: number }>>
  note?: string // why it's still calibrating
}

export interface NextStepsState {
  steps: NextStep[] // in your order (open first)
  reviews: NextStepsReview[] // newest first, a few kept
  reorderedAt?: number // you last moved steps around
  reviewing?: boolean
  reference?: UsageReference
  // Steps clicked Send on that wait their turn to go to the chat, first to go first
  // (memory only; src/main/stepSendQueueCore.ts). They are still open steps until handed over.
  sendQueue?: string[]
  sendError?: string // the last hand-over that failed (the step is back to unsent)
  // Closed steps kept in the project's archive, not in `steps` (worked out live, never stored; N1,
  // src/main/nextStepsArchiveCore.ts): each kind keeps its newest 200 in the list, older ones go there.
  archived?: { done: number; dismissed: number; sent: number }
}

// ---- Queue and steer (see src/main/queue.ts) ----
// While Claude is working you can steer (send now: Claude reads it at its next
// step) or queue (Evani.App holds it and sends it as a new turn once the current
// turn ends). The same goes for a single thread, through the orchestrator.

export type SendMode = 'steer' | 'queue'

// A message held for the orchestrator, sent once its turn ends.
export interface QueuedMessage {
  submissionId?: string
  submissionRevision?: number // invalidates an older queue check even for identical edited wording
  id: string
  text: string
  images: ImageAttachment[]
  pictures?: number // image count in the desktop view, with the payload left in the main process
  createdAt: number
  // Typed in the chat's message box and queued: checked once, just before it goes,
  // that it's still needed (src/main/queueCheckCore.ts). `checked`: done, send it.
  check?: boolean
  checked?: boolean
  // Sent by Evani.App while an update was pending and queued instead (src/main/pauseGateCore.ts):
  // what the chat shows, whether it was Evani.App's own (a worker's report), the thread it relays to.
  shown?: string
  auto?: boolean
  thread?: string
  // You sent it yourself (typed it, or it's your words from the phone or a card): no pause
  // holds it back except the restart itself (src/main/queue.ts). Automatic ones lack it.
  byYou?: boolean
  // The owner typed it (src/shared/ownerWord.ts): it reaches the orchestrator with the owner-message header.
  owner?: import('./ownerWord').OwnerVia
  // A short plain title for the waiting list, made once by the small model (src/main/queueTitle.ts) for a
  // message with no known shape (src/shared/queuedTitle.ts). Display only: what is sent is `text`.
  title?: string
  workerModelJob?: string // main-process metadata for a confirmed brief, never parsed from text
  continueWorkerModelJob?: boolean
  recoveryOf?: string
  qqTaskId?: string
  continueQQTask?: boolean
}

// A queued message the check held back (already done, cancelled or repeated since):
// shown in the chat with its reason and Send it anyway, kept a few days.
export interface SkippedMessage extends QueuedMessage {
  // A queue-to-outbox handoff without a confirmed save. Older clients also
  // leave it in the skipped list until the owner explicitly restores it.
  interrupted?: true
  skippedAt: number
  reason: string
  restoredAt?: number // you pressed Send it anyway
}

// One batch sent to the same worker shares an attempt ID. Its containing
// project and message IDs never change. A replacement's run can be known
// before its first output or even before startFresh() returns.
export interface ThreadReceipt {
  id: string
  route: 'direct' | 'replacement' | 'relay' | 'orchestrator' | 'step'
  phase: 'dispatching' | 'sent' | 'acknowledged' | 'completed'
  startedAt: number
  target?: string
  completedAt?: number
}

// A message you wrote to one thread (worker agent). The orchestrator relays it
// with SendMessage.
//   queued     waiting for the worker to finish (or for the hold to lift)
//   sent       handed to the orchestrator to relay
//   relayed    the orchestrator sent it to the worker
//   delivered  it's in the worker's transcript
export interface ThreadMessage {
  id: string
  agentId: string
  text: string
  mode: SendMode
  state: 'queued' | 'sent' | 'relayed' | 'delivered'
  // Pictures you attached: kept while it waits, then sent (as pictures to the orchestrator,
  // saved as files for the worker) and dropped here, leaving their count in `pictures`.
  images?: ImageAttachment[]
  pictures?: number
  createdAt: number
  sentAt?: number
  relayedAt?: number
  deliveredAt?: number
  receipt?: ThreadReceipt
  // Only the stop the owner replied to may be lifted. A later Stop wins
  // even if the message spent time in a disk write or a retry queue.
  replyToStopAt?: number | null
  byYou?: boolean // you wrote it (QueuedMessage.byYou): relayed even while a pause holds the rest
  // The owner typed it in Evani.App (or answered a card): it carries the owner's last word, and where
  // it was typed (src/shared/ownerWord.ts). Unset: Evani.App's own notice, no owner authority.
  owner?: import('./ownerWord').OwnerVia
  // "Recall & apply new answer" (OWN-14, src/shared/awayRecall.ts): the owner's new answer to a decision made while he
  // was away. It always reaches the job as his own words do (tried again, a fresh helper when its conversation can't
  // be reached), but it carries no owner header and no owner authority: `owner` stays unset.
  recall?: boolean
  resumed?: boolean // set when relayed: the worker had finished, so this picked the thread back up (not a steer of a running one)
  direct?: boolean
  waitingFor?: 'step' | 'finish' | 'retry'
  deliveryError?: string
  // Its helper had finished and couldn't be reached, so a fresh helper of the same type took it, with
  // the old one's notes (threadDirect.ts startFresh): the old helper's run id. `agentId` is the new one.
  freshFrom?: string
  // Its helper couldn't be reached and no fresh helper could take it: the orchestrator got it, with the
  // owner's header, to act on itself (queue.ts toOrchestrator).
  toOrchestrator?: boolean
  autoRetries?: number // a passing problem (usage limit, offline): tries made by themselves so far
}

export interface MessageQueue {
  threadNotes?: { entries: { agentId: string; title: string; said: string; outcome?: string }[]; omitted: number }
  directThreads?: string[] // exchanges awaiting the helper's outcome, even if its bubble was hidden
  chat: QueuedMessage[] // in the order they'll be sent
  threads: ThreadMessage[] // oldest first; delivered ones are kept a while
  held?: boolean // everything is being held (e.g. while waiting to update)
  // Why: Evani.App is pausing to update (or close), or this account is paused near its plan
  // usage limit until it resets (src/main/usagePause.ts), or you paused this project's
  // work until you press Resume (src/main/workPause.ts).
  heldFor?: 'update' | 'usage' | 'paused'
  // Held, but your own messages still go now (only automatic ones wait): every pause
  // except the moment Evani.App restarts, and a pause still stopping work (src/main/queue.ts).
  yoursGo?: boolean
  skipped?: SkippedMessage[] // newest first
  checking?: string // the queued message being checked right now (not stored)
  heldStarts?: HeldStartItem[] // helpers waiting for the update, each with Send now (not stored)
}

// ---- Claude in Chrome (see src/main/chrome.ts) ----

// A picture in a tool's result, kept for a while in the main process.
export interface ChatImage {
  id: string
  mediaType: string
  kb: number
  tooLarge?: boolean // not kept (over the size limit)
}

export interface ChromeBrowser {
  name: string
  current: boolean // the one Claude uses
  os?: string
}

// Chrome for one project: whether it's on, and whether it's connected.
export interface ChromeStatus {
  enabled: boolean // on for this project's next chat start (its own choice, else Settings)
  override?: boolean // the project's own choice; unset follows Settings > Computer & browser > Chrome browser
  globalDefault: boolean // Settings > Computer & browser > Chrome browser
  running?: boolean // the running chat started with Chrome on (unset: the chat isn't running)
  restartNeeded: boolean // the running chat started with the other setting
  server?: string // the claude-in-chrome MCP server: connected, failed, pending… or 'missing'
  browsers?: ChromeBrowser[] // browsers with the extension that answer now ([] = none)
  extensionInstalled?: boolean
  error?: string
  urls?: { install?: string; reconnect?: string; permissions?: string }
  // When no browser answers: why, in plain words, and the step that fixes it
  // (src/main/chromeLinkCore.ts), with one line per browser when there are several.
  why?: { reason: string; fix: string; details?: string[] }
  checkedAt?: number
  checking?: boolean
}

// One project's orchestrator or thread that has used Chrome.
export interface ChromeDriver {
  key: string // `${projectId}:${agentId}`
  projectId: string
  projectName: string
  agentId: string // 'orchestrator' or the worker's agent id
  thread: string // 'Orchestrator' or the thread's task
  lastAt: number // last call started or finished (ms)
  lastLabel: string // what it did last
  running: number // calls in progress
  calls: number
  site?: string // the site it was last on
}

// A browser tab a driver created or acted on.
export interface ChromeTab {
  tabId: number
  url?: string
  title?: string
  projectId: string
  projectName: string
  agentId: string
  thread: string
  lastAt: number
}

export interface ChromeActivity {
  drivers: ChromeDriver[] // most recent first
  tabs: ChromeTab[] // most recent first
}

// ---- Schedules (see src/main/scheduler.ts and src/shared/schedule.ts) ----
// A prompt sent to a project's orchestrator at a time, on a repeat, when a plan
// limit resets, when usage is low, or after something finishes. Each run is
// labelled "⏰ Scheduled: <name>" in the chat and kept in the schedule's history.

export type ScheduleLimit = 'session' | 'week'

export type ScheduleTrigger =
  | { kind: 'once'; at: number } // ms since epoch
  | { kind: 'daily'; time: string } // "HH:MM", local time
  | { kind: 'weekdays'; time: string } // Monday to Friday
  | { kind: 'weekly'; days: number[]; time: string } // 0 = Sunday
  | { kind: 'hours'; every: number; from: number } // every N hours, counted from `from`
  | { kind: 'cron'; expr: string } // 5 fields: minute hour day month weekday
  | { kind: 'reset'; limit: ScheduleLimit; delayMin: number } // after the limit resets
  | { kind: 'below'; limit: ScheduleLimit; percent: number } // once per limit window while below
  // After something finishes: a thread in a project, the project going idle,
  // or another schedule's run (chaining). projectId defaults to the target.
  | { kind: 'after'; event: 'thread' | 'idle' | 'schedule'; projectId?: string; scheduleId?: string; cooldownMin?: number }

// idle: wait until the project is idle, then send as a new turn.
// queue: put it in the chat's queue, behind the current work.
// skip:  don't run if the project is busy.
export type ScheduleDelivery = 'idle' | 'queue' | 'skip'
export type MissedPolicy = 'run' | 'skip' | 'ask'

export interface ScheduleBudget {
  session?: number // don't start if the session limit is above this %
  week?: number // ... or the week above this %
  whenOver: 'skip' | 'wait' // skip this run, or wait until usage is back under
  stopRunning?: boolean // interrupt a run if a limit goes over while it's running
}

// What you set in the editor.
export interface ScheduleInput {
  name: string
  projectId: string
  prompt: string // may use {next step} / {next step 2}
  trigger: ScheduleTrigger
  effort?: Effort // worker effort hint for the orchestrator
  delivery: ScheduleDelivery
  budget?: ScheduleBudget
  missed: MissedPolicy
  enabled: boolean
  notify: { start: boolean; finish: boolean }
  runWhenClosed?: boolean // start Evani.App with Windows Task Scheduler (opt-in)
  // Which Claude account a run uses. one-then-two (also when unset): Account 1,
  // or another signed-in account if Account 1 has run out (the project moves
  // there first). project: whatever account the project is on.
  accountRule?: 'one-then-two' | 'project'
}

// Who made a schedule, when a helper did (its schedule_create tool, scheduleToolCore.ts). Kept after the helper finishes:
// its runs still go to the project's orchestrator, with a note naming the helper. None: the owner or EVANI AI made it.
export interface ScheduleMaker {
  kind: 'helper'
  runId: string // the helper's thread (its run id in Threads)
  thread: string // the thread's title when it made it
  engine?: 'claude' | 'codex' | 'local' | 'cloud'
}

export interface Schedule extends ScheduleInput {
  id: string
  createdAt: number
  updatedAt: number
  madeBy?: ScheduleMaker
  // The permission mode it was set up in (the owner's chat's then, or the job's of the helper that made it): its runs'
  // requests keep it, whatever the chat's mode when they fire (OWN-13; the fourth review's S2). Absent: made before.
  permission?: { mode: string; ceo: boolean; at: number; fixed?: true }
  // Worked out by the scheduler:
  nextRunAt?: number // the next due time (time and reset triggers)
  lastDueAt?: number // the last due time handled (so a clock change never repeats it)
  lastResetAt?: number // reset triggers: the reset it last ran for
  lastWindow?: string // usage-below triggers: the limit window it last ran in
  lastFiredAt?: number // event triggers: for the cooldown
}

// What a run consumed: the orchestrator conversation's growth while it ran
// (its workers included), estimated as in Threads (agentUsage.ts).
export interface ScheduleRunUsage {
  cost?: number // US dollars at API list prices
  tokens?: number
  session?: number // estimated % of the session limit
  week?: number // estimated % of the week
  planBefore?: { session?: number; week?: number } // plan readings when it started
  planAfter?: { session?: number; week?: number } // ... and when it finished
}

//   ask      missed while Evani.App was closed; waiting for you to run or skip it
//   waiting  due, waiting for the project to be idle, usage to drop or an update to finish
//   queued   in the chat's queue, behind the current work
//   running  sent to the orchestrator; finished once the project is idle again
export type ScheduleRunState = 'ask' | 'waiting' | 'queued' | 'running' | 'done' | 'skipped' | 'missed' | 'failed' | 'stopped'

export interface ScheduleRun {
  id: string
  scheduleId: string
  projectId: string
  cause: 'time' | 'reset' | 'usage' | 'after' | 'manual' | 'missed'
  state: ScheduleRunState
  reason?: string // why it's waiting, or was skipped / failed
  dueAt?: number
  createdAt: number
  startedAt?: number
  endedAt?: number
  sessionId?: string // the orchestrator conversation it went to
  agentIds?: string[] // threads started while it ran
  queuedId?: string // its entry in the chat's queue
  depth?: number // how many runs chained before it
  busySeen?: boolean
  idleSince?: number
  usageStart?: { sessionId?: string; cost: number; tokens: number; session?: number; week?: number }
  usage?: ScheduleRunUsage
  account?: { id: string; label: string; reason: string } // the account it ran on, and why
}

// userData/schedules.json
export interface SchedulesFile {
  version: 1
  schedules: Schedule[]
  runs: Record<string, ScheduleRun[]> // by schedule id, newest first
}

// The Windows task that starts Evani.App for "Run even when Evani.App is closed".
export interface WindowsTaskStatus {
  available: boolean
  note?: string // why it isn't available, or what it's doing
  startAt?: number // when it will start Evani.App
  error?: string
}

export interface SchedulesView extends SchedulesFile {
  paused: string | null // why scheduled runs aren't starting right now
  usage: Partial<Record<ScheduleLimit, { percent: number; resetsAt?: number; at: number }>>
  windowsTask: WindowsTaskStatus
  now: number
}

// ---- Claude accounts (see src/main/accounts.ts) ----
// Account 1 is your normal Claude Code login (~/.claude). Each added account
// signs in to its own Claude Code config folder; a project runs on one account.

export interface Account {
  id: string // 'default' for Account 1
  label: string // e.g. "Account 2", or a name you gave it
  email?: string // from `claude auth status`, once signed in
  plan?: string // e.g. "max", "pro" (subscriptionType: only display and cache billing read it)
  planTier?: string // e.g. "max_20x", "max_5x" (planTier from `claude auth status`): the card shows "Max 20x", as Claude Code names it
  org?: string
  addedAt?: number
  // Always Claude here; unset (older saves) means Claude. OpenAI
  // accounts are kept apart (src/shared/providers.ts, src/main/providerAccounts.ts).
  provider?: 'claude'
  // How it connects: unset is a sign-in with a Claude plan; 'api-key' is a Claude Console key (pay per use, only
  // ever used when the owner picks it: src/shared/claudeKeys.ts). The key itself is never here.
  method?: 'api-key'
  keyHint?: string // the key's last four characters
  keyState?: import('./claudeKeys').ClaudeKeyState // its last check with Anthropic
  keyCheckedAt?: number
  keyError?: string // the plain reason, when the last check failed
}

export interface AccountInfo extends Account {
  isDefault: boolean
  configDir: string // its CLAUDE_CONFIG_DIR
  status: 'signed-in' | 'signed-out' | 'checking' | 'signing-in' | 'unknown'
  authMethod?: string
  error?: string // why the status couldn't be read
  // Its sign-in is gone (confirmed: the bar and the expired card) or being checked (shared/signInAlert.ts).
  signIn?: import('./signInAlert').SignInProblem
  projects: number // projects that run on it
}

// Signing an account in (`claude auth login`, which opens your browser).
export interface AccountLogin {
  accountId: string
  phase: 'starting' | 'waiting' | 'done' | 'failed' | 'cancelled'
  url?: string // the sign-in link, for when the browser didn't open
  message?: string
}

// How a project's conversation follows it to another account:
//   move     the conversation is copied to the new account and continues there
//   handoff  a new conversation starts there, with a summary of the old one
export type AccountSwitchMode = 'move' | 'handoff'

export interface FailoverSettings {
  // off: never; suggest: a notice in the chat; auto: switch when the project is idle
  mode: 'off' | 'suggest' | 'auto'
  sessionPercent: number // when the account's week passes this (saved name kept; Claude has no 5-hour session limit any more)
}

// One account's plan usage, for the usage meter.
export interface AccountUsage {
  accountId: string
  label: string
  limits: UsageLimit[] | null
  claudeUsage?: import('./claudeUsage').ClaudeUsageSnapshot // measured facts for recommendations, separate from display estimates
  error?: string
  reset?: import('./usageReset').ResetStatus | null // one-off usage reset; null/absent: unknown
  // How the numbers stand (shared/usageEstimate.ts): when the last real reading
  // came, whether they include an estimate since ("~"), whether no fresh reading
  // came lately, a login refused twice ("Sign in again for <account>"), and a plain tooltip.
  checkedAt?: number
  estimated?: boolean
  stale?: boolean
  problem?: 'signin' | null
  note?: string
  // A Claude API-key account: pay per use, no plan limits, so no bars (limits stay null and note says so).
  paidKey?: boolean
}

// A suggestion to move a project to another account (shown in its chat).
export interface AccountSuggestion {
  projectId: string
  from: string
  to: string
  toLabel: string
  reason: string
  at: number
}
