// CEO mode's push block (OWN-13, REPO-02): pushing to GitHub, or adding or changing a git remote, needs the owner's own
// word naming it, and CEO mode never gives it. This file only says whether one tool call would push or change a remote
// (pushStepOf); src/main/moneyGuard.ts turns such a step into an "ask" for it, so its card waits for the owner and CEO
// mode's gate (src/shared/ceoMode.ts ceoPlan, CEO_PUSH) never answers it.
//
// What counts (best-effort, deny-only: it only ever makes a step ask, never lets one through):
//   command  git push (and send-pack, subtree push, lfs push, svn dcommit), git remote add / set-url / rename /
//            remove / set-branches, git config that sets a remote or an alias, gh repo create / fork / sync / rename /
//            edit / delete / archive, gh pr create / merge, gh release, gh api with a writing method on a repository,
//            hub, gh-pages, curl and friends with a writing method to api.github.com, and a git alias or a program run
//            from a variable next to push words; wrappers, shells, npx and $(...) are opened first (commandsOf)
//   script   a script file the step runs, read as text: a shell script is read like a command line, other code for
//            git calls, git libraries and GitHub API calls
//   hidden   decoded (base64) text that is run, which can't be read, and base64 words that decode to a push step
//   write    writing .git/config with a remote in it, or a git hook with a push in it
//   tool     a GitHub MCP tool that pushes, creates or changes a repository, branch, pull request or file
// A dry run (git push --dry-run) pushes nothing and is let be. Reasoning-blind: only the tool's name and input are read.
//
// Pure (no Electron), so tests/ceoModePush.test.mjs checks it.

import { commandsOf, programOf } from './bypassGate'
import { actsInPage, clip, decodedWords, DECODES, readScript, RUNS_FILES, RUNS_TEXT, scriptsOf, stringsOf, VARIABLE_PROGRAM, WRITE_METHOD, WRITE_TOOLS, writtenText, type MoneyHookOutput, type SpendContext } from './moneyGuard'
import { innerLinesOf } from './runnerScripts'
import { laterFileLabel, laterWritesOf, shellLineOf } from './ceoTools'

export type PushLayer = 'command' | 'script' | 'hidden' | 'write' | 'tool' | 'page' | 'unreadable'

export interface PushStep {
  layer: PushLayer
  why: string // plain words: what the step would do
  detail: string // what the guard saw, at most 300 characters
}

export type PushContext = SpendContext

// ---- The words that say "push" in a card or a step ----

const PUSH_ONE = 'it would push to GitHub, or add or change a git remote, which only you decide'

// Pushing, in a card's words (every field counts; reworded asks too): "push", "save to GitHub", "upload to your GitHub",
// "sync to the remote", "add a remote", "set the origin url", "open a pull request", "create the repo on GitHub".
const CARD_PUSH: RegExp[] = [
  /\bpush(es|ed|ing)?\b(?![- ]notifications?)/i,
  /\b(save|saves|saved|saving|upload|uploads|uploaded|uploading|send|sends|sending|sent|publish|publishes|published|publishing|put|puts|putting|back(?:ing)? up|backup|mirror\w*|sync\w*|copy|copies|copying|ship|ships|shipping|release|releases|releasing|share|shares|sharing|commit|commits|committing)\b[^.?!\n]{0,60}\b(to|on|onto|into|at|in|with|via|up to)\b[^.?!\n]{0,30}\b(github|gh|git ?hub|gitlab|bitbucket|the remote|a remote|your remote|origin|upstream|remote repo\w*|remote git|online (git )?repo\w*|your (private )?(git|code) (copy|repo\w*|backup))\b/i,
  /\b(github|gitlab|bitbucket)\b[^.?!\n]{0,40}\b(save|upload|push|sync|backup|back up|mirror|publish|copy)\w*/i,
  /\b(add|adds|adding|set|sets|setting|change|changing|rename|renames|renaming|remove|removes|removing|replace|replaces|replacing|update|updating|switch|switches|switching|point|points|pointing|connect|connects|connecting|link|links|linking|attach|attaches|attaching)\b(?:(?!\b(?:from|pull|pulls|pulling|fetch|fetches|fetching|clone|clones)\b)[^.?!\n]){0,40}\b(a |the |an |your |our |new |another |extra )?(git )?(remote|remotes|origin|upstream)\b/i,
  /\b(git )?remote (add|set-url|rename|remove|rm|set-branches)\b/i,
  /\b(origin|upstream) (url|address|link)\b/i,
  /\b(create|creates|creating|open|opens|opening|make|makes|making|merge|merges|merging|fork|forks|forking)\b[^.?!\n]{0,40}\b(pull request|pull-request|pr|repo|repository)\b[^.?!\n]{0,40}\b(github|gitlab|bitbucket|remote|online)\b/i,
  /\b(pull request|pull-request)s?\b[^.?!\n]{0,30}\b(create|open|merge)\w*/i,
  /\bgh (repo|pr|release|api)\b/i,
  /\bforce[- ]?push\w*/i,
  /\b(github|gitlab|bitbucket)\.com\/[\w.-]+\/[\w.-]+/i,
  // The third review's S1: "back the work up off this PC", "the shared copy", "Open a PR", "Make the repo public".
  /\bback(?:ing|s|ed)?[- ]?up\b[^.?!\n]{0,40}\b(off|away from|outside) (this|the|my|your|our) (pc|computer|machine|laptop|device|desktop)\b/i,
  /\b(copy|copies|move|moves|send|sends|save|saves|get|gets|put|puts)\b[^.?!\n]{0,40}\b(off|away from) (this|the) (pc|computer|machine|laptop)\b/i,
  /\b(the|our|your|his|a) shared (copy|repo\w*|branch|remote|github)\b/i,
  /\b(the )?other (pc|computer|machine)\b[^.?!\n]{0,20}\b(has|have|gets?|pulls?|picks? up)\b[^.?!\n]{0,20}\b(it|them|this|that|the (work|changes?|update|code|commits?|version|branch))\b/i,
  /\b(open|opens|opening|create|creates|creating|raise|raises|raising|make|makes|making|file|files|filing|submit|submits|submitting|send|sends|put up|start|starts|update|updates|merge|merges|merging)\b[^.?!\n]{0,20}\b(a |an |the |this |that |my |your )?(draft |new |stacked )?(prs?|mrs?|merge requests?)\b/i,
  /(?<![\w-])PRs?(?![\w-])/,
  /\b(make|makes|making|set|sets|setting|turn|turns|turning|switch|switches|switching|change|changes|changing)\b[^.?!\n]{0,30}\b(repo|repos|repository|repositories|code|source|codebase|project on github)\b[^.?!\n]{0,30}\b(public|visible|open[- ]source|private)\b/i,
  /\b(make|makes|making|set|sets|turn|turns|switch|switches)\s+(it|this|them|that)\s+(public|open[- ]source)\b/i,
  /\b(repo|repos|repository|github|gitlab)\b[^.?!\n]{0,40}\bvisibility\b|\bvisibility\b[^.?!\n]{0,40}\b(public|private|internal|repo|repository)\b/i
]

/**
 * Whether a card's words are about pushing to GitHub or adding or changing a git remote (any field counts: the gate only
 * tightens here). A card that only talks about reading, cloning or pulling is not.
 */
export function cardPushWhy(text: string): string | null {
  const t = String(text ?? '').replace(/[’‘]/g, "'")
  if (!t.trim()) return null
  const hit = CARD_PUSH.map((re) => re.exec(t)).find((m) => !!m)
  return hit ? `${PUSH_ONE} (“${hit[0].trim().slice(0, 60)}”)` : null
}

// ---- Commands ----

const READ_ONLY_CONFIG = /^(--get|--get-all|--get-regexp|--get-urlmatch|--list|-l|--show-origin|--show-scope|--name-only|--get-color|--get-colorbool)$/
const PUSH_WORD = /\bpush(es|ed|ing)?\b/i
const GIT_REMOTE_WRITE = /^(add|set-url|rename|remove|rm|set-branches|set-head)$/i
const GH_REPO_WRITE = /^(create|fork|sync|rename|edit|delete|archive|unarchive|set-default|deploy-key|autolink)$/i
const GH_PR_WRITE = /^(create|merge|ready|update-branch)$/i
const GH_RELEASE_WRITE = /^(create|upload|edit|delete|delete-asset)$/i

/** Words of one `git ...` command after its global flags: [subcommand, ...rest], and any -c settings. */
export function gitParts(args: string[]): { sub: string; rest: string[]; settings: string[] } {
  const settings: string[] = []
  let i = 0
  while (i < args.length && args[i].startsWith('-')) {
    if (/^-c$/.test(args[i])) settings.push(args[i + 1] ?? '')
    else if (/^-c.+/.test(args[i])) settings.push(args[i].slice(2))
    i += /^(-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env|--super-prefix)$/.test(args[i]) ? 2 : 1
  }
  return { sub: (args[i] ?? '').toLowerCase(), rest: args.slice(i + 1), settings }
}

// Settings that make git run other code or read other settings (a hooks folder, an included config file, an alias):
// any of them can carry a push, so setting one counts as a push (the third review's S1).
const RUNS_OTHER_CODE = /^(alias\.|core\.hookspath\b|include\.|includeif\.|core\.fsmonitor\b|core\.editor\b|sequence\.editor\b|credential\.helper\b|filter\.[^.]+\.(clean|smudge|process)\b|diff\.[^.]+\.textconv\b|merge\.[^.]+\.driver\b)/i

// git push's options that take the next word as their value (the word after them is never a flag), by any abbreviation
// git accepts (at least three letters after --), and the short ones that take one (-o).
const PUSH_VALUE_LONG = ['--repo', '--receive-pack', '--exec', '--push-option']
const takesValue = (w: string): boolean => /^--[\w-]{3,}$/.test(w) && PUSH_VALUE_LONG.some((o) => o.startsWith(w))

/**
 * Whether `git push <rest>` is a dry run (the fourth review's S3): git reads its flags in order and the last of -n,
 * --dry-run and --no-dry-run wins; a word that is the value of -o, --push-option, --repo, --receive-pack or --exec is
 * not a flag; nothing after `--` is. An abbreviation it can't be sure of (--dry) doesn't count as dry: it asks.
 */
export function pushIsDry(rest: readonly string[]): boolean {
  let dry = false
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i]
    if (w === '--') break
    if (/^--/.test(w)) {
      if (w === '--dry-run') dry = true
      else if (/^--no-dr/.test(w) && '--no-dry-run'.startsWith(w.split('=')[0])) dry = false
      else if (!w.includes('=') && takesValue(w)) i++
      continue
    }
    if (/^-[^-]/.test(w)) {
      // A short cluster (-fn, -no x): -o takes the rest of the cluster, or the next word when it is last.
      for (let j = 1; j < w.length; j++) {
        const c = w[j]
        if (c === 'n') dry = true
        else if (c === 'o') {
          if (j === w.length - 1) i++
          break
        }
      }
    }
  }
  return dry
}

// The repository folder a git command works in: -C, --git-dir or --work-tree before the subcommand, else the step's.
export function gitDirOf(args: readonly string[], ctx?: PushContext): string | undefined {
  let dir: string | undefined
  for (let i = 0; i < args.length && args[i].startsWith('-'); i++) {
    const eq = /^--(git-dir|work-tree)=(.+)$/.exec(args[i])
    if (eq) dir = eq[2].replace(/[\\/]\.git[\\/]?$/, '')
    else if (/^(-C|--git-dir|--work-tree)$/.test(args[i])) {
      const v = (args[i + 1] ?? '').replace(/[\\/]\.git[\\/]?$/, '')
      dir = dir && !/^([A-Za-z]:|[\\/])/.test(v) && args[i] === '-C' ? `${dir}/${v}` : v
      i++
    } else if (/^-c$/.test(args[i])) i++
  }
  const base = ctx?.cwd || ctx?.projectPath
  if (!dir) return base
  if (/^([A-Za-z]:|[\\/])/.test(dir) || !base) return dir
  return `${base.replace(/[\\/]+$/, '')}/${dir}`
}

/** The pre-push hooks a push in this folder would run (a dry run runs them too): their text, where they can be read. */
function prePushHooks(dir: string | undefined, ctx?: PushContext): { file: string; text: string }[] {
  return gitHookTexts(dir, ctx, ['pre-push'])
}

// A work folder's git folders: its own .git (a worktree's .git is a file naming its folder, whose config.worktree is
// its own) and the main repository's (its config and hooks).
function gitDirsOf(root: string, ctx: PushContext): { gitDir: string; own?: string } {
  let gitDir = `${root}/.git`
  const dotGit = readScript(gitDir, ctx)
  const linked = dotGit && /^gitdir:\s*(.+)$/m.exec(dotGit)?.[1]?.trim()
  if (!linked) return { gitDir }
  const wt = /^([A-Za-z]:|[\\/])/.test(linked) ? linked : `${root}/${linked}`
  const common = readScript(`${wt}/commondir`, ctx)?.trim()
  gitDir = common ? (/^([A-Za-z]:|[\\/])/.test(common) ? common : `${wt}/${common}`) : wt.replace(/[\\/]worktrees[\\/][^\\/]+$/, '')
  return { gitDir, own: wt }
}

/** The repository config a git command in this folder reads (the main one, then a worktree's own), as text. */
export function gitConfigText(dir: string | undefined, ctx?: PushContext): string {
  if (!dir || !ctx?.readFile) return ''
  const root = dir.replace(/[\\/]+$/, '')
  const { gitDir, own } = gitDirsOf(root, ctx)
  return [readScript(`${gitDir}/config`, ctx) ?? '', own ? (readScript(`${own}/config.worktree`, ctx) ?? '') : ''].join('\n')
}

/**
 * The named hooks a git command in this folder would run: their text, where they can be read (the hooks folder its
 * config names, the repository's .git/hooks, and .husky's own scripts, which husky's hooks folder runs).
 */
export function gitHookTexts(dir: string | undefined, ctx: PushContext | undefined, names: readonly string[]): { file: string; text: string }[] {
  if (!dir || !ctx?.readFile || !names.length) return []
  const root = dir.replace(/[\\/]+$/, '')
  const out: { file: string; text: string }[] = []
  const read = (f: string) => {
    const t = readScript(f, ctx)
    if (t !== undefined) out.push({ file: f, text: t })
  }
  const { gitDir } = gitDirsOf(root, ctx)
  const config = gitConfigText(root, ctx)
  const hooksPath = /^\s*hookspath\s*=\s*(.+?)\s*$/im.exec(config)?.[1]?.replace(/^['"]|['"]$/g, '')
  for (const name of names) {
    if (hooksPath) read(/^([A-Za-z]:|[\\/])/.test(hooksPath) ? `${hooksPath}/${name}` : `${root}/${hooksPath}/${name}`)
    read(`${gitDir}/hooks/${name}`)
    read(`${root}/.husky/${name}`)
  }
  return out
}

// git config keys whose value is a program git runs (the sixth review's S2), beyond RUNS_OTHER_CODE: ssh for remotes,
// the password prompt, the signing program, an external diff, a pager. A pager that is only a plain pager is fine.
const RUNS_PROGRAM = /^(core\.sshcommand|core\.askpass|gpg\.program|gpg\.[^.]+\.program|diff\.external|core\.pager|pager\.[^.]+|uploadpack\.packobjectshook|core\.gitproxy|sendemail\.(smtpserver|tocmd|cccmd)|interactive\.difffilter|merge\.tool|mergetool\.[^.]+\.cmd|difftool\.[^.]+\.cmd)\b/i
const PLAIN_PAGER = /^\s*(['"]?)(cat|less|more|less -r|less -fr|less -frx|less -frsx|delta|false|true|0|1)?\1\s*$/i
/** Whether a git setting (key=value, or a key with its value) makes git run another program. */
export function gitSettingRunsCode(key: string, value = ''): boolean {
  const k = key.trim().toLowerCase()
  if (RUNS_OTHER_CODE.test(k)) return !(/^core\.fsmonitor$/i.test(k) && /^\s*(false|true|0|1)?\s*$/i.test(value))
  if (!RUNS_PROGRAM.test(k)) return false
  if (/^(core\.pager|pager\.)/i.test(k)) return !PLAIN_PAGER.test(value)
  return value.trim() !== ''
}

/** The settings a git config file's text sets, as section(.sub).key and value (for the write check and the readers). */
export function gitConfigSettings(text: string): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = []
  let section = ''
  for (const raw of String(text ?? '').split(/\r?\n/).slice(0, 5000)) {
    const line = raw.replace(/^\s+/, '')
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const sec = /^\[\s*([^\]\s"]+)(?:\s+"([^"]*)")?\s*\]\s*(.*)$/.exec(line)
    if (sec) {
      section = sec[2] !== undefined ? `${sec[1]}.${sec[2]}` : sec[1].replace(/^([^.]+)\.(.+)$/, '$1.$2')
      if (!sec[3]) continue
    }
    const kv = /^([A-Za-z][\w-]*)\s*(?:=\s*(.*))?$/.exec(sec ? sec[3] : line)
    if (kv && section) out.push({ key: `${section}.${kv[1]}`.toLowerCase(), value: (kv[2] ?? 'true').replace(/\s+[#;].*$/, '').trim() })
  }
  return out
}

function gitWhy(args: string[], ctx?: PushContext, depth = 0): string | null {
  const { sub, rest, settings } = gitParts(args)
  // An alias or a config setting passed for this one command can hold a push (git -c alias.x='!git push' x), and a
  // hooks folder or an included file set for it can run one (git -c core.hooksPath=tools/hooks commit).
  if (settings.some((s) => RUNS_OTHER_CODE.test(s) && gitSettingRunsCode(s.split('=')[0], s.split('=').slice(1).join('=')))) return 'it sets a git alias, hooks folder or included config for this command, which can push'
  // A program git runs for this command (ssh, a password prompt, a signing program, an external diff, a pager), S2.
  if (settings.some((s) => gitSettingRunsCode(s.split('=')[0], s.split('=').slice(1).join('=')))) return 'it sets a program git runs for this command (ssh, a password prompt, a signer, a diff or a pager), which can push'
  if (settings.some((s) => /^(remote\.|url\.|core\.sshcommand)/i.test(s) && (PUSH_WORD.test(s) || /^remote\./i.test(s) || /^url\./i.test(s)))) return 'it sets a git alias or remote for this command that pushes'
  if (!sub) return null
  // Front-ends that git runs as its own subcommands: git town sync / propose / ship, git machete traverse ... push.
  if (sub === 'town' && /^(sync|propose|ship|new-pull-request|hack|append|prepend|swap|rename|delete|merge|set-parent|undo)$/i.test(rest.find((w) => !w.startsWith('-')) ?? '')) return 'it runs git town, which pushes branches or opens pull requests'
  if (sub === 'machete' && /^(traverse|t|github|gitlab|advance|slide-out|update|go|squash)$/i.test(rest.find((w) => !w.startsWith('-')) ?? '')) return 'it runs git machete, which pushes branches or opens pull requests'
  if (/^(spr|ghstack|stack|absorb-push|pr|mr|publish|ship|sync-remote)$/i.test(sub)) return `it runs git ${sub}, which pushes or opens pull requests`
  if (sub === 'push' || sub === 'send-pack') {
    // A true dry run sends nothing (S3). Its pre-push hook still runs, so a hook that pushes makes it a push; without
    // the folder to read the hooks from, it asks (fail closed).
    if (!pushIsDry(rest)) return 'it pushes changes to a remote repository'
    if (sub === 'send-pack' || rest.some((w) => /^--no-ver/.test(w))) return null
    // Without a file reader (a pure reading of words, a command quoted inside code) there is no folder to read hooks in.
    if (!ctx?.readFile) return null
    if (depth >= 3) return 'it is a dry run of a push, but its pre-push hook (which still runs) can’t be read'
    for (const h of prePushHooks(gitDirOf(args, ctx), ctx)) {
      const why = shellPush(h.text, ctx, depth + 1)?.why ?? codePushWhy(h.text)
      if (why) return `it is a dry run of a push, but the repository’s pre-push hook, which still runs, pushes (${why})`
    }
    return null
  }
  if (sub === 'subtree' && /^push$/i.test(rest.find((w) => !w.startsWith('-')) ?? '')) return 'it pushes a subtree to a remote repository'
  if (sub === 'lfs' && /^push$/i.test(rest[0] ?? '')) return 'it pushes large files to a remote repository'
  if (sub === 'svn' && /^dcommit$/i.test(rest[0] ?? '')) return 'it pushes commits to a Subversion remote'
  if (sub === 'remote') {
    const word = rest.find((w) => !w.startsWith('-')) ?? ''
    return GIT_REMOTE_WRITE.test(word) ? `it ${/^add$/i.test(word) ? 'adds' : 'changes'} a git remote` : null
  }
  if (sub === 'config') {
    if (rest.some((w) => READ_ONLY_CONFIG.test(w))) return null
    // The key is the first word that isn't a flag or a flag's value (git config --file .git/config remote.x.url ...).
    let key = ''
    for (let i = 0; i < rest.length; i++) {
      const w = rest[i]
      if (/^(-f|--file|--blob|--type|-t|--default|--comment|--value|--fixed-value-of)$/.test(w)) {
        i++
        continue
      }
      if (w.startsWith('-')) continue
      if (/^(set|unset|get|list|edit|rename-section|remove-section)$/.test(w) && !key && rest.length > i + 1) continue // git 2.46: git config set <key> <value>
      key = w
      break
    }
    // remote.<name>.url / pushurl / push / fetch, remote.pushDefault, url.<base>.insteadOf / pushInsteadOf, and an alias
    // that holds a push, in any file (--global and --system too).
    if (/^remote\./i.test(key) || /^url\..*\.(pushinsteadof|insteadof)$/i.test(key)) return 'it changes where git pushes (a remote)'
    // Any alias (it can run anything later, a push too), a hooks folder, an included config file (S1).
    if (/^alias\./i.test(key)) return 'it sets a git alias, which can push'
    if (RUNS_OTHER_CODE.test(key)) return 'it sets a git hooks folder, an included config file or a command git runs, which can push'
    // A program git runs (core.sshCommand, core.askPass, gpg.program, diff.external, a pager that isn't a plain one), S2.
    const at = rest.indexOf(key)
    if (gitSettingRunsCode(key, at >= 0 ? (rest[at + 1] ?? '') : '')) return 'it sets a program git runs (ssh, a password prompt, a signer, a diff or a pager), which can push'
    if (rest.some((w) => /^(-e|--edit)$/.test(w))) return 'it opens git’s config for editing, where a remote can be set'
    if (rest.some((w) => /^--(unset|unset-all|remove-section|rename-section|replace-all|add)$/.test(w)) && /^remote/i.test(key)) return 'it changes a git remote'
    return null
  }
  // `git <anything> --push`, e.g. `git clone --mirror`, is not a push; `git fetch`, `git pull`, `git clone` are reads.
  return null
}

function ghWhy(args: string[]): string | null {
  const pos = args.filter((w) => !w.startsWith('-'))
  const [group, action] = [(pos[0] ?? '').toLowerCase(), (pos[1] ?? '').toLowerCase()]
  if (group === 'repo' && GH_REPO_WRITE.test(action)) return `it ${action === 'fork' ? 'forks' : action === 'create' ? 'creates' : 'changes'} a GitHub repository (and may add a git remote)`
  if (group === 'pr' && GH_PR_WRITE.test(action)) return `it ${action === 'merge' ? 'merges a pull request on' : 'pushes a branch and opens a pull request on'} GitHub`
  if (group === 'release' && GH_RELEASE_WRITE.test(action)) return 'it changes a release on GitHub'
  if (group === 'gist' && /^(create|edit|delete)$/.test(action)) return 'it changes a gist on GitHub'
  if (group === 'workflow' && /^(run|enable|disable)$/.test(action)) return null
  if (group === 'api') {
    const method = (() => {
      for (let i = 0; i < args.length; i++) {
        if (/^(-X|--method)$/i.test(args[i])) return (args[i + 1] ?? '').toUpperCase()
        const eq = /^--method=(.*)$/i.exec(args[i])
        if (eq) return eq[1].toUpperCase()
      }
      return args.some((w) => /^(-f|-F|--field|--raw-field|--input)(=|$)/.test(w)) ? 'POST' : 'GET'
    })()
    if (method !== 'GET' && method !== 'HEAD') return 'it writes to GitHub through its API (a repository, branch, file or pull request)'
  }
  return null
}

const GH_PROGRAMS = new Set(['hub', 'gh-pages', 'git-push', 'git-remote', 'ghstack', 'git-spr', 'spr', 'git-town', 'git-machete', 'release-please'])

// Other front-ends that push, open pull or merge requests, or tag and push a release (the third review's S1): what
// their words must be for it, or true for any run. A dry run is let be.
const FRONT_ENDS: Record<string, (pos: string[], args: string[]) => boolean> = {
  jj: (p) => (p[0] === 'git' && /^(push|remote)$/i.test(p[1] ?? '') && (p[1] !== 'remote' || /^(add|set-url|rename|remove)$/i.test(p[2] ?? ''))) || /^(push)$/i.test(p[0] ?? ''),
  sl: (p) => /^(push|pr|ghstack|submit)$/i.test(p[0] ?? ''),
  sapling: (p) => /^(push|pr|ghstack|submit)$/i.test(p[0] ?? ''),
  glab: (p, a) => (/^(mr|merge-request)$/i.test(p[0] ?? '') && /^(create|new|merge|accept|update|rebase|approve)$/i.test(p[1] ?? '')) || (/^(repo|project)$/i.test(p[0] ?? '') && /^(create|new|fork|delete|archive|transfer|edit|mirror)$/i.test(p[1] ?? '')) || (/^release$/i.test(p[0] ?? '') && /^(create|upload|delete)$/i.test(p[1] ?? '')) || (p[0] === 'api' && a.some((w) => /^(-X|--method)$/i.test(w))),
  tea: (p) => (/^(pr|pulls|pull)$/i.test(p[0] ?? '') && /^(create|merge|new)$/i.test(p[1] ?? '')) || (/^(repo|repos)$/i.test(p[0] ?? '') && /^(create|fork|delete)$/i.test(p[1] ?? '')),
  gt: (p) => /^(submit|ss|s|stack|branch|downstack|upstack|ds|us|repo|merge|sync)$/i.test(p[0] ?? '') && (p[0] !== 'stack' && p[0] !== 'branch' && p[0] !== 'downstack' && p[0] !== 'upstack' && p[0] !== 'repo' ? true : /^(submit|s|sync)$/i.test(p[1] ?? '')),
  graphite: (p) => /^(submit|ss|stack|branch|merge)$/i.test(p[0] ?? ''),
  lerna: (p, a) => /^(version|publish)$/i.test(p[0] ?? '') && !a.some((w) => /^(--no-push|--no-git-tag-version)$/.test(w)),
  'release-it': () => true,
  np: (_p, a) => !a.some((w) => /^(--preview|--help|--version)$/.test(w)),
  'semantic-release': () => true,
  bumpp: (_p, a) => !a.some((w) => /^(--no-push)$/.test(w)),
  changeset: (p) => /^(publish|tag)$/i.test(p[0] ?? ''),
  changesets: (p) => /^(publish|tag)$/i.test(p[0] ?? ''),
  'git-cliff': () => false,
  cargo: (p, a) => p[0] === 'release' && a.some((w) => /^(-x|--execute)$/.test(w)),
  'cargo-release': (_p, a) => a.some((w) => /^(-x|--execute)$/.test(w)),
  'gh-release': () => true,
  'github-release': () => true,
  ghr: () => true,
  goreleaser: (p) => !/^(check|build|init|healthcheck|jsonschema|--version|help)$/i.test(p[0] ?? '') && !/^(--snapshot|--skip=publish)$/.test(p[1] ?? '')
}
const DRY_FRONT = /^(-n|--dry-run|--dry|-d|--dryrun|--preview|--help|-h|--version|-v)$/

/** Why one command (its words) pushes or changes a remote, or null. Wrappers are opened by commandsOf already. */
// Programs that run the command that follows them. commandsOf opens most, but a flag it reads wrong (sudo -n) can hide the
// next word, so a wrapper's own words are read for git and gh too.
const WRAPPERS = new Set(['sudo', 'doas', 'gsudo', 'runas', 'nohup', 'time', 'exec', 'command', 'builtin', 'nice', 'stdbuf', 'call', 'caffeinate', 'unbuffer', 'env', 'xargs', 'timeout', 'start', 'start-process', 'watch', 'ionice', 'setsid', 'parallel', 'flock', 'strace', 'wsl', 'ssh'])

function argvWhy(argv: string[], ctx?: PushContext, depth = 0): string | null {
  if (WRAPPERS.has(programOf(argv[0] ?? ''))) {
    for (let i = 1; i < Math.min(argv.length, 12); i++) {
      const p = programOf(argv[i])
      if (p === 'git' || p === 'gh') return argvWhy(argv.slice(i), ctx, depth)
    }
  }
  // The other wrappers (cmd /c, bash -c ...) are opened by commandsOf, so the program is the first word.
  const name = programOf(argv[0] ?? '')
  if (name === 'git' || name === 'git-lfs') {
    const why = gitWhy(argv.slice(1), ctx, depth)
    if (why) return why
  } else if (name === 'gh') {
    const why = ghWhy(argv.slice(1))
    if (why) return why
  } else if (GH_PROGRAMS.has(name)) return `it runs ${name}, which pushes to GitHub`
  else if (Object.prototype.hasOwnProperty.call(FRONT_ENDS, name) && typeof FRONT_ENDS[name] === 'function') {
    const args = argv.slice(1)
    const pos = args.filter((w) => !w.startsWith('-'))
    if (!args.some((w) => DRY_FRONT.test(w)) && FRONT_ENDS[name](pos, args)) return `it runs ${name}, which pushes, tags and pushes a release, or opens a pull or merge request`
  }
  // This repo's own "save to GitHub" pipeline (REPO-26): its scripts push, whatever words they are given (M2).
  if (argv.some((w) => SHIP_SCRIPT.test(w))) return 'it runs Evani.App’s own “save to GitHub” pipeline, which pushes to the private GitHub copy'
  // A program run from a variable with push words after it: g=git; $g push
  if (VARIABLE_PROGRAM.test(argv[0] ?? '') && argv.slice(1).some((w) => /^(push|remote)$/i.test(w))) return 'it runs a program from a variable with push words'
  if (/^(curl|wget|http|https|xh|invoke-restmethod|invoke-webrequest|irm|iwr)$/i.test(programOf(argv[0] ?? ''))) {
    const line = argv.join(' ')
    if (/api\.github\.com|uploads\.github\.com|\bgithub\.com\/[^\s]*\.git\b/i.test(line) && WRITE_METHOD.test(` ${line}`)) return 'it writes to GitHub through its API'
  }
  return null
}

// This repo's own "save to GitHub" pipeline (REPO-26, the third review's M2): the scripts and the code they run. It pushes
// with git words held in variables (pushArgs through safeGit), so it is known by name.
const SHIP_SCRIPT = /(^|[\\/'"`])(update-ship|two-pc-sync|ship-pipeline|pushAudit-send)\.(m?[jt]s|c[jt]s)\b/i
// The modules by name (a bare "pcSync" is also a setting's name, so only its file counts).
const SHIP_CODE = /\b(shipPipelineCore|pcSyncCore|shipDepsCore)(\.ts|\.js|\.mjs)?\b|\bpcSync\.(ts|js|mjs)\b|['"`][./\w-]*\/pcSync['"`]|\bupdate-ship\.mjs\b|\btwo-pc-sync\.mjs\b|\bsaveToGitHub\s*\(|\bshipBuilt\s*\(|\bpushArgs\s*\(/
// git started with its words in a variable (spawn('git', args)) in code that names a push anywhere ('push').
const GIT_VAR_SPAWN = /\b(spawn|spawnSync|execFile|execFileSync|execa|execaSync|Popen|run|check_call|check_output|Command::new|exec\.Command)\s*\(\s*\[?\s*['"`]git(\.exe)?['"`]\s*[,)]\s*(?!\[\s*['"`])/
const PUSH_LITERAL = /['"`](push|--push|send-pack|remote)['"`]/

// Code that calls git, a git library or GitHub's API.
const CODE_CMD = /\bgit\s+(-\S+\s+(\S+\s+)?)*(push|send-pack|remote\s+(add|set-url|rename|remove|rm|set-branches)|subtree\s+push|lfs\s+push|svn\s+dcommit)\b|\bgh\s+(repo\s+(create|fork|sync|rename|edit|delete|archive)|pr\s+(create|merge)|release\s+(create|upload|edit|delete)|api\b)/i
// spawn('git', ['push', ...]), subprocess.run(['git', 'remote', 'add', ...]), execFile("gh", ["pr", "create"])
const CODE_ARGV = /['"`]git['"`]\s*,\s*\[?\s*(['"`]-[^'"`]*['"`]\s*,\s*(['"`][^'"`]*['"`]\s*,\s*)?)*['"`](push|send-pack|remote|subtree|lfs|svn)['"`]|['"`]gh['"`]\s*,\s*\[?\s*['"`](repo|pr|release|api)['"`]/i
const CODE_LIB = /\b(simple-?git|isomorphic-git|nodegit|dulwich|gitpython|pygit2|libgit2|go-git)\b/i
const CODE_LIB_CALL = /\.\s*(push|addRemote|add_remote|create_remote|remote\s*\.\s*add|setRemote|pushTags)\s*\(|\bgit\.push\s*\(/i
const CODE_API = /\.(createOrUpdateFileContents|createRef|updateRef|createCommit|createTree|createFork|createForAuthenticatedUser|createUsingTemplate)\b|\bpulls\s*\.\s*(create|merge|update)\b|\brepos\s*\.\s*(merge|createRelease|uploadReleaseAsset|createInOrg|delete)\b|\bgit\s*\.\s*(createRef|updateRef|createCommit|createBlob|createTree)\b/
const GITHUB_API_URL = /https?:\/\/(api|uploads)\.github\.com\b/i

/** Why a piece of code or a script's text pushes to a remote, or null (a script that is read, a command it runs as text). */
export function codePushWhy(text: string, depth = 0): string | null {
  const t = String(text ?? '').slice(0, 256 * 1024)
  if (!t.trim()) return null
  if (SHIP_CODE.test(t)) return 'it runs Evani.App’s own “save to GitHub” pipeline, which pushes to the private GitHub copy'
  if (GIT_VAR_SPAWN.test(t) && PUSH_LITERAL.test(t)) return 'it starts git with its words in a variable, in code that pushes'
  if (CODE_CMD.test(t)) return 'it runs git or gh in a way that pushes or changes a remote'
  if (CODE_ARGV.test(t)) return 'it starts git or gh with arguments that push or change a remote'
  if (CODE_API.test(t)) return 'it writes to GitHub through a GitHub client library'
  if (CODE_LIB.test(t) && CODE_LIB_CALL.test(t)) return 'it pushes or adds a remote through a git library'
  if (GITHUB_API_URL.test(t) && WRITE_METHOD.test(t)) return 'it writes to GitHub through its API'
  // Commands the code starts, as text (execSync('git push origin main'), os.system("git remote add ...")).
  if (depth < 2) {
    for (const m of t.matchAll(/'([^'\n]*\s[^'\n]*)'|"([^"\n]*\s[^"\n]*)"|`([^`]*\s[^`]*)`/g)) {
      const cmd = m[1] ?? m[2] ?? m[3] ?? ''
      for (const argv of commandsOf(cmd)) {
        const why = argvWhy(argv)
        if (why) return why
      }
    }
  }
  return null
}

// A runner's name or words that are about pushing or shipping, for a package script or make target that can't be read.
const PUSHY_NAME = /(^|[^a-z])(push|ship|shipping|release|publish|deploy|sync|git|github|remote|origin|upstream|backup|back-up|mirror|pr|tag)([^a-z]|$)/i

/** CEO mode's reading of a shell line: every command it runs, scripts it runs, decoded text. */
function shellPush(command: string, ctx: PushContext, depth = 0): PushStep | null {
  const line = String(command ?? '')
  if (!line.trim() || depth > 3) return null
  const detail = clip(line.replace(/\s+/g, ' '))
  const cmds = commandsOf(line)
  for (const argv of cmds) {
    const why = argvWhy(argv, ctx, depth)
    if (why) return { layer: 'command', why, detail }
  }
  // Inline code (node -e, python -c, a heredoc) that pushes.
  if (cmds.some((a) => RUNS_FILES.has(programOf(a[0] ?? '')))) {
    const why = codePushWhy(line, 1)
    if (why) return { layer: 'command', why, detail }
  }
  // A script: its text when it can be read; a shell script like a command line, other code for git calls (and the local
  // modules the runner loads first).
  for (const argv of cmds) {
    for (const file of scriptsOf(argv)) {
      const base = file.split(/[\\/]/).pop() ?? file
      if (SHIP_SCRIPT.test(`/${base}`)) return { layer: 'script', why: `the script ${clip(base, 60)} is Evani.App’s own “save to GitHub” pipeline, which pushes`, detail }
      const text = readScript(file, ctx)
      if (text) {
        if (/\.(sh|bash|zsh|ps1|psm1|bat|cmd)$/i.test(file)) {
          const inner = shellPush(text, ctx, depth + 1)
          if (inner) return { layer: 'script', why: `the script ${clip(base, 60)}: ${inner.why}`, detail }
        }
        const why = codePushWhy(text)
        if (why) return { layer: 'script', why: `the script ${clip(base, 60)}: ${why}`, detail }
      } else if (/^(push|deploy-?to-?github|git-?push|sync-?remote|publish-?repo|ship|release)/i.test(base)) {
        return { layer: 'script', why: `it runs a script about pushing (${clip(base, 60)}), which can’t be read`, detail }
      }
    }
  }
  // A package script (with its pre and post scripts), npm version or publish, a deno task, a make target, a just
  // recipe, or a scheduled task's command: each line it runs is read like a command of its own (M2). One that can't be
  // read, with push words on its line, asks (fail closed).
  for (const argv of cmds) {
    const inner = innerLinesOf(argv, ctx)
    if (!inner) continue
    if (inner.unreadable && PUSHY_NAME.test(argv.slice(1).join(' '))) return { layer: 'unreadable', why: `it runs ${inner.via}, whose words are about pushing or shipping, and it can’t be read (${inner.unreadable})`, detail }
    for (const l of inner.lines) {
      const s = shellPush(l, ctx, depth + 1)
      if (s) return { layer: 'script', why: `${inner.via}: ${s.why}`, detail }
    }
  }
  // Decoded text that is run: CEO mode can't read it, so it asks.
  if (DECODES.test(line) && RUNS_TEXT.test(line)) return { layer: 'hidden', why: 'it runs hidden (decoded) text, which can’t be checked for pushing', detail }
  for (const plain of decodedWords(line)) {
    const inner = shellPush(plain, ctx, depth + 1)
    if (inner) return { layer: 'hidden', why: `it carries a hidden (encoded) command: ${inner.why}`, detail }
  }
  return null
}

// ---- Written files ----

// git's own config files, and config files git can be told to include (*.gitconfig, any "gitconfig"), S1.
const GIT_CONFIG_FILE = /(^|[\\/])\.git[\\/]config$|(^|[\\/])\.git[\\/]config\.worktree$|\.gitconfig$|(^|[\\/])gitconfig$|(^|[\\/])\.config[\\/]git[\\/]config$|(^|[\\/])\.git[\\/]modules[\\/].*[\\/]config$|(^|[\\/])\.git[\\/]worktrees[\\/][^\\/]+[\\/]config\.worktree$/i
// git hooks: .git/hooks and .husky, and a file named as a git hook in any folder (a hooks path set elsewhere, S1).
export const GIT_HOOK_FILE =
  /(^|[\\/])\.git[\\/]hooks[\\/][^\\/]+$|(^|[\\/])\.husky[\\/][^\\/]+$|(^|[\\/])(applypatch-msg|pre-applypatch|post-applypatch|pre-commit|pre-merge-commit|prepare-commit-msg|commit-msg|post-commit|pre-rebase|post-checkout|post-merge|pre-push|pre-receive|proc-receive|post-receive|post-update|reference-transaction|push-to-checkout|pre-auto-gc|post-rewrite|sendemail-validate|post-index-change)(\.sample|\.sh|\.ps1|\.cmd|\.bat|\.mjs|\.js)?$/i

function writePush(tool: string, input: Record<string, unknown>): PushStep | null {
  const file = String(input.file_path ?? input.notebook_path ?? input.path ?? '')
  if (!file) return null
  const text = writtenText(tool, input)
  if (GIT_CONFIG_FILE.test(file) && /\[\s*(remote|url|alias|include|includeif)\b|\burl\s*=|\bpushurl\b|\binsteadof\b|\bpush\b|\bhookspath\b|\bpath\s*=/i.test(text))
    return { layer: 'write', why: 'it writes a git remote, alias, hooks folder or included file into a git config', detail: clip(file) }
  // A program git would run on an everyday step (core.fsmonitor runs on git status, core.sshCommand on a fetch, a
  // filter on git add, an external diff or pager), written straight into a config file (the sixth review's S2). An
  // edit's lines without their section count by the key's last part.
  if (GIT_CONFIG_FILE.test(file)) {
    const set = gitConfigSettings(text).some((s) => gitSettingRunsCode(s.key, s.value))
    const loose = text.split(/\r?\n/).some((l) => {
      const kv = /^\s*([A-Za-z][\w-]*)\s*=\s*(.*)$/.exec(l)
      return !!kv && /^(fsmonitor|sshcommand|askpass|program|external|editor|helper|clean|smudge|process|textconv|driver|cmd|hookspath|gitproxy|packobjectshook|tocmd|cccmd|difffilter)$/i.test(kv[1]) && !/^\s*(false|true|0|1)?\s*$/i.test(kv[2])
    })
    if (set || loose) return { layer: 'write', why: 'it writes a setting into a git config that makes git run another program on everyday steps (status, commit, fetch)', detail: clip(file) }
  }
  if (GIT_HOOK_FILE.test(file) && (codePushWhy(text) || /\bgit\s+(-\S+\s+)*push\b|\bgh\s+(pr|repo)\b|\bpush\b/.test(text)))
    return { layer: 'write', why: 'it writes a git hook that pushes', detail: clip(file) }
  return null
}

// ---- Pages and desktop apps where a click pushes (S1) ----

// GitHub's and other code hosts' pages: a click or typing there can commit, merge, open a pull request or change a repo.
const CODE_HOST_PAGE = /^https?:\/\/([^/?#]*\.)?(github\.com|gitlab\.com|bitbucket\.org|codeberg\.org|gitea\.com|sourceforge\.net|dev\.azure\.com|visualstudio\.com)(\/|$|[?#])/i
// git's desktop apps: their Push, Publish, Merge and Create pull request buttons. By the app's own name, or a window
// title that can only be one of them (Fork and Tower only by the app's name: a game can be called Tower).
const GIT_APP_NAME = /^(github ?desktop|sourcetree|gitkraken|fork|tower|smartgit|sublime[ _]merge|git ?extensions|gitahead|git-gui|gitg|lazygit|gitup)(\.exe)?$/i
const GIT_APP_TITLE = /\b(github desktop|sourcetree|gitkraken|smartgit|sublime merge|git extensions|gitahead|git gui|lazygit)\b/i

function pagePush(name: string, given: Record<string, unknown>, ctx: PushContext): PushStep | null {
  if (!actsInPage(name, given)) return null
  if (name === 'mcp__desktop__act') {
    let facts: { window?: string; app?: string } | undefined
    try {
      facts = ctx.desktop?.(name, given)
    } catch {
      facts = undefined
    }
    const app = String(facts?.app ?? '').trim()
    const title = `${facts?.window ?? ''} ${stringsOf({ window: given.window, app: given.app, title: given.title }).join(' ')}`
    if (GIT_APP_NAME.test(app) || GIT_APP_TITLE.test(title) || GIT_APP_NAME.test(String(given.app ?? given.window ?? '').trim()))
      return { layer: 'page', why: 'it acts in a git app (GitHub Desktop, Sourcetree, GitKraken ...), where a click pushes or opens a pull request', detail: clip(`${app} ${title}`.trim() || name) }
    return null
  }
  let url: string | undefined
  try {
    url = ctx.pageUrl?.(name, given) ?? ctx.chromeUrl?.(name, given)
  } catch {
    url = undefined
  }
  if (url && CODE_HOST_PAGE.test(url)) {
    // Only what can change a repository there (the fourth review's S1): typing, a page that writes (edit, new, upload,
    // compare, a pull request, settings, a new release, Actions), or a button whose words commit, merge or push.
    // Reading code, issues or a file by clicking is everyday.
    let label: string | undefined
    try {
      label = ctx.refLabel?.(name, given)
    } catch {
      label = undefined
    }
    if (typesOnPage(name, given) || CODE_HOST_WRITE_PAGE.test(url) || (!!label && CODE_HOST_WRITE_BUTTON.test(label)))
      return { layer: 'page', why: 'it types or clicks on a GitHub (or other code host) page where it can commit, merge or open a pull request', detail: clip(url) }
  }
  return null
}

// Code-host pages that write: editing or adding a file, uploading, comparing branches, a pull or merge request, settings,
// a new or edited release, Actions (Run workflow), forking, deleting, importing, a new repository or branch.
const CODE_HOST_WRITE_PAGE =
  /^https?:\/\/[^/?#]+\/[^?#]*\/(edit|new|upload|compare|pull|pulls\/new|merge_requests|pull-requests|settings|releases\/(new|edit)|actions|fork|delete|branches|tags\/new|import|transfer|invitations|security\/advisories\/new|wiki\/_new|wiki\/[^/?#]+\/_edit|-\/(edit|new|merge_requests|settings|ide))(\/|$|[?#])|^https?:\/\/[^/?#]+\/(new|repositories\/new|projects\/new|import|organizations\/new|settings|login\/oauth|codespaces)(\/|$|[?#])|^https?:\/\/(github\.dev|vscode\.dev)\//i
const CODE_HOST_WRITE_BUTTON =
  /\b(commit|merge|squash|rebase and merge|push|create pull request|open pull request|create merge request|update branch|publish|release|delete|archive|transfer|make public|change visibility|fork|create repository|create branch|confirm|save changes|propose changes|upload|run workflow|re-run|approve|enable|disable|add (file|collaborator)|invite)\b/i
function typesOnPage(tool: string, input: Record<string, unknown>): boolean {
  if (tool === 'mcp__claude-in-chrome__computer') return /^(type|key)$/.test(String(input.action ?? ''))
  if (tool === 'mcp__claude-in-chrome__form_input' || tool === 'mcp__claude-in-chrome__javascript_tool' || tool === 'mcp__vibedeck__browser_eval') return true
  if (tool === 'mcp__claude-in-chrome__browser_batch') return Array.isArray(input.actions) && input.actions.some((a) => !!a && typeof a === 'object' && typesOnPage(`mcp__claude-in-chrome__${String((a as { name?: unknown }).name ?? '').replace('mcp__claude-in-chrome__', '')}`, ((a as { input?: unknown }).input ?? {}) as Record<string, unknown>))
  if (tool === 'mcp__vibedeck__browser_act') return /^(type|fill|press|key|select|upload|eval)$/i.test(String(input.action ?? '')) || Array.isArray(input.fields) || typeof input.text === 'string' || typeof input.value === 'string'
  return false
}

// ---- GitHub tools ----

// GitHub MCP servers and connectors: tools that push, create or change a repository, branch, file, pull request or release.
const GITHUB_TOOL = /^mcp__[\w-]*(github|gitlab|bitbucket|git)[\w-]*__/i
const GITHUB_WRITE = /(push|create_or_update_file|create_repository|fork|create_pull_request|update_pull_request|merge|delete_file|create_branch|delete_branch|create_release|update_ref|create_ref|create_commit|commit|add_remote|set_remote|upload|write_file|put_file|update_file|create_file|create_issue|create_gist)/i

// ---- The decision ----

/** Whether one tool call would push to GitHub or add or change a git remote: the layer that saw it, or null. */
export function pushStepOf(tool: string, input: unknown, ctx: PushContext = {}): PushStep | null {
  const name = String(tool ?? '')
  const given = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  if (GITHUB_TOOL.test(name) && GITHUB_WRITE.test(name.replace(GITHUB_TOOL, ''))) return { layer: 'tool', why: 'it uses a GitHub tool that pushes or changes a repository', detail: clip(name) }
  // Every tool that runs a shell line: Bash, PowerShell, Monitor, run_as_admin (ceoTools.ts).
  const line = shellLineOf(name, given)
  if (line) return shellPush(line.command, ctx)
  if (WRITE_TOOLS.has(name)) {
    // A file that runs commands later (Claude Code's settings hooks, .mcp.json servers, slash commands and skills; the
    // sixth review's SF1): each command it would run is read as a Bash line.
    for (const later of laterWritesOf(name, given, ctx.readFile ? (f) => readScript(f, ctx) : undefined)) {
      for (const command of later.commands) {
        const p = shellPush(command, ctx)
        if (p) return { ...p, why: `it writes ${laterFileLabel(later.file)} whose command would run later and ${p.why.replace(/^it /, '')}`, detail: clip(`${later.file}: ${command}`) }
      }
    }
    return writePush(name, given)
  }
  const page = pagePush(name, given, ctx)
  if (page) return page
  // Any other tool that carries a shell command (another engine's shell, an MCP "run command" tool).
  const cmd = given.command ?? given.cli_command ?? given.cmd
  if (typeof cmd === 'string' && cmd.trim() && /(bash|shell|exec|run|command|terminal|cmd)/i.test(name)) return shellPush(cmd, ctx)
  return null
}

/** What the hook answers for a push step: ask, so the owner's own click on a card decides (never CEO mode). */
export const pushAsk = (step: Pick<PushStep, 'why'>): MoneyHookOutput => ({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'ask',
    permissionDecisionReason: `CEO mode never decides pushing to GitHub or changing a git remote (REPO-02): ${step.why}. It waits for the owner's own click on a card.`
  }
})

const PUSH_WORDS_RAW = /\b(git|gh|github|push|remote|origin|upstream)\b/i

/** pushStepOf, failing closed: if reading the step throws, a step with git words in it counts as a push. */
export function pushVerdict(tool: string, input: unknown, ctx: PushContext = {}): PushStep | null {
  try {
    return pushStepOf(tool, input, ctx)
  } catch {
    let raw = ''
    try {
      raw = `${tool} ${JSON.stringify(input)}`
    } catch {
      raw = String(tool)
    }
    return PUSH_WORDS_RAW.test(raw) && PUSH_WORD.test(raw) ? { layer: 'unreadable', why: 'Evani.App couldn’t read this step and it mentions pushing', detail: clip(raw) } : null
  }
}

