// Finding the project's dev servers for the Viewer's Live scene: ports named
// in Claude's .claude/launch.json, Vite configs and package.json scripts (the
// project folder and one level down), plus the usual defaults, which of them
// are answering on this computer, and the HTML pages each one serves.
// Read-only. No Electron here, so the tests run it on a real project.

import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import type { DevServer } from '../shared/viewer'

const COMMON_PORTS = [5173, 5174, 4173, 3000, 8080, 8000, 5500]

function readText(file: string, max = 512 * 1024): string {
  try {
    const st = fs.statSync(file)
    return st.isFile() && st.size <= max ? fs.readFileSync(file, 'utf8') : ''
  } catch {
    return ''
  }
}

function htmlPages(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.html?$/i.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => (a === 'index.html' ? -1 : b === 'index.html' ? 1 : a.localeCompare(b)))
      .slice(0, 40)
  } catch {
    return []
  }
}

function listening(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host })
    const done = (ok: boolean) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(400, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

// Ports named in the project (Claude's launch.json, Vite configs, package.json
// scripts; the root and one folder down), plus the usual defaults, and which
// of them are answering right now.
export async function findDevServers(root: string, ownPort = 0): Promise<DevServer[]> {
  const found = new Map<number, { source: string; dir: string }>()
  const add = (port: number, source: string, dir: string) => {
    if (port > 0 && port < 65536 && !found.has(port)) found.set(port, { source, dir })
  }
  const folders = [root]
  try {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') folders.push(path.join(root, e.name))
    }
  } catch {
    // unreadable
  }
  try {
    const launch = JSON.parse(readText(path.join(root, '.claude', 'launch.json')))
    for (const c of Array.isArray(launch?.configurations) ? launch.configurations : []) {
      const port = Number(c?.port)
      const args = Array.isArray(c?.runtimeArgs) ? c.runtimeArgs.join(' ') : ''
      const cd = /cd\s+(?:\/d\s+)?("?)([^"&]+)\1/i.exec(args)?.[2]?.trim()
      const dir = cd && path.resolve(root, cd).toLowerCase().startsWith(path.resolve(root).toLowerCase()) ? path.resolve(root, cd) : root
      add(port, `.claude/launch.json (${String(c?.name ?? 'config')})`, dir)
    }
  } catch {
    // no launch.json
  }
  for (const dir of folders) {
    const rel = path.relative(root, dir).split(path.sep).join('/')
    for (const name of ['vite.config.ts', 'vite.config.js', 'vite.config.mjs', 'vite.config.mts']) {
      for (const m of readText(path.join(dir, name)).matchAll(/\bport\s*:\s*(\d{2,5})/g)) add(Number(m[1]), `${rel ? rel + '/' : ''}${name}`, dir)
    }
    try {
      const pkg = JSON.parse(readText(path.join(dir, 'package.json')))
      for (const [script, cmd] of Object.entries<string>(pkg?.scripts ?? {})) {
        if (typeof cmd !== 'string') continue
        for (const m of cmd.matchAll(/(?:--port[= ]|\s-p\s+)(\d{2,5})/g)) add(Number(m[1]), `${rel ? rel + '/' : ''}package.json (${script})`, dir)
        if (/\bvite\b/.test(cmd) && !/--port/.test(cmd) && /^(dev|start|serve)$/.test(script)) add(5173, `${rel ? rel + '/' : ''}package.json (${script}, Vite's default)`, dir)
      }
    } catch {
      // no package.json
    }
  }
  for (const port of COMMON_PORTS) add(port, 'common dev port', root)
  // Never offer Evani.App's own dev server.
  if (ownPort) found.delete(ownPort)

  const servers = await Promise.all(
    [...found].map(async ([port, { source, dir }]) => {
      const running = (await listening(port, '127.0.0.1')) || (await listening(port, '::1'))
      return { port, source, running, pages: htmlPages(dir) }
    })
  )
  // Running first, then the ones named in the project, then defaults.
  return servers.sort((a, b) => Number(b.running) - Number(a.running) || Number(a.source === 'common dev port') - Number(b.source === 'common dev port'))
}
