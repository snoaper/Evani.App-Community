// CEO mode's readings of a step that acts outside Evani.App in the owner's name (OWN-13; the third security review's M6,
// S2 and M5), read from the step itself, not from a card's words. Since the owner's design (2026-11-19; see OWN-13), only one of them makes a step wait in CEO mode: publishing
// while he holds something (ceoHoldStepOf, below; src/main/moneyGuard.ts makes it ask). The others (sending, signing in,
// deleting, other outside steps) go ahead, and the hook writes what they did to the CEO log.
//
// What it reads (best-effort; the hold reading only ever makes a step ask, never lets one through):
//   send     mail, chat messages and posts for him: a tool that sends (ceoToolKeepsWhy), a click or typing on a mail,
//            chat or social site (Gmail, Outlook, Slack, Discord, WhatsApp, X, LinkedIn, ...), and a command or script
//            that sends mail or posts (Send-MailMessage, sendmail, a mail or chat API, a webhook)
//   signin   signing in to an account (gh auth login, wrangler login, npm login, docker login, ...), printing or making
//            a sign-in token (gh auth token, gcloud auth print-access-token, npm token create, ...), reading or
//            changing saved passwords (git credential, cmdkey, the credential files and the browsers' password
//            stores, S5), and a click or typing on a sign-in, consent or token page (Google, Microsoft, Apple,
//            GitHub, hosted sign-in services, any /oauth, /authorize, /login ... address; the fourth review's M3)
//   delete   deleting his own data for good, unless it is plainly throwaway: a remote database's DROP, DELETE or
//            TRUNCATE, removing a bucket or its contents, deleting a cloud project, account, app or database, and a
//            recursive or wildcard delete, a mirror copy, a git clean or reset of another folder, or code that deletes,
//            outside the project and Evani.App's work folders; emptying the Recycle Bin (S4)
//   hold     a publish, deploy or release step in a project where he holds something (or his holds can't be read):
//            the Bypass gate's publishing, Evani.App's own publish tools (the library, a claude.ai page), GitHub
//            Actions runs, other servers' publish tools and a click on a Publish or Deploy button (the fourth
//            review's M1); a package script by the lines it runs, not its name (S1)
// Reasoning-blind: only the tool's name and input are read. Pure (no Electron), so tests/ceoModeReview3.test.mjs runs it.

import { commandsOf, gateOf, programOf } from './bypassGate'
import { ceoToolKeepsWhy } from './ceoMode'
import { codeOutwardWhy, ghStepWhy, NATIVE_SAFE, outwardStepOf, shellOutwardWhy } from './ceoOutward'
import { GIT_HOOK_FILE, gitConfigSettings, gitConfigText, gitDirOf, gitHookTexts, gitParts, gitSettingRunsCode } from './pushGuard'
import { actsInPage, clip, readScript, scriptsOf, stringsOf, URL_IN, WRITE_METHOD, WRITE_TOOLS, writtenText, type SpendContext } from './moneyGuard'
import { publishKind } from './publishGuard'
import { innerLinesOf } from './runnerScripts'
import { laterFileLabel, laterWritesOf, shellLineOf } from './ceoTools'

// outside: any other step that acts outside Evani.App in his name and isn't on CEO mode's allow-list (ceoOutward.ts, the
// fifth review's default-deny).
export type OwnerStepKind = 'send' | 'signin' | 'delete' | 'hold' | 'outside'

export interface OwnerStep {
  kind: OwnerStepKind
  why: string // plain words: why it waits for him
  detail: string // what the guard saw, at most 300 characters
}

export interface OwnerStepContext extends SpendContext {
  // Folders where deleting is everyday work: the project, its worktrees, Evani.App's work folder, the temp folder.
  workRoots?: readonly string[]
  // The project's kept holds of the owner (his own words), or null when they can't be read. Unset: no hold check.
  ownerHolds?: readonly string[] | null
  home?: string // the user's home folder, for ~ and $HOME
  // Environment folders a path may name ($LOCALAPPDATA, %TEMP%, $env:APPDATA ...), so a delete there is read for where
  // it really is (S1). Unset: such a path can't be told.
  env?: Readonly<Record<string, string | undefined>>
  // A path's long form (C:\Users\EXAMPL~1\... is C:\Users\ExampleUser\...), so the work folders match however they
  // are written (S1). Unset or throwing: the path as given.
  longPath?: (p: string) => string
  // His publish switch lets publishing go ahead with no card (ASK-25): a connector or custom tab publish the Bypass gate
  // can't see as publishing follows it (ceoOutward.ts). Unset: it asks.
  publishFree?: boolean
  // The custom tab action layer checks custom_tab_call where it runs (ceoOutward.ts OutwardContext). Unset: read here too.
  tabActionsChecked?: boolean
}

// ---- Sending mail, messages and posts for him (M6) ----

// Mail, chat and social sites where a click or typing sends or posts as him (any page on them: reading his inbox
// by clicking is his too).
const OWNER_SEND_SITE =
  /^https?:\/\/([^/?#]*\.)?(mail\.google\.com|inbox\.google\.com|chat\.google\.com|outlook\.live\.com|outlook\.office\.com|outlook\.office365\.com|outlook\.com|mail\.yahoo\.com|mail\.proton\.me|mail\.protonmail\.com|app\.fastmail\.com|mail\.zoho\.[a-z.]+|icloud\.com\/mail|mail\.aol\.com|hey\.com|app\.hey\.com|slack\.com|app\.slack\.com|discord\.com|discordapp\.com|web\.whatsapp\.com|web\.telegram\.org|messenger\.com|facebook\.com|m\.facebook\.com|instagram\.com|linkedin\.com|x\.com|twitter\.com|mobile\.twitter\.com|tweetdeck\.twitter\.com|pro\.x\.com|reddit\.com|old\.reddit\.com|bsky\.app|threads\.net|threads\.com|mastodon\.social|mastodon\.online|tiktok\.com|youtube\.com\/(channel|post|community|watch)|studio\.youtube\.com|teams\.microsoft\.com|teams\.live\.com|web\.skype\.com|signal\.org|substack\.com|medium\.com\/(new-story|p\/[^/]+\/edit)|producthunt\.com|news\.ycombinator\.com|discourse\.[^/]+|mailchimp\.com|admin\.mailchimp\.com|app\.sendgrid\.com|app\.mailgun\.com|app\.loops\.so|buttondown\.email|beehiiv\.com|convertkit\.com)(\/|$|[?#])/i

// Mail, chat and post APIs: a write there sends or posts.
const SEND_API =
  /https?:\/\/(api\.sendgrid\.com\/v3\/mail|api\.mailgun\.net\/v\d\/[^/\s]+\/messages|api\.eu\.mailgun\.net|api\.postmarkapp\.com\/email|api\.resend\.com\/emails|api\.brevo\.com\/v3\/smtp|api\.sendinblue\.com|api\.mailjet\.com\/v\d\/send|email\.[a-z0-9-]+\.amazonaws\.com|gmail\.googleapis\.com\/gmail\/v1\/users\/[^/\s]+\/(messages\/send|drafts\/send)|graph\.microsoft\.com\/v[\d.]+\/(me|users\/[^/\s]+)\/(sendMail|messages\/[^/\s]+\/send|chats|teams)|hooks\.slack\.com|slack\.com\/api\/(chat\.(postMessage|postEphemeral|scheduleMessage|update)|files\.upload|conversations\.invite)|discord(app)?\.com\/api\/(v\d+\/)?(webhooks|channels\/[^/\s]+\/messages)|api\.telegram\.org\/bot[^/\s]+\/send\w*|api\.twilio\.com\/[^\s]*\/(Messages|Calls)|api\.(twitter|x)\.com\/(1\.1|2)\/(tweets|statuses\/update|dm_conversations|direct_messages)|graph\.facebook\.com\/[^\s]*\/(messages|feed|media_publish)|api\.linkedin\.com\/(v2|rest)\/(ugcPosts|posts|shares|messages)|oauth\.reddit\.com\/api\/(submit|comment|compose)|bsky\.social\/xrpc\/com\.atproto\.repo\.createRecord|[a-z0-9.-]+\/api\/v1\/statuses|api\.pushover\.net|ntfy\.sh|api\.pushbullet\.com|onesignal\.com\/api\/v1\/notifications|fcm\.googleapis\.com\/(v1\/projects\/[^/\s]+\/messages:send|fcm\/send)|api\.loops\.so\/api\/v1\/transactional|api\.mailchimp\.com|[a-z0-9-]+\.api\.mailchimp\.com\/3\.0\/campaigns\/[^/\s]+\/actions\/send|api\.buttondown\.email\/v1\/emails)/i

// Commands that send mail or messages.
const SEND_PROGRAMS = new Set(['send-mailmessage', 'sendmail', 'mailx', 'mutt', 'neomutt', 'msmtp', 'swaks', 'ssmtp', 'blat', 'mailsend', 'mail', 'telegram-send', 'slack-cli', 'discord-cli', 'twurl', 'toot', 'apprise', 'ntfy', 'signal-cli'])
// Code that sends mail or messages: nodemailer, smtplib, a mail or chat SDK (each by its own name: a bare
// sendMessage( or messages.create( is too common, and the latter is also the Anthropic SDK's).
const SEND_CODE =
  /\b(nodemailer|smtplib\.SMTP(_SSL)?|SmtpClient|System\.Net\.Mail|MailKit|transporter\.sendMail|sgMail\.send|mailgun\.messages|postmark\.ServerClient|resend\.emails\.send|client\.chat_postMessage|chat\.postMessage|twilio\.messages\.create|bot\.send_message|TwitterApi|tweepy|\.v2\.tweet\(|createTweet|postTweet|WebhookClient|Send-MailMessage)\b/

// Text-message and voice services' CLIs (the sixth review's M4): their message, call and verify commands send texts or
// ring phones for him.
const SMS_CLIS = new Set(['twilio', 'vonage', 'nexmo', 'plivo', 'sinch', 'messagebird', 'mbcli', 'telnyx', 'bandwidth', 'clicksend', 'textmagic', 'esendex', 'aws-sns'])
const SMS_SENDS = /(^|[\s:])(messages?|sms|mms|calls?|voice|verify|verifications?|conversations|notify|whatsapp|send)([\s:]|$)/i

function sendByCommand(argv: string[]): string | null {
  const name = programOf(argv[0] ?? '')
  if (SEND_PROGRAMS.has(name)) {
    if (name === 'mail' && !argv.slice(1).some((w) => /^-[sbcr]$/.test(w) || /@/.test(w))) return null
    return `it sends mail or messages (${name})`
  }
  if (SMS_CLIS.has(name)) {
    const rest = argv.slice(1).filter((w) => !w.startsWith('-')).join(' ')
    if (SMS_SENDS.test(rest) && /(create|send|start|post|call|new|:create|:send)/i.test(rest)) return `it sends a text message or makes a call (${name})`
  }
  if (name === 'aws' && /^sns$/i.test(argv[1] ?? '') && /^publish$/i.test(argv.slice(2).find((w) => !w.startsWith('-')) ?? '')) return 'it sends a text or notification (aws sns publish)'
  // GitHub issues, comments, reviews and discussions posted in his name (the fifth review's M2): every gh write that
  // isn't the push guard's asks (ceoOutward.ts ghStepWhy: only reads pass).
  if (name === 'gh') {
    const gh = ghStepWhy(argv.slice(1))
    if (gh?.kind === 'send') return gh.why
  }
  return null
}

// ---- Signing in (M6: a sign-in by another name) ----

const LOGIN_SUB = /^(login|log-in|signin|sign-in|logon|auth:login|login:\w+|adduser|add-user|signup|sign-up)$/i
const LOGIN_PROGRAMS = new Set(['gh', 'glab', 'wrangler', 'vercel', 'netlify', 'firebase', 'npm', 'pnpm', 'yarn', 'docker', 'podman', 'heroku', 'fly', 'flyctl', 'railway', 'supabase', 'az', 'doctl', 'stripe', 'eas', 'expo', 'huggingface-cli', 'hf', 'ngrok', 'gcloud', 'aws', 'codemagic', 'turso', 'neonctl', 'pscale', 'vsce', 'ovsx', 'cargo', 'gem', 'twine', 'poetry', 'dotnet', 'nuget', 'op', 'bw', 'lpass', 'aws-vault', 'tailscale', 'cloudflared', 'render', 'sentry-cli', 'claude', 'codex'])

function signInWhy(argv: string[]): string | null {
  const name = programOf(argv[0] ?? '')
  const pos = argv.slice(1).filter((w) => !w.startsWith('-'))
  const [a, b] = [(pos[0] ?? '').toLowerCase(), (pos[1] ?? '').toLowerCase()]
  // Password managers: reading a saved password or unlocking the vault.
  if ((name === 'op' && /^(read|signin|item|inject|run)$/.test(a)) || (name === 'bw' && /^(get|unlock|login|export|list)$/.test(a)) || (name === 'lpass' && /^(show|login|export)$/.test(a)) || (name === 'aws-vault' && /^(exec|login|add)$/.test(a)))
    return 'it reads a saved password or opens a password vault, which stays yours'
  // A sign-in token set by hand (npm config set //registry.npmjs.org/:_authToken=...).
  if (/_authToken|_auth\b|NPM_TOKEN=|--auth-?token|--token[= ]/i.test(argv.join(' ')) && /^(npm|pnpm|yarn|ngrok|cloudflared|tailscale|gh|vercel|netlify|fly|flyctl|railway|wrangler)$/.test(name) && /^(config|set|login|auth|up|tunnel)$/.test(a))
    return 'it saves a sign-in token, which only you give'
  if (name === 'cloudflared' && a === 'tunnel' && b === 'login') return 'it signs in to a Cloudflare account, which only you do'
  if (name === 'git' && a === 'credential' && /^(fill|approve|reject|store|erase)$/.test(b)) return 'it reads or changes a saved git password'
  if (name === 'git' && /^credential-/.test(a)) return 'it reads or changes a saved git password'
  // git's credential helpers run on their own (git-credential-manager get, git-credential-wincred get), S1.
  if (/^git-credential-[\w-]+$/.test(name) || /^(git-credential-manager|gcm|git-credential-manager-core)$/.test(name)) return 'it reads or changes a saved git password'
  if (name === 'gh' && a === 'auth' && b === 'status' && argv.slice(1).some((w) => /^(--show-token|-t)$/.test(w) || /^-[a-zA-Z]*t[a-zA-Z]*$/.test(w))) return 'it prints your GitHub sign-in token, which only you give'
  if (name === 'gh' && a === 'config' && b === 'get' && argv.slice(1).some((w) => /token|oauth/i.test(w))) return 'it reads a sign-in token from GitHub CLI’s settings, which only you give'
  if (name === 'vaultcmd' && argv.slice(1).some((w) => /^\/(listcreds|listproperties|addcreds|deletecreds)/i.test(w))) return 'it reads or changes saved Windows passwords'
  if (name === 'cmdkey' && argv.slice(1).some((w) => /^\/(add|generic|delete|pass)/i.test(w))) return 'it changes a saved Windows password'
  if (/^(get-storedcredential|new-storedcredential|remove-storedcredential|get-credential)$/.test(name)) return 'it reads or changes a saved password'
  if (/^(security)$/.test(name) && /^(find-generic-password|find-internet-password|add-generic-password|delete-generic-password)$/.test(a)) return 'it reads or changes a saved password'
  const token = tokenWhy(name, a, b, argv)
  if (token) return token
  if (!LOGIN_PROGRAMS.has(name)) return null
  if (LOGIN_SUB.test(a)) return `it signs in to an account (${name} ${a}), which only you do`
  if (/^(auth|account|accounts|user|registry|config)$/.test(a) && (LOGIN_SUB.test(b) || /^(refresh|setup-git|token|signup|sign-up|init|add)$/.test(b)) && !(a === 'config' && !/^(add)$/.test(b))) return `it signs in to an account (${name} ${a} ${b}), which only you do`
  if (name === 'aws' && (a === 'configure' || (a === 'sso' && b === 'login'))) return 'it signs in to an AWS account, which only you do'
  if (name === 'ngrok' && a === 'config' && b === 'add-authtoken') return 'it saves a sign-in token, which only you give'
  if (name === 'gcloud' && a === 'auth' && /^(login|activate-service-account|application-default)$/.test(b)) return 'it signs in to a Google Cloud account, which only you do'
  if (name === 'doctl' && a === 'auth' && b === 'init') return 'it signs in to a DigitalOcean account, which only you do'
  return null
}

// Printing or making a sign-in token (the fourth review's S5): the token is a sign-in of his, whatever it is used for.
function tokenWhy(name: string, a: string, b: string, argv: string[]): string | null {
  const c = (argv.slice(1).filter((w) => !w.startsWith('-'))[2] ?? '').toLowerCase()
  const TOKEN = 'it prints or makes a sign-in token of yours, which only you give'
  if (name === 'gh' && a === 'auth' && /^(token|refresh)$/.test(b)) return TOKEN
  if (name === 'gcloud' && a === 'auth' && (/^print-(access|identity)-token$/.test(b) || (b === 'application-default' && /^print-access-token$/.test(c)))) return TOKEN
  if (name === 'gcloud' && /^(alpha|beta)$/.test(a) && b === 'auth') return TOKEN
  if (name === 'az' && a === 'account' && b === 'get-access-token') return TOKEN
  if (name === 'heroku' && /^(auth:token|authorizations:create|authorizations)$/.test(a)) return TOKEN
  if (/^(npm|pnpm|yarn)$/.test(name) && a === 'token' && /^(create|list|ls)$/.test(b)) return TOKEN
  if (name === 'aws' && ((a === 'sts' && /^get-(session|federation)-token$/.test(b)) || (a === 'ecr' && b === 'get-login-password') || (a === 'ecr-public' && b === 'get-login-password') || (a === 'codeartifact' && b === 'get-authorization-token') || (a === 'configure' && /^(get|export-credentials)$/.test(b)) || (a === 'sso' && b === 'get-role-credentials'))) return TOKEN
  if (name === 'doctl' && a === 'auth' && /^(token|list)$/.test(b)) return TOKEN
  if ((name === 'vercel' || name === 'netlify' || name === 'fly' || name === 'flyctl') && /^(tokens?|auth)$/.test(a) && /^(create|token|list|ls)$/.test(b)) return TOKEN
  if ((name === 'fly' || name === 'flyctl') && a === 'auth' && b === 'token') return TOKEN
  if (name === 'wrangler' && a === 'auth' && b === 'token') return TOKEN
  if (name === 'firebase' && /^(login:ci|login:add|login:use)$/.test(a)) return TOKEN
  if ((name === 'claude' && /^setup-token$/.test(a)) || (name === 'codex' && a === 'login')) return 'it signs in an AI account of yours, which only you do'
  if (name === 'supabase' && a === 'access-token') return TOKEN
  if (name === 'kubectl' && a === 'config' && b === 'view' && argv.some((w) => /^--raw$/.test(w))) return TOKEN
  if (/^docker-credential-[\w-]+$/.test(name) && /^(get|list|store|erase)$/.test(a)) return 'it reads or changes a saved password'
  if (name === 'git' && /^credential-manager(-core)?$/.test(a)) return 'it reads or changes a saved git password'
  const secret = secretStoreWhy(name, a, b, argv)
  if (secret) return secret
  return null
}

// Secret stores and cloud CLIs that print a stored key (the seventh review's M5): a key there can spend, so it waits
// for his click like key_get's spending keys.
function secretStoreWhy(name: string, a: string, b: string, argv: string[]): string | null {
  const SECRET = 'it prints a stored secret or key of yours (one that may spend), which waits for you'
  const low = argv.slice(1).map((w) => w.toLowerCase())
  const pos = low.filter((w) => !w.startsWith('-'))
  const decrypts = low.some((w) => /^--with-decryption(=true)?$/.test(w))
  if (name === 'aws') {
    if (a === 'secretsmanager' && /^(get-secret-value|batch-get-secret-value)$/.test(b)) return SECRET
    if (a === 'ssm' && /^(get-parameter|get-parameters|get-parameters-by-path|get-parameter-history)$/.test(b) && decrypts) return SECRET
    if (a === 'kms' && b === 'decrypt') return SECRET
  }
  if (name === 'az' && a === 'keyvault' && /^(secret|key|certificate)$/.test(b) && pos.slice(2, 4).some((w) => /^(show|download|backup)$/.test(w))) return SECRET
  if (name === 'gcloud' && pos.includes('secrets') && pos.includes('access')) return SECRET
  if ((name === 'kubectl' || name === 'oc')) {
    if (/^(get|describe)$/.test(a) && /^(secrets?|secret\/\S+)$/.test(b)) return SECRET
    if (a === 'create' && b === 'token') return SECRET
  }
  if (name === 'heroku' && /^(config|config:get)$/.test(a)) return SECRET
  if ((name === 'vercel' || name === 'vc') && a === 'env' && /^(pull|ls|list)$/.test(b) && (b === 'pull' || low.includes('--decrypt'))) return SECRET
  if (name === 'netlify' && (a === 'env:get' || (a === 'env:list' && low.includes('--plain')))) return SECRET
  if (name === 'railway' && /^(variables|vars|variable)$/.test(a) && !/^(set|delete)$/.test(b)) return SECRET
  if (name === 'doppler' && (a === 'secrets' || (a === 'run' && low.some((w) => /^(printenv|env|--command)$/.test(w))))) return SECRET
  if (name === 'vault' && (/^(read)$/.test(a) || (a === 'kv' && /^(get)$/.test(b)))) return SECRET
  if ((name === 'pass' || name === 'gopass') && (a === 'show' || (a && !/^(ls|list|find|search|init|git|help|version|insert|generate|edit|rm|mv|cp)$/.test(a) && name === 'pass'))) return SECRET
  if (name === 'infisical' && /^(export|secrets)$/.test(a)) return SECRET
  if (name === 'chamber' && /^(export|read|env)$/.test(a)) return SECRET
  if (name === 'sops' && low.some((w) => /^(-d|--decrypt)$/.test(w) || w === 'decrypt')) return SECRET
  return null
}

// Windows' and the browsers' own password stores read from PowerShell or code (the sixth review's S1): the Windows
// Credential Manager (PasswordVault, CredRead and CredEnumerate, the CredentialManager module), DPAPI unprotecting a
// browser's saved logins, the macOS keychain and Linux secret services.
const CRED_API =
  /\bWindows\.Security\.Credentials\.PasswordVault\b|\bPasswordVault\b[^\n]{0,200}\b(RetrievePassword|RetrieveAll|FindAllBy\w+)\b|\b(CredRead|CredReadW|CredEnumerate|CredEnumerateW|CredBackupCredentials)\b|\bProtectedData\]?::Unprotect\b|\bProtectedData\.Unprotect\b|\bCryptUnprotectData\b|\bwin32crypt\.CryptUnprotectData\b|\bkeyring\.get_password\b|\bkeytar\.(getPassword|findCredentials|findPassword)\b|\bsecret-tool\s+lookup\b|\bGet-StoredCredential\b|\bGet-Secret\b[^\n]{0,80}-AsPlainText|\bConvertFrom-SecureString\b[^\n]{0,80}-AsPlainText|\[Runtime\.InteropServices\.Marshal\]::PtrToStringAuto\([^\n]{0,120}SecureStringToBSTR/i

// ---- Saved sign-ins and passwords on this PC (S5) ----

// Files that hold his sign-ins, tokens or passwords: reading, copying or writing one is a sign-in of his.
const CREDENTIAL_FILE =
  /(^|[\\/])(\.git-credentials|\.netrc|_netrc|\.pypirc|\.pgpass|\.my\.cnf)$|(^|[\\/])\.config[\\/](gh|hub|glab-cli)[\\/](hosts\.ya?ml|config\.ya?ml)$|(^|[\\/])(gh|GitHub CLI)[\\/]hosts\.ya?ml$|(^|[\\/])\.aws[\\/](credentials|sso[\\/]cache[\\/][^\\/]+)$|(^|[\\/])(\.config[\\/]gcloud|gcloud)[\\/](credentials\.db|access_tokens\.db|application_default_credentials\.json|legacy_credentials([\\/].*)?)$|(^|[\\/])\.docker[\\/]config\.json$|(^|[\\/])\.kube[\\/]config$|(^|[\\/])\.azure[\\/](msal_token_cache\.(json|bin)|accessTokens\.json|service_principal_entries\.json)$|(^|[\\/])\.ssh[\\/](id_[\w-]+(?<!\.pub)|[\w.-]+\.pem|[\w.-]+\.key)$|(^|[\\/])(Login Data|Login Data For Account|Cookies|Web Data|Local State)(-journal)?$|(^|[\\/])(logins\.json|key[34]\.db|cookies\.sqlite|signons\.sqlite)$|(^|[\\/])\.claude[\\/]\.credentials\.json$|(^|[\\/])\.codex[\\/]auth\.json$|(^|[\\/])\.wrangler[\\/]config[\\/][\w.-]+\.toml$|(^|[\\/])(com\.vercel\.cli|\.vercel)[\\/]auth\.json$|(^|[\\/])\.?netlify[\\/]([Cc]onfig[\\/])?config\.json$|(^|[\\/])\.config[\\/]configstore[\\/]firebase-tools\.json$|(^|[\\/])\.fly[\\/]config\.yml$|(^|[\\/])\.railway[\\/]config\.json$|(^|[\\/])\.supabase[\\/]access-token$|(^|[\\/])\.terraform\.d[\\/]credentials\.tfrc\.json$|(^|[\\/])\.gem[\\/]credentials$|(^|[\\/])\.cargo[\\/]credentials(\.toml)?$|(^|[\\/])Microsoft[\\/](Credentials|Protect|Vault)([\\/].*)?$|(^|[\\/])\.password-store([\\/].*)?$|\.(kdbx|kdb|1pif|agilekeychain|opvault)$/i
// .npmrc counts only when it holds a token (a project's own .npmrc usually only names a registry).
const NPMRC = /(^|[\\/])\.(npmrc|yarnrc(\.yml)?)$/i
const NPM_TOKEN = /_authToken|_auth\s*=|_password\s*=|npmAuthToken|npmAuthIdent/i

/** Why reading or writing this file is a sign-in of his (a saved password, token or key), or null. */
export function credentialFileWhy(file: string, ctx: OwnerStepContext = {}): string | null {
  const f = String(file ?? '').trim().replace(/^['"]|['"]$/g, '')
  if (!f) return null
  if (CREDENTIAL_FILE.test(f)) return 'it reads or changes a file that holds your saved sign-ins, tokens or passwords, which stay yours'
  if (NPMRC.test(f)) {
    const text = readScript(f, ctx)
    if (text === undefined ? /^(~|\$HOME|%USERPROFILE%)/i.test(f) || (!!ctx.home && f.replace(/\\/g, '/').toLowerCase().startsWith(`${ctx.home.replace(/\\/g, '/').toLowerCase()}/.`)) : NPM_TOKEN.test(text))
      return 'it reads or changes a file that holds a package registry sign-in token, which stays yours'
  }
  return null
}

// Words of a shell line that name such a file (cat ~/.git-credentials, cp "…/Login Data" x, Get-Content $HOME\.netrc).
function credentialWordsWhy(argv: string[], ctx: OwnerStepContext): string | null {
  for (const w of argv.slice(1)) {
    const why = credentialFileWhy(w.replace(/^-{1,2}[\w-]+=/, ''), ctx)
    if (why) return why
  }
  return null
}

// ---- Deleting his own data for good (S2) ----

// The Mongo calls end in "(", so they sit outside the closing \b (the seventh review's M6: `dropDatabase()` and
// `deleteMany({})` never matched while they were inside it). A table name is \w+: with a single \w before the closing
// \b, "DELETE FROM orders" and "TRUNCATE orders" never matched either (found while fixing M6).
const SQL_DESTROYS = /\b(drop\s+(table|database|schema|view|index|collection|keyspace)|truncate(\s+table)?\s+\w+|delete\s+from\s+\w+|alter\s+table\s+\S+\s+drop\b|flushall|flushdb)\b|\bdropdatabase\s*\(|\.drop\s*\(|\bdeletemany\s*\(|\.remove\s*\(/i
// A database host written as a variable ($DATABASE_URL, ${PGHOST}, %DB%, $env:DB): its place can't be read, so it
// counts as another computer (M6).
const HOST_VARIABLE = /\$\{?\w+\}?|%\w+%|\$env:\w+/i
const LOCAL_DB = /\b(localhost|127\.0\.0\.1|::1|0\.0\.0\.0)\b|--local\b|:memory:/i
const THROWAWAY_NAME = /(^|[^a-z])(temp|tmp|test|tests|testing|scratch|dummy|sample|mock|fixtures?|sandbox|dev|local|cache|caches|\.cache|build|dist|out|node_modules|coverage|\.next|\.nuxt|\.turbo|\.parcel-cache|target|logs?|screenshots?|shots|\.evani|\.tmp|__pycache__|\.pytest_cache|\.venv|venv|obj|bin|artifacts|playwright-report|test-results|storybook-static)([^a-z]|$)/i

const OUTSIDE_THROWAWAY = /^(node_modules|\.cache|__pycache__|\.pytest_cache|\.next|\.nuxt|\.turbo|\.parcel-cache|coverage|playwright-report|test-results|\.tmp|tmp|temp|dist|build)$/i

// A cloud command that deletes something that holds data or is the live thing: a database, a bucket, a project, an
// account, an app or a server. The program, then what it does.
function cloudDeleteWhy(argv: string[], ctx: OwnerStepContext): string | null {
  const name = programOf(argv[0] ?? '')
  const args = argv.slice(1)
  const pos = args.filter((w) => !w.startsWith('-'))
  const [a, b, c] = [(pos[0] ?? '').toLowerCase(), (pos[1] ?? '').toLowerCase(), (pos[2] ?? '').toLowerCase()]
  const line = argv.join(' ')
  if (name === 'wrangler') {
    if (a === 'd1' && b === 'execute') {
      if (!args.some((w) => /^--remote$/.test(w)) || args.some((w) => /^--local$/.test(w))) return null
      const sql = args.find((w, i) => /^--command$/.test(args[i - 1] ?? '')) ?? (/--command[= ](.+)$/.exec(line)?.[1] ?? '')
      const file = args.find((w, i) => /^--file$/.test(args[i - 1] ?? '')) ?? /--file=(\S+)/.exec(line)?.[1]
      if (sql && SQL_DESTROYS.test(sql)) return 'it deletes data in a live (remote) database'
      if (file) {
        const text = readScript(file, ctx)
        if (text === undefined || SQL_DESTROYS.test(text)) return 'it runs a SQL file on a live (remote) database that deletes data (or can’t be read)'
      }
      return null
    }
    if (/^(d1|kv|kv:namespace|r2|queues|vectorize|hyperdrive|pages|secret|versions)$/.test(a) && /^(delete|remove|rm|bucket|namespace|project|key)$/.test(b) && (/^(delete|remove|rm)$/.test(b) || /^(delete|remove|rm)$/.test(c))) {
      if (args.some((w) => /^--local$/.test(w))) return null
      return 'it deletes a live Cloudflare database, store, bucket, project or its contents'
    }
    if (a === 'delete') return 'it deletes a live Cloudflare Worker'
    return null
  }
  if (name === 'aws') {
    if (a === 's3' && (b === 'rb' || (b === 'rm' && args.some((w) => /^--recursive$/.test(w))))) return 'it removes an S3 bucket or everything in it'
    if (/^(delete-|terminate-|remove-|purge-|close-account|deregister-)/.test(b) && /^(s3api|dynamodb|rds|ec2|organizations|iam|cloudformation|lambda|route53|backup|secretsmanager|efs|elasticache|redshift|docdb|neptune|opensearch|es|glacier|kinesis|sqs|sns|ecr|eks|ecs|lightsail|amplify|apigateway|cognito-idp|kms|logs|athena|glue|timestream-write|memorydb|keyspaces|qldb|fsx)$/.test(a)) return `it deletes AWS ${a} resources (${b})`
    return null
  }
  if (name === 'gsutil' && (/^(rb)$/.test(a) || (/^(rm)$/.test(a) && args.some((w) => /^-(r|R|a)$/.test(w))))) return 'it removes a Google Cloud bucket or everything in it'
  if (name === 'gcloud' && pos.includes('delete') && /^(projects|sql|storage|compute|firestore|spanner|bigtable|redis|filestore|functions|run|app|container|alloydb|datastore|pubsub|secrets|kms|dns|iam|services|artifacts|source)$/.test(a === 'alpha' || a === 'beta' ? b : a)) return 'it deletes a Google Cloud project, database or service'
  if (name === 'gcloud' && a === 'storage' && (b === 'rm' && args.some((w) => /^(-r|--recursive)$/.test(w)))) return 'it removes everything in a Google Cloud bucket'
  if (name === 'az' && pos.includes('delete') && !/^(--help)$/.test(c)) return 'it deletes Azure resources'
  if (name === 'doctl' && pos.some((w) => /^(delete|rm|d)$/.test(w))) return 'it deletes DigitalOcean resources'
  if ((name === 'vercel' || name === 'vc') && (/^(remove|rm)$/.test(a) || (/^(project|projects|domains?|teams?)$/.test(a) && /^(rm|remove|delete)$/.test(b)))) return 'it deletes a Vercel project, deployment or domain'
  if (name === 'netlify' && /^(sites:delete|sites:remove|env:unset|blobs:delete)$/.test(a)) return 'it deletes a Netlify site or its data'
  if ((name === 'fly' || name === 'flyctl') && (/^(destroy)$/.test(a) || (/^(apps|app|volumes?|postgres|pg|mpg|redis|machine|machines|m|ext|certs|secrets)$/.test(a) && /^(destroy|delete|remove|rm|unset)$/.test(b)))) return 'it deletes a Fly app, volume or database'
  if (name === 'heroku' && /^(apps:destroy|destroy|pg:reset|addons:destroy|addons:remove|pg:killall|redis:destroy)$/.test(a)) return 'it deletes a Heroku app or database'
  if (name === 'railway' && /^(delete|down)$/.test(a)) return 'it deletes a Railway project or deployment'
  if (name === 'supabase' && ((a === 'db' && b === 'reset' && args.some((w) => /^(--linked|--db-url)/.test(w))) || (/^(projects|orgs|branches|functions|storage|secrets)$/.test(a) && /^(delete|remove|rm|unset)$/.test(b)))) return 'it deletes a live Supabase database, project or its data'
  if (name === 'prisma' && ((a === 'migrate' && b === 'reset') || (a === 'db' && b === 'push' && args.some((w) => /^(--force-reset|--accept-data-loss)$/.test(w))))) return 'it erases the database Prisma points at, which may be the live one'
  if (name === 'turso' && ((a === 'db' && /^(destroy|delete)$/.test(b)) || (a === 'db' && b === 'shell' && SQL_DESTROYS.test(line)))) return 'it deletes a live Turso database or its data'
  if (name === 'pscale' && /^(database|branch|db)$/.test(a) && /^(delete|rm)$/.test(b)) return 'it deletes a PlanetScale database'
  if (name === 'neonctl' && /^(projects|branches|databases)$/.test(a) && /^(delete|rm)$/.test(b)) return 'it deletes a Neon project or database'
  if (name === 'firebase' && /^(firestore:delete|database:remove|database:set|hosting:disable|auth:import|functions:delete|apps:delete|storage:delete|projects:delete)$/.test(a)) return 'it deletes live Firebase data or services'
  if ((name === 'rclone') && /^(purge|delete|rmdir|rmdirs|deletefile|cleanup)$/.test(a) && pos.slice(1).some((w) => /^[\w.-]+:/.test(w) && !/^[A-Za-z]:/.test(w))) return 'it deletes files in cloud storage'
  if ((name === 'kubectl' || name === 'oc') && a === 'delete' && !/--dry-run/.test(line)) return 'it deletes resources in a live cluster'
  if (name === 'helm' && /^(uninstall|delete|del)$/.test(a)) return 'it removes a live cluster app'
  if (name === 'terraform' || name === 'tofu') {
    if (a === 'destroy' || (a === 'apply' && args.some((w) => /^-destroy$/.test(w)))) return 'it destroys live cloud resources'
    if (a === 'state' && b === 'rm') return 'it forgets live cloud resources'
  }
  if (name === 'pulumi' && /^(destroy|down)$/.test(a)) return 'it destroys live cloud resources'
  if ((name === 'gh' || name === 'glab') && /^(repo|release|secret|variable|gist)$/.test(a) && /^(delete|remove|rm)$/.test(b)) return 'it deletes a repository, release or secret'
  if (name === 'stripe' && pos.includes('delete')) return 'it deletes live Stripe data'
  // A database client running SQL that deletes, against anything but this PC.
  if (/^(psql|mysql|mariadb|sqlcmd|mongosh|mongo|redis-cli|cqlsh|clickhouse-client|cockroach|sqlplus|bq)$/.test(name)) {
    const redisDel = name === 'redis-cli' && /(^|\s)(del|unlink)\s+\S/i.test(line)
    if (!SQL_DESTROYS.test(line) && !redisDel) return null
    const host = valueAfterArg(args, /^(-h|--host|-H|-S|--server)$/) ?? (/(postgres(ql)?|mysql|mongodb(\+srv)?|rediss?):\/\/[^\s'"]+/i.exec(line)?.[0] ?? '')
    // No host written out, but a variable on the line (psql "$DATABASE_URL" -c …), or a variable as the host: unknown,
    // so not this PC (M6).
    const hostUnread = (!host && HOST_VARIABLE.test(line)) || (!!host && HOST_VARIABLE.test(host))
    if (!hostUnread && ((!host && name !== 'bq' && name !== 'mongosh' && name !== 'mongo') || LOCAL_DB.test(host))) return null
    return 'it deletes data in a database on another computer (a live one, maybe)'
  }
  // A local database file outside the project and the work folders (sqlite3 ~/Documents/x.db "DELETE …"): his data (M6).
  if (/^(sqlite3|sqlite|duckdb)$/.test(name) && SQL_DESTROYS.test(line)) {
    const file = args.find((w) => !w.startsWith('-'))
    if (!file || /^:memory:$/i.test(file)) return null
    const where = resolvePath(file, ctx)
    const roots = rootsOf(ctx)
    if (where && (roots.some((r) => where.startsWith(`${r}/`)) || /^\/(var\/)?tmp\/./.test(where))) return null
    return 'it deletes data in a database file outside this project and Evani.App’s work folders'
  }
  return null
}

// Whole installs, restore points, backups, disks and container volumes (the seventh review's M6): each is gone for good.
function systemDeleteWhy(argv: string[]): string | null {
  const name = programOf(argv[0] ?? '')
  const low = argv.slice(1).map((w) => w.toLowerCase())
  const pos = low.filter((w) => !w.startsWith('-'))
  if (name === 'wsl' && low.some((w) => w === '--unregister')) return 'it deletes a whole Linux (WSL) install and its files for good'
  if (name === 'vssadmin' && low[0] === 'delete' && /^shadows/.test(low[1] ?? '')) return 'it deletes your restore points (shadow copies)'
  if (name === 'wmic' && low.includes('shadowcopy') && low.includes('delete')) return 'it deletes your restore points (shadow copies)'
  if (name === 'wbadmin' && low[0] === 'delete') return 'it deletes Windows backups'
  if (/^(format-volume|remove-partition|clear-disk|diskpart)$/.test(name)) return 'it formats or wipes a disk or partition'
  if (name === 'format' && low.some((w) => /^[a-z]:$/.test(w))) return 'it formats a drive'
  if (name === 'cipher' && low.some((w) => /^\/w(:|$)/.test(w))) return 'it wipes a drive’s free space for good'
  if (name === 'docker' || name === 'podman' || name === 'docker-compose' || name === 'podman-compose') {
    const sub = name.endsWith('-compose') ? ['compose', ...pos] : pos
    if (sub[0] === 'volume' && /^(rm|remove|prune)$/.test(sub[1] ?? '')) return 'it deletes container volumes and the data in them'
    if (sub[0] === 'system' && sub[1] === 'prune' && low.includes('--volumes')) return 'it deletes container volumes and the data in them'
    if (sub[0] === 'compose' && sub[1] === 'down' && low.some((w) => w === '-v' || w === '--volumes')) return 'it deletes container volumes and the data in them'
  }
  return null
}

const valueAfterArg = (args: string[], re: RegExp): string | undefined => {
  for (let i = 0; i < args.length; i++) {
    if (re.test(args[i])) return args[i + 1]
    const m = /^(--host|--server)=(.+)$/.exec(args[i])
    if (m && re.test(m[1])) return m[2]
  }
  return undefined
}

// A DELETE (or a writing call) to a cloud service's API that removes data: an account, a zone, a database, a bucket.
const CLOUD_API = /https?:\/\/(api\.cloudflare\.com|api\.vercel\.com|api\.netlify\.com|api\.supabase\.com|[a-z0-9]+\.supabase\.co\/rest|api\.digitalocean\.com|api\.heroku\.com|api\.fly\.io|api\.machines\.dev|api\.hetzner\.cloud|api\.linode\.com|api\.vultr\.com|api\.render\.com|backboard\.railway\.app|api\.planetscale\.com|console\.neon\.tech\/api|api\.turso\.tech|firestore\.googleapis\.com|storage\.googleapis\.com|[a-z0-9.-]+\.amazonaws\.com|[a-z0-9.-]+\.r2\.cloudflarestorage\.com|management\.azure\.com|[a-z0-9-]+\.blob\.core\.windows\.net|api\.stripe\.com|api\.github\.com)\b/i
const DELETE_METHOD = /(-X\s*|--request[ =]|-Method\s+|\bmethod\s*[:=]\s*['"`]?)DELETE\b|\bInvoke-RestMethod\b[^\n]*-Method\s+Delete\b|\.(delete|del)\s*\(\s*['"`]https?:/i

// Paths, for a recursive delete: inside the project, its worktrees, Evani.App's work folder or the temp folder, or
// plainly throwaway (build output, caches, temp): everyday. Anything else, his home and drives above all: his.
// The Bash tool's own drive form (/c/VibeArea/..., and WSL's /mnt/c/...) is the same folder as C:/VibeArea/... (S1).
const driveForm = (p: string) => p.replace(/^\/(?:mnt\/)?([a-zA-Z])(?=\/|$)/, (_m, d: string) => `${d}:`)
const normPath = (p: string) => driveForm(p.replace(/\\/g, '/')).replace(/\/+$/, '').toLowerCase()
// The long form of a path (8.3 short names such as EXAMPL~1 resolved), when the guard was given a way to read it.
function longForm(p: string, ctx: OwnerStepContext): string {
  if (!ctx.longPath) return p
  try {
    return ctx.longPath(p) || p
  } catch {
    return p
  }
}
// The environment folders a path may start with ($LOCALAPPDATA, ${TEMP}, %APPDATA%, $env:TMP), when known (S1).
function withEnv(s: string, ctx: OwnerStepContext): string {
  const env = ctx.env
  if (!env) return s
  const value = (name: string): string | undefined => {
    const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase())
    const v = key ? env[key] : undefined
    return v && v.trim() ? v : undefined
  }
  return s.replace(/^\$\{(\w+)\}|^\$env:(\w+)|^\$(\w+)|^%(\w+)%/i, (m, a?: string, b?: string, c?: string, d?: string) => value(a ?? b ?? c ?? d ?? '') ?? m)
}
function resolvePath(p: string, ctx: OwnerStepContext): string | null {
  let s = p.trim().replace(/^['"]|['"]$/g, '')
  if (!s) return null
  const home = ctx.home
  s = s.replace(/^~(?=$|[\\/])/, home ?? '~').replace(/^\$HOME\b|^\$\{HOME\}|^%USERPROFILE%|^\$env:USERPROFILE\b/i, home ?? '~')
  s = withEnv(s, ctx)
  if (/^~/.test(s) || /[$%]/.test(s)) return null // a variable or home that can't be resolved
  s = driveForm(s.replace(/\\/g, '/'))
  if (/^([A-Za-z]:[\\/]|[\\/])/.test(s)) return normPath(longForm(s, ctx))
  const base = ctx.cwd || ctx.projectPath
  if (!base) return null
  const parts = `${normPath(longForm(base, ctx))}/${s}`.split('/')
  const out: string[] = []
  for (const part of parts) {
    if (part === '..') out.pop()
    else if (part !== '.' && part !== '') out.push(part)
  }
  return normPath(longForm((/^[a-z]:$/.test(out[0] ?? '') ? '' : '/') + out.join('/'), ctx))
}
const rootsOf = (ctx: OwnerStepContext): string[] => {
  const raw = [ctx.projectPath, ctx.cwd, ...(ctx.workRoots ?? [])].filter((r): r is string => !!r && !!r.trim())
  return [...new Set(raw.flatMap((r) => [normPath(r), normPath(longForm(r, ctx))]))]
}
function deletePathWhy(raw: string, ctx: OwnerStepContext): string | null {
  const p = raw.trim()
  if (!p || /^-/.test(p)) return null
  const resolved = resolvePath(p, ctx)
  const roots = rootsOf(ctx)
  if (resolved) {
    if (roots.some((r) => resolved === r)) return 'it deletes a whole project or work folder'
    if (roots.some((r) => resolved.startsWith(`${r}/`))) return null
    // The system's temp folder in the Bash tool's own form (/tmp is the user's temp folder there).
    if (/^\/(var\/)?tmp\/./.test(resolved)) return null
    // Outside every work folder: only a folder that is plainly generated (its own last name says so) is everyday.
    if (OUTSIDE_THROWAWAY.test(resolved.split('/').pop() ?? '')) return null
    if (/^([a-z]:)?\/?$/.test(resolved) || /^[a-z]:\/?$/.test(resolved)) return 'it deletes a whole drive'
    return 'it deletes a folder outside this project and Evani.App’s work folders for good'
  }
  // A path it can't resolve (a variable, ~): throwaway words make it everyday; anything else waits.
  if (/(^|[\\/])(\$\{?(tmp|temp|tmpdir|runner_temp|tmp_dir)\}?|%(tmp|temp)%|\$env:(tmp|temp))([\\/]|$)/i.test(p) || THROWAWAY_NAME.test(p)) return null
  return 'it deletes a folder whose place Evani.App can’t tell, so it could be your own files'
}

// Recursive deletes: rm -r, Remove-Item -Recurse (and its aliases), rd /s, rmdir /s, del /s, rimraf, shred, find -delete.
function recursiveDeleteWhy(argv: string[], ctx: OwnerStepContext, shell: 'Bash' | 'PowerShell'): string | null {
  const name = programOf(argv[0] ?? '')
  const args = argv.slice(1)
  const cmdSwitch = (w: string) => /^\/[a-z]$/i.test(w) && /^(rd|rmdir|del|erase)$/.test(name)
  const flags = args.filter((w) => w.startsWith('-') || cmdSwitch(w))
  const paths: string[] = []
  for (let i = 0; i < args.length; i++) {
    const w = args[i]
    if (/^-(path|literalpath|lp)$/i.test(w)) {
      if (args[i + 1]) paths.push(args[++i])
      continue
    }
    if (/^-(include|exclude|filter)$/i.test(w)) {
      i++
      continue
    }
    if (w.startsWith('-') || cmdSwitch(w) || /^\d+$/.test(w)) continue
    paths.push(w)
  }
  let recursive = false
  if (name === 'rm' && shell === 'Bash') recursive = flags.some((f) => /^-[a-zA-Z]*[rR]/.test(f) || f === '--recursive')
  else if (/^(remove-item|ri|rm|rmdir|del|erase|rd)$/.test(name) && shell === 'PowerShell') recursive = flags.some((f) => /^-r(e(c(u(r(s(e)?)?)?)?)?)?$/i.test(f))
  else if (/^(rd|rmdir)$/.test(name)) recursive = flags.some((f) => /^\/s$/i.test(f)) || flags.some((f) => /^-[a-zA-Z]*[rR]/.test(f))
  else if (/^(del|erase)$/.test(name)) recursive = flags.some((f) => /^\/s$/i.test(f))
  else if (/^(rimraf|del-cli|trash-empty|shred|srm|wipe)$/.test(name)) recursive = true
  else if (name === 'find' && args.includes('-delete')) {
    const where = args.find((w) => !w.startsWith('-')) ?? '.'
    return deletePathWhy(where, ctx)
  }
  if (!recursive) {
    // A wildcard delete (rm dir/*, Remove-Item dir\* -Force, del /q dir\*): every file in a folder of his (S4).
    if (!/^(rm|unlink|remove-item|ri|del|erase|rd|rmdir)$/.test(name)) return null
    for (const t of paths) {
      if (!/[*?]/.test(t)) continue
      // The folder above the first part with a wildcard in it (dir/* -> dir, dir/*/x -> dir, *.log -> .).
      const parts = t.replace(/\\/g, '/').split('/')
      const at = parts.findIndex((s) => /[*?]/.test(s))
      const dir = parts.slice(0, at).join('/') || (t.startsWith('/') ? '/' : '.')
      const why = wildcardDirWhy(dir, ctx)
      if (why) return why
    }
    return null
  }
  for (const t of paths) {
    const why = deletePathWhy(t, ctx)
    if (why) return why
  }
  return null
}

// A wildcard delete's folder: inside the project or a work folder (the folder itself too: rm *.log), or plainly
// generated, is everyday; anything else is his.
function wildcardDirWhy(dir: string, ctx: OwnerStepContext): string | null {
  const resolved = resolvePath(dir, ctx)
  if (!resolved) {
    if (/(^|[\\/])(\$\{?(tmp|temp|tmpdir|runner_temp|tmp_dir)\}?|%(tmp|temp)%|\$env:(tmp|temp))([\\/]|$)/i.test(dir) || THROWAWAY_NAME.test(dir)) return null
    return 'it deletes every matching file in a folder whose place Evani.App can’t tell, so it could be your own files'
  }
  const roots = rootsOf(ctx)
  if (roots.some((r) => resolved === r || resolved.startsWith(`${r}/`))) return null
  if (resolved.split('/').some((part) => OUTSIDE_THROWAWAY.test(part))) return null
  return 'it deletes every matching file in a folder outside this project and Evani.App’s work folders, for good'
}

// Other ways to delete a folder's files (S4): a mirror copy onto it, git clean or reset run on another folder, emptying
// the Recycle Bin.
function otherDeleteWhy(argv: string[], ctx: OwnerStepContext): string | null {
  const name = programOf(argv[0] ?? '')
  const args = argv.slice(1)
  if (name === 'clear-recyclebin') return 'it empties the Recycle Bin, so what is in it is gone for good'
  if (name === 'robocopy' && args.some((w) => /^\/(mir|purge)$/i.test(w))) {
    const pos = args.filter((w) => !/^\//.test(w))
    const dest = pos[1]
    if (!dest) return 'it mirrors a folder with robocopy, which deletes files in the folder it copies to'
    return deletePathWhy(dest, ctx)?.replace(/^it deletes /, 'it mirrors onto (and so deletes files in) ') ?? null
  }
  if ((name === 'rsync' || name === 'rclone') && args.some((w) => /^--(delete|delete-before|delete-after|delete-during|delete-excluded)$/.test(w) || (name === 'rclone' && /^sync$/.test(w)))) {
    const pos = args.filter((w) => !w.startsWith('-'))
    const dest = pos[pos.length - 1]
    if (dest && !/^[\w.-]+:/.test(dest)) return deletePathWhy(dest, ctx)?.replace(/^it deletes /, 'it syncs onto (and so deletes files in) ') ?? null
  }
  if (name === 'git') {
    // The folder git works on: -C, --git-dir, --work-tree (git's own global flags, before the subcommand).
    let dir: string | undefined
    let i = 0
    for (; i < args.length && args[i].startsWith('-'); i++) {
      const eq = /^--(git-dir|work-tree)=(.+)$/.exec(args[i])
      if (eq) dir = eq[2].replace(/[\\/]\.git[\\/]?$/, '')
      else if (/^(-C|--git-dir|--work-tree)$/.test(args[i])) {
        dir = (args[i + 1] ?? '').replace(/[\\/]\.git[\\/]?$/, '')
        i++
      } else if (/^-c$/.test(args[i])) i++
    }
    if (!dir) return null
    const sub = (args[i] ?? '').toLowerCase()
    const rest = args.slice(i + 1)
    const destroys =
      (sub === 'clean' && rest.some((w) => /^-[a-z]*f/i.test(w) || w === '--force')) ||
      (sub === 'reset' && rest.includes('--hard')) ||
      ((sub === 'checkout' || sub === 'restore') && (rest.includes('--') || rest.includes('.') || rest.some((w) => /^(-f|--force|--worktree|-W)$/.test(w)))) ||
      (sub === 'stash' && /^(clear|drop)$/.test(rest[0] ?? ''))
    if (!destroys) return null
    const where = resolvePath(dir, ctx)
    const roots = rootsOf(ctx)
    if (where && roots.some((r) => where === r || where.startsWith(`${r}/`))) return null
    return `it runs git ${sub} on another folder, which throws away work there for good`
  }
  return null
}

// Code that deletes (fs.rmSync, rimraf, shutil.rmtree, os.remove, [IO.Directory]::Delete ...), read for its literal
// paths: one outside the project and the work folders is his (S4). A path in a variable can't be read and is let be.
const CODE_DELETE =
  /(?:\b(?:rmSync|rmdirSync|unlinkSync|rmtree|removedirs|rimraf(?:\.sync)?|remove|unlink|rmdir|rm|rmtree|emptyDirSync|emptyDir|removeSync|deleteSync|del|trash)|\[(?:System\.)?IO\.(?:Directory|File)\]::Delete|\bDirectory\.Delete|\bFile\.Delete|\bRemove-Item)\s*\(?\s*(?:r|f|rf|Path\s*\()?\s*(['"`])((?:[A-Za-z]:|[\\/]{1,2}|~|\$HOME|%USERPROFILE%|\$env:)[^'"`\n]*)\1/gi

/** Why a piece of code deletes files outside the project and the work folders, or null. */
export function codeDeleteWhy(text: string, ctx: OwnerStepContext): string | null {
  const t = String(text ?? '').slice(0, 256 * 1024)
  for (const m of t.matchAll(CODE_DELETE)) {
    const p = (m[2] ?? '').replace(/\\\\/g, '\\')
    if (!p) continue
    const why = deletePathWhy(p, ctx)
    if (why) return why
  }
  return null
}

// ---- Git hooks and the programs git's config runs (the sixth review's S2) ----

// The hooks each everyday git command runs.
const GIT_SUB_HOOKS: Readonly<Record<string, readonly string[]>> = {
  commit: ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'post-rewrite', 'reference-transaction'],
  merge: ['pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-merge', 'reference-transaction'],
  pull: ['pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-merge', 'post-rewrite', 'post-checkout', 'reference-transaction'],
  rebase: ['pre-rebase', 'post-rewrite', 'post-checkout', 'prepare-commit-msg', 'commit-msg', 'reference-transaction'],
  checkout: ['post-checkout', 'reference-transaction'],
  switch: ['post-checkout', 'reference-transaction'],
  worktree: ['post-checkout', 'reference-transaction'],
  clone: ['post-checkout'],
  am: ['applypatch-msg', 'pre-applypatch', 'post-applypatch', 'post-rewrite', 'reference-transaction'],
  'cherry-pick': ['prepare-commit-msg', 'commit-msg', 'post-commit', 'reference-transaction'],
  revert: ['prepare-commit-msg', 'commit-msg', 'post-commit', 'reference-transaction'],
  reset: ['reference-transaction', 'post-index-change'],
  stash: ['reference-transaction', 'post-index-change'],
  branch: ['reference-transaction'],
  tag: ['reference-transaction'],
  'update-ref': ['reference-transaction'],
  fetch: ['reference-transaction'],
  gc: ['pre-auto-gc'],
  add: ['post-index-change'],
  restore: ['post-index-change'],
  rm: ['post-index-change'],
  mv: ['post-index-change']
}
const CODE_SHEBANG = /^#!.*\b(node|nodejs|bun|deno|python3?|ruby|perl|php)\b/

// Why a hook's or a configured program's text acts outside (sends, signs in, deletes, or the default-deny's routes).
function gitRunTextWhy(text: string, ctx: OwnerStepContext, depth: number): Omit<OwnerStep, 'detail'> | null {
  if (CODE_SHEBANG.test(text)) return codeOwnerWhy(text, ctx) ?? codeOutwardWhy(text, true)
  const named = shellOwnerStep(text, ctx, 'Bash', depth + 1)
  if (named) return named
  return shellOutwardWhy(text, ctx, 'Bash', depth + 1) ?? codeOutwardWhy(text, true)
}

/**
 * Why an everyday git command (commit, status, checkout, merge, fetch ...) would run something that acts outside in his
 * name: a hook it runs (the folder's hooks path, .git/hooks, .husky), or a program the repository's config makes it run
 * (core.fsmonitor on git status, core.sshCommand on a fetch, a filter, an external diff, a pager, a signer, an editor).
 * Read as the pre-push hooks are read; only what can be read is judged.
 */
export function gitRunsWhy(argv: string[], ctx: OwnerStepContext, depth = 0): Omit<OwnerStep, 'detail'> | null {
  if (programOf(argv[0] ?? '') !== 'git' || depth > 2 || !ctx.readFile) return null
  const args = argv.slice(1)
  const { sub } = gitParts(args)
  const dir = gitDirOf(args, ctx)
  for (const h of gitHookTexts(dir, ctx, GIT_SUB_HOOKS[sub] ?? [])) {
    const why = gitRunTextWhy(h.text, ctx, depth)
    if (why) return { kind: why.kind === 'hold' ? 'outside' : why.kind, why: `it runs git ${sub}, whose ${clip(h.file.split(/[\\/]/).pop() ?? 'hook', 40)} hook ${why.why.replace(/^it /, '')}` }
  }
  for (const s of gitConfigSettings(gitConfigText(dir, ctx))) {
    if (!gitSettingRunsCode(s.key, s.value) || /^(include|includeif)\./.test(s.key) || /^core\.hookspath$/.test(s.key)) continue
    if (/^alias\./.test(s.key) && s.key !== `alias.${sub}`) continue
    const command = s.value.replace(/^!/, '').replace(/^(['"])(.*)\1$/, '$2')
    if (!command.trim()) continue
    const why = gitRunTextWhy(command, ctx, depth)
    if (why) return { kind: why.kind === 'hold' ? 'outside' : why.kind, why: `it runs git ${sub || ''}, whose repository setting ${clip(s.key, 40)} runs a program that ${why.why.replace(/^it /, '')}`.replace(/\s+,/, ',') }
  }
  return null
}

// ---- One step ----

function shellOwnerStep(command: string, ctx: OwnerStepContext, shell: 'Bash' | 'PowerShell', depth = 0): OwnerStep | null {
  const line = String(command ?? '')
  if (!line.trim() || depth > 3) return null
  const detail = clip(line.replace(/\s+/g, ' '))
  const cmds = commandsOf(line)
  for (const argv of cmds) {
    const send = sendByCommand(argv)
    if (send) return { kind: 'send', why: send, detail }
    const signin = signInWhy(argv) ?? credentialWordsWhy(argv, ctx)
    if (signin) return { kind: 'signin', why: signin, detail }
    const del = cloudDeleteWhy(argv, ctx) ?? recursiveDeleteWhy(argv, ctx, shell) ?? otherDeleteWhy(argv, ctx) ?? systemDeleteWhy(argv)
    if (del) return { kind: 'delete', why: del, detail }
    // An everyday git command whose hooks or configured programs act outside (S2).
    const git = gitRunsWhy(argv, ctx, depth)
    if (git) return { ...git, detail }
  }
  // Windows' or a browser's password store read from the line (PasswordVault, CredRead, DPAPI), the sixth review's S1.
  if (CRED_API.test(line)) return { kind: 'signin', why: 'it reads saved passwords from Windows’ or a browser’s password store, which stay yours', detail }
  // Code on the line that deletes a folder or file of his by its path ([IO.Directory]::Delete in PowerShell, node -e,
  // python -c), S4.
  {
    const del = codeDeleteWhy(line, ctx)
    if (del) return { kind: 'delete', why: del, detail }
  }
  // A mail, chat or post API, or a cloud API's DELETE, anywhere on the line.
  const urls = [...line.matchAll(URL_IN)].map((m) => m[0])
  if (urls.some((u) => SEND_API.test(u)) && (WRITE_METHOD.test(` ${line}`) || /\bsend\b|webhook/i.test(line))) return { kind: 'send', why: 'it sends mail or messages, or posts, through a service’s API', detail }
  if (urls.some((u) => CLOUD_API.test(u)) && DELETE_METHOD.test(line)) return { kind: 'delete', why: 'it deletes data through a cloud service’s API', detail }
  // Inline code and scripts: their text.
  const texts: string[] = []
  if (cmds.some((a) => /^(node|nodejs|bun|deno|python|python3|py|ruby|perl|php|pwsh|powershell)$/.test(programOf(a[0] ?? '')))) texts.push(line)
  for (const argv of cmds) for (const f of scriptsOf(argv)) {
    const t = readScript(f, ctx)
    if (t) {
      if (/\.(sh|bash|zsh|ps1|psm1|bat|cmd)$/i.test(f)) {
        const inner = shellOwnerStep(t, ctx, /\.(ps1|psm1)$/i.test(f) ? 'PowerShell' : 'Bash', depth + 1)
        if (inner) return { ...inner, why: `the script ${clip(f.split(/[\\/]/).pop() ?? f, 60)}: ${inner.why}`, detail }
      } else texts.push(t)
    }
  }
  for (const t of texts) {
    const why = codeOwnerWhy(t, ctx)
    if (why) return { ...why, detail }
  }
  // Package scripts, make targets, scheduled tasks.
  for (const argv of cmds) {
    const inner = innerLinesOf(argv, ctx)
    if (!inner) continue
    if (inner.unreadable && /(^|[^a-z])(mail|email|send|notify|announce|tweet|post|slack|discord|drop|wipe|purge|destroy|nuke|reset-db|db:reset|delete|login)([^a-z]|$)/i.test(argv.slice(1).join(' ')))
      return { kind: 'send', why: `it runs ${inner.via}, whose words are about sending, signing in or deleting, and it can’t be read (${inner.unreadable})`, detail }
    for (const l of inner.lines) {
      const s = shellOwnerStep(l, ctx, 'Bash', depth + 1)
      if (s) return { ...s, why: `${inner.via}: ${s.why}`, detail }
    }
  }
  return null
}

/** Why a piece of code sends mail or messages for him, deletes data through a cloud API or his files by path, or null. */
export function codeOwnerWhy(text: string, ctx: OwnerStepContext = {}): Omit<OwnerStep, 'detail'> | null {
  const t = String(text ?? '').slice(0, 256 * 1024)
  if (!t.trim()) return null
  const urls = [...t.matchAll(URL_IN)].map((m) => m[0])
  if (SEND_CODE.test(t)) return { kind: 'send', why: 'it sends mail or messages, or posts, from code' }
  if (CRED_API.test(t)) return { kind: 'signin', why: 'it reads saved passwords from Windows’ or a browser’s password store, which stay yours' }
  if (urls.some((u) => SEND_API.test(u)) && (WRITE_METHOD.test(t) || /\bsend\b|webhook/i.test(t))) return { kind: 'send', why: 'it sends mail or messages, or posts, through a service’s API' }
  if (urls.some((u) => CLOUD_API.test(u)) && DELETE_METHOD.test(t)) return { kind: 'delete', why: 'it deletes data through a cloud service’s API' }
  const del = codeDeleteWhy(t, ctx)
  if (del) return { kind: 'delete', why: del }
  return null
}

// ---- Sign-in, consent and token pages (the fourth review's M3) ----

const LOCAL_PAGE = /^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|[^/:?#]*\.localhost)([:/?#]|$)|^(file|about|data|blob|chrome|edge|devtools|evani|vibedeck):/i
// The identity sites and hosted sign-in services: any acting step there signs in, consents or changes a sign-in.
const SIGN_IN_HOST =
  /^https?:\/\/([^/?#]*\.)?(accounts\.google\.com|accounts\.youtube\.com|myaccount\.google\.com|login\.microsoftonline\.com|login\.microsoft\.com|login\.live\.com|account\.live\.com|account\.microsoft\.com|login\.windows\.net|microsoft\.com\/devicelogin|appleid\.apple\.com|idmsa\.apple\.com|account\.apple\.com|id\.atlassian\.com|auth0\.com|[\w-]+\.(us\.|eu\.|au\.|jp\.)?auth0\.com|[\w-]+\.okta(preview|-emea)?\.com|[\w-]+\.clerk\.accounts\.dev|accounts\.clerk\.(dev|com)|[\w-]+\.onelogin\.com|[\w-]+\.pingidentity\.com|[\w-]+\.pingone\.(com|eu|asia|ca)|[\w-]+\.duosecurity\.com|[\w-]+\.b2clogin\.com|[\w.-]+\.amazoncognito\.com|signin\.aws\.amazon\.com|[\w-]+\.signin\.aws\.amazon\.com|login\.salesforce\.com|accounts\.firefox\.com|login\.yahoo\.com|id\.twitch\.tv|[\w-]+\.workos\.com|[\w-]+\.stytch\.com|[\w-]+\.frontegg\.com|[\w-]+\.fusionauth\.io|[\w-]+\.kinde\.com|auth\.[\w.-]+|login\.[\w.-]+|signin\.[\w.-]+|sso\.[\w.-]+|oauth2?\.[\w.-]+|idp\.[\w.-]+|identity\.[\w.-]+|accounts?\.[\w-]+\.[\w.-]+)(\/|$|[?#:])/i
// Sign-in, consent and token pages by their address on any site (github.com/login/oauth/authorize, /sso, /settings/tokens):
// one of the first three parts of the address, so a code page with "auth" deep in its path isn't one.
const SIGN_IN_PATH =
  /^https?:\/\/[^/?#]+\/(?:[^/?#]+\/){0,2}(oauth2?|authorize|authorization|consent|signin|sign-in|sign_in|login|log-in|logon|sso|saml2?|openid|auth|sessions|reauth|two-factor|two_factor|2fa|mfa|devicelogin|device|activate|password_reset|password-reset|api-tokens|tokens|access-tokens|personal-access-tokens|api-keys|apikeys|credentials|connections\/applications|applications)(?:[/?#.]|$)|[?&](client_id|response_type|redirect_uri|code_challenge)=/i
export const signInPage = (url: string): boolean => !LOCAL_PAGE.test(url) && (SIGN_IN_HOST.test(url) || SIGN_IN_PATH.test(url))

// A step that types text into a page (not only a click): Chrome's type and form_input, the Browser tab's fill and type.
function typesInPage(tool: string, input: Record<string, unknown>): boolean {
  if (tool === 'mcp__claude-in-chrome__computer') return /^(type|key)$/.test(String(input.action ?? ''))
  if (tool === 'mcp__claude-in-chrome__form_input') return true
  if (tool === 'mcp__claude-in-chrome__browser_batch') return Array.isArray(input.actions) && input.actions.some((a) => !!a && typeof a === 'object' && typesInPage(`mcp__claude-in-chrome__${String((a as { name?: unknown }).name ?? '').replace('mcp__claude-in-chrome__', '')}`, ((a as { input?: unknown }).input ?? {}) as Record<string, unknown>))
  if (tool === 'mcp__vibedeck__browser_act') return /^(type|fill|press|key|select|upload)$/i.test(String(input.action ?? '')) || Array.isArray(input.fields) || typeof input.text === 'string' || typeof input.value === 'string'
  return false
}

// ---- Publishing while he holds something (the fourth review's M1) ----

// Evani.App's own publish tools: the library (a new item or version, a commons version) and the claude.ai page tool.
const OWN_PUBLISH_TOOL = /^mcp__vibedeck__(evani_publish|evani_publish_version|evani_commons_submit)$/
// Other servers' tools whose names publish, deploy or release (a Cloudflare, Vercel or store connector, ...).
const PUBLISH_TOOL_WORD = /(^|_)(publish|publishes|deploy|deploys|deployment|release|releases|ship|launch|promote|golive|go_live|rollout|roll_out|submit_for_review|submit_app|submit_build)(_|$)/i
// A button that publishes, deploys or releases, by the words on it (the last page reading, or the step's own target).
const PUBLISH_BUTTON = /\b(publish|deploy|re-?deploy|release|go live|make (it )?public|ship it|launch|promote to production|roll ?out|submit for review)\b/i
// A runner of a named script, read by the lines it runs instead of its name (S1: release:gate is the test suite).
const NAMED_RUN = /^the (package script|deno task|make target|just recipe) /

const quoteWord = (w: string): string => (/^[\w@%+=:,./\\-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`)

// Why a shell line publishes, deploys or releases: the Bypass gate's reading of each command, a named script by what it
// runs (its name only when it can't be read), a shell script by its own lines.
function shellPublishWhy(line: string, ctx: OwnerStepContext, shell: 'Bash' | 'PowerShell', depth = 0): string | null {
  if (!line.trim() || depth > 3) return null
  for (const argv of commandsOf(line)) {
    const inner = innerLinesOf(argv, ctx)
    if (inner && NAMED_RUN.test(inner.via) && !inner.unreadable) {
      for (const l of inner.lines) {
        const why = shellPublishWhy(l, ctx, 'Bash', depth + 1)
        if (why) return `${inner.via}: ${why}`
      }
      continue
    }
    const v = gateOf(shell, { command: argv.map(quoteWord).join(' ') }, ctx.projectPath ?? '')
    if (v.kind === 'publish-live') return v.why
    // A lifecycle phase (npm publish runs prepublishOnly ...) and other runners: what they run too.
    if (inner && !inner.unreadable) {
      for (const l of inner.lines) {
        const why = shellPublishWhy(l, ctx, 'Bash', depth + 1)
        if (why) return `${inner.via}: ${why}`
      }
    }
    for (const f of scriptsOf(argv)) {
      if (!/\.(sh|bash|zsh|ps1|psm1|bat|cmd)$/i.test(f)) continue
      const t = readScript(f, ctx)
      const why = t ? shellPublishWhy(t, ctx, /\.(ps1|psm1)$/i.test(f) ? 'PowerShell' : 'Bash', depth + 1) : null
      if (why) return `the script ${clip(f.split(/[\\/]/).pop() ?? f, 60)}: ${why}`
    }
  }
  // Code fed through a heredoc, read the Bypass gate's way.
  if (/<</.test(line)) {
    const v = gateOf(shell, { command: line }, ctx.projectPath ?? '')
    if (v.kind === 'publish-live') return v.why
  }
  return null
}

/** Why one step publishes, deploys or releases (for the hold check), or null. */
export function publishStepWhy(name: string, given: Record<string, unknown>, ctx: OwnerStepContext = {}): string | null {
  if (OWN_PUBLISH_TOOL.test(name)) return 'it publishes to the Evani library'
  if (publishKind(name, given)) return 'it publishes a page on claude.ai, or changes or removes a published one'
  // A file that runs commands later, outside every check (Claude Code's settings hooks, .mcp.json servers, slash commands
  // and skills; the sixth review's SF1): each command it would run is read as a Bash line, release routes included.
  for (const later of laterWritesOf(name, given, ctx.readFile ? (f) => readScript(f, ctx) : undefined)) {
    for (const command of later.commands) {
      const why = publishStepWhy('Bash', { command }, ctx) ?? releaseRouteWhy('Bash', { command })
      if (why) return `it writes ${laterFileLabel(later.file)} whose command would run later, outside CEO mode’s checks, and that command ${why.replace(/^it /, '')}`
    }
  }
  // Every tool that runs a shell line (Bash, PowerShell, Monitor, run_as_admin: ceoTools.ts).
  const line = shellLineOf(name, given)
  if (line) {
    for (const as of line.shells) {
      const why = shellPublishWhy(line.command, ctx, as)
      if (why) return why
    }
    return null
  }
  if (/^mcp__/.test(name) && !/^mcp__(vibedeck|claude-in-chrome|desktop)__/.test(name)) {
    const tail = (name.split('__').pop() ?? '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
    if (PUBLISH_TOOL_WORD.test(tail)) return 'it publishes, deploys or releases through a connected tool'
  }
  // A click on a Publish, Deploy or Release button (Chrome, the Browser tab, a desktop app).
  if (actsInPage(name, given)) {
    let label: string | undefined
    try {
      label = ctx.refLabel?.(name, given)
    } catch {
      label = undefined
    }
    const targetsOf = (x: unknown) => (x && typeof x === 'object' ? { selector: (x as any).selector, element: (x as any).element, target: (x as any).target, name: (x as any).name, label: (x as any).label } : {})
    const words = `${label ?? ''} ${stringsOf({ ...targetsOf(given), steps: Array.isArray(given.steps) ? given.steps.map(targetsOf) : undefined }).join(' ')}`
    if (PUBLISH_BUTTON.test(words)) return 'it clicks a Publish, Deploy or Release button'
  }
  const gate = gateOf(name, given, ctx.projectPath ?? '')
  return gate.kind === 'publish-live' ? gate.why : null
}

/** Why one tool call stays the owner's in CEO mode (send, sign-in, delete, a hold), or null. Never throws (ownerStepVerdict). */
export function ownerStepOf(tool: string, input: unknown, ctx: OwnerStepContext = {}): OwnerStep | null {
  const name = String(tool ?? '')
  const given = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  // A tool that sends mail or messages, or posts, or signs in, for him (Gmail, Slack, X, password and sign-in tools).
  // Not the tools that only ask him (collab_ask_my_owner, request_phone_approval): those are questions to him already.
  const toolWhy = ceoToolKeepsWhy(name)
  if (toolWhy && toolWhy !== 'it asks you yourself') return { kind: /password|sign-in|sign in/.test(toolWhy) ? 'signin' : /\bdelet/.test(toolWhy) ? 'delete' : 'send', why: toolWhy, detail: clip(name) }
  // Reading or writing a file that holds his saved sign-ins, tokens or passwords (S5).
  if (name === 'Read' || name === 'NotebookRead' || WRITE_TOOLS.has(name) || name === 'Grep' || name === 'Glob') {
    const file = String(given.file_path ?? given.notebook_path ?? given.path ?? '')
    const why = file ? credentialFileWhy(file, ctx) : null
    if (why) return { kind: 'signin', why, detail: clip(file) }
    // A git hook written straight into a hooks folder (the sixth review's S2): its text is read as the hook would run
    // on the next everyday git step (commit, checkout, merge).
    if (file && WRITE_TOOLS.has(name) && GIT_HOOK_FILE.test(file)) {
      const hook = gitRunTextWhy(writtenText(name, given), ctx, 0)
      if (hook) return { kind: hook.kind === 'hold' ? 'outside' : hook.kind, why: `it writes a git hook that ${hook.why.replace(/^it /, '')} on an everyday git step`, detail: clip(file) }
    }
  }
  // A click or typing on his mail, chat or social pages, or on a sign-in, consent or token page (Chrome, the Browser
  // tab), whatever the button says. Typing on a page whose address can't be read may be a password: it asks too (M3).
  if (actsInPage(name, given) && name !== 'mcp__desktop__act') {
    let url: string | undefined
    try {
      url = ctx.pageUrl?.(name, given) ?? ctx.chromeUrl?.(name, given)
    } catch {
      url = undefined
    }
    if (url && OWNER_SEND_SITE.test(url)) return { kind: 'send', why: 'it clicks or types on a mail, chat or social page signed in as you, where it can send or post for you', detail: clip(url) }
    if (url && signInPage(url)) return { kind: 'signin', why: 'it clicks or types on a sign-in, permission or token page, where it would sign in or give access as you', detail: clip(url) }
    if (!url && typesInPage(name, given)) return { kind: 'signin', why: 'it types on a page whose address Evani.App can’t read, which could be a sign-in page', detail: clip(name) }
  }
  if (name === 'mcp__desktop__act' && actsInPage(name, given)) {
    let facts: { window?: string; app?: string } | undefined
    try {
      facts = ctx.desktop?.(name, given)
    } catch {
      facts = undefined
    }
    const where = `${facts?.app ?? ''} ${facts?.window ?? ''} ${stringsOf({ window: given.window, app: given.app }).join(' ')}`
    if (/\b(outlook|thunderbird|mail|gmail|slack|discord|whatsapp|telegram|signal|teams|messenger|skype|twitter|linkedin)\b/i.test(where)) return { kind: 'send', why: 'it acts in a mail or chat app, where a click can send for you', detail: clip(where.trim()) }
    if (/\b(sign[- ]?in|log[- ]?in|windows security|credential|password|authenticat\w*|two-step|verification code|keychain|1password|bitwarden|lastpass|keepass)\b/i.test(where)) return { kind: 'signin', why: 'it acts in a sign-in or password window, where it would sign in as you', detail: clip(where.trim()) }
  }
  const line = shellLineOf(name, given)
  if (line) {
    for (const as of line.shells) {
      const s = shellOwnerStep(line.command, ctx, as)
      if (s) return s
    }
  }
  // A publish, deploy or release step in a project where he holds something, or whose holds can't be read (M5, and the
  // fourth review's M1: Evani.App's own publish tools, GitHub Actions runs, publish buttons, whatever the switch says).
  if (ctx.ownerHolds !== undefined && (ctx.ownerHolds === null || ctx.ownerHolds.length > 0)) {
    const why = publishStepWhy(name, given, ctx)
    if (why)
      return { kind: 'hold', why: ctx.ownerHolds === null ? `${why}, and Evani.App can’t read your holds in this project yet, so it waits for you` : `${why}, and you hold something in this project, so it waits for you`, detail: clip(String(given.command ?? name)) }
  }
  // The default-deny (the fifth review): any other step that acts outside Evani.App in his name and isn't on CEO mode's
  // reviewed allow-list (ceoOutward.ts): connected services' tools that aren't plain reads, GitHub writes, network writes,
  // remote shells, service CLIs, sign-in links, typing and scripts on web pages signed in as him, unknown tools.
  const out = outwardStepOf(name, given, ctx)
  if (out) return { kind: out.kind, why: out.why, detail: out.detail || clip(name) }
  return null
}

// Steps that only read this PC's own files: when reading one throws, it still asks if it names a saved sign-in.
const LOCAL_READS = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead', 'TodoWrite', 'ToolSearch'])
const SIGN_IN_WORDS = /credential|password|token|secret|\.netrc|\.npmrc|login data|cookies/i
const PUBLISH_WORDS = /\b(publish|deploy|release|ship|go live)\b/i

/**
 * ownerStepOf, failing closed (the fifth review's S7): if reading the step throws, it waits for the owner (a publish
 * word while his holds are kept or unknown counts as held work), unless it is a plain read of this PC's own files that
 * names no saved sign-in.
 */
export function ownerStepVerdict(tool: string, input: unknown, ctx: OwnerStepContext = {}): OwnerStep | null {
  try {
    return ownerStepOf(tool, input, ctx)
  } catch {
    let raw = ''
    try {
      raw = `${tool} ${JSON.stringify(input)}`
    } catch {
      raw = String(tool)
    }
    if (LOCAL_READS.has(String(tool)) && NATIVE_SAFE.has(String(tool)) && !SIGN_IN_WORDS.test(raw)) return null
    const heldNow = ctx.ownerHolds === null || ctx.ownerHolds === undefined || ctx.ownerHolds.length > 0
    return { kind: PUBLISH_WORDS.test(raw) && heldNow ? 'hold' : 'outside', why: 'Evani.App couldn’t read this step, so it waits for you', detail: clip(raw) }
  }
}

/** What the hook answers for an owner step: ask, so his own click on a card decides (never CEO mode). */
export const ownerStepReason = (step: Pick<OwnerStep, 'why' | 'kind'>): string =>
  `CEO mode leaves this step to the owner (OWN-13): ${step.why}. It waits for his own click on a card. Carry on with everything that doesn't need it.`

// ---- CEO mode's one step check besides money: the owner's holds (his design, 2026-11-19) ----
// In CEO mode every step goes ahead without asking except spending money (refused by the money block) and a step that
// would publish, deploy or release while he holds something in the project, or while his holds can't be read: his holds
// still bind. Everything else ownerStepOf reads (sending, signing in, deleting, other outside steps) goes ahead and is
// only logged. Reasoning-blind: the tool's name and input only.

/** Whether the project's holds keep publishing for him: some kept, or they can't be read (null). Unset: not checked. */
export const holdsBind = (holds: OwnerStepContext['ownerHolds']): boolean => holds === null || (Array.isArray(holds) && holds.length > 0)

/**
 * Why a step waits for the owner in CEO mode because of his holds (a publish, deploy or release step, a click on a
 * store, release or hosting console or a spot it can't read, while he holds something or his holds can't be read), or
 * null. With no hold of his kept, nothing waits here.
 */
export function ceoHoldStepOf(tool: string, input: unknown, ctx: OwnerStepContext = {}): OwnerStep | null {
  if (!holdsBind(ctx.ownerHolds)) return null
  const name = String(tool ?? '')
  const given = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  const tail = ctx.ownerHolds === null ? ', and Evani.App can’t read your holds in this project yet, so it waits for you' : ', and you hold something in this project, so it waits for you'
  const why = publishStepWhy(name, given, ctx) ?? releaseRouteWhy(name, given)
  if (why) return { kind: 'hold', why: `${why}${tail}`, detail: clip(String(given.command ?? name)) }
  // The other readings that know about his holds (a connector's or custom tab's publish, a click on a console or on a
  // spot it can't read): only their hold findings count here.
  const out = outwardStepOf(name, given, ctx)
  if (out?.kind === 'hold') return { kind: 'hold', why: out.why, detail: out.detail || clip(name) }
  return null
}

// Release routes the publish readings don't name (the eighth review's SF1), read only while his holds bind: a push of a
// tag or to a release or production branch (how a release workflow usually starts), and a hosting service's deploy API
// (Cloudflare Pages deployments and Workers uploads, Vercel, Netlify, Render, Heroku builds, GitHub releases and Pages).
const RELEASE_BRANCH = /^(release|releases|prod|production|live|stable|gh-pages|deploy|deployment|publish)([\/_-].*)?$/i
const TAG_LIKE = /^(refs\/tags\/.+|v?\d+(\.\d+){1,3}([-.+][\w.]+)?)$/i
const DEPLOY_API =
  /^https?:\/\/(api\.cloudflare\.com\/client\/v4\/accounts\/[^/?#\s]+\/(pages\/projects\/[^/?#\s]+\/deployments|workers\/scripts\/[^?#\s]+|workers\/services\/[^?#\s]+|workers\/dispatch\/[^?#\s]+)|api\.vercel\.com\/v\d+\/(deployments|now\/deployments)|api\.netlify\.com\/api\/v1\/(sites\/[^/?#\s]+\/(deploys|builds)|deploys\/[^/?#\s]+\/restore)|api\.render\.com\/v1\/services\/[^/?#\s]+\/deploys|api\.heroku\.com\/apps\/[^/?#\s]+\/(builds|releases)|api\.github\.com\/repos\/[^/?#\s]+\/[^/?#\s]+\/(releases|pages\/builds|deployments|dispatches|actions\/workflows\/[^/?#\s]+\/dispatches)|uploads\.github\.com\/repos\/)/i
function releaseRouteWhy(name: string, given: Record<string, unknown>): string | null {
  const line = shellLineOf(name, given)
  const shell = !!line
  const command = line ? line.command : ''
  if (shell) {
    for (const argv of commandsOf(command)) {
      // Store releases and release triggers (the second review's S4): eas submit, fastlane's store lanes, a workflow
      // dispatched through GitHub's API.
      const p = programOf(argv[0] ?? '')
      const words = argv.slice(1).filter((w) => !w.startsWith('-')).map((w) => w.toLowerCase())
      if (p === 'eas' && /^submit(:|$)/.test(words[0] ?? '')) return 'it submits a build to an app store'
      if ((p === 'fastlane' || (p === 'bundle' && words[0] === 'exec' && words[1] === 'fastlane')) && words.some((w) => /^(supply|deliver|pilot|upload_to_play_store|upload_to_app_store|upload_to_testflight|release|beta|production|deploy|appstore|playstore)$/.test(w))) return 'it releases a build to an app store'
      if (p === 'gh' && words[0] === 'api' && words.some((w) => /\/(dispatches|deployments|releases)(\/|$)/.test(w)) && argv.some((w, i) => /^(-f|-F|--field|--raw-field|--input)$|^--(field|raw-field|input)=/.test(w) || (/^(-X|--method)$/.test(w) && /^(POST|PUT|PATCH)$/i.test(argv[i + 1] ?? ''))))
        return 'it starts a release, deployment or dispatched workflow through GitHub’s API'
      if (p !== 'git') continue
      const at = argv.findIndex((w) => w === 'push')
      if (at < 0) continue
      const rest = argv.slice(at + 1)
      if (rest.some((w) => /^--(tags|follow-tags|mirror)$/.test(w))) return 'it pushes tags, which can start a release'
      const refs = rest.filter((w) => !w.startsWith('-')).slice(1)
      for (const r of refs) {
        const dest = (r.includes(':') ? r.split(':').pop() : r)?.replace(/^\+/, '').replace(/^refs\/heads\//, '') ?? ''
        if (r === 'tag' || TAG_LIKE.test(dest)) return 'it pushes a tag, which can start a release'
        if (RELEASE_BRANCH.test(dest)) return 'it pushes to a release or production branch'
      }
    }
  }
  const texts = shell ? [command] : stringsOf(given)
  for (const t of texts) {
    for (const m of t.matchAll(URL_IN)) {
      if (!DEPLOY_API.test(m[0])) continue
      if (!shell || WRITE_METHOD.test(` ${t}`)) return 'it deploys through a hosting service’s API'
    }
  }
  return null
}

/**
 * ceoHoldStepOf, failing closed for his holds: if reading the step throws while his holds keep publishing (or can't be
 * read), a step whose words publish, deploy or release waits for him. Anything else goes ahead.
 */
export function ceoHoldStepVerdict(tool: string, input: unknown, ctx: OwnerStepContext = {}): OwnerStep | null {
  try {
    return ceoHoldStepOf(tool, input, ctx)
  } catch {
    let raw = ''
    try {
      raw = `${tool} ${JSON.stringify(input)}`
    } catch {
      raw = String(tool)
    }
    const heldNow = ctx.ownerHolds === undefined || holdsBind(ctx.ownerHolds)
    return heldNow && PUBLISH_WORDS.test(raw) ? { kind: 'hold', why: 'Evani.App couldn’t read this step and it may publish while you hold something, so it waits for you', detail: clip(raw) } : null
  }
}
