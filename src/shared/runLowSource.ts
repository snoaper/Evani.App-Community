// The text of scripts/run-low.mjs, so Evani.App can write it next to its data (src/main/runLow.ts) and every
// project's workers can run commands at below-normal priority, from Bash or PowerShell alike. Keep it identical to
// scripts/run-low.mjs (tests/runLow.test.mjs checks). No imports; shared by the main process and tests.

export const RUN_LOW_SOURCE = String.raw`#!/usr/bin/env node
// run-low: run a command at below-normal priority. Works the same from Git Bash,
// PowerShell and cmd, because there is no quoting trick in it:
//
//   node run-low.mjs <command> [args...]
//
// It lowers its own priority first (so everything the command starts inherits it),
// starts the command with the same console (output and input pass straight through),
// lowers the command too, ends with the command's exit code, and ends the command
// (and what it started) if it is interrupted. Windows built-ins and .cmd files (dir,
// npm) work: when a plain start fails, it retries through the shell.
//
// While Evani.App streams live (its Live Stream tab), a new command waits for the stream to end
// so the stream stays smooth: Evani.App keeps a small flag file fresh while it is live (a beat
// every 10 s, next to this file's folder: <its data folder>/live-stream.json, or EVANI_LIVE_FLAG)
// and removes it when the stream ends. A flag not refreshed for 30 s (Evani.App stopped or
// crashed), or whose Evani.App is gone, counts as no stream.
//
// This replaces: cmd /c 'start "" /belownormal /b /wait ...' , which Git Bash mangles
// into \"\" so Windows pops up "Windows cannot find '\\'".
// A copy of this file is kept in src/shared/runLowSource.ts (Evani.App writes it next to
// its data so every project can reach it); tests/runLow.test.mjs checks the two match.

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const USAGE = 'Usage: node run-low.mjs <command> [args...]   (runs the command at below-normal priority)'

function lower(pid) {
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
  } catch {
    // Not allowed or already gone: the command still runs.
  }
}

export const LIVE_STALE_MS = 30000
export const LIVE_WAIT_WORDS = 'A live stream is running; this will start when it ends.'

export function liveFlagFile() {
  if (process.env.EVANI_LIVE_FLAG) return process.env.EVANI_LIVE_FLAG
  try {
    return path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'live-stream.json')
  } catch {
    return ''
  }
}

// Whether Evani.App is streaming live now (its flag is there, fresh, and its process runs).
export function streamIsLive(file = liveFlagFile(), now = Date.now()) {
  if (!file) return false
  let flag
  try {
    flag = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return false
  }
  const beat = Number(flag && flag.beat)
  if (!Number.isFinite(beat) || Math.abs(now - beat) > LIVE_STALE_MS) return false
  const pid = Number(flag && flag.pid)
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0)
    } catch (e) {
      if (e && e.code === 'ESRCH') return false
    }
  }
  return true
}

// One argument for cmd.exe when the shell has to be used.
function shellQuote(arg) {
  return /[\s&|<>^"()%!]/.test(arg) || arg === '' ? '"' + arg.replace(/"/g, '\\"') + '"' : arg
}

function killTree(child) {
  if (!child || child.pid === undefined || child.exitCode !== null) return
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 8000, killSignal: 'SIGKILL' }) // time-limited like killTree.ts: taskkill can hang
    } catch {
      // Gone already.
    }
  } else {
    try {
      child.kill('SIGTERM')
    } catch {
      // Gone already.
    }
  }
}

// Runs argv[0] with argv[1..]; resolves with the exit code to finish with.
export function runLow(argv, options = {}) {
  const [command, ...args] = argv
  if (!command) {
    process.stderr.write(USAGE + '\n')
    return Promise.resolve(2)
  }
  const stdio = options.stdio ?? 'inherit'
  // Everything the command starts inherits this, so lower ourselves before starting it.
  lower(0)

  return new Promise((resolve) => {
    let child = null
    let finished = false
    let stopping = false
    let waitTimer = null
    const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP'] : ['SIGINT', 'SIGTERM', 'SIGHUP']
    const onSignal = () => {
      stopping = true
      if (waitTimer) {
        clearInterval(waitTimer)
        waitTimer = null
      }
      if (!child) return done(130)
      killTree(child)
    }
    const done = (code) => {
      if (finished) return
      finished = true
      for (const s of signals) process.removeListener(s, onSignal)
      resolve(code)
    }

    function start(useShell) {
      const c = useShell ? spawn([command, ...args].map(shellQuote).join(' '), { stdio, shell: true, windowsHide: false }) : spawn(command, args, { stdio, shell: false, windowsHide: false })
      child = c
      if (c.pid !== undefined) lower(c.pid)
      c.on('error', (e) => {
        // Not a program file (dir, a .cmd): try again through the shell, once.
        if (!useShell && process.platform === 'win32' && (e.code === 'ENOENT' || e.code === 'EINVAL')) return start(true)
        process.stderr.write('run-low: could not start "' + command + '": ' + e.message + '\n')
        done(127)
      })
      c.on('close', (code, signal) => {
        // A start that failed (and was retried through the shell) also reports a close; ignore it.
        if (c !== child) return
        if (stopping) return done(130)
        if (code !== null) return done(code)
        done(signal ? 128 + (os.constants.signals[signal] ?? 1) : 1)
      })
    }

    for (const s of signals) process.on(s, onSignal)
    // A live stream first: say why once, then start as soon as it ends.
    if (!streamIsLive()) return start(false)
    process.stderr.write('run-low: ' + LIVE_WAIT_WORDS + '\n')
    waitTimer = setInterval(() => {
      if (stopping || streamIsLive()) return
      clearInterval(waitTimer)
      waitTimer = null
      start(false)
    }, options.livePollMs ?? 5000)
  })
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  runLow(process.argv.slice(2)).then((code) => process.exit(code))
}
`
