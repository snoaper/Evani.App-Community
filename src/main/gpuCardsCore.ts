// The PC's graphics cards, from two cheap looks (gpuCards.ts runs them):
//   - nvidia-smi (any OS with NVIDIA's driver): index, UUID, name, memory, PCI bus;
//   - Windows: Win32_VideoController with each card's true memory size from its
//     driver key (AdapterRAM stops at 4 GB).
// NVIDIA cards come from nvidia-smi when it answered (it has the UUID CUDA needs);
// every other real card comes from the Windows look. Virtual adapters (Microsoft's
// basic display, remote desktop, streaming) are left out.
// No Electron: tests/gpuPick.test.mjs runs it in Node.

import type { GpuCard } from '../shared/gpuPick'

export const NVIDIA_SMI_ARGS = ['--query-gpu=index,uuid,name,memory.total,pci.bus_id', '--format=csv,noheader,nounits']

// One PowerShell command, about a second; JSON array of { name, ram, pnp, mem, rsv }. rsv: an AMD driver's own Adrenalin version
// (RadeonSoftwareVersion in its driver key; Windows' DriverVersion counts differently), which E.Mesh's AMD path needs new enough.
export const WINDOWS_PROBE =
  "$out=@(); foreach($v in Get-CimInstance Win32_VideoController){ $mem=$null; $rsv=$null; $drv=$null; try{ $drv=(Get-ItemProperty ('HKLM:\\SYSTEM\\CurrentControlSet\\Enum\\'+$v.PNPDeviceID) -Name Driver -ErrorAction Stop).Driver; " +
  "$mem=(Get-ItemProperty ('HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\'+$drv) -Name 'HardwareInformation.qwMemorySize' -ErrorAction Stop).'HardwareInformation.qwMemorySize' }catch{}; " +
  "if($drv){ try{ $rsv=(Get-ItemProperty ('HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\'+$drv) -Name 'RadeonSoftwareVersion' -ErrorAction Stop).RadeonSoftwareVersion }catch{} }; " +
  '$out+=[pscustomobject]@{name=$v.Name;ram=$v.AdapterRAM;pnp=$v.PNPDeviceID;mem=$mem;rsv=$rsv} }; ConvertTo-Json -Compress -InputObject @($out)'

const MAX_CARDS = 16
const clean = (s: unknown, max = 200): string => (typeof s === 'string' ? s.replace(/[\r\n\t]+/g, ' ').trim().slice(0, max) : '')

// "0, GPU-xxxx, NVIDIA GeForce RTX 4090, 24564, 00000000:01:00.0" per line.
export function parseNvidiaSmi(text: string): GpuCard[] {
  const out: GpuCard[] = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const parts = line.split(',').map((p) => p.trim())
    if (parts.length < 4) continue
    const [index, uuid, name, mem, bus] = parts
    const i = Number(index)
    if (!Number.isInteger(i) || i < 0 || !/^GPU-[0-9a-f-]{8,}$/i.test(uuid) || !name) continue
    const mb = Number(mem)
    out.push({
      id: `nv:${uuid}`,
      name: clean(name),
      vendor: 'nvidia',
      cudaIndex: i,
      uuid,
      ...(Number.isFinite(mb) && mb > 0 ? { memoryMb: Math.round(mb) } : {}),
      ...(bus && /^[0-9a-f]{4,8}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f]$/i.test(bus) ? { pciBus: bus } : {})
    })
    if (out.length >= MAX_CARDS) break
  }
  return out.sort((a, b) => (a.cudaIndex ?? 0) - (b.cudaIndex ?? 0))
}

export interface WindowsAdapter {
  name: string
  pnp: string
  memoryMb?: number
  driver?: string // an AMD driver's Adrenalin version (rsv)
}

// A driver version as numbers and dots only ("26.2.2"; "24.10.37.01-241016a" -> "24.10.37.01"), else undefined.
export const driverVersionOf = (raw: unknown): string | undefined => {
  const m = /^\s*(\d{1,4}(?:\.\d{1,6}){1,4})/.exec(typeof raw === 'string' ? raw : '')
  return m ? m[1] : undefined
}

const VIRTUAL = /microsoft basic (display|render)|remote display|remote desktop|virtual|parsec|citrix|indirect display|meta virtual|spacedesk|displaylink|splashtop|teamviewer|mirage driver|hyper-v/i

// The Windows look's JSON (one object or an array).
export function parseWindowsAdapters(text: string): WindowsAdapter[] {
  let raw: unknown
  try {
    raw = JSON.parse(String(text ?? '').trim() || 'null')
  } catch {
    return []
  }
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : []
  const out: WindowsAdapter[] = []
  for (const r of list as Record<string, unknown>[]) {
    if (!r || typeof r !== 'object') continue
    const name = clean(r.name)
    const pnp = clean(r.pnp, 300)
    if (!name || !pnp || VIRTUAL.test(name) || /^(ROOT|SWD)\\/i.test(pnp)) continue
    const bytes = Number(r.mem) > 0 ? Number(r.mem) : Number(r.ram) > 0 ? Number(r.ram) : 0
    const driver = driverVersionOf(r.rsv)
    out.push({ name, pnp, ...(bytes > 0 ? { memoryMb: Math.round(bytes / 1048576) } : {}), ...(driver ? { driver } : {}) })
    if (out.length >= MAX_CARDS) break
  }
  return out
}

export function vendorOf(pnp: string, name: string): GpuCard['vendor'] {
  const v = /VEN_([0-9A-F]{4})/i.exec(pnp)?.[1]?.toUpperCase()
  if (v === '10DE') return 'nvidia'
  if (v === '1002' || v === '1022') return 'amd'
  if (v === '8086') return 'intel'
  if (/nvidia|geforce|quadro|rtx/i.test(name)) return 'nvidia'
  if (/amd|radeon/i.test(name)) return 'amd'
  if (/intel/i.test(name)) return 'intel'
  return 'other'
}

// Both looks together: NVIDIA from nvidia-smi when it answered, the rest from Windows.
// Discrete (most memory) first after NVIDIA's own order.
export function mergeCards(nvidia: GpuCard[], windows: WindowsAdapter[]): GpuCard[] {
  const fromWin: GpuCard[] = windows
    .map((a) => ({ a, vendor: vendorOf(a.pnp, a.name) }))
    .filter(({ vendor }) => !(vendor === 'nvidia' && nvidia.length))
    .map(({ a, vendor }) => ({ id: `pnp:${a.pnp}`, name: a.name, vendor, ...(a.memoryMb ? { memoryMb: a.memoryMb } : {}), ...(vendor === 'amd' && a.driver ? { driver: a.driver } : {}) }))
  const seen = new Set<string>()
  return [...nvidia, ...fromWin.sort((x, y) => (y.memoryMb ?? 0) - (x.memoryMb ?? 0))].filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true))).slice(0, MAX_CARDS)
}

// The cache file (userData/gpu-cards.json): { at, cards }.
export function parseCardsCache(raw: unknown): { at: number; cards: GpuCard[] } | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as { at?: unknown; cards?: unknown }
  if (!Number.isFinite(r.at) || !Array.isArray(r.cards)) return null
  const cards: GpuCard[] = []
  for (const c of r.cards as Partial<GpuCard>[]) {
    if (!c || typeof c.id !== 'string' || typeof c.name !== 'string' || !c.id || !c.name) continue
    const vendor = c.vendor === 'nvidia' || c.vendor === 'amd' || c.vendor === 'intel' ? c.vendor : 'other'
    cards.push({
      id: c.id.slice(0, 300),
      name: clean(c.name),
      vendor,
      ...(Number.isFinite(c.memoryMb) && (c.memoryMb as number) > 0 ? { memoryMb: c.memoryMb } : {}),
      ...(Number.isInteger(c.cudaIndex) && (c.cudaIndex as number) >= 0 ? { cudaIndex: c.cudaIndex } : {}),
      ...(typeof c.uuid === 'string' && /^GPU-[0-9a-f-]{8,}$/i.test(c.uuid) ? { uuid: c.uuid } : {}),
      ...(typeof c.pciBus === 'string' ? { pciBus: c.pciBus.slice(0, 40) } : {}),
      ...(vendor === 'amd' && driverVersionOf(c.driver) ? { driver: driverVersionOf(c.driver) } : {})
    })
    if (cards.length >= MAX_CARDS) break
  }
  return { at: r.at as number, cards }
}
