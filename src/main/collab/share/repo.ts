// Evani.Collaborate and a git repo (owner's request, 2026-10-26; docs/collaboration/evani-collaborate-design.md
// "How repos work"). Plain git through simple-git, in the shared folder only:
//   link       the workspace remembers one repo address (GitHub or any git remote; a folder in tests)
//   start      fetch the repo and bring its files in as the starting point, through the scanner
//   commit     every accepted change in the shared folder becomes a local commit (who, which agent)
//   pull       fetch the latest from the repo; the changed files go through the scanner before git
//              writes anything into the shared folder
//   publish    after the group approved it (a key decision): tag the version and push, with THIS PC's
//              own git sign-in. No password or token is ever stored here or sent to a peer.
// Stage 1: the repo lives on the host's PC (the person who started the workspace). No pull requests.
// Hooks never run (core.hooksPath points at an empty folder of ours), links are checked out as plain
// files (core.symlinks=false), and the private folder is outside the repo's folder and also in its
// local ignore list. tests/collabRepo.test.mjs (local bare repos only, never a real remote).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { simpleGit, type SimpleGit } from 'simple-git'
import { checkBranch, checkRepoUrl } from '../core/repoUrl'

const SAFE_ENV = /^(path|systemroot|windir|comspec|pathext|home|userprofile|appdata|localappdata|temp|tmp|tmpdir|homedrive|homepath|lang|language|lc_[a-z_]+|systemdrive|programfiles|programfiles\(x86\)|programw6432|programdata|ssh_auth_sock|ssh_agent_pid|gcm_[a-z_]+)$/i

export interface TreeEntry {
  path: string
  mode: string
  sha: string
  kind: 'file' | 'link' | 'submodule'
}

export interface Change {
  path: string
  status: 'A' | 'M' | 'D'
}

export interface RepoAuthor {
  name: string
  agent?: string
}

export function createRepo(o: { dir: string; noHooksDir: string; timeoutMs?: number }) {
  fs.mkdirSync(o.noHooksDir, { recursive: true })
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) if (SAFE_ENV.test(k) && v !== undefined) env[k] = v
  env.GIT_TERMINAL_PROMPT = '0' // never wait on a typed prompt; a sign-in window (Git Credential Manager) still works
  const git: SimpleGit = simpleGit({
    baseDir: o.dir,
    timeout: { block: o.timeoutMs ?? 10 * 60_000 },
    config: [`core.hooksPath=${o.noHooksDir.replace(/\\/g, '/')}`, 'core.symlinks=false', 'core.autocrlf=false', 'core.longpaths=true', 'commit.gpgsign=false', 'tag.gpgsign=false'],
    unsafe: { allowUnsafeHooksPath: true }, // only to point hooks AWAY from the repo, at our own empty folder
    allowEnvironment: ['GIT_TERMINAL_PROMPT']
  }).env(env)

  const isRepo = () => fs.existsSync(path.join(o.dir, '.git'))
  const raw = (args: string[]) => git.raw(args)

  async function identityArgs(): Promise<string[]> {
    // The person's own git name and email when set; otherwise a plain Evani one, only for these commits.
    const name = (await raw(['config', '--get', 'user.name']).catch(() => '')).trim()
    const email = (await raw(['config', '--get', 'user.email']).catch(() => '')).trim()
    return [...(name ? [] : ['-c', 'user.name=Evani.Collaborate']), ...(email ? [] : ['-c', 'user.email=collaborate@evani.invalid'])]
  }

  async function writeExclude(): Promise<void> {
    const f = path.join(o.dir, '.git', 'info', 'exclude')
    fs.mkdirSync(path.dirname(f), { recursive: true })
    const have = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''
    const lines = ['/private/', 'private/', '.~collab-*']
    const add = lines.filter((l) => !have.split(/\r?\n/).includes(l))
    if (add.length) fs.appendFileSync(f, `${have && !have.endsWith('\n') ? '\n' : ''}# Evani.Collaborate: the private folder never goes in this repo\n${add.join('\n')}\n`)
  }

  return {
    dir: o.dir,
    isRepo,

    async init(url: string, branch: string): Promise<void> {
      const u = checkRepoUrl(url)
      const b = checkBranch(branch)
      if (!u.ok) throw new Error(u.why)
      if (!b) throw new Error('That branch name is not usable.')
      if (!isRepo()) await raw(['init', '-q', '-b', b])
      const remotes = await git.getRemotes(false)
      if (remotes.some((r) => r.name === 'origin')) await raw(['remote', 'set-url', 'origin', u.url])
      else await raw(['remote', 'add', 'origin', u.url])
      await writeExclude()
    },

    // The repo's newest commit on the branch (fetched into origin/<branch>), or null when it has none yet.
    async fetch(branch: string): Promise<string | null> {
      const b = checkBranch(branch)
      if (!b) throw new Error('That branch name is not usable.')
      const remote = (await raw(['ls-remote', '--heads', 'origin', `refs/heads/${b}`])).trim()
      if (!remote) return null
      await raw(['fetch', '--no-tags', '--no-recurse-submodules', 'origin', `+refs/heads/${b}:refs/remotes/origin/${b}`])
      return (await raw(['rev-parse', `refs/remotes/origin/${b}`])).trim()
    },

    async tree(ref: string): Promise<TreeEntry[]> {
      const out = await raw(['ls-tree', '-r', '-z', '--full-tree', ref])
      return out
        .split('\0')
        .filter(Boolean)
        .map((line) => {
          const tab = line.indexOf('\t')
          const [mode, type, sha] = line.slice(0, tab).split(' ')
          const p = line.slice(tab + 1)
          return { path: p, mode, sha, kind: mode === '120000' ? 'link' : type === 'commit' ? 'submodule' : 'file' } as TreeEntry
        })
    },

    blob: (sha: string): Promise<Buffer> => {
      if (!/^[0-9a-f]{40,64}$/.test(sha)) return Promise.reject(new Error('bad object'))
      return git.binaryCatFile(['blob', sha]) as unknown as Promise<Buffer>
    },
    blobAt: async (ref: string, p: string): Promise<{ sha: string; mode: string } | null> => {
      const out = (await raw(['ls-tree', '-z', ref, '--', p])).split('\0').filter(Boolean)[0]
      if (!out) return null
      const [mode, , sha] = out.slice(0, out.indexOf('\t')).split(' ')
      return { sha, mode }
    },

    head: async (): Promise<string | null> => (await raw(['rev-parse', '--verify', '-q', 'HEAD']).catch(() => '')).trim() || null,
    mergeBase: async (a: string, b: string): Promise<string | null> => (await raw(['merge-base', a, b]).catch(() => '')).trim() || null,

    async changed(from: string, to: string): Promise<Change[]> {
      const out = await raw(['diff', '--name-status', '-z', '--no-renames', from, to])
      const parts = out.split('\0').filter(Boolean)
      const list: Change[] = []
      for (let i = 0; i + 1 < parts.length; i += 2) {
        const s = parts[i][0]
        list.push({ path: parts[i + 1], status: s === 'A' ? 'A' : s === 'D' ? 'D' : 'M' })
      }
      return list
    },

    // Point the branch at a fetched commit without touching files (after the files were brought in).
    async adopt(commit: string, branch: string): Promise<void> {
      await raw(['reset', '-q', '--mixed', commit])
      await raw(['branch', '-q', '-f', `--set-upstream-to=origin/${branch}`]).catch(() => {})
    },

    // One accepted change, one commit. Nothing to commit (the same content) is fine.
    async commit(paths: string[], message: string, author: RepoAuthor): Promise<string | null> {
      if (!isRepo() || !paths.length) return null
      await raw(['add', '-A', '--', ...paths])
      const staged = (await raw(['diff', '--cached', '--name-only', '--', ...paths])).trim()
      if (!staged) return null
      const who = `${author.name.replace(/[<>\n]/g, '')}${author.agent ? ` (agent ${author.agent.replace(/[<>\n]/g, '')})` : ''}`
      await raw([...(await identityArgs()), 'commit', '-q', '--no-verify', '-m', message.slice(0, 2000), `--author=${who} <collaborate@evani.invalid>`, '--', ...paths])
      return (await raw(['rev-parse', 'HEAD'])).trim()
    },

    // After a pull: record the repo's commit as merged in, keeping the files as they now are.
    async recordMerge(remote: string, message: string): Promise<string> {
      await raw(['add', '-A', '--', '.'])
      const tree = (await raw(['write-tree'])).trim()
      const head = (await raw(['rev-parse', 'HEAD'])).trim()
      const ids = await identityArgs()
      const commit = (await raw([...ids, 'commit-tree', tree, '-p', head, '-p', remote, '-m', message])).trim()
      await raw(['reset', '-q', '--soft', commit])
      return commit
    },

    clean: async (): Promise<boolean> => !(await raw(['status', '--porcelain', '--untracked-files=all'])).trim(),

    // Stage 2, publishing from a member's PC: one commit whose files are exactly this shared folder,
    // on top of the repo's commit the workspace last matched (so nothing in the repo is undone).
    async snapshotCommit(parent: string, message: string, author: RepoAuthor): Promise<string> {
      if (!/^[0-9a-f]{40,64}$/.test(parent)) throw new Error('bad commit')
      await writeExclude()
      await raw(['read-tree', parent])
      await raw(['add', '-A', '--', '.'])
      const tree = (await raw(['write-tree'])).trim()
      const who = author.name.replace(/[<>\n]/g, '').slice(0, 80) || 'Evani.Collaborate'
      const commit = (await raw([...(await identityArgs()), 'commit-tree', tree, '-p', parent, '-m', `${message.slice(0, 2000)}\n\nPublished from ${who}’s PC (Evani.Collaborate).`])).trim()
      await raw(['update-ref', 'HEAD', commit])
      return commit
    },

    // Stage 2, a file changed both here and in the repo: git's own three-way merge of the text
    // (git merge-file). clean: no overlapping changes, data is the merged text; otherwise data has
    // conflict markers and is never written anywhere (people choose instead).
    async mergeText(ours: Uint8Array, base: Uint8Array | null, theirs: Uint8Array): Promise<{ clean: boolean; data: Buffer }> {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evani-collab-merge-'))
      try {
        const f = (n: string, d: Uint8Array) => {
          const p = path.join(dir, n)
          fs.writeFileSync(p, d)
          return p
        }
        const args = ['merge-file', '-p', '-L', 'here', '-L', 'base', '-L', 'repo', f('ours', ours), f('base', base ?? new Uint8Array()), f('theirs', theirs)]
        return await new Promise((resolve, reject) => {
          execFile('git', args, { cwd: dir, env, encoding: 'buffer', windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 60_000 }, (error, stdout) => {
            const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? ((error as { code: number }).code) : -1) : 0
            if (code < 0 || code > 127) return reject(new Error('git couldn’t merge the file'))
            resolve({ clean: code === 0, data: Buffer.from(stdout as unknown as Buffer) })
          })
        })
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },

    async publish(tag: string, note: string, branch: string): Promise<string> {
      const head = (await raw(['rev-parse', 'HEAD'])).trim()
      await raw([...(await identityArgs()), 'tag', '-a', tag, '-m', note || tag, head])
      try {
        await raw(['push', 'origin', `HEAD:refs/heads/${branch}`])
        await raw(['push', 'origin', `refs/tags/${tag}`])
      } catch (e) {
        await raw(['tag', '-d', tag]).catch(() => {})
        const m = e instanceof Error ? e.message : String(e)
        if (/non-fast-forward|fetch first|rejected/i.test(m)) throw new Error('The repo has newer work than this workspace. Pull the latest first, then publish again.')
        if (/Authentication|could not read Username|denied|403|401/i.test(m)) throw new Error('Git couldn’t sign in to the repo with your own git sign-in on this PC. Sign in to git (for example by pushing once from a terminal), then try again.')
        throw new Error(`Git couldn’t push: ${m.split('\n').filter(Boolean).slice(-1)[0] ?? m}`.slice(0, 300))
      }
      return head
    },

    // Does git leave this path out (the local ignore list)? check-ignore prints the path only when it does.
    ignored: async (p: string): Promise<boolean> => (await raw(['check-ignore', '--no-index', '--', p]).catch(() => '')).trim().length > 0
  }
}
export type CollabRepo = ReturnType<typeof createRepo>
