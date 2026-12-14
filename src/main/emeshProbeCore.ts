// E.Mesh on this PC (the Evani Bible's TOOL-46; the logic: src/shared/emesh.ts). Finds E.Mesh's folder, reads its own
// capability.json and the hardware_spec.json it names, runs the capability file's own install checks, and asks
// emeshStatusOf whether the prompt engine may offer it. Read-only: it never starts, installs or changes anything in
// E.Mesh's folder. Electron-free (tests/emesh.test.mjs runs it on temp folders); promptEngineer.ts passes in the PC's facts.
// Anything missing or unreadable: E.Mesh is off, quietly.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chooseEmeshDir } from '../shared/emeshService'
import {
  EMESH_CAPABILITY_FILE,
  emeshStatusOf,
  parseCapability,
  type EmeshInstallCheck,
  type EmeshPcFacts,
  type EmeshStatus
} from '../shared/emesh'

/**
 * The one folder to read E.Mesh's capability and hardware files from: the same as the E.Mesh tab's (TOOL-47,
 * src/shared/emeshService.ts chooseEmeshDir): the folder the owner chose in Settings › Tabs › E.Mesh, else E.Mesh's own
 * default (%LOCALAPPDATA%\E.Mesh). Never a folder found by its name or beside a project: a look-alike folder's capability
 * file would otherwise reach the prompt engine's words (the security review of 7 Dec 2026).
 */
export function emeshDirCandidates(o: { setting?: unknown; localAppData?: string }): string[] {
  const choice = chooseEmeshDir({ setting: o.setting, localAppData: o.localAppData, join: path.join })
  return choice ? [path.resolve(choice.dir)] : []
}

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

/** The capability file's own install checks, run against E.Mesh's folder. No check could be read: not installed. */
export function emeshInstalled(dir: string, checks: readonly EmeshInstallCheck[], env: Record<string, string | undefined>): boolean {
  if (!checks.length) return false
  return checks.every((c) => {
    try {
      if (c.kind === 'file') return fs.statSync(path.join(dir, c.rel)).isFile()
      if (c.kind === 'json-true') {
        const j = readJson(path.join(dir, c.rel)) as Record<string, unknown> | null
        return !!j && j[c.key] === true
      }
      const own = c.jsonFile ? (readJson(path.join(dir, c.jsonFile)) as Record<string, unknown> | null) : null
      const set = (c.envVar && env[c.envVar]?.trim()) || (own && c.jsonKey && typeof own[c.jsonKey] === 'string' ? String(own[c.jsonKey]) : '')
      const models = set ? path.resolve(dir, set) : path.join(dir, c.defaultDir)
      return fs.statSync(path.join(models, c.rel)).isDirectory()
    } catch {
      return false
    }
  })
}

/** Free space on the drive a folder is on, in MB (undefined when it can't be told). */
export function freeDiskMb(dir: string): number | undefined {
  try {
    const s = fs.statfsSync(dir)
    return (Number(s.bavail) * Number(s.bsize)) / (1024 * 1024)
  } catch {
    return undefined
  }
}

/** Windows' build number from os.release() ("10.0.26300" -> 26300). */
export const windowsBuildOf = (release: string): number | undefined => {
  const n = Number(String(release).split('.')[2])
  return Number.isFinite(n) && n > 0 ? n : undefined
}

export interface EmeshProbeInput {
  dirs: readonly string[] // emeshDirCandidates
  pc: Omit<EmeshPcFacts, 'freeDiskMb'> // the graphics cards, memory, Windows build (freeDiskMb is read here)
  env?: Record<string, string | undefined>
  freeDiskMbOf?: (dir: string) => number | undefined // tests only: stands in for the real drive's free space
}

/** E.Mesh's status on this PC: off when no folder has a readable capability file, its hardware spec is missing or the PC falls short. */
export function probeEmesh(input: EmeshProbeInput): EmeshStatus {
  const env = input.env ?? {}
  const dir = input.dirs.find((d) => {
    try {
      return fs.statSync(path.join(d, EMESH_CAPABILITY_FILE)).isFile()
    } catch {
      return false
    }
  })
  if (!dir) return { state: 'off', why: 'E.Mesh not found' }
  const raw = readJson(path.join(dir, EMESH_CAPABILITY_FILE))
  const capability = parseCapability(raw)
  if (!capability) return { state: 'off', why: 'no readable capability file' }
  const spec = capability.specFile ? readJson(path.resolve(dir, capability.specFile)) : null
  const installed = emeshInstalled(dir, capability.checks, env)
  const disk = installed ? undefined : (input.freeDiskMbOf ?? freeDiskMb)(dir)
  return emeshStatusOf({ dir, capability: raw, spec, pc: { ...input.pc, ...(disk !== undefined ? { freeDiskMb: disk } : {}) }, installed })
}

/** This PC's memory and Windows build (the graphics cards come from the GPU guard's list). */
export const thisPc = (gpus: EmeshPcFacts['gpus']): Omit<EmeshPcFacts, 'freeDiskMb'> => ({
  platform: process.platform,
  gpus,
  ramMb: os.totalmem() / (1024 * 1024),
  ...(process.platform === 'win32' && windowsBuildOf(os.release()) ? { windowsBuild: windowsBuildOf(os.release()) } : {})
})
