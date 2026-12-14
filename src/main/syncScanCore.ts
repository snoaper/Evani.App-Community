// Project sync's content scan (docs/sync-with.md section 4; the Evani Bible's SAFE-41): does a file's content hold a
// key, a token or a password, in whatever form it is written or packed away? This file is everything the reader
// runs (syncReader.ts, a process of its own: syncReaderCore.ts says why), and nothing else: patterns, what a name
// says, values written another way, and looking inside files that pack their text away (zip, gzip, PDF, Office,
// RTF, through syncDocTextCore.ts). It lists no folder, opens no file, starts no program and uses no package:
// Node's own zlib only. The transfer policy that asks it is syncScreenCore.ts. Electron-free;
// tests/syncScreen.test.mjs, tests/syncReader.test.mjs.
//
// Evani.App's own process never runs inspect or scanContent on a file (review 3, MF-1), and since review 4 (SF-2)
// no pattern over the texts that travel as messages either (answers, reports, prompts): the reader makes the list
// of cuts (redactCuts) and Evani.App only cuts (syncRedactCore.ts).
//
// The secret patterns are adapted from gitleaks' default rules (https://github.com/gitleaks/gitleaks,
// config/gitleaks.toml), MIT License, Copyright (c) 2019 Zachary Rice. Adapted, not copied whole: JavaScript
// regular expressions, a smaller set, and a stricter generic rule so ordinary code is not dropped. No code from
// Mutagen, Syncthing, Zed or DevPod is used.

import zlib from 'node:zlib'
import { applyCuts, removedMark, type TextCut } from '../shared/projectSync'
import { OverBudget, READ_BYTES, READ_PARTS, looksXml, newBudget, pdfText, rtfText, spend, take, xmlText, type Budget } from './syncDocTextCore'

// ---- Secrets in the content (adapted from gitleaks, MIT; see the top of this file) ----

interface SecretRule {
  id: string
  re: RegExp
  entropy?: number // the captured value must have at least this much (Shannon, bits a character)
}

// Every count in these patterns has an upper end (review 3, SF-4): a pattern with "{24,}" ran out of stack on a run
// of 5.5 MB (an inline picture), while "+", "*" and "{24,400}" never do.
const SECRET_RULES: SecretRule[] = [
  { id: 'private-key', re: /-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----/ },
  { id: 'aws-access-key', re: /\b((?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16})\b/, entropy: 3 },
  { id: 'github-token', re: /\b(gh[pousr]_[0-9a-zA-Z]{36})\b/, entropy: 3 },
  { id: 'github-fine-grained-token', re: /\b(github_pat_\w{82})\b/, entropy: 3 },
  { id: 'gitlab-token', re: /\b(gl(?:pat|dt|rt|ptt)-[\w-]{20,400})/, entropy: 3 },
  { id: 'anthropic-key', re: /\b(sk-ant-(?:api|admin|oat|sid)\d{2}-[A-Za-z0-9_-]{60,400})/ },
  { id: 'openai-key', re: /\b(sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,400}|sk-[a-zA-Z0-9]{20}T3BlbkFJ[a-zA-Z0-9]{20})\b/ },
  { id: 'google-api-key', re: /\b(AIza[\w-]{35})(?![\w-])/, entropy: 3 },
  { id: 'google-oauth-secret', re: /\b(GOCSPX-[\w-]{28})\b/ },
  { id: 'slack-token', re: /\b(xox[abeoprs]-(?:\d{1,40}-){1,8}[0-9A-Za-z-]{10,400})/ },
  { id: 'slack-webhook', re: /hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9+/]{40,400}/ },
  { id: 'stripe-key', re: /\b((?:sk|rk)_(?:test|live|prod)_[a-zA-Z0-9]{16,99})\b/, entropy: 2 },
  { id: 'npm-token', re: /\b(npm_[a-zA-Z0-9]{36})\b/, entropy: 2 },
  { id: 'pypi-token', re: /\b(pypi-AgEIcHlwaS5vcmc[\w-]{50,1000})/ },
  { id: 'sendgrid-key', re: /\b(SG\.[\w-]{16,32}\.[\w-]{16,64})\b/ },
  { id: 'huggingface-token', re: /\b(hf_[a-zA-Z]{34})\b/, entropy: 2 },
  { id: 'digitalocean-token', re: /\b(do[opr]_v1_[a-f0-9]{64})\b/ },
  { id: 'cloudflare-token', re: /\b(cf(?:k|ut|at)_[A-Za-z0-9_-]{40,400})\b/ },
  { id: 'azure-client-secret', re: /(?:^|[\s'"=:])([a-zA-Z0-9_~.]{3}\dQ~[a-zA-Z0-9_~.-]{31,34})(?:$|[\s'";,])/, entropy: 3 },
  { id: 'jwt', re: /\b(ey[a-zA-Z0-9]{17,4000}\.ey[a-zA-Z0-9/_-]{17,8000}\.[a-zA-Z0-9/_-]{10,4000}={0,2})/, entropy: 3 },
  { id: 'password-in-url', re: /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@'"<>]{1,64}:([^\s/:@'"<>${}]{6,128})@[\w.-]+/i, entropy: 2.5 }
]

// gitleaks' generic rule, made stricter: a name that says key, token, secret or password, then a quoted value (or
// an unquoted one on a KEY=value line) of 16 characters or more with letters and digits and high entropy.
const GENERIC_QUOTED = /(?:access|auth|api|credential|creds|passw(?:or)?d|secret|token|private)[\w.-]{0,24}['"]?\s{0,3}(?:=|:|=>|:=)\s{0,3}(['"`])([A-Za-z0-9+/_=.-]{16,200})\1/gi
const GENERIC_ENV = /^[ \t]*(?:export[ \t]+)?[A-Z][A-Z0-9_]{0,60}(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|CREDENTIALS?)[A-Z0-9_]{0,20}[ \t]*=[ \t]*["']?([A-Za-z0-9+/_=.-]{16,200})["']?[ \t]*$/gm
const PLACEHOLDER = /(example|sample|dummy|placeholder|changeme|change_me|your[-_]|xxxx|0000000|1234567|abcdef|test[-_]?(key|token|secret)|fake|redacted|todo|\.\.\.|process\.env|import\.meta|\$\{|<[a-z_ -]+>|^[a-z]+([._-][a-z]+)*$)/i
// The same without its last form (letters only, or words joined by . _ -): the words that mark a stand-in value.
const PLACEHOLDER_MARK = /(example|sample|dummy|placeholder|changeme|change_me|your[-_]|xxxx|0000000|1234567|abcdef|test[-_]?(key|token|secret)|fake|redacted|todo|\.\.\.|process\.env|import\.meta|\$\{|<[a-z_ -]+>)/i

// The same idea for the forms settings files use (review 2, MF-3): `name: value`, `name=value`, `name = value`,
// `"name": "value"`, `name => 'value'`, in any letter case, with or without quotes, after a name that holds one of
// these words. Compose and YAML (`POSTGRES_PASSWORD: …`, `- POSTGRES_PASSWORD=…`), Java properties
// (`spring.datasource.password=…`), INI (`password = …`), JSON, and what a connection string is made of
// (`…;Password=…;`, `?password=…&`).
const KEY_WORD =
  'passw(?:or)?d|passwd|pwd|passphrase|secret|token|api[_.-]?key|app[_.-]?key|access[_.-]?key|account[_.-]?key|private[_.-]?key|auth[_.-]?key|master[_.-]?key|signing[_.-]?key|encryption[_.-]?key|credentials?|conn(?:ection)?[_.-]?str(?:ing)?'
const VALUE = `(?:"([^"\\s]{6,300})"|'([^'\\s]{6,300})'|\`([^\`\\s]{6,300})\`|([^\\s"'\`,;&|(){}\\[\\]<>]{6,300})(?=$|[\\s"'\`,;&|)}\\]<]))`
const KEYED = new RegExp(`(${KEY_WORD})([A-Za-z0-9_-]{0,20})["'\\]]{0,2}[ \\t]{0,3}(?:=>|:=|=|:)[ \\t]{0,3}${VALUE}`, 'gim')
// <password>value</password>, as Maven's and other XML settings write it.
const KEYED_XML = new RegExp(`<[\\w:.-]{0,40}?(${KEY_WORD})([A-Za-z0-9_-]{0,20})>[ \\t]*([^<\\s]{6,300})[ \\t]*</`, 'gi')
const KEY_TAIL = new RegExp(`(?:${KEY_WORD})[A-Za-z0-9_-]{0,20}$`, 'i') // a name that ends as KEYED's names do
// Any name, whole, then a value (review 3, MF-2): what the name says is worked out from its parts (nameClass), so
// `SMTP_PASS`, `"pass"`, `db_pw` and `hmac_key` are names too.
const NAMED = new RegExp(`(?<![A-Za-z0-9_.$-])(["']?)([A-Za-z_][A-Za-z0-9_.-]{0,80})\\1["'\\]]{0,2}[ \\t]{0,3}(?:=>|:=|=|:)[ \\t]{0,3}${VALUE}`, 'gm')
// A settings file's own line, `name = value` or `name: value`, with the value running to the end of the line or to
// a comment (review 3, SF-1): a sign in the value (& ; , | < >) cuts nothing off.
const LINE = /^[ \t]*(?:(?:-|export|set|setx|SET|env)[ \t]+|\$env:)?(["']?)([A-Za-z_][A-Za-z0-9_.-]{0,80})\1[ \t]{0,3}[=:][ \t]{0,3}(\S{6,400})(?=[ \t]*\r?$|[ \t]+(?:#|;|\/\/))/gm
// `Authorization: Bearer …` in a request file, a header list or a curl command; `Bearer …` anywhere.
const AUTH_HEADER = /\b(?:proxy-)?authorization["']?[ \t]{0,3}[:=][ \t]{0,3}["'`]?[ \t]{0,3}(bearer|basic|token|apikey|api-key|digest)[ \t]{1,3}([^\s"'`<>]{8,2048})/gi
const BEARER = /\bbearer[ \t]{1,3}([A-Za-z0-9+/_=.~-]{16,2048})/gi
// curl's `-u user:password`, and `--password value` on any command line.
const CURL_USER = /\bcurl\b(?:[^\r\n\\]|\\\r?\n|\\.){0,600}?[ \t](?:-u|--user|--proxy-user)(?:[ \t]{1,3}|=)["']?[^\s:"'$]{1,64}:([^\s"'`]{6,300})/g
const PASS_FLAG = /(?:^|[ \t])--(?:[a-z0-9]{1,20}-){0,3}(?:password|passwd|passphrase|pass|pwd)(?:[ \t]{1,3}|=)(["']?)([^\s"'`]{6,300})\1/gim
// A value that stands for one filled in elsewhere: a template, a reference, an empty word.
const TEMPLATE = /\$\{|\$\(|\{\{|<%|%[A-Za-z_]\w*%|^@[\w.-]+@$|^ENC[[(]|^vault:|^\*+$|^(?:null|none|nil|true|false|undefined|empty|todo|tbd|n\/a|string|number|boolean)$/i
// An address, not a value (a password inside an address has its own rule).
const ADDRESS = /^(?:[a-z][a-z0-9+.-]{1,20}:\/\/|arn:)/i
// "arn:aws:secretsmanager:eu-west-2:…": the name of a place in a cloud account, where "secret" is part of a
// service's name and what follows is a region and an account, not a value.
const ARN_BEFORE = /arn:[\w-]*:$/i
// "publicKeyToken=…", "public_key: …": what is public is no secret.
const PUBLIC_BEFORE = /public[\w.-]{0,6}$/i
// What example and test passwords are made of.
const DUMMY = /pass|p@ss|pa\$\$|word|w0rd|admin|test|secret|qwert|letmein|welcome|change|demo|user|guest|root|foo|bar|hello|sample|example|dummy|fake|abc|xyz|1234|0000|1111|aaaa|\*{3}|x{3}|\.{3}/i
const LONG_CHARS = /^[A-Za-z0-9+/_=.\-~!@#$%^&*:]+$/

export function entropy(s: string): number {
  if (!s) return 0
  const counts = new Map<string, number>()
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1)
  let h = 0
  for (const n of counts.values()) {
    const p = n / s.length
    h -= p * Math.log2(p)
  }
  return h
}

const mixed = (v: string) => /[A-Za-z]/.test(v) && /\d/.test(v)
// How many kinds of character a value has: small letters, capitals, digits, signs.
const kinds = (v: string): number => Number(/\p{Ll}/u.test(v)) + Number(/\p{Lu}/u.test(v)) + Number(/\d/.test(v)) + Number(/[!-/:-@[-`{-~]/.test(v))
// A value that is a name for something, not a key: two or more plain words (one case each, at most four digits
// after them) or short numbers, joined by . _ - / : or @ (`postgres-credentials-prod-2024`,
// `NPM_RELEASE_2024_STABLE`, `data.aws_ssm_parameter.item_v2.value`, `string.s2.delim`). A random value has no
// such shape: measured on made-up values in five alphabets, none was taken for a name (an earlier, looser test of
// "made of words" passed up to 60% of random capital-letter values, so it was dropped).
const NAME_PIECE = /^(?:(?:[a-z]+|[A-Z]+|[A-Z][a-z]+)\d{0,4}|\d{1,4})$/
export function nameLike(v: string): boolean {
  const pieces = v.split(/[._\-/:@]+/).filter(Boolean)
  return pieces.length >= 2 && pieces.every((p) => NAME_PIECE.test(p))
}

// How common each pair of letters is in written words, one digit a pair: 0 (hardly ever) to 9 (very common). Row:
// the first letter, a to z; column: the second. Counted once over this repository's own notes (docs/*.md, 2.2
// million pairs) and kept here as data; nothing is read at run time.
const LETTER_PAIRS =
  '05660460604758060767542160' + // a
  '40005000400520400440500010' + // b
  '60406007406500710526300020' + // c
  '61148020601321510360200030' + // d
  '73786532302757264886275640' + // e
  '50005400600300600504400000' + // f
  '50007024500204400440300000' + // g
  '70009000600000600513200020' + // h
  '34656450001758640567150302' + // i
  '00004000000000500040100000' + // j
  '20006200400003010042000000' + // k
  '61067300700600640254411060' + // l
  '62107000540140650030300000' + // m
  '50688370603504630167320030' + // n
  '45563440444668660856757210' + // o
  '60146004500510560645400030' + // p
  '00000000000100002000400000' + // q
  '60669030606243710466641060' + // r
  '60517006605123540568504120' + // s
  '70408209700420720674503040' + // t
  '34354030500546050566000000' + // u
  '60007000600000200000000000' + // v
  '50005006600006600340000000' + // w
  '20103000200000030004000000' + // x
  '00003010100111420042000000' + // y
  '00002000000000000000000000' // z
// Letters that are no words (review 2, MF-3: a made-up value that happens to hold no digit is a password all the
// same). The mean of the table over the value's pairs of neighbouring letters, a small letter followed by a capital
// left out (that is where one word of a name ends and the next begins). Words and names made of words score 5 or
// more; letters picked at random score about 2. Measured with the cut at 4.2: of made-up values of 16 letters or
// more 98.7% and up are called random (12 to 15 letters: 97%), of 21,000 names from this repository's source 0.05%
// (an extension's id, rows of the alphabet).
export function randomLetters(v: string): boolean {
  let sum = 0
  let pairs = 0
  for (let i = 0; i + 1 < v.length; i++) {
    const a = v.charCodeAt(i)
    const b = v.charCodeAt(i + 1)
    const small = a >= 97 && a <= 122
    const capital = b >= 65 && b <= 90
    if (!(small || (a >= 65 && a <= 90)) || !(capital || (b >= 97 && b <= 122))) continue
    if (small && capital) continue
    sum += LETTER_PAIRS.charCodeAt(((a | 32) - 97) * 26 + ((b | 32) - 97)) - 48
    pairs++
  }
  return pairs >= 8 && sum / pairs < 4.2
}
const lettersIn = (v: string): number => v.replace(/[^A-Za-z]/g, '').length

// ---- What a name says (review 3, MF-2 and SF-1) ----

// A name's parts, in small letters: `RABBITMQ_DEFAULT_PASS`, `SmtpPassword`, `db.password`, `hmac-key`.
const nameParts = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
const words = (list: string): Set<string> => new Set(list.split(' '))
// "pass" and "pw" written onto a word that is commonly before them (dbpass, smtppw); never "bypass" or "compass".
const PW_GLUED = /^(?:user|usr|db|smtp|mail|imap|pop|ftp|sftp|ssh|admin|root|my|mysql|pg|redis|mongo|rabbit|mq|api|app|auth|login|ldap|proxy|http|basic|store|keystore|truststore|vault|master|sudo|wifi|vpn|svc|service|sys|system|default|new|old)(?:pass|pw|pwd)$/
// A part after "password" that says the name is about a password, not one itself: passwordHint, password_file.
const DESCRIBES = words(
  'field file path dir hint label strength encoder encoding policy length len min max minimum maximum regex regexp pattern type input placeholder error errors message msg text title required expiry expires expiration expire ttl age reset url uri link name id key ref env var variable prompt help description desc enabled disabled column attribute attr param parameter header selector class style icon rule rules validator validation check strategy manager service provider store storage hasher hash algorithm algo format mode option options config settings changed updated at date time history count attempts visible show toggle form screen page view modal dialog button dto schema model entity table mismatch invalid wrong incorrect missing weak short long complexity requirement requirements protected less based auth authentication grant flow changer change changing forgot forgotten lost recovery recover request response handler callback event'
)
// A part after it that only says which password: DB_PASSWORD_PROD, password2, passwordConfirm.
const QUALIFIES = words('prod production dev development staging stage test qa uat local live main primary secondary backup default new old current plain plaintext raw clear value confirm confirmation repeat again admin root user ro rw read write db app api')
// What makes a name ending in "key" the name of a secret one.
const SECRET_KEY = words('hmac secret api private priv access signing sign encryption encrypt enc auth master license licence aes rsa ssh jwt session shared consumer client webhook deploy app account service crypt crypto cipher token')

// What kind of name it is. 'pw-exact': it names a password (password, DB_PASSWORD_PROD, smtp_pass, db_pw).
// 'pw-other': a password word with another word after it. 'pw-label': it is about a password (passwordHint).
// 'key': a secret key (hmac_key). 'plain-key': any other name ending in "key". null: none of these.
type NameClass = 'pw-exact' | 'pw-other' | 'pw-label' | 'key' | 'plain-key'
export function nameClass(name: string): NameClass | null {
  if (!/pass|pw|key/i.test(name)) return null
  const t = nameParts(name)
  for (let i = 0; i < t.length; i++) {
    const strong = /passw(?:or)?d|passphrase|passcode/.test(t[i]) || t[i] === 'pwd'
    const weak = t[i] === 'pass' || t[i] === 'pw' || PW_GLUED.test(t[i])
    if (!strong && !weak) continue
    const after = t.slice(i + 1)
    if (after.some((x) => DESCRIBES.has(x))) return strong ? 'pw-label' : null
    if (after.every((x) => QUALIFIES.has(x) || /^\d+$/.test(x))) return 'pw-exact'
    return strong ? 'pw-other' : null
  }
  if (t.length && t[t.length - 1] === 'key' && !t.includes('public') && !t.includes('pub')) return t.some((x) => SECRET_KEY.has(x)) ? 'key' : 'plain-key'
  return null
}
// The class of a name the older patterns found by a word in it (token, secret, api_key …): 'key' unless its parts
// say more.
const classOf = (name: string): NameClass | null => nameClass(name) ?? (KEY_TAIL.test(name) && !/public/i.test(name) ? 'key' : null)

// Written like a name or words, not like made-up letters.
const wordy = (v: string): boolean => /^[A-Za-z][A-Za-z_:/.-]*$/.test(v) && !randomLetters(v)
// A path whose parts are written like names: /run/secrets/db_password, ./config/dev.json, C:\Users\me. A value that
// only starts with "/" (one made-up base64 value in 64 does) is not one.
function pathLike(v: string): boolean {
  if (!/^(?:\.{0,2}[\\/]|~[\\/]|[A-Za-z]:[\\/])/.test(v)) return false
  const parts = v.replace(/^[A-Za-z]:/, '').split(/[\\/]+/).filter((p) => p && p !== '.' && p !== '..' && p !== '~')
  const named = parts.filter((p) => p.split(/[._\- ]+/).filter(Boolean).every((x) => NAME_PIECE.test(x) || (/^[A-Za-z]{1,40}$/.test(x) && !randomLetters(x)) || /^\d{1,8}$/.test(x))).length
  return named === parts.length || (parts.length >= 3 && named >= 2)
}
// A value that stands for one kept elsewhere: a template, a variable ($DB_PASSWORD), a YAML tag (!secret name), an
// address, a path.
function standsIn(v: string): boolean {
  if (TEMPLATE.test(v) || ADDRESS.test(v) || pathLike(v)) return true
  if (v[0] === '$') return /^\$(?:[A-Z_][A-Z0-9_]*|[a-z_][a-z0-9_]*)$/.test(v) || wordy(v.slice(1))
  if (v[0] === '!') return wordy(v.slice(1))
  return false
}

// A password everyone knows to be an example: made only of the words examples are made of, with digits and signs
// around them and the usual swaps (Passw0rd!, changeme, test1234, admin123, MyP@ssword).
const EXAMPLE_WORDS = words(
  'pass password passwd pwd word admin administrator test tests testing tester secret secrets qwerty qwertz azerty asdf asdfgh zxcvbn letmein welcome change changeme changeit changethis demo user username guest root toor foo bar baz qux hello world sample example examples dummy fake mock abc abcd abcdef xyz my your the new old default temp tmp dev local db database postgres postgresql mysql mariadb redis mongo mongodb rabbit rabbitmq app application here value string none null empty please me it this is not real placeholder todo tbd insert enter replace with to be set fill in for login master super sudo simple easy strong weak good bad some any one two three key token api access bearer jwt hunter correct horse battery staple monkey dragon sunshine iloveyou princess football wrong invalid valid incorrect right long short very top safe secure unsafe insecure same different other another first second original updated initial random thing text plain hashed encrypted name signup sign up account email mail john jane doe alice bob smith'
)
function madeOfExamples(t: string): boolean {
  const ok = new Uint8Array(t.length + 1)
  ok[0] = 1
  for (let i = 0; i < t.length; i++) if (ok[i]) for (let j = i + 2; j <= t.length && j - i <= 14; j++) if (EXAMPLE_WORDS.has(t.slice(i, j))) ok[j] = 1
  return ok[t.length] === 1
}
export function knownExample(raw: string): boolean {
  const v = raw.toLowerCase()
  if (new Set(v).size <= 2) return true // xxxxxxxx, 00000000, ********
  if (/^\d+$/.test(v)) return '01234567890'.includes(v) || '09876543210'.includes(v)
  const core = v
    .replace(/^[^a-z]+|[^a-z]+$/g, '')
    .replace(/@|4/g, 'a')
    .replace(/\$|5/g, 's')
    .replace(/0/g, 'o')
    .replace(/3/g, 'e')
    .replace(/1/g, 'i')
    .replace(/7/g, 't')
  const tokens = core.split(/[^a-z]+/).filter(Boolean)
  return tokens.length > 0 && tokens.length <= 6 && tokens.every((t) => t.length <= 64 && madeOfExamples(t))
}

// A value after such a name: 'secret' (it is one: the file never goes), 'maybe' (it may be a password, and the scan
// can't tell: the owner is asked), null (a stand-in, an example, a name, or too short to be either).
//   - made-up letters and digits, 16 or more, not a name itself, not the same few characters over and over;
//   - a value with no digit in it: 16 letters or more (12 after "password") that are no words (randomLetters);
//   - after a password's name: 8 characters or more of three kinds, not an example password;
//   - after a password's own name (review 3, SF-1): anything else that is written out and is no example, such as a
//     password made of plain words, is 'maybe'. So is made-up-looking text after a name that only ends in "key".
type Judged = 'secret' | 'maybe' | null
function judge(cls: NameClass, value: string): Judged {
  const pw = cls === 'pw-exact' || cls === 'pw-other'
  if (value.length < (pw ? 6 : 8) || standsIn(value)) return null
  let made = false
  // Before the placeholder test, whose last form is "letters only": that would pass every value without a digit.
  if (!/\d/.test(value) && LONG_CHARS.test(value) && lettersIn(value) >= (pw ? 12 : 16) && entropy(value) >= 3 && !PLACEHOLDER_MARK.test(value) && randomLetters(value)) made = true
  else if (!PLACEHOLDER.test(value)) {
    if (pw && value.length >= 8 && kinds(value) >= 3 && entropy(value) >= 2.8 && !DUMMY.test(value)) made = true
    else if (value.length >= 16 && LONG_CHARS.test(value) && mixed(value) && entropy(value) >= 3 && !nameLike(value)) made = true
  }
  if (made) return cls === 'plain-key' ? 'maybe' : 'secret'
  if (cls !== 'pw-exact' || PLACEHOLDER_MARK.test(value) || knownExample(value)) return null
  return 'maybe'
}
const MAYBE = 'possible-password'
const ruleOf = (j: Judged): string => (j === 'maybe' ? MAYBE : 'generic-secret')
// Every name the scan gives a finding. Whoever takes the reader's answer holds a file whose `secret` is any name at
// all, on this list or not (syncScreenCore.ts namesSecret; review 4, SF-4); tests/syncScreen.test.mjs checks the list.
export const RULE_IDS: readonly string[] = [...SECRET_RULES.map((r) => r.id), 'generic-secret', MAYBE, 'authorization-header', 'password-on-command-line', 'kubernetes-secret']

// A Kubernetes Secret: every value under `data:` (base64) or `stringData:` is one, whatever its name.
const K8S_KIND = /^[ \t]*kind[ \t]*:[ \t]*["']?Secret["']?[ \t]*$/m
const K8S_DATA = /^([ \t]*)(?:data|stringData)[ \t]*:[ \t]*\r?\n((?:\1[ \t]+\S.*(?:\r?\n|$))+)/gm
const K8S_LINE = /^[ \t]+[\w.-]+[ \t]*:[ \t]*["']?([^\s"'#]+)["']?[ \t]*(?:#.*)?$/gm

// Blobs up to this size are read many at a time (syncFilesCore.ts); bigger ones one by one. Every file is scanned
// whole whatever its size: nothing passes on its name.
export const SCAN_BYTES = 8 * 1024 * 1024

// Every match of every pattern is looked at: a placeholder or a low-entropy look-alike early in a file hides
// nothing that comes after it.
const EVERY = (re: RegExp): RegExp => new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`)
const RULES_EVERY: SecretRule[] = SECRET_RULES.map((r) => ({ ...r, re: EVERY(r.re) }))
// The same patterns without their word boundaries, for a document's text with nothing between its pieces: there a
// value sits right against the words before and after it.
const RULES_TIGHT: SecretRule[] = SECRET_RULES.map((r) => ({ ...r, re: new RegExp(r.re.source.replace(/\\b/g, '').replace('(?![\\w-])', ''), EVERY(r.re).flags) }))

interface Hit {
  rule: string
  start: number // of the value, in the text; -1 when it was found in a decoded form of the text
  end: number
  soft?: boolean // it may be a password: the owner is asked (never a hard hold)
}

// Settings written as XML with the name in an attribute (review 3, MF-2): .NET's `<add key="SmtpPassword"
// value="…"/>`, Java's `<entry key="db.password">…</entry>`, Spring's `<property name="password" value="…"/>`.
// A tag is looked at when its ">" is within 1,200 characters of its "<".
//
// One pass over the text (review 4, SF-2). Before, every "<" had the attribute pattern run over the 1,200
// characters after it, past the tag's own end, so text made of "<" cost its length times 1,200: 318 ms for 60,000
// characters. Now the "<" that share one ">" are taken together: the ">" is found once for all of them, and the
// attributes between the first of them and that ">" are read once. An attribute never holds a "<" or a ">", so
// reading from an earlier "<" finds, from any later "<" on, exactly the attributes a read from there would find.
const XML_ATTR = /([A-Za-z_:][\w:.-]{0,40})[ \t\r\n]{0,3}=[ \t\r\n]{0,3}(?:"([^"<>]{0,400})"|'([^'<>]{0,400})')/g
const XML_TAG_CHARS = 1200
// A name and the value that stands with it, for each "<": the tag's first key, name or id attribute that isn't
// empty, and its last `value` attribute, else the element's own text (`at`: where the value starts in the text).
// A "<" whose pair is the one the "<" before it gave is left out. Exported for tests/syncScreen.test.mjs.
export interface XmlPair {
  name: string
  value: string
  at: number
}
function* tagPairs(text: string, tags: number[], gt: number): Generator<XmlPair> {
  if (!tags.length) return
  const lo = tags[0] + 1
  const slice = text.slice(lo, gt)
  const names: { i: number; v: string }[] = []
  let valueI = -1
  let valueV = ''
  let valueAt = 0
  XML_ATTR.lastIndex = 0
  for (let m = XML_ATTR.exec(slice); m; m = XML_ATTR.exec(slice)) {
    const attr = m[1].toLowerCase()
    const v = m[2] ?? m[3] ?? ''
    if (attr === 'key' || attr === 'name' || attr === 'id') {
      if (v) names.push({ i: lo + m.index, v })
    } else if (attr === 'value') {
      valueI = lo + m.index
      valueV = v
      valueAt = lo + m.index + m[0].lastIndexOf(v)
    }
  }
  if (!names.length) return
  // The element's own text, <entry key="db.password">value</entry>: the same for every "<" of this ">".
  let body: { value: string; at: number } | null | undefined
  const bodyText = (): { value: string; at: number } | null => {
    if (body !== undefined) return body
    body = null
    if (text.charCodeAt(gt - 1) !== 47) {
      const from = gt + 1
      const after = text.slice(from, from + 401)
      const lt = after.indexOf('<')
      if (lt > 0) {
        const value = after.slice(0, lt).trim()
        body = { value, at: from + after.indexOf(value) }
      }
    }
    return body
  }
  let n = 0
  let last = ''
  for (const at of tags) {
    while (n < names.length && names[n].i <= at) n++
    if (n >= names.length) return // no name is left for this "<" or any after it
    const own = valueI > at // the tag's last value attribute is this "<"'s own too
    const key = `${n}:${own ? 1 : 0}`
    if (key === last) continue
    last = key
    if (own) yield { name: names[n].v, value: valueV, at: valueAt }
    else {
      const b = bodyText()
      if (b) yield { name: names[n].v, value: b.value, at: b.at }
    }
  }
}
export function* xmlPairs(text: string): Generator<XmlPair> {
  let gt = -1
  let tags: number[] = []
  for (let at = text.indexOf('<'); at >= 0; at = text.indexOf('<', at + 1)) {
    if (at > gt) {
      yield* tagPairs(text, tags, gt)
      tags = []
      gt = text.indexOf('>', at + 1)
      if (gt < 0) return // no tag ends after here
    }
    const c = text.charCodeAt(at + 1) | 32
    if (c >= 97 && c <= 122 && gt - at <= XML_TAG_CHARS) tags.push(at)
  }
  yield* tagPairs(text, tags, gt)
}
function* xmlPairHits(text: string): Generator<Hit> {
  for (const p of xmlPairs(text)) {
    const cls = classOf(p.name)
    if (!cls || !p.value || /\s/.test(p.value)) continue
    const j = judge(cls, p.value)
    if (j) yield { rule: ruleOf(j), start: p.at, end: p.at + p.value.length, soft: j === 'maybe' }
  }
}

// A token after `Authorization: Bearer` and the like: made-up letters and digits are one; what `Basic` carries is
// a name and a password in base64.
function judgeToken(scheme: string, value: string, header: boolean): Judged {
  if (standsIn(value) || PLACEHOLDER.test(value)) return null
  if (scheme === 'basic') {
    const plain = fromBase64(value)
    const colon = plain ? plain.indexOf(':') : -1
    return plain && colon > 0 ? judge('pw-exact', plain.slice(colon + 1)) : null
  }
  if (value.length >= 16 && LONG_CHARS.test(value) && entropy(value) >= 3 && !nameLike(value) && (mixed(value) || randomLetters(value))) return 'secret'
  return header && !knownExample(value) ? 'maybe' : null
}

// What the patterns find in one text as it stands. `bare`: values without quotes count for the settings-file rule
// (in program code an unquoted value is a name or a call, never a value written out).
function* plainHits(text: string, bare: boolean, rules: SecretRule[] = RULES_EVERY): Generator<Hit> {
  for (const rule of rules) {
    rule.re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = rule.re.exec(text))) {
      if (!m[0]) {
        rule.re.lastIndex++
        continue
      }
      const value = m[1] ?? m[0]
      if (rule.entropy && entropy(value) < rule.entropy) continue
      if (rule.id === 'password-in-url' && PLACEHOLDER.test(value)) continue
      const start = m.index + Math.max(0, m[0].indexOf(value))
      yield { rule: rule.id, start, end: start + value.length }
    }
  }
  for (const re of [GENERIC_QUOTED, GENERIC_ENV]) {
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(text))) {
      const value = m[re === GENERIC_QUOTED ? 2 : 1]
      if (!mixed(value) || PLACEHOLDER.test(value) || entropy(value) < 3.6) continue
      const start = m.index + Math.max(0, m[0].lastIndexOf(value))
      yield { rule: 'generic-secret', start, end: start + value.length }
    }
  }
  const hit = (m: RegExpExecArray, value: string, j: Judged): Hit => {
    const start = m.index + Math.max(0, m[0].lastIndexOf(value))
    return { rule: ruleOf(j), start, end: start + value.length, soft: j === 'maybe' }
  }
  KEYED.lastIndex = 0
  for (let m = KEYED.exec(text); m; m = KEYED.exec(text)) {
    const value = m[3] ?? m[4] ?? m[5] ?? m[6]
    if ((m[6] !== undefined && !bare) || ARN_BEFORE.test(text.slice(Math.max(0, m.index - 24), m.index)) || PUBLIC_BEFORE.test(text.slice(Math.max(0, m.index - 12), m.index))) continue
    const j = judge(nameClass(m[1] + m[2]) ?? 'key', value)
    if (j) yield hit(m, value, j)
  }
  KEYED_XML.lastIndex = 0
  for (let m = KEYED_XML.exec(text); m; m = KEYED_XML.exec(text)) {
    const j = judge(nameClass(m[1] + m[2]) ?? 'key', m[3])
    if (j) yield hit(m, m[3], j)
  }
  NAMED.lastIndex = 0
  for (let m = NAMED.exec(text); m; m = NAMED.exec(text)) {
    const value = m[3] ?? m[4] ?? m[5] ?? m[6]
    if (m[6] !== undefined && !bare) continue
    const cls = nameClass(m[2])
    const j = cls ? judge(cls, value) : null
    if (j) yield hit(m, value, j)
  }
  if (bare) {
    LINE.lastIndex = 0
    for (let m = LINE.exec(text); m; m = LINE.exec(text)) {
      const cls = classOf(m[2])
      if (!cls) continue
      let value = m[3].replace(/,$/, '')
      if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value[value.length - 1] === value[0]) value = value.slice(1, -1)
      if (/["'`]/.test(value)) continue
      const j = judge(cls, value)
      if (j) yield hit(m, value, j)
    }
  }
  for (const re of [AUTH_HEADER, BEARER]) {
    re.lastIndex = 0
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const value = re === AUTH_HEADER ? m[2] : m[1]
      const j = judgeToken(re === AUTH_HEADER ? m[1].toLowerCase() : 'bearer', value, re === AUTH_HEADER)
      if (j) yield { ...hit(m, value, j), rule: j === 'maybe' ? MAYBE : 'authorization-header' }
    }
  }
  CURL_USER.lastIndex = 0
  for (let m = CURL_USER.exec(text); m; m = CURL_USER.exec(text)) {
    const j = judge('pw-exact', m[1])
    if (j) yield { ...hit(m, m[1], j), rule: j === 'maybe' ? MAYBE : 'password-on-command-line' }
  }
  PASS_FLAG.lastIndex = 0
  for (let m = PASS_FLAG.exec(text); m; m = PASS_FLAG.exec(text)) {
    const j = judge('pw-exact', m[2])
    if (j) yield { ...hit(m, m[2], j), rule: j === 'maybe' ? MAYBE : 'password-on-command-line' }
  }
  yield* xmlPairHits(text)
  if (K8S_KIND.test(text)) {
    K8S_DATA.lastIndex = 0
    for (let block = K8S_DATA.exec(text); block; block = K8S_DATA.exec(text)) {
      const at = block.index + block[0].length - block[2].length
      K8S_LINE.lastIndex = 0
      for (let m = K8S_LINE.exec(block[2]); m; m = K8S_LINE.exec(block[2])) {
        const value = m[1]
        if (value.length < 4) continue
        const plain = fromBase64(value) ?? value
        if (plain.length < 6 || TEMPLATE.test(value) || /^\$[A-Za-z_{(]|^!/.test(value) || PLACEHOLDER.test(plain) || DUMMY.test(plain)) continue
        const start = at + m.index + m[0].indexOf(value)
        yield { rule: 'kubernetes-secret', start, end: start + value.length }
      }
    }
  }
}

// ---- Values written another way: base64, %-encoding, a string in pieces (review 2, SF-2) ----

const BASE64_TEXT_BYTES = 16 * 1024 * 1024 // decoded text scanned from one file, at most
const isBase64 = (c: number): boolean => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 43 || c === 47 || c === 95 || c === 45
// Runs of 24 base64 letters or more, found with a plain loop (review 3, SF-4): a pattern ran out of stack on one
// long run, which is what an inline picture or font is.
function* base64Runs(text: string): Generator<{ index: number; run: string }> {
  const n = text.length
  for (let i = 0; i < n; ) {
    while (i < n && !isBase64(text.charCodeAt(i))) i++
    const from = i
    while (i < n && isBase64(text.charCodeAt(i))) i++
    if (i - from < 24) continue
    let end = i
    while (end < n && end - i < 2 && text.charCodeAt(end) === 61) end++
    yield { index: from, run: text.slice(from, end) }
    i = end
  }
}
const readable = (b: Buffer): boolean => {
  if (b.length < 8) return false
  let plain = 0
  for (const c of b) if ((c >= 0x20 && c < 0x7f) || c === 9 || c === 10 || c === 13) plain++
  return plain >= b.length * 0.9
}
// What a base64 value says, when that is text; null when it is not base64 of text.
function fromBase64(run: string): string | null {
  if (run.length < 8 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(run)) return null
  const head = Buffer.from(run.slice(0, 1024), 'base64')
  if (!readable(head)) return null
  const all = run.length <= 1024 ? head : Buffer.from(run, 'base64')
  return readable(all) ? all.toString('latin1') : null
}

// The text with strings that are joined in the code put together ("abc" + "def", "abc" "def") and %-encoding
// undone; the text itself when it has neither.
const JOINED = /["'`](?:[ \t]*\+[ \t\r\n]*|[ \t\r\n]+\+[ \t\r\n]*|[ \t]+|[ \t]*\r?\n[ \t]*)["'`]/g
function unwrapped(text: string): string {
  let out = text
  if (text.includes('+') || /["'`]\s+["'`]/.test(text)) out = out.replace(JOINED, '')
  if (out.includes('%')) out = out.replace(/%([0-9A-Fa-f]{2})/g, (m, h: string) => (parseInt(h, 16) >= 0x20 && parseInt(h, 16) < 0x7f ? String.fromCharCode(parseInt(h, 16)) : m))
  return out
}

// Everything the scan finds in one text: as it stands; inside each long base64 value that holds text; and with
// joined strings put together and %-encoding undone.
function* hitsIn(text: string, bare = true): Generator<Hit> {
  yield* plainHits(text, bare)
  let room = BASE64_TEXT_BYTES
  for (const m of base64Runs(text)) {
    if (room <= 0) break
    if (m.run.length > room * 2) continue
    const plain = fromBase64(m.run)
    if (!plain) continue
    room -= plain.length
    for (const h of plainHits(plain, true)) {
      if (h.soft) continue
      yield { rule: h.rule, start: m.index, end: m.index + m.run.length }
      break
    }
  }
  const other = unwrapped(text)
  if (other !== text) for (const h of plainHits(other, bare)) yield { rule: h.rule, start: -1, end: -1, soft: h.soft }
}

// The ways a file's bytes may spell text. Windows PowerShell 5.1 writes UTF-16 for `>` and Out-File (a zero byte
// beside every letter), and many Windows tools start a UTF-8 file with a mark. Each view is scanned:
//   - the bytes as they are (UTF-8 and every one-byte encoding spell the patterns' letters the same way);
//   - UTF-16 with a mark, decoded (either byte order);
//   - the bytes with every zero byte taken out: UTF-16 and UTF-32 without a mark, in either order.
function views(content: Buffer | string): string[] {
  if (typeof content === 'string') {
    const s = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content
    return s.includes('\0') ? [s, s.replace(/\0+/g, '')] : [s]
  }
  let b = content
  const out: string[] = []
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) b = b.subarray(3)
  else if (b.length >= 2 && ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff))) {
    const little = b[0] === 0xff
    const body = b.subarray(2, 2 + ((b.length - 2) & ~1))
    out.push(little ? body.toString('utf16le') : Buffer.from(body).swap16().toString('utf16le'))
    b = b.subarray(2)
  }
  const raw = b.toString('latin1')
  out.push(raw)
  if (raw.includes('\0')) out.push(raw.replace(/\0+/g, ''))
  return out
}

// What the scan says about one content: `secret`, the first rule that found a key, token or password (its name only,
// never the value), and `maybe`, when a value may be a password and the scan can't tell (the owner is asked).
export interface Found {
  secret: string | null
  maybe: string | null
}
function firstOf(found: Found, hits: Iterable<Hit>): boolean {
  for (const hit of hits) {
    if (!hit.soft) {
      found.secret = hit.rule
      return true
    }
    found.maybe ??= hit.rule
  }
  return false
}
// The whole content is scanned. `bare` false: the content is program code, where a value without quotes is never
// one written out.
export function scanContent(content: Buffer | string, bare = true): Found {
  const found: Found = { secret: null, maybe: null }
  for (const text of views(content)) if (firstOf(found, hitsIn(text, bare))) break
  return found
}
export const findSecret = (content: Buffer | string, bare = true): string | null => scanContent(content, bare).secret

// A document's text with nothing between its pieces (syncDocTextCore.ts): the patterns without word boundaries.
function scanTight(text: string): Found {
  const found: Found = { secret: null, maybe: null }
  if (!firstOf(found, plainHits(text, true, RULES_TIGHT))) firstOf(found, hitsIn(text, true))
  return found
}
export const findSecretTight = (text: string): string | null => scanTight(text).secret

// Text that travels as it is (an answer, a helper's report, a prompt's copy in the log): every value the scan finds
// is replaced by the rule's name, a value that may be a password too. `rules`: what was found, '' never. A value
// found only in a decoded form of the text (%-encoded, or a string in pieces) can't be cut out of it: then nothing
// of the text travels. Nor does it when the scan itself fails.
//
// The scan's half of it is redactCuts: where to cut, and under which rule's name. It runs in the reader, a process
// of its own (syncReader.ts; review 4, SF-2): Evani.App's own process only cuts (applyCuts), so text another PC
// sends can never hold Evani.App up, however it is written. `whole`: nothing of the text may travel, and why.
export interface RedactCuts {
  cuts: TextCut[] // in rising order, never overlapping
  rules: string[]
  whole: string | null
}
export function redactCuts(raw: string): RedactCuts {
  const text = String(raw ?? '')
  try {
    const hits: Hit[] = []
    for (const h of hitsIn(text)) {
      if (h.start < 0) continue
      if (h.rule === 'private-key') {
        // The whole key block goes, not only its first line.
        const end = /-----END[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----/.exec(text.slice(h.start))
        hits.push({ rule: h.rule, start: h.start, end: end ? h.start + end.index + end[0].length : text.length })
      } else hits.push(h)
    }
    const cuts: TextCut[] = []
    const rules: string[] = []
    hits.sort((a, b) => a.start - b.start || b.end - a.end)
    let at = 0
    for (const h of hits) {
      if (h.end <= at) continue // inside one already taken out
      cuts.push([Math.max(at, h.start), h.end, h.rule])
      at = h.end
      if (!rules.includes(h.rule)) rules.push(h.rule)
    }
    const left = findSecret(applyCuts(text, cuts))
    if (left) return { cuts: [], rules: rules.includes(left) ? rules : [...rules, left], whole: left }
    return { cuts, rules, whole: null }
  } catch {
    return { cuts: [], rules: ['unchecked'], whole: 'unchecked' }
  }
}
// The same in one step, in the process that calls it: for tests, and for a caller that has no reader. Evani.App's
// own process never calls it on text from another PC (syncRedactCore.ts hands that to the reader).
export function redactSecrets(raw: string): { text: string; rules: string[] } {
  const text = String(raw ?? '')
  const r = redactCuts(text)
  return { text: r.whole ? removedMark(r.whole) : applyCuts(text, r.cuts), rules: r.rules }
}

// ---- Looking inside files that pack their text away ----

const starts = (b: Buffer, ...bytes: number[]): boolean => b.length >= bytes.length && bytes.every((x, i) => b[i] === x)
export const isZip = (b: Buffer): boolean => starts(b, 0x50, 0x4b, 0x03, 0x04)
export const isGzip = (b: Buffer): boolean => starts(b, 0x1f, 0x8b)
export const isPdf = (b: Buffer): boolean => starts(b, 0x25, 0x50, 0x44, 0x46, 0x2d) // %PDF-
export const isOle = (b: Buffer): boolean => starts(b, 0xd0, 0xcf, 0x11, 0xe0) // Word, Excel and PowerPoint before 2007
export const isRtf = (b: Buffer): boolean => starts(b, 0x7b, 0x5c, 0x72, 0x74, 0x66) // {\rtf
// Packed formats Evani.App can't open: what they hold can't be scanned, so they never go.
export const isOpaque = (b: Buffer): boolean =>
  starts(b, 0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c) || // 7z
  starts(b, 0x52, 0x61, 0x72, 0x21, 0x1a, 0x07) || // rar
  starts(b, 0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00) || // xz
  starts(b, 0x42, 0x5a, 0x68) || // bzip2
  starts(b, 0x28, 0xb5, 0x2f, 0xfd) // zstd

export const UNPACK_BYTES = READ_BYTES // everything one file unpacks to, at most
export const UNPACK_PARTS = READ_PARTS
const UNPACK_DEPTH = 2 // a packed file inside a packed file inside a packed file is as deep as it goes

interface ZipPart {
  name: string
  data: Buffer
}

// The files inside a zip (docx, xlsx, pptx, odt, epub, jar … are zips), unpacked in memory. null: it can't be read
// through (locked with a password, a kind of packing Node can't undo, damaged, or over the budget).
function zipParts(buf: Buffer, budget: Budget): ZipPart[] | null {
  try {
    let eocd = -1
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65_535); i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) {
        eocd = i
        break
      }
    }
    if (eocd < 0) return null
    const count = buf.readUInt16LE(eocd + 10)
    const dirSize = buf.readUInt32LE(eocd + 12)
    let at = buf.readUInt32LE(eocd + 16)
    if (count === 0xffff || dirSize === 0xffffffff || at === 0xffffffff) return null // zip64
    const out: ZipPart[] = []
    for (let n = 0; n < count; n++) {
      if (buf.readUInt32LE(at) !== 0x02014b50) return null
      const flags = buf.readUInt16LE(at + 8)
      const method = buf.readUInt16LE(at + 10)
      const packed = buf.readUInt32LE(at + 20)
      const nameLen = buf.readUInt16LE(at + 28)
      const extraLen = buf.readUInt16LE(at + 30)
      const noteLen = buf.readUInt16LE(at + 32)
      const local = buf.readUInt32LE(at + 42)
      const name = buf.subarray(at + 46, at + 46 + nameLen).toString('utf8')
      at += 46 + nameLen + extraLen + noteLen
      if (flags & 1) return null // locked with a password
      if (packed === 0xffffffff || local === 0xffffffff) return null
      if (!packed) continue // a folder, or an empty file
      if (--budget.parts < 0) return null
      if (buf.readUInt32LE(local) !== 0x04034b50) return null
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
      if (start + packed > buf.length) return null
      const data = buf.subarray(start, start + packed)
      let part: Buffer
      if (method === 0) part = data
      else if (method === 8) part = zlib.inflateRawSync(data, { maxOutputLength: Math.max(1, budget.bytes) })
      else return null
      budget.bytes -= part.length
      if (budget.bytes < 0) return null
      out.push({ name, data: part })
    }
    return out
  } catch {
    return null
  }
}

// A zip that is a document: Word, Excel, PowerPoint (2007 on), OpenDocument, EPUB. Their text is in XML parts.
const OFFICE_PART = /^(?:\[Content_Types\]\.xml$|mimetype$|META-INF\/|word\/|xl\/|ppt\/|docProps\/|content\.xml$|OEBPS\/|OPS\/)/i
// Parts of such a file that describe it rather than hold what a reader sees.
const OFFICE_ABOUT = /(?:^|\/)(?:docProps|_rels|META-INF|theme|customXml)\/|\.rels$|(?:^|\/)(?:\[Content_Types\]|styles|settings|fontTable|webSettings|numbering|meta|manifest|presProps|viewProps|tableStyles|workbook|app|core)\.xml$/i
// A document whose content is mainly pictures is treated like a picture (review 3, MF-3): with next to no text, any
// picture in it; otherwise fewer than this many letters for each picture big enough to be a screenshot.
export const PICTURE_DOC_LETTERS = 200
const LETTERS_A_PICTURE = 400
const BIG_PICTURE_BYTES = 8192
const PICTURES_WHY = 'it is mostly pictures, which Evani.App can’t read'
const lettersOf = (text: string): number => {
  let n = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c > 0xa0) n++
  }
  return n
}
// Bytes that are text: no zero byte, and nine in ten of them printable.
const textLike = (b: Buffer): boolean => {
  const head = b.subarray(0, 8192)
  if (head.includes(0)) return false
  let plain = 0
  for (const c of head) if ((c >= 0x20 && c < 0x7f) || c >= 0xa0 || c === 9 || c === 10 || c === 13) plain++
  return plain >= head.length * 0.9
}
// A picture by its first bytes (PNG, JPEG, GIF, BMP, TIFF, WebP, Windows metafiles), or by where a document keeps it.
const isPicture = (b: Buffer): boolean =>
  starts(b, 0x89, 0x50, 0x4e, 0x47) || starts(b, 0xff, 0xd8, 0xff) || starts(b, 0x47, 0x49, 0x46, 0x38) || starts(b, 0x42, 0x4d) || starts(b, 0x49, 0x49, 0x2a, 0x00) || starts(b, 0x4d, 0x4d, 0x00, 0x2a) || starts(b, 0x52, 0x49, 0x46, 0x46) || starts(b, 0x01, 0x00, 0x00, 0x00) || starts(b, 0xd7, 0xcd, 0xc6, 0x9a)
const MEDIA_PART = /(?:^|\/)(?:media|Pictures|Thumbnails)\//i

// What a file is by its first bytes, when it packs its text away. '' for a plain file.
export type PackedKind = '' | 'pdf' | 'office' | 'zip' | 'gzip' | 'ole' | 'rtf'
export const PACKED_KINDS: readonly PackedKind[] = ['', 'pdf', 'office', 'zip', 'gzip', 'ole', 'rtf']
export const kindOf = (b: Buffer): PackedKind => (isZip(b) ? 'zip' : isGzip(b) ? 'gzip' : isPdf(b) ? 'pdf' : isRtf(b) ? 'rtf' : isOle(b) ? 'ole' : '')

export interface Inspection {
  secret: string | null // the rule's name
  maybe: string | null // a value may be a password and the scan can't tell (the owner's card decides)
  unchecked: string // why the content couldn't be opened at all; '' when it could (it never travels)
  unread: string // a document not all of whose text could be read; '' when it all was (the owner's card decides)
  kind: PackedKind
}

export interface InspectOptions {
  bare?: boolean // values without quotes count (settings files, documents, plain text); false for program code
  depth?: number
  budget?: Budget
}

// A whole file's content: scanned as it is; what it packs away is unpacked and scanned too; a document's text is
// read out of its packing (syncDocTextCore.ts) and scanned as text. Evani.App's own process never calls this on a
// file: the reader does (syncReader.ts), in a process of its own. Reading that passes one of its limits, or fails
// in any other way, says so: the file was not read through.
export function inspect(content: Buffer | string, o: InspectOptions = {}): Inspection {
  const budget = o.budget ?? newBudget()
  try {
    return inspectIn(content, o, budget)
  } catch (e) {
    if ((o.depth ?? 0) > 0) throw e
    const kind = typeof content === 'string' ? '' : kindOf(content)
    if (e instanceof OverBudget && e.what === 'bytes') return { secret: null, maybe: null, unchecked: 'too big to unpack', unread: '', kind }
    return { secret: null, maybe: null, unchecked: '', unread: e instanceof OverBudget ? 'it takes too long to read through' : 'it couldn’t be read through', kind }
  }
}

function inspectIn(content: Buffer | string, o: InspectOptions, budget: Budget): Inspection {
  const depth = o.depth ?? 0
  let maybe: string | null = null
  const done = (secret: string | null, unchecked = '', unread = '', kind: PackedKind = ''): Inspection => ({ secret, maybe: secret ? null : maybe, unchecked, unread, kind })
  const own = scanContent(content, o.bare ?? true)
  if (own.secret) return done(own.secret)
  maybe = own.maybe
  if (typeof content === 'string') return done(null)
  if (isOpaque(content)) return done(null, 'a packed file Evani.App can’t open')
  // The text read out of a document, both ways.
  const inText = (spaced: string[], tight: string[]): string | null => {
    for (const t of spaced) {
      const f = scanContent(t)
      if (f.secret) return f.secret
      maybe ??= f.maybe
    }
    for (const t of tight) {
      const f = scanTight(t)
      if (f.secret) return f.secret
      maybe ??= f.maybe
    }
    return null
  }
  if (isZip(content) || isGzip(content)) {
    const kind: PackedKind = isZip(content) ? 'zip' : 'gzip'
    if (depth >= UNPACK_DEPTH) return done(null, 'packed files inside packed files', '', kind)
    if (kind === 'gzip') {
      let one: Buffer
      try {
        one = zlib.gunzipSync(content, { maxOutputLength: Math.max(1, budget.bytes) })
      } catch {
        return done(null, 'it is locked, damaged or too big to unpack', '', kind)
      }
      budget.bytes -= one.length
      const r = inspectIn(one, { depth: depth + 1 }, budget)
      maybe ??= r.maybe
      return done(r.secret, r.unchecked, r.unread, kind)
    }
    const parts = zipParts(content, budget)
    if (!parts) return done(null, 'it is locked, damaged or too big to unpack', '', kind)
    const office = parts.some((p) => OFFICE_PART.test(p.name))
    let unread = ''
    let letters = 0
    let pictures = 0
    let big = 0
    for (const part of parts) {
      spend(budget, 1)
      const r = inspectIn(part.data, { depth: depth + 1 }, budget)
      if (r.secret || r.unchecked) return done(r.secret, r.unchecked, '', office ? 'office' : kind)
      maybe ??= r.maybe
      unread ||= r.unread
      if (looksXml(part.data)) {
        const x = xmlText(part.data, budget)
        take(budget, x.spaced.length + x.tight.length)
        const hit = inText([x.spaced], [x.tight])
        if (hit) return done(hit, '', '', office ? 'office' : kind)
        if (!OFFICE_ABOUT.test(part.name)) letters += lettersOf(x.tight)
      } else if (office && r.kind === '' && part.data.length >= 512 && (isPicture(part.data) || MEDIA_PART.test(part.name) || !textLike(part.data))) {
        // A picture, a sound, a film: something a reader sees that this reader can't read.
        pictures++
        if (part.data.length >= BIG_PICTURE_BYTES) big++
      }
    }
    if (office && pictures && (letters < PICTURE_DOC_LETTERS || letters < LETTERS_A_PICTURE * big)) unread ||= PICTURES_WHY
    return done(null, '', unread, office ? 'office' : kind)
  }
  if (isPdf(content)) {
    if (content.includes('/Encrypt', 0, 'latin1')) return done(null, 'a locked PDF', '', 'pdf')
    const doc = pdfText(content, budget)
    if (doc.over) return done(null, 'too big to unpack', '', 'pdf')
    for (const part of doc.raw) {
      const f = scanContent(part)
      if (f.secret) return done(f.secret, '', '', 'pdf')
      maybe ??= f.maybe
    }
    const hit = inText(doc.spaced, doc.tight)
    if (hit) return done(hit, '', '', 'pdf')
    let unread = doc.unread || doc.pictures
    for (const file of doc.inner) {
      // A file attached to the PDF: looked into like any other.
      if (depth >= UNPACK_DEPTH) return done(null, 'packed files inside packed files', '', 'pdf')
      const r = inspectIn(file, { depth: depth + 1 }, budget)
      if (r.secret || r.unchecked) return done(r.secret, r.unchecked, '', 'pdf')
      maybe ??= r.maybe
      unread ||= r.unread
      if (r.kind === '' && file.length >= 512 && (isPicture(file) || !textLike(file))) unread ||= 'it carries a file inside it that Evani.App can’t read'
    }
    return done(null, '', unread, 'pdf')
  }
  if (isRtf(content)) {
    const doc = rtfText(content)
    const hit = inText([doc.spaced], [doc.tight])
    return done(hit, '', doc.unread || (doc.pictures && lettersOf(doc.tight) < PICTURE_DOC_LETTERS * doc.pictures ? PICTURES_WHY : ''), 'rtf')
  }
  // Word, Excel and PowerPoint files from before 2007 keep their text in pieces this reader can't put together.
  if (isOle(content)) return done(null, '', 'an old Word, Excel or PowerPoint file, which Evani.App can’t read inside', 'ole')
  return done(null)
}

// A file too big to hold in memory, scanned as it streams: windows that overlap, so nothing is missed at a seam.
// What it packs away can't be unpacked this way: `head()` says how it starts, and the caller holds back a big
// packed file. (In this process: the reader's own tests use it. Evani.App's process uses streamScan below.)
export function secretStream(window = 4 * 1024 * 1024, overlap = 64 * 1024, bare = true) {
  let parts: Buffer[] = []
  let size = 0
  let found: string | null = null
  let head: Buffer | null = null
  const scan = (): void => {
    const w = Buffer.concat(parts, size)
    head ??= Buffer.from(w.subarray(0, 16))
    found = findSecret(w, bare)
    const keep = Buffer.from(w.subarray(Math.max(0, w.length - overlap)))
    parts = [keep]
    size = keep.length
  }
  return {
    push(chunk: Buffer): void {
      if (found) return
      parts.push(chunk)
      size += chunk.length
      if (size >= window) scan()
    },
    end(): string | null {
      if (!found && size) scan()
      return found
    },
    head: (): Buffer => head ?? Buffer.alloc(0)
  }
}
