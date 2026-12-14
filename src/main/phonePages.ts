// "Update phone screens", the real parts (phonePagesCore.ts has the rules): can this PC do it, and the deploy.
// The deploy is the relay's deploy.mjs --page-only (in <app>/relay, or <app>/resources/relay in an install:
// relayDeployDir) with this PC's own built phone page, run by run-low (below-normal
// priority), one at a time. It uses the AWS command line's `evani` profile the way the by-hand deploy does; this file
// never reads, keeps, logs or sends a key: availability looks at section names only, and the child's output is dropped
// (only its exit code is logged).

import { app } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { killTree } from './killTree'
import { findOnPath } from './claude'
import { runLowPath } from './runLow'
import { createPagesUpdater, deployArgs, deployNode, deployOutcome, hasAwsProfile, pagesAvailable, relayDeployDir, type DeployOutcome, type PagesUpdater } from './phonePagesCore'
import type { PagesOrder } from '../shared/phonePages'

const DEPLOY_TIMEOUT_MS = 20 * 60_000
const appDir = () => app.getAppPath()

function awsTexts(): string[] {
  const out: string[] = []
  const dir = path.join(os.homedir(), '.aws')
  for (const f of [process.env.AWS_SHARED_CREDENTIALS_FILE ?? path.join(dir, 'credentials'), process.env.AWS_CONFIG_FILE ?? path.join(dir, 'config')]) {
    try {
      out.push(fs.readFileSync(f, 'utf8')) // only tested for a section name; never kept or shown
    } catch {
      // Not there.
    }
  }
  return out
}

const relayDir = () => relayDeployDir(appDir(), (p) => fs.existsSync(p), path.join)
const nodeExe = () => deployNode(findOnPath('node'), process.execPath, !!process.versions.electron)

export function canUpdatePages(rendererDir: string): boolean {
  return pagesAvailable({
    script: !!relayDir(),
    renderer: fs.existsSync(path.join(rendererDir, '.vite', 'manifest.json')) && fs.existsSync(path.join(rendererDir, 'remote.html')),
    node: !!nodeExe(),
    aws: !!findOnPath('aws'),
    profile: hasAwsProfile(awsTexts(), 'evani')
  })
}

function runDeploy(rendererDir: string): Promise<DeployOutcome> {
  return new Promise((resolve) => {
    const node = nodeExe()
    const dir = relayDir()
    if (!node || !dir) return resolve(false)
    const { file, args } = deployArgs({ runLow: runLowPath(), node, deploy: path.join(dir, 'scripts', 'deploy.mjs'), renderer: rendererDir })
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'VIBEDECK_HEALTH_FILE', 'NODE_ENV']) delete env[key]
    let done = false
    const finish = (ok: DeployOutcome, why: string) => {
      if (done) return
      done = true
      clearTimeout(timer)
      console.log(`[remote] phone screens update: ${ok === true ? 'done' : typeof ok === 'string' ? `failed: ${ok}` : 'failed'}${why ? ` (${why})` : ''}`)
      resolve(ok)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(file, args, { cwd: appDir(), env, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] })
    } catch {
      return finish(false, 'could not start')
    }
    const timer = setTimeout(() => {
      if (child.pid) void killTree(child.pid)
      finish(false, 'timed out')
    }, DEPLOY_TIMEOUT_MS)
    timer.unref?.()
    child.once('error', () => finish(false, 'could not start'))
    child.once('exit', (code) => finish(deployOutcome(code), `exit ${code}`))
  })
}

export function createPhonePages(o: {
  rendererDir: string
  relay: () => PagesOrder
  guard: () => Promise<'ok' | 'same' | 'newer'>
  afterDone: () => Promise<void>
  onChange: () => void
}): PagesUpdater {
  return createPagesUpdater({
    available: () => canUpdatePages(o.rendererDir),
    relay: o.relay,
    guard: o.guard,
    deploy: () => runDeploy(o.rendererDir),
    afterDone: o.afterDone,
    onChange: o.onChange
  })
}
