// Settings: its groups (the left sidebar, "Design 1: sidebar of groups" in
// docs/concepts/settings/), the cards inside each group, every setting's plain
// label and one-line description, which project it applies to, the old section
// names other parts of the app still open it with ("vibedeck:open-settings" with
// { tab, setting }: dictation, the away status link, tours, EVANI AI, the
// Accounts link, the Library, the GitHub tab ...), and the search (words,
// synonyms and small typos). Pure data and functions, so tests can check them
// without React (tests/settingsSections.test.mjs, tests/settingsGroups.test.mjs).
// Nothing here is stored: settings files keep every field they had.

export type SettingsSection = 'accounts' | 'models' | 'safety' | 'usage' | 'voice' | 'computer' | 'plus' | 'tabs' | 'app' | 'dev'

// The tab names Settings had before it had sections (and that EVANI AI's
// open_settings tool still uses: TESS_SETTINGS_TABS in shared/tessTools.ts).
export type LegacySettingsTab = 'general' | 'usage' | 'x' | 'accounts' | 'voice'

export interface SectionInfo {
  id: SettingsSection
  label: string
  description: string
  icon: string
  dev?: boolean // shown apart, at the bottom of the sidebar
}

// The design's order. For developers comes last, kept apart.
export const SETTINGS_SECTIONS: readonly SectionInfo[] = [
  { id: 'accounts', label: 'Accounts & plan', description: 'Your sign-ins (AI, Evani, X, GitHub), your plan and the library.', icon: '◎' },
  { id: 'models', label: 'AI & replies', description: 'Which AI does the work and how it answers you.', icon: '✦' },
  { id: 'safety', label: 'Safety & working alone', description: 'What agents may do without asking, and while you’re away.', icon: '⛨' },
  { id: 'usage', label: 'Usage & limits', description: 'Stay inside your plan without running out mid-task.', icon: '◔' },
  { id: 'voice', label: 'Voice', description: 'Talk to Evani.App and hear it answer.', icon: '◉' },
  { id: 'computer', label: 'Computer & browser', description: 'Chrome, Windows apps, speed and disk space.', icon: '▣' },
  // Premium features in one place (shared/entitlement.ts): Evani Remote (and the file
  // sharing that comes with it) and the mail helper. Was "Phone, mail & sharing" (id 'connect').
  { id: 'plus', label: 'Evani Plus', description: 'Evani from anywhere, file sharing, Evani.Link, screen share and mail.', icon: '✚' },
  { id: 'tabs', label: 'Tabs', description: 'Which tabs show in your projects, and your custom tabs.', icon: '▤' },
  { id: 'app', label: 'App & projects', description: 'Projects folder, look, help and updates.', icon: '⚙' },
  { id: 'dev', label: 'For developers', description: 'Test and server switches for copies of the app being built. Ordinary use never needs these.', icon: '⌘', dev: true }
]

export const sectionLabel = (id: SettingsSection): string => SETTINGS_SECTIONS.find((s) => s.id === id)?.label ?? id

// Other names people, old links and EVANI AI use for a group. A pair also
// names the setting to jump to (e.g. the away status link opens "I'm away").
type Target = SettingsSection | readonly [SettingsSection, string]
const ALIASES: Record<string, Target> = {
  // the groups themselves
  accounts: 'accounts',
  models: 'models',
  safety: 'safety',
  usage: 'usage',
  voice: 'voice',
  computer: 'computer',
  plus: 'plus',
  'evani-plus': 'plus',
  'evani plus': 'plus',
  connect: 'plus', // the old "Phone, mail & sharing"
  tabs: 'tabs',
  app: 'app',
  dev: 'dev',
  developer: 'dev',
  developers: 'dev',
  'for-developers': 'dev',
  // the sections Settings had before (old links keep working)
  general: 'app',
  chat: 'models',
  away: ['safety', 'away'],
  keys: ['accounts', 'keyVault'],
  x: ['accounts', 'xAccount'],
  github: ['accounts', 'githubAccount'],
  evani: ['accounts', 'evaniItems'],
  mail: ['plus', 'mailRules'],
  remote: ['plus', 'remoteSwitch'],
  link: ['plus', 'evaniLink'],
  'evani-link': ['plus', 'evaniLink'],
  'evani link': ['plus', 'evaniLink'],
  'evani.link': ['plus', 'evaniLink'],
  'screen-share': ['plus', 'evaniLinkPeripherals'],
  'screen share': ['plus', 'evaniLinkPeripherals'],
  screenshare: ['plus', 'evaniLinkPeripherals'],
  premium: ['accounts', 'premiumPlan'],
  'evani-account': ['accounts', 'evaniAccount'],
  'custom-tabs': ['tabs', 'customTabs'],
  // other words for them
  'custom tabs': ['tabs', 'customTabs'],
  tab: 'tabs',
  'customize-tabs': ['tabs', 'tabDefaults'],
  'hidden-tabs': ['tabs', 'tabDefaults'],
  updates: ['app', 'updates'],
  update: ['app', 'updates'],
  shortcut: ['app', 'shortcut'],
  launcher: ['app', 'shortcut'],
  theme: ['app', 'theme'],
  projects: ['app', 'projectsRoot'],
  'evani account': ['accounts', 'evaniAccount'],
  'evani-sign-in': ['accounts', 'evaniAccount'],
  'sign-in': ['accounts', 'evaniAccount'],
  signin: ['accounts', 'evaniAccount'],
  login: ['accounts', 'evaniAccount'],
  website: ['accounts', 'evaniOpenWebsite'],
  agents: 'models',
  orchestrator: 'models',
  replies: 'models',
  'prompt-engineer': ['models', 'promptEngineer'],
  permissions: 'safety',
  browser: ['computer', 'computerUse'],
  chrome: ['computer', 'computerUse'],
  desktop: ['computer', 'desktopControl'],
  disk: ['computer', 'diskShots'],
  antivirus: ['computer', 'antivirusBlocks'],
  'dev-drive': ['computer', 'devDrive'],
  tess: 'voice', // the old name
  'evani ai': 'voice',
  'evani-ai': 'voice',
  dictation: ['voice', 'dictation'],
  account: 'accounts',
  'api-keys': ['accounts', 'keyVault'],
  secrets: ['accounts', 'keyVault'],
  vault: ['accounts', 'keyVault'],
  passwords: ['accounts', 'savedPasswords'],
  logins: ['accounts', 'savedPasswords'],
  'usage-value': ['usage', 'usageValue'],
  limits: 'usage',
  failover: ['usage', 'failover'],
  twitter: ['accounts', 'xAccount'],
  share: ['accounts', 'xAccount'],
  'git-hub': ['accounts', 'githubAccount'],
  publish: ['accounts', 'githubAccount'],
  'evani-library': ['accounts', 'evaniItems'],
  library: ['accounts', 'evaniItems'],
  'mail-assistant': ['plus', 'mailRules'],
  'mail-rules': ['plus', 'mailRules'],
  email: ['plus', 'mailRules'],
  inbox: ['plus', 'mailRules'],
  'evani-remote': ['plus', 'remoteSwitch'],
  'evani remote': ['plus', 'remoteSwitch'],
  phone: ['plus', 'remoteSwitch'],
  'file-sharing': ['plus', 'remoteFiles'],
  'file sharing': ['plus', 'remoteFiles'],
  files: ['plus', 'remoteFiles'],
  promo: ['plus', 'promoCode'],
  'promo-code': ['plus', 'promoCode'],
  'promo code': ['plus', 'promoCode'],
  voucher: ['plus', 'promoCode'],
  plan: ['accounts', 'premiumPlan'],
  upgrade: ['accounts', 'premiumPlan'],
  subscription: ['accounts', 'premiumPlan'],
  billing: ['accounts', 'premiumPlan']
}

const aliasOf = (tab: string | null | undefined): Target | undefined => {
  if (typeof tab !== 'string') return undefined
  const key = tab.trim().toLowerCase()
  return Object.hasOwn(ALIASES, key) ? ALIASES[key] : undefined
}

// The group an old tab name (or a group id, or an alias) opens. Unknown: undefined.
export function sectionForTab(tab: string | null | undefined): SettingsSection | undefined {
  const t = aliasOf(tab)
  return t === undefined ? undefined : typeof t === 'string' ? t : t[0]
}

// The group and, where the old name meant one, the setting to jump to.
export function settingForTab(tab: string | null | undefined): { section: SettingsSection; setting?: string } | undefined {
  const t = aliasOf(tab)
  if (t === undefined) return undefined
  return typeof t === 'string' ? { section: t } : { section: t[0], setting: t[1] }
}

// When a setting takes effect, shown as a small badge on its row. Every change
// saves straight away; these say when it is picked up.
export type AppliesWhen = 'next-reply' | 'new-chats' | 'restart-update' | 'restart' | 'instant'

export const APPLIES_LABEL: Record<AppliesWhen, { text: string; title: string }> = {
  'next-reply': { text: 'Next reply', title: 'Saved straight away; used from the next reply.' },
  'new-chats': {
    text: 'New chats',
    title: 'Saved straight away; used by chats that start from now on. Restart a chat (it continues the same conversation) to use it now.'
  },
  'restart-update': { text: 'After Restart & update', title: 'Orchestrators pick this up once they have restarted after the next Restart & update.' },
  restart: {
    text: 'After restart',
    title: 'Used the next time Evani.App starts (Restart & update, or quit and open it again), or now if no page has opened since it started.'
  },
  instant: { text: 'Saves now', title: 'Saved and used straight away.' }
}

// Which projects a setting covers: every project (the default), only the
// project on screen, or every project unless one overrides it.
export type SettingScope = 'app' | 'project' | 'mixed'

export interface SettingEntry {
  id: string
  section: SettingsSection
  card: string // the card it sits in, within its group
  label: string
  description: string // one plain line
  keywords?: string // more words the search matches
  applies?: AppliesWhen
  scope?: SettingScope // default 'app'
  danger?: boolean // a careful action, in a card at the bottom of its group
}

export const scopeOf = (id: string): SettingScope => settingEntry(id)?.scope ?? 'app'

// The chip a row shows for its scope.
export function scopeLabel(scope: SettingScope, projectName?: string): { text: string; title: string } {
  if (scope === 'project') return { text: projectName ? `This project · ${projectName}` : 'This project', title: 'Only for the project you have open' }
  if (scope === 'mixed') return { text: 'All projects · can override', title: 'Applies everywhere; a project can override it' }
  return { text: 'All projects', title: 'Applies to every project' }
}

export const OPEN_A_PROJECT = 'Open a project to change this.'

type E = Omit<SettingEntry, 'section' | 'card'>
const card = (section: SettingsSection, name: string, entries: E[]): SettingEntry[] => entries.map((e) => ({ ...e, section, card: name }))

export const SETTINGS_INDEX: readonly SettingEntry[] = [
  // Accounts & plan
  ...card('accounts', 'AI accounts', [
    { id: 'accounts', label: 'AI accounts', description: 'Your Claude and OpenAI sign-ins. Nothing works without one.', keywords: 'login sign in subscription add account claude openai chatgpt codex api key provider orchestrator' },
    { id: 'bundleRunOut', label: 'Continue until usage runs out (all jobs)', description: 'Every job starts where there is most room until the weekly reset. Chosen on the bundle card.', keywords: 'continue usage runs out all jobs bundle weekly limit room card policy ask again' }
  ]),
  ...card('accounts', 'Google (Gemini)', [
    { id: 'googleAgy', label: 'Google (Gemini)', description: 'Set up Google’s coding tool with your own Google account, and check it.', keywords: 'google gemini antigravity agy cli sign in install subscription ai pro ultra plus free check limits' }
  ]),
  ...card('accounts', 'Which account a project uses', [
    { id: 'accountMode', label: 'Which account a project uses', description: 'Choose yourself, or let Evani.App use up each provider’s accounts one after another.', keywords: 'automatic manual assign account balance usage limit move project bundle provider' },
    { id: 'accountPin', label: 'Keep this project on its account', description: 'Starts there; in your Claude bundle it still moves near the limit. An OpenAI project waits for the reset.', keywords: 'pin keep lock account project automatic', scope: 'project' }
  ]),
  ...card('accounts', 'Tools on this computer', [
    { id: 'localModels', label: 'Tools on this computer', description: 'Local models and tools helpers may use, and what each one is for.', keywords: 'usage policy local model tool ltx video generator clip can do not for limits licence license' }
  ]),
  ...card('accounts', 'Evani account', [
    { id: 'evaniAccount', label: 'Evani sign-in', description: 'One sign-in for the website, the library, Premium and your phone.', keywords: 'evani account platform sign in login website evani.app identity library' },
    { id: 'evaniOpenWebsite', label: 'Open evani.app signed in', description: 'Opens the website in your browser, already signed in.', keywords: 'evani account website browser chrome open signed in evani.app' }
  ]),
  ...card('accounts', 'Your plan', [
    {
      id: 'premiumPlan',
      label: 'Your plan',
      description: 'Premium adds email on your own domain, phone remote and Windows app control. 7-day free trial.',
      keywords: 'premium plan upgrade subscription pay money stripe billing buy price trial monthly yearly manage cancel invoice email mail remote desktop control library what your account gives'
    }
  ]),
  ...card('accounts', 'Keys & passwords', [
    { id: 'keyVault', label: 'Saved keys', description: 'Keys and passwords for other services, stored encrypted on this computer.', keywords: 'api key secret password token credentials vault import folder reveal copy openai stripe service account keystore' },
    { id: 'projectKeys', label: 'Keys this project gets', description: 'Tick the saved keys this project’s helpers and preview pages may use.', keywords: 'api key secret environment variable env dotenv gitignore grant project', applies: 'new-chats', scope: 'project' },
    { id: 'savedPasswords', label: 'Passwords', description: 'Website logins saved from the Browser tab, encrypted. AI sees sites and usernames, never passwords.', keywords: 'password login sign in website browser save username manager reveal delete' }
  ]),
  // X, GitHub and the library came here from "Phone, mail & sharing" (now Evani Plus,
  // which holds only Premium features): they are sign-ins and your Evani items.
  ...card('accounts', 'X', [
    { id: 'xAccount', label: 'X account', description: 'For Share to X. A project can post as its own account, in its X tab.', keywords: 'x twitter tweet share post connect login approve project tab', scope: 'mixed' },
    { id: 'xDrafts', label: 'Let agents draft X posts', description: 'Nothing is posted until you post it.', keywords: 'x twitter tweet x-share draft reply posts', applies: 'new-chats' }
  ]),
  ...card('accounts', 'GitHub', [
    { id: 'githubAccount', label: 'GitHub account', description: 'Only if you use GitHub. Every project’s GitHub tab publishes with it.', keywords: 'github sign in sign out login token account publish upload repository' }
  ]),
  ...card('accounts', 'Evani library', [
    { id: 'evaniStanding', label: 'Your numbers and crown', description: 'How many items you uploaded, how often they were downloaded, and your crown progress.', keywords: 'evani library crown trusted uploads downloads numbers counts progress badge' },
    { id: 'evaniHowTo', label: 'How to upload', description: 'What a playground or an asset needs, and the template.', keywords: 'evani library upload how to share publish code pack engine playground asset licence template rules guide' },
    { id: 'evaniItems', label: 'My items and the library', description: 'What you uploaded, and what others share. Download an item into a project.', keywords: 'evani library my items download install fork project code packs engines playgrounds assets' }
  ]),
  ...card('accounts', 'Careful', [
    { id: 'evaniSignOut', label: 'Sign out of Evani', description: 'Also signs out the Website tab, the library and Premium on this computer.', keywords: 'sign out log out logout evani account', danger: true }
  ]),

  // AI & replies
  ...card('models', 'Starting model', [
    {
      id: 'modelList',
      label: 'Models',
      description: 'The starting model and effort, and the models Evani.App may use. Your Claude accounts share one choice.',
      keywords: 'orchestrator default account provider thinking refresh models new model list opus sonnet haiku fable picker update available effort switch off disable enable max extra high low medium brain'
    }
  ]),
  ...card('models', 'Helpers', [
    { id: 'workerModels', label: 'Which AI helpers may use', description: 'Which AI the helpers in this project may use.', keywords: 'model models opus sonnet haiku agents workers cheaper cost choose allowed only orchestrator decides policy', applies: 'new-chats', scope: 'project' },
    { id: 'addinRightSize', label: 'Start with the cheapest worker that fits', description: 'Moves up to a stronger helper only when checks fail twice or you send work back.', keywords: 'add-in addin right-size cheaper model effort sonnet opus escalate stronger worker usage cost money', applies: 'new-chats' },
    { id: 'addinDoneGate', label: 'Don’t call work done until it’s checked', description: 'A helper that changed files runs a check first, or says why it couldn’t.', keywords: 'add-in addin done checked check tests typecheck build verify quality worker' },
    { id: 'addinAskFirst', label: 'Don’t stop to ask about small choices', description: 'Helpers pick the sensible option on small, undoable things and tell you.', keywords: 'add-in addin questions choices defaults brief prompt engineer worker', applies: 'new-chats' },
    { id: 'addinLean', label: 'Keep workers lean', description: 'Helpers read only the parts of big files they need.', keywords: 'add-in addin lean memory context long handover handoff note big files usage tokens worker' },
    { id: 'addinFreshHands', label: 'Give follow-ups to a fresh worker', description: 'When a helper’s memory has gone stale, a fresh one carries on from its notes.', keywords: 'add-in addin follow-up fresh worker cold cache memory resume notes usage' },
    { id: 'lessonMemory', label: 'Learn from earlier jobs', description: 'Helpers note one short lesson per job; later helpers in the same project get the best few as hints.', keywords: 'lessons learn memory experience hints harness earlier jobs mistakes repeat notes votes', applies: 'new-chats' },
    { id: 'lessonList', label: 'Lessons in this project', description: 'What helpers learned here. Delete any you don’t want them to see.', keywords: 'lessons learn memory hints delete remove list notes', scope: 'project' }
  ]),
  ...card('models', 'Replies', [
    { id: 'directProjectWork', label: 'Work directly in project chats', description: 'Let the chat handle routine edits and checks itself. Turn off to send execution to workers.', keywords: 'speed fast direct agent orchestrator delegate worker latency', applies: 'next-reply' },
    { id: 'replyDetail', label: 'How much it writes back', description: 'Also how much EVANI AI says aloud.', keywords: 'reply detail verbosity brief detailed summary length', applies: 'next-reply' },
    { id: 'promptEngineer', label: 'Turn quick requests into a clear brief', description: 'You confirm the brief before agents start. Each project can override it.', keywords: 'prompt engineer brief casual sparkle default model effort account orchestrator', scope: 'mixed' },
    { id: 'chatOpenInline', label: 'Open things in chat automatically', description: 'Pictures, 3D models, pages and documents the AI shows you open right in the chat. Off: a button opens each.', keywords: 'inline viewer embed open automatically chat picture image 3d model video page website pdf document file preview expand collapse button tab', applies: 'instant' },
    { id: 'twoSendButtons', label: 'Two send buttons', description: 'Pink sends straight, blue sends via the prompt engineer. Off: one send button.', keywords: 'send button buttons two pink blue prompt engineer straight orchestrator message box composer sparkle switch via', applies: 'instant' },
    { id: 'coldSendAction', label: 'Compact chat after time away', description: 'Ask before sending, compact the chat first by itself, or just send.', keywords: 'compact chat expired saved context cache cold compaction shorten summary summarise usage cost send ask automatic message prompt', applies: 'instant' },
    { id: 'costUnit', label: 'Show costs as', description: 'In the notice about a chat’s expired saved context: this week’s plan usage, or API price.', keywords: 'cost unit usage percentage percent week weekly plan allowance api price dollars saved context expired cache cold notice estimate', applies: 'instant' },
    { id: 'glossary', label: 'Your words', description: 'Words you use and what they mean, so briefs get them right.', keywords: 'glossary prompt engineer words terms vocabulary', scope: 'project' },
    { id: 'safeguardRetry', label: 'Retry when a safety check stops a message', description: 'Starts fresh with a short summary and sends the message again, once.', keywords: 'safety check safeguards flagged stopped refusal blocked retry again new session automatic', applies: 'next-reply' }
  ]),
  ...card('models', 'Research', [
    { id: 'webSearch', label: 'Let agents search the web', description: 'Agents may look things up on the internet.', keywords: 'internet web search browse fetch lookup online google allow', applies: 'next-reply' },
    { id: 'researchSources', label: 'Go-to sources', description: 'Where research looks first for each topic, before searching widely.', keywords: 'research first prior art github reddit twitter threejs webgl webgpu sources examples inspiration', applies: 'new-chats', scope: 'mixed' },
    { id: 'timeSplit', label: 'Record where time goes', description: 'Keeps 30 days of how long jobs spend thinking, using tools and waiting.', keywords: 'time timing slow speed delay wait waiting timeline measure record minutes' }
  ]),
  ...card('models', 'Between projects', [
    { id: 'handoffSend', label: 'Sending a message to another project', description: 'What “Send to …” does with a message that belongs elsewhere.', keywords: 'handoff route forward send to another project', applies: 'restart-update' }
  ]),
  ...card('models', 'QQloop', [
    { id: 'qqVisualReview', label: 'QQloop visual review', description: 'Who checks how work looks, from pictures and numbers, when QQloop checks it. Automatic: another Claude.', keywords: 'qq review visual second opinion pictures screenshots game looks performance frame rate kpi openai reviewer model account', applies: 'new-chats' },
    { id: 'qqCodeReviewer', label: 'QQloop code review', description: 'Who reads the code and test results when QQloop’s checks include it. Automatic chooses as it always has.', keywords: 'qq review qqloop code review analytical reviewer model account', applies: 'new-chats' },
    { id: 'qqRounds', label: 'Review rounds', description: 'Most rounds of checking for tasks with review switched on, for each kind. Stops early when it passes.', keywords: 'qqloop qq loop review rounds quality check cap limit', applies: 'new-chats' }
  ]),

  // Safety & working alone
  ...card('safety', 'While you’re away', [
    { id: 'away', label: 'I’m away', description: 'Questions are decided for you after a wait, so work carries on. Also in the sidebar.', keywords: 'away overnight auto decide autonomy automatic asleep afk holiday unattended questions blocked' },
    { id: 'awayLevel', label: 'How much is decided for you', description: 'Risky things are never approved for you.', keywords: 'away slider autonomy level low risk most full auto none decisions' },
    { id: 'awayWait', label: 'Wait before deciding', description: 'How long a question stays open before it is decided for you.', keywords: 'away timeout minutes delay auto decide' },
    { id: 'askWait', label: 'Longest wait for your answer when you’re here', description: 'A helper carries on without your answer after this. The question stays open.', keywords: 'ask question minutes timeout needs you stuck wait' },
    { id: 'awayLessons', label: 'What you taught it', description: 'Your answers to “While you were away”, used next time.', keywords: 'away lessons taught teach learn right call differently next time remember' }
  ]),
  ...card('safety', 'What agents may do alone', [
    { id: 'safetyLevel', label: 'Safety level', description: 'What Evani.App may allow by itself when an agent asks.', keywords: 'safety permission allow ask automatic away burn risk level approve steps commands' },
    { id: 'fullAccess', label: 'Full computer access', description: 'Agents run commands and change files anywhere, without asking.', keywords: 'permissions permission prompts bypass powershell command prompt admin folder lock files', applies: 'new-chats' },
    { id: 'orchestratorFixesStuck', label: 'Let the orchestrator fix stuck work itself', description: 'It may repair, restart or tidy a stuck thread directly instead of waiting on a worker.', keywords: 'orchestrator stuck blocked thread repair restart unblock keep goal moving fix itself', applies: 'new-chats' },
    { id: 'threadChecks', label: 'Check threads regularly', description: 'While helpers work, look for stalled threads every few minutes and tell the orchestrator.', keywords: 'thread check heartbeat stalled stuck help interval minutes orchestrator watch', applies: 'new-chats' },
    { id: 'bypassAsk', label: 'Even on Bypass, ask before', description: 'Spending money and publishing live. Turn both off and Bypass never asks.', keywords: 'bypass permissions ask approve allow card payment money spend buy publish deploy live release' },
    // SAFE-33 (src/shared/adminPrompts.ts has the screen's own longer words): this PC only, off by default.
    { id: 'adminPrompts', label: 'Approve Windows admin prompts for jobs', description: 'Each job that needs admin rights asks you once, here or on your phone. This PC only.', keywords: 'admin administrator uac elevate elevation windows prompt pop-up popup user account control installer install run as administrator sudo job approve phone' },
    { id: 'adminJobs', label: 'Jobs you approved for admin', description: 'Each job’s yes, who gave it and when it ends, with Revoke.', keywords: 'admin approved jobs revoke stop phone owner-approved admin work' },
    { id: 'adminSetup', label: 'Set up this PC once', description: 'Firewall permissions for the programs jobs use, so its pop-up doesn’t appear.', keywords: 'firewall allow access pop-up popup network node python installer per-user scope user loopback 127.0.0.1 set up' },
    { id: 'adminLog', label: 'Admin log', description: 'Every command a job ran as administrator, and every one refused.', keywords: 'admin log audit administrator elevated commands history refused' }
  ]),
  ...card('safety', 'Your rules', [
    { id: 'safetyGuide', label: 'Your safety guide', description: 'Your own safety rules, in your words. Every agent is given them.', keywords: 'safety guide prompt instructions rules guardrails never delete careful policy', applies: 'new-chats' },
    { id: 'safetyProjectGuide', label: 'Safety guide for this project', description: 'Used instead of the guide above here. Leave empty to use that one.', keywords: 'safety guide project override instructions rules', applies: 'new-chats', scope: 'project' }
  ]),
  ...card('safety', 'Things you’ve allowed', [
    { id: 'permissionGrants', label: 'Steps it may take without asking again', description: 'Each project asks once. Revoke one and it asks again.', keywords: 'permission register allowed approvals grants ask once always allow revoke remove commands files steps cards', scope: 'project' }
  ]),
  ...card('safety', 'Folders & keys', [
    { id: 'allowedEditFolders', label: 'Folders outside the project it may change', description: 'Remove one and it asks again.', keywords: 'allowed folders edit write outside project permission grant approve remove access', scope: 'project' },
    { id: 'keyUseGrants', label: 'Keys it may use without asking', description: 'Remove one and it asks again.', keywords: 'api keys folder key file secret token credential allowed project permission grant remove access freely', scope: 'project' }
  ]),
  ...card('safety', 'Mail', [
    { id: 'mailAllowSend', label: 'Let agents send mail', description: 'Off: every email waits for your OK. New recipients always ask.', keywords: 'mail email send orchestrator permission approve card recipients' },
    { id: 'mailAllowDelete', label: 'Let agents bin mail', description: 'Off: moving mail to the bin waits for your OK. Deleting for good always asks.', keywords: 'mail email delete trash bin permanent orchestrator permission approve card' }
  ]),
  ...card('safety', 'Voice commands', [
    { id: 'tessCommands', label: 'Let EVANI AI run commands', description: 'Spoken commands run in a project’s folder; anything that changes things waits for you.', keywords: 'command shell powershell cmd terminal run evani ai tess voice' },
    { id: 'tessCommandsAsk', label: 'Ask before every spoken command', description: 'Even commands that only look wait for you to press Run.', keywords: 'confirm command shell evani ai tess run voice' }
  ]),

  // Usage & limits
  ...card('usage', 'Plan limits', [
    { id: 'autoPauseUsage', label: 'Pause before the plan runs out', description: 'At 98% of your session or week, work pauses with notes and carries on after the reset.', keywords: 'usage limit percent session week weekly 5-hour pause resume reset automatic tidy notes quota money cost meter' },
    { id: 'shrinkBeforePause', label: 'Save short notes before pausing', description: 'Long work writes a note first, so it restarts cheaply.', keywords: 'notes handoff compact compaction restart pause tokens cache usage threshold cheap context' },
    { id: 'usageValue', label: 'What your plan bought', description: 'A report: what each 1% of your week bought, at shop prices.', keywords: 'usage value cost csv export weekly limit spend money report' }
  ]),
  ...card('usage', 'Credit limits', [
    { id: 'dailyLimitOpenAi', label: 'Daily limit: OpenAI credits', description: 'Off: no daily limit. On: new work on OpenAI credits waits at the figure you type.', keywords: 'openai credits daily limit cap ceiling spend money codex reviews pictures per day budget' },
    { id: 'creditFloorOpenAi', label: 'Credit floor: OpenAI credits', description: 'Off: OpenAI work can use credits down to zero. On: it stops at the figure you type.', keywords: 'openai credits floor reserve minimum balance stop guard spend money codex reviews pictures' },
    { id: 'dailyLimitEvani', label: 'Daily limit: Evani credits', description: 'Off: no daily limit. On: new paid Evani Cloud work waits at the figure you type.', keywords: 'evani cloud credits daily limit cap spend money paid models per day budget' }
  ]),
  ...card('usage', 'When an account runs low', [
    { id: 'failover', label: 'When an account runs low', description: 'Move a project’s new work to another signed-in account.', keywords: 'failover limit session switch account move low' },
    { id: 'failoverAt', label: 'Counts as low at', description: 'Share of the 5-hour session used.', keywords: 'failover threshold percent session low' }
  ]),
  ...card('usage', 'Long chats', [
    { id: 'tidyPercent', label: 'Tidy long chats when they are this full', description: 'Older parts are summed up so each message costs less.', keywords: 'auto compact compaction context window full percent tokens cache tidy summary shorter cheaper memory', scope: 'mixed' }
  ]),

  // Voice
  ...card('voice', 'Voice control', [
    { id: 'voiceEnabled', label: 'Voice control (“Hey Evani”)', description: 'Work Evani.App by voice. Downloads the speech model the first time.', keywords: 'evani ai tess voice on off sound speak talk microphone' },
    { id: 'wakeWord', label: 'Listen for “Hey Evani”', description: 'Keeps the microphone open for the wake phrase.', keywords: 'wake word phrase evani ai tess' },
    { id: 'wakeTeach', label: 'Teach it your voice', description: 'Say “Hey Evani” three times so it learns how you say it.', keywords: 'wake word phrase accent train teach pronunciation evani ai tess' },
    { id: 'mic', label: 'Microphone', description: 'Which microphone to use. Also the mic button in the sidebar.', keywords: 'input audio device level test sound' },
    { id: 'hotkey', label: 'Push-to-talk key', description: 'Hold it in any app and talk, no wake phrase needed.', keywords: 'hotkey key keyboard shortcut evani ai tess' },
    { id: 'chime', label: 'Chime when it hears its name', description: 'A short sound when it wakes.', keywords: 'sound notification evani ai tess' }
  ]),
  ...card('voice', 'Sending', [
    { id: 'autoSend', label: 'Before sending a spoken command', description: 'Send after a few seconds, or always wait for you.', keywords: 'confirm auto send seconds evani ai tess' },
    { id: 'autoSendSeconds', label: 'Seconds to cancel', description: 'How long you have to stop it.', keywords: 'auto send seconds countdown cancel' },
    { id: 'busyMode', label: 'When the agent is busy', description: 'Queue the command, or let the agent read it at its next step.', keywords: 'queue steer busy evani ai tess' },
    { id: 'voiceAgent', label: 'Let Claude work out what you meant', description: 'About a cent a command.', keywords: 'agent model evani ai tess understand' }
  ]),
  ...card('voice', 'Spoken replies', [
    { id: 'speak', label: 'Spoken replies', description: 'EVANI AI answers out loud (“Yes?”, “Sent to Gauntlet.”).', keywords: 'speech tts talk audio sound evani ai tess' }
  ]),
  ...card('voice', 'Its voice', [
    { id: 'tessVoice', label: 'Its voice', description: 'Its voice, speed and pitch, made on this computer.', keywords: 'tts voice pitch rate speed pace preview sound evani ai tess' },
    { id: 'tessVoiceChoice', label: 'Voice', description: 'Natural British voices, or this computer’s own.', keywords: 'tts voice choice kokoro windows sound' },
    { id: 'tessPace', label: 'Speed', description: 'How fast it talks.', keywords: 'pace rate speed tts' },
    { id: 'tessPitch', label: 'Pitch', description: 'Higher or lower (this computer’s voices only).', keywords: 'pitch tts' },
    { id: 'tessVoiceReset', label: 'Back to the recommended voice', description: 'Undo voice changes.', keywords: 'reset voice default recommended' },
    { id: 'kokoro', label: 'Natural British voices', description: 'Download the voices that run on this computer.', keywords: 'kokoro download neural tts evani ai tess sound' }
  ]),
  ...card('voice', 'Typing by voice', [
    { id: 'dictation', label: 'Dictation', description: 'The mic button in message boxes types what you say.', keywords: 'dictate type speech ctrl+shift+space mic button' },
    { id: 'voiceModel', label: 'Speech recognition', description: 'Recognises speech on this computer, for voice control and dictation.', keywords: 'speech model download whisper hugging face' }
  ]),
  ...card('voice', 'History', [
    { id: 'voiceHistory', label: 'Recent voice commands', description: 'Kept on this computer only.', keywords: 'voice history log evani ai tess commands' }
  ]),
  ...card('voice', 'Commands EVANI AI ran', [
    { id: 'tessCommandLog', label: 'Commands EVANI AI ran', description: 'Every command it ran or refused, and how it ended.', keywords: 'command history log shell powershell exit code evani ai tess' }
  ]),

  // Computer & browser
  ...card('computer', 'Browser', [
    { id: 'computerUse', label: 'Let agents use Chrome', description: 'Agents can drive your Chrome browser. Each project can override it.', keywords: 'computer use chrome browser edge extension web', applies: 'new-chats', scope: 'mixed' },
    { id: 'browserOwnProcess', label: 'Run heavy pages separately', description: 'Big pages like 3D games can’t freeze Evani.App while they load.', keywords: 'browser tab web page game webgpu webgl 3d shaders freeze slow stuck gpu separate own window process', applies: 'restart' },
    { id: 'browserAgent', label: 'Let agents use the browser', description: 'The AI can open and use pages in the Browser tab. Your own browsing is never limited.', keywords: 'browser tab ai agents helpers access on off allow websites sites permission' },
    { id: 'browserAgentMode', label: 'Which sites the AI may open', description: 'Ask for permission: each new site needs your OK, once per chat. Block list: any site except those you block.', keywords: 'browser tab ask permission block list blocklist mode websites sites ai agents' },
    { id: 'browserAgentBlocked', label: 'Blocked sites', description: 'The AI can never open these, or any page under them, in either mode.', keywords: 'browser tab block list blocklist blocked websites sites domains never ai agents' },
    { id: 'googlePictures', label: 'Let helpers make pictures with Google in the Browser tab', description: 'No card each time. It uses the Google account signed in there, and Google’s own terms apply.', keywords: 'google ai mode pictures images picture maker browser tab helpers tms reference sheet signed in account free' },
    { id: 'browserSites', label: 'Websites helpers may use', description: 'Sites you allowed for a chat. Remove one to be asked again.', keywords: 'browser tab websites sites allowed approve permission remove agents helpers read click chat' }
  ]),
  ...card('computer', 'Windows apps', [
    { id: 'desktopControl', label: 'Let agents use Windows apps', description: 'They ask first, then click and type in the background. Banking and browsers: look only.', keywords: 'desktop control computer use desktop apps windows notepad calculator cua driver approve', applies: 'new-chats' },
    { id: 'desktopControlSetup', label: 'Set up app control', description: 'Installs or repairs the small helper this needs.', keywords: 'desktop control set up install repair cua driver' },
    { id: 'desktopControlRemember', label: 'Remember apps I always allow', description: 'Skip the question for apps you’ve approved.', keywords: 'desktop control remember always allow apps' },
    { id: 'desktopControlApps', label: 'Apps you always allow', description: 'Remove one and it asks again.', keywords: 'desktop control approved apps remove' },
    { id: 'desktopControlStop', label: 'Stop the agent', description: 'A key to stop it at any time, and a log of what it did.', keywords: 'desktop control stop hotkey ctrl+alt+esc log' }
  ]),
  // The computer queue (src/main/computerQueue.ts): the same limit and pause as the Threads list's panel.
  ...card('computer', 'Heavy jobs', [
    { id: 'heavyJobsHold', label: 'Hold heavy jobs in the queue', description: 'On: heavy jobs take turns. Off: every heavy job starts straight away; the queue still shows what runs.', keywords: 'computer queue switch off on disable enable hold heavy jobs wait turns tests builds', applies: 'instant' },
    { id: 'heavyJobsLimit', label: 'Heavy jobs at once', description: 'Test runs, builds, type checks and dev servers. Others wait in line.', keywords: 'computer queue heavy jobs at once limit slots tests builds typecheck dev server wait line helpers workers cpu ram slow busy concurrent parallel', applies: 'instant' },
    { id: 'heavyJobsPause', label: 'Pause the queue', description: 'Jobs already running finish. Nothing new starts until you turn this off. Your own messages are never held.', keywords: 'computer queue pause hold stop heavy jobs tests builds', applies: 'instant' },
    { id: 'heavyJobsOrder', label: 'Who goes first', description: 'First come, first served, in one numbered list. Drag a waiting job, or move it up or down, in the queue panel.', keywords: 'computer queue priority order first line drag move up down request' }
  ]),
  ...card('computer', 'Speed', [
    { id: 'helperParallel', label: 'Helpers at once per request', description: 'Across models and accounts. Further starts are blocked until space is available. Zero turns each limit off.', keywords: 'workers agents parallel shared concurrency cap request limits' },
    { id: 'helperMinutes', label: 'Time per request', description: 'From the first monitored helper start, including waits. Reaching the limit stops its helpers.', keywords: 'deadline minutes hours goal budget time' },
    { id: 'helperTokens', label: 'Tokens per request', description: 'Includes cached tokens. Stops helpers on reported usage, which may arrive after a turn.', keywords: 'allowance goal budget token cost' },
    { id: 'helperDollars', label: 'Estimated API cost per request', description: 'At list prices, including plan use. Requires priced helpers. Actual charges can differ.', keywords: 'credits spend dollars usd goal budget cap' },
    { id: 'smoothDesktop', label: 'Keep my PC smooth while helpers work', description: 'Helpers may take a little longer while you’re using the PC.', keywords: 'smooth mouse lag stutter slow fast performance desktop responsive cpu cap priority builds tests helpers workers background' },
    { id: 'savePower', label: 'Save power', description: 'Moving pictures hold still and replies being typed are drawn a few times a second. Uses less of the PC.', keywords: 'save power battery energy eco low cpu processor gpu graphics animation motion still pause moving mascot pets robots spinner stream live obs laptop fan quiet', applies: 'instant' },
    { id: 'hideStrayConsoles', label: 'Hide empty project console windows', description: 'Empty black windows a project’s background program leaves open are hidden. The program keeps running.', keywords: 'console terminal window black empty stray popup pop up powershell cmd node hidden hide server background scheduled task' },
    { id: 'resourceBudget', label: 'Most of the PC helpers may use', description: 'Memory, processor and graphics card. Above this, Evani.App asks you.', keywords: 'resource memory ram cpu gpu processor graphics limit percent 70 crash slow heavy jobs budget performance', applies: 'new-chats' },
    { id: 'busyCard', label: 'Ask me to pause jobs when the computer is very busy', description: 'On: a card asks at most once every 12 hours. Off: it never asks and nothing is paused.', keywords: 'busy computer card pause jobs ask very busy processor memory cpu ram load overloaded using a lot popup notification every 12 hours off disable turn off stop asking' },
    { id: 'graphics', label: 'Graphics card', description: 'Which graphics card Evani.App and its helpers use.', keywords: 'gpu graphics card cards nvidia geforce rtx amd radeon intel cuda vram choose pick which second multiple hardware acceleration software rendering driver crash freeze screen blank', applies: 'restart' },
    { id: 'rtxAcceleration', label: 'RTX acceleration', description: 'Faster Blender renders on an NVIDIA RTX graphics card. Off: renders work as they always have.', keywords: 'rtx optix nvidia geforce ray tracing rt cores blender cycles render rendering faster speed cuda gpu 3d', applies: 'new-chats' }
  ]),
  ...card('computer', 'Disk space', [
    { id: 'diskShots', label: 'Clear old screenshots by themselves', description: 'Clears old screenshots from older places after a day; a project’s .evani/shots stays until you remove it.', keywords: 'disk clean up cleanup space storage drive screenshots captures pictures delete expire auto day' },
    { id: 'diskBuilds', label: 'Old app versions to keep', description: 'Besides the live one. Older ones are offered for deletion.', keywords: 'disk clean up cleanup space storage installers builds releases versions history keep' },
    { id: 'diskBuildLocation', label: 'Build storage', description: 'Reuse compiler files across jobs. A second drive is optional.', keywords: 'disk clean up cleanup storage cache compiler drive location folder cargo target wasm temporary project' },
    { id: 'diskArchive', label: 'Older versions (Archived Versions)', description: 'Manual review lists them each week; Automatic also deletes old build output. The newest two always stay.', keywords: 'disk clean up cleanup space storage archived versions older old models builds copies retention keep latest newest automatic auto manual review prune drive' },
    { id: 'diskAutoRemove', label: 'Remove what can go by itself', description: 'Once a week Evani.App cleans up by itself. Screenshots and older versions wait for your own Clean up now.', keywords: 'disk clean up cleanup space storage remove delete automatic auto by itself weekly week check working copies worktrees temp test copies unknown origin record' },
    { id: 'diskHeld', label: 'Held for 2 days', description: 'What Disk clean-up removed lately and still holds. Open it, or put it back where it was.', keywords: 'disk clean up cleanup held hold two 2 days put back restore undo recover recycle bin bring back show open folder removed deleted' },
    { id: 'registerQuiet', label: 'A job counts as finished after being silent for', description: 'Hours with no sign of life, then its files are checked. Normally 6; from 1 to 48.', keywords: 'file register job files silent quiet ended finished crashed heartbeat hours timeout stale disk clean up cleanup artefact artifact' },
    { id: 'registerSize', label: 'Warn me when a project’s job files pass', description: 'Gigabytes of files its jobs made. Normally 20; from 1 to 500.', keywords: 'file register size limit warn warning gigabytes gb space big large disk clean up cleanup storage artefact artifact' },
    { id: 'diskRemoved', label: 'Recently removed', description: 'What Disk clean-up removed: what it was, its size, which rule let it go, which job made it and when.', keywords: 'disk clean up cleanup space storage removed deleted gone history log list record what was removed recently when why which rule job size recycle bin permanent' }
  ]),
  // Windows Defender against Evani.App's own files, and the Dev Drive offer (AntivirusHealthSettings.tsx, src/main/antivirusHealth.ts).
  ...card('computer', 'Antivirus', [
    { id: 'antivirusBlocks', label: 'Antivirus blocks', description: 'Shows when Windows Defender blocks one of Evani.App’s files. Defender’s settings are never changed.', keywords: 'antivirus virus defender windows security quarantine blocked block removed deleted threat malware scan slow health check protection history' },
    { id: 'devDrive', label: 'Faster drive for Evani.App’s work', description: 'A Windows Dev Drive makes builds and tests faster. Evani.App uses one only if you choose.', keywords: 'dev drive devdrive refs faster speed builds tests work folder move defender performance mode disk volume' }
  ]),
  // Evani Plus (the benefits animation sits above these)
  ...card('plus', 'Promo code', [
    { id: 'promoCode', label: 'Promo code', description: 'Have a promo code? Paste it here to unlock Evani Plus.', keywords: 'promo code voucher coupon gift code unlock evani plus premium free offer' }
  ]),
  ...card('plus', 'Phone', [
    { id: 'remoteSwitch', label: 'Use Evani from your phone', description: 'Projects, chat and mail from your phone or any browser.', keywords: 'evani remote phone mobile android browser web app access away' },
    { id: 'remotePair', label: 'Pair a phone', description: 'Shows a code to scan; you approve the phone here.', keywords: 'remote phone pair qr code scan approve connect device mobile' },
    { id: 'remoteDevices', label: 'Paired phones', description: 'What each phone may do; Revoke cuts it off.', keywords: 'remote phone devices revoke remove disconnect last seen' }
  ]),
  ...card('plus', 'File sharing', [
    { id: 'remoteFiles', label: 'Share files from your phone', description: 'Attach files and photos to a chat from a paired phone; pictures agents make come back to it.', keywords: 'file sharing share files send upload attach photo picture camera pdf document phone remote transfer' }
  ]),
  // The Evani.Link built into Evani.App and screen share (LinkAgentSettings.tsx, src/main/linkAgent.ts): moved here from Computer & browser, where only a pointer stays (LinkMovedNote.tsx).
  ...card('plus', 'Evani.Link and screen share', [
    { id: 'evaniLink', label: 'Evani.Link', description: 'Links two of your own PCs on the same network: one mouse and keyboard for both. A preview.', keywords: 'evani link evani.link on off switch turn on turn off enable disable sidebar quick pc pcs laptop computer pair paired pairing keyboard mouse share screen screen share screenshare live connect connected linked agent version update other preview beta' },
    { id: 'evaniLinkFirewall', label: 'Windows’ firewall', description: 'Lets your other PC reach this one directly. Windows asks you once.', keywords: 'evani link firewall windows defender allow rule administrator network blocked reach' },
    // Shown only while Windows has this PC's network marked Public (LinkAgentSettings.tsx, shared/linkAgent.ts publicNetworkBlocks).
    { id: 'evaniLinkNetwork', label: 'Network type', description: 'Windows has your network marked Public: set it to Private so your other PC can reach this one.', keywords: 'evani link network public private type windows settings home reach blocked' },
    { id: 'evaniLinkPublic', label: 'Public networks', description: 'Only if you can’t set it to Private: let Evani.Link in on public networks, this local network only.', keywords: 'evani link public network firewall allow local subnet cafe hotel wifi' },
    // "Link my other PC" (LinkPairPanel.tsx, src/main/linkPair.ts)
    { id: 'evaniLinkPair', label: 'Link a PC', description: 'Show a code on one PC, type it on the other, and check both match.', keywords: 'evani link pair pairing code link my other pc link other second pc computer add connect join confirm fingerprint unlink remove' },
    // The setup card's reach choice and two switches (LinkAgentSettings.tsx, src/shared/linkSetup.ts, linkPeripherals.ts).
    { id: 'evaniLinkReach', label: 'How your PCs reach each other', description: 'Same network only, or over the internet (not available in this version yet).', keywords: 'evani link network same network local home internet wan reach remote away lan wifi router' },
    { id: 'evaniLinkJobs', label: 'Let my other PC run jobs on this PC', description: 'On for projects you sync with your other PC. Off refuses its work; on again asks in a Windows box.', keywords: 'evani link jobs work run tasks sync with other pc remote run on open to jobs' },
    // One switch for keyboard, mouse, screen, camera and mic, both ways, on both PCs (the owner, 19 Nov 2026). It replaced
    // the screen switch, the mouse-and-keyboard step and the sharper picture (src/shared/linkPeripherals.ts).
    { id: 'evaniLinkPeripherals', label: 'Allow peripherals', description: 'Both PCs can use each other’s keyboard, mouse and other devices.', keywords: 'evani link allow peripherals peripheral keyboard mouse share screen screen share screenshare see watch camera webcam microphone mic devices both ways other pc input hotkey ctrl alt esc side' },
    // "Your other PC's screen": look at it here, stream it in the Live tab, its full-screen hotkey (LinkAgentSettings.tsx).
    { id: 'evaniLinkOtherScreen', label: 'Your other PC’s screen', description: 'Look at a linked PC’s screen here once it shares it, and see its full-screen shortcut.', keywords: 'evani link screen share see other pc look view watch hotkey shortcut alt shift full screen control stream live' }
  ]),
  ...card('plus', 'Mail helper', [
    { id: 'mailWatchImportant', label: 'Watch for important mail', description: 'Flags the few new emails that really matter, for when you come back.', keywords: 'mail email important flag away back memory notification notify' },
    { id: 'mailReviewer', label: 'AI that reads your mail', description: 'Haiku costs least.', keywords: 'mail email reviewer model haiku sonnet opus cost rules important' },
    { id: 'mailRules', label: 'Mail rules', description: 'One plain line per rule, for new mail. For example: “Invoices go to Finance”.', keywords: 'mail email inbox rules filter sort folder move archive label flag automatic apply existing', scope: 'project' },
    { id: 'mailRulesActivity', label: 'Rules activity', description: 'What your mail rules did lately: applied, skipped or waiting for you.', keywords: 'mail email rules activity log history applied skipped waiting' },
    { id: 'mailMemory', label: 'Important-mail memory', description: 'The senders and threads you care about, learnt from what you open and answer.', keywords: 'mail email memory important senders threads clear edit forget' }
  ]),

  // Tabs
  ...card('tabs', 'Default', [
    { id: 'tabCatalogDefault', label: 'Default tabs', description: 'The tabs built into Evani.App, in every project.', keywords: 'tabs default built in catalog list' }
  ]),
  ...card('tabs', 'Optional', [
    { id: 'tabCatalogOptional', label: 'Optional tabs', description: 'Tabs made by Evani that you install when you want them, such as X account.', keywords: 'tabs optional install uninstall add remove catalog x twitter account extra' }
  ]),
  ...card('tabs', 'Labs', [
    { id: 'tabCatalogLabs', label: 'Labs', description: 'Early features made by Evani, off until you switch them on, such as Evani.Collaborate.', keywords: 'tabs labs early beta test experimental collaborate collaboration peer share together people workspace' }
  ]),
  ...card('tabs', 'Tabs in every project', [
    { id: 'tabDefaults', label: 'Tabs in every project', description: 'Turn a tab off and it leaves every project that hasn’t chosen for itself.', keywords: 'tabs tab bar show hide hidden visible default every project customize turn off on mail x motion evani centre center website browser', applies: 'instant' }
  ]),
  ...card('tabs', 'E.Mesh', [
    { id: 'emeshInstall', label: 'E.Mesh', description: 'Install E.Mesh, the free picture-to-3D maker, on a PC that can run it, and see whether it is running.', keywords: 'e.mesh emesh 3d model mesh picture to 3d install start stop server folder trellis rig animation', applies: 'instant' },
    { id: 'emeshFolder', label: 'E.Mesh folder', description: 'Where E.Mesh is on this PC.', keywords: 'e.mesh emesh folder path where location', applies: 'instant' }
  ]),
  ...card('tabs', 'One project', [
    { id: 'projectTabs', label: 'Tabs in one project', description: 'On, off or the default for each tab, in one project. Right-click a tab does this too.', keywords: 'tabs tab project override own hide show customize reset default right-click', scope: 'project', applies: 'instant' }
  ]),
  ...card('tabs', 'Custom tabs', [
    { id: 'customTabs', label: 'Custom tabs', description: 'Make, change or remove your own tabs, share one as a file, or add a shared one after a review.', keywords: 'custom tabs make create build new edit change remove delete share export import zip download review sandbox', scope: 'project' }
  ]),

  // App & projects
  ...card('app', 'Projects', [
    { id: 'projectsRoot', label: 'Projects folder', description: 'Where new projects get their own folder.', keywords: 'folder path directory location root' }
  ]),
  ...card('app', 'Look', [
    { id: 'theme', label: 'Theme', description: 'Light, dark or follow Windows. The sun and moon button in the top bar sets this too.', keywords: 'theme appearance dark mode light mode colours colors night day sun moon sticker shop retro look' },
    { id: 'threadGrouping', label: 'Group threads by topic', description: 'Jobs on the same subject share a group in Threads. Off: grouped by the request that started them, as before.', keywords: 'threads group grouping topic subject request conversation heading working list sort' }
  ]),
  ...card('app', 'Help', [
    { id: 'tutorials', label: 'Tutorials', description: 'Replay a walkthrough, or show them all again.', keywords: 'tour walkthrough tutorial guide help intro onboarding replay first time getting started' },
    { id: 'helper', label: 'Show the Evani helper', description: 'Now and then a little “?” points at a feature; click it for that feature’s card. Off: it never appears.', keywords: 'helper mascot question mark tips tip hint character animation pop up popup annoying turn off disable', applies: 'instant' },
    { id: 'helperShortcut', label: 'Evani helper shortcut', description: 'Press it to bring the helper out whenever you like.', keywords: 'helper mascot shortcut hotkey key keyboard summon tips', applies: 'instant' },
    { id: 'licence', label: 'Licence and credits', description: 'Who made Evani.App and its licence in plain English.', keywords: 'license notice about credit copyright terms trademark name' }
  ]),
  ...card('app', 'Crash reports', [
    { id: 'crashReports', label: 'Send crash reports', description: 'Off: Evani.App asks you after each crash.', keywords: 'crash report error bug diagnostics privacy consent send notification' },
    { id: 'crashReportDetail', label: 'What crash reports include', description: 'Error details only, or crash data too.', keywords: 'crash report detail minidump crash data error details' },
    { id: 'crashReportFile', label: 'Save crash reports to a file', description: 'To send them yourself.', keywords: 'crash report save export file local' }
  ]),
  ...card('app', 'Privacy', [
    // The words match HEARTBEAT_LABEL and HEARTBEAT_DESCRIPTION in shared/appHeartbeat.ts.
    { id: 'appHeartbeat', label: 'Count this copy as in use', description: 'While you’re signed in, tells the Evani server that this copy is open and when it was last used.', keywords: 'heartbeat usage count live online active telemetry privacy anonymous statistics in use installs last used uninstall' },
    // Always on, no switch (owner, 2026-11-13). The words match TAB_USAGE_LABEL and TAB_USAGE_DESCRIPTION in shared/tabUsage.ts.
    { id: 'tabUsage', label: 'Which tabs are used', description: 'Counts how often each tab is opened and for how long, with no names or content. Always on.', keywords: 'tab usage telemetry statistics anonymous privacy most used tabs counts always on evani centre' }
  ]),
  ...card('app', 'Updates', [
    { id: 'updates', label: 'Updates', description: 'Check for a new version.', keywords: 'restart update check version upgrade rebuild' },
    { id: 'pcSync', label: 'Same version on both PCs', description: 'This copy’s version, and whether your other PC runs the same one.', keywords: 'version commit build stamp about two pcs second pc sync same version github follow other computer drift' },
    { id: 'shortcut', label: 'Start menu shortcut', description: 'Adds Evani.App to the Start menu, so you can pin it to the taskbar.', keywords: 'launcher start menu desktop pin icon taskbar' },
    { id: 'claudePath', label: 'Claude program location', description: 'Leave empty and Evani.App finds it.', keywords: 'claude command cli path executable program claude code', applies: 'new-chats' }
  ]),
  ...card('app', 'Careful', [
    { id: 'recover', label: 'Go back to the previous version', description: 'Undoes the last update.', keywords: 'recover rollback roll back revert undo update previous older earlier version downgrade restore', danger: true }
  ]),

  // For developers
  ...card('dev', 'Developer switches', [
    { id: 'evaniServer', label: 'Evani server address', description: 'Which Evani server a developer copy talks to.', keywords: 'evani server platform api address url developer' },
    { id: 'crashReportEndpoint', label: 'Crash report address', description: 'Where crash reports are sent.', keywords: 'crash report endpoint address url server developer' },
    { id: 'premiumOwner', label: 'Owner override', description: 'Only on the PC the app is built on.', keywords: 'premium owner developer override this pc' },
    { id: 'premiumPlaceholder', label: 'Premium for testing', description: 'Test copies only, until payments are on.', keywords: 'premium test placeholder coming soon' },
    { id: 'githubClientId', label: 'GitHub app ID', description: 'Your own GitHub app, for signing in with a code.', keywords: 'github client id oauth app device flow sign in code' },
    { id: 'xSetup', label: 'X developer app', description: 'Client ID, Client Secret and Port of your own X app.', keywords: 'x twitter developer app client id secret port oauth setup' }
  ])
]

export const settingEntry = (id: string): SettingEntry | undefined => SETTINGS_INDEX.find((e) => e.id === id)

// The cards of a group, in order; danger cards last.
export function cardsOf(section: SettingsSection): { card: string; danger: boolean; ids: string[] }[] {
  const out: { card: string; danger: boolean; ids: string[] }[] = []
  for (const e of SETTINGS_INDEX) {
    if (e.section !== section) continue
    const c = out.find((x) => x.card === e.card)
    if (c) c.ids.push(e.id)
    else out.push({ card: e.card, danger: !!e.danger, ids: [e.id] })
  }
  return [...out.filter((c) => !c.danger), ...out.filter((c) => c.danger)]
}

// What the design changed from the old Settings, with its reasons
// (docs/concepts/settings/build-data.mjs). A merge's control now lives in
// another row (or tab); a removal took the control out of the UI only. Stored
// fields are never deleted or migrated: settings files stay backward compatible.
export interface SettingsChange {
  id: string
  kind: 'merge' | 'remove'
  into?: string // the setting or tab it lives in now
  reason: string
}

export const SETTINGS_CHANGES: readonly SettingsChange[] = [
  { id: 'promptEngineerRun', kind: 'merge', into: 'promptEngineer', reason: 'Read-only line; folded into the brief writer’s description.' },
  { id: 'desktopControlTiers', kind: 'merge', into: 'desktopControl', reason: 'Read-only explanation; folded into the Windows apps description.' },
  { id: 'evaniAccountGives', kind: 'merge', into: 'premiumPlan', reason: 'Read-only list; shown on Your plan.' },
  { id: 'evaniLibraryAccount', kind: 'merge', into: 'evaniAccount', reason: 'Same Evani sign-in, shown twice before.' },
  { id: 'tessRate', kind: 'merge', into: 'tessPace', reason: 'Rate and Pace both change speaking speed; one Speed slider.' },
  { id: 'voiceMascot', kind: 'remove', reason: 'Read-only picture; the robot choice lives with each project.' },
  { id: 'mailImportant', kind: 'merge', into: 'the Evani.Mail tab', reason: 'A list of emails, not a setting; shown in the Evani.Mail tab.' },
  { id: 'orchestratorEffort', kind: 'merge', into: 'modelList', reason: 'An old app-wide effort; the starting effort per account already does this.' },
  { id: 'orchestratorModel', kind: 'remove', reason: 'Old leftover; only copied to the first account once.' },
  { id: 'defaultOrchestrator', kind: 'merge', into: 'modelList', reason: 'Stored behind the scenes by the model picker; one visible choice is enough.' },
  { id: 'newProjectProvider', kind: 'remove', reason: 'Stored but never set or read by any control.' },
  { id: 'modelSettingsVersion', kind: 'remove', reason: 'Internal bookkeeping, not a choice for you.' },
  { id: 'keysFolder', kind: 'merge', into: 'keyVault', reason: 'The keys folder shows inside Saved keys.' },
  { id: 'promptEngineerModel', kind: 'remove', reason: 'No longer used; the brief writer follows the chat’s model.' },
  { id: 'promptEngineerProvider', kind: 'remove', reason: 'No longer used; the brief writer follows the chat’s account.' },
  { id: 'promptEngineerEffort', kind: 'remove', reason: 'No longer used; the brief writer follows the chat’s effort.' },
  { id: 'contentGrowthPick', kind: 'remove', reason: 'Belongs to a one-off picker in the Evani.app tab, not Settings.' },
  { id: 'voice.heardCheck', kind: 'remove', reason: 'Always on, and it should stay on: it repeats back risky spoken requests.' },
  { id: 'toursSeen', kind: 'merge', into: 'tutorials', reason: '“Show all again” already resets it.' },
  { id: 'theme.topbar', kind: 'merge', into: 'theme', reason: 'The top-bar button stays as a shortcut to the same Theme.' },
  { id: 'away.sidebar', kind: 'merge', into: 'away', reason: 'The sidebar switch stays as a shortcut to the same I’m away.' },
  { id: 'github.project', kind: 'merge', into: 'githubAccount', reason: 'The GitHub tab just links to the same sign-in.' },
  { id: 'premium.gate', kind: 'merge', into: 'premiumPlan', reason: 'The upgrade prompt opens Your plan.' }
]

// Search synonyms: a word on the left also finds settings matching the words on the right.
export const SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  sound: ['voice', 'speech', 'chime', 'spoken', 'microphone', 'notification'],
  sounds: ['voice', 'speech', 'chime', 'spoken'],
  audio: ['voice', 'spoken', 'microphone'],
  notification: ['chime', 'important mail', 'crash', 'remind'],
  notifications: ['chime', 'important mail', 'crash', 'remind'],
  notify: ['chime', 'important mail', 'remind'],
  alert: ['chime', 'important mail'],
  dark: ['theme'],
  light: ['theme'],
  colour: ['theme'],
  color: ['theme'],
  appearance: ['theme'],
  look: ['theme'],
  night: ['theme'],
  money: ['spending', 'plan', 'cheapest', 'usage', 'premium'],
  cost: ['cheapest', 'usage', 'plan'],
  price: ['plan', 'usage'],
  pay: ['plan', 'spending'],
  cheap: ['cheapest', 'haiku'],
  phone: ['remote', 'pair'],
  mobile: ['remote', 'pair'],
  android: ['remote'],
  iphone: ['remote'],
  login: ['sign-in', 'account'],
  signin: ['sign-in', 'account'],
  password: ['keys', 'sign-in'],
  token: ['keys'],
  api: ['keys'],
  secret: ['keys'],
  ai: ['model'],
  brain: ['model'],
  gpt: ['model', 'account'],
  openai: ['account', 'model'],
  permission: ['safety', 'bypass', 'full computer access'],
  permissions: ['safety', 'bypass', 'full computer access'],
  allow: ['safety', 'let agents'],
  risk: ['safety'],
  talk: ['voice', 'spoken'],
  speak: ['voice', 'spoken'],
  hey: ['voice'],
  memory: ['tidy', 'warm'],
  context: ['tidy'],
  compact: ['tidy'],
  directory: ['folder'],
  path: ['folder', 'location'],
  upgrade: ['updates', 'plan'],
  version: ['updates', 'previous version'],
  slow: ['smooth', 'graphics', 'most of the pc'],
  performance: ['smooth', 'most of the pc'],
  ram: ['most of the pc'],
  cpu: ['most of the pc'],
  gpu: ['graphics'],
  email: ['mail'],
  inbox: ['mail'],
  twitter: ['x account', 'x posts'],
  tweet: ['x posts'],
  bug: ['crash'],
  error: ['crash'],
  afk: ['away'],
  holiday: ['away'],
  worker: ['helper'],
  workers: ['helpers'],
  disk: ['disk space', 'screenshots'],
  storage: ['disk space'],
  help: ['tutorials', 'setup']
}

const words = (text: string): string[] =>
  text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[“”‘’"']/g, '')
    .replace(/[-–—_/\\(),.:;!?…·›&]+/g, ' ') // "push-to-talk" is three words
    .split(/\s+/)
    .filter(Boolean)

// Edit distance with swapped neighbours counted as one edit ("theem" → "theme").
export function editDistance(a: string, b: string, max = Infinity): number {
  if (Math.abs(a.length - b.length) > max) return max + 1
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1)
    }
  }
  return d[a.length][b.length]
}

// How many typos a word of this length may have: none under 4 letters, one
// from 4, two from 7.
const typosAllowed = (w: string): number => (w.length >= 7 ? 2 : w.length >= 4 ? 1 : 0)

interface Searchable {
  entry: SettingEntry
  label: string // " word word" (leading space, for start-of-word checks)
  text: string
  list: string[]
}

const searchable = (entry: SettingEntry): Searchable => {
  const all = words(`${entry.label} ${entry.description} ${entry.keywords ?? ''} ${entry.card} ${sectionLabel(entry.section)}`)
  return { entry, label: ` ${words(entry.label).join(' ')}`, text: ` ${all.join(' ')}`, list: all }
}

// A word is found as the start of a word, or anywhere for 3+ letters.
const has = (s: Searchable, w: string): boolean => s.text.includes(` ${w}`) || (w.length >= 3 && s.text.includes(w))
const phraseHas = (s: Searchable, phrase: string): boolean => s.text.includes(` ${words(phrase).join(' ')}`)
const bySynonym = (s: Searchable, w: string): boolean => (Object.hasOwn(SYNONYMS, w) ? SYNONYMS[w].some((p) => phraseHas(s, p)) : false)
const byTypo = (s: Searchable, w: string): boolean => {
  const max = typosAllowed(w)
  return max > 0 && s.list.some((x) => editDistance(w, x, max) <= max || (x.length > w.length && editDistance(w, x.slice(0, w.length), max) <= max && w.length >= 5))
}

// The entries matching a search: every word of the query is found in the
// label, description, keywords, card or group name, or one of its synonyms
// is, or (only when no setting has the word as typed) a word a typo or two
// away. Label matches come first. An empty query matches nothing.
export function filterSettings(query: string, entries: readonly SettingEntry[] = SETTINGS_INDEX): SettingEntry[] {
  const q = words(query)
  if (!q.length) return []
  const items = entries.map(searchable)
  // Words no setting has as typed are matched with typos allowed.
  const fuzzy = new Set(q.filter((w) => !items.some((s) => has(s, w) || bySynonym(s, w))))
  const scored: { entry: SettingEntry; score: number; at: number }[] = []
  items.forEach((s, at) => {
    let score = 0
    for (const w of q) {
      if (has(s, w)) score += s.label.includes(` ${w}`) ? 3 : 2
      else if (bySynonym(s, w)) score += 1
      else if (fuzzy.has(w) && byTypo(s, w)) score += words(s.entry.label).some((x) => editDistance(w, x, typosAllowed(w)) <= typosAllowed(w)) ? 2 : 1
      else return
    }
    scored.push({ entry: s.entry, score, at })
  })
  return scored.sort((a, b) => b.score - a.score || a.at - b.at).map((s) => s.entry)
}

// How many matches each group has, for the sidebar while searching.
export function matchCounts(matches: readonly SettingEntry[]): Partial<Record<SettingsSection, number>> {
  const counts: Partial<Record<SettingsSection, number>> = {}
  for (const m of matches) counts[m.section] = (counts[m.section] ?? 0) + 1
  return counts
}

// Where a result sits, for its crumb: "Group › Card".
export const crumbOf = (entry: SettingEntry): string => (entry.card === entry.label ? sectionLabel(entry.section) : `${sectionLabel(entry.section)} › ${entry.card}`)
