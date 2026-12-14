// The engine's own check of a round's close-up evidence (TOOL-45, the owner's rule of 2026-12-03), run at the Evani.commons
// hand-in (commons/index.ts closeupOf, FlowDeps.closeupCheck): Evani.Dev's tools/studio/closeup-crops.mjs
//   check <file> --picture <round png> --json
// exit 0: clean; exit 2: one problem per line on stderr, and its last stdout line is { ok: false, problems: [...] }.
// Hidden (windowsHide), below normal priority (run-low.mjs), in the project's own folder, with a time limit. A project with
// no such checker (an older engine) answers null. Anything else that goes wrong (no Node, a crash, the time limit) answers
// `failed` with why: Evani.App has checked the evidence itself already, so that is never a refusal on its own.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export const CLOSEUP_CHECKER = ['tools', 'studio', 'closeup-crops.mjs'] as const
const TIME_LIMIT_MS = 60_000

export interface CloseupCheckRun {
  projectDir: string
  file: string
  picture: string
  node: string
  // run-low.mjs, which starts the checker below normal priority; null: run it directly.
  runLow: string | null
  env?: NodeJS.ProcessEnv
  // For tests: the process runner (execFile's shape).
  exec?: (cmd: string, args: string[], o: { cwd: string; env?: NodeJS.ProcessEnv; windowsHide: true; timeout: number; maxBuffer: number }) => Promise<{ code: number; stdout: string; stderr: string }>
}
export type CloseupCheck = { ok: true } | { ok: false; problems: string[] } | { failed: string } | null

const runExec: NonNullable<CloseupCheckRun['exec']> = (cmd, args, o) =>
  new Promise((resolve) => {
    execFile(cmd, args, { ...o, windowsHide: true }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? ((error as unknown as { code: number }).code) : -1
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') + (error !== null && code === -1 ? ` ${error.message}` : '') })
    })
  })

// The problems the checker named: its --json line first, else its stderr lines.
export function checkerProblems(stdout: string, stderr: string): string[] {
  const last = stdout.trim().split(/\r?\n/).pop() ?? ''
  try {
    const v = JSON.parse(last) as { problems?: unknown }
    if (Array.isArray(v.problems)) {
      const out = v.problems.map((x) => (typeof x === 'string' ? x : typeof x === 'object' && x !== null && typeof (x as { message?: unknown }).message === 'string' ? (x as { message: string }).message : JSON.stringify(x))).filter((x) => x.trim() !== '')
      if (out.length) return out
    }
  } catch {
    // not JSON: its stderr lines say it
  }
  return stderr.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
}

export async function runCloseupCheck(r: CloseupCheckRun): Promise<CloseupCheck> {
  const script = path.join(r.projectDir, ...CLOSEUP_CHECKER)
  if (!fs.existsSync(script)) return null
  const args = [script, 'check', r.file, '--picture', r.picture, '--json']
  const [cmd, all] = r.runLow ? [r.node, [r.runLow, r.node, ...args]] : [r.node, args]
  const out = await (r.exec ?? runExec)(cmd, all, { cwd: r.projectDir, ...(r.env ? { env: r.env } : {}), windowsHide: true, timeout: TIME_LIMIT_MS, maxBuffer: 1024 * 1024 })
  if (out.code === 0) return { ok: true }
  if (out.code === 2) {
    const problems = checkerProblems(out.stdout, out.stderr)
    return { ok: false, problems: problems.length ? problems : ['the evidence was refused without a reason'] }
  }
  return { failed: `the engine’s close-up check did not run to the end (exit ${out.code})${out.stderr.trim() ? `: ${out.stderr.trim().split(/\r?\n/)[0].slice(0, 200)}` : ''}` }
}
