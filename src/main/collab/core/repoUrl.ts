// Which git repo addresses a workspace may link to (owner's request, 2026-10-26): GitHub or any git
// remote, over https or ssh, or a folder on this PC (a bare repo; the tests use only those).
// Never an address with a password or token in it: each person pushes with their own git sign-in on
// their own PC, and nothing about it is shared with peers or stored in the workspace.
// Pure. tests/collabRepo.test.mjs.

export type RepoUrlCheck = { ok: true; url: string } | { ok: false; why: string }

export function checkRepoUrl(input: unknown): RepoUrlCheck {
  if (typeof input !== 'string') return { ok: false, why: 'Paste the repo’s address.' }
  const url = input.trim()
  if (!url || url.length > 400 || /[\s\0"'`<>|;&$]/.test(url)) return { ok: false, why: 'That repo address has characters git won’t take.' }
  if (url.startsWith('-')) return { ok: false, why: 'That repo address is not usable.' }
  // https://host/owner/repo(.git)
  if (/^https:\/\//i.test(url)) {
    let u: URL
    try {
      u = new URL(url)
    } catch {
      return { ok: false, why: 'That repo address is not usable.' }
    }
    if (u.username || u.password) return { ok: false, why: 'Leave the password or token out of the address: git asks for your own sign-in when you publish.' }
    if (!u.hostname || u.search || u.hash) return { ok: false, why: 'That repo address is not usable.' }
    return { ok: true, url }
  }
  // git@host:owner/repo.git or ssh://git@host/owner/repo.git
  if (/^ssh:\/\/[A-Za-z0-9._-]+@[A-Za-z0-9.-]+(:\d+)?\/[A-Za-z0-9._\/-]+$/.test(url)) return { ok: true, url }
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9._\/-]+$/.test(url)) return { ok: true, url }
  // A folder on this PC: C:\repos\game.git, C:/repos/game.git, or file:///C:/repos/game.git
  if (/^file:\/\/\/[A-Za-z]:[\\/]/.test(url) || /^[A-Za-z]:[\\/]/.test(url) || /^\/[^/]/.test(url)) {
    if (url.split(/[\\/]/).includes('..')) return { ok: false, why: 'That folder address is not usable.' }
    return { ok: true, url }
  }
  if (/^http:\/\//i.test(url)) return { ok: false, why: 'Use the https:// address: plain http would send your sign-in unprotected.' }
  return { ok: false, why: 'That doesn’t look like a git repo address (https://…, git@…:… or a folder).' }
}

// A branch name git and we both accept.
export function checkBranch(input: unknown): string | null {
  if (typeof input !== 'string') return null
  const b = input.trim()
  if (!b || b.length > 100 || b.startsWith('-') || b.startsWith('/') || b.endsWith('/') || b.endsWith('.lock') || b.includes('..') || b.includes('//') || b.includes('@{')) return null
  return /^[A-Za-z0-9._\/-]+$/.test(b) ? b : null
}
