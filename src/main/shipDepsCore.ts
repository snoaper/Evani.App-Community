// The pipeline's deps that touch the outside (the push audit, GitHub's privacy answer, the checks after a merge),
// shared by the app (src/main/pcSync.ts) and the script (scripts/update-ship.mjs) so both run the same routine.
// No Electron; every child runs asynchronously (nothing here may block the background program's main thread). git
// itself runs through src/main/git.ts in the app and through the script's own runner (scripts/update-ship.mjs gitSpawn).

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { mergeChecksWhy, repoOf } from './pcSyncCore.ts'
import { privacyAnswerFrom, type PrivacyAnswer } from './shipPipelineCore.ts'

// A path as `git rev-parse --git-path` printed it (relative to the folder, or absolute in a worktree).
export const existsIn =
  (dir: string) =>
  (p: string): Promise<boolean> =>
    fs.promises.access(path.resolve(dir, p)).then(
      () => true,
      () => false
    )

// The push audit in its own process (scripts/pushAudit.mjs, unchanged): what blocks, in a few words; [] = clean.
export function spawnAudit(dir: string, node: string, env: NodeJS.ProcessEnv = process.env) {
  return (range: string, shared?: string | null): Promise<string[]> =>
    new Promise((done) => {
      const child = spawn(node, [path.join(dir, 'scripts', 'pushAudit.mjs'), '--range', range, ...(shared ? ['--shared', shared] : []), '--env-auto', '--json'], {
        cwd: dir,
        windowsHide: true,
        env: { ...env, ELECTRON_RUN_AS_NODE: '1' }
      })
      let out = ''
      child.stdout.on('data', (c) => (out += c))
      child.on('error', () => done(['the push audit couldn’t run']))
      child.on('close', (code) => {
        try {
          const r = JSON.parse(out) as { findings: { kind: string; path: string; block?: boolean }[] }
          const blocking = r.findings.filter((f) => f.block).map((f) => `${f.kind} in ${f.path}`)
          done(code === 0 && !blocking.length ? [] : blocking.length ? blocking : ['the push audit couldn’t finish'])
        } catch {
          done(['the push audit couldn’t finish'])
        }
      })
    })
}

// GitHub's answer with no sign-in sent (a private repo is "not found"), with its limit headers for the log.
export async function githubPrivacy(url: string, fetchImpl: typeof fetch = fetch): Promise<PrivacyAnswer> {
  const r = repoOf(url)
  if (!r) return { private: null, error: 'not a GitHub address' }
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.repo)}`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Evani.App' },
      signal: AbortSignal.timeout(15_000)
    })
    return privacyAnswerFrom(res.status, res.headers, res.status === 200 ? await res.json().catch(() => null) : null)
  } catch (e) {
    const name = (e as Error).name
    return { private: null, error: name === 'TimeoutError' || name === 'AbortError' ? 'no answer within 15 s' : 'no connection' }
  }
}

// After a merge of the other PC's work: npm run test:quick against the pre-merge head, in its own hidden process.
export function spawnChecks(dir: string, node: string, o: { env?: NodeJS.ProcessEnv; log?: (line: string) => void; kill?: (pid: number) => void } = {}) {
  return (base: string): Promise<{ ok: boolean; why?: string }> =>
    new Promise((done) => {
      const child = spawn(node, [path.join(dir, 'scripts', 'test-quick.mjs'), '--base', base], { cwd: dir, windowsHide: true, env: { ...(o.env ?? process.env), ELECTRON_RUN_AS_NODE: '1' } })
      let tail = ''
      const take = (c: Buffer) => (tail = (tail + String(c)).slice(-4000))
      child.stdout.on('data', take)
      child.stderr.on('data', take)
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        if (child.pid) (o.kill ?? ((pid) => process.kill(pid)))(child.pid)
      }, 30 * 60_000)
      child.on('error', () => {
        clearTimeout(timer)
        done({ ok: false, why: 'the checks couldn’t start' })
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        o.log?.(`Checks after the merge (test:quick --base ${base.slice(0, 8)}) ended with ${code}`)
        done(code === 0 ? { ok: true } : { ok: false, why: mergeChecksWhy(code, tail, timedOut) })
      })
    })
}
