// The PC's graphics cards (parsing and merging: gpuCardsCore.ts). Cached in
// userData/gpu-cards.json so the choice applies from the first instant of a
// start; looked at again once per start in the background (nvidia-smi and one
// PowerShell command, about a second, windows hidden). Nothing found: an empty
// list, and the Graphics card setting offers what it always did.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { GpuCard } from '../shared/gpuPick'
import { NVIDIA_SMI_ARGS, WINDOWS_PROBE, mergeCards, parseCardsCache, parseNvidiaSmi, parseWindowsAdapters } from './gpuCardsCore'

const run = (file: string, args: string[], timeout: number): Promise<string> =>
  new Promise((resolve) => {
    try {
      execFile(file, args, { timeout, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout) => resolve(err ? '' : String(stdout ?? '')))
    } catch {
      resolve('')
    }
  })

export function readCardsCache(file: string): { at: number; cards: GpuCard[] } | null {
  try {
    return parseCardsCache(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch {
    return null
  }
}

function writeCardsCache(file: string, cards: GpuCard[]): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ at: Date.now(), cards }, null, 2))
    fs.renameSync(`${file}.tmp`, file)
  } catch {
    // Next start.
  }
}

// Look now (both probes at once), save the result when something answered.
export async function probeCards(cacheFile: string): Promise<GpuCard[] | null> {
  const [smi, win] = await Promise.all([
    run('nvidia-smi', NVIDIA_SMI_ARGS, 8000),
    process.platform === 'win32' ? run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_PROBE], 15000) : Promise.resolve('')
  ])
  if (!smi.trim() && !win.trim()) return null
  const cards = mergeCards(parseNvidiaSmi(smi), parseWindowsAdapters(win))
  writeCardsCache(cacheFile, cards)
  return cards
}
