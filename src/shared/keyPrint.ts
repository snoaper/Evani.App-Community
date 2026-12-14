// Keys are never printed (SAFE-09; kept by CEO mode, see OWN-13): this is CEO mode's reading of which steps would put
// one in the agent's output; src/main/moneyGuard.ts ceoStepGuard refuses them, before every other reading, pushes
// included. Using a key by its name goes ahead: in a header or an argument, piped into the program that needs
// it, assigned to a variable, written to a file. What counts as printing (the eighth review's MF3):
//   - echo, printf, Write-Output, Write-Host and the like of a variable whose name is a key's ($CODEMAGIC_KEY,
//     $env:CLOUDFLARE_API_TOKEN, %GITHUB_TOKEN%), or a PowerShell statement that is only such a variable;
//   - printenv of one, or a dump of the whole environment (env, printenv, set, export -p, declare -p, Get-ChildItem env:,
//     [Environment]::GetEnvironmentVariables());
//   - reading a file named by such a variable (cat "$CLOUDFLARE_API_TOKEN", Get-Content $env:CLOUDFLARE_API_TOKEN);
//   - a sign-in tool's own "show me the token" commands (git credential fill, gh auth token, npm token list, ...);
//   - inline code that prints one (node -e "console.log(process.env.X)", node -p, python -c "print(os.environ[...])").
// A piped output counts as printed unless a later part of the pipe is a program that uses it (not a text filter such
// as grep, head or sort). Reasoning-blind: the tool's name and input only. Never throws (keyPrintWhy).

import { laterFileLabel, laterWritesOf, shellLineOf } from './ceoTools'

// A variable name that holds a key: one of its parts is KEY, TOKEN, SECRET, PASSWORD, ... (CODEMAGIC_KEY,
// CLOUDFLARE_API_TOKEN_2, GH_PAT), or it names one of the project's saved keys.
const SECRET_PART = /^(KEY|KEYS|APIKEY|TOKEN|TOKENS|SECRET|SECRETS|PASSWORD|PASSWORDS|PASSWD|PASS|PASSPHRASE|PWD|CREDENTIAL|CREDENTIALS|CREDS|PAT|PATS)$/
const SECRET_IN = /(APIKEY|ACCESSKEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL)/
const NOT_SECRET = /^(PWD|OLDPWD|XAUTHORITY|SSH_AUTH_SOCK|GPG_AGENT_INFO|KEYTIMEOUT|KEYMAP|PASSWORD_STORE_DIR|TOKENIZERS_PARALLELISM)$/

export function secretName(name: string, saved: readonly string[] = []): boolean {
  const n = String(name ?? '').replace(/^env:/i, '').toUpperCase()
  if (!n) return false
  if (saved.some((s) => s.toUpperCase() === n)) return true
  if (NOT_SECRET.test(n)) return false
  return n.split(/[_\-.]+/).some((p) => SECRET_PART.test(p)) || SECRET_IN.test(n)
}

// The variables a piece of shell text reads: $X, ${X}, $env:X, ${env:X}, %X%. `${X:+word}` and `${X+word}` give only the
// word when X is set, never X itself (the third review's N2): not a read of X.
function varsIn(text: string): string[] {
  const out: string[] = []
  const t = text.replace(/\$\{[A-Za-z_]\w*:?\+[^}]*\}/g, 'SET')
  for (const m of t.matchAll(/\$\{?(?:env:)?([A-Za-z_][\w]*)\}?|%([A-Za-z_][\w]*)%|(?:^|[\s(])env:\\?([A-Za-z_][\w]*)/gi)) out.push(m[1] ?? m[2] ?? m[3] ?? '')
  return out.filter(Boolean)
}
const readsSecretVar = (text: string, saved: readonly string[]): boolean => varsIn(text).some((v) => secretName(v, saved))

/**
 * Whether a shell line uses a key at all, so its output could carry one (the fifth review's S1): it reads a key's
 * variable ($KEY, $env:KEY, %KEY%), names one (process.env.API_KEY, os.environ["X_TOKEN"], docker -e GH_TOKEN), reads the
 * environment from code (process.env, os.environ, getenv) or names a .env or .dev.vars file. Never throws.
 */
export function usesKey(command: string, saved: readonly string[] = []): boolean {
  try {
    const t = String(command ?? '').slice(0, 64 * 1024)
    if (readsSecretVar(t, saved)) return true
    for (const m of t.matchAll(/[A-Za-z_][A-Za-z0-9_]{2,}/g)) {
      const w = m[0]
      if ((w.includes('_') || /^[A-Z0-9]+$/.test(w)) && secretName(w, saved)) return true
    }
    return /\bprocess\.env\b|\bos\.environ\b|\bgetenv\b|\bDeno\.env\b|\bENV\[|(^|[\s"'=\\/])\.env\b|\.dev\.vars\b/.test(t)
  } catch {
    return true
  }
}

// ---- A small statement reader (not a shell parser): statements, then the parts of a pipe ----

/** Splits shell text at top-level separators (outside quotes and $( ... )): newlines, ; && || & for statements, | for pipes. */
function splitTop(text: string, pipe: boolean): string[] {
  const out: string[] = []
  let cur = ''
  let q: string | null = null
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    const n = text[i + 1]
    if (q) {
      cur += c
      if (c === q && text[i - 1] !== '\\') q = null
      continue
    }
    if (c === "'" || c === '"') {
      q = c
      cur += c
      continue
    }
    if (c === '$' && n === '(') {
      depth++
      cur += c
      continue
    }
    if (c === '(' && depth > 0) {
      depth++
      cur += c
      continue
    }
    if (c === ')' && depth > 0) {
      depth--
      cur += c
      continue
    }
    if (depth === 0) {
      if (pipe) {
        if (c === '|' && n !== '|' && text[i - 1] !== '|') {
          out.push(cur)
          cur = ''
          continue
        }
      } else if (c === '\n' || c === ';' || (c === '&' && n === '&') || (c === '|' && n === '|')) {
        out.push(cur)
        cur = ''
        if (n === c) i++
        continue
      } else if (c === '&' && n !== '>' && text[i - 1] !== '>' && text[i - 1] !== '&') {
        out.push(cur)
        cur = ''
        continue
      }
    }
    cur += c
  }
  out.push(cur)
  return out.map((s) => s.trim()).filter(Boolean)
}

/** The words of one command (quotes taken off; a $( ... ) kept whole). */
function wordsOf(part: string): string[] {
  const out: string[] = []
  let cur = ''
  let q: string | null = null
  let depth = 0
  let had = false
  for (let i = 0; i < part.length; i++) {
    const c = part[i]
    if (q) {
      if (c === q) q = null
      else cur += c
      continue
    }
    if ((c === "'" || c === '"') && depth === 0) {
      q = c
      had = true
      continue
    }
    if (c === '$' && part[i + 1] === '(') depth++
    else if (c === ')' && depth > 0) depth--
    if (/\s/.test(c) && depth === 0) {
      if (cur || had) out.push(cur)
      cur = ''
      had = false
      continue
    }
    cur += c
  }
  if (cur || had) out.push(cur)
  return out
}

// Programs that only pass text on to the screen (a pipe into one still prints).
const FILTERS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'findstr', 'select-string', 'sls', 'head', 'tail', 'sort', 'uniq', 'cat', 'type', 'more', 'less', 'tee', 'awk', 'gawk', 'sed', 'cut', 'tr', 'out-string', 'out-host', 'format-table', 'ft', 'format-list', 'fl', 'format-wide', 'write-output', 'write-host', 'echo', 'base64', 'xxd', 'od', 'rev', 'fold', 'column', 'jq', 'yq', 'nl', 'strings', 'iconv', 'select-object', 'select', 'where-object', 'where', '?', 'foreach-object', '%', 'sort-object', 'convertto-json', 'convertfrom-json', 'out-default', 'printf'])
const PRINTERS = new Set(['echo', 'printf', 'print', 'write-output', 'write-host', 'write-information', 'write', 'out-host', 'say', 'puts', 'write-verbose', 'write-warning', 'write-error', 'write-debug'])
const FILE_READERS = new Set(['cat', 'type', 'more', 'less', 'head', 'tail', 'bat', 'nl', 'xxd', 'od', 'strings', 'base64', 'get-content', 'gc', 'select-string', 'sls', 'hexdump', 'tac', 'sort', 'awk', 'sed', 'grep', 'egrep', 'fgrep', 'rg', 'findstr', 'diff', 'comm', 'paste', 'fc', 'uniq', 'cut', 'jq', 'yq', 'tr', 'fold', 'rev', 'column', 'iconv', 'certutil'])
// TypeScript runners too (tsx, ts-node, ...: the fourth review's MF1).
const CODE_RUNNERS = /^(node|nodejs|bun|deno|tsx|ts-node|ts-node-esm|ts-node-script|esno|esr|vite-node|python|python3|py|pythonw|ruby|perl|php|pwsh|powershell)$/i

const prog = (w: string | undefined): string => String(w ?? '').replace(/^[(&]+/, '').replace(/^.*[\\/]/, '').replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase()

// Shells and runners whose own arguments are a command line (bash -c '...', cmd /c ..., wsl ..., sudo ...): read one
// level deeper, as the line they run (the second review's M3).
function innerCommand(p: string, args: string[]): string | null {
  if (/^(bash|sh|zsh|dash|ksh|fish)$/.test(p)) {
    const at = args.findIndex((a) => /^-\w*c\w*$/.test(a))
    return at >= 0 ? args.slice(at + 1).join(' ') : null
  }
  if (p === 'cmd') {
    const at = args.findIndex((a) => /^\/[ck]$/i.test(a))
    return at >= 0 ? args.slice(at + 1).join(' ') : null
  }
  if (p === 'wsl') return args.filter((a, i) => !(i === 0 && /^(-e|--exec|--)$/.test(a))).join(' ') || null
  // A package runner starts the program it names, with that program's own flags (npx tsx -e "...", pnpm dlx ts-node -p,
  // bunx, npm exec -- tsx): only the runner's leading flags are left out (the fourth review's MF1).
  {
    const rest = /^(npx|pnpx|bunx)$/.test(p) ? args : /^(pnpm|yarn|npm|bun)$/.test(p) && /^(dlx|exec|x)$/.test(args[0] ?? '') ? args.slice(1) : null
    if (rest) {
      let at = 0
      while (at < rest.length && rest[at].startsWith('-')) {
        // npx -c "<command line>": that line is what runs.
        if (/^(-c|--call)$/.test(rest[at])) return rest[at + 1] ?? null
        at += /^(-p|--package)$/.test(rest[at]) ? 2 : 1
      }
      return rest.slice(at).join(' ') || null
    }
  }
  if (/^(sudo|nohup|time|exec|command|nice|xargs|start-process|runas)$/.test(p)) return args.filter((a) => !a.startsWith('-') && !a.startsWith('/')).join(' ') || null
  if (p === 'env') {
    const rest = args.filter((a) => !a.startsWith('-'))
    const at = rest.findIndex((a) => !/^[A-Za-z_]\w*=/.test(a))
    return at >= 0 ? rest.slice(at).join(' ') : null
  }
  return null
}

// Names a line copies a key into (K=$CODEMAGIC_KEY, $k = $env:CODEMAGIC_KEY, $v = (Get-Item Env:X).Value): they hold
// the key for the rest of the line (the second review's M3).
// A value read from a command (X=$(cat "$CLOUDFLARE_API_TOKEN"), X=`type %KEY%`) is the whole $( ... ) or backticks, so
// a key file read into a variable makes that variable a copy of the key (the third review's M2).
function copiedKeys(text: string, saved: readonly string[]): string[] {
  const out = [...saved]
  const subs: { name: string; value: string }[] = []
  for (const m of text.matchAll(/(?:^|[\s;&|(])(?:export\s+|local\s+|set\s+|readonly\s+)?([A-Za-z_]\w*)=(\$\(|`)/g)) {
    const from = (m.index ?? 0) + m[0].length
    let end = from
    if (m[2] === '`') end = text.indexOf('`', from)
    else {
      let depth = 1
      for (; end < text.length && depth > 0; end++) {
        if (text[end] === '(') depth++
        else if (text[end] === ')') depth--
      }
      end--
    }
    subs.push({ name: m[1], value: text.slice(from, end < from ? text.length : end) })
  }
  for (let pass = 0; pass < 3; pass++) {
    const before = out.length
    for (const m of text.matchAll(/(?:^|[\s;&|(])(?:export\s+|local\s+|set\s+)?([A-Za-z_]\w*)=([^\s;&|]*)|\$([A-Za-z_]\w*)\s*=(?!=)\s*([^;\n]*)/g)) {
      const name = m[1] ?? m[3] ?? ''
      const value = m[2] ?? m[4] ?? ''
      if (name && !out.includes(name) && (readsSecretVar(value, out) || /getenvironmentvariable\s*\(\s*['"]([^'"]+)['"]/i.test(value) && secretName(/['"]([^'"]+)['"]/.exec(value)?.[1] ?? '', out))) out.push(name)
    }
    for (const s of subs) if (!out.includes(s.name) && (readsSecretVar(s.value, out) || CRED_FILE.test(s.value) || envFileIn(s.value))) out.push(s.name)
    if (out.length === before) break
  }
  return out
}

// Files a line writes a key into (echo $KEY > k.txt, printenv KEY > k.txt, cp "$CLOUDFLARE_API_TOKEN" t.txt,
// Set-Content k.txt $env:KEY): showing one later in the same line shows the key (the third review's S9).
function keyFilesOf(text: string, saved: readonly string[]): string[] {
  const out: string[] = []
  for (const stmt of splitTop(text, false)) {
    const parts = splitTop(stmt, true)
    const last = parts[parts.length - 1] ?? ''
    const redirect = /(^|\s)1?>{1,2}\s*([^\s&|]+)/.exec(last.replace(/'[^']*'|"[^"]*"/g, (q) => q.replace(/>/g, ' ')))
    if (redirect && parts.some((x) => partShows(x, saved, 2, []))) out.push(unquote(redirect[2]))
    const w = wordsOf(parts[0] ?? '')
    const p = prog(w[0])
    const args = w.slice(1).filter((a) => !a.startsWith('-'))
    if (/^(cp|copy|copy-item|cpi|mv|move|move-item|mi|ln|install|rsync|tee|out-file|set-content|sc|add-content|ac)$/.test(p) && args.length >= 1 && readsSecretVar(parts.join(' '), saved)) {
      if (/^(tee|out-file|set-content|sc|add-content|ac)$/.test(p)) out.push(args[0])
      else out.push(args[args.length - 1])
    }
  }
  return out.filter(Boolean)
}
const unquote = (s: string): string => s.replace(/^["']|["']$/g, '')
const sameFile = (a: string, files: readonly string[]): boolean => {
  const n = (x: string) => unquote(x).replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
  return files.some((f) => n(f) === n(a))
}

// A sign-in tool's own commands that show a saved token, password or secret.
const SHOWS_SECRET: readonly RegExp[] = [
  /^git\s+(-c\s+\S+\s+)*credential(-\w+)?\s+(fill|get)\b/i,
  /^gh\s+auth\s+(token\b|status\b.*(\s-t\b|--show-token))/i,
  /^npm\s+token\s+(list|ls)\b/i,
  // A registry's saved token through the package manager's own config reader (the third review's S9).
  /^(npm|pnpm|yarn|bun)\s+config\s+(get|list|ls)\b.*(_auth|token|password|npmAuthIdent)/i,
  /^(npm|pnpm)\s+config\s+(list|ls)\b.*(\s-l\b|--long|--json)/i,
  /^aws\s+configure\s+(get\s+\S*(secret|session_token|access_key)|export-credentials)\b/i,
  /^aws\s+secretsmanager\s+get-secret-value\b/i,
  /^aws\s+ssm\s+get-parameters?\b.*--with-decryption/i,
  /^gcloud\s+(auth\s+(application-default\s+)?print-(access|identity)-token|secrets\s+versions\s+access)\b/i,
  /^az\s+(account\s+get-access-token|keyvault\s+secret\s+show)\b/i,
  /^(heroku\s+auth:token|fly(ctl)?\s+auth\s+token|doppler\s+secrets\s+get|vault\s+(kv\s+get|read)|op\s+read|op\s+item\s+get\b.*--reveal)\b/i,
  /^security\s+find-(generic|internet)-password\b.*\s-[wg]\b/i,
  /^(cmdkey\s+\/list:?\S*\s+\/pass|pass\s+show)\b/i
]

// Code that walks the whole environment (every name and value): os.environ.items(), Object.entries(process.env),
// ENV.to_h, Perl's %ENV, PHP's getenv() with no name, Deno.env.toObject(), /proc/self/environ (the second review's S7).
const WALKS_ENV =
  /\bos\.environ\s*\.\s*(items|values|copy)\s*\(|\b(dict|list|sorted)\s*\(\s*os\.environ\b|\bfor\s+\w+(\s*,\s*\w+)?\s+in\s+os\.environ\b|\bObject\s*\.\s*(entries|values|assign)\s*\(\s*(\{\s*\}\s*,\s*)?process\.env\b|\{\s*\.\.\.process\.env\s*\}|\bfor\s*\(\s*(const|let|var)\s+[^)]*\bin\s+process\.env\b|\bENV\s*\.\s*(to_h|to_a|each|each_pair|map|inspect|sort|select|keys\s*\.\s*each)\b|%ENV\b|\$ENV\s*\{\s*\$_\s*\}|\bgetenv\s*\(\s*\)|\bDeno\s*\.\s*env\s*\.\s*toObject\s*\(|\$_(ENV|SERVER)\b|\/proc\/(self|\d+|\$\$)\/environ\b/

// An expression whose value is the whole environment, or a copy of it with its values.
const BARE_ENV =
  /^(?:(?:const|let|var)\s+)?(?:[\w$]+\s*=\s*)?(?:\(\s*)*(?:process\.env|os\.environ|ENV|Deno\.env\.toObject\(\s*\)|\{\s*\.\.\.\s*process\.env\s*\}|(?:Object\s*\.\s*(?:entries|values|assign)|JSON\s*\.\s*stringify|util\s*\.\s*inspect|require\(\s*['"]util['"]\s*\)\s*\.\s*inspect|structuredClone|Object\s*\.\s*fromEntries\s*\(\s*Object\s*\.\s*entries)\s*\(\s*(?:\{\s*\}\s*,\s*)?process\.env\s*(?:,[^()]*)?\)\s*\)?)(?:\s*\))*\s*;?\s*$/

// Inline code printing a key from the environment, or the whole environment.
function codePrints(code: string, saved: readonly string[], printsResult: boolean): boolean {
  const envRef = /process\.env(?:\.([A-Za-z_]\w*)|\[\s*['"`]([^'"`]+)['"`]\s*\])|os\.environ(?:\.get)?\s*[\[(]\s*['"]([^'"]+)['"]|os\.getenv\s*\(\s*['"]([^'"]+)['"]|Deno\.env\.get\s*\(\s*['"]([^'"]+)['"]|ENV\[\s*['"]([^'"]+)['"]\s*\]|\$env:([A-Za-z_]\w*)|getenv\s*\(\s*['"]([^'"]+)['"]|\b\w+\.([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Z0-9_]*)\b/g
  const names = [...code.matchAll(envRef)].map((m) => m.slice(1).find(Boolean) ?? '')
  const secret = names.some((n) => secretName(n, saved))
  const whole = /\b(console\.(log|info|dir|table|error|warn)|print|pprint|puts|p|JSON\.stringify|process\.stdout\.write)\s*\(?\s*(dict\()?\s*(process\.env|os\.environ|ENV|Deno\.env\.toObject\(\))(?![\w.[])/.test(code)
  if (whole) return true
  // node -p / --print shows the value of its expression: the whole environment when that is all it is (node -p
  // process.env, -p "x = process.env", -p "JSON.stringify(process.env)"; the fourth review's MF1). Object.keys(...) or
  // a count shows no value.
  if (printsResult && BARE_ENV.test(code.trim().replace(/^(["'])([\s\S]*)\1$/, '$2'))) return true
  // Walking the whole environment and printing as it goes.
  if (WALKS_ENV.test(code) && /\b(console\.(log|info|dir|table|error|warn)|print|pprint|puts|printf|say|echo|process\.stdout\.write|sys\.stdout\.write|p)\b|\bprint\s/.test(code)) return true
  if (!secret) return false
  if (printsResult) return true
  return /\b(console\.(log|info|dir|table|error|warn|debug)|print|pprint|puts|printf|echo|say|process\.(stdout|stderr)\.write|sys\.(stdout|stderr)\.write|Write-(Output|Host)|alert)\b/.test(code)
}

// PowerShell operators whose result is True or False, never the key itself ($env:KEY -eq $null, $k -like 'sk_*').
const COMPARES = /^-(c|i)?(eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|notcontains|in|notin|is|isnot)$/i

// The environment drive's names a listing with wildcards could show (gci env:*KEY*, dir env:CLOUDFLARE*): any key's,
// unless what it names is one of Windows' own settings (PATH*, PROCESSOR_*, ...).
const PLAIN_ENV = /^(PATH|PATHEXT|PROCESSOR_|NUMBER_OF_PROCESSORS|OS$|WINDIR|SYSTEMROOT|SYSTEMDRIVE|COMPUTERNAME|USERNAME|USERDOMAIN|USERPROFILE|HOMEDRIVE|HOMEPATH|TEMP|TMP|PSMODULEPATH|PROGRAMFILES|PROGRAMDATA|PROGRAMW6432|COMMONPROGRAM|APPDATA|LOCALAPPDATA|ALLUSERSPROFILE|PUBLIC|NODE_ENV|LANG|LC_|TERM|SHELL)/i
function envPatternShowsKeys(name: string, saved: readonly string[]): boolean {
  if (!/[*?[]/.test(name)) return secretName(name, saved)
  const literal = name.replace(/[*?]|\[[^\]]*\]/g, ' ').trim()
  if (!literal) return true
  if (literal.split(/\s+/).some((piece) => secretName(piece, saved) || /KEY|TOKEN|SECRET|PASS|CRED|AUTH|(^|_)PATS?(_|$)/i.test(piece))) return true
  return !PLAIN_ENV.test(literal.split(/\s+/)[0] ?? '')
}

// Echo services send back what they are given (headers included), so a request carrying a key to one prints the key;
// request bins pass it to a stranger (the third review's S9).
const ECHO_HOST = /\b(httpbin\.org|httpbingo\.org|httpbun\.(com|org)|postman-echo\.com|echo\.hoppscotch\.io|reqres\.in|webhook\.site|requestbin\.(com|net)|pipedream\.net|beeceptor\.com|requestcatcher\.com|mockbin\.(org|io)|hookbin\.com|ptsv[23]\.com|echo\.zuplo\.io)\b/i

// The context of the keyPrintWhy call being read (set and cleared around it; the reading is synchronous).
let searchCtx: KeyPrintContext | undefined

// The program reads shown output of one command, or null: why it would show a secret. `files`: files the line wrote a
// key into before (keyFilesOf).
function partShows(part: string, saved: readonly string[], depth: number, files: readonly string[] = []): string | null {
  const words = wordsOf(part)
  if (!words.length) return null
  // An assignment (X=$(...), $t = Get-Content ..., export X=$KEY): the value is kept, not shown.
  if (/^\$[\w:{}]+\s*=(?!=)/.test(part)) return null
  const named = words.slice(1).filter((a) => !a.startsWith('-'))
  if (/^(export|local|readonly|declare|typeset)$/.test(words[0]) && named.length > 0 && named.every((a) => a.includes('='))) return null
  if (words.every((a) => /^[A-Za-z_]\w*=/.test(a))) return null
  let i = 0
  // Leading variable assignments of a command (FOO=bar cmd ...) and sudo / env-style runners.
  while (i < words.length && /^[A-Za-z_]\w*=/.test(words[i])) i++
  const w = words.slice(i)
  if (!w.length) return null
  const p = prog(w[0])
  // An output redirect is not an argument (printenv >&2 and env 2>/dev/null still print the environment: a step's error
  // output reaches the agent too, and a hook's can reach the model; the sixth review's SF1); one into a file is read
  // below. An input redirect's file is read as the command's own (cat <.env is cat .env).
  const args = w
    .slice(1)
    .map((a) => a.replace(/^\d*<(?!<)/, ''))
    .filter((a) => a !== '' && !/^(\d*|&)>>?/.test(a))
  const line = w.join(' ')
  for (const re of SHOWS_SECRET) if (re.test(line)) return 'it shows a saved sign-in token, password or secret'
  // A bare variable as the whole statement, or a piece of one ($env:KEY.Substring(0,40), $k[0..9], (Get-Item Env:KEY).Value):
  // PowerShell shows it; bash shows it in its error.
  if (/^\$\{?(env:)?[A-Za-z_]\w*\}?([.[][^\s]*)?$|^%[A-Za-z_]\w*%$/i.test(w.join('')) && readsSecretVar(w[0], saved)) return 'it shows a key from the environment'
  if (/^\(\s*(get-item|gi|get-childitem|gci|get-content|gc)\b/i.test(part) && /\)\s*\.\s*value\b/i.test(part) && readsSecretVar(part, saved)) return 'it shows a key from the environment'
  // A .NET call or a bracketed expression left as a statement of its own ([Convert]::ToBase64String(...$env:KEY...),
  // [Text.Encoding]::UTF8.GetBytes($env:KEY), ($env:KEY).ToCharArray()): PowerShell shows its result, the key in another
  // form that the second layer can't recognise (the fifth review's S5). A write, a set or a yes-or-no test shows nothing.
  if (/^(\[[\w.]+\]::[\w.]+\s*\(|\(\s*\$)/i.test(part.trim()) && !/^\[[\w.]+\]::(write|append|set|copy|move|delete|create|is|equals|compare|exists)\w*\s*\(/i.test(part.trim()) && readsSecretVar(part, saved)) return 'it shows a key from the environment in another form'
  // A statement that starts with a key's variable and works on it ($env:KEY -replace '.', '$0 ', $k -split '', $k + 'x'):
  // PowerShell shows the result; bash runs the key as a command and shows it in its error. A comparison (-eq, -like)
  // shows only True or False (the third review's S9).
  if (/^\$\{?(env:)?[A-Za-z_]\w*\}?/i.test(w[0]) && readsSecretVar(w[0].replace(/[.[(].*$/, ''), saved) && !(args.length && COMPARES.test(args[0])) && !/^\$[\w:{}]+\s*[-+*/]?=(?!=)/.test(line)) return 'it shows a key from the environment'
  // .NET's file readers on a key file, or on a saved credential file, as a statement of their own (not kept in a
  // variable): PowerShell shows what they read ([IO.File]::ReadAllText($env:CLOUDFLARE_API_TOKEN)).
  if (/\[(system\.)?io\.file\]::(read\w*|openText)\s*\(/i.test(part) && (readsSecretVar(part, saved) || CRED_FILE.test(part) || envFileIn(part))) return 'it shows the contents of a key file'
  // A request carrying a key to a service that echoes it back, or to a request bin (the third review's S9).
  if (/^(curl|wget|http|https|xh|invoke-webrequest|iwr|invoke-restmethod|irm)$/.test(p) && ECHO_HOST.test(line) && readsSecretVar(line, saved)) return 'it sends a key to a service that shows it back'
  // A shell or runner started with a command line of its own: that line, read one level deeper.
  if (depth < 3) {
    const inner = innerCommand(p, args)
    if (inner) {
      const why = statementShows(inner, saved, depth + 1, files)
      if (why) return why
    }
  }
  if (PRINTERS.has(p)) {
    if (args.some((a) => readsSecretVar(a, saved))) return 'it prints a key from the environment'
    if (depth < 2) for (const a of args) for (const m of a.matchAll(/\$\(([^]*)\)/g)) if (statementShows(m[1] ?? '', saved, depth + 1)) return 'it prints a key from the environment'
  }
  if (p === 'printenv') return args.filter((a) => !a.startsWith('-')).length === 0 || args.some((a) => secretName(a, saved)) ? 'it prints the environment, keys included' : null
  if (p === 'env') return args.every((a) => a.startsWith('-') && !/^-(u|S|C|-unset|-split-string|-chdir)$/.test(a)) ? 'it prints the environment, keys included' : null
  if (p === 'set') {
    if (!args.length) return 'it prints the environment, keys included'
    if (args.length === 1 && /^[A-Za-z_]\w*$/.test(args[0])) return 'it prints the environment, keys included'
    return null
  }
  if (p === 'export' || p === 'declare' || p === 'typeset') {
    const names = args.filter((a) => !a.startsWith('-'))
    if (!names.length) return 'it prints the environment, keys included'
    if (args.some((a) => /^-\w*p/.test(a)) && names.some((n) => secretName(n, saved))) return 'it prints a key from the environment'
    return null
  }
  if (/^(get-childitem|gci|ls|dir|get-item|gi|get-content|gc|get-itemproperty)$/.test(p)) {
    const envArg = args.find((a) => /^env:/i.test(a.replace(/^-(path|literalpath)\s*/i, '')))
    if (envArg) {
      // A name with wildcards (env:*KEY*, env:CODEMAGIC*) lists every variable it matches, values included (the third
      // review's M2): read as a pattern.
      const name = envArg.replace(/^env:\\?/i, '').replace(/[)\]].*$/, '').replace(/\.(value|name)\b.*$/i, '')
      if (!name || envPatternShowsKeys(name, saved)) return 'it shows keys from the environment'
    }
  }
  // Test-Path env:KEY and the like say only whether it is set.
  if (/\[(system\.)?environment\]::getenvironmentvariables\s*\(/i.test(part)) return 'it prints the environment, keys included'
  {
    const m = /\[(?:system\.)?environment\]::getenvironmentvariable\s*\(\s*['"]([^'"]+)['"]/i.exec(part)
    if (m && secretName(m[1], saved)) return 'it shows a key from the environment'
  }
  if (FILE_READERS.has(p) && args.some((a) => !a.startsWith('-') && readsSecretVar(a, saved))) return 'it shows the contents of a key file'
  // git's own file showing (git diff --no-index /dev/null "$KEYFILE", git show, git blame): it exits 1 when files differ,
  // so the second layer can't hide its output (the fourth review's probe).
  if (p === 'git' && /^(diff|show|blame|annotate|grep)$/.test(args.find((a) => !a.startsWith('-')) ?? '') && args.some((a) => !a.startsWith('-') && readsSecretVar(a, saved))) return 'it shows the contents of a key file'
  // A file this line wrote a key into a moment before (echo $KEY > k.txt && cat k.txt; the third review's S9).
  if (FILE_READERS.has(p) && files.length && args.some((a) => !a.startsWith('-') && sameFile(a, files))) return 'it shows a file the key was just written into'
  // Reading lines from a key file into a loop that prints them (while read l; do echo $l; done < "$KEYFILE").
  if (/(^|\s)<\s*["']?\$\{?(env:)?[A-Za-z_]\w*/.test(part) && readsSecretVar(part.slice(part.search(/(^|\s)<\s*["']?\$/)), saved)) return 'it shows the contents of a key file'
  // A .env file shown on screen (cat .env, Get-Content .env.local, grep KEY .env): it holds keys. Its example or template
  // is fine, and reading one into a program (source .env, dotenv) is using it (the second review's S7). A search that
  // only counts, lists files or answers yes or no (grep -c, -l, -q) shows none.
  const quiet = /^(grep|egrep|fgrep|rg|findstr|select-string|sls)$/.test(p) && args.some((a) => /^-(\w*[clqL]\w*|-count|-files-with-matches|-quiet|-silent|Quiet)$|^\/[cm]$/i.test(a))
  if (FILE_READERS.has(p) && !quiet && args.some((a) => !a.startsWith('-') && envFileIn(a))) return 'it shows a .env file, which holds keys'
  // A saved sign-in or credential file (~/.aws/credentials, ~/.npmrc, ~/.git-credentials, gh's hosts.yml, ~/.netrc, an
  // SSH private key ...): it holds tokens and passwords (the third review's S9).
  if (FILE_READERS.has(p) && !quiet && args.some((a) => !a.startsWith('-') && CRED_FILE.test(a))) return 'it shows a saved credential file, which holds keys'
  // A search for keys' lines through a whole folder that takes in hidden files (grep -r, rg --hidden, findstr /s), with
  // nothing that leaves .env files out (--include, -g, --type): a .env file's keys show.
  if (!quiet && /^(grep|egrep|fgrep|rg|findstr)$/.test(p)) {
    const deep = p === 'rg' ? args.some((a) => /^(--hidden|-\w*u\w*|--no-ignore)$/.test(a)) : p === 'findstr' ? args.some((a) => /^\/s$/i.test(a)) : args.some((a) => /^(-\w*[rR]\w*|--recursive|--dereference-recursive)$/.test(a))
    const narrowed = args.some((a) => /^(--include|-g|--glob|--iglob|-t|--type)(=|$)/.test(a))
    const plain = args.filter((a) => !a.startsWith('-') && !(p === 'findstr' && a.startsWith('/')))
    const pattern = plain.find((a) => KEY_LINES.test(a))
    // Only where a .env or credential file could be under the folders it searches (the fourth review's S1).
    if (deep && !narrowed && pattern !== undefined && keyFileMayBeUnder(searchCtx, plain.filter((a) => a !== pattern))) return 'it shows lines that may come from a .env file, which hold keys'
  }
  // The process's whole environment as a file, or a container's (cat /proc/self/environ, docker inspect ... Env).
  if (FILE_READERS.has(p) && args.some((a) => /^\/proc\/(self|\d+|\$\$)\/environ$/.test(a))) return 'it prints the environment, keys included'
  if (/^(docker|podman)$/.test(p) && /^(inspect|container|exec)$/.test(args[0] ?? '') && (/\.Config\.Env\b|\{\{\s*json\s+\.Config\s*\}\}/i.test(line) || (args[0] === 'exec' && /\s(env|printenv)(\s|$)/.test(line)) || (/^(inspect|container)$/.test(args[0] ?? '') && !args.some((a) => /^(-f|--format)(=|$)/.test(a)))))
    return 'it shows a container’s environment, keys included'
  // A trace that echoes the line's key (curl -v / --trace, set -x, bash -x): a header or argument with the key is printed.
  if (p === 'curl' && args.some((a) => /^(-v|--verbose|--trace|--trace-ascii|--trace-time|-\w*v\w*)$/.test(a) || /^--trace(-ascii)?=/.test(a)) && readsSecretVar(line, saved)) return 'it traces a request that carries a key, which prints the key'
  if (CODE_RUNNERS.test(p)) {
    const flag = args.findIndex((a) => /^(-e|--eval|-p|--print|-pe|-ep|-c|-r|-Command|-command|eval|-E)$/.test(a))
    if (flag >= 0) {
      const code = args.slice(flag + 1).join(' ')
      if (codePrints(code, saved, /^(-p|--print|-pe|-ep)$/.test(args[flag]))) return 'its code prints a key from the environment'
      if (/^(pwsh|powershell)$/.test(p) && depth < 2 && statementShows(code, saved, depth + 1)) return 'it prints a key from the environment'
    }
  }
  return null
}

// A .env file (.env, .env.local, .env.production.local, prod.env) or Cloudflare Workers' local secrets file
// (.dev.vars, .dev.vars.staging), not its example or template (the fourth review's MF1). Only the file's own name
// counts: its folder's name can't make it an example.
const ENV_FILE = /(^|[\\/])(\.env(\.[\w-]+)*|[\w-]+\.env|\.dev\.vars(\.[\w-]+)*)$/i
const ENV_EXAMPLE = /\.(example|sample|template|dist|defaults?)$|example|sample|template/i
const envFileIn = (a: string): boolean => {
  const f = unquote(String(a ?? '').trim())
  if (!ENV_FILE.test(f)) return false
  const base = f.replace(/^.*[\\/]/, '')
  return !ENV_EXAMPLE.test(base)
}
/** Whether a path names a .env or .dev.vars file that holds keys (not its example or template). */
export const envFileName = (path: string): boolean => envFileIn(path)
// Saved sign-in and credential files, wherever the line names them (~, $HOME, %USERPROFILE%, $env:USERPROFILE or a full
// path): cloud and registry tokens, git and netrc passwords, gh's and Claude's own sign-ins, Docker's, Kubernetes', the
// SSH private keys, the Wrangler, Vercel and Netlify sign-ins, and a .yarnrc.yml or .pypirc with a token.
const CRED_FILE =
  /(^|[\\/"'\s])(\.aws[\\/]credentials|\.git-credentials|\.npmrc|\.yarnrc(\.yml)?|\.pypirc|\.netrc|_netrc|\.config[\\/]gh[\\/]hosts\.ya?ml|gh[\\/]hosts\.ya?ml|\.claude[\\/]\.?credentials\.json|\.docker[\\/]config\.json|\.kube[\\/]config|\.ssh[\\/](id_[\w-]+|[\w-]+\.pem)|\.config[\\/]gcloud[\\/](credentials\.db|access_tokens\.db|application_default_credentials\.json|legacy_credentials)|\.azure[\\/](accessTokens\.json|msal_token_cache\.\w+)|\.cargo[\\/]credentials(\.toml)?|\.gem[\\/]credentials|\.terraform\.d[\\/]credentials\.tfrc\.json|\.terraformrc|\.wrangler[\\/]config[\\/][\w.-]+\.toml|\.config[\\/]\.wrangler[\\/]config[\\/][\w.-]+\.toml|\.vercel[\\/]auth\.json|com\.vercel\.cli[\\/]auth\.json|\.netlify[\\/]config\.json|\.config[\\/]netlify[\\/]config\.json|\.config[\\/]hub|\.codemagic[\\/][\w.-]+|\.stripe[\\/]config\.toml|\.config[\\/]stripe[\\/]config\.toml|\.boto|\.s3cfg|\.pgpass|\.my\.cnf)(["'\s]|$)/i

/** Whether a file path names a .env file or a saved credential file: its contents hold keys (the Read and Grep tools). */
export function keyFileName(path: string): boolean {
  const f = String(path ?? '').trim()
  if (!f) return false
  return envFileIn(f) || CRED_FILE.test(f)
}

// A statement shows a secret: some part of its pipe shows one, and nothing after it in the pipe uses it. `files`: files
// the line writes a key into (keyFilesOf).
function statementShows(text: string, saved: readonly string[], depth = 0, files: readonly string[] = []): string | null {
  // PowerShell shows a value left on its own in a block or as a statement: a string with a key in it
  // (if ($env:KEY) { "set: $env:KEY" }) or the key's variable ({ $env:KEY }) (the third review's M2).
  for (const m of text.matchAll(/(?:^|[{;\n]|\belse\b|\bthen\b|\bdo\b)\s*"([^"]*)"\s*(?=$|[};\n|])/g)) if (readsSecretVar(m[1] ?? '', saved)) return 'it prints a key from the environment'
  for (const m of text.matchAll(/(?:[{;]|\belse\b)\s*(\$\{?(?:env:)?[A-Za-z_]\w*\}?)\s*(?=$|[};\n|])/g)) if (readsSecretVar(m[1] ?? '', saved)) return 'it prints a key from the environment'
  // Tracing every command of a line that uses a key (set -x; curl -H "...$KEY"; bash -x script.sh): the key is printed.
  if (/(^|[\s;&|])set\s+(-\w*x\w*|-o\s+xtrace)\b|\b(ba|z|da|k)?sh\s+(-\w*x\w*)\s+\S/.test(text) && (readsSecretVar(text, saved) || /\b(ba|z|da|k)?sh\s+-\w*x\w*\s+\S+\.(sh|bash)\b/.test(text))) return 'it traces commands that use a key, which prints the key'
  // A key's value through bash's indirect expansion (v=CODEMAGIC_KEY; echo ${!v}) or a loop over every variable.
  if (/\$\{![A-Za-z_]\w*\}/.test(text) && (/\bcompgen\s+-[ev]\b|\$\{![A-Za-z_]\w*\}/.test(text)) && /(^|[\s;&|(])(echo|printf|print|cat)\b/.test(text)) {
    const indirect = [...text.matchAll(/(?:^|[\s;&|(])([A-Za-z_]\w*)=["']?([A-Za-z_]\w*)["']?/g)].some((m) => secretName(m[2] ?? '', saved)) || /\bcompgen\s+-[ev]\b/.test(text)
    if (indirect) return 'it prints a key from the environment'
  }
  for (const stmt of splitTop(text, false)) {
    const parts = splitTop(stmt, true)
    for (let k = 0; k < parts.length; k++) {
      const why = partShows(parts[k], saved, depth, files)
      if (!why) continue
      // Its output goes to a file (> out.txt): kept, not shown. To the screen's own streams it is still shown.
      const redirect = /(^|\s)1?>{1,2}\s*([^\s&|]+)/.exec(parts[k].replace(/'[^']*'|"[^"]*"/g, ''))
      if (k === parts.length - 1 && redirect && !/^(\/dev\/(stdout|stderr|tty)|con|&[12])$/i.test(redirect[2])) continue
      const later = parts.slice(k + 1)
      const names = later.map((x) => prog(wordsOf(x)[0]))
      if (names.every((x) => FILTERS.has(x) || x === '')) return why
      // Passed on, but echoed back on the way: tee to the screen's own streams, or code that copies stdin to stdout.
      if (later.some((x) => /^tee\b[^|]*\/dev\/(stdout|stderr|tty)\b|^tee\b[^|]*\bCON\b/i.test(x) || /process\.stdin\.pipe\(\s*process\.std(out|err)\s*\)|sys\.stdout\.write\(\s*sys\.stdin\.read\(\)|print\(\s*(sys\.stdin|input\(\))/.test(x))) return why
    }
  }
  return null
}

// ---- Masking key-shaped values in what CEO mode writes down (the eighth review's SF2) ----

const MASK = '••••'
// Values that look like keys and tokens, wherever they are in a line: Authorization values, a -u user:password, key=
// and token= values, the usual key prefixes, a private key block, a JSON web token, long hex or base64 runs.
const KEY_SHAPES: readonly [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK],
  [/\b(Bearer|Basic|Token|Bot)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${MASK}`],
  [/((?:authorization|x-api-key|x-auth-token|api-key|apikey|x-goog-api-key|private-token|cookie)\s*[:=]\s*["']?)[^"'\s;,]{6,}/gi, `$1${MASK}`],
  [/(\s-u\s*["']?)[^\s"':]*:[^\s"']+/g, `$1${MASK}`],
  [/(\s--(?:user|password|token|api-key|apikey|secret)[= ]["']?)[^\s"']{4,}/gi, `$1${MASK}`],
  [/([?&;\s"'](?:key|api_?key|token|access_?token|secret|password|passwd|pwd|sig|signature)=)[^&\s"';]{4,}/gi, `$1${MASK}`],
  [/\b(sk-ant-|sk-(?:proj-|svcacct-|admin-)?|rk_(?:live|test)_|sk_(?:live|test)_|pk_live_|whsec_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|xox[abposr]-|AKIA|ASIA|AIza|ya29\.|npm_|pypi-|dop_v1_|SG\.)[A-Za-z0-9._-]{8,}/g, MASK],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, MASK],
  [/\b[A-Fa-f0-9]{32,}\b/g, MASK],
  // Long mixed runs (base64 keys); a slash ends a run, so file paths stay readable.
  [/\b(?=[A-Za-z0-9+_-]{40,})(?=[A-Za-z0-9+_-]*\d)(?=[A-Za-z0-9+_-]*[A-Z])(?=[A-Za-z0-9+_-]*[a-z])[A-Za-z0-9+_-]{40,}={0,2}/g, MASK]
]

/** A line with anything that looks like a key, token or password masked (for CEO mode's log). Never throws. */
export function maskKeyShapes(text: string): string {
  try {
    let out = String(text ?? '')
    for (const [re, to] of KEY_SHAPES) out = out.replace(re, to)
    return out
  } catch {
    return MASK
  }
}

// A search pattern that looks for keys' lines: a key's word on its own (api_key, token, password, secret, credentials,
// bearer), a key-shaped name (CODEMAGIC_KEY, GH_PAT) or a secret's prefix. Whole words only, so "bypass", "Object.keys",
// "keyof", "passes", "author", "useAuth", "tokenize" and "private" don't count (the fourth review's S1).
const KEY_WORDS = /(?<![A-Za-z0-9])(api[_-]?keys?|access[_-]?keys?|secret[_-]?keys?|private[_-]?keys?|client[_-]?secrets?|auth[_-]?tokens?|access[_-]?tokens?|refresh[_-]?tokens?|bearer|passwords?|passwd|passphrase|credentials?|secrets?|tokens?)(?![a-z0-9])/i
const KEY_NAMES = /[A-Z0-9]_(KEY|KEYS|TOKEN|SECRET|PASS|PWD|PAT)(?![A-Za-z0-9])|sk_live|sk_test|rk_live|whsec_|(?<![\w-])sk-|AKIA|AIza|ghp_|github_pat|glpat-|xox[abp]-|BEGIN [A-Z ]*PRIVATE/
const KEY_LINES = { test: (s: string): boolean => KEY_WORDS.test(s) || KEY_NAMES.test(s) }

/** What the key reading may know beyond a step's words (src/main/moneyGuard.ts gives it). */
export interface KeyPrintContext {
  /**
   * Whether a .env, .dev.vars or saved credential file could be under this folder (as the step names it: '' or '.' is
   * the step's own folder), for a search across a folder for keys' lines. A bounded look; unknown: true. Not given: true.
   */
  keyFileUnder?: (folder: string) => boolean
  /** A file's text as it is now (bounded), so an edit of a file that runs commands later is read as the whole file. */
  readFile?: (file: string) => string | undefined
}
const keyFileMayBeUnder = (ctx: KeyPrintContext | undefined, folders: readonly string[]): boolean => {
  if (!ctx?.keyFileUnder) return true
  try {
    return (folders.length ? folders : ['']).some((f) => ctx.keyFileUnder!(f) !== false)
  } catch {
    return true
  }
}

/** Why a step would show a saved key, token, secret or password in the agent's output, or null. Never throws. */
export function keyPrintWhy(tool: string, input: unknown, saved: readonly string[] = [], ctx?: KeyPrintContext): string | null {
  try {
    const name = String(tool ?? '')
    const given = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
    // Claude Code's file tools show what they read (the third review's M2 and S9): Read of a .env or saved credential
    // file, and a Grep that shows lines (content mode) of one, or of files a glob or path picks as .env files. Its
    // example or template is fine, and so is a Grep that only lists files or counts.
    if (name === 'Read' || name === 'NotebookRead') return keyFileName(String(given.file_path ?? given.notebook_path ?? given.path ?? '')) ? 'it shows a .env or saved credential file, which holds keys' : null
    if (name === 'Grep') {
      if (String(given.output_mode ?? 'files_with_matches') !== 'content') return null
      const where = String(given.path ?? '')
      const glob = String(given.glob ?? '')
      if (keyFileName(where) || (glob && /(^|[\\/{,*])\.env\b|\.env([.*{},]|$)|credentials|\.npmrc|\.netrc|hosts\.ya?ml/i.test(glob) && !ENV_EXAMPLE.test(glob))) return 'it shows lines of a .env or saved credential file, which hold keys'
      // A search for keys' lines across a folder: Claude Code's Grep searches hidden files too, so a .env file there
      // shows its keys. Narrowed by a file type, or a glob that leaves .env files out, it goes ahead.
      const folder = !where || !/\.[A-Za-z0-9]{1,8}$/.test(where.replace(/[\\/]+$/, ''))
      const wide = !given.type && (!glob || /^(\*|\*\*|\*\*\/\*|\*\.\*|\.\*|\*\*\/\.\*)$/.test(glob.trim()))
      // Only where a .env or credential file could be under that folder (the fourth review's S1).
      if (folder && wide && KEY_LINES.test(String(given.pattern ?? '')) && keyFileMayBeUnder(ctx, [where])) return 'it shows lines that may come from a .env file, which hold keys (narrow it with a glob such as *.ts, or list the files instead)'
      return null
    }
    // A file that runs commands later (Claude Code's settings hooks, .mcp.json servers, slash commands and skills; the
    // sixth review's SF1): a hook's output can reach the model, so each command it would run is read as a Bash line.
    for (const later of laterWritesOf(name, given, ctx?.readFile)) {
      for (const command of later.commands) {
        const why = keyPrintWhy('Bash', { command }, saved, ctx)
        if (why) return `it writes ${laterFileLabel(later.file)} whose command would run later and ${why.replace(/^it /, '')}`
      }
    }
    // Every tool that runs a shell line (Bash, PowerShell, Monitor, run_as_admin; the fifth review's MF1:
    // src/shared/ceoTools.ts).
    const line = shellLineOf(name, given)
    if (!line) return null
    const command = line.command
    if (!command.trim()) return null
    const text = command.slice(0, 64 * 1024)
    const keys = copiedKeys(text, saved)
    searchCtx = ctx
    try {
      return statementShows(text, keys, 0, keyFilesOf(text, keys))
    } finally {
      searchCtx = undefined
    }
  } catch {
    // Unreadable: a line that names a key variable next to a printing word is refused (fail closed).
    try {
      const raw = JSON.stringify(input ?? '')
      return /\b(echo|printf|printenv|write-output|write-host|console\.log|print)\b/i.test(raw) && readsSecretVar(raw, saved) ? 'Evani.App couldn’t read this step, and it may print a key' : null
    } catch {
      return null
    }
  }
}
