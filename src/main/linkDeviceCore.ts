// The Evani.Link status box's device icons, the part without Electron (src/main/linkAgent.ts wires it in; the rules
// and words are in src/shared/linkDevice.ts; tests/linkDevice.test.mjs):
//   - what kind of computer this PC is, read once with the system's own queries: no administrator rights, no Windows
//     prompt, nothing but the chassis type numbers, "has a battery" and, on a Mac, hw.model's family;
//   - the owner's icon pick per PC, and what was last measured about a linked PC, kept in one small file in
//     Evani.App's own data folder (<data>/evani-link/devices.json), so both survive a restart;
//   - the view with each PC's icon and the link's speed filled in.

import type { BuiltInLinkView } from '../shared/linkAgent'
import {
  THIS_PC_KEY,
  deviceOs,
  isDeviceKey,
  isIconChoice,
  macModelForm,
  resolveDevice,
  thisDeviceOf,
  windowsForm,
  type LinkDeviceForm,
  type LinkDeviceOs,
  type LinkIconChoice,
  type LinkSpeed
} from '../shared/linkDevice'

// ---- This PC ----

// Windows: the chassis types (Win32_SystemEnclosure) and whether a battery is listed (Win32_Battery), as one JSON line.
// Built-in CIM queries any user may run; nothing else is read (no serial number, maker or model).
export const WINDOWS_DEVICE_QUERY = [
  '$c=@(Get-CimInstance Win32_SystemEnclosure -ErrorAction SilentlyContinue | ForEach-Object { $_.ChassisTypes })',
  '$b=@(Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue).Count',
  '@{ chassis=@($c); battery=($b -gt 0) } | ConvertTo-Json -Compress'
].join('; ')

export function parseWindowsDevice(out: string): { chassis: number[]; battery: boolean } | null {
  const line = String(out ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{'))
    .pop()
  if (!line) return null
  try {
    const j = JSON.parse(line)
    const chassis = (Array.isArray(j?.chassis) ? j.chassis : j?.chassis == null ? [] : [j.chassis]).map((n: unknown) => Number(n)).filter((n: number) => Number.isInteger(n))
    return { chassis, battery: j?.battery === true }
  } catch {
    return null
  }
}

export type RunStep = (file: string, args: string[]) => Promise<{ code: number; out: string }>

// What this PC is. `run` starts a hidden, short program and gives its output (never a window, never elevated).
// A step that fails or says nothing leaves the form unknown: the box then guesses from the PC's name or shows a plain
// computer, and the owner can pick.
export async function readThisDevice(platform: string, run: RunStep): Promise<{ os: LinkDeviceOs; form: LinkDeviceForm }> {
  const os = deviceOs(platform)
  try {
    if (os === 'windows') {
      const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_DEVICE_QUERY])
      return { os, form: r.code === 0 ? windowsForm(parseWindowsDevice(r.out)) : 'unknown' }
    }
    if (os === 'mac') {
      const model = await run('/usr/sbin/sysctl', ['-n', 'hw.model'])
      const named = macModelForm(model.code === 0 ? model.out.trim() : '')
      if (named !== 'unknown') return { os, form: named }
      // a newer Mac's hw.model names no kind ("Mac14,2"): a battery settles it
      const batt = await run('/usr/bin/pmset', ['-g', 'batt'])
      return { os, form: macModelForm(model.code === 0 ? model.out.trim() : '', batt.code === 0 ? /InternalBattery/i.test(batt.out) : null) }
    }
  } catch {
    // not readable here
  }
  return { os, form: 'unknown' }
}

// ---- The owner's picks, and what was last measured ----

interface Seen {
  os: LinkDeviceOs
  form: LinkDeviceForm
}
interface StoreFile {
  picks: Record<string, LinkIconChoice>
  seen: Record<string, Seen>
}

const MAX_ENTRIES = 64 // far more PCs than anyone pairs; the file never grows without end

export function parseDeviceFile(text: string | null | undefined): StoreFile {
  const out: StoreFile = { picks: {}, seen: {} }
  if (!text) return out
  try {
    const j = JSON.parse(text)
    for (const [k, v] of Object.entries(j?.picks ?? {}).slice(0, MAX_ENTRIES)) if (isDeviceKey(k) && isIconChoice(v) && v !== 'auto') out.picks[k] = v
    for (const [k, v] of Object.entries(j?.seen ?? {}).slice(0, MAX_ENTRIES)) {
      const os = (v as Seen)?.os
      const form = (v as Seen)?.form
      if (isDeviceKey(k) && (os === 'windows' || os === 'mac') && (form === 'laptop' || form === 'desktop')) out.seen[k] = { os, form }
    }
  } catch {
    // an unreadable file starts clean; nothing else depends on it
  }
  return out
}

export interface DeviceStoreDeps {
  read(): string | null // the file's text, or null when there is none
  write(text: string): void // saves it (the caller picks how; a failure is the caller's to log)
}

// One PC's pick never touches another's: each is kept under that PC's own key.
export function createDeviceStore(d: DeviceStoreDeps) {
  let file = parseDeviceFile(d.read())
  const save = (): void => d.write(JSON.stringify(file, null, 2))
  const trim = <T>(o: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(o).slice(-MAX_ENTRIES))
  return {
    pick: (key: string): LinkIconChoice => file.picks[key] ?? 'auto',
    seen: (key: string): Seen | null => file.seen[key] ?? null,
    // The owner's pick for one PC; 'auto' forgets it, so detection shows again. false: not a PC key or not a choice.
    setPick(key: unknown, choice: unknown): boolean {
      if (!isDeviceKey(key) || !isIconChoice(choice)) return false
      const picks = { ...file.picks }
      delete picks[key]
      if (choice !== 'auto') picks[key] = choice
      file = { ...file, picks: trim(picks) }
      save()
      return true
    },
    // What Evani.Link reported about a linked PC, kept so its icon stays when the link drops. Saved only when it changed.
    noteSeen(key: string, os: LinkDeviceOs, form: LinkDeviceForm): void {
      if (!isDeviceKey(key) || key === THIS_PC_KEY || os === 'other' || form === 'unknown') return
      const was = file.seen[key]
      if (was && was.os === os && was.form === form) return
      const seen = { ...file.seen }
      delete seen[key]
      seen[key] = { os, form }
      file = { ...file, seen: trim(seen) }
      save()
    }
  }
}

export type DeviceStore = ReturnType<typeof createDeviceStore>

// ---- The view ----

// Keeps what Evani.Link reported about each linked PC (called when the agent's answer changed, never while drawing).
export function rememberPeers(v: BuiltInLinkView, store: DeviceStore | null): void {
  if (!store) return
  for (const p of v.peers) if (p.id && p.device?.from === 'link') store.noteSeen(p.id, p.device.os, p.device.form)
}

// The view as the window gets it: this PC's icon, each linked PC's icon (its pick, else measured, else remembered,
// else the guess) and, for a linked PC whose screen is shown here, the speed and response Evani.Link reports.
export function withDevices(
  v: BuiltInLinkView,
  o: { store: DeviceStore | null; thisRead: { os: LinkDeviceOs; form: LinkDeviceForm } | null; thisName: string; speed?: (id: string) => LinkSpeed | null }
): BuiltInLinkView {
  const peers = v.peers.map((p) => {
    const key = p.id ?? ''
    const device = resolveDevice(p.device, key ? o.store?.pick(key) : null, key ? o.store?.seen(key) : null)
    const speed = p.linked && key && o.speed ? o.speed(key) : null
    const { speed: _old, ...rest } = p
    return { ...rest, device, ...(speed && (speed.kbps !== null || speed.rttMs !== null) ? { speed } : {}) }
  })
  const thisDevice = resolveDevice(thisDeviceOf(o.thisRead, o.thisName || v.device), o.store?.pick(THIS_PC_KEY) ?? null)
  return { ...v, peers, thisDevice }
}
