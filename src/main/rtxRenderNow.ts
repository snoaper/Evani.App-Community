// RTX acceleration as it applies right now (Settings › Computer & browser › Speed › RTX acceleration;
// choices and detection in src/shared/rtxRender.ts; the owner's rule: the Evani Bible, SAFE-27).
// Three effects, for every project:
//   - Evani.App's own environment gets EVANI_RTX / EVANI_CYCLES_ORDER / EVANI_RTX_CARDS / EVANI_RENDER_LOG,
//     so every program it starts (agent sessions, their Blender) inherits them; a value the user set
//     before Evani.App started is never changed;
//   - the two tools (src/shared/cyclesToolsSource.ts) are written into <data folder>/tools/;
//   - rtxRuleNow(): the line joined to every agent's graphics-card line while it is on and an RTX card
//     was found (empty otherwise: helpers render as they always did).
// nvidia-smi is asked once per start and after a Settings change (8 s limit, hidden window). One that is there but
// didn't answer in time (a busy PC) never counts as "no RTX card": what was known stays, and when nothing is known yet it
// is asked again a minute later, a few times (8 Dec 2026, the same flake that hid E.Mesh's card: resourceSample.ts).
// No Electron, no side effects on import: tests/rtxRender.test.mjs runs it in Node.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { rtxRuleText } from '../shared/bible/safety'
import { CYCLES_DEVICE_SCRIPT, CYCLES_DEVICE_SCRIPT_NAME, CYCLES_RUNNER, CYCLES_RUNNER_NAME } from '../shared/cyclesToolsSource'
import {
  NVIDIA_SMI_RTX_ARGS,
  NVIDIA_SMI_TIMEOUT_MS,
  RENDER_LOG_NAME,
  applyRtxEnv,
  detectRtx,
  parseRtxSmi,
  renderPlan,
  rtxChildEnv,
  rtxStatusText,
  type GpuChoiceView,
  type NvidiaCard,
  type RenderPlan,
  type RtxDetection,
  type RtxSetting
} from '../shared/rtxRender'

// nvidia-smi's answer: its text ('' when there is no nvidia-smi, so no NVIDIA card), or null when it is there but didn't
// answer this time (too slow, or it failed).
export type SmiRunner = () => Promise<string | null>

export const runNvidiaSmi: SmiRunner = () =>
  new Promise((resolve) => {
    try {
      execFile('nvidia-smi', NVIDIA_SMI_RTX_ARGS, { timeout: NVIDIA_SMI_TIMEOUT_MS, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout) =>
        resolve(err ? ((err as NodeJS.ErrnoException).code === 'ENOENT' ? '' : null) : String(stdout ?? ''))
      )
    } catch (e) {
      resolve((e as NodeJS.ErrnoException)?.code === 'ENOENT' ? '' : null)
    }
  })

export const SMI_RETRY_MS = 60_000
const SMI_RETRIES = 3
let retry: { timer: ReturnType<typeof setTimeout> | null; left: number } = { timer: null, left: SMI_RETRIES }

// Writes <dir>/tools/<name> when it differs; its path with forward slashes, or '' when it can't be written.
function ensureTool(dir: string, name: string, text: string): string {
  try {
    const file = path.join(dir, 'tools', name)
    let current = ''
    try {
      current = fs.readFileSync(file, 'utf8')
    } catch {
      // Not there yet.
    }
    if (current !== text) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, text)
    }
    return file.replace(/\\/g, '/')
  } catch {
    return ''
  }
}

export function ensureCyclesTools(dir: string): { runner: string; deviceScript: string } {
  return { runner: ensureTool(dir, CYCLES_RUNNER_NAME, CYCLES_RUNNER), deviceScript: ensureTool(dir, CYCLES_DEVICE_SCRIPT_NAME, CYCLES_DEVICE_SCRIPT) }
}

export const renderLogFile = (dir: string): string => path.join(dir, 'logs', RENDER_LOG_NAME)

interface Now {
  setting: RtxSetting
  gpu: GpuChoiceView
  cards: NvidiaCard[] | null // null: not asked yet
  detection: RtxDetection | null
  plan: RenderPlan | null
  tools: { runner: string; deviceScript: string }
  dir: string
}

let now: Now = { setting: 'off', gpu: { choice: 'auto' }, cards: null, detection: null, plan: null, tools: { runner: '', deviceScript: '' }, dir: '' }
const owned = new Set<string>()

function apply(env: Record<string, string | undefined>): void {
  const detection = now.cards ? detectRtx(now.cards, now.setting, now.gpu) : null
  const plan = detection ? renderPlan(detection) : null
  now = { ...now, detection, plan }
  applyRtxEnv(env, rtxChildEnv(now.setting, plan, now.dir ? renderLogFile(now.dir) : undefined), owned)
}

// The start, a Settings change (switch or Graphics card) or a fresh look: re-decides and re-applies.
// `fresh`: ask nvidia-smi again (otherwise only the first call asks).
export async function setRtxNow(
  o: { dir?: string; setting?: RtxSetting; gpu?: GpuChoiceView; fresh?: boolean; smi?: SmiRunner },
  env: Record<string, string | undefined> = process.env
): Promise<Now> {
  if (o.dir !== undefined && o.dir !== now.dir) now = { ...now, dir: o.dir, tools: o.dir ? ensureCyclesTools(o.dir) : { runner: '', deviceScript: '' } }
  if (o.setting) now = { ...now, setting: o.setting }
  if (o.gpu) now = { ...now, gpu: o.gpu }
  apply(env) // at once, from what is known (the switch and the Graphics card apply without waiting for nvidia-smi)
  if (o.fresh || now.cards === null) {
    const text = await (o.smi ?? runNvidiaSmi)()
    if (text !== null) now = { ...now, cards: parseRtxSmi(text) }
    else if (now.cards === null && !retry.timer && retry.left > 0) {
      // Not known yet and no answer: "Looking for an RTX graphics card…" stays, and it is asked again a minute later.
      retry.left--
      retry.timer = setTimeout(() => {
        retry.timer = null
        void setRtxNow({ smi: o.smi }, env)
      }, SMI_RETRY_MS)
      retry.timer.unref?.()
    }
    apply(env)
  }
  return now
}

// The Graphics card choice changed (gpuPickNow.ts): re-decide from what is known, without asking nvidia-smi.
export function setRtxGpuNow(gpu: GpuChoiceView, env: Record<string, string | undefined> = process.env): void {
  now = { ...now, gpu }
  apply(env)
}

export const rtxNow = (): Readonly<Now> => now

export const rtxRuleNow = (): string => (now.setting === 'auto' && now.plan ? rtxRuleText(now.plan.cards, now.tools.runner, now.tools.deviceScript) : '')

export interface RtxStatusView {
  setting: RtxSetting
  looked: boolean
  why: RtxDetection['why'] | null
  card?: string
  driver?: string
  text: string
}

export function rtxStatusNow(): RtxStatusView {
  const d = now.detection
  const card = d?.use[0]
  return { setting: now.setting, looked: now.cards !== null, why: d?.why ?? null, ...(card ? { card: card.name, driver: card.driver } : {}), text: rtxStatusText(now.setting, d) }
}

// Tests only: back to a fresh start.
export function resetRtxNowForTests(env: Record<string, string | undefined> = process.env): void {
  if (retry.timer) clearTimeout(retry.timer)
  retry = { timer: null, left: SMI_RETRIES }
  for (const k of [...owned]) delete env[k]
  owned.clear()
  now = { setting: 'off', gpu: { choice: 'auto' }, cards: null, detection: null, plan: null, tools: { runner: '', deviceScript: '' }, dir: '' }
}
