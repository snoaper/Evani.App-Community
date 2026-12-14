// Is this the Rust app (rust-shell/) running a build of this repo made on this
// PC? Then Restart & update builds and installs the Rust package from that
// folder (rust-shell/scripts/shell-updater.mjs), like the Electron copy does
// from its own folder (scripts/updater.mjs).
//
// The rule: the main-process code runs as the shell's Node sidecar
// (EVANI_SHELL=1), and the running build's stamp (vibedeck-build.json next to
// the main bundle; rust-shell/scripts/package.mjs --self writes it) names its
// `source`: an absolute folder that exists and holds package.json and
// rust-shell/scripts/shell-updater.mjs. A downloaded install has no `source`
// and keeps the download updater (appUpdate.ts).
//
// The logic (selfBuildSourceFrom, shellPidFrom) is plain, for tests
// (tests/shellSelfBuild.test.mjs).

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'

export const SHELL_UPDATER = path.join('rust-shell', 'scripts', 'shell-updater.mjs')

// In the Rust app every update is a full one: the window-only update
// (liveUpdate.ts) builds into the source folder's out/, which this app doesn't run from.
export const SHELL_NOT_LIVE = 'In the Rust app every update uses Restart & update.'

// Running as the Rust shell's Node sidecar: EVANI_SHELL=1 and the bridge its
// boot file sets up (rust-shell/bridge/sidecar-boot.cjs). Not just the
// variable: everything the app starts (sessions, terminals, test instances)
// inherits it.
export function isShellSidecar(env: Record<string, string | undefined>, g: object = globalThis): boolean {
  return env.EVANI_SHELL === '1' && !!(g as { __evaniBridge?: unknown }).__evaniBridge
}

export interface SelfBuildFacts {
  shell: boolean // isShellSidecar
  stamp: { source?: unknown } | null // the running build's vibedeck-build.json
  exists(file: string): boolean
}

// Running as the Rust shell's sidecar at all (a self-build or not).
export const inShell = (): boolean => isShellSidecar(process.env)

// The repo this app was built from, or null (not the shell, or not a self-build).
export function selfBuildSourceFrom(f: SelfBuildFacts): string | null {
  if (!f.shell) return null
  const source = f.stamp?.source
  if (typeof source !== 'string' || !source.trim() || !path.isAbsolute(source)) return null
  const dir = path.resolve(source)
  if (!f.exists(dir) || !f.exists(path.join(dir, 'package.json')) || !f.exists(path.join(dir, SHELL_UPDATER))) return null
  return dir
}

// Is `folder` the one Evani.App is built from (`source`)? Then that project is
// Evani.App's own and gets restart_and_update (update.ts isVibeDeckFolder).
export function sameFolder(folder: string, source: string, platform: NodeJS.Platform = process.platform): boolean {
  const a = path.resolve(folder)
  const b = path.resolve(source)
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

// The app's own pid as an updater sees it: the shell's (the sidecar is its
// direct child), else this process.
export function shellPidFrom(shell: boolean, pid: number, ppid: number): number {
  return shell && ppid > 0 ? ppid : pid
}

function isInside(file: string, dir: string): boolean {
  const rel = path.relative(path.resolve(dir).toLowerCase(), path.resolve(file).toLowerCase())
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}

// Node for the Rust app's updater: Node on PATH, else the repo's pinned Node
// (rust-shell/.tmp-node), else a copy of the install's own node.exe (`copyFrom`)
// at `copyTo`: the install folder gets replaced, so the updater never runs from it.
export const PINNED_NODE = path.join('rust-shell', '.tmp-node', 'node-x86_64-pc-windows-msvc.exe')
export function pickShellNode(o: {
  onPath: string | null
  repo: string
  shellExe: string | undefined
  copyTo: string
  exists(file: string): boolean
}): { node: string; copyFrom?: string } | null {
  const installDir = o.shellExe ? path.dirname(o.shellExe) : null
  if (o.onPath && !(installDir && isInside(o.onPath, installDir))) return { node: o.onPath }
  const pinned = path.join(o.repo, PINNED_NODE)
  if (o.exists(pinned)) return { node: pinned }
  const installed = installDir ? path.join(installDir, 'node.exe') : null
  if (installed && o.exists(installed)) return { node: o.copyTo, copyFrom: installed }
  // A copy left by an earlier update still works.
  if (o.exists(o.copyTo)) return { node: o.copyTo }
  return null
}

// The updater's command line (rust-shell/scripts/shell-updater.mjs; `--detach`
// goes straight after the script when it starts itself outside the process tree).
// Settings › Recover (recover.ts): `extra` ['--recover', ...], and no repo in a download install.
export function shellUpdaterArgs(o: { script: string; shellPid: number; shellExe: string; dataDir: string; repo: string | null; extra?: string[] }): string[] {
  return [
    o.script,
    '--pid', String(o.shellPid),
    '--install-dir', path.dirname(o.shellExe),
    '--data-dir', o.dataDir,
    ...(o.repo ? ['--repo', o.repo] : []),
    '--kill-after-wait',
    '--source', 'app',
    ...(o.extra ?? [])
  ]
}

// Build first (updateStage.ts): the same updater with --stage builds and test-starts
// the new version while Evani.App keeps running. `--pid`: the Evani.App that will
// install it (its claim on the build set aside); nothing waits for it to close.
export function shellStageArgs(o: { script: string; shellPid: number; shellExe: string; dataDir: string; repo: string }): string[] {
  return [o.script, '--stage', '--pid', String(o.shellPid), '--install-dir', path.dirname(o.shellExe), '--data-dir', o.dataDir, '--repo', o.repo, '--source', 'app']
}

function readStamp():{ source?: unknown } | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'vibedeck-build.json'), 'utf8')) as { source?: unknown }
  } catch {
    return null
  }
}

// Decided once: the stamp belongs to the build that started.
let decided: string | null | undefined
export function selfBuildSource(): string | null {
  if (decided === undefined) decided = selfBuildSourceFrom({ shell: inShell(), stamp: readStamp(), exists: (f) => fs.existsSync(f) })
  return decided
}

export const selfBuilt = (): boolean => selfBuildSource() !== null

// The folder this app is built from: the self-build's repo, else the app's own folder.
export const updateSourceDir = (): string => selfBuildSource() ?? app.getAppPath()

export const shellPid = (): number => shellPidFrom(inShell(), process.pid, process.ppid)
